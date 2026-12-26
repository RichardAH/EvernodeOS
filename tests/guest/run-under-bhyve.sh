#!/bin/sh
# Runs as root inside the FreeBSD test VM. Boots a raw disk image under bhyve
# with virtio block and a serial console, waits for a login prompt or a time
# limit, then stops the guest and prints its console.
#   run-under-bhyve.sh <image.raw> [seconds]
# STATUS: first draft, not yet run.
set -eu

img="$1"
limit="${2:-240}"
vm=evn-guest
log="/var/tmp/$vm.console"
fw=/usr/local/share/uefi-firmware/BHYVE_UEFI.fd

kldload -n vmm

if [ ! -f "$fw" ]; then
  env ASSUME_ALWAYS_YES=yes pkg install -y bhyve-firmware > /dev/null
fi
[ -f "$fw" ] || { echo "UEFI firmware for bhyve not found at $fw" >&2; exit 1; }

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

kill "$pid" 2> /dev/null || true
bhyvectl --vm="$vm" --destroy 2> /dev/null || true
cat "$log"
