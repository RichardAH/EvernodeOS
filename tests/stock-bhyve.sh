#!/usr/bin/env bash
# Milestone stock-bhyve: inside the stock FreeBSD test VM, boot a Linux guest
# under bhyve until its serial console shows a login prompt. Proves nested
# virtualization on this host and gives a baseline before anything is trimmed.
# shellcheck source=tests/lib.sh
. "$(dirname "$0")/lib.sh"

have_kvm || skip "no access to /dev/kvm: bhyve needs hardware virtualization inside the test VM"
nested_on || skip "nested virtualization is off (see /sys/module/kvm_*/parameters/nested)"
need qemu-img curl

# shellcheck source=tests/guest/guest.env
. "$REPO/tests/guest/guest.env"

guest="$IMAGES/linux-guest.raw"
if [ ! -s "$guest" ]; then
  note "downloading the Linux guest image"
  curl -fL --retry 3 -o "$guest.dl" "$GUEST_IMAGE_URL"
  qemu-img convert -O raw "$guest.dl" "$guest.part"
  mv "$guest.part" "$guest"
  rm -f "$guest.dl"
fi

# shellcheck disable=SC2119
stock_vm_up

note "copying the guest image into the VM"
vm_scp "$guest" /var/tmp/guest.raw
vm_scp "$REPO/tests/guest/run-under-bhyve.sh" /var/tmp/run-under-bhyve.sh
# The guest firmware is cached after the first run.
fw="$IMAGES/BHYVE_UEFI.fd"
if [ -s "$fw" ]; then vm_scp "$fw" /var/tmp/BHYVE_UEFI.fd; fi

console="$RUN/bhyve-guest.console.log"
note "booting the guest under bhyve"
vm_root "sh /var/tmp/run-under-bhyve.sh /var/tmp/guest.raw" < /dev/null > "$console" 2>&1 || true
tail -n 25 "$console"

grep -q 'login:' "$console" ||
  fail "the Linux guest did not reach a login prompt under bhyve (console: $console)"
if [ ! -s "$fw" ]; then
  vm_ssh "cat /var/tmp/BHYVE_UEFI.fd" < /dev/null > "$fw.part"
  mv "$fw.part" "$fw"
fi
echo "PASS: a Linux guest booted under bhyve inside the stock FreeBSD VM"
