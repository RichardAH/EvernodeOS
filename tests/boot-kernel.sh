#!/usr/bin/env bash
# Milestone boot-built-kernel: a kernel we built, installed beside the stock
# one in the test VM, boots, identifies itself as our build, and runs a Linux
# guest under bhyve with our vmm module. The kernel must also still have every
# device in GENERIC and every module of the stock kernel, except modules that
# kernel/KERNCONF names in a "# drops-modules: name ..." comment.
#   tests/boot-kernel.sh [KERNCONF [REMOVED...]]   KERNCONF defaults to GENERIC
# REMOVED names what a trim took out, and the check fails if it is still there:
# a kernel option (SCTP_SUPPORT) or a module file (sctp.ko).
# shellcheck source=tests/lib.sh
. "$(dirname "$0")/lib.sh"
need_bhyve
need tar sha256sum

conf="${1:-GENERIC}"
removed=("${@:2}")
generic="$EVN_WORK/freebsd-src/sys/amd64/conf/GENERIC"
name="evn-$conf"
log="$EVN_WORK/logs/stage-kernel-$conf.log"

guest_image > /dev/null

# Bring the build up to date first, so what boots is what the tree says.
"$REPO/tests/build-kernel.sh" "$conf"
note "staging the $conf kernel (full log: $log)"
if ! "$REPO/build/build.sh" stage-kernel "$conf" > "$log" 2>&1; then
  tail -n 40 "$log" >&2
  fail "the $conf kernel did not install into its staging directory"
fi
stage="$EVN_WORK/stage/$conf"
kernel="$stage/boot/$name/kernel"
for f in kernel linker.hints vmm.ko; do
  [ -s "$stage/boot/$name/$f" ] || fail "the staged kernel has no $f"
done
want_sum="$(sha256sum "$kernel" | awk '{print $1}')"
# The version string compiled into our kernel, from its what(1) marker.
want_version="$(grep -a -o '@(#)FreeBSD [[:print:]]*' "$kernel" | head -n 1)" || true
want_version="${want_version#'@(#)'}"
[ -n "$want_version" ] || fail "no version string in $kernel"

# shellcheck disable=SC2119
stock_vm_up
stock_version="$(vm_ssh uname -v < /dev/null)"
echo "stock kernel: $stock_version"
[ "$stock_version" != "$want_version" ] ||
  fail "the stock kernel reports the same version as ours, so uname cannot tell them apart"

note "installing our kernel as /boot/$name"
tarball="$RUN/$name.tar"
tar -C "$stage" --owner=0 --group=0 --numeric-owner -cf "$tarball" "boot/$name"
vm_scp "$tarball" /var/tmp/kernel.tar
rm -f "$tarball"
vm_root "tar -C / -xpf /var/tmp/kernel.tar && rm /var/tmp/kernel.tar && nextboot -k $name" < /dev/null

note "rebooting into it"
# shellcheck disable=SC2119
vm_reboot

version="$(vm_ssh uname -v < /dev/null)"
bootfile="$(vm_ssh sysctl -n kern.bootfile < /dev/null)"
echo "running kernel: $version"
echo "booted from: $bootfile"
[ "$version" = "$want_version" ] || fail "uname reports '$version', our build is '$want_version'"
[ "$bootfile" = "/boot/$name/kernel" ] || fail "the VM booted $bootfile, not /boot/$name/kernel"
sum="$(vm_ssh sha256 -q "$bootfile" < /dev/null)"
[ "$sum" = "$want_sum" ] || fail "$bootfile in the VM is not the file we built"

# Hosts do not choose their hardware, so a trim must not cost a driver, neither
# one compiled in nor one that is a module.
note "comparing it with GENERIC and the stock modules"
config="$(vm_ssh sysctl -n kern.conftxt < /dev/null | awk '{sub(/=.*/, "", $2); print $1, $2}')"
stock_modules="$(vm_ssh "cd /boot/kernel && ls" < /dev/null | grep '\.ko$')"
our_modules="$(vm_ssh "cd /boot/$name && ls" < /dev/null | grep '\.ko$')"
devices="$(awk '$1 == "device" {print $2}' "$generic")"
if [ -z "$devices" ] || [ -z "$stock_modules" ]; then
  fail "no devices in $generic or no modules in the VM's /boot/kernel to compare with"
fi
lost=""
for d in $devices; do
  grep -qxF "device $d" <<< "$config" || lost+=" $d"
done
dropped=""
[ "$conf" = GENERIC ] ||
  dropped="$(sed -n 's/^# drops-modules://p' "$REPO/kernel/$conf" | xargs -n 1 | sed 's/$/.ko/')"
for m in $stock_modules; do
  grep -qxF "$m" <<< "$our_modules" || grep -qxF "$m" <<< "$dropped" || lost+=" $m"
done
[ -z "$lost" ] || fail "the $conf kernel lost devices or modules GENERIC has:$lost"
echo "drivers: all $(wc -l <<< "$devices") GENERIC devices, $(wc -l <<< "$our_modules") modules (stock: $(wc -l <<< "$stock_modules"))"

# Each name must exist in the stock kernel, so a typo cannot pass as removed.
for r in "${removed[@]}"; do
  case "$r" in
    *.ko) had="$stock_modules" has="$our_modules" want="$r" ;;
    *)
      had="$(awk '$1 == "options" {sub(/=.*/, "", $2); print "options", $2}' "$generic")"
      has="$config" want="options $r"
      ;;
  esac
  grep -qxF "$want" <<< "$had" || fail "$r is not in the stock kernel, so it cannot be a removal"
  ! grep -qxF "$want" <<< "$has" || fail "$r is still in the $conf kernel"
  echo "removed: $r"
done

# bhyve is only a fair test of our kernel if the vmm module is ours too.
vm_root "kldload -n vmm" < /dev/null
modules="$(vm_ssh kldstat -v < /dev/null)"
grep -qF "(/boot/$name/vmm.ko)" <<< "$modules" ||
  fail "vmm was not loaded from /boot/$name: $(grep -F vmm <<< "$modules" || echo 'not loaded')"

bhyve_guest_boots "$RUN/bhyve-guest-$conf.console.log"
echo "PASS: the VM booted our $conf kernel ($version) and a Linux guest ran under bhyve on it"
