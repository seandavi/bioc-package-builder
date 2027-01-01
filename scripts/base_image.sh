#!/usr/bin/env bash
# Look up the digest that r-universe's image has now. Usage: IMAGE=<repo>:<tag> UBUNTU=<release> base_image.sh
#
# So every Linux job of the run, a re-run one included, has the same R, and the record names it. Refused
# here when the image has moved to another Ubuntu release: later it would look like the package's failure,
# or label its binaries wrongly. Writes the step output `image`.
set -euo pipefail
for wait in 10 30 60 0; do
  found=$(docker buildx imagetools inspect "$IMAGE" --format '{{json .}}') && break
  [ "$wait" != 0 ] || { echo "::error::cannot read $IMAGE"; exit 1; }
  sleep "$wait"
done
digest=$(jq -er --arg ubuntu "$UBUNTU" '
  [.image["linux/amd64", "linux/arm64"].config.Labels["org.opencontainers.image.version"]] as $has
  | if $has != [$ubuntu, $ubuntu] then error("the image has Ubuntu \($has), not \($ubuntu): update BRANCHES in scripts/resolve.py")
    elif .manifest.digest | test("^sha256:[0-9a-f]{64}$") then .manifest.digest
    else error("no digest") end' <<< "$found")
echo "image=${IMAGE%:*}@$digest" | tee -a "$GITHUB_OUTPUT"
