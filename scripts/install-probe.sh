#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
if [[ $# != 2 ]]; then
    echo "Usage: scripts/install-probe.sh TEST_SIMULATOR_UDID PREVIEW_URL" >&2
    exit 1
fi
node --input-type=module -e 'import { probeDevice } from "./scripts/probe-device.mjs"; await probeDevice(process.argv[1], process.argv[2])' -- "$2" "$1"
app=artifacts/Probe.app
mkdir -p "$app"
cp test/fixtures/probe/Info.plist "$app"
xcrun --sdk iphonesimulator clang -target arm64-apple-ios17.0-simulator -fobjc-arc -O2 \
   -framework UIKit -framework CoreGraphics -framework Foundation -framework QuartzCore test/fixtures/probe/Probe.m -o "$app/Probe"
codesign -f -s - "$app"
xcrun simctl install "$1" "$app"
xcrun simctl launch --terminate-running-process "$1" dev.simstage.Probe
