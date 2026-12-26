#!/usr/bin/env bash
# Milestone build-kernel: a kernel builds from the pinned source on this host.
#   tests/build-kernel.sh [KERNCONF]     KERNCONF defaults to GENERIC
# shellcheck source=tests/lib.sh
. "$(dirname "$0")/lib.sh"
need clang ld.lld python3 file

conf="${1:-GENERIC}"
log="$EVN_WORK/logs/build-kernel-$conf.log"
mkdir -p "$(dirname "$log")"

"$REPO/build/fetch-upstream.sh"

note "building the $conf kernel (full log: $log)"
if ! "$REPO/build/build.sh" kernel "$conf" > "$log" 2>&1; then
  tail -n 60 "$log" >&2
  fail "the $conf kernel did not build"
fi

kernel="$(find "$EVN_WORK/obj" -type f -name kernel -path "*/sys/$conf/*" | head -n 1)" || true
[ -n "$kernel" ] || fail "the build finished but no kernel was found under $EVN_WORK/obj"
grep -q 'ELF 64-bit.*x86-64' <<< "$(file "$kernel")" || fail "$kernel is not an amd64 ELF kernel"

echo "PASS: $conf kernel built: $kernel ($(stat -c %s "$kernel") bytes)"
