#!/usr/bin/env bash
# End-to-end test of native/build/forge-capture on a synthetic photo set (RealityKit Object Capture).
#   tests/native/test_forge_capture.sh <workDir> [detail ...]      (default details: preview reduced)
# Renders 54 HEIC views of a textured 1.6 x 1.0 x 0.6 box resting on a plain floor into <workDir>/images,
# reconstructs it at each detail level and checks the OBJ's bounding-box ratios with trimesh.
set -euo pipefail
cd "$(dirname "$0")/../.."
WORK="${1:?usage: test_forge_capture.sh <workDir> [detail ...]}"; shift || true
DETAILS=("${@:-preview reduced}"); DETAILS=(${DETAILS[*]})
PY=python/.venv/bin/python
mkdir -p "$WORK"
[ -x native/build/forge-capture ] || bash scripts/build-native.sh
swiftc -O -o "$WORK/render_capture_set" tests/native/render_capture_set.swift -framework SceneKit -framework AppKit
rm -rf "$WORK/images"; "$WORK/render_capture_set" "$WORK/images" --format heic --floor
fail=0
for d in "${DETAILS[@]}"; do
  out="$WORK/out-$d"; rm -rf "$out"
  native/build/forge-capture "$WORK/images" "$out" --detail "$d" > "$WORK/$d.log" 2> "$WORK/$d.err" || { echo "forge-capture $d failed:"; tail -1 "$WORK/$d.log"; fail=1; continue; }
  final=$(tail -1 "$WORK/$d.log"); echo "$d: $final"
  obj=$(printf '%s' "$final" | "$PY" -c 'import json,sys; print(json.load(sys.stdin)["obj"])')
  "$PY" tests/native/check_capture_obj.py "$obj" "$WORK/dims.json" || fail=1
done
exit $fail
