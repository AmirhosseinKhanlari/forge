import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { FinsOptions, FinsState, FinsStats, Project, ProtectRegion } from '../shared/types.ts';
import { getProject, projectPath, updateProject, versionFile } from './store.ts';
import { call } from './worker.ts';
import { finsCli } from './paths.ts';
import { emit } from './events.ts';

/**
 * Breakaway support fins (support-fins, vendor/support-fins, MIT): thin walls that stand 0.2 mm off
 * the part with one-layer tines fused into it, added to the model instead of slicer supports.
 *
 * The tool runs with Electron's own Node under Node's permission model: it may read only its own
 * folder and the job folder, and write only the job folder. It never touches the network.
 */

export const DEFAULT_FINS: FinsOptions = { mode: 'auto', thresholdDeg: 45, gapMm: 0.2, tineDensity: 0, coverage: 100, pad: 'auto', sway: false };

let toolVersion: string | null = null;

/** Validated command-line flags for the options (the tool's own names and ranges). */
export function finsArgs(o: FinsOptions, nozzle: number, layer: number): string[] {
  const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(x) ? x : lo));
  const NOZZLES = [0.2, 0.25, 0.4, 0.6, 0.8, 1.0, 1.2, 1.4, 1.6, 1.8, 2.0];
  const nz = NOZZLES.reduce((a, b) => (Math.abs(b - nozzle) < Math.abs(a - nozzle) ? b : a), 0.4);
  const args = [
    '--mode', o.mode === 'full' ? 'full' : 'auto',
    '--threshold', String(Math.round(clamp(o.thresholdDeg, 30, 70))),
    '--gap', String(clamp(o.gapMm, 0.1, 0.4)),
    '--tine-density', String(Math.round(clamp(o.tineDensity, 0, 100))),
    '--coverage', String(Math.round(clamp(o.coverage ?? 100, 0, 100))),
    '--pad-style', ['off', 'auto', 'light', 'sure'].includes(o.pad) ? o.pad : 'auto',
    '--nozzle', String(nz),
    '--layer-height', String(clamp(layer, 0.08, 0.6)),
  ];
  if (o.sway) args.push('--sway');
  return args;
}

/** Run the vendored tool. Resolves with its single JSON line for the file. */
function runTool(args: string[], jobDir: string, timeoutMs = 5 * 60_000): Promise<any> {
  if (!fs.existsSync(finsCli())) throw new Error('Support fins are not installed (vendor/support-fins is missing).');
  // Node's permission check compares real paths (/var is /private/var, the app may sit behind a link)
  const cli = fs.realpathSync(finsCli());
  jobDir = fs.realpathSync(jobDir);
  const node = [
    '--permission',
    `--allow-fs-read=${path.dirname(cli)}`,
    `--allow-fs-read=${jobDir}`,
    `--allow-fs-write=${jobDir}`,
    cli,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...node, ...args], {
      cwd: jobDir,
      env: { ELECTRON_RUN_AS_NODE: '1', PATH: '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(t);
      const line = out.trim().split('\n').filter((l) => l.startsWith('{')).pop();
      let json: any = null;
      try {
        json = line ? JSON.parse(line) : null;
      } catch {
        /* not JSON */
      }
      if (json?.error) return reject(new Error(`Support fins: ${json.error}`));
      if (code !== 0 || !json) return reject(new Error(`Support fins failed (exit ${code}): ${(err || out).trim().slice(-300)}`));
      resolve(json);
    });
  });
}

