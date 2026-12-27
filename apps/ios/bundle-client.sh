#!/bin/sh
# Xcode's "Bundle PWF3 client" phase. It writes the page's client.js and puts
# the source commit in it, so Settings can say which build is installed.
#
# The phase declares client.js as its output. Xcode signs the app again only
# after a declared output changes: without it, a build that changed only the
# client kept the old signature, and iOS refuses to install that app.
set -eu
destination="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/Web/client.js"
root="$SRCROOT/../.."
# The Simulator tests build a copy of this folder with a client of their own.
if [ ! -f "$SRCROOT/client.ts" ]; then
  test -s "$destination"
  exit 0
fi
bundler="$root/node_modules/esbuild/bin/esbuild"
if [ ! -x "$bundler" ]; then
  echo "error: Run pnpm install at the PwrAgent repository root before building for iPhone."
  exit 1
fi
# A source archive has no Git history. The app then says that it cannot tell.
commit=$(git -C "$root" rev-parse HEAD 2>/dev/null || true)
modified=false
if [ -n "$commit" ] && [ -n "$(git --no-optional-locks -C "$root" status --porcelain -- apps/ios packages pnpm-lock.yaml 2>/dev/null)" ]; then
  modified=true
fi
"$bundler" "$SRCROOT/client.ts" --platform=browser --target=safari18 --bundle --outfile="$destination" \
  --define:PWRAGENT_BUILD_COMMIT="\"$commit\"" --define:PWRAGENT_BUILD_MODIFIED="$modified" \
  --define:PWRAGENT_BUILD_CONFIGURATION="\"${CONFIGURATION:-}\""
test -s "$destination"
