#!/usr/bin/env bash
# Builds the native helpers into native/build/: forge-cu (computer use), forge-cutout (Vision subject lift),
# forge-capture (RealityKit Object Capture photogrammetry).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p native/build
swiftc -O -o native/build/forge-cu native/forge-cu.swift -framework AppKit -framework ApplicationServices -framework Vision
echo "built native/build/forge-cu"
swiftc -O -o native/build/forge-cutout native/forge-cutout.swift -framework AppKit -framework Vision -framework CoreImage
echo "built native/build/forge-cutout"
swiftc -O -o native/build/forge-capture native/forge-capture.swift -framework RealityKit -framework ModelIO
echo "built native/build/forge-capture"
