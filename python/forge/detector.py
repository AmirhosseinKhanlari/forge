"""
On-device print failure detection (ALERT ONLY: nothing here can pause or stop a print).

Runs the open Obico failure-detection model (a YOLO-style ONNX network, AGPL-3.0, published by
TheSpaghettiDetective on GitHub) on one camera frame with onnxruntime, on this Mac, with no upload.

Model input:  1 x 3 x H x W float32, RGB, 0..1, resized straight to H x W (no letterbox).
Model output: boxes [1, N, 1, 4] as x1, y1, x2, y2 in 0..1, and confidences [1, N, classes].
The only class is a failure ("spaghetti"); Obico sums the confidences of a frame's detections and
smooths that score over time. The smoothing lives in Electron (detector.ts); this op scores a frame.

The model and onnxruntime are not shipped with Forge: Settings -> Monitor -> "Set up on-device
detector" downloads them when the user clicks it.
"""
from __future__ import annotations

import hashlib
import os

import numpy as np

from forge.common import ForgeError, in_path

_SESSION: dict = {}


def _runtime():
    try:
        import onnxruntime  # noqa: F401
    except Exception as e:  # pragma: no cover - depends on the install
        raise ForgeError(
            "The on-device detector isn't set up: onnxruntime is missing. "
            "Use Settings -> Monitor -> Set up on-device detector."
        ) from e
    return onnxruntime


def _session(model: str):
    ort = _runtime()
    key = (model, os.path.getmtime(model))
    s = _SESSION.get("s")
    if s is None or _SESSION.get("key") != key:
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2  # stay light: it runs beside the slicer and the UI
        s = ort.InferenceSession(model, sess_options=opts, providers=["CPUExecutionProvider"])
        _SESSION.update(s=s, key=key)
    return s


def _nms(boxes: np.ndarray, confs: np.ndarray, thresh: float) -> list[int]:
    order = confs.argsort()[::-1]
    x1, y1, x2, y2 = boxes.T
    areas = np.maximum(0, x2 - x1) * np.maximum(0, y2 - y1)
    keep: list[int] = []
    while order.size:
        i = int(order[0])
        keep.append(i)
        rest = order[1:]
        w = np.maximum(0.0, np.minimum(x2[i], x2[rest]) - np.maximum(x1[i], x1[rest]))
        h = np.maximum(0.0, np.minimum(y2[i], y2[rest]) - np.maximum(y1[i], y1[rest]))
        inter = w * h
        over = inter / np.maximum(1e-9, areas[i] + areas[rest] - inter)
        order = rest[over <= thresh]
    return keep


def postprocess(boxes: np.ndarray, confs: np.ndarray, conf_thresh: float = 0.2, nms: float = 0.4) -> list[dict]:
    """Detections from raw outputs: [{confidence, box: [x1, y1, x2, y2] in 0..1}], best first."""
    b = np.asarray(boxes, dtype=np.float32).reshape(boxes.shape[0], -1, 4)[0]
    c = np.asarray(confs, dtype=np.float32)[0]
    best = c.max(axis=1) if c.ndim == 2 else c.reshape(-1)
    sel = best > conf_thresh
    b, best = b[sel], best[sel]
    if not len(best):
        return []
    keep = _nms(b, best, nms)
    out = [{"confidence": round(float(best[i]), 4), "box": [round(float(v), 4) for v in np.clip(b[i], 0, 1)]} for i in keep]
    return sorted(out, key=lambda d: -d["confidence"])


def detect_failure(args: dict) -> dict:
    """args: image (jpg/png path), model (onnx path), confThresh 0.2 -> {score, detections, size}."""
    from PIL import Image

    image = in_path(args, "image")
    model = in_path(args, "model")
    s = _session(model)
    inp = s.get_inputs()[0]
    h, w = int(inp.shape[2]), int(inp.shape[3])
    with Image.open(image) as im:
        size = im.size
        x = np.asarray(im.convert("RGB").resize((w, h), Image.BILINEAR), dtype=np.float32) / 255.0
    x = np.transpose(x, (2, 0, 1))[None]
    outs = s.run(None, {inp.name: x})
    if len(outs) < 2:
        raise ForgeError("This detector model has an unexpected output layout (expected boxes and confidences).")
    dets = postprocess(outs[0], outs[1], float(args.get("confThresh", 0.2)))
    return {"score": round(sum(d["confidence"] for d in dets), 4), "detections": dets[:10], "size": list(size)}


def detector_status(args: dict) -> dict:
    """Is onnxruntime importable, and does the model file exist with the expected checksum?"""
    out: dict = {"runtime": False, "model": False}
    try:
        import onnxruntime

        out["runtime"] = True
        out["runtimeVersion"] = onnxruntime.__version__
    except Exception:
        pass
    model = args.get("model")
    if model and os.path.exists(model):
        out["model"] = True
        out["modelBytes"] = os.path.getsize(model)
        want = args.get("sha256")
        if want and args.get("verify", False):
            h = hashlib.sha256()
            with open(model, "rb") as f:
                for chunk in iter(lambda: f.read(1 << 20), b""):
                    h.update(chunk)
            out["sha256ok"] = h.hexdigest() == want
    return out


OPS = {"detectFailure": detect_failure, "detectorStatus": detector_status}
