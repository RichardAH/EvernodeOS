#!/usr/bin/env bash
# Cross-build from Linux with FreeBSD's own tools/build/make.py and the host's
# clang and lld. Output goes to $EVN_WORK/obj and is reused between runs.
#   build/build.sh kernel [KERNCONF]     KERNCONF defaults to EVERNODE
# Needs LLVM 21; EVN_LLVM_BIN points at one outside /usr/lib/llvm-21/bin.
# STATUS: kernel only.
set -euo pipefail

: "${EVN_WORK:?EVN_WORK is not set}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$EVN_WORK/freebsd-src"
export MAKEOBJDIRPREFIX="$EVN_WORK/obj"

what="${1:-kernel}"
conf="${2:-EVERNODE}"

[ -d "$SRC/sys" ] || { echo "no source tree at $SRC; run build/fetch-upstream.sh" >&2; exit 1; }
mkdir -p "$MAKEOBJDIRPREFIX"

# clang and lld come from one LLVM, version 21: the one FreeBSD 15.2 itself
# ships. Older ones fail on GENERIC's modules (dtrace needs the "erets"
# instruction, which LLVM 18 and before do not know). Named here and not taken
# from PATH, so a host upgrade cannot change the compiler silently.
clang_bin="${EVN_LLVM_BIN:-/usr/lib/llvm-21/bin}"
for tool in clang clang++ clang-cpp ld.lld; do
  [ -x "$clang_bin/$tool" ] || {
    echo "missing $clang_bin/$tool: install clang-21 and lld-21 (apt.llvm.org)" >&2
    exit 1
  }
done
jobs="${EVN_JOBS:-$(nproc)}"

common=(
  "--cross-bindir=$clang_bin"
  --no-clean
  "-j$jobs"
  TARGET=amd64
  TARGET_ARCH=amd64
  "SRCCONF=$REPO/build/src.conf"
  __MAKE_CONF=/dev/null
)

kern=("KERNCONF=$conf")
# GENERIC lives in the source tree; our own configs live in kernel/.
[ "$conf" = GENERIC ] || kern+=("KERNCONFDIR=$REPO/kernel")

cd "$SRC"
case "$what" in
  kernel)
    python3 tools/build/make.py "${common[@]}" kernel-toolchain
    python3 tools/build/make.py "${common[@]}" "${kern[@]}" buildkernel
    ;;
  *)
    echo "unknown target: $what (known: kernel)" >&2
    exit 2
    ;;
esac
