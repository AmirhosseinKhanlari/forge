import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Every channel the renderer can invoke (preload) must have a main-process handler (ipc.ts),
// and every API group in shared/api.ts must be exposed by the preload.
const root = new URL('../../', import.meta.url);
const preload = fs.readFileSync(new URL('electron/preload.ts', root), 'utf8');
const ipc = fs.readFileSync(new URL('electron/ipc.ts', root), 'utf8');
const api = fs.readFileSync(new URL('shared/api.ts', root), 'utf8');

test('every preload channel has an ipc handler', () => {
  const chans = [...preload.matchAll(/inv\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(chans.length > 60, 'expected many channels');
  const missing = chans.filter((c) => !ipc.includes(`handle('${c}'`));
  assert.deepEqual(missing, []);
});

test('every handler is reachable from the preload', () => {
  const handled = [...ipc.matchAll(/handle\('([^']+)'/g)].map((m) => m[1]);
  const unused = handled.filter((c) => !preload.includes(`'${c}'`));
  assert.deepEqual(unused, []);
});

test('every API group is exposed', () => {
  const body = api.slice(api.indexOf('export interface ForgeAPI'));
  const groups = [...body.matchAll(/^  (\w+): \{/gm)].map((m) => m[1]);
  for (const g of groups) assert.ok(new RegExp(`^  ${g}: \\{`, 'm').test(preload), `preload is missing the "${g}" group`);
});
