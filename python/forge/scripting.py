"""runPython: execute agent-supplied code with mesh libraries pre-imported."""
from __future__ import annotations

import contextlib
import io
import json
import math
import os
import traceback
import types

import numpy as np
import trimesh

from . import common
from .common import ForgeError

MAX_OUT = 20_000


def _jsonable(v):
    try:
        json.dumps(v)
        return v
    except Exception:
        pass
    if isinstance(v, np.ndarray):
        return v.tolist() if v.size <= 10_000 else str(v)
    if isinstance(v, (np.floating, np.integer, np.bool_)):
        return v.item()
    if isinstance(v, dict):
        return {str(k): _jsonable(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_jsonable(x) for x in v]
    if isinstance(v, trimesh.Trimesh):
        return common.stats(v)
    return str(v)


def _clip(s: str) -> str:
    return s if len(s) <= MAX_OUT else s[:MAX_OUT // 2] + "\n...[truncated]...\n" + s[-MAX_OUT // 2:]


def run_python(args: dict, dispatch) -> dict:
    code = args.get("code")
    if not isinstance(code, str) or not code.strip():
        raise ForgeError("missing required argument 'code'")
    workdir = args.get("workdir")
    if workdir is not None:
        if not os.path.isabs(workdir):
            raise ForgeError("'workdir' must be an absolute path")
        os.makedirs(workdir, exist_ok=True)

    forge_ns = types.SimpleNamespace(
        load=common.load, save=common.save, info=common.info, stats=common.stats, geometry=common.geometry,
        to_manifold=common.to_manifold, from_manifold=common.from_manifold,
        op=lambda name, **kw: dispatch(name, kw), ForgeError=ForgeError,
    )
    ns = {"__name__": "__forge_script__", "trimesh": trimesh, "np": np, "numpy": np, "math": math, "json": json,
          "os": os, "forge": forge_ns, "workdir": workdir, "result": None}
    try:
        import manifold3d
        ns["manifold3d"] = manifold3d
    except Exception:
        pass

    out, err = io.StringIO(), io.StringIO()
    cwd = os.getcwd()
    try:
        if workdir:
            os.chdir(workdir)
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                exec(compile(code, "<runPython>", "exec"), ns)
            except BaseException as e:  # noqa: BLE001 - report everything back, incl. SystemExit
                tb = traceback.format_exc()
                msg = f"{type(e).__name__}: {e}"
                o, r = out.getvalue(), err.getvalue()
                extra = ""
                if o:
                    extra += "\n--- stdout ---\n" + _clip(o)[-4000:]
                if r:
                    extra += "\n--- stderr ---\n" + _clip(r)[-4000:]
                raise ForgeError(f"runPython code raised {msg}{extra}\n--- traceback ---\n{tb[-4000:]}") from None
    finally:
        os.chdir(cwd)
    return {"stdout": _clip(out.getvalue()), "stderr": _clip(err.getvalue()), "result": _jsonable(ns.get("result"))}
