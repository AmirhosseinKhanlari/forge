# Architecture

Forge is an Electron app with three cooperating parts: a React UI, a Node main process that owns all side effects, and a Python worker that does the geometry and slicing.

```
┌──────────────────────────── Electron ───────────────────────────────┐
│  Renderer (src/)                 Main process (electron/)           │
│  React UI · three.js viewer  ⇄   IPC (shared/api.ts, preload)       │
│                                  ├─ agent/     Claude SDK · OpenAI  │
│                                  ├─ hub.ts     paid generation      │
│                                  ├─ providers/ Meshy · Rodin · Tripo│
│                                  ├─ ops.ts     edits · slice · export│
│                                  ├─ readiness  checks · fixes · score│
│                                  ├─ printer    MQTT status · FTPS   │
│                                  └─ computer   Bambu Studio control │
└───────────────────────────────────────┬─────────────────────────────┘
                                        │ JSON lines (stdin/stdout)
                          ┌─────────────▼──────────────┐
                          │ Python worker (python/)    │──► Bambu Studio CLI
                          │ trimesh · manifold3d ·     │    (--slice, --export-3mf)
                          │ pymeshlab · shapely · Embree│
                          └────────────────────────────┘
```

## Renderer: `src/`

- **`components/`**: sidebar, chat (tool chips, cost cards, slice cards), viewer and toolbar, and one panel per tool (supports, readiness, assembly, paint, create, media, print log, settings).
- **`lib/scene.ts`**: the three.js scene.
  - Z-up, millimetres, the printer bed drawn to scale.
  - View modes: thickness and overhang heat maps, toolpath layers, version diff.
  - Support previews, comment pins, and the paint engine used for supports and AMS colours.
  - Studio renders and turntable frames.
- **`lib/state.ts`**: a small store (`useSyncExternalStore`) plus **panel memory** (`usePanelState`). Panel state is kept per project, or per model version, so switching panels or projects never loses work.

The renderer is sandboxed. Everything it can do goes through the typed `ForgeAPI` in `shared/api.ts`, exposed by `electron/preload.ts`. A test checks that the API, the preload bridge and the IPC handlers agree.

## Main process: `electron/`

| Module | Role |
|---|---|
| `store.ts` | projects on disk (`~/Forge/Projects/<slug>/project.json`), versions with atomic id reservation, deletion with numbers that are never reused |
| `ops.ts` | mesh edits (each one a new version), import and export, slicing (settings inherited from the previous slice), opening in Bambu Studio |
| `readiness.ts`, `readinessScore.ts` | the checks, fix application and verification, Make printable, the score |
| `supports.ts` | support painting and optimal-supports search |
| `assembly.ts` | seams, splits with joints, plates |
| `studio.ts` | background removal, adaptive layers, strength, paint, add-ons, renders, turntables, PDFs |
| `hub.ts` | **the only code path that spends provider credits**: approval → submit → poll → download → new version |
| `providers/` | Meshy, Rodin and Tripo adapters: option schemas, cost maths, validation, submit and poll |
| `fins.ts` | support fins: runs the vendored support-fins tool (sandboxed Node, no network), stores fins per version, re-makes them after edits |
| `rodinAccess.ts` | learns the Rodin plan's API access level and fits requests to it |
| `agent/` | Claude Agent SDK backend (in-process MCP server with the Forge tools), OpenAI backend, system prompt |
| `computer.ts` | computer use, restricted to Bambu Studio (see [Safety](safety-and-privacy.md)) |
| `printer.ts`, `bambu-protocol.ts`, `camera.ts`, `monitor.ts` | LAN status (MQTT), sending a print (FTPS + MQTT, behind a native confirmation), camera, print monitor |
| `keys.ts`, `settings.ts` | Keychain-encrypted keys, settings |
| `features.ts` | parametric parts, maker objects, textures, photo painting and TD card, phone scans (runs `forge-capture`), seller price and listing pack, joint test-fit coupons. Every model result is a new version |
| `calibration.ts` | printer limits, and filament tuning tests (flow, pressure advance, temperature, max flow) whose results feed every later slice of that filament |
| `inventory.ts`, `inventoryCore.ts` | AMS sync, deducting grams after prints Forge sent, low-stock alerts, drying advice |
| `detector.ts` | on-device failure detector: frame → `detectFailure` → smoothed score → alert only. The setup (pip + model download, SHA-256 verified) runs only from the Settings button, after a native dialog |
| `shared/seller.ts`, `shared/drying.ts` | pure pricing and drying rules, used by both the main process and the UI |

