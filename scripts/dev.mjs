// Dev loop: vite dev server for the UI + rebuilt main process + Electron pointed at the dev server.
import { spawn } from 'node:child_process';
import { context } from 'esbuild';
import { mainOptions, preloadOptions } from './build-main.mjs';
const vite = spawn('npx', ['vite'], { stdio: 'inherit' });
const m = await context(mainOptions);
const p = await context(preloadOptions);
await m.rebuild();
await p.rebuild();
await new Promise((r) => setTimeout(r, 1500));
const el = spawn('npx', ['electron', '.'], { stdio: 'inherit', env: { ...process.env, FORGE_DEV_URL: 'http://localhost:5199' } });
el.on('exit', () => {
  vite.kill();
  process.exit(0);
});
