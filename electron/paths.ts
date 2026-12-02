import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

let packagedRoot: string | null = null;

/**
 * Root of the Forge source tree. In dev that's next to dist-electron/. The packaged app is for
 * personal use and keeps using the source tree's python/ (and its .venv): scripts/package.sh writes
 * its absolute path to Resources/forge-home.json. Falls back to the bundled app folder.
 */
export function appRoot(): string {
  if (!app.isPackaged) return path.resolve(__dirname, '..');
  if (packagedRoot) return packagedRoot;
  try {
    const home = JSON.parse(fs.readFileSync(path.join(process.resourcesPath, 'forge-home.json'), 'utf8'));
    if (typeof home.root === 'string' && fs.existsSync(path.join(home.root, 'python'))) packagedRoot = home.root;
  } catch {
    /* no forge-home.json */
  }
  packagedRoot ??= app.getAppPath();
  return packagedRoot;
}

export function pythonDir(): string {
  return path.join(appRoot(), 'python');
}

/** A native helper binary (forge-cu, forge-cutout…): bundled Resources/native/ first, then the source tree. */
export function nativeBinary(name: string): string {
  if (app.isPackaged) {
    const bundled = path.join(process.resourcesPath, 'native', name);
    if (fs.existsSync(bundled)) return bundled;
  }
  return path.join(appRoot(), 'native', 'build', name);
}

/** The vendored support-fins command line: bundled Resources/support-fins/ first, then the source tree. */
export function finsCli(): string {
  if (app.isPackaged) {
    const bundled = path.join(process.resourcesPath, 'support-fins', 'support-fins.mjs');
    if (fs.existsSync(bundled)) return bundled;
  }
  return path.join(appRoot(), 'vendor', 'support-fins', 'support-fins.mjs');
}

export function pythonBin(): string {
  const venv = path.join(pythonDir(), '.venv', 'bin', 'python');
  if (fs.existsSync(venv)) return venv;
  return '/opt/homebrew/bin/python3';
}

export function nativeHelper(): string {
  return nativeBinary('forge-cu');
}

export function userDataFile(name: string): string {
  return path.join(app.getPath('userData'), name);
}

export function defaultProjectsDir(): string {
  return path.join(os.homedir(), 'Forge', 'Projects');
}

export const BAMBU_APP = '/Applications/BambuStudio.app';
export const BAMBU_BIN = `${BAMBU_APP}/Contents/MacOS/BambuStudio`;
export const BAMBU_RESOURCES = `${BAMBU_APP}/Contents/Resources`;

/** GUI-launched apps get a minimal PATH; make common tool locations visible to child processes. */
export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const home = os.homedir();
  const extraPaths = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.dirname(process.execPath),
  ];
  const nvm = path.join(home, '.nvm', 'versions', 'node');
  try {
    for (const v of fs.readdirSync(nvm).sort().reverse()) extraPaths.push(path.join(nvm, v, 'bin'));
  } catch {
    /* no nvm */
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
  env.PATH = [...extraPaths, env.PATH ?? '/usr/bin:/bin'].join(':');
  return { ...env, ...extra };
}
