#!/usr/bin/env bash
# Milestone pin-upstream: upstream/freebsd.json names an exact commit, the
# source tree in $EVN_WORK is at that commit, it is the release tag's commit,
# and nothing in the tree has been modified.
# shellcheck source=tests/lib.sh
. "$(dirname "$0")/lib.sh"
need git jq

commit="$(pin commit)" || fail "upstream/freebsd.json has no pinned commit (run build/fetch-upstream.sh --pin)"
tag="$(pin tag)"
src="$EVN_WORK/freebsd-src"

[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || fail "the pinned commit is not a full hash: $commit"

"$REPO/build/fetch-upstream.sh"

have="$(git -C "$src" rev-parse HEAD)"
[ "$have" = "$commit" ] || fail "the source tree is at $have, the pin says $commit"

tagged="$(git -C "$src" rev-parse "refs/tags/$tag^{commit}" 2>/dev/null)" ||
  fail "the tag $tag is not present in the source tree"
[ "$tagged" = "$commit" ] || fail "the pinned commit is not the $tag tag ($tagged)"

[ -z "$(git -C "$src" status --porcelain)" ] ||
  fail "the source tree has local modifications; upstream must stay untouched"

echo "PASS: FreeBSD $tag pinned at $commit, tree unmodified"
