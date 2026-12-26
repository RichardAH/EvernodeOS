#!/usr/bin/env node
'use strict';
/*
 * EvernodeOS forge: one file, no npm dependencies.
 *
 *   node evernode-forge.js            set up the host, clone and seed the repo, then
 *                                     start the agent loop and the dashboard
 *   node evernode-forge.js doctor     only check the host and print what is missing
 *   node evernode-forge.js --help
 *
 * What it does
 *   1. Checks the host (KVM, nested virtualization, disk, tools) and installs
 *      missing packages with apt.
 *   2. Clones the repository and, if it has not been seeded, writes the initial
 *      codebase into the working tree.
 *   3. Walks the ladder in forge/milestones.json. For the first milestone that
 *      has not passed: run its check; on failure hand the failure to Claude Code
 *      (headless); when the check passes, turn the working-tree diff into a
 *      proposed change.
 *   4. Holds each proposed change at the gate. Approve it (it is committed,
 *      pushed, opened as a pull request and merged), push back with a comment
 *      (the agent revises it), or discard it. The gate can also be set to auto.
 *   5. Serves a dashboard for all of the above.
 *
 * The agent never commits or pushes. Only this script does, and only the exact
 * tree that was shown at the gate.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const VERSION = '0.1.0';

// ───────────────────────────── embedded files ─────────────────────────────
// The initial codebase written into an unseeded repository, one array of lines per file.
const SEED = {
  ".gitignore": [
    "# Images, source trees, object files and logs belong in $EVN_WORK, not here.",
    "/work/",
    "*.qcow2",
    "*.raw",
    "*.img",
    "*.iso",
    "*.part",
    "node_modules/",
    ".DS_Store",
    ""
  ].join("\n"),
  "CLAUDE.md": [
    "# Rules for agents working in this repository",
    "",
    "Read `docs/DESIGN.md` first. Items under \"Settled\" are decided. Items under",
    "\"Still open\" are the owner's to decide: do not settle one as a side effect.",
    "",
    "## How work lands",
    "",
    "- You never commit, push, create branches, or open pull requests. The forge",
    "  (`tools/forge.js`) shows your working-tree changes to the owner and lands",
    "  them after review.",
    "- Work on one milestone at a time, the one named in your brief. Keep the",
    "  change as small as the milestone allows.",
    "- End every run with a short summary: what you changed, why, what you ran to",
    "  verify it, and what is still uncertain.",
    "- If you cannot continue without something only the owner can provide (a host",
    "  package, a BIOS setting, a decision), start your final message with",
    "  `BLOCKED:` and say exactly what is needed.",
    "",
    "## Boundaries",
    "",
    "- No `sudo`. Change nothing outside this repository and `$EVN_WORK`.",
    "- Large or generated things (images, source trees, object files, logs) live",
    "  under `$EVN_WORK`, never in the repository.",
    "- FreeBSD is pinned in `upstream/freebsd.json`. Never edit files under",
    "  `$EVN_WORK/freebsd-src`. Express a change as kernel config (`kernel/`), a",
    "  build knob (`build/src.conf`), or, last, a patch file under `patches/` with",
    "  a comment saying why config could not do it.",
    "- Keep the stock driver set. Trim protocols, filesystems and compatibility",
    "  layers, one removal per change, each with a test that still passes.",
    "",
    "## Checks",
    "",
    "- Every milestone in `forge/milestones.json` has a `check` command, run from",
    "  the repository root. Exit 0 is a pass. Exit 77 means this host cannot run",
    "  the check (no KVM, nested virtualization off, a host tool missing). Any",
    "  other exit is a failure.",
    "- The forge runs the check after you finish. Run it yourself when it is quick;",
    "  do not sit through a long build twice.",
    "- Never weaken a check to make it pass. If a check is wrong, fix it and say so",
    "  in your summary. The owner reviews every change under `tests/` and `forge/`.",
    "- A milestone whose check is `tests/todo.sh` has no check yet. Writing a real",
    "  one is part of that milestone.",
    "",
    "## Style",
    "",
    "- Shell scripts: bash, `set -euo pipefail`, clean under `shellcheck`.",
    "- Build and test steps must be safe to re-run and should reuse cached work.",
    "- Say what a script does at its top, in two or three lines.",
    "- Several scripts here are first drafts written before they could be run.",
    "  Treat them as a starting point, not as known-good.",
    ""
  ].join("\n"),
  "README.md": [
    "# EvernodeOS",
    "",
    "A cut-down FreeBSD and bhyve host that runs each tenancy as its own small",
    "Linux guest. The design is in [docs/DESIGN.md](docs/DESIGN.md).",
    "",
    "## Layout",
    "",
    "| Path | What it holds |",
    "| --- | --- |",
    "| `docs/DESIGN.md` | Settled decisions and open questions |",
    "| `forge/milestones.json` | The ladder of milestones, each with a check |",
    "| `upstream/freebsd.json` | The pinned FreeBSD release and commit |",
    "| `kernel/EVERNODE` | Kernel configuration |",
    "| `build/` | Fetch and build scripts, userland build knobs |",
    "| `tests/` | The checks, and the QEMU harness they share |",
    "| `tools/forge.js` | The bench: agent loop, review gate and dashboard |",
    "| `CLAUDE.md` | Rules for agents working here |",
    "",
    "Images, the FreeBSD source tree, object files and logs live outside the",
    "repository, in the work directory (`$EVN_WORK`).",
    "",
    "## Running the bench",
    "",
    "```",
    "node tools/forge.js",
    "```",
    "",
    "It checks the host, installs missing tools, then walks the ladder: run the",
    "milestone's check, let the agent work on a failure, show you the resulting",
    "change, and land it as a pull request once it is approved. Open the link it",
    "prints to see progress and review changes. `node tools/forge.js --help` lists",
    "the options.",
    "",
    "## Running a check by hand",
    "",
    "```",
    "export EVN_WORK=$HOME/evernodeos/work",
    "tests/stock-boot.sh",
    "```",
    "",
    "Exit 0 is a pass, 77 means the host cannot run the check, anything else is a",
    "failure.",
    ""
  ].join("\n"),
  "build/build.sh": [
    "#!/usr/bin/env bash",
    "# Cross-build from Linux with FreeBSD's own tools/build/make.py and the host's",
    "# clang and lld. Output goes to $EVN_WORK/obj and is reused between runs.",
    "#   build/build.sh kernel [KERNCONF]     KERNCONF defaults to EVERNODE",
    "# STATUS: first draft, kernel only, not yet run.",
    "set -euo pipefail",
    "",
    ": \"${EVN_WORK:?EVN_WORK is not set}\"",
    "REPO=\"$(cd \"$(dirname \"${BASH_SOURCE[0]}\")/..\" && pwd)\"",
    "SRC=\"$EVN_WORK/freebsd-src\"",
    "export MAKEOBJDIRPREFIX=\"$EVN_WORK/obj\"",
    "",
    "what=\"${1:-kernel}\"",
    "conf=\"${2:-EVERNODE}\"",
    "",
    "[ -d \"$SRC/sys\" ] || { echo \"no source tree at $SRC; run build/fetch-upstream.sh\" >&2; exit 1; }",
    "mkdir -p \"$MAKEOBJDIRPREFIX\"",
    "",
    "clang_bin=\"$(dirname \"$(readlink -f \"$(command -v clang)\")\")\"",
    "jobs=\"${EVN_JOBS:-$(nproc)}\"",
    "",
    "common=(",
    "  \"--cross-bindir=$clang_bin\"",
    "  \"-j$jobs\"",
    "  TARGET=amd64",
    "  TARGET_ARCH=amd64",
    "  \"SRCCONF=$REPO/build/src.conf\"",
    "  __MAKE_CONF=/dev/null",
    ")",
    "",
    "kern=(\"KERNCONF=$conf\")",
    "# GENERIC lives in the source tree; our own configs live in kernel/.",
    "[ \"$conf\" = GENERIC ] || kern+=(\"KERNCONFDIR=$REPO/kernel\")",
    "",
    "cd \"$SRC\"",
    "case \"$what\" in",
    "  kernel)",
    "    python3 tools/build/make.py \"${common[@]}\" kernel-toolchain",
    "    python3 tools/build/make.py \"${common[@]}\" \"${kern[@]}\" buildkernel",
    "    ;;",
    "  *)",
    "    echo \"unknown target: $what (known: kernel)\" >&2",
    "    exit 2",
    "    ;;",
    "esac",
    ""
  ].join("\n"),
  "build/fetch-upstream.sh": [
    "#!/usr/bin/env bash",
    "# Fetch the pinned FreeBSD source into $EVN_WORK/freebsd-src.",
    "#   build/fetch-upstream.sh         check out the commit pinned in upstream/freebsd.json",
    "#   build/fetch-upstream.sh --pin   resolve the release tag and record its commit as the pin",
    "# The source tree is never edited: changes live in kernel/, build/ and patches/.",
    "set -euo pipefail",
    "",
    ": \"${EVN_WORK:?EVN_WORK is not set}\"",
    "REPO=\"$(cd \"$(dirname \"${BASH_SOURCE[0]}\")/..\" && pwd)\"",
    "PIN=\"$REPO/upstream/freebsd.json\"",
    "SRC=\"$EVN_WORK/freebsd-src\"",
    "",
    "get() { jq -er --arg k \"$1\" '.[$k] // empty' \"$PIN\"; }",
    "",
    "url=\"$(get repo)\"",
    "tag=\"$(get tag)\"",
    "",
    "if [ ! -d \"$SRC/.git\" ]; then",
    "  echo \"--- cloning $url at $tag\" >&2",
    "  git clone --depth 1 --branch \"$tag\" \"$url\" \"$SRC\"",
    "fi",
    "",
    "if [ \"${1:-}\" = \"--pin\" ]; then",
    "  git -C \"$SRC\" fetch --depth 1 origin \"refs/tags/$tag:refs/tags/$tag\"",
    "  commit=\"$(git -C \"$SRC\" rev-parse \"refs/tags/$tag^{commit}\")\"",
    "  tmp=\"$PIN.tmp\"",
    "  jq --arg c \"$commit\" '.commit = $c' \"$PIN\" > \"$tmp\"",
    "  mv \"$tmp\" \"$PIN\"",
    "  echo \"pinned $tag at $commit\"",
    "  exit 0",
    "fi",
    "",
    "commit=\"$(get commit)\" || {",
    "  echo \"no commit is pinned yet; run: build/fetch-upstream.sh --pin\" >&2",
    "  exit 1",
    "}",
    "",
    "if [ \"$(git -C \"$SRC\" rev-parse HEAD)\" != \"$commit\" ]; then",
    "  echo \"--- fetching pinned commit $commit\" >&2",
    "  git -C \"$SRC\" fetch --depth 1 origin \"$commit\"",
    "  git -C \"$SRC\" checkout -q --detach \"$commit\"",
    "fi",
    "echo \"$SRC is at $commit\"",
    ""
  ].join("\n"),
  "build/src.conf": [
    "#",
    "# Userland build knobs for EvernodeOS (see src.conf(5)).",
    "#",
    "# Empty on purpose: the minimal-world milestone adds WITHOUT_* knobs here, a",
    "# few at a time, each explained and each with the checks still passing.",
    "#",
    ""
  ].join("\n"),
  "docs/DESIGN.md": [
    "# EvernodeOS design",
    "",
    "EvernodeOS (Evernode 2.0) runs each tenancy as its own small Linux guest on a",
    "cut-down FreeBSD host using bhyve. It replaces the Docker-container tenancy of",
    "Evernode 1.0.",
    "",
    "Everything under \"Settled\" is decided. Everything under \"Still open\" is not:",
    "do not settle an open item as a side effect of other work.",
    "",
    "## Settled",
    "",
    "### Hypervisor basis",
    "",
    "- bhyve on a FreeBSD kernel, monolithic design. Both Intel VT-x and AMD SVM.",
    "- Target hardware is reasonably modern commodity bare metal, bought or leased.",
    "  Hosts do not pick their hardware, so the kernel keeps the stock FreeBSD",
    "  driver set.",
    "- The kernel config is trimmed by hand: unused protocols, filesystems and",
    "  compatibility layers go. There is no automated tree shaking.",
    "- Userland is minimal: no shell, no compilers, no general tools on the box.",
    "- bhyve is a kernel module plus one userspace process per guest. That process",
    "  is confined with jails and Capsicum.",
    "- Device emulation offered to guests: virtio network, virtio disk, serial",
    "  console. Which devices a guest may have is a launch setting, not a code cut.",
    "- FreeBSD is a pinned upstream. Its source tree is never edited in place.",
    "  Changes are kernel config, build knobs, or patch files, in that order of",
    "  preference, so security patches stay a version bump and not a merge.",
    "",
    "### Tenancy",
    "",
    "- One guest per tenancy. The tenant's Docker image runs natively as the guest:",
    "  the host unpacks the image into a disk image, and the guest is a tiny Linux",
    "  kernel with a minimal init that mounts it and runs its start command.",
    "- No Docker daemon inside the guest. Linux guests only.",
    "- A small host daemon, in its own jail, listens for tenancy requests and tells",
    "  bhyve to start or stop guests.",
    "- Tenants are anonymous, rent by the hour, and are treated as hostile.",
    "",
    "### Networking",
    "",
    "- The host sees, filters and meters every packet. SR-IOV is not used.",
    "- Up to 100 Gbit/s in total, split across tenants.",
    "- Each guest has its own routed point-to-point link to the host. There is no",
    "  shared layer-two segment between tenants.",
    "- Tenants cannot reach each other over loopback or a local network. They can",
    "  reach each other through their public addresses, and that traffic takes the",
    "  same path, rules and metering as traffic from the internet.",
    "- IPv6: each tenant gets its own addresses when the host has a block.",
    "- IPv4: the host usually has one address. Each tenancy gets a fixed range of",
    "  ports on it. Inbound on those ports forwards to the tenant, and the tenant's",
    "  outbound connections use source ports from the same range. Port numbers are",
    "  the same inside and outside the guest.",
    "- Port ranges are sticky. The claim belongs to the tenant's key. After a lease",
    "  lapses the range is held for that key before anyone else can get it, and",
    "  ranges are reissued longest-idle first.",
    "- The guest is told its public address and port range at start.",
    "- pf carries the per-tenant rules, loaded at guest start and dropped at guest",
    "  end. dummynet does rate limits. Each link is locked to its assigned",
    "  addresses.",
    "",
    "### Tenant policing",
    "",
    "- The host sends numeric aggregates of each tenant's behaviour (connection",
    "  rates, destination counts, ports, packets in and out) to an AI model that",
    "  moderates tenants. No tenant content and no tenant-controlled strings.",
    "- Hard thresholds catch obvious abuse first. The model handles grey cases and",
    "  picks from a fixed set of actions: throttle, isolate, cut off.",
    "- Where the model runs is the host's choice: the policing daemon calls a plain",
    "  HTTP endpoint. A small CPU-only model is the option for a host that wants it",
    "  local. There is no local GPU path.",
    "",
    "### Build and distribution",
    "",
    "- The ISO build is reproducible: same source, bit-for-bit identical image.",
    "- CI in this repository builds ISOs and publishes each with its hash. Hosts",
    "  are encouraged to build their own and compare.",
    "- The build pins exact source commits and the compiler version.",
    "- The ISO is identical for every host. No keys or host data are baked in.",
    "- CI builds twice on separate runners and fails if the outputs differ.",
    "",
    "### Management and pairing",
    "",
    "- The box is an appliance: no shell, no SSH, no web interface. One small API",
    "  accepts only commands signed by the operator's key.",
    "- The console shows a read-only status screen.",
    "- First boot shows a pairing QR code, drawn in text on serial and on VGA. It",
    "  opens a setup wizard (a PWA published from GitHub).",
    "- The operator's key is a passkey. The wizard connects straight to the box",
    "  over WebRTC, with the box's self-signed certificate fingerprint carried in",
    "  the QR. No certificate authority is involved.",
    "- There is no recovery key. Recovery is re-pairing from the console, which",
    "  replaces the old passkeys.",
    "",
    "## Still open",
    "",
    "- Guest init: crun inside the guest, or a hand-written init.",
    "- Whether the netmap path is needed for the aggregate load.",
    "- Kernel patching without live patching: freeze guests, reboot, thaw.",
    "- GPU tenancies: whole-card passthrough, scrubbing between tenants, firmware.",
    "- Wizard domain: a GitHub subdomain or an own domain in front of it.",
    "- One passkey per box, or two.",
    "- The exact console action that starts re-pairing.",
    "- How long a lapsed port range is held, and whether that flexes with load.",
    "",
    "## Development method",
    "",
    "- A fast emulator loop (QEMU with nested virtualization) is the main test",
    "  engine. A slower deterministic emulator and real hardware come after it.",
    "- The loop is a regression test, not a cutter: every change must still boot a",
    "  guest, pass traffic and hold the firewall.",
    "- Work proceeds up the ladder in `forge/milestones.json`, one milestone at a",
    "  time, each with a check that must pass.",
    ""
  ].join("\n"),
  "forge/milestones.json": [
    "{",
    "  \"comment\": \"The ladder. The forge works on the first milestone that has not passed. 'check' runs from the repository root: exit 0 passes, 77 means the host cannot run it, anything else fails.\",",
    "  \"milestones\": [",
    "    {",
    "      \"id\": \"stock-boot\",",
    "      \"title\": \"Stock FreeBSD boots under QEMU\",",
    "      \"goal\": \"The pinned stock FreeBSD release VM image boots under QEMU on this host and answers over SSH, with no manual steps. The harness in tests/lib.sh is a first draft that has never been run: make it work against the real image (image name, cloud-init/nuageinit keys, how the test user gets root, timings). Keep downloads cached under $EVN_WORK/images and verify their checksums.\",",
    "      \"check\": \"tests/stock-boot.sh\",",
    "      \"timeoutMin\": 40",
    "    },",
    "    {",
    "      \"id\": \"stock-bhyve\",",
    "      \"title\": \"A Linux guest runs under stock bhyve\",",
    "      \"goal\": \"Inside the stock FreeBSD test VM, load vmm and boot a Linux guest under bhyve until it shows a login prompt on its serial console. This proves nested virtualization on this host and gives a known-good baseline before anything is trimmed. Use virtio block and a serial console only. tests/stock-bhyve.sh and tests/guest/ are first drafts.\",",
    "      \"check\": \"tests/stock-bhyve.sh\",",
    "      \"timeoutMin\": 60",
    "    },",
    "    {",
    "      \"id\": \"pin-upstream\",",
    "      \"title\": \"The FreeBSD source is pinned\",",
    "      \"goal\": \"Fetch the FreeBSD source for the release tag in upstream/freebsd.json into $EVN_WORK/freebsd-src and record the tag's exact commit in upstream/freebsd.json (build/fetch-upstream.sh --pin). Confirm the tag name and branch are right for this release and that the pinned commit matches the stock VM image's release. The source tree must stay unmodified.\",",
    "      \"check\": \"tests/pin-upstream.sh\",",
    "      \"timeoutMin\": 40",
    "    },",
    "    {",
    "      \"id\": \"build-kernel\",",
    "      \"title\": \"The stock kernel builds from the pinned source on this host\",",
    "      \"goal\": \"Cross-build the unmodified GENERIC amd64 kernel from the pinned source on Linux with FreeBSD's tools/build/make.py and the host's clang and lld. build/build.sh is a first draft. If the host's LLVM is too old or too new for this release, say which version is needed (start the summary with BLOCKED: if a host package must be installed). The build must be re-runnable and reuse $EVN_WORK/obj.\",",
    "      \"check\": \"tests/build-kernel.sh GENERIC\",",
    "      \"timeoutMin\": 180",
    "    },",
    "    {",
    "      \"id\": \"boot-built-kernel\",",
    "      \"title\": \"The test VM boots the kernel we built\",",
    "      \"goal\": \"Install the GENERIC kernel built in the previous milestone into the stock test VM beside its own kernel, boot it, and show that uname reports our build and that a Linux guest still runs under bhyve on it. Write the check.\",",
    "      \"check\": \"tests/todo.sh boot-built-kernel\",",
    "      \"timeoutMin\": 90",
    "    },",
    "    {",
    "      \"id\": \"evernode-kernel\",",
    "      \"title\": \"The EVERNODE kernel builds, boots and runs a guest\",",
    "      \"goal\": \"Build kernel/EVERNODE (GENERIC with nothing removed yet), boot it in the test VM and run the bhyve guest check on it. Then propose the first trims as separate, small changes: network protocols and compatibility layers a hypervisor appliance does not use. Keep every driver. Each trim needs the boot-and-guest check to stay green. Write the check.\",",
    "      \"check\": \"tests/todo.sh evernode-kernel\",",
    "      \"timeoutMin\": 180",
    "    },",
    "    {",
    "      \"id\": \"minimal-world\",",
    "      \"title\": \"A minimal userland builds\",",
    "      \"goal\": \"Build a userland from the pinned source with build/src.conf knobs that leave out compilers, debuggers, mail, games and other general tools, keeping what bhyve, pf, dummynet, jails and boot need. List what is left and why. No shell on the final image is a later milestone; here the aim is a small, explained set. Write the check.\",",
    "      \"check\": \"tests/todo.sh minimal-world\",",
    "      \"timeoutMin\": 360",
    "    },",
    "    {",
    "      \"id\": \"image\",",
    "      \"title\": \"A bootable image is assembled and runs a guest\",",
    "      \"goal\": \"Assemble a bootable disk image from the EVERNODE kernel and the minimal userland without root (FreeBSD's makefs and mkimg, built as host tools). It must boot under QEMU on both BIOS and UEFI, load vmm, and run the Linux guest to a login prompt. Write the check.\",",
    "      \"check\": \"tests/todo.sh image\",",
    "      \"timeoutMin\": 240",
    "    },",
    "    {",
    "      \"id\": \"reproducible\",",
    "      \"title\": \"Two clean builds give the same image\",",
    "      \"goal\": \"Build the image twice from clean object directories, in different paths, and get the same SHA-256. Find and remove every source of difference (timestamps, build paths, file ordering, host names). Print the hash in one fixed format at the end of the build. Write the check.\",",
    "      \"check\": \"tests/todo.sh reproducible\",",
    "      \"timeoutMin\": 600",
    "    },",
    "    {",
    "      \"id\": \"regression\",",
    "      \"title\": \"Regression suite: guest boots, traffic flows, firewall holds\",",
    "      \"goal\": \"One command that boots the image, starts two guests on routed point-to-point links, and proves: each guest reaches the outside, the guests cannot reach each other on any local path, they can reach each other through their public addresses, and a per-guest pf rule and a dummynet limit both take effect. This becomes the gate every later change must pass. Write the check.\",",
    "      \"check\": \"tests/todo.sh regression\",",
    "      \"timeoutMin\": 240",
    "    }",
    "  ]",
    "}",
    ""
  ].join("\n"),
  "kernel/EVERNODE": [
    "#",
    "# EVERNODE -- kernel configuration for EvernodeOS hosts.",
    "#",
    "# Policy (docs/DESIGN.md): keep the stock GENERIC driver set, because hosts do",
    "# not choose their hardware. Trim network protocols, filesystems and",
    "# compatibility layers that a hypervisor appliance never uses.",
    "#",
    "# Nothing is removed yet. Each removal lands as its own change, together with",
    "# a check showing that the image still boots, a guest still runs and traffic",
    "# still flows.",
    "#",
    "",
    "include\t\tGENERIC",
    "ident\t\tEVERNODE",
    ""
  ].join("\n"),
  "tests/build-kernel.sh": [
    "#!/usr/bin/env bash",
    "# Milestone build-kernel: a kernel builds from the pinned source on this host.",
    "#   tests/build-kernel.sh [KERNCONF]     KERNCONF defaults to GENERIC",
    "# shellcheck source=tests/lib.sh",
    ". \"$(dirname \"$0\")/lib.sh\"",
    "need clang ld.lld python3 file",
    "",
    "conf=\"${1:-GENERIC}\"",
    "log=\"$EVN_WORK/logs/build-kernel-$conf.log\"",
    "mkdir -p \"$(dirname \"$log\")\"",
    "",
    "\"$REPO/build/fetch-upstream.sh\"",
    "",
    "note \"building the $conf kernel (full log: $log)\"",
    "if ! \"$REPO/build/build.sh\" kernel \"$conf\" > \"$log\" 2>&1; then",
    "  tail -n 60 \"$log\" >&2",
    "  fail \"the $conf kernel did not build\"",
    "fi",
    "",
    "kernel=\"$(find \"$EVN_WORK/obj\" -type f -name kernel -path \"*/sys/$conf/*\" | head -n 1)\" || true",
    "[ -n \"$kernel\" ] || fail \"the build finished but no kernel was found under $EVN_WORK/obj\"",
    "grep -q 'ELF 64-bit.*x86-64' <<< \"$(file \"$kernel\")\" || fail \"$kernel is not an amd64 ELF kernel\"",
    "",
    "echo \"PASS: $conf kernel built: $kernel ($(stat -c %s \"$kernel\") bytes)\"",
    ""
  ].join("\n"),
  "tests/guest/guest.env": [
    "# The Linux guest used by the bhyve checks. It must boot from UEFI and put a",
    "# login prompt on its first serial port. Sourced by the checks.",
    "# shellcheck shell=bash disable=SC2034",
    "GUEST_IMAGE_URL=\"https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2\"",
    ""
  ].join("\n"),
  "tests/guest/run-under-bhyve.sh": [
    "#!/bin/sh",
    "# Runs as root inside the FreeBSD test VM. Boots a raw disk image under bhyve",
    "# with virtio block and a serial console, waits for a login prompt or a time",
    "# limit, then stops the guest and prints its console.",
    "#   run-under-bhyve.sh <image.raw> [seconds]",
    "# STATUS: first draft, not yet run.",
    "set -eu",
    "",
    "img=\"$1\"",
    "limit=\"${2:-240}\"",
    "vm=evn-guest",
    "log=\"/var/tmp/$vm.console\"",
    "fw=/usr/local/share/uefi-firmware/BHYVE_UEFI.fd",
    "",
    "kldload -n vmm",
    "",
    "if [ ! -f \"$fw\" ]; then",
    "  env ASSUME_ALWAYS_YES=yes pkg install -y bhyve-firmware > /dev/null",
    "fi",
    "[ -f \"$fw\" ] || { echo \"UEFI firmware for bhyve not found at $fw\" >&2; exit 1; }",
    "",
    "bhyvectl --vm=\"$vm\" --destroy 2> /dev/null || true",
    ": > \"$log\"",
    "",
    "bhyve -c 1 -m 1024M -H -A -P \\",
    "  -s 0:0,hostbridge \\",
    "  -s 31:0,lpc \\",
    "  -s 2:0,virtio-blk,\"$img\" \\",
    "  -l com1,stdio \\",
    "  -l bootrom,\"$fw\" \\",
    "  \"$vm\" > \"$log\" 2>&1 < /dev/null &",
    "pid=$!",
    "",
    "t=0",
    "while [ \"$t\" -lt \"$limit\" ]; do",
    "  if grep -q 'login:' \"$log\"; then",
    "    break",
    "  fi",
    "  kill -0 \"$pid\" 2> /dev/null || break",
    "  sleep 3",
    "  t=$((t + 3))",
    "done",
    "",
    "kill \"$pid\" 2> /dev/null || true",
    "bhyvectl --vm=\"$vm\" --destroy 2> /dev/null || true",
    "cat \"$log\"",
    ""
  ].join("\n"),
  "tests/lib.sh": [
    "#!/usr/bin/env bash",
    "# Shared helpers for the checks in this directory. Source it; do not run it.",
    "#",
    "# Exit codes every check uses:",
    "#   0    pass",
    "#   77   this host cannot run the check (no KVM, nested virtualization off, a",
    "#        host tool is missing). The forge stops and asks the owner.",
    "#   else fail",
    "#",
    "# STATUS: first draft, written before it could be run against a real FreeBSD",
    "# image. Expect to fix details: image names, nuageinit keys, root access in",
    "# the test VM, timings.",
    "",
    "set -euo pipefail",
    "",
    ": \"${EVN_WORK:?EVN_WORK is not set. The forge sets it; by hand: export EVN_WORK=\\$HOME/evernodeos/work}\"",
    "REPO=\"$(cd \"$(dirname \"${BASH_SOURCE[0]}\")/..\" && pwd)\"",
    "IMAGES=\"$EVN_WORK/images\"",
    "RUN=\"$EVN_WORK/run\"",
    "mkdir -p \"$IMAGES\" \"$RUN\"",
    "",
    "VM_USER=\"${VM_USER:-evn}\"",
    "VM_PORT=\"${VM_PORT:-2222}\"",
    "VM_MEM=\"${VM_MEM:-4096}\"",
    "VM_CPUS=\"${VM_CPUS:-2}\"",
    "VM_PID=\"\"",
    "VM_SERIAL=\"\"",
    "",
    "skip() { echo \"SKIP: $*\" >&2; exit 77; }",
    "fail() { echo \"FAIL: $*\" >&2; exit 1; }",
    "note() { echo \"--- $*\" >&2; }",
    "",
    "need() {",
    "  local t",
    "  for t in \"$@\"; do",
    "    command -v \"$t\" >/dev/null 2>&1 || skip \"host tool missing: $t\"",
    "  done",
    "}",
    "",
    "# pin <key>: a value from upstream/freebsd.json.",
    "pin() { jq -er --arg k \"$1\" '.[$k] // empty' \"$REPO/upstream/freebsd.json\"; }",
    "",
    "have_kvm() { [ -r /dev/kvm ] && [ -w /dev/kvm ]; }",
    "",
    "nested_on() {",
    "  local f",
    "  for f in /sys/module/kvm_intel/parameters/nested /sys/module/kvm_amd/parameters/nested; do",
    "    if [ -r \"$f\" ]; then",
    "      case \"$(cat \"$f\")\" in Y | y | 1) return 0 ;; esac",
    "    fi",
    "  done",
    "  return 1",
    "}",
    "",
    "# stock_image: download, verify and unpack the stock FreeBSD VM image named by",
    "# upstream/freebsd.json. Prints the path of the pristine qcow2. Cached.",
    "stock_image() {",
    "  need curl xz sha512sum jq",
    "  local index name out want got",
    "  index=\"$(pin vm_image_index)\"",
    "  out=\"$IMAGES/freebsd-$(pin release)-stock.qcow2\"",
    "  if [ ! -s \"$out\" ]; then",
    "    note \"looking for the cloud-init UFS image in $index\"",
    "    name=\"$(curl -fsSL \"$index\" |",
    "      grep -oE 'FreeBSD-[0-9.]+-RELEASE-amd64-BASIC-CLOUDINIT[-.]ufs\\.qcow2\\.xz' |",
    "      head -n 1)\" || true",
    "    [ -n \"$name\" ] || fail \"no BASIC-CLOUDINIT ufs qcow2 image is listed at $index\"",
    "    note \"downloading $name\"",
    "    curl -fL --retry 3 -o \"$IMAGES/$name.part\" \"$index$name\"",
    "    curl -fsSL -o \"$IMAGES/CHECKSUM.SHA512\" \"${index}CHECKSUM.SHA512\"",
    "    want=\"$(grep -F \"($name)\" \"$IMAGES/CHECKSUM.SHA512\" | awk '{print $NF}')\"",
    "    got=\"$(sha512sum \"$IMAGES/$name.part\" | awk '{print $1}')\"",
    "    if [ -z \"$want\" ] || [ \"$want\" != \"$got\" ]; then",
    "      fail \"checksum mismatch for $name\"",
    "    fi",
    "    xz -dc \"$IMAGES/$name.part\" > \"$out.part\"",
    "    mv \"$out.part\" \"$out\"",
    "    rm -f \"$IMAGES/$name.part\"",
    "  fi",
    "  echo \"$out\"",
    "}",
    "",
    "ssh_key() {",
    "  [ -f \"$RUN/id_ed25519\" ] ||",
    "    ssh-keygen -q -t ed25519 -N '' -C evernode-test -f \"$RUN/id_ed25519\"",
    "  echo \"$RUN/id_ed25519\"",
    "}",
    "",
    "# seed_iso <path>: a NoCloud config drive that lets us SSH in as $VM_USER.",
    "seed_iso() {",
    "  need genisoimage",
    "  local out=\"$1\" d key pub",
    "  key=\"$(ssh_key)\"",
    "  pub=\"$(cat \"$key.pub\")\"",
    "  d=\"$(mktemp -d \"$RUN/seed.XXXXXX\")\"",
    "  printf 'instance-id: evn-test\\nlocal-hostname: evn-test\\n' > \"$d/meta-data\"",
    "  cat > \"$d/user-data\" <<EOF",
    "#cloud-config",
    "users:",
    "  - name: $VM_USER",
    "    groups: wheel",
    "    sudo: ALL=(ALL) NOPASSWD:ALL",
    "    ssh_authorized_keys:",
    "      - $pub",
    "ssh_authorized_keys:",
    "  - $pub",
    "EOF",
    "  genisoimage -quiet -output \"$out\" -volid cidata -joliet -rock \"$d/user-data\" \"$d/meta-data\"",
    "  rm -rf \"$d\"",
    "}",
    "",
    "vm_stop() {",
    "  if [ -n \"${VM_PID:-}\" ]; then",
    "    kill \"$VM_PID\" 2>/dev/null || true",
    "    wait \"$VM_PID\" 2>/dev/null || true",
    "    VM_PID=\"\"",
    "  fi",
    "}",
    "",
    "# vm_start <name> <disk.qcow2> [seed.iso]: boot a VM in the background. It is",
    "# stopped when the calling script exits.",
    "vm_start() {",
    "  need qemu-system-x86_64",
    "  local name=\"$1\" disk=\"$2\" seed=\"${3:-}\"",
    "  local accel=(-accel tcg -cpu max)",
    "  if have_kvm; then",
    "    accel=(-enable-kvm -cpu host)",
    "  else",
    "    note \"no KVM access: falling back to slow emulation\"",
    "  fi",
    "  VM_SERIAL=\"$RUN/$name.serial.log\"",
    "  : > \"$VM_SERIAL\"",
    "  local args=(",
    "    -name \"$name\" -machine q35 \"${accel[@]}\"",
    "    -m \"$VM_MEM\" -smp \"$VM_CPUS\"",
    "    -display none -serial \"file:$VM_SERIAL\"",
    "    -drive \"file=$disk,if=virtio,format=qcow2\"",
    "    -netdev \"user,id=n0,hostfwd=tcp:127.0.0.1:$VM_PORT-:22\"",
    "    -device \"virtio-net-pci,netdev=n0\"",
    "  )",
    "  if [ -n \"$seed\" ]; then",
    "    args+=(-drive \"file=$seed,media=cdrom,readonly=on\")",
    "  fi",
    "  trap vm_stop EXIT",
    "  trap 'exit 143' TERM INT",
    "  qemu-system-x86_64 \"${args[@]}\" &",
    "  VM_PID=$!",
    "}",
    "",
    "vm_ssh() {",
    "  ssh -i \"$(ssh_key)\" -p \"$VM_PORT\" \\",
    "    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \\",
    "    -o LogLevel=ERROR -o ConnectTimeout=5 -o BatchMode=yes \\",
    "    \"$VM_USER@127.0.0.1\" \"$@\"",
    "}",
    "",
    "# vm_scp <local> <remote>",
    "vm_scp() {",
    "  scp -q -i \"$(ssh_key)\" -P \"$VM_PORT\" \\",
    "    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \\",
    "    -o LogLevel=ERROR -o BatchMode=yes \\",
    "    \"$1\" \"$VM_USER@127.0.0.1:$2\"",
    "}",
    "",
    "# vm_wait_ssh [seconds]",
    "vm_wait_ssh() {",
    "  local limit=\"${1:-300}\" t=0",
    "  until vm_ssh true < /dev/null 2>/dev/null; do",
    "    if ! kill -0 \"$VM_PID\" 2>/dev/null; then",
    "      tail -n 40 \"$VM_SERIAL\" >&2 || true",
    "      fail \"the VM exited before SSH came up\"",
    "    fi",
    "    t=$((t + 5))",
    "    if [ \"$t\" -ge \"$limit\" ]; then",
    "      tail -n 40 \"$VM_SERIAL\" >&2 || true",
    "      fail \"no SSH after ${limit}s (serial log: $VM_SERIAL)\"",
    "    fi",
    "    sleep 5",
    "  done",
    "}",
    "",
    "# stock_vm_up [seconds]: boot a throwaway copy of the stock image, wait for SSH.",
    "stock_vm_up() {",
    "  need qemu-img",
    "  local base disk seed",
    "  base=\"$(stock_image)\"",
    "  disk=\"$RUN/stock-overlay.qcow2\"",
    "  seed=\"$RUN/stock-seed.iso\"",
    "  rm -f \"$disk\"",
    "  qemu-img create -q -f qcow2 -b \"$base\" -F qcow2 \"$disk\" 24G",
    "  seed_iso \"$seed\"",
    "  vm_start stock \"$disk\" \"$seed\"",
    "  vm_wait_ssh \"${1:-600}\"",
    "}",
    ""
  ].join("\n"),
  "tests/pin-upstream.sh": [
    "#!/usr/bin/env bash",
    "# Milestone pin-upstream: upstream/freebsd.json names an exact commit, the",
    "# source tree in $EVN_WORK is at that commit, it is the release tag's commit,",
    "# and nothing in the tree has been modified.",
    "# shellcheck source=tests/lib.sh",
    ". \"$(dirname \"$0\")/lib.sh\"",
    "need git jq",
    "",
    "commit=\"$(pin commit)\" || fail \"upstream/freebsd.json has no pinned commit (run build/fetch-upstream.sh --pin)\"",
    "tag=\"$(pin tag)\"",
    "src=\"$EVN_WORK/freebsd-src\"",
    "",
    "[[ \"$commit\" =~ ^[0-9a-f]{40}$ ]] || fail \"the pinned commit is not a full hash: $commit\"",
    "",
    "\"$REPO/build/fetch-upstream.sh\"",
    "",
    "have=\"$(git -C \"$src\" rev-parse HEAD)\"",
    "[ \"$have\" = \"$commit\" ] || fail \"the source tree is at $have, the pin says $commit\"",
    "",
    "tagged=\"$(git -C \"$src\" rev-parse \"refs/tags/$tag^{commit}\" 2>/dev/null)\" ||",
    "  fail \"the tag $tag is not present in the source tree\"",
    "[ \"$tagged\" = \"$commit\" ] || fail \"the pinned commit is not the $tag tag ($tagged)\"",
    "",
    "[ -z \"$(git -C \"$src\" status --porcelain)\" ] ||",
    "  fail \"the source tree has local modifications; upstream must stay untouched\"",
    "",
    "echo \"PASS: FreeBSD $tag pinned at $commit, tree unmodified\"",
    ""
  ].join("\n"),
  "tests/stock-bhyve.sh": [
    "#!/usr/bin/env bash",
    "# Milestone stock-bhyve: inside the stock FreeBSD test VM, boot a Linux guest",
    "# under bhyve until its serial console shows a login prompt. Proves nested",
    "# virtualization on this host and gives a baseline before anything is trimmed.",
    "# shellcheck source=tests/lib.sh",
    ". \"$(dirname \"$0\")/lib.sh\"",
    "",
    "have_kvm || skip \"no access to /dev/kvm: bhyve needs hardware virtualization inside the test VM\"",
    "nested_on || skip \"nested virtualization is off (see /sys/module/kvm_*/parameters/nested)\"",
    "need qemu-img curl",
    "",
    "# shellcheck source=tests/guest/guest.env",
    ". \"$REPO/tests/guest/guest.env\"",
    "",
    "guest=\"$IMAGES/linux-guest.raw\"",
    "if [ ! -s \"$guest\" ]; then",
    "  note \"downloading the Linux guest image\"",
    "  curl -fL --retry 3 -o \"$guest.dl\" \"$GUEST_IMAGE_URL\"",
    "  qemu-img convert -O raw \"$guest.dl\" \"$guest.part\"",
    "  mv \"$guest.part\" \"$guest\"",
    "  rm -f \"$guest.dl\"",
    "fi",
    "",
    "stock_vm_up",
    "",
    "note \"copying the guest image into the VM\"",
    "vm_scp \"$guest\" /var/tmp/guest.raw",
    "vm_scp \"$REPO/tests/guest/run-under-bhyve.sh\" /var/tmp/run-under-bhyve.sh",
    "",
    "console=\"$RUN/bhyve-guest.console.log\"",
    "note \"booting the guest under bhyve\"",
    "vm_ssh \"sudo -n sh /var/tmp/run-under-bhyve.sh /var/tmp/guest.raw\" < /dev/null > \"$console\" 2>&1 || true",
    "tail -n 25 \"$console\"",
    "",
    "grep -q 'login:' \"$console\" ||",
    "  fail \"the Linux guest did not reach a login prompt under bhyve (console: $console)\"",
    "echo \"PASS: a Linux guest booted under bhyve inside the stock FreeBSD VM\"",
    ""
  ].join("\n"),
  "tests/stock-boot.sh": [
    "#!/usr/bin/env bash",
    "# Milestone stock-boot: the pinned stock FreeBSD release boots under QEMU and",
    "# answers over SSH. This proves the host tooling before anything is built.",
    "# shellcheck source=tests/lib.sh",
    ". \"$(dirname \"$0\")/lib.sh\"",
    "",
    "stock_vm_up",
    "",
    "want=\"$(pin release)\"",
    "got=\"$(vm_ssh uname -r < /dev/null)\"",
    "echo \"the VM reports: $got\"",
    "",
    "case \"$got\" in",
    "  \"$want\"*) echo \"PASS: stock FreeBSD $got is up\" ;;",
    "  *) fail \"expected release $want, got '$got'\" ;;",
    "esac",
    ""
  ].join("\n"),
  "tests/todo.sh": [
    "#!/usr/bin/env bash",
    "# Placeholder check for a milestone that has no check yet. Always fails.",
    "echo \"No check has been written yet for milestone '${1:-?}'.\" >&2",
    "echo \"Write tests/<name>.sh for it, point forge/milestones.json at it, and make it pass.\" >&2",
    "exit 1",
    ""
  ].join("\n"),
  "upstream/freebsd.json": [
    "{",
    "  \"release\": \"15.2-RELEASE\",",
    "  \"branch\": \"releng/15.2\",",
    "  \"tag\": \"release/15.2.0\",",
    "  \"repo\": \"https://github.com/freebsd/freebsd-src.git\",",
    "  \"official\": \"https://git.freebsd.org/src.git\",",
    "  \"commit\": null,",
    "  \"vm_image_index\": \"https://download.freebsd.org/releases/VM-IMAGES/15.2-RELEASE/amd64/Latest/\"",
    "}",
    ""
  ].join("\n"),
};

