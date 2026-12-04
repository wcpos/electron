#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
ref=$(sed 's/^[[:space:]]*//;s/[[:space:]]*$//' .monorepo-ref)
readonly pairs=(
  "scripts/patch-rxdb-premium-sqlite-query-translation.mjs:scripts/patch-rxdb-premium-sqlite-query-translation.mjs"
  "scripts/rxdb-premium-sqlite-query-translation.test.mjs:scripts/rxdb-premium-sqlite-query-translation.test.mjs"
  "scripts/patch-rxdb-premium-open-write-count.mjs:scripts/patch-rxdb-premium-open-write-count.mjs"
  "scripts/rxdb-premium-open-write-count.test.mjs:scripts/rxdb-premium-open-write-count.test.mjs"
  "src/main/redact.ts:packages/utils/src/logger/redact.ts"
)
readonly fix="copy the monorepo file over the local one, or bump .monorepo-ref"
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
mismatches=0

for pair in "${pairs[@]}"; do
  local_path=${pair%%:*}
  monorepo_path=${pair#*:}
  gh api "repos/wcpos/monorepo/contents/$monorepo_path?ref=$ref" \
    -H "Accept: application/vnd.github.raw" > "$tmp"
  local_sha=$(shasum -a 256 "$local_path" | cut -d ' ' -f 1)
  monorepo_sha=$(shasum -a 256 "$tmp" | cut -d ' ' -f 1)
  if [ "$local_sha" != "$monorepo_sha" ]; then
    echo "$local_path != wcpos/monorepo/$monorepo_path at $ref: $fix"
    mismatches=1
  fi
done

gh api "repos/wcpos/monorepo/contents/package.json?ref=$ref" \
  -H "Accept: application/vnd.github.raw" > "$tmp"
for dependency in rxdb rxdb-premium; do
  local_version=$(jq -r --arg dep "$dependency" '.dependencies[$dep]' package.json)
  monorepo_version=$(jq -r --arg dep "$dependency" '.devDependencies[$dep]' "$tmp")
  if [ "$local_version" != "$monorepo_version" ]; then
    echo "package.json (dependencies.$dependency=$local_version) != wcpos/monorepo/package.json (devDependencies.$dependency=$monorepo_version) at $ref: $fix"
    mismatches=1
  fi
done

exit "$mismatches"
