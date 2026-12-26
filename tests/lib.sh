#!/usr/bin/env bash
# Shared helpers for the checks in this directory. Source it; do not run it.
#
# Exit codes every check uses:
#   0    pass
#   77   this host cannot run the check (no KVM, nested virtualization off, a
#        host tool is missing). The forge stops and asks the owner.
#   else fail
#
# STATUS: first draft, written before it could be run against a real FreeBSD
# image. Expect to fix details: image names, nuageinit keys, root access in
# the test VM, timings.

set -euo pipefail

: "${EVN_WORK:?EVN_WORK is not set. The forge sets it; by hand: export EVN_WORK=\$HOME/evernodeos/work}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGES="$EVN_WORK/images"
RUN="$EVN_WORK/run"
mkdir -p "$IMAGES" "$RUN"

VM_USER="${VM_USER:-evn}"
VM_PORT="${VM_PORT:-2222}"
VM_MEM="${VM_MEM:-4096}"
VM_CPUS="${VM_CPUS:-2}"
VM_PID=""
VM_SERIAL=""

skip() { echo "SKIP: $*" >&2; exit 77; }
fail() { echo "FAIL: $*" >&2; exit 1; }
note() { echo "--- $*" >&2; }

need() {
  local t
  for t in "$@"; do
    command -v "$t" >/dev/null 2>&1 || skip "host tool missing: $t"
  done
}

# pin <key>: a value from upstream/freebsd.json.
pin() { jq -er --arg k "$1" '.[$k] // empty' "$REPO/upstream/freebsd.json"; }

have_kvm() { [ -r /dev/kvm ] && [ -w /dev/kvm ]; }

nested_on() {
  local f
  for f in /sys/module/kvm_intel/parameters/nested /sys/module/kvm_amd/parameters/nested; do
    if [ -r "$f" ]; then
      case "$(cat "$f")" in Y | y | 1) return 0 ;; esac
    fi
  done
  return 1
}

# stock_image: download, verify and unpack the stock FreeBSD VM image named by
# upstream/freebsd.json. Prints the path of the pristine qcow2. Cached.
stock_image() {
  need curl xz sha512sum jq
  local index name out want got
  index="$(pin vm_image_index)"
  out="$IMAGES/freebsd-$(pin release)-stock.qcow2"
  if [ ! -s "$out" ]; then
    note "looking for the cloud-init UFS image in $index"
    name="$(curl -fsSL "$index" |
      grep -oE 'FreeBSD-[0-9.]+-RELEASE-amd64-BASIC-CLOUDINIT[-.]ufs\.qcow2\.xz' |
      head -n 1)" || true
    [ -n "$name" ] || fail "no BASIC-CLOUDINIT ufs qcow2 image is listed at $index"
    note "downloading $name"
    curl -fL --retry 3 -o "$IMAGES/$name.part" "$index$name"
    curl -fsSL -o "$IMAGES/CHECKSUM.SHA512" "${index}CHECKSUM.SHA512"
    want="$(grep -F "($name)" "$IMAGES/CHECKSUM.SHA512" | awk '{print $NF}')"
    got="$(sha512sum "$IMAGES/$name.part" | awk '{print $1}')"
    if [ -z "$want" ] || [ "$want" != "$got" ]; then
      fail "checksum mismatch for $name"
    fi
    xz -dc "$IMAGES/$name.part" > "$out.part"
    mv "$out.part" "$out"
    rm -f "$IMAGES/$name.part"
  fi
  echo "$out"
}

ssh_key() {
  [ -f "$RUN/id_ed25519" ] ||
    ssh-keygen -q -t ed25519 -N '' -C evernode-test -f "$RUN/id_ed25519"
  echo "$RUN/id_ed25519"
}