// The dashboard page, served as is.
const DASHBOARD = [
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<title>EvernodeOS forge</title>",
    "<style>",
    ":root {",
    "  --paper: #EEF1F5; --panel: #FFFFFF; --ink: #14213D; --soft: #5A667E; --line: #D2D9E3;",
    "  --hold: #9A5B00; --hold-bg: #FFF1D0; --hold-line: #E9B949;",
    "  --pass: #17693F; --pass-bg: #DFF3E7; --fail: #A8231B; --fail-bg: #FBE6E3;",
    "  --accent: #1F3FBF; --code: #F4F6F9; --add: #E3F6E9; --del: #FDE8E6;",
    "  --sans: \"Avenir Next\", \"Segoe UI Variable Text\", \"Segoe UI\", system-ui, -apple-system, \"Helvetica Neue\", sans-serif;",
    "  --mono: ui-monospace, \"SF Mono\", \"Cascadia Mono\", Menlo, Consolas, monospace;",
    "}",
    "@media (prefers-color-scheme: dark) {",
    "  :root {",
    "    --paper: #0E131C; --panel: #171E2B; --ink: #E6EBF4; --soft: #97A3BA; --line: #2A3448;",
    "    --hold: #F3BE5A; --hold-bg: #33290F; --hold-line: #7A5C14;",
    "    --pass: #66D49C; --pass-bg: #12301F; --fail: #FF9086; --fail-bg: #3A1917;",
    "    --accent: #93A9FF; --code: #111824; --add: #12301F; --del: #3A1917;",
    "  }",
    "}",
    "* { box-sizing: border-box; }",
    "[hidden] { display: none !important; }",
    "html { font-size: 15px; }",
    "body { margin: 0; background: var(--paper); color: var(--ink); font-family: var(--sans); line-height: 1.45; }",
    "a { color: var(--accent); }",
    "h1, h2, h3, p { margin: 0; }",
    "button, textarea, input { font: inherit; color: inherit; }",
    "button { cursor: pointer; border: 1px solid var(--line); background: var(--panel); border-radius: 6px; padding: 0.4rem 0.8rem; }",
    "button:hover { border-color: var(--soft); }",
    "button:focus-visible, textarea:focus-visible, input:focus-visible, summary:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }",
    "button.primary { background: var(--ink); color: var(--paper); border-color: var(--ink); font-weight: 600; }",
    "button.danger { color: var(--fail); }",
    "button.plain { border: 0; background: none; padding: 0; color: var(--accent); text-decoration: underline; }",
    "button[disabled] { opacity: 0.5; cursor: default; }",
    "textarea, input[type=text] { width: 100%; border: 1px solid var(--line); border-radius: 6px; background: var(--panel); padding: 0.5rem 0.6rem; }",
    "textarea { min-height: 4.5rem; resize: vertical; }",
    "pre, code, .mono { font-family: var(--mono); font-size: 0.86rem; }",
    "pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }",
    "",
    ".top { display: grid; grid-template-columns: auto 1fr auto; gap: 1.5rem; align-items: center; padding: 0.9rem 1.5rem; background: var(--panel); border-bottom: 1px solid var(--line); position: sticky; top: 0; z-index: 5; }",
    ".brand h1 { font-size: 1.15rem; letter-spacing: -0.01em; }",
    ".brand a { font-size: 0.86rem; }",
    ".gate { justify-self: center; text-align: center; }",
    ".seg { display: inline-flex; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }",
    ".seg button { border: 0; border-radius: 0; background: none; padding: 0.4rem 0.9rem; border-right: 1px solid var(--line); }",
    ".seg button:last-child { border-right: 0; }",
    ".seg button[aria-checked=true] { background: var(--ink); color: var(--paper); font-weight: 600; }",
    ".gate p { font-size: 0.82rem; color: var(--soft); margin-top: 0.3rem; max-width: 34rem; }",
    ".run { display: flex; gap: 0.6rem; align-items: center; }",
    "#phase { font-size: 0.9rem; text-align: right; max-width: 22rem; }",
    "#phase small { display: block; color: var(--soft); font-variant-numeric: tabular-nums; }",
    "",
    ".banner { background: var(--fail-bg); color: var(--fail); padding: 0.5rem 1.5rem; font-weight: 600; }",
    "",
    "main { display: grid; grid-template-columns: 21rem minmax(0, 1fr); gap: 2rem; padding: 1.5rem; max-width: 96rem; margin: 0 auto; }",
    "h2 { font-size: 0.95rem; font-weight: 700; margin: 0 0 0.7rem; }",
    "section + section, aside section + section { margin-top: 2rem; }",
    "",
    "/* The ladder: a rail with one stop per milestone. */",
    "#ladder { list-style: none; margin: 0; padding: 0; counter-reset: rung; }",
    "#ladder li { counter-increment: rung; position: relative; padding: 0 0 1.1rem 2.4rem; }",
    "#ladder li::before { content: counter(rung); position: absolute; left: 0; top: 0; width: 1.55rem; height: 1.55rem; border-radius: 50%; border: 2px solid var(--line); background: var(--paper); display: grid; place-items: center; font-size: 0.78rem; font-weight: 700; color: var(--soft); font-variant-numeric: tabular-nums; }",
    "#ladder li::after { content: \"\"; position: absolute; left: calc(0.775rem - 1px); top: 1.55rem; bottom: 0; width: 2px; background: var(--line); }",
    "#ladder li:last-child::after { display: none; }",
    "#ladder li.passed::before { content: \"\\2713\"; background: var(--pass); border-color: var(--pass); color: var(--panel); }",
    "#ladder li.passed::after { background: var(--pass); }",
    "#ladder li.here::before { border-color: var(--ink); background: var(--ink); color: var(--paper); }",
    "#ladder li.blocked::before { border-color: var(--hold-line); background: var(--hold-bg); color: var(--hold); content: \"!\"; }",
    "#ladder li.skipped::before { border-style: dashed; content: \"\\2013\"; }",
    "#ladder details summary { cursor: pointer; list-style: none; }",
    "#ladder details summary::-webkit-details-marker { display: none; }",
    "#ladder .t { font-weight: 600; display: block; }",
    "#ladder li.todo:not(.here) .t { color: var(--soft); font-weight: 500; }",
    "#ladder .s { font-size: 0.82rem; color: var(--soft); display: block; }",
    "#ladder li.blocked .s { color: var(--hold); font-weight: 600; }",
    "#ladder .more { margin-top: 0.5rem; font-size: 0.86rem; display: grid; gap: 0.5rem; }",
    "#ladder .more pre { background: var(--code); border: 1px solid var(--line); border-radius: 6px; padding: 0.5rem; max-height: 14rem; overflow: auto; }",
    "",
    "#host { list-style: none; margin: 0; padding: 0; font-size: 0.86rem; }",
    "#host li { display: grid; grid-template-columns: 1.1rem 1fr; gap: 0.3rem; padding: 0.2rem 0; }",
    "#host .d { color: var(--soft); }",
    "#host li.bad .m { color: var(--hold); font-weight: 700; }",
    "#host li.bad .fix { grid-column: 2; color: var(--hold); }",
    "#usage { font-size: 0.82rem; color: var(--soft); margin-top: 0.8rem; }",
    "",
    ".card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 1.1rem 1.2rem; display: grid; gap: 0.8rem; }",
    ".card + .card { margin-top: 1rem; }",
    ".card.hold { border-left: 5px solid var(--hold-line); }",
    ".card h3 { font-size: 1.1rem; letter-spacing: -0.01em; }",
    ".card .meta { font-size: 0.84rem; color: var(--soft); }",
    ".tag { display: inline-block; border-radius: 4px; padding: 0.1rem 0.45rem; font-size: 0.82rem; font-weight: 600; }",
    ".tag.pass { background: var(--pass-bg); color: var(--pass); }",
    ".tag.fail { background: var(--fail-bg); color: var(--fail); }",
    ".callout { border-radius: 6px; padding: 0.55rem 0.7rem; font-size: 0.9rem; }",
    ".callout.hold { background: var(--hold-bg); color: var(--hold); }",
    ".callout.fail { background: var(--fail-bg); color: var(--fail); }",
    ".callout.info { background: var(--code); color: var(--soft); }",
    ".summary { max-width: 76ch; white-space: pre-wrap; overflow-wrap: anywhere; }",
    ".files { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 0.84rem; }",
    ".files td { padding: 0.15rem 0.4rem; border-top: 1px solid var(--line); }",
    ".files td.n { text-align: right; width: 4.2rem; font-variant-numeric: tabular-nums; }",
    ".files .a { color: var(--pass); } .files .r { color: var(--fail); }",
    ".files .k { width: 1.4rem; color: var(--soft); }",
    ".files .p mark { background: var(--hold-bg); color: var(--hold); padding: 0 0.2rem; border-radius: 3px; }",
    ".actions { display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: center; }",
    ".sub { display: grid; gap: 0.5rem; }",
    ".diff details { border: 1px solid var(--line); border-radius: 6px; margin-top: 0.5rem; overflow: hidden; }",
    ".diff summary { cursor: pointer; padding: 0.35rem 0.6rem; background: var(--code); font-family: var(--mono); font-size: 0.84rem; }",
    ".diff pre { padding: 0.4rem 0; overflow-x: auto; white-space: pre; max-height: 34rem; overflow-y: auto; }",
    ".diff pre span { display: block; padding: 0 0.6rem; min-height: 1.2em; }",
    ".diff .add { background: var(--add); } .diff .del { background: var(--del); } .diff .hunk { color: var(--accent); }",
    ".empty { color: var(--soft); }",
    "",
    "#feed { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; height: 24rem; overflow: auto; padding: 0.5rem 0; font-family: var(--mono); font-size: 0.82rem; }",
    "#feed div { display: grid; grid-template-columns: 4.6rem 3.6rem minmax(0, 1fr); gap: 0.6rem; padding: 0.05rem 0.9rem; }",
    "#feed .tm { color: var(--soft); font-variant-numeric: tabular-nums; }",
    "#feed .kd { color: var(--soft); }",
    "#feed .tx { white-space: pre-wrap; overflow-wrap: anywhere; }",
    "#feed .agent .tx { font-family: var(--sans); font-size: 0.9rem; }",
    "#feed .out .tx, #feed .tool .tx { color: var(--soft); }",
    "#feed .pass .kd, #feed .pass .tx { color: var(--pass); font-weight: 600; }",
    "#feed .fail .kd, #feed .fail .tx, #feed .error .kd, #feed .error .tx { color: var(--fail); font-weight: 600; }",
    "#feed .warn .kd, #feed .warn .tx { color: var(--hold); }",
    "#feed .gate .kd, #feed .gate .tx { font-weight: 600; }",
    "#note { display: grid; grid-template-columns: 1fr auto; gap: 0.6rem; margin-top: 0.7rem; }",
    "#queued { font-size: 0.84rem; color: var(--soft); margin-top: 0.4rem; }",
    "#history { list-style: none; margin: 0; padding: 0; }",
    "#history li { display: grid; grid-template-columns: 6.5rem 1fr auto; gap: 0.8rem; padding: 0.4rem 0; border-top: 1px solid var(--line); font-size: 0.9rem; }",
    "#history .o { font-weight: 600; } #history .o.merged { color: var(--pass); } #history .w { color: var(--soft); font-size: 0.84rem; }",
    "",
    "@media (max-width: 62rem) {",
    "  .top { grid-template-columns: 1fr; gap: 0.7rem; position: static; }",
    "  .gate { justify-self: start; text-align: left; }",
    "  .run { justify-content: space-between; } #phase { text-align: left; }",
    "  main { grid-template-columns: 1fr; padding: 1rem; } main > aside { order: 2; }",
    "  .seg { display: flex; flex-direction: column; } .seg button { border-right: 0; border-bottom: 1px solid var(--line); }",
    "}",
    "@media (prefers-reduced-motion: no-preference) { #ladder li.here::before { transition: background 0.2s; } }",
    "</style>",
    "</head>",
    "<body>",
    "<header class=\"top\">",
    "  <div class=\"brand\">",
    "    <h1>EvernodeOS forge</h1>",
    "    <a id=\"repo\" target=\"_blank\" rel=\"noopener\"></a>",
    "  </div>",
    "  <div class=\"gate\">",
    "    <div class=\"seg\" role=\"radiogroup\" aria-label=\"How changes land\">",
    "      <button role=\"radio\" data-gate=\"review\">Review everything</button>",
    "      <button role=\"radio\" data-gate=\"hold-checks\">Auto, hold changes to checks</button>",
    "      <button role=\"radio\" data-gate=\"auto\">Auto everything</button>",
    "    </div>",
    "    <p id=\"gatehelp\"></p>",
    "  </div>",
    "  <div class=\"run\">",
    "    <div id=\"phase\"></div>",
    "    <button id=\"stop\" hidden>Stop this run</button>",
    "    <button id=\"pause\">Pause</button>",
    "  </div>",
    "</header>",
    "<div class=\"banner\" id=\"conn\" hidden>Lost contact with the forge. Trying again.</div>",
    "<main>",
    "  <aside>",
    "    <section>",
    "      <h2>Ladder</h2>",
    "      <ol id=\"ladder\"></ol>",
    "    </section>",
    "    <section>",
    "      <h2>Host</h2>",
    "      <ul id=\"host\"></ul>",
    "      <p id=\"usage\"></p>",
    "    </section>",
    "  </aside>",
    "  <div>",
    "    <section>",
    "      <h2>Waiting for you</h2>",
    "      <div id=\"waiting\"></div>",
    "    </section>",
    "    <section>",
    "      <h2>Activity</h2>",
    "      <div id=\"feed\" aria-live=\"off\"></div>",
    "      <form id=\"note\">",
    "        <input type=\"text\" id=\"notetext\" placeholder=\"Leave a note for the agent's next run\" aria-label=\"Note for the agent\">",
    "        <button>Queue note</button>",
    "      </form>",
    "      <p id=\"queued\"></p>",
    "    </section>",
    "    <section>",
    "      <h2>History</h2>",
    "      <ul id=\"history\"></ul>",
    "    </section>",
    "  </div>",
    "</main>",
    "<script>",
    "'use strict';",
    "var S = null;",
    "var $ = function (id) { return document.getElementById(id); };",
    "var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>\"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]; }); };",
    "var clock = function (t) { return new Date(t).toTimeString().slice(0, 8); };",
    "var day = function (t) { var d = new Date(t); return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + d.toTimeString().slice(0, 5); };",
    "var span = function (ms) { var s = Math.max(0, Math.round(ms / 1000)); return s < 90 ? s + 's' : s < 5400 ? Math.round(s / 60) + ' min' : (s / 3600).toFixed(1) + ' h'; };",
    "var PROT = /^(tests\\/|forge\\/|tools\\/|\\.claude\\/|\\.github\\/|CLAUDE\\.md$|\\.mcp\\.json$)/;",
    "var GATE_HELP = {",
    "  'review': 'Every change waits here for you.',",
    "  'hold-checks': 'A change that passes its check lands on its own, unless it touches the checks, the ladder or the forge.',",
    "  'auto': 'Every change that passes its check lands on its own, including changes to the checks.'",
    "};",
    "",
    "function api(path, body) {",
    "  return fetch(path, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })",
    "    .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || r.statusText); return j; }); });",
    "}",
    "function act(path, body, btn) {",
    "  if (btn) btn.disabled = true;",
    "  return api(path, body || {}).catch(function (e) { alertInline(btn, e.message); }).then(function () { if (btn) btn.disabled = false; refresh(); });",
    "}",
    "function alertInline(btn, msg) {",
    "  var host = btn && btn.closest('.card') || $('waiting');",
    "  var d = document.createElement('div'); d.className = 'callout fail'; d.textContent = msg;",
    "  host.appendChild(d); setTimeout(function () { d.remove(); }, 8000);",
    "}",
    "",
    "function renderTop() {",
    "  $('repo').textContent = S.repo + (S.github ? '' : ' (local remote)');",
    "  if (S.github) $('repo').href = 'https://github.com/' + S.repo; else $('repo').removeAttribute('href');",
    "  document.querySelectorAll('[data-gate]').forEach(function (b) { b.setAttribute('aria-checked', String(b.dataset.gate === S.gate)); });",
    "  $('gatehelp').textContent = GATE_HELP[S.gate];",
    "  $('pause').textContent = S.paused ? 'Resume' : 'Pause';",
    "  $('pause').className = S.paused ? 'primary' : '';",
    "  $('stop').hidden = !S.running || S.paused;",
    "  renderPhase();",
    "}",
    "function renderPhase() {",
    "  if (!S) return;",
    "  var a = S.activity, t = '';",
    "  if (a.phase === 'checking') t = 'Running the check for \\u201c' + a.title + '\\u201d';",
    "  else if (a.phase === 'agent') t = 'Agent at work on \\u201c' + a.title + '\\u201d, run ' + a.attempt + ' of ' + S.maxAttempts;",
    "  else if (a.phase === 'merging') t = 'Landing change ' + a.proposal;",
    "  else if (a.phase === 'waiting') t = 'Waiting for your decision';",
    "  else if (a.phase === 'blocked') t = 'Stopped at \\u201c' + a.title + '\\u201d';",
    "  else if (a.phase === 'done') t = 'Every milestone has passed';",
    "  else if (a.phase === 'paused') t = 'Paused';",
    "  else t = 'Starting';",
    "  if (S.paused && a.phase !== 'paused') t += ' (pausing after this step)';",
    "  var live = a.phase === 'checking' || a.phase === 'agent' || a.phase === 'merging';",
    "  $('phase').innerHTML = esc(t) + (live ? '<small>' + span(Date.now() - a.since) + '</small>' : '');",
    "}",
    "",
    "function renderLadder() {",
    "  var open = {};",
    "  document.querySelectorAll('#ladder details[open]').forEach(function (d) { open[d.dataset.id] = 1; });",
    "  var here = (S.milestones.find(function (m) { return m.status !== 'passed' && m.status !== 'skipped'; }) || {}).id;",
    "  $('ladder').innerHTML = S.milestones.map(function (m) {",
    "    var cls = m.status + (m.id === here && m.status === 'todo' ? ' here' : '');",
    "    var s = m.status === 'passed' ? 'Passed' + (m.passedAt ? ' ' + day(m.passedAt) : '')",
    "      : m.status === 'blocked' ? 'Needs you'",
    "      : m.status === 'skipped' ? 'Skipped'",
    "      : m.id === here ? (m.attempts ? 'In progress, ' + m.attempts + ' agent run' + (m.attempts > 1 ? 's' : '') + ' so far' : 'In progress')",
    "      : 'Not started';",
    "    var last = m.last ? '<div>Last check: <span class=\"tag ' + (m.last.ok ? 'pass\">passed' : 'fail\">exit ' + m.last.code) + '</span> ' + day(m.last.at) + ', took ' + span(m.last.ms) + '</div><pre>' + esc(m.last.tail) + '</pre>' : '';",
    "    var btns = m.builtin ? '' : '<div class=\"actions\"><button data-ms=\"' + esc(m.id) + '\" data-do=\"recheck\">Run the check again</button>' +",
    "      (m.status === 'passed' || m.status === 'skipped' ? '' : '<button data-ms=\"' + esc(m.id) + '\" data-do=\"skip\">Skip</button>') + '</div>';",
    "    return '<li class=\"' + cls + '\"><details data-id=\"' + esc(m.id) + '\"' + (open[m.id] ? ' open' : '') + '><summary><span class=\"t\">' + esc(m.title) + '</span><span class=\"s\">' + esc(s) + '</span></summary>' +",
    "      '<div class=\"more\"><div>' + esc(m.goal) + '</div><div class=\"mono\">' + esc(m.check) + '</div>' + last + btns + '</div></details></li>';",
    "  }).join('');",
    "}",
    "",
    "function renderHost() {",
    "  $('host').innerHTML = S.host.map(function (c) {",
    "    return '<li class=\"' + (c.ok ? '' : 'bad') + '\"><span class=\"m\">' + (c.ok ? '\\u2713' : '!') + '</span><span>' + esc(c.label) + ' <span class=\"d\">' + esc(c.detail) + '</span></span>' +",
    "      (c.ok || !c.fix ? '' : '<span class=\"fix\">' + esc(c.fix) + '</span>') + '</li>';",
    "  }).join('');",
    "  $('usage').textContent = S.agent",
    "    ? S.usage.runs + ' agent run' + (S.usage.runs === 1 ? '' : 's') + (S.usage.costUsd ? ', about $' + S.usage.costUsd.toFixed(2) + ' by Claude Code\\u2019s own estimate' : '')",
    "    : 'The agent is switched off.';",
    "}",
    "",
    "/* Cards are keyed so that a refresh does not wipe a half-written comment or a",
    "   diff that is open. A card is rebuilt only when its key changes. */",
    "function reconcile(box, cards) {",
    "  var have = {};",
    "  Array.prototype.forEach.call(box.children, function (el) { have[el.dataset.key] = el; });",
    "  var want = {};",
    "  cards.forEach(function (c) { want[c.key] = 1; });",
    "  Object.keys(have).forEach(function (k) { if (!want[k]) have[k].remove(); });",
    "  cards.forEach(function (c, i) {",
    "    var el = have[c.key];",
    "    if (!el) { var t = document.createElement('div'); t.innerHTML = c.html; el = t.firstElementChild; el.dataset.key = c.key; }",
    "    if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null);",
    "  });",
    "}",
    "",
    "function proposalCard(p) {",
    "  var h = '<div class=\"card' + (p.protected.length || p.error ? ' hold' : '') + '\" data-id=\"' + p.id + '\">';",
    "  h += '<div><h3>' + esc(p.title) + '</h3><p class=\"meta\">Change ' + p.id + ' for milestone ' + esc(p.mid) + (p.rev > 1 ? ', revision ' + p.rev : '') + ', ' + p.files.length + ' file' + (p.files.length === 1 ? '' : 's') + ', made ' + day(p.createdAt) + '</p></div>';",
    "  h += '<div><span class=\"tag ' + (p.check.ok ? 'pass\">Check passed' : 'fail\">Check did not pass') + '</span> <span class=\"mono\">' + esc(p.check.cmd) + '</span></div>';",
    "  if (p.error) h += '<div class=\"callout fail\">Landing failed: ' + esc(p.error) + '</div>';",
    "  if (p.note) h += '<div class=\"callout info\">' + esc(p.note) + '</div>';",
    "  if (p.protected.length) h += '<div class=\"callout hold\">This change touches the checks, the ladder or the forge itself. Read those files closely.</div>';",
    "  if (p.firstCommit) h += '<div class=\"callout info\">The repository is empty, so this lands as the first commit on ' + esc(S.base) + '. Every later change lands as a pull request.</div>';",
    "  if (p.summary) h += '<div class=\"summary\">' + esc(p.summary) + '</div>';",
    "  h += '<table class=\"files\">' + p.files.map(function (f) {",
    "    return '<tr><td class=\"k\">' + esc(f.status) + '</td><td class=\"p\">' + (PROT.test(f.path) ? '<mark>' + esc(f.path) + '</mark>' : esc(f.path)) + '</td><td class=\"n a\">' + (f.add == null ? 'binary' : '+' + f.add) + '</td><td class=\"n r\">' + (f.del ? '\\u2212' + f.del : '') + '</td></tr>';",
    "  }).join('') + '</table>';",
    "  h += '<div class=\"diff\"><button class=\"plain\" data-do=\"diff\">Show the diff</button></div>';",
    "  if (p.status === 'pr-open') {",
    "    h += '<div class=\"callout info\">Waiting for <a href=\"' + esc(p.pr.url) + '\" target=\"_blank\" rel=\"noopener\">' + esc(p.pr.url) + '</a> to be merged on GitHub. The forge checks every 30 seconds.</div>';",
    "  } else if (p.decision) {",
    "    h += '<div class=\"callout info\">Working on it.</div>';",
    "  } else {",
    "    h += '<div class=\"actions\"><button class=\"primary\" data-do=\"approve\">' + (p.stage ? 'Finish landing' : 'Approve and land') + '</button>' +",
    "      (p.stage ? '' : '<button data-do=\"open-sendback\">Send back with a comment</button><button class=\"danger\" data-do=\"open-discard\">Discard</button>') + '</div>';",
    "    h += '<div class=\"sub\" data-sub=\"sendback\" hidden><textarea placeholder=\"What should change? The agent gets this word for word.\"></textarea><div class=\"actions\"><button class=\"primary\" data-do=\"sendback\">Send back to the agent</button><button data-do=\"close-sub\">Cancel</button></div></div>';",
    "    h += '<div class=\"sub\" data-sub=\"discard\" hidden><div class=\"callout fail\">Discarding deletes these uncommitted changes from the working tree. It cannot be undone.</div><div class=\"actions\"><button class=\"danger\" data-do=\"discard\">Discard the changes</button><button data-do=\"close-sub\">Keep them</button></div></div>';",
    "  }",
    "  return h + '</div>';",
    "}",
    "",
    "function renderWaiting() {",
    "  var cards = [];",
    "  if (S.paused) {",
    "    cards.push({ key: 'paused:' + S.pauseReason, html: '<div class=\"card hold\"><div><h3>The loop is paused</h3><p class=\"meta\">' + esc(S.pauseReason) + '</p></div><div class=\"actions\"><button class=\"primary\" data-do=\"resume\">Resume</button></div></div>' });",
    "  }",
    "  S.proposals.filter(function (p) { return p.status === 'pending' || p.status === 'pr-open'; }).forEach(function (p) {",
    "    cards.push({ key: [p.id, p.status, p.decision || '', p.error || '', p.stage || '', p.pr ? 1 : 0].join(':'), html: proposalCard(p) });",
    "  });",
    "  S.milestones.filter(function (m) { return m.status === 'blocked'; }).forEach(function (m) {",
    "    cards.push({ key: 'blocked:' + m.id + ':' + (m.blocked || '').length, html:",
    "      '<div class=\"card hold\" data-ms=\"' + esc(m.id) + '\"><div><h3>' + esc(m.title) + ' is stuck</h3><p class=\"meta\">The forge stopped here instead of spending more agent runs.</p></div>' +",
    "      '<pre class=\"callout hold\">' + esc(m.blocked) + '</pre>' +",
    "      (m.last && !m.last.ok ? '<details><summary>Last check output</summary><pre class=\"callout info\">' + esc(m.last.tail) + '</pre></details>' : '') +",
    "      '<textarea placeholder=\"Optional: tell the agent what to try, or what you changed on the host.\"></textarea>' +",
    "      '<div class=\"actions\"><button class=\"primary\" data-do=\"retry\">Try again</button><button data-do=\"skip\">Skip this milestone</button></div></div>' });",
    "  });",
    "  if (!cards.length) cards.push({ key: 'none', html: '<p class=\"empty\">Nothing needs you right now.</p>' });",
    "  reconcile($('waiting'), cards);",
    "}",
    "",
    "function renderHistory() {",
    "  var done = S.proposals.filter(function (p) { return p.status !== 'pending' && p.status !== 'pr-open'; }).reverse();",
    "  var word = { merged: 'Landed', 'sent-back': 'Sent back', discarded: 'Discarded', superseded: 'Replaced', closed: 'Closed' };",
    "  $('history').innerHTML = done.length ? done.map(function (p) {",
    "    var link = p.pr ? '<a href=\"' + esc(p.pr.url) + '\" target=\"_blank\" rel=\"noopener\">pull request</a>' : p.sha ? '<span class=\"mono\">' + esc(p.sha.slice(0, 10)) + '</span>' : '';",
    "    var who = p.status === 'merged' ? (p.decidedBy === 'auto' ? 'by the gate' : 'by you') : '';",
    "    return '<li><span class=\"o ' + p.status + '\">' + (word[p.status] || p.status) + '</span><span>' + esc(p.title) + ' <span class=\"w\">' + p.id + (p.rev > 1 ? ' revision ' + p.rev : '') + ' ' + who + '</span></span><span class=\"w\">' + link + ' ' + day(p.mergedAt || p.decidedAt || p.createdAt) + '</span></li>';",
    "  }).join('') : '<li class=\"empty\" style=\"display:block\">No changes have been decided yet.</li>';",
    "  $('queued').textContent = S.notes.length ? S.notes.length + ' note' + (S.notes.length > 1 ? 's' : '') + ' queued for the next agent run: ' + S.notes.map(function (n) { return '\\u201c' + n.text + '\\u201d'; }).join(' ') : '';",
    "}",
    "",
    "function showDiff(card, btn) {",
    "  var box = btn.parentNode;",
    "  btn.textContent = 'Loading the diff';",
    "  fetch('/api/proposal/' + card.dataset.id + '/diff').then(function (r) { return r.text(); }).then(function (text) {",
    "    var files = text.split(/^(?=diff --git )/m).filter(Boolean);",
    "    box.innerHTML = files.map(function (f) {",
    "      var lines = f.split('\\n');",
    "      var name = (/^diff --git a\\/(.*) b\\//.exec(lines[0]) || [])[1] || lines[0];",
    "      var cut = lines.length > 3000 ? lines.length - 3000 : 0;",
    "      var body = lines.slice(0, 3000).filter(function (l) { return l.indexOf('diff --git ') !== 0 && l.indexOf('index ') !== 0; }).map(function (l) {",
    "        var c = l.indexOf('@@') === 0 ? 'hunk' : l[0] === '+' && l.indexOf('+++') !== 0 ? 'add' : l[0] === '-' && l.indexOf('---') !== 0 ? 'del' : '';",
    "        return '<span' + (c ? ' class=\"' + c + '\"' : '') + '>' + esc(l) + '</span>';",
    "      }).join('');",
    "      return '<details' + (files.length <= 3 ? ' open' : '') + '><summary>' + esc(name) + (PROT.test(name) ? ' (checks or forge)' : '') + '</summary><pre>' + body + (cut ? '<span class=\"hunk\">' + cut + ' more lines not shown. The full diff is in the working tree.</span>' : '') + '</pre></details>';",
    "    }).join('') || '<p class=\"empty\">The diff is empty.</p>';",
    "  });",
    "}",
    "",
    "document.addEventListener('click', function (e) {",
    "  var b = e.target.closest('button'); if (!b) return;",
    "  if (b.dataset.gate) return void act('/api/gate', { mode: b.dataset.gate });",
    "  if (b.id === 'pause') return void act(S.paused ? '/api/resume' : '/api/pause', {}, b);",
    "  if (b.id === 'stop') return void act('/api/stop', {}, b);",
    "  var d = b.dataset.do; if (!d) return;",
    "  var card = b.closest('.card');",
    "  if (b.dataset.ms) return void act('/api/milestone/' + b.dataset.ms + '/' + d, {}, b);",
    "  if (d === 'resume') return void act('/api/resume', {}, b);",
    "  if (!card) return;",
    "  var sub = function (n) { card.querySelectorAll('[data-sub]').forEach(function (s) { s.hidden = s.dataset.sub !== n; }); };",
    "  if (d === 'diff') return showDiff(card, b);",
    "  if (d === 'open-sendback') { sub('sendback'); card.querySelector('[data-sub=sendback] textarea').focus(); return; }",
    "  if (d === 'open-discard') return sub('discard');",
    "  if (d === 'close-sub') return sub('');",
    "  if (card.dataset.ms) return void act('/api/milestone/' + card.dataset.ms + '/' + d, { note: card.querySelector('textarea').value }, b);",
    "  if (d === 'approve' || d === 'discard') return void act('/api/proposal/' + card.dataset.id + '/' + d, {}, b);",
    "  if (d === 'sendback') return void act('/api/proposal/' + card.dataset.id + '/sendback', { comment: card.querySelector('[data-sub=sendback] textarea').value }, b);",
    "});",
    "$('note').addEventListener('submit', function (e) {",
    "  e.preventDefault();",
    "  var v = $('notetext').value.trim(); if (!v) return;",
    "  api('/api/note', { text: v }).then(function () { $('notetext').value = ''; refresh(); });",
    "});",
    "",
    "var feed = $('feed');",
    "function addEvent(ev) {",
    "  var stick = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;",
    "  var d = document.createElement('div'); d.className = ev.kind;",
    "  d.innerHTML = '<span class=\"tm\">' + clock(ev.t) + '</span><span class=\"kd\">' + esc(ev.kind === 'out' ? '' : ev.kind) + '</span><span class=\"tx\">' + esc(ev.text) + '</span>';",
    "  feed.appendChild(d);",
    "  while (feed.children.length > 600) feed.removeChild(feed.firstChild);",
    "  if (stick) feed.scrollTop = feed.scrollHeight;",
    "}",
    "",
    "var pending = null;",
    "function refresh() {",
    "  clearTimeout(pending);",
    "  pending = setTimeout(function () {",
    "    api('/api/state').then(function (s) { S = s; renderTop(); renderLadder(); renderHost(); renderWaiting(); renderHistory(); $('conn').hidden = true; })",
    "      .catch(function () { $('conn').hidden = false; });",
    "  }, 120);",
    "}",
    "var seen = 0;",
    "var es = new EventSource('/api/events');",
    "es.addEventListener('ev', function (m) { var ev = JSON.parse(m.data); if (ev.n > seen) { seen = ev.n; addEvent(ev); } });",
    "es.addEventListener('state', refresh);",
    "es.onopen = function () { $('conn').hidden = true; feed.innerHTML = ''; seen = 0; refresh(); };",
    "es.onerror = function () { $('conn').hidden = false; };",
    "setInterval(renderPhase, 1000);",
    "refresh();",
    "</script>",
    "</body>",
    "</html>",
    ""
  ].join("\n");


