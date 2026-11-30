# Getting started

This guide takes you from a fresh clone to Forge running as an app on your Mac.

## Requirements

| What | Why | How to get it |
|---|---|---|
| macOS on Apple silicon | Forge is a native Mac app; background removal and computer use use Apple frameworks | — |
| Node.js 22+ | builds and runs the app | `brew install node` |
| Python 3.12+ | the mesh and slicing engine (`python/`) | `brew install python` |
| Xcode Command Line Tools | compiles two small Swift helpers | `xcode-select --install` |
| Bambu Studio | Forge slices with its real engine and opens projects in it | [bambulab.com/en/download/studio](https://bambulab.com/en/download/studio), installed in `/Applications` |
| Claude Code, signed in | the AI agent uses your Claude Code login, so Forge needs no Anthropic API key | install Claude Code, run `claude` once and sign in |
| Provider keys (optional) | paid generation: Meshy, Hyper3D Rodin, Tripo | from each provider's dashboard |

Without provider keys everything except AI generation still works: import STL, OBJ, GLB or 3MF files, then edit, check, slice and print them.

## Install

```bash
git clone https://github.com/AmirhosseinKhanlari/forge.git
cd forge
npm install
npm run setup
```

`npm run setup` does two things:

1. **The mesh engine.** It creates `python/.venv` and installs trimesh, manifold3d, pymeshlab, shapely, Embree ray tracing and the rest of `python/requirements.txt`. Optional packages that fail to install only disable their own feature. To use a specific Python, set `FORGE_BASE_PYTHON=/path/to/python3`.
2. **The native helpers.** It compiles `native/build/forge-cu`, which clicks and types in Bambu Studio for computer use, and `native/build/forge-cutout`, which removes photo backgrounds on-device with Apple Vision.

## Run it

```bash
npm start      # build and launch
npm run dev    # live-reload UI while developing
```

## First steps in the app

1. **Pick your printer.** Open **Settings → Printer** and choose your Bambu printer and nozzle (56 profiles from Bambu Studio), and the **build plate** you use (Textured PEI by default).
2. **Add provider keys** if you want AI generation: **Settings → API keys**. Keys are encrypted with the macOS Keychain (Electron `safeStorage`) and only the last four characters are ever shown again.
3. **Choose the AI model.** **Settings → AI reasoning** lists the Claude models your account has and an effort level. OpenAI is available as an alternative backend with your own key.
4. **Start a project.** Drop a photo into the chat, or click **Import model** in the viewer.

![Settings: API keys](images/settings-api-keys.png)

## macOS permissions

These are only needed for **computer use**, where the agent operates Bambu Studio for you. Grant them in **System Settings → Privacy & Security**:

- **Accessibility**: lets Forge click and type in Bambu Studio.
- **Screen Recording**: lets Forge screenshot the Bambu Studio window and read its buttons.

In development these apply to the Electron app; once packaged, to Forge.

## Install as an app

```bash
npm run package
```

This builds `Forge.app` and installs it in `/Applications` (or `~/Applications` if `/Applications` isn't writable), quitting a running Forge first. The packaged app keeps using this folder's Python engine, so leave the source folder where it is.

## Where your data lives

| Path | Contents |
|---|---|
| `~/Forge/Projects/<project>/` | `models/v1.glb, v2.glb…` (one file per version), `inputs/` (photos), `slices/`, `exports/` (renders, STL/3MF), `chat.json`, `project.json` |
| `~/Library/Application Support/Forge/` | settings, encrypted API keys, calibration data |

Projects are plain folders: you can back them up, copy them between Macs or open them in Finder (**••• → Show project in Finder**).

Next: the [user guide](user-guide.md).
