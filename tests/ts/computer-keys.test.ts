import { test } from 'node:test';
import assert from 'node:assert/strict';

// keyAllowed is pure; import the source directly (electron is only used in other functions)
const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../../electron/computer.ts', import.meta.url), 'utf8'));
const body = src.slice(src.indexOf('const PLAIN_KEYS'), src.indexOf('export async function key('));
const mod = await import('data:text/javascript,' + encodeURIComponent(body.replace(/export function/, 'export function').replace(/: string\)/g, ')').replace(/: boolean/g, '')));
const keyAllowed: (c: string) => boolean = mod.keyAllowed;

test('safe keys pass', () => {
  for (const k of ['return', 'escape', 'tab', 'a', '5', 'cmd+r', 'cmd+z', 'cmd+shift+z', 'cmd+3', 'shift+a', 'up']) assert.equal(keyAllowed(k), true, k);
});

test('dangerous keys are refused', () => {
  for (const k of ['cmd+q', 'command+q', 'q+cmd', 'ctrl+cmd+q', 'cmd+shift+alt+q', 'cmd+w', 'cmd+tab', 'cmd+h', 'cmd+m', 'cmd+alt+escape', 'cmd+p', 'f12', 'ctrl+a', 'cmd+r+q'])
    assert.equal(keyAllowed(k), false, k);
});