// ───────────────────────────── options ─────────────────────────────

const FLAGS = new Set(['no-install', 'no-agent', 'paused', 'help', 'no-resume', 'no-nice']);
function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (!s.startsWith('--')) { a._.push(s); continue; }
    const eq = s.indexOf('=');
    const k = s.slice(2, eq < 0 ? undefined : eq);
    a[k] = eq >= 0 ? s.slice(eq + 1) : FLAGS.has(k) ? true : argv[++i];
  }
  return a;
}
const args = parseArgs(process.argv.slice(2));

const HELP = `EvernodeOS forge ${VERSION}

  node evernode-forge.js [options]      set up, seed, run the loop and the dashboard
  node evernode-forge.js doctor         check the host only

Options
  --repo OWNER/NAME        GitHub repository            (default RichardAH/EvernodeOS)
  --dir PATH               where everything lives       (default ~/evernodeos)
                           PATH/repo  the clone      PATH/work  images, sources, logs
                           PATH/forge state and run records
  --port N                 dashboard port               (default 7878)
  --host ADDR              dashboard bind address       (default 127.0.0.1)
  --gate MODE              review | hold-checks | auto  (default review; the dashboard can change it)
  --model NAME             model for the agent          (default: Claude Code's own default)
  --max-attempts N         agent attempts per milestone before it stops and asks you (default 4)
  --max-turns N            turns per agent run          (default 120)
  --agent-timeout-min N    wall-clock limit per agent run (default 60)
  --jobs N                 parallel build jobs given to checks as EVN_JOBS (default: all cores)
  --no-nice                run checks and the agent at normal priority (default: low CPU and disk priority)
  --min-free-gb N          pause when the disk holding --dir has less than N GB free (default 15)
  --no-install             do not install packages
  --no-agent               run checks and the dashboard, never start the agent
  --no-resume              start a fresh agent session for every attempt
  --paused                 start with the loop paused
  --agent-cmd PATH         agent binary                 (default claude)
  --remote URL             use this git remote instead of GitHub (no pull requests; for testing)
`;
if (args.help) { process.stdout.write(HELP); process.exit(0); }

