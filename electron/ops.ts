import fs from 'node:fs';
import path from 'node:path';
import { shell, ipcMain } from 'electron';
import { execFile } from 'node:child_process';
import type {
  ExportFormat,
  MeshStats,
  ModelVersion,
  PrintAnalysis,
  Printer,
  Project,
  ProtectRegion,
  Vec3,
  SliceResult,
  SliceSettings,
} from '../shared/types.ts';
import {
  activeVersion,
  addVersion,
  getProject,
  nextVersionPath,
  projectPath,
  uid,
  updateProject,
  versionFile,
} from './store.ts';
import { call } from './worker.ts';
import { getSettings } from './settings.ts';
import { BAMBU_BIN, BAMBU_RESOURCES } from './paths.ts';
import { emit, getWindow } from './events.ts';
import { ensureFins } from './fins.ts';
import { tuningOverrides } from './calibration.ts';

/** Operations shared by the UI toolbar and the AI agent. Every model change makes a new version. */

export function currentFile(p: Project, versionId?: string): { v: ModelVersion; file: string } {
  const v = versionId ? p.versions.find((x) => x.id === versionId) : activeVersion(p);
  if (!v) throw new Error('This project has no model yet. Generate or import one first.');
  return { v, file: versionFile(p, v) };
}

export const MESH_OPS = ['transform', 'layFlat', 'symmetrize', 'repair', 'simplify', 'smooth', 'hollow', 'cleanup', 'thicken', 'orient'] as const;
export type MeshOp = (typeof MESH_OPS)[number] | 'cut' | 'boolean';

type Mat4 = number[][];
const IDENTITY: Mat4 = [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
  [0, 0, 0, 1],
];

function applyMat(m: Mat4, p: Vec3, w = 1): Vec3 {
  const r = [0, 1, 2].map((i) => m[i][0] * p[0] + m[i][1] * p[1] + m[i][2] * p[2] + m[i][3] * w);
  return [r[0], r[1], r[2]];
}

/** Carry protected regions from the parent version into the new one using the op's transform. */
function carryProtect(projectId: string, from: string, to: string, matrix: Mat4 | undefined, keepGeometry: boolean) {
  const p = getProject(projectId);
  const regions = (p.protect ?? []).filter((r) => (r.versionId ?? from) === from);
  if (!regions.length || !keepGeometry) return;
  const m = matrix ?? IDENTITY;
  const moved: ProtectRegion[] = regions.map((r) => {
    const n = applyMat(m, r.normal, 0);
    const len = Math.hypot(...n) || 1;
    return { ...r, id: uid(), versionId: to, point: applyMat(m, r.point), normal: [n[0] / len, n[1] / len, n[2] / len] };
  });
  updateProject(projectId, { protect: [...(p.protect ?? []), ...moved] });
}

export async function meshEdit(
  projectId: string,
  op: MeshOp,
  args: Record<string, unknown>,
  label: string,
  source: ModelVersion['source'] = 'edit',
): Promise<{ project: Project; versions: ModelVersion[]; result: any }> {
  const p = getProject(projectId);
  const { v, file } = currentFile(p);
  if (op === 'cut') {
    const outDir = projectPath(p, 'work', `cut-${uid(6)}`, 'x');
    const res = await call('cut', { in: file, outDir: path.dirname(outDir), ...args });
    const made: ModelVersion[] = [];
    let project = p;
    for (const [i, part] of (res.parts as { path: string; stats: MeshStats }[]).entries()) {
      const next = nextVersionPath(project, 'glb');
      await call('transform', { in: part.path, out: next.abs, ops: [] });
      const ver: ModelVersion = {
        id: next.id,
        label: `${label} · part ${i + 1}`,
        file: next.file,
        createdAt: Date.now(),
        parent: v.id,
        source,
        stats: await call('info', { path: next.abs }),
      };
      project = addVersion(projectId, ver);
      made.push(ver);
    }
    return { project, versions: made, result: res };
  }
  const next = nextVersionPath(p, 'glb');
  const callArgs: Record<string, unknown> = { ...args, in: file, out: next.abs };
  if (op === 'boolean') {
    callArgs.a = file;
    delete callArgs.in;
  }
  if (op === 'orient') {
    // protected regions of the current version, in its coordinates
    callArgs.protect = (p.protect ?? []).filter((r) => (r.versionId ?? v.id) === v.id).map((r) => ({ point: r.point, normal: r.normal, radiusMm: r.radiusMm }));
  }
  const result = await call(op, callArgs, 15 * 60_000);
  const stats: MeshStats = await call('info', { path: next.abs });
  const ver: ModelVersion = { id: next.id, label, file: next.file, createdAt: Date.now(), parent: v.id, source, stats };
  addVersion(projectId, ver);
  // geometry-preserving or rigid ops keep protected areas meaningful; boolean/symmetrize/cut do not move them either
  const rigid = ['transform', 'layFlat', 'orient', 'cleanup', 'thicken', 'repair', 'smooth', 'simplify', 'hollow', 'symmetrize', 'boolean'].includes(op);
  carryProtect(projectId, v.id, ver.id, result?.matrix, rigid && (op !== 'transform' || !!result?.matrix));
  return { project: getProject(projectId), versions: [ver], result };
}

