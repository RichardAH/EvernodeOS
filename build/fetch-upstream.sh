#!/usr/bin/env bash
# Fetch the pinned FreeBSD source into $EVN_WORK/freebsd-src.
#   build/fetch-upstream.sh         check out the commit pinned in upstream/freebsd.json
#   build/fetch-upstream.sh --pin   resolve the release tag and record its commit as the pin
# The source tree is never edited: changes live in kernel/, build/ and patches/.
set -euo pipefail

: "${EVN_WORK:?EVN_WORK is not set}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PIN="$REPO/upstream/freebsd.json"
SRC="$EVN_WORK/freebsd-src"

get() { jq -er --arg k "$1" '.[$k] // empty' "$PIN"; }

url="$(get repo)"
tag="$(get tag)"

if [ ! -d "$SRC/.git" ]; then
  echo "--- cloning $url at $tag" >&2
  git clone --depth 1 --branch "$tag" "$url" "$SRC"
fi

if [ "${1:-}" = "--pin" ]; then
  git -C "$SRC" fetch --depth 1 origin "refs/tags/$tag:refs/tags/$tag"
  commit="$(git -C "$SRC" rev-parse "refs/tags/$tag^{commit}")"
  tmp="$PIN.tmp"
  jq --arg c "$commit" '.commit = $c' "$PIN" > "$tmp"
  mv "$tmp" "$PIN"
  echo "pinned $tag at $commit"
  exit 0
fi

commit="$(get commit)" || {
  echo "no commit is pinned yet; run: build/fetch-upstream.sh --pin" >&2
  exit 1
}

if [ "$(git -C "$SRC" rev-parse HEAD)" != "$commit" ]; then
  echo "--- fetching pinned commit $commit" >&2
  git -C "$SRC" fetch --depth 1 origin "$commit"
  git -C "$SRC" checkout -q --detach "$commit"
fi
echo "$SRC is at $commit"