const expand = (p) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);
const cfg = {
  repo: args.repo || 'RichardAH/EvernodeOS',
  root: path.resolve(expand(args.dir || '~/evernodeos')),
  port: Number(args.port || 7878),
  host: args.host || '127.0.0.1',
  gate: args.gate,
  model: args.model,
  maxAttempts: Number(args['max-attempts'] || 4),
  maxTurns: Number(args['max-turns'] || 120),
  agentTimeoutMin: Number(args['agent-timeout-min'] || 60),
  agentCmd: args['agent-cmd'] || 'claude',
  remote: args.remote,
  install: !args['no-install'],
  agent: !args['no-agent'],
  resume: !args['no-resume'],
  startPaused: !!args.paused,
  jobs: Math.max(1, Number(args.jobs || process.env.EVN_JOBS || os.cpus().length)),
  nice: !args['no-nice'],
  minFreeGb: Number(args['min-free-gb'] || 15),
};
cfg.repoDir = path.join(cfg.root, 'repo');
cfg.work = path.join(cfg.root, 'work');
cfg.stateDir = path.join(cfg.root, 'forge');
cfg.github = !cfg.remote;

const GATES = ['review', 'hold-checks', 'auto'];
// Changes under these paths alter the checks, the ladder, the agent's rules or
// the forge itself. In "hold-checks" mode they always wait for a person.
const PROTECTED = /^(tests\/|forge\/|tools\/|\.claude\/|\.github\/|CLAUDE\.md$|\.mcp\.json$)/;
const APT = ['git', 'curl', 'ca-certificates', 'xz-utils', 'jq', 'file', 'openssh-client',
  'qemu-system-x86', 'qemu-utils', 'ovmf', 'genisoimage', 'clang', 'lld', 'build-essential',
  'libarchive-dev', 'libbz2-dev', 'python3', 'shellcheck'];

