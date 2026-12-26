#!/bin/sh
# Runs as root on the minimal userland after it has booted as the root
# filesystem of the test VM (tests/minimal-world.sh starts it from rc.local).
# It uses only programs that userland has. Tries each thing the box is for,
# prints "SMOKE ok" or "SMOKE FAILED" lines, then powers the VM off.
#   world-smoke.sh <guest disk>

# init revokes the console when rc ends, so open it afresh for every line.
say() { echo "SMOKE $*" > /dev/console; }
ok() { say "ok: $1"; }
bad() { say "FAILED: $1"; }
# has <what> <text> <command...>: the command's output contains the text.
has() {
  what="$1" text="$2"
  shift 2
  out="$("$@" 2>&1)"
  case "$out" in
    *"$text"*) ok "$what" ;;
    *) bad "$what: wanted '$text', got: $out" ;;
  esac
}

# rc.local starts this in the background; let rc finish first.
sleep 5

has "root is the minimal userland" "/dev/vtbd1 on / " mount
has "devd is running" "devd" ps -ax
has "the network came up over DHCP" "inet 10.0.2." ifconfig vtnet0
has "there is a default route" "gateway: 10.0.2.2" route -n get default

has "pf is on" "Status: Enabled" pfctl -s info
has "pf has the boot rules, with a dummynet pipe" "dnpipe 1" pfctl -s rules
has "dummynet has the pipe" "8.000 Mbit/s" dnctl pipe show
echo "pass quick on lo0 dnpipe 2" | pfctl -a tenant/1 -f - 2> /dev/null
has "pf takes a tenant's rules at run time" "dnpipe 2" pfctl -a tenant/1 -s rules

has "the jail from jail.conf runs" "smoke" jls name
has "a command runs in the jail" "1" jexec smoke /sbin/sysctl -n security.jail.jailed

ifconfig tap0 create
ifconfig tap0 inet 192.0.2.1/32 192.0.2.2 up
has "a tap link takes a point-to-point address" "192.0.2.1" ifconfig tap0

sh /var/tmp/run-under-bhyve.sh "$1" 120 > /var/tmp/guest.console 2>&1
if grep -q 'login:' /var/tmp/guest.console; then
  ok "a Linux guest reached its login prompt under bhyve"
else
  bad "the Linux guest did not reach a login prompt: $(tail -n 25 /var/tmp/guest.console)"
fi

say "done"
# Tell init to shut down properly (rc.shutdown included) and power off.
kill -USR2 1
