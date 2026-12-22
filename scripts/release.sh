#!/usr/bin/env bash
# Ship Keyper: `release.sh testflight` builds + archives + uploads the native
# app; `release.sh android` builds a signed .aab for the Play Console;
# `release.sh capgo` pushes just the web bundle as an OTA update.
#
# Versioning: package.json is the source of truth. Every release bumps the
# patch, and the patch IS the iOS build number, so it only ever goes up.
# Bump major/minor by hand in package.json and leave the patch alone.
#
# Capgo is off unless OTA=1 is in .env (see quasar.config.ts); `capgo` mode
# forces it on, since an OTA bundle is useless to a build without the plugin.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${TMPDIR:-/tmp}/keyper-release"

cd "$ROOT"
[[ "${1:-}" == testflight || "${1:-}" == android || "${1:-}" == capgo ]] || { echo "usage: $0 testflight|android|capgo" >&2; exit 2; }
VERSION=$(npm version patch --no-git-tag-version | tr -d v)
BUILD=${VERSION##*.}
echo "Releasing $VERSION (build $BUILD)"
[[ "$1" == capgo ]] && export OTA=1
# Neither Quasar nor `cap copy` prunes old hashed chunks; start clean so the
# .app only carries this build's assets.
rm -rf src-capacitor/www src-capacitor/ios/App/App/public src-capacitor/android/app/src/main/assets/public
TARGET=ios; [[ "$1" == android ]] && TARGET=android
npx quasar build -m capacitor -T "$TARGET" --skip-pkg

case "$1" in
  testflight)
    cd src-capacitor/ios/App
    xcodebuild -project App.xcodeproj -scheme App -configuration Release \
      -destination 'generic/platform=iOS' -archivePath "$OUT/Keyper.xcarchive" \
      -allowProvisioningUpdates MARKETING_VERSION="$VERSION" CURRENT_PROJECT_VERSION="$BUILD" \
      archive | grep -E "error:|ARCHIVE"
    xcodebuild -exportArchive -archivePath "$OUT/Keyper.xcarchive" \
      -exportOptionsPlist ExportOptions.plist -exportPath "$OUT/export" \
      -allowProvisioningUpdates | grep -E "error:|EXPORT|Upload"
    ;;
  android)
    cd src-capacitor/android
    # Gradle can't run on the system JDK 25; use Android Studio's bundled 21.
    export JAVA_HOME="${ANDROID_JAVA_HOME:-/Applications/Android Studio.app/Contents/jbr/Contents/Home}"
    export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
    [[ -f keystore.properties ]] || echo "warning: no keystore.properties, the .aab will be unsigned" >&2
    ./gradlew -q bundleRelease
    mkdir -p "$OUT" && cp app/build/outputs/bundle/release/app-release.aab "$OUT/Keyper-$VERSION.aab"
    echo "Upload to Play Console: $OUT/Keyper-$VERSION.aab"
    ;;
  capgo)
    cd src-capacitor
    npx @capgo/cli@latest bundle upload --channel production --bundle "$VERSION"
    ;;
esac