// ───────────────────────────── small helpers ─────────────────────────────

const now = () => Date.now();
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const lastLines = (s, n) => String(s || '').split('\n').slice(-n).join('\n');
const mkdirp = (d) => fs.mkdirSync(d, { recursive: true });

function sh(cmd, a, opts = {}) {
  const r = spawnSync(cmd, a, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  return {
    code: r.status === null || r.status === undefined ? 1 : r.status,
    out: r.stdout || '',
    err: (r.stderr || '') + (r.error ? String(r.error.message) : ''),
  };
}
const which = (c) => sh('sh', ['-c', `command -v ${c}`]).out.trim();
const git = (...a) => sh('git', ['-C', cfg.repoDir, ...a]);
function gitOk(...a) {
  const r = git(...a);
  if (r.code) throw new Error(`git ${a.join(' ')}: ${(r.err || r.out).trim().slice(0, 600)}`);
  return r.out;
}
const hasHead = () => git('rev-parse', '--verify', '-q', 'HEAD').code === 0;
const headSha = () => (hasHead() ? gitOk('rev-parse', 'HEAD').trim() : null);
const curBranch = () => git('symbolic-ref', '--short', '-q', 'HEAD').out.trim() || null;
const dirty = () => gitOk('status', '--porcelain').trim().length > 0;

// ───────────────────────────── state ─────────────────────────────

let S = {
  v: 1, token: null, gate: 'review', paused: false, pauseReason: '', base: 'main',
  ms: {}, proposals: [], notes: [], seq: 0,
  usage: { runs: 0, bySession: {} },
  activity: { phase: 'starting', since: now() },
  host: [],
};
const stateFile = () => path.join(cfg.stateDir, 'state.json');
function loadState() {
  try { S = { ...S, ...JSON.parse(fs.readFileSync(stateFile(), 'utf8')) }; } catch { /* first run */ }
  S.activity = { phase: 'starting', since: now() };
}
function saveState() {
  const tmp = stateFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(S, null, 1), { mode: 0o600 }); // holds the dashboard token
  fs.renameSync(tmp, stateFile());
}
const st = (m) => (S.ms[m.id] || (S.ms[m.id] = { status: 'todo', attempts: 0 }));
const cost = () => Object.values(S.usage.bySession).reduce((a, b) => a + b, 0);

