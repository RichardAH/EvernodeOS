#!/usr/bin/env bash
# Milestone minimal-world: the userland builds from the pinned source with the
# knobs in build/src.conf, and what build/world.keep selects from it is enough:
# it boots as the root filesystem of the test VM on the EVERNODE kernel, brings
# up the network, pf, dummynet and a jail, runs a Linux guest under bhyve, and
# shuts down. No compiler, debugger, mailer, game or remote login is in it.
# shellcheck source=tests/lib.sh
. "$(dirname "$0")/lib.sh"
need_bhyve
need tar python3
guest="$(guest_image)"
stage="$EVN_WORK/stage/world"
kstage="$EVN_WORK/stage/EVERNODE"
logs="$EVN_WORK/logs"

# run_logged <log name> <command...>: show the end of the log only on failure.
run_logged() {
  local log="$logs/$1.log"
  shift
  note "$* (full log: $log)"
  "$@" > "$log" 2>&1 || { tail -n 40 "$log" >&2; fail "$* failed"; }
}

"$REPO/build/fetch-upstream.sh"
# Both have their own object directory, so they can build side by side, each on
# half the jobs.
EVN_JOBS=$(((${EVN_JOBS:-$(nproc)} + 1) / 2))
export EVN_JOBS
{
  "$REPO/tests/build-kernel.sh" EVERNODE
  run_logged stage-kernel-EVERNODE "$REPO/build/build.sh" stage-kernel EVERNODE
} &
kernel_job=$!
world_ok=yes
{
  run_logged build-world "$REPO/build/build.sh" world
  run_logged stage-world "$REPO/build/build.sh" stage-world
} &
wait $! || world_ok=no
wait "$kernel_job" || fail "the EVERNODE kernel did not build"
[ "$world_ok" = yes ] || fail "the userland did not build"

# --- What is in it
# Nothing in these groups may come back, whatever world.keep says.
banned='cc c++ clang cpp ld ld.lld as ar nm objdump make gdb lldb gcore ktrace truss dtrace
  mail sendmail mailwrapper dma fortune vi ee ed csh tcsh awk perl flua
  ssh sshd telnet ftp fetch nc tcpdump login getty su inetd cron pkg freebsd-update'
for b in $banned; do
  hit="$(find "$stage" -name "$b" ! -type d)"
  [ -z "$hit" ] || fail "the userland contains $b: $hit"
done
hit="$(find "$stage" \( -name '*.a' -o -name '*.h' -o -name '*.debug' -o -perm /6000 \) ! -type d)"
[ -z "$hit" ] || fail "headers, static libraries, debug files or setuid programs: $hit"
"$REPO/tests/rc-order.py" "$EVN_WORK/stage/world-full/etc/rc.d" "$stage/etc/rc.d" ||
  fail "leaving out rc scripts changed the boot order"
programs="$(find "$stage"/{bin,sbin,usr/bin,usr/sbin} ! -type d | wc -l)"
libraries="$(find "$stage"/{lib,usr/lib} -name '*.so*' ! -type d | wc -l)"
echo "userland: $programs programs, $libraries shared libraries, $(du -sh "$stage" | cut -f1)"

# --- Does it work
# The stock VM only prepares a second disk; then the VM boots with that disk as
# its root. The guest's image is a third disk, and writes to it are discarded.
disk="$RUN/minimal-world.qcow2"
rm -f "$disk"
qemu-img create -q -f qcow2 "$disk" 4G
VM_DRIVES=(
  "file=$disk,if=virtio,format=qcow2"
  "file=$guest,if=virtio,format=raw,snapshot=on"
)
# shellcheck disable=SC2119
stock_vm_up

note "writing the userland and the EVERNODE kernel to the second disk"
vm_root "newfs -U /dev/vtbd1 > /dev/null && mount /dev/vtbd1 /mnt" < /dev/null
tar -C "$stage" --owner=0 --group=0 --numeric-owner --exclude=./METALOG -cf - . |
  vm_root "tar -C /mnt -xpf -"
