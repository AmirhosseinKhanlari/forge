#!/usr/bin/env bash
# Builds the computer-use helper (native/build/forge-cu).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p native/build
swiftc -O -o native/build/forge-cu native/forge-cu.swift -framework AppKit -framework ApplicationServices -framework Vision
echo "built native/build/forge-cu"
swiftc -O -o native/build/forge-cutout native/forge-cutout.swift -framework AppKit -framework Vision -framework CoreImage
echo "built native/build/forge-cutout"
