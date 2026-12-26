#!/usr/bin/env bash
# Copy the part of an installed userland that build/world.keep names, plus the
# shared libraries those programs link against, into an empty directory.
#   build/select-world.sh FULL OUT     both are directories; OUT is replaced
# OUT gets a METALOG (owners, modes and flags) cut down to match, for makefs.
# READELF names the readelf to use.
set -euo pipefail

full="${1:?FULL directory}"
out="${2:?OUT directory}"
keep="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/world.keep"
readelf="${READELF:-readelf}"

die() { echo "select-world: $*" >&2; exit 1; }
exists() { [ -e "$full/$1" ] || [ -L "$full/$1" ]; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
list="$tmp/list"

while read -r path reason; do
  case "$path" in '' | '#'*) continue ;; esac
  [ -n "$reason" ] || die "$path has no reason in $keep"
  case "$path" in
    *'/**')
      [ -d "$full/${path%/**}" ] || die "$path is not in the build"
      (cd "$full" && find "${path%/**}" ! -type d)
      ;;
    */) [ -d "$full/$path" ] || die "$path is not in the build"; echo "${path%/}" ;;
    *)
      exists "$path" || die "$path is not in the build"
      [ -L "$full/$path" ] || [ ! -d "$full/$path" ] || die "$path is a directory"
      echo "$path"
      ;;
  esac
done < "$keep" > "$list"
dups="$(sort "$list" | uniq -d)"
[ -z "$dups" ] || die "listed twice: $dups"

# Libraries, and the libraries those need, until nothing new turns up.
cp "$list" "$tmp/scan"
while [ -s "$tmp/scan" ]; do
  : > "$tmp/found"
  while read -r path; do
    [ -f "$full/$path" ] || continue
    [ "$(head -c 4 "$full/$path" | tr -d '\0')" = $'\x7fELF' ] || continue
    needed="$("$readelf" -d "$full/$path" | sed -n 's/.*(NEEDED).*\[\(.*\)\].*/\1/p')"
    for lib in $needed; do
      if exists "lib/$lib"; then echo "lib/$lib"
      elif exists "usr/lib/$lib"; then echo "usr/lib/$lib"
      else die "$path needs $lib, which is not in the build"; fi
    done >> "$tmp/found"
  done < "$tmp/scan"
  sort -u "$tmp/found" | { grep -vxFf "$list" || true; } > "$tmp/scan"
  cat "$tmp/scan" >> "$list"
done

# A kept symlink must not dangle.
# shellcheck disable=SC2094
while read -r path; do
  [ -L "$full/$path" ] || continue
  target="$(realpath -m --relative-to="$full" "$(dirname "$full/$path")/$(readlink "$full/$path")")"
  grep -qxF "$target" "$list" || die "$path points at $target, which is not kept"
done < "$list"

rm -rf "$out"
mkdir -p "$out"
sort -o "$list" "$list"
tar -C "$full" --no-recursion -cf - -T "$list" | tar -C "$out" -xpf -

# METALOG: the kept entries and the directories above them.
awk '
  NR == FNR { while ($0 != "") { want["./" $0] = 1; if (!sub("/[^/]*$", "")) break }; next }
  /^#/ || $1 == "." || $1 in want
' "$list" "$full/METALOG" > "$out/METALOG"
