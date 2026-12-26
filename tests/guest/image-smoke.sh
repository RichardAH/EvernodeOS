#!/bin/sh
# Runs as root on the box itself, once the assembled image has booted
# (tests/image.sh adds an rc.local that starts it). Prints "SMOKE ok" or
# "SMOKE FAILED" lines on the console, then powers the box off.
#   image-smoke.sh <guest disk>

# init revokes the console when rc ends, so open it afresh for every line.
say() { echo "SMOKE $*" > /dev/console; }
# has <what> <text> <command...>: the command's output contains the text.
has() {
  what="$1" text="$2"
  shift 2
  out="$("$@" 2>&1)"
  case "$out" in
    *"$text"*) say "ok: $what" ;;
    *) say "FAILED: $what: wanted '$text', got: $out" ;;
  esac
}

# rc.local starts this in the background; let rc finish first.
sleep 5

say "firmware: $(sysctl -n machdep.bootmethod)"
say "root disk: $(sysctl -n kern.disks)"
has "the kernel is EVERNODE" "EVERNODE" sysctl -n kern.ident
has "it is the image's /boot/kernel" "/boot/kernel/kernel" sysctl -n kern.bootfile
has "root is the image's root partition" "/dev/gpt/evn-root on / (ufs, local, soft-updates)" mount
has "the image loaded vmm by itself" "vmm.ko" kldstat
has "the network card came up over DHCP" "inet 10.0.2." ifconfig -a
has "it took an IPv6 address too" "inet6 fec0:" ifconfig -a

# A guest's link must never become a DHCP client of the tenant. devd hears of
# the new interface, and again when bhyve opens it and its link comes up; give
# it time to do the wrong thing both times.
ifconfig tap0 create
sleep 3
# shellcheck disable=SC2217 # holding the device open is the point
sleep 5 < /dev/tap0 &
sleep 4
state="$(ps -axww; ifconfig tap0)"
case "$state" in
  *"dhclient: tap0"* | *"dhclient tap0"* | *ACCEPT_RTADV*) say "FAILED: the host configures itself from a guest link" ;;
  *"status: active"*) say "ok: the host leaves a guest link alone" ;;
  *) say "FAILED: the guest link did not come up: $state" ;;
esac

sh /var/tmp/run-under-bhyve.sh "$1" 120 > /var/tmp/guest.console 2>&1
has "a Linux guest reached its login prompt under bhyve" "login:" cat /var/tmp/guest.console

say "done"
# Tell init to shut down properly (rc.shutdown included) and power off.
kill -USR2 1
