#!/usr/bin/env bash
# Milestone stock-boot: the pinned stock FreeBSD release boots under QEMU and
# answers over SSH. This proves the host tooling before anything is built.
# shellcheck source=tests/lib.sh
. "$(dirname "$0")/lib.sh"

stock_vm_up

want="$(pin release)"
got="$(vm_ssh uname -r < /dev/null)"
echo "the VM reports: $got"

case "$got" in
  "$want"*) echo "PASS: stock FreeBSD $got is up" ;;
  *) fail "expected release $want, got '$got'" ;;
esac
