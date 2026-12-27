#!/bin/sh
# Writes THIRD_PARTY_LICENSES again. Run it after a change of Cargo.lock. It needs cargo-about.
set -eu
cd "$(dirname "$0")"
cargo about generate --locked --fail -c about.toml about.hbs -o THIRD_PARTY_LICENSES
