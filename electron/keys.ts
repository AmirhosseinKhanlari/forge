import fs from 'node:fs';
import { clearRodinAccess } from './rodinAccess.ts';
import { safeStorage } from 'electron';
import type { KeyName, KeyStatus } from '../shared/types.ts';
import { userDataFile } from './paths.ts';

/**
 * API keys are encrypted with Electron safeStorage (backed by the macOS Keychain)
 * and stored as base64 ciphertext. Plain keys never touch disk and never reach the renderer.
 */
const FILE = () => userDataFile('keys.enc.json');
/** Last four characters per key, kept beside the ciphertext so showing key status never touches the Keychain. */
const HINTS = '_hints';
const NAMES: KeyName[] = ['meshy', 'rodin', 'tripo', 'openai', 'bambu'];

function readAll(): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(FILE(), 'utf8'));
  } catch {
    return {};
  }
}

function writeAll(data: Record<string, string>) {
  fs.writeFileSync(FILE(), JSON.stringify(data, null, 2), { mode: 0o600 });
}

export function setKey(name: KeyName, value: string) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('macOS Keychain encryption is not available.');
  const all = readAll();
  const trimmed = value.trim();
  const hints: Record<string, string> = JSON.parse(all[HINTS] ?? '{}');
  if (!trimmed) {
    delete all[name];
    delete hints[name];
  } else {
    all[name] = safeStorage.encryptString(trimmed).toString('base64');
    hints[name] = trimmed.slice(-4);
  }
  all[HINTS] = JSON.stringify(hints);
  writeAll(all);
  if (name === 'rodin') clearRodinAccess(); // a new key may belong to another plan
}

export function getKey(name: KeyName): string | null {
  const enc = readAll()[name];
  if (!enc) return null;
  try {
    const k = safeStorage.decryptString(Buffer.from(enc, 'base64'));
    rememberHint(name, k);
    return k;
  } catch {
    return null;
  }
}

function rememberHint(name: KeyName, key: string) {
  try {
    const all = readAll();
    const hints: Record<string, string> = JSON.parse(all[HINTS] ?? '{}');
    if (hints[name] === key.slice(-4)) return;
    hints[name] = key.slice(-4);
    all[HINTS] = JSON.stringify(hints);
    writeAll(all);
  } catch {
    /* cosmetic only */
  }
}

/**
 * Which keys are saved, without decrypting them. Decrypting asks the macOS Keychain, which can show a
 * password prompt (after a reinstall) and blocks the app until it is answered; at startup that froze
 * the whole window. The Keychain is only used when a key is actually needed.
 */
export function keyStatuses(): KeyStatus[] {
  const all = readAll();
  let hints: Record<string, string> = {};
  try {
    hints = JSON.parse(all[HINTS] ?? '{}');
  } catch {
    /* none */
  }
  return NAMES.map((name) => ({ name, set: !!all[name], hint: all[name] ? hints[name] : undefined }));
}

/** Whether a key is saved, without asking the Keychain. */
export function hasKey(name: KeyName): boolean {
  return !!readAll()[name];
}

export function requireKey(name: KeyName): string {
  const k = getKey(name);
  if (!k) {
    const label = { meshy: 'Meshy', rodin: 'Hyper3D Rodin', tripo: 'Tripo', openai: 'OpenAI', bambu: 'Bambu printer access code' }[name];
    throw new Error(`No ${label} API key yet. Add it in Settings → API keys.`);
  }
  return k;
}
