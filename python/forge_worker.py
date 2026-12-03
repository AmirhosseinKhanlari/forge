#!/usr/bin/env python3
"""Forge mesh worker: JSON Lines over stdin/stdout.

Request:  {"id": "...", "op": "...", "args": {...}}
Response: {"id": "...", "ok": true, "result": ...}
       or {"id": "...", "ok": false, "error": "message", "trace": "..."}

stdout carries only protocol lines. File descriptor 1 is re-pointed at stderr at startup so
prints from Python or C libraries can never corrupt the stream.
"""
from __future__ import annotations

import os
import sys

# --- protect the protocol channel before importing anything noisy
_PROTO = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
os.dup2(2, 1)
sys.stdout = sys.stderr

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # works under `python -I`

import contextlib  # noqa: E402
import json  # noqa: E402
import math  # noqa: E402
import time  # noqa: E402
import traceback  # noqa: E402
import warnings  # noqa: E402

import numpy as np  # noqa: E402

warnings.filterwarnings("ignore")

from forge import analysis, exporters, meshops, scripting, slicer  # noqa: E402
from forge.common import ForgeError, in_path, info as _info  # noqa: E402


def _op_info(a):
    return _info(in_path(a, "path"))


OPS = {
    "ping": lambda a: "pong",
    "info": _op_info,
    "analyze": analysis.analyze,
    "transform": meshops.transform,
    "layFlat": meshops.lay_flat,
    "cut": meshops.cut,
    "symmetrize": meshops.symmetrize,
    "repair": meshops.repair,
    "simplify": meshops.simplify,
    "smooth": meshops.smooth,
    "hollow": meshops.hollow,
    "boolean": meshops.boolean,
    "primitive": meshops.primitive,
    "splitBodies": meshops.split_bodies,
    "export": exporters.export,
    "printers": slicer.printers,
    "slice": slicer.slice_model,
}
from forge import printcheck  # noqa: E402
OPS.update(printcheck.OPS)

from forge import assembly  # noqa: E402

OPS.update(assembly.OPS)
from forge import quality  # noqa: E402
OPS.update(quality.OPS)
from forge import create; OPS.update(create.OPS)  # noqa: E402,E702
from forge import stringing; OPS.update(stringing.OPS)  # noqa: E402,E702
from forge import supportopt; OPS.update(supportopt.OPS)  # noqa: E402,E702
from forge import threemf; OPS.update(threemf.OPS)  # noqa: E402,E702
from forge import fins; OPS.update(fins.OPS)  # noqa: E402,E702
from forge import calib; OPS.update(calib.OPS)  # noqa: E402,E702
from forge import parametric; OPS.update(parametric.OPS)  # noqa: E402,E702
from forge import filamentpaint; OPS.update(filamentpaint.OPS)  # noqa: E402,E702
from forge import texture; OPS.update(texture.OPS)  # noqa: E402,E702
from forge import makers; OPS.update(makers.OPS)  # noqa: E402,E702
from forge import detector; OPS.update(detector.OPS)  # noqa: E402,E702


def dispatch(op: str, args: dict):
    if op == "runPython":
        return scripting.run_python(args, dispatch)
    fn = OPS.get(op)
    if fn is None:
        raise ForgeError(f"unknown op '{op}'. Available: {', '.join(sorted(list(OPS) + ['runPython']))}")
    return fn(args)


def _clean(v):
    """Make results strict-JSON safe (no NaN/inf, numpy types)."""
    if isinstance(v, dict):
        return {str(k): _clean(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_clean(x) for x in v]
    if isinstance(v, np.ndarray):
        return _clean(v.tolist())
    if isinstance(v, (np.floating, float)):
        f = float(v)
        return f if math.isfinite(f) else None
    if isinstance(v, (np.integer,)):
        return int(v)
    if isinstance(v, np.bool_):
        return bool(v)
    return v


def _emit(obj: dict) -> None:
    _PROTO.write(json.dumps(obj, separators=(",", ":"), allow_nan=False) + "\n")
    _PROTO.flush()


def handle(line: str) -> None:
    rid = None
    try:
        req = json.loads(line)
        if not isinstance(req, dict):
            raise ForgeError("request must be a JSON object")
        rid = req.get("id")
        op = req.get("op")
        args = req.get("args") or {}
        if not isinstance(op, str):
            raise ForgeError("request needs a string 'op'")
        if not isinstance(args, dict):
            raise ForgeError("'args' must be an object")
        t0 = time.time()
        with contextlib.redirect_stdout(sys.stderr):
            result = dispatch(op, args)
        sys.stderr.write(f"[forge] {op} done in {time.time() - t0:.2f}s\n")
        if isinstance(result, dict):
            result = {k: v for k, v in result.items() if v is not None or k == "result"}
        _emit({"id": rid, "ok": True, "result": _clean(result)})
    except json.JSONDecodeError as e:
        _emit({"id": rid, "ok": False, "error": f"invalid JSON request: {e}", "trace": ""})
    except ForgeError as e:
        _emit({"id": rid, "ok": False, "error": str(e), "trace": traceback.format_exc()[-6000:]})
    except MemoryError:
        _emit({"id": rid, "ok": False, "error": "out of memory; try simplifying the mesh first",
               "trace": traceback.format_exc()[-6000:]})
    except Exception as e:  # noqa: BLE001
        _emit({"id": rid, "ok": False, "error": f"{type(e).__name__}: {e}",
               "trace": traceback.format_exc()[-6000:]})


def main() -> None:
    sys.stderr.write(f"[forge] worker ready (pid {os.getpid()})\n")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            handle(line)
        except BaseException as e:  # noqa: BLE001 - keep the worker alive (e.g. SystemExit from user code)
            if isinstance(e, KeyboardInterrupt):
                raise
            try:
                _emit({"id": None, "ok": False, "error": f"internal error: {e!r}", "trace": traceback.format_exc()})
            except Exception:
                pass


if __name__ == "__main__":
    main()