export async function importModel(projectId: string, src: string, label?: string): Promise<Project> {
  const p = getProject(projectId);
  const next = nextVersionPath(p, 'glb');
  const yUp = /\.(glb|gltf)$/i.test(src);
  await call('transform', { in: src, out: next.abs, ops: [], zUpFromYUp: yUp });
  const stats = await call('info', { path: next.abs });
  return addVersion(projectId, {
    id: next.id,
    label: label ?? `Imported ${path.basename(src)}`,
    file: next.file,
    createdAt: Date.now(),
    parent: p.activeVersion,
    source: 'import',
    stats,
  });
}

export async function runMeshPython(projectId: string, code: string, label: string) {
  const p = getProject(projectId);
  const { v, file } = currentFile(p);
  const next = nextVersionPath(p, 'glb');
  const workdir = projectPath(p, 'work', `py-${uid(6)}`, 'x');
  const prelude =
    `# Forge provides: in_path (current model), out_path (write the edited model here), project_dir\n` +
    `in_path = ${JSON.stringify(file)}\nout_path = ${JSON.stringify(next.abs)}\nproject_dir = ${JSON.stringify(p.dir)}\n`;
  const res = await call('runPython', { code: prelude + code, workdir: path.dirname(workdir) }, 10 * 60_000);
  let version: ModelVersion | undefined;
  let project = p;
  if (fs.existsSync(next.abs)) {
    const stats = await call('info', { path: next.abs });
    version = { id: next.id, label, file: next.file, createdAt: Date.now(), parent: v.id, source: 'agent', stats };
    project = addVersion(projectId, version);
  }
  return { ...res, version, project };
}

let printerCache: Printer[] | null = null;
export async function listPrinters(): Promise<Printer[]> {
  if (printerCache) return printerCache;
  try {
    printerCache = await call<Printer[]>('printers', { bambuResources: BAMBU_RESOURCES });
  } catch {
    printerCache = [];
  }
  if (!printerCache.length) {
    printerCache = [
      { id: 'Bambu Lab P2S 0.4 nozzle', model: 'Bambu Lab P2S', nozzle: 0.4, bed: [256, 256, 256] },
      { id: 'Bambu Lab X1 Carbon 0.4 nozzle', model: 'Bambu Lab X1 Carbon', nozzle: 0.4, bed: [256, 256, 250] },
      { id: 'Bambu Lab P1S 0.4 nozzle', model: 'Bambu Lab P1S', nozzle: 0.4, bed: [256, 256, 250] },
      { id: 'Bambu Lab A1 0.4 nozzle', model: 'Bambu Lab A1', nozzle: 0.4, bed: [256, 256, 256] },
      { id: 'Bambu Lab A1 mini 0.4 nozzle', model: 'Bambu Lab A1 mini', nozzle: 0.4, bed: [180, 180, 180] },
      { id: 'Bambu Lab H2D 0.4 nozzle', model: 'Bambu Lab H2D', nozzle: 0.4, bed: [325, 320, 325] },
    ];
  }
  return printerCache;
}

export async function printerFor(p: Project): Promise<Printer> {
  const all = await listPrinters();
  return (
    all.find((x) => x.id === p.printerId) ??
    all.find((x) => x.id === getSettings().defaultPrinterId) ??
    all[0]
  );
}

export async function analyze(projectId: string, versionId?: string): Promise<PrintAnalysis> {
  const p = getProject(projectId);
  const { file } = currentFile(p, versionId);
  const printer = await printerFor(p);
  return call<PrintAnalysis>('analyze', { path: file, bed: printer.bed, overhangAngle: 45, layer: 0.2 });
}

export const DEFAULT_SLICE: SliceSettings = {
  layerHeight: 0.2,
  supports: 'build-plate',
  supportType: 'tree',
  supportAngle: 20,
  walls: 2,
  infillPct: 10,
  infillPattern: 'gyroid',
  filament: 'Bambu PLA Basic',
};

/**
 * Settings of this project's previous slice, so a re-slice that only changes one thing (anti-stringing,
 * supports, a readiness re-check) keeps the walls, infill and other choices instead of resetting them to
 * the defaults. Per-model data (paint, variable layers, height ranges) is supplied fresh by the caller.
 */
