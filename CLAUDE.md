# Rules for agents working in this repository

Read `docs/DESIGN.md` first. Items under "Settled" are decided. Items under
"Still open" are the owner's to decide: do not settle one as a side effect.

## How work lands

- You never commit, push, create branches, or open pull requests. The forge
  (`tools/forge.js`) shows your working-tree changes to the owner and lands
  them after review.
- Work on one milestone at a time, the one named in your brief. Keep the
  change as small as the milestone allows.
- End every run with a short summary: what you changed, why, what you ran to
  verify it, and what is still uncertain.
- If you cannot continue without something only the owner can provide (a host
  package, a BIOS setting, a decision), start your final message with
  `BLOCKED:` and say exactly what is needed.

## Boundaries

- No `sudo`. Change nothing outside this repository and `$EVN_WORK`.
- Large or generated things (images, source trees, object files, logs) live
  under `$EVN_WORK`, never in the repository.
- FreeBSD is pinned in `upstream/freebsd.json`. Never edit files under
  `$EVN_WORK/freebsd-src`. Express a change as kernel config (`kernel/`), a
  build knob (`build/src.conf`), or, last, a patch file under `patches/` with
  a comment saying why config could not do it.
- Keep the stock driver set. Trim protocols, filesystems and compatibility
  layers, one removal per change, each with a test that still passes.

## Checks

- Every milestone in `forge/milestones.json` has a `check` command, run from
  the repository root. Exit 0 is a pass. Exit 77 means this host cannot run
  the check (no KVM, nested virtualization off, a host tool missing). Any
  other exit is a failure.
- The forge runs the check after you finish. Run it yourself when it is quick;
  do not sit through a long build twice.
- Never weaken a check to make it pass. If a check is wrong, fix it and say so
  in your summary. The owner reviews every change under `tests/` and `forge/`.
- A milestone whose check is `tests/todo.sh` has no check yet. Writing a real
  one is part of that milestone.

## Style

- Shell scripts: bash, `set -euo pipefail`, clean under `shellcheck`.
- Build and test steps must be safe to re-run and should reuse cached work.
- Say what a script does at its top, in two or three lines.
- Several scripts here are first drafts written before they could be run.
  Treat them as a starting point, not as known-good.
