#!/usr/bin/env bash
# Compare the tree under test to its real target, even when the contributor
# last updated their branch before a competing revision landed.
set -euo pipefail
contract=packages/federation/test-vectors/pwf3-revisions.json
if [[ ${GITHUB_EVENT_NAME:-} == pull_request ]]; then
  read -r base head extra <<<"$(git show -s --format=%P HEAD)"
  if [[ -z $base || -z $head || -n $extra || $head != "$PWF3_PR_HEAD" || $(git rev-parse HEAD) != "$GITHUB_SHA" ]]; then
    echo "Expected the tested GitHub merge with its two parents" >&2
    exit 1
  fi
else
  base=$(git rev-parse --verify "${1:?Pass the local target ref}^{commit}")
fi

echo "PWF3 profile comparison against $base"
unset PWF3_TARGET_CONTRACT
published=$(git ls-tree --name-only "$base" -- "$contract")
if [[ $published == "$contract" ]]; then
  mkdir -p .local
  PWF3_TARGET_CONTRACT=$(mktemp .local/pwf3-target.XXXXXXXX)
  export PWF3_TARGET_CONTRACT
  trap 'rm -f "$PWF3_TARGET_CONTRACT"' EXIT
  git show "$base:$contract" > "$PWF3_TARGET_CONTRACT"
  # Vitest workers run in the package directory.
  export PWF3_TARGET_CONTRACT="$PWD/$PWF3_TARGET_CONTRACT"
else
  # Bootstrap only against the reviewed pre-ledger PWR-1048 corpus. If the
  # merge parent evolved first, stop and integrate its new witnesses.
  corpus=packages/federation/test-vectors/pwf3-conditional-v1.json
  test "$(git rev-parse "$base:$corpus")" = 8ca4bff50f4069f1c56eee7c0f082134385ae5be
  # CONNECT 18 landed without the staged lookup and subscription sweep cases.
  # Pin both sides of this one-time fixture expansion.
  test "$(git hash-object "$corpus")" = a4c043e7e20ca1f2745cb195c1de29a32c057017
  git diff --exit-code --stat "$base" -- packages/shared/src/contracts/__tests__/pwf3-*.json
fi
test -s "$contract"
PWF3_ADMISSION_SWEEP=1 pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 \
  pwf3-revisions.test.ts pwf3-profile-offer.test.ts pwf3-conditional.test.ts pwf3-admission.test.ts \
  pwf3-subscription-registry.test.ts connect-bindings.test.ts pwf3-runtime-policy.test.ts \
  pwf3-workspace-revalidation.property.test.ts packages/federation/src/pwf3-quic/__tests__/carrier.dst.property.test.ts