const PER_MODEL: (keyof SliceSettings)[] = ['variableLayers', 'heightRanges', 'paintFacesPath', 'supportPaintPath', 'filamentSlots', 'finsPath', 'layerChanges', 'layerGcode', 'filamentColors'];
export function inheritedSlice(p: Project): Partial<SliceSettings> {
  try {
    const last = JSON.parse(fs.readFileSync(path.join(p.dir, 'slices', 'last.json'), 'utf8'));
    const s: Partial<SliceSettings> = { ...(last.settings ?? {}) };
    for (const k of PER_MODEL) delete s[k];
    if (s.supports === 'painted' && !(p.supportPaint)) delete s.supports; // nothing painted any more
    return s;
  } catch {
    return {};
  }
}

export async function slice(projectId: string, settings: Partial<SliceSettings> = {}): Promise<SliceResult> {
  const p = getProject(projectId);
  const { v, file } = currentFile(p);
  const printer = await printerFor(p);
  const outDir = projectPath(p, 'slices', `${v.id}-${new Date().toISOString().replace(/[:.]/g, '-')}`, 'x');
  const s = { ...DEFAULT_SLICE, ...inheritedSlice(p), ...settings };
  // raw overrides merge too, so e.g. an anti-stringing re-slice keeps Arachne walls set earlier
  for (const k of ['overrides', 'filamentOverrides', 'machineOverrides'] as const) {
    const prev = (inheritedSlice(p) as any)[k];
    if (prev && settings[k]) (s as any)[k] = { ...prev, ...settings[k] };
  }
  if (!s.plateType && getSettings().plateType) s.plateType = getSettings().plateType;
  // a filament calibration print: the test's own settings (per-layer commands, height ranges) and plate
  const run = p.calibrationRun;
  let prebuilt: string | undefined;
  if (run) {
    s.filament = run.filament;
    for (const [k, val] of Object.entries(run.settings)) {
      const cur = (s as any)[k];
      (s as any)[k] = val && typeof val === 'object' && !Array.isArray(val) && cur && typeof cur === 'object' ? { ...cur, ...val } : val;
    }
    if (run.prebuilt3mf && fs.existsSync(run.prebuilt3mf)) prebuilt = run.prebuilt3mf;
  }
  // measured filament tuning (flow, pressure advance, temperature, max flow); an explicit override wins
  const tune = tuningOverrides(printer.id, s, run?.key);
  if (tune) s.filamentOverrides = { ...tune, ...(s.filamentOverrides ?? {}) };
  // filament swaps by height planned for this version (photo painting, two-colour signs, shadow boxes)
  const lc = p.layerColors;
  if (lc && lc.versionId === v.id && !run && !settings.layerChanges && !settings.paintFacesPath && lc.slots.length) {
    const n = Math.max(...lc.slots.map((x) => x.slot), ...lc.changes.map((c) => c.slot));
    s.filamentSlots = Array.from({ length: n }, (_, i) => lc.slots.find((x) => x.slot === i + 1)?.name ?? lc.slots[0].name);
    s.filamentColors = Array.from({ length: n }, (_, i) => lc.slots.find((x) => x.slot === i + 1)?.color ?? '#FFFFFF');
    s.layerChanges = lc.changes;
    delete s.paintFacesPath;
    if (lc.layerHeight && settings.layerHeight === undefined) s.layerHeight = lc.layerHeight;
    if (lc.firstLayerHeight) s.overrides = { initial_layer_print_height: String(lc.firstLayerHeight), ...(s.overrides ?? {}) };
  } else if (s.filamentSlots && p.paint?.slots?.length && !s.filamentColors) {
    s.filamentColors = s.filamentSlots.map((_, i) => p.paint!.slots.find((x) => x.slot === i + 1)?.color ?? '#FFFFFF');
  }
  // support fins: made for this version (again, with the same options, after an edit)
  if (s.supports === 'fins') {
    const fp = await ensureFins(projectId, s.layerHeight);
    if (fp) s.finsPath = fp;
    else s.supports = 'none'; // nothing overhangs enough to need a fin
  } else delete s.finsPath;
  emit({ type: 'busy', projectId, busy: true, label: 'Slicing in Bambu Studio…' });
  try {
    const res = await call<SliceResult>(
      'slice',
      { in: prebuilt ?? file, printerId: printer.id, settings: s, outDir: path.dirname(outDir), bambuStudio: BAMBU_BIN, exportProject: true, ...(prebuilt ? { prebuilt3mf: prebuilt } : {}) },
      20 * 60_000,
    );
    // the fins are part of what was sliced: keep them with the result for the toolpath check
    if (s.finsPath) res.settings = { ...res.settings, supports: 'fins', finsPath: s.finsPath };
    const saved = { ...res, versionId: v.id };
    fs.writeFileSync(path.join(p.dir, 'slices', 'last.json'), JSON.stringify(saved, null, 1));
    if (res.projectPath) updateProject(projectId, {}); // bump updatedAt
    return res;
  } finally {
    emit({ type: 'busy', projectId, busy: false });
  }
}

