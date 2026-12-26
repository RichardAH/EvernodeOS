#!/usr/bin/env bash
# Cross-build from Linux with FreeBSD's own tools/build/make.py and the host's
# clang and lld. Output goes to $EVN_WORK/obj and is reused between runs.
#   build/build.sh kernel [KERNCONF]         KERNCONF defaults to EVERNODE
#   build/build.sh stage-kernel [KERNCONF]   lay a built kernel and its modules
#                                            out in $EVN_WORK/stage/KERNCONF
#   build/build.sh world                     userland, less what build/src.conf
#                                            leaves out
#   build/build.sh stage-world               install it in $EVN_WORK/stage/world-full,
#                                            then copy what build/world.keep
#                                            names to $EVN_WORK/stage/world
#   build/build.sh image [OUT [OVERLAY...]]  assemble the disk image from both
#                                            stages (see build/image.sh); OUT
#                                            defaults to
#                                            $EVN_WORK/out/evernodeos.img
# Needs LLVM 21; EVN_LLVM_BIN points at one outside /usr/lib/llvm-21/bin.
set -euo pipefail

: "${EVN_WORK:?EVN_WORK is not set}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$EVN_WORK/freebsd-src"
export MAKEOBJDIRPREFIX="$EVN_WORK/obj"

what="${1:-kernel}"
conf="${2:-EVERNODE}"

[ -d "$SRC/sys" ] || { echo "no source tree at $SRC; run build/fetch-upstream.sh" >&2; exit 1; }
# Userland gets its own object directory: its knobs would otherwise change the
# bootstrap tools the kernel build shares, and each would undo the other's work.
case "$what" in
  world | stage-world | image) export MAKEOBJDIRPREFIX="$EVN_WORK/obj-world" ;;
esac
mkdir -p "$MAKEOBJDIRPREFIX"

# The result must not depend on who builds, where or when. Paths are handled by
# FreeBSD's REPRODUCIBLE_BUILD knob, which is on by default. Language, time zone
# and file modes are fixed here. The dates in the image are the pinned commit's,
# but only the image step gets SOURCE_DATE_EPOCH: FreeBSD's newvers.sh reads it
# with BSD date's options, which fail on Linux, and leaves the date out without.
export LC_ALL=C TZ=UTC
unset SOURCE_DATE_EPOCH
umask 022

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
# make.py's first run builds bmake and tests it inside the source tree, where a
# kernel and a userland build started together break each other's tests. So
# that part takes turns; once bmake is there this only prints its version.
[ "$what" = image ] || flock "$EVN_WORK/.bmake.lock" \
  python3 tools/build/make.py "${common[@]}" -V MAKE_VERSION
case "$what" in
  kernel)
    # Files left from an older config can end up in the new kernel's modules (the
    # NFS trim left sources krpc.ko kept using), so that a reused directory gives
    # another image than a clean one. A new config or source starts afresh.
    kobj="$MAKEOBJDIRPREFIX$SRC/amd64.amd64/sys/$conf"
    config="$REPO/kernel/$conf"
    [ "$conf" != GENERIC ] || config="$SRC/sys/amd64/conf/GENERIC"
    inputs="$(git rev-parse HEAD) $(sha256sum < "$config")"
    if [ "$(cat "$kobj/.evn-inputs" 2> /dev/null)" != "$inputs" ]; then
      rm -rf "$kobj"
      mkdir -p "$kobj"
      echo "$inputs" > "$kobj/.evn-inputs"
    fi
    python3 tools/build/make.py "${common[@]}" kernel-toolchain
    python3 tools/build/make.py "${common[@]}" "${kern[@]}" buildkernel
    ;;
  stage-kernel)
    # FreeBSD's own installkernel, into an empty directory and without root.
    # The kernel is named evn-KERNCONF so it can sit beside a stock /boot/kernel.
    stage="$EVN_WORK/stage/$conf"
    rm -rf "$stage"
    mkdir -p "$stage"
    python3 tools/build/make.py "${common[@]}" "${kern[@]}" \
      "DESTDIR=$stage" "INSTKERNNAME=evn-$conf" installkernel
    ;;
  world)
    python3 tools/build/make.py "${common[@]}" EVN_WORLD=yes buildworld
    ;;
  stage-world)
    full="$EVN_WORK/stage/world-full"
    rm -rf "$full"
    mkdir -p "$full"
    python3 tools/build/make.py "${common[@]}" EVN_WORLD=yes \
      "DESTDIR=$full" installworld distribution
    READELF="$clang_bin/llvm-readelf" \
      "$REPO/build/select-world.sh" "$full" "$EVN_WORK/stage/world"
    ;;
  image)
    # makefs and mkimg are among the host tools buildworld makes first.
    SOURCE_DATE_EPOCH="$(git show -s --format=%ct HEAD)"
    export SOURCE_DATE_EPOCH
    "$REPO/build/image.sh" "$MAKEOBJDIRPREFIX$SRC/amd64.amd64/tmp/legacy/bin" \
      "${2:-$EVN_WORK/out/evernodeos.img}" "${@:3}"
    ;;
  *)
    echo "unknown target: $what (known: kernel, stage-kernel, world, stage-world, image)" >&2
    exit 2
    ;;
esac
