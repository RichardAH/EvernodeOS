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
VM_DRIVES=() # extra QEMU -drive values, attached after the boot disk
VM_DISK="if=virtio,format=qcow2" # how the boot disk is attached
VM_NIC=virtio-net-pci            # the network card's QEMU device
VM_FORWARDS=""                   # more port forwards: ",hostfwd=..." for each
VM_ARGS=()                       # any other QEMU arguments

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

# run_logged <log name> <command...>: show the end of the log only on failure.
run_logged() {
  local log="$EVN_WORK/logs/$1.log"
  shift
  mkdir -p "$(dirname "$log")"
  note "$* (full log: $log)"
  "$@" > "$log" 2>&1 || { tail -n 40 "$log" >&2; fail "$* failed"; }
}

# build_kernel_and_world: bring both up to date and stage them. Each has its own
# object directory, so they build side by side, each on half the jobs.
build_kernel_and_world() {
  "$REPO/build/fetch-upstream.sh"
  local kernel_job world_ok=yes
  EVN_JOBS=$(((${EVN_JOBS:-$(nproc)} + 1) / 2))
  export EVN_JOBS
  {
    "$REPO/tests/build-kernel.sh" EVERNODE
    run_logged stage-kernel-EVERNODE "$REPO/build/build.sh" stage-kernel EVERNODE
  } &
  kernel_job=$!
  {
    run_logged build-world "$REPO/build/build.sh" world
    run_logged stage-world "$REPO/build/build.sh" stage-world
  } &
  wait $! || world_ok=no
  wait "$kernel_job" || fail "the EVERNODE kernel did not build"
  [ "$world_ok" = yes ] || fail "the userland did not build"
}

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
    -drive "file=$disk,$VM_DISK"
    -netdev "user,id=n0,hostfwd=tcp:127.0.0.1:$VM_PORT-:22$VM_FORWARDS"
    -device "$VM_NIC,netdev=n0"
  )
  if [ -n "$seed" ]; then
    args+=(-drive "file=$seed,media=cdrom,readonly=on")
  fi
  local d
  for d in "${VM_DRIVES[@]}"; do args+=(-drive "$d"); done
  args+=("${VM_ARGS[@]}")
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

# vm_boottime: when the VM's kernel started, in seconds since the epoch.
vm_boottime() {
  vm_ssh sysctl -n kern.boottime < /dev/null | sed -n 's/^{ sec = \([0-9]*\),.*/\1/p'
}

# vm_reboot [seconds]: restart the running VM and wait until SSH answers from
# the new boot, not from the old one on its way down.
vm_reboot() {
  local limit="${1:-300}" t=0 before now
  before="$(vm_boottime)" || true
  [[ "$before" =~ ^[0-9]+$ ]] || fail "the VM did not report its boot time"
  vm_root "shutdown -r now" < /dev/null > /dev/null 2>&1 || true
  while :; do
    now="$(vm_boottime 2>/dev/null)" || now=""
    # A few seconds of slack: a clock correction also moves the boot time.
    if [[ "$now" =~ ^[0-9]+$ ]] && [ "$now" -gt $((before + 5)) ]; then return 0; fi
    kill -0 "$VM_PID" 2>/dev/null || fail "the VM exited during the reboot (serial log: $VM_SERIAL)"
    t=$((t + 3))
    if [ "$t" -ge "$limit" ]; then
      tail -n 40 "$VM_SERIAL" >&2 || true
      fail "the VM did not come back ${limit}s after a reboot (serial log: $VM_SERIAL)"
    fi
    sleep 3
  done
}

# need_bhyve: skip unless bhyve can run guests inside the test VM.
need_bhyve() {
  have_kvm || skip "no access to /dev/kvm: bhyve needs hardware virtualization inside the test VM"
  nested_on || skip "nested virtualization is off (see /sys/module/kvm_*/parameters/nested)"
  need qemu-img curl
}

# guest_image: download the Linux guest image. Prints its path. Cached.
guest_image() {
  # shellcheck source=tests/guest/guest.env
  . "$REPO/tests/guest/guest.env"
  local guest="$IMAGES/linux-guest.raw"
  if [ ! -s "$guest" ]; then
    note "downloading the Linux guest image"
    curl -fL --retry 3 -o "$guest.dl" "$GUEST_IMAGE_URL"
    qemu-img convert -O raw "$guest.dl" "$guest.part"
    mv "$guest.part" "$guest"
    rm -f "$guest.dl"
  fi
  echo "$guest"
}

# bhyve_guest_boots <console.log>: boot the Linux guest under bhyve in the
# running VM; fail unless its serial console reaches a login prompt.
bhyve_guest_boots() {
  local console="$1" guest fw="$IMAGES/BHYVE_UEFI.fd"
  guest="$(guest_image)"
  note "copying the guest image into the VM"
  vm_scp "$guest" /var/tmp/guest.raw
  vm_scp "$REPO/tests/guest/run-under-bhyve.sh" /var/tmp/run-under-bhyve.sh
  # The guest firmware is cached after the first run.
  if [ -s "$fw" ]; then vm_scp "$fw" /var/tmp/BHYVE_UEFI.fd; fi

  note "booting the guest under bhyve"
  vm_root "sh /var/tmp/run-under-bhyve.sh /var/tmp/guest.raw" < /dev/null > "$console" 2>&1 || true
  tail -n 25 "$console"
  echo

  grep -q 'login:' "$console" ||
    fail "the Linux guest did not reach a login prompt under bhyve (console: $console)"
  if [ ! -s "$fw" ]; then
    vm_ssh "cat /var/tmp/BHYVE_UEFI.fd" < /dev/null > "$fw.part"
    mv "$fw.part" "$fw"
  fi
}

# guest_firmware: the UEFI firmware bhyve starts guests with. Prints its path.
# Cached; the first time, the stock FreeBSD VM fetches it with pkg.
guest_firmware() {
  local fw="$IMAGES/BHYVE_UEFI.fd"
  if [ ! -s "$fw" ]; then
    note "fetching the guest firmware in the stock VM"
    (
      stock_vm_up 600 >&2
      vm_root "env ASSUME_ALWAYS_YES=yes pkg install -y bhyve-firmware" < /dev/null >&2
      vm_ssh "cat /usr/local/share/uefi-firmware/BHYVE_UEFI.fd" < /dev/null > "$fw.part"
    )
    [ -s "$fw.part" ] || fail "no guest firmware from the bhyve-firmware package"
    mv "$fw.part" "$fw"
  fi
  echo "$fw"
}
