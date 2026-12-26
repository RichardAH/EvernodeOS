# EvernodeOS WIP

A cut-down FreeBSD and bhyve host that runs each tenancy as its own small
Linux guest. The design is in [docs/DESIGN.md](docs/DESIGN.md).

## Layout

| Path | What it holds |
| --- | --- |
| `docs/DESIGN.md` | Settled decisions and open questions |
| `forge/milestones.json` | The ladder of milestones, each with a check |
| `upstream/freebsd.json` | The pinned FreeBSD release and commit |
| `kernel/EVERNODE` | Kernel configuration |
| `build/` | Fetch and build scripts, userland build knobs, the list of what goes on the box (`world.keep`), and the disk image's own settings (`image/`) |
| `tests/` | The checks, and the QEMU harness they share |
| `tools/forge.js` | The bench: agent loop, review gate and dashboard |
| `CLAUDE.md` | Rules for agents working here |

Images, the FreeBSD source tree, object files and logs live outside the
repository, in the work directory (`$EVN_WORK`).

## Running the bench

```
node tools/forge.js
```

It checks the host, installs missing tools, then walks the ladder: run the
milestone's check, let the agent work on a failure, show you the resulting
change, and land it as a pull request once it is approved. Open the link it
prints to see progress and review changes. `node tools/forge.js --help` lists
the options.

## Running a check by hand

```
export EVN_WORK=$HOME/evernodeos/work
tests/stock-boot.sh
```

Exit 0 is a pass, 77 means the host cannot run the check, anything else is a
failure.