// ───────────────────────────── events ─────────────────────────────

const events = [];
const sse = new Set();
let evSeq = 0;
let outWindow = 0;
let outCount = 0;
let outDropped = 0;
function sseSend(res, type, data) {
  try { res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); } catch { sse.delete(res); }
}
function emit(kind, text) {
  text = String(text === undefined || text === null ? '' : text).replace(/\s+$/, '');
  if (!text) return;
  if (kind === 'out') {
    // Build logs can be enormous. Show a sample live; the full log is on disk.
    const w = Math.floor(now() / 1000);
    if (w !== outWindow) {
      if (outDropped) push({ kind: 'out', text: `… ${outDropped} more lines (see the log file)` });
      outWindow = w; outCount = 0; outDropped = 0;
    }
    if (++outCount > 12) { outDropped++; return; }
  }
  push({ kind, text: text.slice(0, 6000) });
  if (kind !== 'out' && kind !== 'tool' && kind !== 'agent') {
    console.log(`${new Date().toTimeString().slice(0, 8)} ${kind.padEnd(5)} ${text.split('\n')[0].slice(0, 200)}`);
  }
}
function push(e) {
  e.n = ++evSeq; e.t = now();
  events.push(e);
  if (events.length > 800) events.shift();
  if (e.kind !== 'out') fs.appendFile(path.join(cfg.stateDir, 'events.jsonl'), JSON.stringify(e) + '\n', () => {});
  for (const c of sse) sseSend(c, 'ev', e);
}
function touch() {
  saveState();
  for (const c of sse) sseSend(c, 'state', {});
}
function setActivity(phase, m, extra) {
  S.activity = { phase, mid: m ? m.id : null, title: m ? m.title : null, since: now(), ...(extra || {}) };
  touch();
}

// ───────────────────────────── child processes ─────────────────────────────

let child = null;
function killTree(c) {
  c.stopped = true;
  try { process.kill(-c.pid, 'SIGTERM'); } catch { /* gone */ }
  setTimeout(() => { try { process.kill(-c.pid, 'SIGKILL'); } catch { /* gone */ } }, 8000).unref();
}
// Other things may run on this box, so checks, builds and the agent's shell
// commands run at low CPU and disk priority unless --no-nice is given.
let ionice;
function lowPriority(cmd, a) {
  if (!cfg.nice || process.platform !== 'linux') return [cmd, a];
  if (ionice === undefined) ionice = which('ionice');
  return ['nice', ['-n', '10', ...(ionice ? ['ionice', '-c', '2', '-n', '7'] : []), cmd, ...a]];
}
function freeGb() {
  try { const f = fs.statfsSync(cfg.root); return (f.bavail * f.bsize) / 2 ** 30; } catch { return Infinity; }
}
function run(cmd0, a0, { cwd, env, timeoutMs, onLine, logFile }) {
  const [cmd, a] = lowPriority(cmd0, a0);
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    const c = spawn(cmd, a, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child = c;
    const log = logFile ? fs.createWriteStream(logFile, { flags: 'a' }) : null;
    let timedOut = false;
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; killTree(c); }, timeoutMs) : null;
    const feed = (stream, tag) => {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (d) => {
        if (log) log.write(d);
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (onLine) onLine(l, tag); }
      });
      stream.on('end', () => { if (buf && onLine) onLine(buf, tag); });
    };
    feed(c.stdout, 'out'); feed(c.stderr, 'err');
    c.on('error', (e) => { if (timer) clearTimeout(timer); if (child === c) child = null; finish({ code: 127, error: e.message }); });
    c.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (log) log.end();
      if (child === c) child = null;
      finish({ code: code === null ? 143 : code, timedOut, stopped: !!c.stopped && !timedOut });
    });
  });
}
function childEnv() {
  return {
    ...process.env,
    EVN_WORK: cfg.work, EVN_REPO: cfg.repoDir, EVN_JOBS: String(cfg.jobs), EVN_FORGE: '1',
    // Let the agent's shell commands run long enough for builds and VM boots.
    BASH_DEFAULT_TIMEOUT_MS: process.env.BASH_DEFAULT_TIMEOUT_MS || '600000',
    BASH_MAX_TIMEOUT_MS: process.env.BASH_MAX_TIMEOUT_MS || '3600000',
  };
}

// ───────────────────────────── host checks and setup ─────────────────────────────

function preflight() {
  const out = [];
  const add = (id, label, ok, detail, fix) => out.push({ id, label, ok, detail: detail || '', fix: fix || '' });
  const root = process.getuid && process.getuid() === 0;

  const major = Number(process.versions.node.split('.')[0]);
  add('node', 'Node.js 18 or newer', major >= 18, process.versions.node, 'Install a current Node.js.');

  let osName = '';
  try { osName = (/^PRETTY_NAME="?([^"\n]*)/m.exec(fs.readFileSync('/etc/os-release', 'utf8')) || [])[1] || ''; } catch { /* not Linux */ }
  add('os', 'Linux host', process.platform === 'linux', osName || process.platform, 'The forge expects Ubuntu or Debian.');

  add('git', 'git', !!which('git'), which('git'));
  if (cfg.github) {
    const gh = which('gh');
    const auth = gh ? sh('gh', ['auth', 'status']) : { code: 1 };
    add('gh', 'GitHub CLI signed in', !!gh && auth.code === 0, gh ? (auth.code === 0 ? 'signed in' : 'not signed in') : 'gh not found', 'Run: gh auth login');
  }
  if (cfg.agent) {
    const v = sh(cfg.agentCmd, ['--version']);
    add('agent', 'Claude Code CLI', v.code === 0, v.code === 0 ? v.out.trim().split('\n')[0] : `${cfg.agentCmd} not found`, 'Install Claude Code and sign in, or pass --no-agent.');
  }

  let cpu = '';
  try { cpu = fs.readFileSync('/proc/cpuinfo', 'utf8'); } catch { /* no procfs */ }
  const vt = /\bvmx\b/.test(cpu) ? 'Intel VT-x' : /\bsvm\b/.test(cpu) ? 'AMD SVM' : '';
  add('vt', 'CPU virtualization extensions', !!vt, vt || 'no vmx or svm flag', 'Enable virtualization in the BIOS, or use a bare-metal box. Without it the bhyve checks cannot run.');

  let kvm = false; let kvmDetail = 'no /dev/kvm';
  if (fs.existsSync('/dev/kvm')) {
    try { fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK); kvm = true; kvmDetail = 'accessible'; } catch { kvmDetail = 'exists, but this user cannot open it'; }
  }
  add('kvm', 'KVM access', kvm, kvmDetail, fs.existsSync('/dev/kvm')
    ? 'Run: sudo usermod -aG kvm $USER, then log out and in again.'
    : 'Without KVM the test VM runs in slow emulation and the bhyve checks cannot run. Use a bare-metal box, or a VM with nested virtualization passed through.');

  let nested = '';
  for (const f of ['/sys/module/kvm_intel/parameters/nested', '/sys/module/kvm_amd/parameters/nested']) {
    try { nested = fs.readFileSync(f, 'utf8').trim(); } catch { /* other vendor */ }
  }
  add('nested', 'Nested virtualization', /^(Y|y|1)$/.test(nested), nested ? `nested=${nested}` : 'kvm module not loaded',
    'Needed to run bhyve inside the test VM. Set options kvm_intel nested=1 (or kvm_amd) in /etc/modprobe.d and reload the module.');

  let free = 0;
  try { mkdirp(cfg.root); const f = fs.statfsSync(cfg.root); free = (f.bavail * f.bsize) / 2 ** 30; } catch { /* old Node */ }
  add('disk', 'Free disk space (60 GB or more)', free >= 60, free ? `${free.toFixed(0)} GB free in ${cfg.root}` : 'unknown',
    'The FreeBSD source, object files and VM images need room. Pass --dir to use another disk.');
  const ram = os.totalmem() / 2 ** 30;
  add('ram', 'Memory (8 GB or more)', ram >= 7.5, `${ram.toFixed(0)} GB`, 'The test VM takes 4 GB and the build wants the rest.');
  add('cores', 'CPU cores', os.cpus().length >= 4, String(os.cpus().length), 'Builds will be slow with fewer than 4 cores.');

  if (process.platform === 'linux' && which('dpkg-query')) {
    const missing = APT.filter((p) => !/^ii/.test(sh('dpkg-query', ['-W', '-f=${db:Status-Abbrev}', p]).out));
    add('apt', 'Host packages', missing.length === 0, missing.length ? `missing: ${missing.join(' ')}` : 'all installed',
      `Run: sudo apt-get install -y ${missing.join(' ')}`);
    out.missing = missing;
  }
  if (root && cfg.agent) {
    add('root', 'Not running as root', false, 'running as root',
      'The agent runs shell commands as this user. A normal user in the kvm group limits what a mistake can touch.');
  }
  return out;
}

function printPreflight(list) {
  console.log('\nHost check');
  for (const c of list) {
    console.log(`  ${c.ok ? 'ok  ' : 'WARN'}  ${c.label.padEnd(34)} ${c.detail}`);
    if (!c.ok && c.fix) console.log(`        ${c.fix}`);
  }
  console.log('');
}

function install(list) {
  const missing = list.missing || [];
  const root = process.getuid && process.getuid() === 0;
  if (!root && !which('sudo') && missing.length) {
    console.log(`Cannot install packages without sudo. Install by hand: apt-get install -y ${missing.join(' ')}`);
    return;
  }
  const inherit = { stdio: 'inherit', env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } };
  if (missing.length) {
    console.log(`Installing: ${missing.join(' ')}`);
    spawnSync(root ? 'apt-get' : 'sudo', [...(root ? [] : ['apt-get']), 'update', '-q'], inherit);
    const r = spawnSync(root ? 'apt-get' : 'sudo',
      [...(root ? [] : ['env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get']), 'install', '-y', '--no-install-recommends', ...missing], inherit);
    if (r.status !== 0) console.log('apt-get reported a problem. The host check below shows what is still missing.');
  }
  const kvm = list.find((c) => c.id === 'kvm');
  if (!root && kvm && !kvm.ok && fs.existsSync('/dev/kvm')) {
    const user = os.userInfo().username;
    console.log(`Adding ${user} to the kvm group (takes effect at your next login).`);
    spawnSync('sudo', ['usermod', '-aG', 'kvm', user], inherit);
  }
}

// ───────────────────────────── repository ─────────────────────────────

function ensureClone() {
  mkdirp(cfg.root); mkdirp(cfg.work); mkdirp(cfg.stateDir);
  mkdirp(path.join(cfg.stateDir, 'proposals')); mkdirp(path.join(cfg.stateDir, 'runs'));
  if (!fs.existsSync(path.join(cfg.repoDir, '.git'))) {
    console.log(`Cloning ${cfg.remote || cfg.repo} into ${cfg.repoDir}`);
    const r = cfg.github
      ? sh('gh', ['repo', 'clone', cfg.repo, cfg.repoDir], { stdio: 'inherit' })
      : sh('git', ['clone', cfg.remote, cfg.repoDir], { stdio: 'inherit' });
    if (r.code) throw new Error('Could not clone the repository. Check access with: gh repo view ' + cfg.repo);
  }
  // The base branch: what origin calls its default, else whatever we are on.
  const remoteHead = git('symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD').out.trim().replace(/^origin\//, '');
  const cur = curBranch();
  S.base = remoteHead || (cur && !cur.startsWith('forge/') ? cur : S.base) || 'main';
  // A commit needs an author. Use the GitHub identity if git has none.
  if (!git('config', 'user.email').out.trim()) {
    let login = 'evernode-forge'; let id = '';
    if (cfg.github) {
      const u = sh('gh', ['api', 'user', '--jq', '.login + " " + (.id|tostring)']).out.trim().split(' ');
      if (u[0]) { login = u[0]; id = u[1] || ''; }
    }
    gitOk('config', 'user.name', login);
    gitOk('config', 'user.email', id ? `${id}+${login}@users.noreply.github.com` : `${login}@users.noreply.github.com`);
  }
}

function seedIfNeeded() {
  if (fs.existsSync(path.join(cfg.repoDir, 'forge', 'milestones.json'))) return false;
  let wrote = 0;
  const files = { ...SEED };
  if (process.env.FORGE_TEST_MILESTONES) files['forge/milestones.json'] = fs.readFileSync(process.env.FORGE_TEST_MILESTONES, 'utf8');
  for (const [rel, body] of Object.entries(files)) {
    const dst = path.join(cfg.repoDir, rel);
    if (fs.existsSync(dst)) continue;
    mkdirp(path.dirname(dst));
    fs.writeFileSync(dst, body);
    if (rel.endsWith('.sh')) fs.chmodSync(dst, 0o755);
    wrote++;
  }
  const self = path.join(cfg.repoDir, 'tools', 'forge.js');
  if (!fs.existsSync(self)) { mkdirp(path.dirname(self)); fs.copyFileSync(__filename, self); fs.chmodSync(self, 0o755); wrote++; }
  emit('info', `Wrote the initial codebase into the working tree (${wrote} files). It is waiting at the gate.`);
  return true;
}

const SEED_MS = {
  id: 'seed', builtin: true, title: 'Seed the initial codebase',
  goal: 'The initial scaffold of the repository: the design document, the rules for agents, the milestone ladder, the kernel configuration, and first-draft build and test scripts. Revise it as the owner asks. Do not start on later milestones here.',
  check: '(built in) the ladder parses and the core files exist',
};
const SEED_SUMMARY = 'The starting point for the repository, written by the forge script rather than by an agent run.\n\n'
  + '- docs/DESIGN.md: the settled decisions and the open questions\n'
  + '- CLAUDE.md: rules for agents working here\n'
  + '- forge/milestones.json: the ladder, ten milestones, each with a check\n'
  + '- upstream/freebsd.json: the FreeBSD release to pin (the commit is filled in by a later milestone)\n'
  + '- kernel/EVERNODE, build/: kernel config (GENERIC, nothing removed yet) and first-draft fetch and build scripts\n'
  + '- tests/: a QEMU harness and checks for the first four milestones; the rest are placeholders that fail\n'
  + '- tools/forge.js: a copy of this script\n\n'
  + 'The FreeBSD-side scripts are first drafts that have not been run yet. Making them work is what the first milestones are for.';
let msCache = [];
function milestones() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(cfg.repoDir, 'forge', 'milestones.json'), 'utf8'));
    msCache = j.milestones.filter((m) => m && m.id && m.title && m.check);
  } catch (e) {
    if (msCache.length) emit('warn', 'forge/milestones.json cannot be read (' + e.message + '). Using the last good copy.');
  }
  return [SEED_MS, ...msCache];
}