export async function finsVersion(): Promise<string> {
  if (toolVersion) return toolVersion;
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'forge-fins-'));
  try {
    const v = await new Promise<string>((resolve) => {
      const cli = fs.realpathSync(finsCli());
      const child = spawn(process.execPath, ['--permission', `--allow-fs-read=${path.dirname(cli)}`, cli, '--version'], {
        cwd: dir,
        env: { ELECTRON_RUN_AS_NODE: '1', PATH: '/usr/bin:/bin' },
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.on('close', () => resolve(out.trim() || 'support-fins'));
      child.on('error', () => resolve('support-fins'));
    });
    toolVersion = v;
    return v;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Make fins for a mesh file (any format the worker reads), in that mesh's own coordinates.
 * Writes `outStl`; returns the stats. `protect` is checked against the fins (tines on a protected
 * surface would mark it).
 */
export async function makeFins(
  meshFile: string,
  outStl: string,
  options: FinsOptions,
  nozzle: number,
  layer: number,
  protect: Pick<ProtectRegion, 'point' | 'normal' | 'radiusMm'>[] = [],
): Promise<FinsStats & { empty: boolean }> {
  const job = fs.mkdtempSync(path.join(path.dirname(outStl), '.fins-job-'));
  try {
    const part = path.join(job, 'part.stl');
    await call('export', { in: meshFile, out: part, format: 'stl' }, 5 * 60_000);
    const res = await runTool(['part.stl', '--fins-only', '--json', '-o', 'fins.stl', ...finsArgs(options, nozzle, layer)], job);
    const st = res.stats ?? {};
    const finsFile = path.join(job, 'fins.stl');
    const empty = !fs.existsSync(finsFile) || fs.statSync(finsFile).size < 200;
    let grams = 0;
    let pieces = 0;
    let hits = 0;
    if (!empty) {
      const info = await call<{ grams: number; pieces: number; protectedHits: { vertices: number }[] }>('finsInfo', { path: finsFile, protect });
      grams = info.grams;
      pieces = info.pieces;
      hits = info.protectedHits.length;
      fs.mkdirSync(path.dirname(outStl), { recursive: true });
      fs.copyFileSync(finsFile, outStl);
    }
    return {
      walls: Number(st.braces ?? 0),
      tines: Number(st.tines ?? 0),
      unserved: Number(st.unserved ?? 0) + Number(st.fullBare ?? 0),
      floating: Number(st.floating ?? 0),
      grams,
      pieces,
      summary: String(res.report ?? ''),
      protectedHits: hits,
      empty,
    };
  } finally {
    fs.rmSync(job, { recursive: true, force: true });
  }
}

const NOZZLE = (printerId?: string) => Number(/(\d+(?:\.\d+)?) nozzle/.exec(printerId ?? '')?.[1] ?? 0.4);

/** Fins for the project's active version (made with `options`, or the last options used). */
export async function generateFins(projectId: string, options?: Partial<FinsOptions>, layer = 0.2): Promise<FinsState> {
  const p = getProject(projectId);
  const v = p.versions.find((x) => x.id === p.activeVersion) ?? p.versions[p.versions.length - 1];
  if (!v) throw new Error('This project has no model yet.');
  const opts: FinsOptions = { ...DEFAULT_FINS, ...(p.fins?.options ?? {}), ...(options ?? {}) };
  emit({ type: 'busy', projectId, busy: true, label: 'Designing support fins…' });
  try {
    const rel = path.join('fins', `${v.id}.stl`);
    const protect = (p.protect ?? []).filter((r) => (r.versionId ?? v.id) === v.id);
    const stats = await makeFins(versionFile(p, v), projectPath(p, rel), opts, NOZZLE(p.printerId), layer, protect);
    if (stats.empty) {
      fs.rmSync(projectPath(p, rel), { force: true });
    }
    const state: FinsState = {
      versionId: v.id,
      file: stats.empty ? '' : rel,
      options: opts,
      stats: {
        walls: stats.walls,
        tines: stats.tines,
        unserved: stats.unserved,
        floating: stats.floating,
        grams: stats.grams,
        pieces: stats.pieces,
        protectedHits: stats.protectedHits,
        summary:
          (stats.empty ? 'No fins needed: nothing overhangs enough this way up.' : stats.summary) +
          (stats.protectedHits ? ` · touches ${stats.protectedHits} protected area${stats.protectedHits === 1 ? '' : 's'}` : ''),
      },
      tool: await finsVersion(),
      createdAt: Date.now(),
    };
    updateProject(projectId, { fins: state });
    emit({ type: 'project-updated', project: getProject(projectId) });
    return state;
  } finally {
    emit({ type: 'busy', projectId, busy: false });
  }
}

/** The fins file for the active version, if fins were made for it. */
export function finsFor(p: Project): string | null {
  const f = p.fins;
  if (!f || !f.file || f.versionId !== p.activeVersion) return null;
  const abs = projectPath(p, f.file);
  return fs.existsSync(abs) ? abs : null;
}

/** Fins for slicing the active version: re-made with the same options if the model changed. */
export async function ensureFins(projectId: string, layer = 0.2): Promise<string | null> {
  const p = getProject(projectId);
  const have = finsFor(p);
  if (have) return have;
  if (p.fins && p.fins.versionId === p.activeVersion && !p.fins.file) return null; // made, and none were needed
  await generateFins(projectId, p.fins?.options, layer);
  return finsFor(getProject(projectId));
}

export function removeFins(projectId: string) {
  const p = getProject(projectId);
  if (p.fins?.file) fs.rmSync(projectPath(p, p.fins.file), { force: true });
  updateProject(projectId, { fins: undefined });
  emit({ type: 'project-updated', project: getProject(projectId) });
}

