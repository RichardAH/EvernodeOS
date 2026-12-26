#!/usr/bin/env bash
# Milestone reproducible: two builds from nothing, each with its own copy of the
# source, of this repository and of the object directories, at paths of different
# length, give the same image. The user, host name, time zone, language, umask
# and number of jobs differ too, as they would between two people's machines.
#   tests/reproducible.sh
# Both trees live in $EVN_WORK/repro. They are deleted after a pass and kept
# after a failure, to look into; the next run starts again from nothing.
# shellcheck source=tests/lib.sh
. "$(dirname "$0")/lib.sh"
need git python3 sha256sum cmp

work="$EVN_WORK/repro"
a="$work/a"
b="$work/second/build-in-a-longer-path"
image=out/evernodeos.img
jobs="${EVN_JOBS:-$(nproc)}"

"$REPO/build/fetch-upstream.sh"
commit="$(pin commit)" || fail "upstream/freebsd.json has no pinned commit"

# prepare <dir>: a fresh work directory with its own source and repository.
prepare() {
  mkdir -p "$1/work/freebsd-src" "$1/repo"
  git -C "$1/work/freebsd-src" init -q
  git -C "$1/work/freebsd-src" fetch -q --depth 1 "file://$EVN_WORK/freebsd-src" "$commit"
  git -C "$1/work/freebsd-src" -c advice.detachedHead=false checkout -q --detach FETCH_HEAD
  cp -R "$REPO/build" "$REPO/kernel" "$REPO/upstream" "$1/repo/"
}

# build <dir> <jobs> [VAR=value...]: everything from nothing to the image, the
# kernel and the userland side by side on <jobs> each. Only the variables named
# here reach the build, so nothing is shared by accident.
build() {
  local dir="$1" kernel_job world_job ok=yes
  local run=(env -i "PATH=$PATH" "HOME=$HOME" "EVN_WORK=$dir/work" "EVN_JOBS=$2" "${@:3}")
  [ -z "${EVN_LLVM_BIN:-}" ] || run+=("EVN_LLVM_BIN=$EVN_LLVM_BIN")
  run+=("$dir/repo/build/build.sh")
  { "${run[@]}" kernel && "${run[@]}" stage-kernel; } > "$dir/kernel.log" 2>&1 &
  kernel_job=$!
  { "${run[@]}" world && "${run[@]}" stage-world; } > "$dir/world.log" 2>&1 &
  world_job=$!
  wait "$kernel_job" || { tail -n 40 "$dir/kernel.log"; ok=no; }
  wait "$world_job" || { tail -n 40 "$dir/world.log"; ok=no; }
  [ "$ok" = yes ] || return 1
  "${run[@]}" image
}

# hash_of <log>: the hash from the build's last line, which has a fixed format.
hash_of() {
  tail -n 1 "$1" | sed -nE 's/^SHA256 \(evernodeos\.img\) = ([0-9a-f]{64})$/\1/p'
}

rm -rf "$work"
note "preparing two source trees in $work"
prepare "$a"
prepare "$b"

log_a="$a/image.log"
log_b="$b/image.log"
note "building both from nothing (full logs: *.log in $a and $b)"
each=$(((jobs + 3) / 4))
(umask 022; build "$a" "$each" USER=alice HOSTNAME=host-a TZ=UTC LANG=C) > "$log_a" 2>&1 &
pid_a=$!
(umask 077; build "$b" "$((each + 1))" USER=bob HOSTNAME=host-b.example.org \
  TZ=Pacific/Auckland LC_ALL=en_US.UTF-8 SOURCE_DATE_EPOCH=1) > "$log_b" 2>&1 &
pid_b=$!
trap 'kill "$pid_a" "$pid_b" 2> /dev/null || true' EXIT
trap 'exit 143' TERM INT
ok=yes
wait "$pid_a" || { tail -n 80 "$log_a" >&2; ok=no; }
wait "$pid_b" || { tail -n 80 "$log_b" >&2; ok=no; }
trap - EXIT
[ "$ok" = yes ] || fail "a build did not finish (logs: *.log in $a and $b)"

# The printed hash must be there, and be the hash of the file that was built.
hash_a="$(hash_of "$log_a")"
hash_b="$(hash_of "$log_b")"
if [ -z "$hash_a" ] || [ -z "$hash_b" ]; then
  fail "a build did not end with 'SHA256 (evernodeos.img) = <hash>'"
fi
for pair in "$a $hash_a" "$b $hash_b"; do
  [ "$(sha256sum < "${pair% *}/work/$image" | cut -d ' ' -f 1)" = "${pair##* }" ] ||
    fail "the hash the build printed is not that of ${pair% *}/work/$image"
done
echo "first build:  $hash_a"
echo "second build: $hash_b"

if [ "$hash_a" != "$hash_b" ]; then
  {
    echo "files that differ between the staged trees:"
    for s in EVERNODE/boot world world-full/boot; do
      diff -rq --no-dereference "$a/work/stage/$s" "$b/work/stage/$s" || true
    done
    echo "bytes that differ in the images: $(cmp -l "$a/work/$image" "$b/work/$image" | wc -l)"
  } >&2
  fail "the two builds gave different images (kept in $work)"
fi

rm -rf "$work"
echo "PASS: two clean builds in different paths gave the same image, SHA-256 $hash_a"
