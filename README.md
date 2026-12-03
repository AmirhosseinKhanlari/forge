<p align="center">
  <img src="build/icon.png" width="96" alt="Forge icon">
</p>

<h1 align="center">Forge</h1>

<p align="center"><b>From a photo to a print that works, on your Mac.</b><br>
Chat with an AI agent beside a live 3D viewer. Forge generates models with your own Meshy, Hyper3D Rodin or Tripo key, edits them locally for free, checks whether they will really print, and slices them with the real Bambu Studio engine for your printer.</p>

<p align="center">
  <img src="docs/images/forge-overview.png" alt="Forge: chat on the left, the 3D viewer with tree supports on the right" width="100%">
</p>

<p align="center">
  <img src="docs/images/renders-gallery.png" alt="Studio renders of three models made in Forge: a reindeer, the Daena relief and a Christmas tree lamp" width="100%">
  <br><sub>Studio renders made with Forge's built-in <i>Renders & video</i> panel.</sub>
</p>

## What it does

- **Image to printable 3D.** Generate from a photo or a prompt with Meshy, Hyper3D Rodin or Tripo, using your own API key. Every paid call shows a cost card first, and nothing is charged until you approve it.
- **An AI agent that works on the model with you.** Claude, via your Claude Code login, with any model your account offers. Optionally OpenAI. It inspects, edits, slices and explains, using 63 tools, and it can see the model.
- **Free local editing.** Scale, rotate, lay flat, cut, mirror, repair, hollow, smooth, booleans, and custom Python. Every edit is a new version, and you can delete versions you don't need.
- **Print readiness you can trust.** A real Bambu Studio slice plus a toolpath analysis, scored by what actually stops a print. Every issue is located on the model and has a fix, and fixes that would damage the model are rejected automatically.
- **Supports, done properly.** Automatic, painted by hand, or **optimal**: Forge slices every orientation and support strategy and keeps the one with the least support that still prints cleanly.
- **Assembly Studio.** Split a model into parts that print without supports, with dowels, keyed pegs, magnets or screw holes on every cut.
- **Make things, not just generate them.**
  - Parametric parts with sliders, which the AI can also write.
  - Gridfinity bins and baseplates, organizers, two-colour signs, flexi toys, light boxes and colour shadow boxes.
  - Surface textures.
  - HueForge-style photo painting with planned AMS swaps.
  - Scanning real objects from photos with Apple Object Capture.
- **Filament that tunes and tracks itself.**
  - Flow, pressure-advance, temperature and max-flow tests, saved per filament.
  - AMS sync, with grams deducted after each print and low-stock and drying alerts.
- **Selling and safety extras.**
  - The true per-item price, with marketplace fees and listing packs.
  - An optional on-device failure detector. It only alerts.
- **Ready for your Bambu printer.** 56 printer and nozzle profiles. Saved `.3mf` projects keep every setting when opened in Bambu Studio, and an optional LAN connection shows live progress.

## Screenshots

| | |
|---|---|
| ![Print readiness: score 89 with every check listed](docs/images/print-readiness.png) | ![Supports panel: optimal, manual or automatic](docs/images/supports-panel.png) |
| **Print readiness.** 13 checks, including a real slice. | **Supports.** Optimal (AI), manual painting or automatic. |
| ![Image to 3D drawer with Meshy, Rodin and Tripo options](docs/images/generate-drawer.png) | ![AI reasoning settings: Claude model and effort](docs/images/settings-ai.png) |
| **Generate** with every option each provider offers. | **AI settings.** Pick the Claude model and effort. |

<p align="center">
  <img src="docs/images/view-sliced-layers.png" width="24%" alt="Sliced layers coloured by feature">
  <img src="docs/images/view-overhangs.png" width="24%" alt="Overhang heat map">
  <img src="docs/images/view-wall-thickness.png" width="24%" alt="Wall thickness heat map">
  <img src="docs/images/assembly-studio.png" width="24%" alt="Assembly Studio exploded view">
  <br><sub>Sliced layers · overhang heat map · wall thickness · Assembly Studio</sub>
</p>

## Quick start

You need macOS on Apple silicon, Node.js 22, Python 3.12+, [Bambu Studio](https://bambulab.com/en/download/studio), and the Claude Code CLI signed in (`claude` once in a terminal). Details are in [Getting started](docs/getting-started.md).

```bash
git clone https://github.com/AmirhosseinKhanlari/forge.git
cd forge
npm install          # JavaScript dependencies
npm run setup        # Python mesh engine (python/.venv) and the native macOS helpers
npm start            # build and launch
```

Then open **Settings → API keys** and paste the provider keys you have. Keys are encrypted with the macOS Keychain and never shown again. To install Forge as a normal app in `/Applications`, run `npm run package`.

## Documentation

| Guide | What's inside |
|---|---|
| [Getting started](docs/getting-started.md) | Requirements, install, first run, permissions, packaging |
| [User guide](docs/user-guide.md) | A tour of every feature with screenshots |
| [Print readiness](docs/printability.md) | How the checks and the score work, and why you can trust the fixes |
| [Architecture](docs/architecture.md) | How the app is built: processes, the mesh engine, the agent, providers |
| [Safety and privacy](docs/safety-and-privacy.md) | Credits, printing, computer use, keys and your data |
| [Troubleshooting](docs/troubleshooting.md) | Common problems and what to do |

## Development

```bash
npm run dev          # live-reload UI
npm run typecheck
npm test             # provider adapters, TypeScript and the Python mesh/slicer engine
```

The suites cover the provider adapters' option schemas and cost maths, the IPC contract, scoring, the mesh operations, slicing against the real Bambu Studio CLI, printability detectors, project-file settings, 3MF reading and support fins. At the time of writing they run 163 tests.

## Credits

Support fins come from [support-fins](https://github.com/gittrahan/support-fins) by gittrahan ([printfins.com](https://printfins.com)), MIT licence, vendored unmodified in `vendor/support-fins`.

<sub>Forge is a personal project. Meshy, Hyper3D Rodin, Tripo, Bambu Lab and Claude are trademarks of their owners. Forge is not affiliated with any of them.</sub>
