#!/usr/bin/env bash
# Assemble the bootable disk image from the staged EVERNODE kernel and minimal
# userland, without root: makefs takes owners and modes from a manifest.
#   build/image.sh TOOLS OUT [OVERLAY...]
# TOOLS is the directory with makefs and mkimg. Each OVERLAY is a directory of
# extra files for the root filesystem, after the image's own in build/image.
# GPT layout: BIOS boot code, EFI system partition, root (UFS, label evn-root).
# The same input gives the same image, bit for bit: every time in it, and the
# IDs makefs and mkimg derive from the time, come from SOURCE_DATE_EPOCH. The
# last line printed is the image's hash: "SHA256 (<file name>) = <64 hex digits>".
set -euo pipefail

: "${EVN_WORK:?EVN_WORK is not set}"
: "${SOURCE_DATE_EPOCH:?SOURCE_DATE_EPOCH is not set; run this through build/build.sh image}"
tools="${1:?TOOLS directory}"
out="${2:?OUT file}"
overlays=("$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/image" "${@:3}")
kernel="$EVN_WORK/stage/EVERNODE"
world="$EVN_WORK/stage/world"
boot="$EVN_WORK/stage/world-full/boot" # boot code that is not in the root filesystem

# Room for the kernel and userland (170 MB) and for what the box writes.
root_size=1g
# The smallest FAT32 that is valid; some firmware reads nothing but FAT32.
esp_size=33292k

die() { echo "image: $*" >&2; exit 1; }
for f in "$tools/makefs" "$tools/mkimg" "$kernel/METALOG" "$world/METALOG" "$boot/pmbr"; do
  [ -s "$f" ] || die "no $f: run build/build.sh stage-kernel and stage-world first"
done
mkdir -p "$(dirname "$out")"
tmp="$(mktemp -d "$out.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

# --- The manifest: every file with its owner and mode, and where to read it
{
  awk -v from="$world" '
    /^#/ { next }
    {
      line = $1
      for (i = 2; i <= NF; i++) if ($i !~ /^(tags|size|time)=/) line = line " " $i
      if (/ type=file/) line = line " contents=" from "/" $1
      print line
    }' "$world/METALOG"
  # The kernel is staged as evn-EVERNODE and booted as /boot/kernel. Its debug
  # files, under usr/lib/debug, stay behind.
  echo "./boot/kernel type=dir uname=root gname=wheel mode=0755"
  awk -v from="$kernel" '
    index($1, "./boot/evn-EVERNODE/") == 1 && / type=file/ {
      name = $1
      sub("/evn-EVERNODE/", "/kernel/", name)
      print name, "type=file", $3, $4, $5, "contents=" from "/" $1
    }' "$kernel/METALOG"
  for o in "${overlays[@]}"; do
    [ -d "$o" ] || die "no overlay directory $o"
    (cd "$o" && find . -type f) | while read -r f; do
      mode=0644
      [ ! -x "$o/$f" ] || mode=0755
      echo "$f type=file uname=root gname=wheel mode=$mode contents=$o/$f"
    done
  done
} | LC_ALL=C sort -u > "$tmp/manifest" # a directory must come before its files
dups="$(awk '{print $1}' "$tmp/manifest" | uniq -d)"
[ -z "$dups" ] || die "in the image twice: $dups"
grep -q '^\./boot/kernel/kernel ' "$tmp/manifest" || die "no kernel in $kernel/METALOG"

# --- The filesystems and the disk
"$tools/makefs" -T "$SOURCE_DATE_EPOCH" -t ffs -B little -Z -s "$root_size" -N "$world/etc" \
  -o version=2,softupdates=1,label=evn-root "$tmp/root" "$tmp/manifest"
mkdir -p "$tmp/esp.d/EFI/BOOT"
cp "$boot/loader.efi" "$tmp/esp.d/EFI/BOOT/BOOTX64.EFI"
"$tools/makefs" -T "$SOURCE_DATE_EPOCH" -t msdos -s "$esp_size" \
  -o fat_type=32,sectors_per_cluster=1,volume_label=EFISYS "$tmp/esp" "$tmp/esp.d"
# On 1 MiB boundaries, so writes line up with the blocks of 4K disks and SSDs.
"$tools/mkimg" -t "$SOURCE_DATE_EPOCH" -s gpt -f raw -b "$boot/pmbr" \
  -p "freebsd-boot/evn-boot:=$boot/gptboot" \
  -p "efi/evn-esp:=$tmp/esp%1m" \
  -p "freebsd-ufs/evn-root:=$tmp/root%1m" \
  -o "$tmp/disk"
mv "$tmp/disk" "$out"
echo "image: $out"
echo "SHA256 ($(basename "$out")) = $(sha256sum < "$out" | cut -d ' ' -f 1)"