// ───────────────────────────── checks ─────────────────────────────

function seedCheck() {
  const bad = [];
  for (const f of ['docs/DESIGN.md', 'CLAUDE.md', 'forge/milestones.json']) {
    if (!fs.existsSync(path.join(cfg.repoDir, f))) bad.push('missing ' + f);
  }
  try {
    const j = JSON.parse(fs.readFileSync(path.join(cfg.repoDir, 'forge', 'milestones.json'), 'utf8'));
    if (!Array.isArray(j.milestones) || !j.milestones.length) bad.push('forge/milestones.json has no milestones');
  } catch (e) { bad.push('forge/milestones.json: ' + e.message); }
  for (const dir of ['tests', 'build']) {
    const d = path.join(cfg.repoDir, dir);
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.sh'))) {
      const r = sh('bash', ['-n', path.join(d, f)]);
      if (r.code) bad.push(`${dir}/${f}: ${r.err.trim()}`);
    }
  }
  return { ok: !bad.length, code: bad.length ? 1 : 0, tail: bad.join('\n') || 'The ladder parses, the core files exist and the shell scripts parse.', ms: 0 };
}

async function check(m) {
  if (m.builtin) return seedCheck();
  const dir = path.join(cfg.work, 'logs', m.id);
  mkdirp(dir);
  const logFile = path.join(dir, stamp() + '.log');
  setActivity('checking', m, { log: logFile });
  emit('check', `Checking "${m.title}": ${m.check}`);
  const t0 = now();
  const tail = [];
  const r = await run('bash', ['-c', m.check], {
    cwd: cfg.repoDir, env: childEnv(), timeoutMs: (m.timeoutMin || 60) * 60000, logFile,
    onLine: (l) => { tail.push(l); if (tail.length > 300) tail.shift(); emit('out', l); },
  });
  const res = {
    ok: r.code === 0 && !r.timedOut && !r.stopped,
    code: r.timedOut ? 124 : r.code,
    tail: tail.slice(-160).join('\n') + (r.timedOut ? `\n(timed out after ${m.timeoutMin || 60} minutes)` : '') + (r.error ? `\n${r.error}` : ''),
    log: logFile, ms: now() - t0, stopped: r.stopped, at: now(),
  };
  const s = st(m);
  s.last = { ok: res.ok, code: res.code, at: res.at, ms: res.ms, log: logFile, tail: lastLines(res.tail, 60) };
  if (!res.stopped) {
    const word = res.ok ? 'Check passed' : res.code === 77 ? 'This host cannot run the check' : `Check failed (exit ${res.code})`;
    emit(res.ok ? 'pass' : 'fail', `${word}: ${m.title} (${Math.round(res.ms / 1000)}s)`);
  }
  touch();
  return res;
}

// ───────────────────────────── the agent ─────────────────────────────

function brief(m, s, last) {
  const b = [];
  b.push(`You are working on the EvernodeOS repository. Milestone: "${m.title}" (id ${m.id}), attempt ${s.attempts} of ${cfg.maxAttempts}.`);
  b.push('', 'Goal', m.goal || m.title);
  b.push('', 'Done when', `The command \`${m.check}\` exits 0 when run from the repository root. The forge runs it after you finish and shows the owner your change. If the check takes more than a few minutes, do not run all of it yourself.`);
  if (last && !last.ok) {
    b.push('', `Last check result: exit ${last.code}${last.log ? ` (full log: ${last.log})` : ''}`, '```', lastLines(last.tail, 120), '```');
  }
  if (s.feedback) b.push('', 'The owner reviewed your last change and sent it back. Address this before anything else:', s.feedback);
  if (S.notes.length) { b.push('', 'Notes from the owner:'); for (const n of S.notes) b.push('- ' + n.text); }
  b.push('', 'Rules (CLAUDE.md has the full list)',
    '- Do not commit, push, switch branches or open pull requests. Leave your work as uncommitted changes in the working tree.',
    '- No sudo. Change nothing outside this repository and $EVN_WORK (' + cfg.work + ').',
    '- Never edit files under $EVN_WORK/freebsd-src. Never weaken a check to make it pass.',
    '- Keep the change focused on this milestone.',
    '', 'Finish with a short summary for the owner: what you changed, why, what you ran to verify it, and what is still uncertain.',
    'If you cannot continue without something only the owner can provide, start your final message with "BLOCKED:" and say exactly what is needed.');
  return b.join('\n');
}

function toolLine(c) {
  const i = c.input || {};
  const rel = (p) => String(p || '').replace(cfg.repoDir + '/', '').replace(cfg.work, '$EVN_WORK');
  if (c.name === 'Bash') return '$ ' + String(i.command || '').split('\n')[0].slice(0, 400);
  if (i.file_path) return `${c.name} ${rel(i.file_path)}`;
  if (i.pattern) return `${c.name} ${i.pattern}`;
  if (i.url) return `${c.name} ${i.url}`;
  if (i.query) return `${c.name} ${i.query}`;
  return c.name;
}

async function agent(m, text, useResume) {
  const s = st(m);
  const recDir = path.join(cfg.stateDir, 'runs');
  const id = `${m.id}-${stamp()}`;
  fs.writeFileSync(path.join(recDir, id + '.brief.md'), text);
  const before = { head: headSha(), branch: curBranch(), remote: git('ls-remote', '--heads', 'origin').out };

  const a = ['-p', text, '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'acceptEdits',
    '--allowedTools', 'Bash,Read,Edit,Write,Glob,Grep,WebFetch,WebSearch',
    '--disallowedTools', 'Bash(git commit *)', 'Bash(git push *)', 'Bash(gh *)', 'Bash(sudo *)',
    '--add-dir', cfg.work,
    '--max-turns', String(cfg.maxTurns)];
  if (cfg.model) a.push('--model', cfg.model);
  const resumed = !!(useResume && cfg.resume && s.sessionId);
  if (resumed) a.push('--resume', s.sessionId);

  setActivity('agent', m, { attempt: s.attempts });
  emit('info', `Agent run ${s.attempts}/${cfg.maxAttempts} on "${m.title}"${resumed ? ' (continuing its session)' : ''}`);
  let result = null; let sid = null; const errTail = [];
  const r = await run(cfg.agentCmd, a, {
    cwd: cfg.repoDir, env: childEnv(), timeoutMs: cfg.agentTimeoutMin * 60000,
    logFile: path.join(recDir, id + '.jsonl'),
    onLine: (line, tag) => {
      if (!line.trim()) return;
      if (tag === 'err') { errTail.push(line); if (errTail.length > 20) errTail.shift(); return; }
      let j;
      try { j = JSON.parse(line); } catch { emit('agent', line); return; }
      if (j.type === 'system' && j.subtype === 'init') { sid = j.session_id; }
      else if (j.type === 'system' && j.subtype === 'api_retry') emit('warn', `The API asked for a retry (${j.attempt}/${j.max_retries}): ${j.error}`);
      else if (j.type === 'assistant' && j.message && Array.isArray(j.message.content)) {
        for (const c of j.message.content) {
          if (c.type === 'text' && c.text && c.text.trim()) emit('agent', c.text);
          else if (c.type === 'tool_use') emit('tool', toolLine(c));
        }
      } else if (j.type === 'result') result = j;
    },
  });

  // Whatever happened, the agent must not have moved history. Put it back if it did.
  const after = { head: headSha(), branch: curBranch() };
  if (before.head && (after.head !== before.head || after.branch !== before.branch)) {
    emit('warn', 'The agent moved HEAD, which it is told not to do. Restoring it. Its file changes are kept as uncommitted work.');
    git('symbolic-ref', 'HEAD', 'refs/heads/' + before.branch);
    git('reset', '-q', '--mixed', before.head);
  }
  if (git('ls-remote', '--heads', 'origin').out !== before.remote) {
    pause('The remote changed while the agent was running. Check the repository on GitHub before you resume.');
    emit('error', 'Branches on the remote changed during the agent run. The agent is not allowed to push.');
  }

  if (r.stopped) return { stopped: true };
  if (result && (result.session_id || sid)) {
    s.sessionId = result.session_id || sid;
    if (typeof result.total_cost_usd === 'number') S.usage.bySession[s.sessionId] = result.total_cost_usd;
  }
  S.usage.runs++;
  // Running out of turns or time is not a failure: the work so far is in the
  // working tree, so go on to the check and let the next run continue.
  if (r.timedOut || (result && /max_turns/.test(String(result.subtype)))) {
    emit('warn', r.timedOut ? `The agent run passed the ${cfg.agentTimeoutMin}-minute limit and was stopped. Its work so far is kept.` : 'The agent used all its turns for this run. Its work so far is kept.');
    return { text: String((result && result.result) || '').trim() };
  }
  const failed = !result || result.is_error;
  if (failed) {
    if (resumed) { emit('warn', 'Could not continue the earlier agent session. Starting a fresh one.'); s.sessionId = null; return agent(m, text, false); }
    const why = result ? String(result.result || result.subtype || 'the run reported an error')
        : r.error ? r.error : `it exited with code ${r.code}${errTail.length ? ': ' + errTail.slice(-4).join(' ') : ''}`;
    return { error: why };
  }
  const out = String(result.result || '').trim();
  fs.writeFileSync(path.join(recDir, id + '.summary.md'), out);
  if (Array.isArray(result.permission_denials) && result.permission_denials.length) {
    emit('info', `${result.permission_denials.length} of the agent's tool calls were refused by its permission rules.`);
  }
  return { text: out };
}

// ───────────────────────────── the gate ─────────────────────────────

function snapshot() {
  gitOk('add', '-A');
  const tree = gitOk('write-tree').trim();
  const num = gitOk('diff', '--cached', '--no-renames', '--numstat', '-z').split('\0').filter(Boolean);
  const names = gitOk('diff', '--cached', '--no-renames', '--name-status', '-z').split('\0').filter(Boolean);
  const status = {};
  for (let i = 0; i + 1 < names.length; i += 2) status[names[i + 1]] = names[i];
  const files = num.map((l) => {
    const [add, del, ...p] = l.split('\t');
    const f = p.join('\t');
    return { path: f, add: add === '-' ? null : Number(add), del: del === '-' ? null : Number(del), status: status[f] || 'M' };
  });
  return { tree, files, diff: gitOk('diff', '--cached', '--no-renames') };
}

function propose(m, res, summary) {
  const snap = snapshot();
  if (!snap.files.length) return null;
  const prev = S.proposals.filter((p) => p.mid === m.id);
  const n = ++S.seq;
  const p = {
    id: 'c' + n, n, mid: m.id, rev: prev.length + 1,
    title: m.title,
    summary: summary || st(m).lastSummary || (m.builtin ? SEED_SUMMARY : ''),
    tree: snap.tree, files: snap.files,
    protected: snap.files.map((f) => f.path).filter((f) => PROTECTED.test(f)),
    check: { ok: res.ok, cmd: m.check, ms: res.ms || 0, tail: lastLines(res.tail, 25) },
    firstCommit: !hasHead(),
    status: 'pending', createdAt: now(),
  };
  fs.writeFileSync(path.join(cfg.stateDir, 'proposals', p.id + '.diff'), snap.diff);
  S.proposals.push(p);
  emit('gate', `Change ${p.id} is at the gate: ${p.title}${p.rev > 1 ? `, revision ${p.rev}` : ''} (${p.files.length} file${p.files.length === 1 ? '' : 's'})`);
  touch();
  return p;
}

function autoOk(p) {
  if (!p.check.ok) return false;
  if (S.gate === 'auto') return true;
  if (S.gate === 'hold-checks') return p.protected.length === 0;
  return false;
}

function commitMessage(p) {
  const who = p.decidedBy === 'auto' ? `the forge gate in ${S.gate} mode` : 'the owner';
  return `${p.mid}: ${p.title}\n\n${p.summary || '(no summary)'}\n\nCheck: ${p.check.cmd} -> ${p.check.ok ? 'passed' : 'not passed'}\nWritten by the forge agent. Approved by ${who}.\n`;
}

