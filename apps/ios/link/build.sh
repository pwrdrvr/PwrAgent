#!/bin/sh
# Xcode's "Build the direct link" phase, for a build with PWRAGENT_DIRECT_QUIC = YES.
set -eu
case "$PLATFORM_NAME" in
  iphonesimulator) target=aarch64-apple-ios-sim ;;
  iphoneos) target=aarch64-apple-ios ;;
  *) echo "error: No direct link for $PLATFORM_NAME."; exit 1 ;;
esac
cd "$SRCROOT/link"
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:$PATH"
if ! command -v cargo >/dev/null; then
  echo "error: PWRAGENT_DIRECT_QUIC needs Rust. Install rustup, or set it to NO."
  exit 1
fi
# Xcode's SDKROOT is for the iPhone. Cargo's build scripts run on this Mac.
unset SDKROOT
CC="$(xcrun --find clang)"
export CC
export CFLAGS_aarch64_apple_ios="-miphoneos-version-min=$IPHONEOS_DEPLOYMENT_TARGET"
export CFLAGS_aarch64_apple_ios_sim="-mios-simulator-version-min=$IPHONEOS_DEPLOYMENT_TARGET"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}" CARGO_TARGET_DIR="${PWRAGENT_LINK_TARGET:-$PWD/target}"
cargo build --locked --release --target "$target"
cp "$CARGO_TARGET_DIR/$target/release/libpwragent_link.a" "$BUILT_PRODUCTS_DIR/"
# The library's notices go where the library goes.
resources="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH"
mkdir -p "$resources"
cp THIRD_PARTY_LICENSES "$resources/DirectLinkLicenses.txt"