# The kernel goes on both disks: the stock loader reads it from the first, and
# modules load from the same path on the second.
tar -C "$kstage" --owner=0 --group=0 --numeric-owner -cf - boot/evn-EVERNODE |
  vm_root "tar -C /mnt -xpf - && cp -Rp /mnt/boot/evn-EVERNODE /boot/"

# Test settings and scripts. They are not part of the userland.
extra="$(mktemp -d "$RUN/world-extra.XXXXXX")"
mkdir -p "$extra/etc" "$extra/var/tmp"
cp "$REPO/tests/guest/world-smoke.sh" "$REPO/tests/guest/run-under-bhyve.sh" "$extra/var/tmp/"
cat > "$extra/etc/fstab" <<'CONF'
/dev/vtbd1 / ufs rw 1 1
CONF
cat > "$extra/etc/rc.conf" <<'CONF'
hostname="evn-minimal"
ifconfig_vtnet0="DHCP"
pf_enable="YES"
dnctl_enable="YES"
dnctl_rules="/etc/dnctl.conf"
jail_enable="YES"
CONF
cat > "$extra/etc/dnctl.conf" <<'CONF'
pipe 1 config bw 8Mbit/s
pipe 2 config bw 8Mbit/s
CONF
cat > "$extra/etc/pf.conf" <<'CONF'
anchor "tenant/*"
pass on lo0 dnpipe 1
pass all
CONF
cat > "$extra/etc/jail.conf" <<'CONF'
smoke { path = "/"; persist; }
CONF
echo 'sh /var/tmp/world-smoke.sh /dev/vtbd2 &' > "$extra/etc/rc.local"
if [ -s "$IMAGES/BHYVE_UEFI.fd" ]; then
  cp "$IMAGES/BHYVE_UEFI.fd" "$extra/var/tmp/"
else
  vm_root "env ASSUME_ALWAYS_YES=yes pkg install -y bhyve-firmware > /dev/null &&
    cp /usr/local/share/uefi-firmware/BHYVE_UEFI.fd /mnt/var/tmp/" < /dev/null
fi
tar -C "$extra" --owner=0 --group=0 --numeric-owner -cf - etc var | vm_root "tar -C /mnt -xf -"
rm -rf "$extra"

vm_root "umount /mnt && nextboot -k evn-EVERNODE -o vfs.root.mountfrom=ufs:/dev/vtbd1" < /dev/null
before="$(wc -c < "$VM_SERIAL")"
note "booting the minimal userland (console: $VM_SERIAL)"
vm_root "shutdown -r now" < /dev/null > /dev/null 2>&1 || true

# It powers itself off when the smoke test is over.
t=0
while kill -0 "$VM_PID" 2> /dev/null; do
  t=$((t + 2))
  if [ "$t" -ge 300 ]; then
    tail -n 60 "$VM_SERIAL" >&2
    fail "the VM did not finish and power off within 300s"
  fi
  sleep 2
done
console="$RUN/minimal-world.console.log"
tail -c "+$((before + 1))" "$VM_SERIAL" | tr -d '\r' > "$console"
grep '^SMOKE' "$console" || true

if ! grep -q '^SMOKE done' "$console"; then
  tail -n 60 "$console" >&2
  fail "the smoke test did not run to its end (console: $console)"
fi
! grep -q 'SMOKE FAILED' "$console" || fail "the smoke test found problems (console: $console)"
want=12 # one per test in world-smoke.sh
got="$(grep -c '^SMOKE ok' "$console")"
[ "$got" -eq "$want" ] || fail "expected $want smoke results, got $got (console: $console)"
# A script that calls a program or file we left out says so on the console.
missing="$(grep -E 'not found|No such file|[Cc]annot open' "$console")" || true
[ -z "$missing" ] || fail "boot or shutdown missed something: $missing"

echo "PASS: the minimal userland ($programs programs) booted on the EVERNODE kernel and ran a Linux guest under bhyve"