/** The most recent slice of the ACTIVE version (persisted in slices/last.json), or null. */
export function lastSliceFor(projectId: string): SliceResult | null {
  const p = getProject(projectId);
  try {
    const r = JSON.parse(fs.readFileSync(path.join(p.dir, 'slices', 'last.json'), 'utf8'));
    if (r.versionId && r.versionId !== p.activeVersion) return null;
    return r;
  } catch {
    return null;
  }
}

export async function exportModel(projectId: string, format: ExportFormat, dest?: string): Promise<string> {
  const p = getProject(projectId);
  const { v, file } = currentFile(p);
  const base = p.name.replace(/[^\w\-]+/g, '-').replace(/-+/g, '-');
  const out = dest ?? projectPath(p, 'exports', `${base}-${v.id}.${format}`);
  await call('export', { in: file, out, format }, 15 * 60_000);
  return out;
}

export async function openInBambu(projectId: string, sliced?: SliceResult): Promise<string> {
  const p = getProject(projectId);
  let target = sliced?.projectPath;
  if (!target) {
    target = await exportModel(projectId, '3mf');
  }
  await new Promise<void>((resolve, reject) =>
    execFile('/usr/bin/open', ['-a', getSettings().bambuStudioPath, target!], (err) => (err ? reject(err) : resolve())),
  );
  return target;
}

export function revealInFinder(file: string) {
  shell.showItemInFolder(file);
}

// ---------------------------------------------------------------- viewer snapshots

const snapWaiters = new Map<string, (pngs: string[]) => void>();
ipcMain.on('viewer:snapshot-result', (_e, id: string, dataUrls: string[]) => {
  snapWaiters.get(id)?.(dataUrls);
  snapWaiters.delete(id);
});

/** Ask the renderer's 3D viewer to render the model from several angles; returns saved PNG paths. */
export async function viewerSnapshot(
  projectId: string,
  views: string[] = ['iso'],
  opts: { showSupports?: boolean; showComments?: boolean; mode?: string; assembly?: string; explode?: number } = {},
): Promise<string[]> {
  const win = getWindow();
  if (!win) throw new Error('No window');
  const id = uid(8);
  const urls = await new Promise<string[]>((resolve, reject) => {
    const t = setTimeout(() => {
      snapWaiters.delete(id);
      reject(new Error('Viewer did not answer'));
    }, 20_000);
    snapWaiters.set(id, (u) => {
      clearTimeout(t);
      resolve(u);
    });
    win.webContents.send('viewer:snapshot', { id, projectId, views, ...opts });
  });
  if (!urls.length) throw new Error('This project is not open in the viewer, so Forge cannot look at it. Open the project to continue.');
  const p = getProject(projectId);
  return urls.map((u, i) => {
    const file = projectPath(p, 'shots', `view-${Date.now()}-${views[i] ?? i}.png`);
    fs.writeFileSync(file, Buffer.from(u.split(',')[1], 'base64'));
    return file;
  });
}

/** Protected regions that belong to the active version (older ones are history). */
export function activeProtect(p: Project): ProtectRegion[] {
  const active = p.activeVersion ?? p.versions[p.versions.length - 1]?.id;
  return (p.protect ?? []).filter((r) => (r.versionId ?? active) === active);
}

/**
 * Printers need a "gcode 3MF" (the project plus Metadata/plate_N.gcode). Re-use the slice's project
 * if it already contains G-code; otherwise slice it again with Bambu's CLI and export with G-code.
 */
export async function ensureGcode3mf(projectId: string, sliced: SliceResult): Promise<string> {
  const src = sliced.projectPath!;
  const hasGcode = async (f: string) =>
    new Promise<boolean>((resolve) =>
      execFile('/usr/bin/unzip', ['-l', f], { maxBuffer: 20 * 1024 * 1024 }, (err, out) => resolve(!err && /Metadata\/plate_\d+\.gcode/.test(String(out)))),
    );
  if (await hasGcode(src)) return src;
  const out = src.replace(/\.3mf$/i, '.gcode.3mf');
  if (fs.existsSync(out) && (await hasGcode(out))) return out;
  await new Promise<void>((resolve, reject) =>
    execFile(BAMBU_BIN, ['--slice', '0', '--export-3mf', out, src], { timeout: 20 * 60_000, cwd: path.dirname(src) }, (err) => (err && !fs.existsSync(out) ? reject(err) : resolve())),
  );
  if (!(await hasGcode(out))) throw new Error('Could not produce a sliced .3mf for the printer. Open the project in Bambu Studio and print from there.');
  return out;
}