### The agent

`agent/tools.ts` defines 63 tools with zod schemas. The same set is used by both backends:

- **Claude** runs through `@anthropic-ai/claude-agent-sdk`, with Forge's tools as an in-process MCP server. It uses the Claude Code login on the Mac, so no API key. Built-in tools are limited to web search and read-only file access inside the projects folder.
- **OpenAI** runs through chat completions with the user's key.

Tool results can include images (renders of the model), so the agent sees what it changed.

## Python worker: `python/`

A long-lived process speaking JSON lines (`forge_worker.py`), run with `python -I -u` from `python/.venv`. A job that times out kills and restarts the worker.

| Module | What it does |
|---|---|
| `common.py` | loading and saving, geometry clean-up, stats, the manifold3d bridge |
| `meshops.py` | transform, repair, cut, mirror, hollow, smooth, booleans, orientation |
| `printcheck.py` | wall-thickness field, thicken (self-guarded), clean-up, G-code toolpath analysis (dropped geometry, printing into air, small layers, support contacts, first-layer footprint) |
| `slicer.py` | flattens Bambu system profiles, applies settings and overrides, chooses the build plate, runs the CLI, parses the G-code |
| `projectfile.py` | marks every setting Forge changed in the `.3mf`, and reads it back to verify |
| `threemf.py` | reads a Bambu `.3mf` back for the viewer: parts on the plate, filament colours, print stats |
| `fins.py` | weight, pieces and protected-surface contacts of support fins |
| `parametric.py`, `partlib.py` | parametric part scripts (`PARAMS` + `build(p)`) with a small CAD API on manifold3d, and the built-in part library |
| `makers.py` | Gridfinity, organizers, signs, flexi snakes, light boxes, shadow boxes (with AMS swap heights) |
| `texture.py` | surface displacement textures on all, side or pinned regions, with a thin-wall depth guard |
| `filamentpaint.py` | photo → filament painting (stacked TD optics in linear RGB, swap heights chosen by coordinate descent) and the TD card |
| `calib.py` | filament tuning plates: per-object flow ratios, layer-change G-code for PA and temperature, height-range speeds for max flow |
| `detector.py` | runs the ONNX failure model with onnxruntime (if set up) and post-processes the detections |
| `supportopt.py`, `assembly.py`, `quality.py`, `stringing.py`, `create.py`, `exporters.py`, `scripting.py` | support masks, splits and joints, strength and adaptive layers, stringing risk, add-ons and templates, export formats, sandboxed agent scripts |

### Slicing

Forge doesn't use Bambu's GUI to slice. It:

1. resolves the printer, process and filament **system presets** (following their `inherits` chains);
2. applies the chosen settings and raw overrides;
3. calls `BambuStudio --slice 0 --export-3mf`.

For variable layer heights, height ranges, painted supports or AMS colours, it builds an input 3MF with that data. Filament swaps by height are height-range modifiers with an `extruder` (each is an AMS change), and per-layer commands (PA and temperature towers) are conditional macros appended to the machine's `layer_change_gcode`. Calibration plates come as a prebuilt multi-object 3MF with per-object settings. The output is G-code (for analysis and printing) plus a sliced `.3mf` project that opens in Bambu Studio with every setting intact.

## Native helpers: `native/`

| Helper | What it does |
|---|---|
| `forge-cu` (Swift) | lists windows, clicks, types allowed keys, scrolls, reports the frontmost app, and runs OCR with Apple Vision, so computer use can refuse to press Print, Send or Start |
| `forge-cutout` (Swift) | on-device background removal with Vision |
| `forge-capture` (Swift) | Apple Object Capture photogrammetry: photos → OBJ, with JSON-lines progress |

## Tests: `tests/`

| Suite | Covers |
|---|---|
| `providers/` | option schemas, cost maths, request building and error handling for Meshy, Rodin and Tripo, against fake HTTP |
| `ts/` | the IPC contract, readiness scoring and fix rejection, printer protocol, computer-use key allowlist |
| `python/` | mesh operations, thickness and thicken, toolpath detectors (true positives and calibrated false positives), slicing with the real Bambu CLI, project-file settings, support optimisation, stringing |
