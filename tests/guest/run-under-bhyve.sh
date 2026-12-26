#!/bin/sh
# Runs as root inside the FreeBSD test VM. Boots a raw disk image under bhyve
# with virtio block and a serial console, waits for a login prompt or a time
# limit, then stops the guest and prints its console.
#   run-under-bhyve.sh <image.raw> [seconds]
set -eu

img="$1"
limit="${2:-240}"
vm=evn-guest
log="/var/tmp/$vm.console"
# The caller may put a cached copy here; otherwise it is installed with pkg,
# which takes over a minute because the whole ports catalogue is processed.
fw=/var/tmp/BHYVE_UEFI.fd

kldload -n vmm

if [ ! -s "$fw" ]; then
  env ASSUME_ALWAYS_YES=yes pkg install -y bhyve-firmware > /dev/null
  cp /usr/local/share/uefi-firmware/BHYVE_UEFI.fd "$fw"
fi

bhyvectl --vm="$vm" --destroy 2> /dev/null || true
: > "$log"

bhyve -c 1 -m 1024M -H -A -P \
  -s 0:0,hostbridge \
  -s 31:0,lpc \
  -s 2:0,virtio-blk,"$img" \
  -l com1,stdio \
  -l bootrom,"$fw" \
  "$vm" > "$log" 2>&1 < /dev/null &
pid=$!

t=0
while [ "$t" -lt "$limit" ]; do
  if grep -q 'login:' "$log"; then
    break
  fi
  kill -0 "$pid" 2> /dev/null || break
  sleep 3
  t=$((t + 3))
done

# SIGTERM only presses the guest's power button, and destroying the VM under a
# live bhyve makes it abort. Kill it, wait for it to go, then destroy the VM.
kill -9 "$pid" 2> /dev/null || true
wait "$pid" 2> /dev/null || true
bhyvectl --vm="$vm" --destroy 2> /dev/null || true
cat "$log"
