#!/bin/sh
# Runs as root on the box itself, started by the rc.local that
# tests/regression.sh adds to the image. Sets up two guest links and pf, starts
# a Linux guest on each, then runs the commands that arrive on the second
# serial port, one a line, answering each with its output and "EVN-RC <status>".
# This is how the test reaches a box that has no remote login.

# Open the port once: its settings go back to the defaults on the last close.
exec < /dev/cuau1 > /dev/cuau1 2>&1
stty raw -echo

# start_guest <name> <link> <link address of the box> <disk>
start_guest() {
  ifconfig "$2" create && ifconfig "$2" inet "$3" up || return 1
  bhyve -c 1 -m 1024M -H -A -P \
    -s 0:0,hostbridge \
    -s 31:0,lpc \
    -s 2:0,virtio-blk,"$4" \
    -s 3:0,virtio-blk,"/var/tmp/seed-$1.iso",ro \
    -s 4:0,virtio-net,"$2,mac=58:9c:fc:00:00:0$1" \
    -l com1,stdio \
    -l bootrom,/var/tmp/BHYVE_UEFI.fd \
    "guest-$1" > "/var/tmp/guest-$1.console" 2>&1 < /dev/null &
}

setup() {
  kldload -n pf dummynet &&
    pfctl -q -f /var/tmp/regression.pf.conf &&
    pfctl -q -e &&
    sysctl net.inet.ip.forwarding=1 &&
    start_guest a tap0 100.64.0.0/31 /dev/vtbd1 &&
    start_guest b tap1 100.64.0.2/31 /dev/vtbd2
}

if setup; then echo "EVN-READY"; else echo "EVN-BROKEN"; fi
while read -r line; do
  sh -c "$line" < /dev/null
  echo "EVN-RC $?"
done
