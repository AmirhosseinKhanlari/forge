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
  if (!trimmed) delete all[name];
  else all[name] = safeStorage.encryptString(trimmed).toString('base64');
  writeAll(all);
  if (name === 'rodin') clearRodinAccess(); // a new key may belong to another plan
}

export function getKey(name: KeyName): string | null {
  const enc = readAll()[name];
  if (!enc) return null;
  try {
    return safeStorage.decryptString(Buffer.from(enc, 'base64'));
  } catch {
    return null;
  }
}

export function keyStatuses(): KeyStatus[] {
  return NAMES.map((name) => {
    const k = getKey(name);
    return { name, set: !!k, hint: k ? k.slice(-4) : undefined };
  });
}

export function requireKey(name: KeyName): string {
  const k = getKey(name);
  if (!k) {
    const label = { meshy: 'Meshy', rodin: 'Hyper3D Rodin', tripo: 'Tripo', openai: 'OpenAI', bambu: 'Bambu printer access code' }[name];
    throw new Error(`No ${label} API key yet. Add it in Settings → API keys.`);
  }
  return k;
}
