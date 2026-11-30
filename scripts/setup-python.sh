#!/usr/bin/env bash
# Create python/.venv for the Forge mesh worker and install its dependencies.
# Idempotent: re-running only installs what is missing.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PY_DIR="$ROOT/python"
VENV="$PY_DIR/.venv"
BASE_PY="${FORGE_BASE_PYTHON:-/opt/homebrew/bin/python3}"
if [ ! -x "$BASE_PY" ]; then BASE_PY="$(command -v python3)"; fi

if [ ! -x "$VENV/bin/python" ]; then
  echo "Creating venv at $VENV using $BASE_PY"
  "$BASE_PY" -m venv "$VENV"
fi
PIP=("$VENV/bin/python" -m pip --disable-pip-version-check)
"${PIP[@]}" install --quiet --upgrade pip wheel
echo "Installing required packages"
"${PIP[@]}" install --quiet -r "$PY_DIR/requirements.txt"
echo "Installing optional packages (failures are tolerated)"
while read -r pkg; do
  [ -z "$pkg" ] && continue
  if ! "${PIP[@]}" install --quiet "$pkg"; then
    echo "WARNING: optional package '$pkg' failed to install; related features will degrade." >&2
  fi
done < "$PY_DIR/requirements-optional.txt"
"$VENV/bin/python" -I - <<'PY'
import importlib
for m in ["numpy","scipy","trimesh","shapely","rtree","networkx","manifold3d","fast_simplification","mapbox_earcut","skimage","PIL","lxml","pymeshlab"]:
    try:
        mod = importlib.import_module(m); print(f"  ok  {m} {getattr(mod,'__version__','')}")
    except Exception as e:
        print(f"  --  {m}: {e}")
PY
echo "Forge python environment ready: $VENV/bin/python"