async function land(p) {
  const m = milestones().find((x) => x.id === p.mid) || { id: p.mid, title: p.title };
  const br = `forge/${p.mid}-${p.n}`;
  const base = S.base;
  const msg = path.join(cfg.stateDir, 'proposals', p.id + '.msg');
  setActivity('merging', m, { proposal: p.id });
  p.error = '';
  // Each stage is recorded, so a failure half way (network, GitHub) resumes
  // from where it stopped when the change is approved again.
  try {
    if (!p.stage) {
      // Commit exactly the tree that was shown at the gate, nothing else.
      gitOk('add', '-A');
      if (gitOk('write-tree').trim() !== p.tree) {
        p.status = 'superseded'; p.decision = null;
        emit('warn', `The working tree changed after ${p.id} was shown. Showing the new version instead of landing the old one.`);
        const again = propose(m, { ok: p.check.ok, tail: p.check.tail, ms: p.check.ms }, p.summary);
        if (again) again.note = 'The files changed after the previous version was shown, so that version was not landed.';
        touch();
        return;
      }
      fs.writeFileSync(msg, commitMessage(p));
      if (p.firstCommit) gitOk('branch', '-M', base); else gitOk('checkout', '-q', '-B', br);
      gitOk('commit', '-q', '-F', msg);
      p.stage = 'committed'; touch();
    }
    if (p.stage === 'committed') {
      if (p.firstCommit) {
        // An empty repository has no branch to open a pull request against.
        gitOk('push', '-q', '-u', 'origin', base);
        return landed(p, m, 'first commit, pushed straight to ' + base);
      }
      gitOk('push', '-q', '--force', '-u', 'origin', br);
      p.stage = 'pushed'; touch();
    }
    if (p.stage === 'pushed' && !cfg.github) {
      gitOk('checkout', '-q', base);
      gitOk('merge', '-q', '--squash', br);
      gitOk('commit', '-q', '-F', msg);
      p.stage = 'squashed'; touch();
    }
    if (p.stage === 'squashed') {
      gitOk('push', '-q', 'origin', base);
      p.stage = 'merged'; touch();
    }
    if (p.stage === 'pushed') {
      if (!p.pr) {
        const body = path.join(cfg.stateDir, 'proposals', p.id + '.body.md');
        fs.writeFileSync(body, `${p.summary || '(no summary)'}\n\n---\nMilestone: \`${p.mid}\`\nCheck: \`${p.check.cmd}\` ${p.check.ok ? 'passed' : 'did not pass'}\nApproved at the forge gate by ${p.decidedBy === 'auto' ? `auto (${S.gate})` : 'the owner'}.\n`);
        const r = sh('gh', ['pr', 'create', '--repo', cfg.repo, '--base', base, '--head', br, '--title', `${p.mid}: ${p.title}`, '--body-file', body], { cwd: cfg.repoDir });
        const url = (/https:\/\/\S+\/pull\/\d+/.exec(r.out + r.err) || [])[0];
        if (!url) throw new Error('gh pr create: ' + (r.err || r.out).trim().slice(0, 500));
        p.pr = { url };
        emit('gate', `Opened ${url}`);
        touch();
      }
      let state = '';
      try { state = JSON.parse(sh('gh', ['pr', 'view', p.pr.url, '--json', 'state'], { cwd: cfg.repoDir }).out).state; } catch { /* treat as open */ }
      if (state === 'CLOSED') {
        p.status = 'closed'; p.decision = null;
        git('checkout', '-q', base);
        pause(`${p.pr.url} was closed on GitHub without merging. Its commit is still on the branch ${br}.`);
        return;
      }
      if (state !== 'MERGED') {
        let r = sh('gh', ['pr', 'merge', p.pr.url, '--squash'], { cwd: cfg.repoDir });
        if (r.code) r = sh('gh', ['pr', 'merge', p.pr.url, '--merge'], { cwd: cfg.repoDir });
        if (r.code) {
          if (p.status !== 'pr-open') emit('gate', `GitHub would not merge ${p.pr.url} yet (${(r.err || r.out).trim().split('\n')[0]}). Waiting for it to be merged there.`);
          p.status = 'pr-open'; p.waitUntil = now() + 30000; p.decision = null;
          touch();
          return;
        }
      }
      p.stage = 'merged'; touch();
    }
    if (p.stage === 'merged') {
      gitOk('checkout', '-q', base);
      if (cfg.github) {
        gitOk('fetch', '-q', 'origin', base);
        gitOk('merge', '-q', '--ff-only', 'origin/' + base);
      }
      git('branch', '-q', '-D', br);
      git('push', '-q', 'origin', '--delete', br);
      if (gitOk('rev-parse', 'HEAD^{tree}').trim() !== p.tree) {
        emit('warn', `${base} now differs from what was approved in ${p.id}. Someone else may have pushed to it.`);
      }
      landed(p, m, p.pr ? p.pr.url : 'merged into ' + base);
    }
  } catch (e) {
    p.status = 'pending'; p.decision = null; p.error = e.message;
    emit('error', `Could not land ${p.id}: ${e.message}`);
    pause(`Landing ${p.id} failed: ${e.message.split('\n')[0]}. Fix the cause, then approve it again.`);
  }
}

function landed(p, m, how) {
  p.status = 'merged'; p.stage = 'merged'; p.decision = null; p.mergedAt = now(); p.sha = headSha();
  const s = st(m);
  s.feedback = '';
  if (p.check.ok) { s.status = 'passed'; s.passedAt = now(); }
  emit('gate', `Landed ${p.id}: ${p.title} (${how})`);
  touch();
}

function sendBack(p) {
  const m = milestones().find((x) => x.id === p.mid);
  p.status = 'sent-back'; p.decidedAt = now(); p.decision = null;
  git('reset', '-q');
  if (m) { const s = st(m); s.feedback = p.feedback; s.attempts = 0; s.status = 'todo'; }
  emit('gate', `You sent ${p.id} back to the agent.`);
  touch();
}

function discard(p) {
  if (hasHead()) { git('reset', '-q', '--hard'); } else { git('rm', '-r', '-q', '-f', '--cached', '.'); }
  git('clean', '-fdq');
  p.status = 'discarded'; p.decidedAt = now(); p.decision = null;
  emit('gate', `You discarded ${p.id}. The working tree is clean again.`);
  pause(`You discarded "${p.title}". Leave a note for the agent if you want a different approach, then resume.`);
}

// ───────────────────────────── the loop ─────────────────────────────

let wake = () => {};
const nap = (ms) => new Promise((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });
function pause(reason) { S.paused = true; S.pauseReason = reason || ''; touch(); }
function block(m, reason) {
  const s = st(m); s.status = 'blocked'; s.blocked = reason;
  emit('warn', `"${m.title}" needs you: ${reason.split('\n')[0]}`);
  touch();
}

const AGAIN = 0; const WAIT = 1;
async function tick() {
  // Decisions come first and are handled even while paused.
  const p = S.proposals.find((x) => x.status === 'pending' || x.status === 'pr-open');
  if (p) {
    if (p.decision === 'discard') { discard(p); return AGAIN; }
    if (p.decision === 'sendback') { sendBack(p); return AGAIN; }
    if (p.status === 'pr-open') {
      if (now() < (p.waitUntil || 0)) return WAIT;
      await land(p);
      return p.status === 'pr-open' ? WAIT : AGAIN;
    }
    if (p.decision === 'approve') { p.decidedBy = 'you'; p.decidedAt = now(); await land(p); return AGAIN; }
    if (!p.error && !S.paused && autoOk(p)) { p.decidedBy = 'auto'; p.decidedAt = now(); await land(p); return AGAIN; }
    if (S.activity.phase !== 'waiting' || S.activity.proposal !== p.id) setActivity('waiting', { id: p.mid, title: p.title }, { proposal: p.id });
    return WAIT;
  }
  if (S.paused) { if (S.activity.phase !== 'paused') setActivity('paused'); return WAIT; }
  // Never let a build or an image download fill a disk that other things share.
  if (freeGb() < cfg.minFreeGb) {
    pause(`Only ${freeGb().toFixed(1)} GB is free on the disk holding ${cfg.root} (the floor is ${cfg.minFreeGb} GB). Free some space or move --dir, then resume.`);
    return AGAIN;
  }
  // A discarded seed is written again rather than handed to the agent to reinvent.
  if (st(SEED_MS).status !== 'passed' && seedIfNeeded()) return AGAIN;

  const m = milestones().find((x) => !['passed', 'skipped'].includes(st(x).status));
  if (!m) { if (S.activity.phase !== 'done') { setActivity('done'); emit('info', 'Every milestone on the ladder has passed.'); } return WAIT; }
  const s = st(m);
  if (s.status === 'blocked') { if (S.activity.phase !== 'blocked') setActivity('blocked', m); return WAIT; }

  let last = s.last;
  if (!s.feedback) {
    const res = await check(m);
    if (res.stopped) return WAIT;
    last = res;
    if (res.ok) {
      if (dirty() && propose(m, res)) return AGAIN;
      s.status = 'passed'; s.passedAt = now(); touch();
      return AGAIN;
    }
    if (res.code === 77) { block(m, 'This host cannot run the check.\n' + lastLines(res.tail, 6)); return AGAIN; }
    if (s.attempts >= cfg.maxAttempts) { block(m, `The check still fails after ${s.attempts} agent runs.`); return AGAIN; }
  }
  if (!cfg.agent) { block(m, 'The check fails and the agent is switched off (--no-agent).'); return AGAIN; }

  s.attempts++;
  const text = brief(m, s, last);
  const sentFeedback = s.feedback; const sentNotes = S.notes.length;
  const a = await agent(m, text, true);
  if (a.stopped) { s.attempts--; touch(); return WAIT; }
  if (a.error) {
    s.attempts--;
    emit('error', 'The agent run failed: ' + a.error);
    pause('The agent run failed: ' + String(a.error).split('\n')[0].slice(0, 300).replace(/[.\s]+$/, '') + '. No work was lost. Resume when ready.');
    return AGAIN;
  }
  if (sentFeedback) s.feedback = '';
  S.notes.splice(0, sentNotes);
  s.lastSummary = a.text;
  if (/^\s*BLOCKED:/i.test(a.text)) { block(m, a.text.replace(/^\s*BLOCKED:\s*/i, '')); return AGAIN; }
  touch();
  return AGAIN;
}

async function loop() {
  for (;;) {
    let r = WAIT;
    try { r = await tick(); } catch (e) {
      emit('error', 'The forge hit an error: ' + (e.stack || e.message));
      pause('The forge hit an error: ' + e.message.split('\n')[0]);
    }
    if (r === WAIT) await nap(5000);
  }
}

// ───────────────────────────── dashboard server ─────────────────────────────

function publicState() {
  const list = milestones().map((m) => ({ id: m.id, title: m.title, goal: m.goal || '', check: m.check, builtin: !!m.builtin, ...st(m), sessionId: undefined }));
  return {
    version: VERSION, repo: cfg.repo, github: cfg.github, base: S.base, root: cfg.root,
    gate: S.gate, paused: S.paused, pauseReason: S.pauseReason, running: !!child,
    activity: S.activity, milestones: list, notes: S.notes,
    proposals: S.proposals.slice(-60), host: S.host,
    usage: { runs: S.usage.runs, costUsd: cost() }, agent: cfg.agent, maxAttempts: cfg.maxAttempts, now: now(),
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (d) => { b += d; if (b.length > 1e6) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });
}
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function startServer() {
  if (!S.token) { S.token = crypto.randomBytes(18).toString('hex'); saveState(); }
  const srv = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://forge');
      if (u.pathname === '/' && u.searchParams.get('t') && safeEq(u.searchParams.get('t'), S.token)) {
        res.writeHead(302, { 'Set-Cookie': `forge_t=${S.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`, Location: '/' });
        return res.end();
      }
      const ck = /(?:^|;\s*)forge_t=([a-f0-9]+)/.exec(req.headers.cookie || '');
      if (!ck || !safeEq(ck[1], S.token)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Open the link the forge printed in its terminal. It carries the access token.\n');
      }
      if (req.method === 'POST') {
        const o = req.headers.origin;
        if (o && new URL(o).host !== req.headers.host) return json(res, 403, { error: 'cross-site request refused' });
      }
      if (u.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
      if (req.method === 'GET' && u.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(DASHBOARD);
      }
      if (req.method === 'GET' && u.pathname === '/api/state') return json(res, 200, publicState());
      if (req.method === 'GET' && u.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write('retry: 2000\n\n');
        for (const e of events.slice(-300)) sseSend(res, 'ev', e);
        sse.add(res);
        req.on('close', () => sse.delete(res));
        return;
      }
      let mm = /^\/api\/proposal\/(c\d+)\/diff$/.exec(u.pathname);
      if (req.method === 'GET' && mm) {
        const f = path.join(cfg.stateDir, 'proposals', mm[1] + '.diff');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(fs.existsSync(f) ? fs.readFileSync(f) : '');
      }
      if (req.method !== 'POST') return json(res, 404, { error: 'not found' });
      const body = await readBody(req);

      if (u.pathname === '/api/gate') {
        if (!GATES.includes(body.mode)) return json(res, 400, { error: 'unknown gate mode' });
        S.gate = body.mode; emit('gate', `Gate set to ${body.mode}.`);
      } else if (u.pathname === '/api/pause') {
        pause('You paused the loop.'); emit('info', 'Paused. The current step finishes first.');
      } else if (u.pathname === '/api/stop') {
        pause('You stopped the current run.'); if (child) killTree(child); emit('info', 'Stopped the current run.');
      } else if (u.pathname === '/api/resume') {
        S.paused = false; S.pauseReason = ''; emit('info', 'Resumed.');
      } else if (u.pathname === '/api/note') {
        const t = String(body.text || '').trim().slice(0, 4000);
        if (!t) return json(res, 400, { error: 'empty note' });
        S.notes.push({ text: t, at: now() }); emit('info', 'Note queued for the next agent run.');
      } else if ((mm = /^\/api\/proposal\/(c\d+)\/(approve|sendback|discard)$/.exec(u.pathname))) {
        const p = S.proposals.find((x) => x.id === mm[1]);
        if (!p || p.status !== 'pending') return json(res, 409, { error: 'That change is no longer waiting.' });
        if (p.stage && mm[2] !== 'approve') return json(res, 409, { error: 'This change is already part way through landing. Approve it again to finish.' });
        if (mm[2] === 'sendback') {
          const t = String(body.comment || '').trim().slice(0, 8000);
          if (!t) return json(res, 400, { error: 'Say what should change.' });
          p.feedback = t;
        }
        p.decision = mm[2]; p.error = '';
        if (mm[2] !== 'discard' && S.paused && /^Landing/.test(S.pauseReason)) { S.paused = false; S.pauseReason = ''; }
      } else if ((mm = /^\/api\/milestone\/([\w.-]+)\/(retry|skip|recheck)$/.exec(u.pathname))) {
        const m = milestones().find((x) => x.id === mm[1]);
        if (!m) return json(res, 404, { error: 'no such milestone' });
        const s = st(m);
        if (mm[2] === 'skip') { s.status = 'skipped'; s.blocked = ''; emit('info', `You skipped "${m.title}".`); }
        else {
          const t = String(body.note || '').trim().slice(0, 4000);
          if (t) S.notes.push({ text: t, at: now() });
          s.status = 'todo'; s.blocked = ''; if (mm[2] === 'retry') s.attempts = 0;
          emit('info', mm[2] === 'retry' ? `Retrying "${m.title}".` : `Re-running the check for "${m.title}".`);
        }
      } else return json(res, 404, { error: 'not found' });
      touch(); wake();
      return json(res, 200, { ok: true });
    } catch (e) {
      try { json(res, 500, { error: e.message }); } catch { /* socket gone */ }
    }
  });
  srv.on('error', (e) => { console.error(`The dashboard could not start on ${cfg.host}:${cfg.port}: ${e.message}`); process.exit(1); });
  srv.listen(cfg.port, cfg.host, () => {
    const shown = cfg.host === '0.0.0.0' ? os.hostname() : cfg.host;
    console.log(`\nDashboard: http://${shown}:${cfg.port}/?t=${S.token}`);
    if (cfg.host === '127.0.0.1') console.log(`From another machine: ssh -L ${cfg.port}:127.0.0.1:${cfg.port} <this box>, then open the link above.\n`);
  });
  setInterval(() => { for (const c of sse) { try { c.write(': ping\n\n'); } catch { sse.delete(c); } } }, 20000).unref();
}

// ───────────────────────────── main ─────────────────────────────

async function main() {
  console.log(`EvernodeOS forge ${VERSION}`);
  let host = preflight();
  if (args._[0] === 'doctor') { printPreflight(host); process.exit(host.every((c) => c.ok) ? 0 : 1); }
  if (cfg.install && process.platform === 'linux') { install(host); host = preflight(); }
  printPreflight(host);
  for (const need of ['git', 'gh', 'agent']) {
    const c = host.find((x) => x.id === need);
    if (c && !c.ok) { console.error(`Cannot continue: ${c.label} (${c.detail}). ${c.fix}`); process.exit(1); }
  }
  mkdirp(cfg.stateDir);
  loadState();
  if (cfg.gate) { if (!GATES.includes(cfg.gate)) { console.error('--gate must be one of: ' + GATES.join(', ')); process.exit(1); } S.gate = cfg.gate; }
  if (cfg.startPaused) { S.paused = true; S.pauseReason = 'Started with --paused.'; }
  S.host = host.map((c) => ({ ...c }));
  ensureClone();
  seedIfNeeded();
  saveState();
  startServer();
  const bye = () => { if (child) killTree(child); try { saveState(); } catch { /* shutting down */ } setTimeout(() => process.exit(0), child ? 1500 : 0); };
  // SIGHUP too: a dropped SSH session must not leave an agent running with nobody at the gate.
  process.on('SIGINT', bye); process.on('SIGTERM', bye); process.on('SIGHUP', bye);
  emit('info', `Gate: ${S.gate}. Base branch: ${S.base}. Work directory: ${cfg.work}. Build jobs: ${cfg.jobs}.${cfg.nice ? ' Low priority.' : ''}`);
  loop();
}

main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });

