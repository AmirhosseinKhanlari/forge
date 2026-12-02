import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { nativeHelper } from './paths.ts';

const run = promisify(execFile);

/**
 * Computer use, deliberately scoped to Bambu Studio: the agent can only see and click inside
 * Bambu Studio's windows. Coordinates the agent uses are pixels of the last screenshot it got;
 * we map them back to screen points here.
 */
export const ALLOWED_APP = 'Bambu Studio';

interface Win {
  id: number;
  owner: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface ShotGeometry {
  win: Win;
  imgW: number;
  imgH: number;
}

let last: (ShotGeometry & { path: string }) | null = null;

async function helper(...args: string[]): Promise<any> {
  const bin = nativeHelper();
  if (!fs.existsSync(bin)) throw new Error('Computer-use helper is not built. Run `npm run setup:native`.');
  const { stdout } = await run(bin, args, { timeout: 20_000 });
  const text = stdout.trim();
  return text ? JSON.parse(text) : {};
}

export async function accessibilityTrusted(): Promise<boolean> {
  return (await permissions()).accessibility;
}

/** What macOS currently allows this Forge build (permissions follow the app's code signature). */
export async function permissions(): Promise<{ accessibility: boolean; screenRecording: boolean }> {
  try {
    const r = await helper('trusted');
    return { accessibility: !!r.accessibility, screenRecording: r.screenRecording !== false };
  } catch {
    return { accessibility: false, screenRecording: false };
  }
}

/** Ask macOS for both permissions: registers Forge in System Settings and shows the system prompts. */
export async function requestPermissions(): Promise<{ accessibility: boolean; screenRecording: boolean }> {
  const r = await helper('request');
  return { accessibility: !!r.accessibility, screenRecording: r.screenRecording !== false };
}

const PERMISSION_HELP =
  'In System Settings → Privacy & Security, turn Forge on (if Forge is listed but still refused, remove it with "−", add /Applications/Forge.app with "+", then quit and reopen Forge).';

/** Fail clearly instead of seeing a blank desktop or clicking into nothing. */
async function requirePermission(kind: 'screenRecording' | 'accessibility') {
  let p = await permissions();
  if (!p[kind]) p = await requestPermissions().catch(() => p); // the first time, ask macOS (adds Forge to the list)
  if (kind === 'screenRecording' && !p.screenRecording)
    throw new Error(`Forge doesn't have Screen Recording permission, so it can't see Bambu Studio. ${PERMISSION_HELP.replace('Privacy & Security,', 'Privacy & Security → Screen & System Audio Recording,')}`);
  if (kind === 'accessibility' && !p.accessibility)
    throw new Error(`Forge doesn't have Accessibility permission, so its clicks and typing in Bambu Studio are ignored. ${PERMISSION_HELP.replace('Privacy & Security,', 'Privacy & Security → Accessibility,')}`);
}

async function bambuWindow(): Promise<Win> {
  const wins: Win[] = await helper('windows', 'bambu');
  const mine = wins.filter((w) => w.owner.toLowerCase().includes('bambu'));
  if (!mine.length) throw new Error('Bambu Studio has no open window. Use open_in_bambu first.');
  // the biggest window is the main editor; dialogs are smaller and on top
  mine.sort((a, b) => b.w * b.h - a.w * a.h);
  return mine[0];
}

/** Bambu dialogs (e.g. "floating regions" warnings) are separate small windows; list them all. */
export async function bambuWindows(): Promise<Win[]> {
  const wins: Win[] = await helper('windows', 'bambu');
  return wins.filter((w) => w.owner.toLowerCase().includes('bambu'));
}

export async function activateBambu() {
  const r = await helper('activate', 'bambu');
  if (!r?.ok) throw new Error('Bambu Studio is not running. Use open_in_bambu first.');
  await new Promise((r2) => setTimeout(r2, 500));
  await assertBambuFront();
}

/** Input events are system-wide: make sure they can only land in Bambu Studio. */
async function assertBambuFront() {
  const f = await helper('frontmost');
  if (!/bambu/i.test(String(f?.app ?? ''))) throw new Error(`Stopped: ${f?.app || 'another app'} is in front, not Bambu Studio.`);
}

async function assertBambuAt(sx: number, sy: number) {
  const o = await helper('owner-at', String(sx), String(sy));
  if (!/bambu/i.test(String(o?.owner ?? ''))) throw new Error(`Stopped: that spot is over ${o?.owner || 'nothing'}, not a Bambu Studio window.`);
}

/** Never press anything that prints or sends: read the text under the click point first. */
const FORBIDDEN_LABEL = /\b(print|send|upload|start)\b/i;
async function assertSafeTarget(x: number, y: number) {
  if (!last) return;
  const r = await helper('ocr', last.path, String(Math.max(0, x - 90)), String(Math.max(0, y - 22)), '180', '44').catch(() => ({ text: [] }));
  const words = (r?.text ?? []) as string[];
  const hit = words.find((t) => FORBIDDEN_LABEL.test(t));
  if (hit) throw new Error(`Refused: the button there says "${hit}". Starting or sending a print is always the user's job.`);
}

/** Screenshot Bambu Studio's main window (plus any dialogs on top of it). Returns a PNG path. */
export async function screenshot(outPath: string, maxWidth = 1400): Promise<{ path: string; width: number; height: number; note: string }> {
  await requirePermission('screenRecording');
  await activateBambu();
  const win = await bambuWindow();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  await run('/usr/sbin/screencapture', ['-x', '-o', `-R${win.x},${win.y},${win.w},${win.h}`, outPath], { timeout: 20_000 });
  if (!fs.existsSync(outPath)) {
    throw new Error('Screenshot failed. Give Forge (or Electron in dev) Screen Recording permission in System Settings → Privacy & Security.');
  }
  await run('/usr/bin/sips', ['-Z', String(maxWidth), outPath], { timeout: 20_000 });
  const { stdout } = await run('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', outPath]);
  const imgW = Number(/pixelWidth: (\d+)/.exec(stdout)?.[1] ?? win.w);
  const imgH = Number(/pixelHeight: (\d+)/.exec(stdout)?.[1] ?? win.h);
  last = { win, imgW, imgH, path: outPath };
  return {
    path: outPath,
    width: imgW,
    height: imgH,
    note: `Bambu Studio window "${win.title}", ${imgW}x${imgH} px. Use these pixel coordinates for clicks.`,
  };
}

function toScreen(x: number, y: number): [number, number] {
  if (!last) throw new Error('Take a screenshot first so clicks can be mapped onto Bambu Studio.');
  const { win, imgW, imgH } = last;
  if (x < 0 || y < 0 || x > imgW || y > imgH) throw new Error(`(${x}, ${y}) is outside the ${imgW}x${imgH} screenshot.`);
  return [Math.round(win.x + (x * win.w) / imgW), Math.round(win.y + (y * win.h) / imgH)];
}

export async function click(x: number, y: number, button: 'left' | 'right' = 'left', count = 1) {
  await requirePermission('accessibility');
  const [sx, sy] = toScreen(x, y);
  await assertSafeTarget(x, y);
  await activateBambu();
  await assertBambuAt(sx, sy);
  await helper('click', String(sx), String(sy), button, String(count));
}

export async function drag(x1: number, y1: number, x2: number, y2: number) {
  await requirePermission('accessibility');
  const [a, b] = toScreen(x1, y1);
  const [c, d] = toScreen(x2, y2);
  await activateBambu();
  await assertBambuAt(a, b);
  await assertBambuAt(c, d);
  await helper('drag', String(a), String(b), String(c), String(d));
}

export async function scroll(x: number, y: number, dy: number) {
  await requirePermission('accessibility');
  const [sx, sy] = toScreen(x, y);
  await activateBambu();
  await assertBambuAt(sx, sy);
  await helper('scroll', String(sx), String(sy), String(Math.round(dy)));
}

export async function typeText(text: string) {
  await requirePermission('accessibility');
  await activateBambu();
  await assertBambuFront();
  await helper('type', text);
}

/**
 * Keys are allow-listed (not block-listed): plain navigation/typing keys, and a few Bambu Studio
 * shortcuts with Cmd. Anything else (quit, close, app switching, lock screen, log out) is refused.
 */
const PLAIN_KEYS = new Set([
  'return', 'enter', 'escape', 'esc', 'tab', 'space', 'delete', 'backspace', 'forwarddelete',
  'up', 'down', 'left', 'right', 'pageup', 'pagedown', 'home', 'end',
  ...'abcdefghijklmnopqrstuvwxyz0123456789'.split(''), '-', '=', '[', ']', ',', '.', '/',
]);
const CMD_KEYS = new Set(['r', 'z', 'a', 'c', 'v', 'x', '0', '1', '2', '3', '4', '5', '6', '=', '-', 'e']);

export function keyAllowed(combo: string): boolean {
  const parts = combo.toLowerCase().replace(/\s+/g, '').replace(/command/g, 'cmd').replace(/option|opt/g, 'alt').replace(/control/g, 'ctrl').split('+').filter(Boolean);
  const mods = parts.filter((p) => ['cmd', 'shift', 'alt', 'ctrl'].includes(p));
  const keys = parts.filter((p) => !['cmd', 'shift', 'alt', 'ctrl'].includes(p));
  if (keys.length !== 1) return false;
  const k = keys[0];
  if (mods.includes('alt') || mods.includes('ctrl')) return false;
  if (mods.includes('cmd')) return CMD_KEYS.has(k);
  return PLAIN_KEYS.has(k);
}

export async function key(combo: string) {
  if (!keyAllowed(combo)) throw new Error(`${combo} is not allowed. Only plain keys and Bambu shortcuts like cmd+r, cmd+z, cmd+1…6 are.`);
  await requirePermission('accessibility');
  await activateBambu();
  await helper('key', combo.toLowerCase().replace(/\s+/g, '').replace(/command/g, 'cmd'));
}
