#!/usr/bin/env bash
# Milestone stock-bhyve: inside the stock FreeBSD test VM, boot a Linux guest
# under bhyve until its serial console shows a login prompt. Proves nested
# virtualization on this host and gives a baseline before anything is trimmed.
# shellcheck source=tests/lib.sh
. "$(dirname "$0")/lib.sh"

need_bhyve
guest_image > /dev/null

# shellcheck disable=SC2119
stock_vm_up
bhyve_guest_boots "$RUN/bhyve-guest.console.log"
echo "PASS: a Linux guest booted under bhyve inside the stock FreeBSD VM"
