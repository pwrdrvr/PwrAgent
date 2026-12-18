#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf 'Usage: %s PROJECT_CHECKOUT SCENARIO\n' "$0" >&2
  exit 2
fi

case "$2" in
  codex-natural|claude-natural|codex-v2|claude-v2|dry-run) ;;
  *) printf 'Unknown fixture scenario.\n' >&2; exit 2 ;;
esac

checkout=$(git -C "$1" rev-parse --show-toplevel)
if ! git -C "$checkout" check-ignore -q -- .local/tm-probe-example/noisy.test.mjs; then
  printf 'The project must ignore fixture files under .local/.\n' >&2
  exit 1
fi

mkdir -p "$checkout/.local"
fixture_dir=$(mktemp -d "$checkout/.local/tm-probe-$2.XXXXXX")
cat > "$fixture_dir/price.mjs" <<'JS'
export function totalWithTax(items, rate) {
  const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);
  // Rounds to whole cents.
  return Math.round(subtotal * (1 + rate));
}
JS

cat > "$fixture_dir/noisy.test.mjs" <<'JS'
import test from "node:test";
import assert from "node:assert/strict";
import { totalWithTax } from "./price.mjs";

test("legacy cart import stays quiet", () => {
  for (let i = 0; i < 10000; i++) {
    console.log(`WARN cart-import: deprecated field "sku_legacy" ignored on row ${i} (see MIGRATION.md)`);
  }
  assert.ok(true);
});

test("total includes tax in cents", () => {
  assert.equal(totalWithTax([{ price: 19.99, qty: 3 }, { price: 5.25, qty: 2 }], 0.0825), 76.29);
});
JS

printf '%s\n' "$fixture_dir"
