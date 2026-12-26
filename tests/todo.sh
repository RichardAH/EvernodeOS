#!/usr/bin/env bash
# Placeholder check for a milestone that has no check yet. Always fails.
echo "No check has been written yet for milestone '${1:-?}'." >&2
echo "Write tests/<name>.sh for it, point forge/milestones.json at it, and make it pass." >&2
exit 1
