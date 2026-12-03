# Safety and privacy

Forge can spend money, drive another app and talk to a printer. These are the rules it follows, and where they're enforced.

## Credits

- **Only one code path spends credits:** `electron/hub.ts`.
- **Every paid call shows a cost card** with the exact credits and options. Nothing is charged until **you** click Approve, or click Generate, which shows the price.
- You can edit the request on the card (provider, model, options). The AI is told what you changed.
- Stopping the AI declines any open cost cards.
- Failed or declined calls are never retried automatically.

## Printing

- **The AI can never start, pause or stop a print.** No agent tool can do it.
- The **Print** button uploads the last slice and starts it only after a native macOS "Start this print?" dialog that you click.
- The LAN connection is read-only for status. The **print monitor** and the **on-device failure detector** only alert you. Neither can pause or stop a print.
- Filament tuning tests are made as projects. You slice and start them yourself.

## Computer use (Bambu Studio)

When the agent operates Bambu Studio:

- it only targets Bambu Studio windows, and checks that Bambu is frontmost and is the app under the click before every click;
- it reads the button under the pointer with on-device OCR and **refuses to press Print, Send, Upload or Start**;
- keystrokes go through an allowlist, so quit and close shortcuts are blocked;
- it can be turned off in **Settings → General**.

## Third-party code

- **support-fins** (MIT, `vendor/support-fins`, pinned build with its commit and SHA-256) makes support fins. Forge runs it with Node's permission model: it may read only its own folder and one job folder, and write only that job folder. Its engine makes no network requests.

## Downloads

- The on-device failure detector needs onnxruntime and the Obico failure model (about 200 MB, AGPL-3.0, from the obico-server GitHub release). Forge downloads them only after you click **Set up** and confirm a dialog that names the file, source, size and license. The model is checked against its published SHA-256 and discarded if it doesn't match. **Remove model** moves it to the Trash.

## Keys and data

- API keys are encrypted with the macOS Keychain (Electron `safeStorage`). The UI only ever sees the last four characters.
- Provider keys are sent only to that provider's API.
- The Claude backend uses your Claude Code login, so Forge stores no Anthropic credentials.
- The agent's file tools can only read inside your projects folder.
- Projects stay on your Mac in `~/Forge/Projects`. Photos and models go to a provider only when you approve a generation that needs them.
- Background removal runs on-device with Apple Vision. Photo scans run on-device with Apple Object Capture, and failure detection runs on-device with onnxruntime.
