# Support Fins (vendored)

Breakaway support fins baked into the model, from [support-fins](https://github.com/gittrahan/support-fins)
by gittrahan ([printfins.com](https://printfins.com)), MIT licence (see `LICENSE`).

| | |
|---|---|
| Version | 0.7.1160 |
| Source commit | `dc84a56c347d4d9326677b4f63611e59d258b879` (2026-12-01) |
| Built with | `python3 plugins/cli/build.py` (esbuild 0.28.2), unmodified |
| SHA-256 | `cc18eea582dc374c5a0196f2863f95146efe083432ca32ee5bb74be7b37d9706` |

Forge runs it with Electron's own Node (`ELECTRON_RUN_AS_NODE`) under Node's permission model: it can
read only this folder and the job's work folder, and write only the work folder. It makes no network
requests. See `electron/fins.ts`.

To update: check out a newer commit, run the build, copy `plugins/cli/build/support-fins.mjs` here,
update this table, and run `npm test`.