# seed_iso <path>: a NoCloud config drive that lets us SSH in as $VM_USER.
seed_iso() {
  need genisoimage
  local out="$1" d key pub
  key="$(ssh_key)"
  pub="$(cat "$key.pub")"
  d="$(mktemp -d "$RUN/seed.XXXXXX")"
  printf 'instance-id: evn-test\nlocal-hostname: evn-test\n' > "$d/meta-data"
  cat > "$d/user-data" <<EOF
#cloud-config
users:
  - name: $VM_USER
    groups: wheel
    ssh_authorized_keys:
      - $pub
ssh_authorized_keys:
  - $pub
EOF
  genisoimage -quiet -output "$out" -volid cidata -joliet -rock "$d/user-data" "$d/meta-data"
  rm -rf "$d"
}

vm_stop() {
  if [ -n "${VM_PID:-}" ]; then
    kill "$VM_PID" 2>/dev/null || true
    wait "$VM_PID" 2>/dev/null || true
    VM_PID=""
  fi
}

# vm_start <name> <disk.qcow2> [seed.iso]: boot a VM in the background. It is
# stopped when the calling script exits.
vm_start() {
  need qemu-system-x86_64
  local name="$1" disk="$2" seed="${3:-}"
  local accel=(-accel tcg -cpu max)
  if have_kvm; then
    accel=(-enable-kvm -cpu host)
  else
    note "no KVM access: falling back to slow emulation"
  fi
  VM_SERIAL="$RUN/$name.serial.log"
  : > "$VM_SERIAL"
  local args=(
    -name "$name" -machine q35 "${accel[@]}"
    -m "$VM_MEM" -smp "$VM_CPUS"
    -display none -serial "file:$VM_SERIAL"
    -drive "file=$disk,if=virtio,format=qcow2"
    -netdev "user,id=n0,hostfwd=tcp:127.0.0.1:$VM_PORT-:22"
    -device "virtio-net-pci,netdev=n0"
  )
  if [ -n "$seed" ]; then
    args+=(-drive "file=$seed,media=cdrom,readonly=on")
  fi
  trap vm_stop EXIT
  trap 'exit 143' TERM INT
  qemu-system-x86_64 "${args[@]}" &
  VM_PID=$!
}

vm_ssh() {
  ssh -i "$(ssh_key)" -p "$VM_PORT" \
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o LogLevel=ERROR -o ConnectTimeout=5 -o BatchMode=yes \
    "$VM_USER@127.0.0.1" "$@"
}

# vm_root <command>: run a command as root in the VM. The stock image has no
# sudo; $VM_USER is in wheel and root has no password there, so su does not ask.
vm_root() { vm_ssh "su -m root -c $(printf '%q' "$*")"; }

# vm_scp <local> <remote>
vm_scp() {
  scp -q -i "$(ssh_key)" -P "$VM_PORT" \
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o LogLevel=ERROR -o BatchMode=yes \
    "$1" "$VM_USER@127.0.0.1:$2"
}

# vm_wait_ssh [seconds]
vm_wait_ssh() {
  local limit="${1:-300}" t=0
  until vm_ssh true < /dev/null 2>/dev/null; do
    if ! kill -0 "$VM_PID" 2>/dev/null; then
      tail -n 40 "$VM_SERIAL" >&2 || true
      fail "the VM exited before SSH came up"
    fi
    t=$((t + 5))
    if [ "$t" -ge "$limit" ]; then
      tail -n 40 "$VM_SERIAL" >&2 || true
      fail "no SSH after ${limit}s (serial log: $VM_SERIAL)"
    fi
    sleep 5
  done
}

# stock_vm_up [seconds]: boot a throwaway copy of the stock image, wait for SSH.
stock_vm_up() {
  need qemu-img
  local base disk seed
  base="$(stock_image)"
  disk="$RUN/stock-overlay.qcow2"
  seed="$RUN/stock-seed.iso"
  rm -f "$disk"
  qemu-img create -q -f qcow2 -b "$base" -F qcow2 "$disk" 24G
  seed_iso "$seed"
  vm_start stock "$disk" "$seed"
  vm_wait_ssh "${1:-600}"
}
