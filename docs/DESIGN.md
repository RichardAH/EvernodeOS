# EvernodeOS design

EvernodeOS (Evernode 2.0) runs each tenancy as its own small Linux guest on a
cut-down FreeBSD host using bhyve. It replaces the Docker-container tenancy of
Evernode 1.0.

Everything under "Settled" is decided. Everything under "Still open" is not:
do not settle an open item as a side effect of other work.

## Settled

### Hypervisor basis

- bhyve on a FreeBSD kernel, monolithic design. Both Intel VT-x and AMD SVM.
- Target hardware is reasonably modern commodity bare metal, bought or leased.
  Hosts do not pick their hardware, so the kernel keeps the stock FreeBSD
  driver set.
- The kernel config is trimmed by hand: unused protocols, filesystems and
  compatibility layers go. There is no automated tree shaking.
- Userland is minimal: no shell, no compilers, no general tools on the box.
- bhyve is a kernel module plus one userspace process per guest. That process
  is confined with jails and Capsicum.
- Device emulation offered to guests: virtio network, virtio disk, serial
  console. Which devices a guest may have is a launch setting, not a code cut.
- FreeBSD is a pinned upstream. Its source tree is never edited in place.
  Changes are kernel config, build knobs, or patch files, in that order of
  preference, so security patches stay a version bump and not a merge.

### Tenancy

- One guest per tenancy. The tenant's Docker image runs natively as the guest:
  the host unpacks the image into a disk image, and the guest is a tiny Linux
  kernel with a minimal init that mounts it and runs its start command.
- No Docker daemon inside the guest. Linux guests only.
- A small host daemon, in its own jail, listens for tenancy requests and tells
  bhyve to start or stop guests.
- Tenants are anonymous, rent by the hour, and are treated as hostile.

### Networking

- The host sees, filters and meters every packet. SR-IOV is not used.
- Up to 100 Gbit/s in total, split across tenants.
- Each guest has its own routed point-to-point link to the host. There is no
  shared layer-two segment between tenants.
- Tenants cannot reach each other over loopback or a local network. They can
  reach each other through their public addresses, and that traffic takes the
  same path, rules and metering as traffic from the internet.
- IPv6: each tenant gets its own addresses when the host has a block.
- IPv4: the host usually has one address. Each tenancy gets a fixed range of
  ports on it. Inbound on those ports forwards to the tenant, and the tenant's
  outbound connections use source ports from the same range. Port numbers are
  the same inside and outside the guest.
- Port ranges are sticky. The claim belongs to the tenant's key. After a lease
  lapses the range is held for that key before anyone else can get it, and
  ranges are reissued longest-idle first.
- The guest is told its public address and port range at start.
- pf carries the per-tenant rules, loaded at guest start and dropped at guest
  end. dummynet does rate limits. Each link is locked to its assigned
  addresses.

### Tenant policing

- The host sends numeric aggregates of each tenant's behaviour (connection
  rates, destination counts, ports, packets in and out) to an AI model that
  moderates tenants. No tenant content and no tenant-controlled strings.
- Hard thresholds catch obvious abuse first. The model handles grey cases and
  picks from a fixed set of actions: throttle, isolate, cut off.
- Where the model runs is the host's choice: the policing daemon calls a plain
  HTTP endpoint. A small CPU-only model is the option for a host that wants it
  local. There is no local GPU path.

### Build and distribution

- The ISO build is reproducible: same source, bit-for-bit identical image.
- CI in this repository builds ISOs and publishes each with its hash. Hosts
  are encouraged to build their own and compare.
- The build pins exact source commits and the compiler version.
- The ISO is identical for every host. No keys or host data are baked in.
- CI builds twice on separate runners and fails if the outputs differ.

### Management and pairing

- The box is an appliance: no shell, no SSH, no web interface. One small API
  accepts only commands signed by the operator's key.
- The console shows a read-only status screen.
- First boot shows a pairing QR code, drawn in text on serial and on VGA. It
  opens a setup wizard (a PWA published from GitHub).
- The operator's key is a passkey. The wizard connects straight to the box
  over WebRTC, with the box's self-signed certificate fingerprint carried in
  the QR. No certificate authority is involved.
- There is no recovery key. Recovery is re-pairing from the console, which
  replaces the old passkeys.

## Still open

- Guest init: crun inside the guest, or a hand-written init.
- Whether the netmap path is needed for the aggregate load.
- Kernel patching without live patching: freeze guests, reboot, thaw.
- GPU tenancies: whole-card passthrough, scrubbing between tenants, firmware.
- Wizard domain: a GitHub subdomain or an own domain in front of it.
- One passkey per box, or two.
- The exact console action that starts re-pairing.
- How long a lapsed port range is held, and whether that flexes with load.

## Development method

- A fast emulator loop (QEMU with nested virtualization) is the main test
  engine. A slower deterministic emulator and real hardware come after it.
- The loop is a regression test, not a cutter: every change must still boot a
  guest, pass traffic and hold the firewall.
- Work proceeds up the ladder in `forge/milestones.json`, one milestone at a
  time, each with a check that must pass.
