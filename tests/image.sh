#!/usr/bin/env bash
# Milestone image: the disk image assembled from the EVERNODE kernel and the
# minimal userland boots from BIOS and from UEFI, loads vmm and runs a Linux
# guest to its login prompt.
#   tests/image.sh [--no-build]     --no-build reuses what is already staged
# Four VMs run side by side: on each firmware, the image exactly as built, and
# the same image plus a test script. The two firmwares get different disks and
# network cards, since hosts do not pick theirs.
# shellcheck source=tests/lib.sh
. "$(dirname "$0")/lib.sh"
need_bhyve
need qemu-system-x86_64
ovmf=/usr/share/OVMF
for f in OVMF_CODE_4M.fd OVMF_VARS_4M.fd; do
  [ -r "$ovmf/$f" ] || skip "no UEFI firmware for QEMU at $ovmf/$f (package ovmf)"
done
guest="$(guest_image)"
fw="$(guest_firmware)"

[ "${1:-}" = --no-build ] || build_kernel_and_world

# --- Assemble
image="$EVN_WORK/out/evernodeos.img"
test_image="$RUN/image-test.img"
run_logged image "$REPO/build/build.sh" image "$image"
extra="$(mktemp -d "$RUN/image-extra.XXXXXX")"
mkdir -p "$extra/etc" "$extra/var/tmp"
cp "$REPO/tests/guest/image-smoke.sh" "$REPO/tests/guest/run-under-bhyve.sh" "$fw" "$extra/var/tmp/"
echo 'sh /var/tmp/image-smoke.sh /dev/vtbd0 &' > "$extra/etc/rc.local"
run_logged image-test "$REPO/build/build.sh" image "$test_image" "$extra"
rm -rf "$extra"

# --- Boot
# QEMU puts what a VM writes to a snapshot=on disk in TMPDIR, then drops it.
export TMPDIR="$RUN"

# start <name> <bios|uefi> <image> <port>
start() {
  VM_PORT="$4"
  VM_DISK="if=none,id=boot,format=raw,snapshot=on"
  if [ "$2" = uefi ]; then
    cp "$ovmf/OVMF_VARS_4M.fd" "$RUN/$1.vars.fd"
    # Not e1000e: on QEMU 6.2 it often receives nothing under FreeBSD, the
    # stock release image included.
    VM_NIC=e1000
    VM_ARGS=(
      -device "nvme,drive=boot,serial=evn,bootindex=0"
      -drive "if=pflash,format=raw,readonly=on,file=$ovmf/OVMF_CODE_4M.fd"
      -drive "if=pflash,format=raw,file=$RUN/$1.vars.fd"
    )
  else
    VM_ARGS=(-device "ide-hd,drive=boot,bootindex=0")
  fi
  vm_start "$1" "$3"
}

# console <name>: what the VM wrote on its serial port, as plain lines.
console() { tr -d '\r' < "$RUN/$1.serial.log"; }

# clean <name>: a script that calls something we left out says so.
clean() {
  local bad
  bad="$(console "$1" | grep -E 'not found|No such file|[Cc]annot open|syntax error|Fatal trap|panic:')" || return 0
  fail "$1: boot missed something: $bad"
}

# as_built <name> <bios|uefi> <port>: the image as it ships comes all the way up.
as_built() {
  local t=0
  VM_MEM=1024
  start "$1" "$2" "$image" "$3"
  # rc's last line is the date.
  until console "$1" | grep -qE '^[A-Z][a-z]{2} [A-Z][a-z]{2} .* UTC 20[0-9]{2}$'; do
    t=$((t + 1))
    if [ "$t" -ge 90 ] || ! kill -0 "$VM_PID" 2> /dev/null; then
      console "$1" | tail -n 40 >&2
      fail "$1: the image did not finish booting"
    fi
    sleep 1
  done
  console "$1" | grep -q '^Loading kernel modules:.* vmm' || fail "$1: the image did not load vmm"
  clean "$1"
  echo "$1: the image as built finished booting"
}

# with_guest <name> <bios|uefi> <port>: the smoke test passes, guest included.
with_guest() {
  local t=0 out want=8 got # want: one per test in image-smoke.sh
  VM_MEM=2048 # the guest takes 1024
  VM_DRIVES=("file=$guest,if=virtio,format=raw,snapshot=on")
  start "$1" "$2" "$test_image" "$3"
  while kill -0 "$VM_PID" 2> /dev/null; do
    t=$((t + 1))
    if [ "$t" -ge 240 ]; then
      console "$1" | tail -n 40 >&2
      fail "$1: the VM did not finish and power off"
    fi
    sleep 1
  done
  out="$(console "$1")"
  grep '^SMOKE' <<< "$out" | sed "s/^/$1: /" || true
  if ! grep -q '^SMOKE done' <<< "$out"; then
    tail -n 40 <<< "$out" >&2
    fail "$1: the smoke test did not run to its end"
  fi
  ! grep -q 'SMOKE FAILED' <<< "$out" || fail "$1: the smoke test found problems"
  got="$(grep -c '^SMOKE ok' <<< "$out")"
  [ "$got" -eq "$want" ] || fail "$1: expected $want smoke results, got $got"
  grep -qix "SMOKE firmware: $2" <<< "$out" || fail "$1: the kernel does not say it booted from $2"
  clean "$1"
}

note "booting on BIOS and UEFI (consoles: $RUN/image-*.serial.log)"
jobs=()
as_built image-bios bios "$VM_PORT" & jobs+=($!)
as_built image-uefi uefi $((VM_PORT + 1)) & jobs+=($!)
with_guest image-bios-guest bios $((VM_PORT + 2)) & jobs+=($!)
with_guest image-uefi-guest uefi $((VM_PORT + 3)) & jobs+=($!)
trap 'kill "${jobs[@]}" 2> /dev/null || true' EXIT
trap 'exit 143' TERM INT
ok=yes
for j in "${jobs[@]}"; do wait "$j" || ok=no; done
[ "$ok" = yes ] || fail "the image does not work on every firmware (see above)"

echo "PASS: $image boots from BIOS and UEFI and runs a Linux guest under bhyve"
