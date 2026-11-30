import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BrowserWindow } from 'electron';
import type {
  AdaptiveLayersResult,
  AddonKind,
  CostEstimate3D,
  DiffResult,
  FilamentSlot,
  GeneratorKind,
  ModelVersion,
  PaintState,
  SliceResult,
  SliceSettings,
  StrengthResult,
} from '../shared/types.ts';
import { call } from './worker.ts';
import { addVersion, getProject, nextVersionPath, projectPath, uid, updateProject, versionFile } from './store.ts';
import { currentFile, printerFor, viewerSnapshot } from './ops.ts';
import { getSettings } from './settings.ts';
import { nativeBinary } from './paths.ts';
import { emit } from './events.ts';

const run = promisify(execFile);

/** Studio features: costs, filament stock, adaptive layers, strength, compare, AMS painting, generators, media. */

// ---------------------------------------------------------------- money + filament

const DEFAULT_PRICE: [RegExp, number][] = [
  [/TPU/i, 35],
  [/ASA/i, 28],
  [/ABS/i, 22],
  [/PETG/i, 22],
  [/Support/i, 60],
  [/PLA/i, 20],
];

export function pricePerKg(filament: string): number {
  const s = getSettings();
  const spool = s.spools.find((x) => x.name === filament);
  if (spool) return spool.pricePerKg;
  return DEFAULT_PRICE.find(([re]) => re.test(filament))?.[1] ?? 20;
}

export function costOf(res: Pick<SliceResult, 'filamentG' | 'timeSeconds' | 'settings'>): CostEstimate3D {
  const s = getSettings();
  const filament = (res.filamentG / 1000) * pricePerKg(res.settings.filament);
  const electricity = (res.timeSeconds / 3600) * (s.printerWatts / 1000) * s.electricityPerKwh;
  const r = (n: number) => Math.round(n * 100) / 100;
  return { filament: r(filament), electricity: r(electricity), total: r(filament + electricity), currency: s.currency };
}

/** Spool stock for a filament (sum of matching spools), or undefined if the user doesn't track it. */
export function stockFor(filament: string): number | undefined {
  const spools = getSettings().spools.filter((x) => x.name === filament);
  return spools.length ? spools.reduce((a, b) => a + b.remainingG, 0) : undefined;
}

// ---------------------------------------------------------------- background removal

export async function cutout(projectId: string, image: string, white = false): Promise<string> {
  const p = getProject(projectId);
  const bin = nativeBinary('forge-cutout');
  if (!fs.existsSync(bin)) throw new Error('Background removal helper is not built. Run `npm run setup:native`.');
  const base = path.basename(image).replace(/\.[^.]+$/, '');
  const out = path.join(p.dir, 'inputs', `${base}-cutout.png`);
  const { stdout } = await run(bin, [image, out, ...(white ? ['--white'] : [])], { timeout: 60_000 }).catch((e) => ({ stdout: e.stdout ?? '' }));
  const res = JSON.parse(String(stdout).trim().split('\n').pop() || '{}');
  if (!res.ok) throw new Error(res.error ? `Background removal: ${res.error}` : 'Background removal failed');
  return out;
}

// ---------------------------------------------------------------- analysis wrappers

export async function adaptiveLayers(projectId: string, quality = 0.5): Promise<AdaptiveLayersResult> {
  const p = getProject(projectId);
  const { file } = currentFile(p);
  const protect = (p.protect ?? []).filter((r) => (r.versionId ?? p.activeVersion) === p.activeVersion);
  return call<AdaptiveLayersResult>('adaptiveLayers', { path: file, minH: 0.08, maxH: 0.28, quality, protect: protect.map((r) => ({ point: r.point, radiusMm: r.radiusMm })) });
}

export async function strength(projectId: string): Promise<StrengthResult> {
  const p = getProject(projectId);
  const { file } = currentFile(p);
  const printer = await printerFor(p);
  return call<StrengthResult>('strength', { path: file, nozzleMm: Number(/(\d+(?:\.\d+)?) nozzle/.exec(printer.id)?.[1] ?? 0.4) });
}

export async function compareVersions(projectId: string, a: string, b: string): Promise<DiffResult> {
  const p = getProject(projectId);
  const va = p.versions.find((v) => v.id === a);
  const vb = p.versions.find((v) => v.id === b);
  if (!va || !vb) throw new Error('Unknown version');
  const out = projectPath(p, 'work', `diff-${a}-${b}.bin`);
  return call<DiffResult>('compare', { a: versionFile(p, va), b: versionFile(p, vb), out });
}

// ---------------------------------------------------------------- AMS painting

/** Triangle count of a GLB as three.js / trimesh(process=False) see it (index count / 3). */
export function glbFaceCount(file: string): number {
  const b = fs.readFileSync(file);
  if (b.readUInt32LE(0) !== 0x46546c67) throw new Error('Not a GLB');
  const len = b.readUInt32LE(12);
  const json = JSON.parse(b.subarray(20, 20 + len).toString('utf8'));
  let n = 0;
  for (const m of json.meshes ?? [])
    for (const pr of m.primitives ?? []) {
      if (pr.indices !== undefined) n += json.accessors[pr.indices].count / 3;
      else n += json.accessors[pr.attributes.POSITION].count / 3;
    }
  return n;
}

export function savePaint(projectId: string, faces: Uint8Array, slots: FilamentSlot[]): PaintState {
  const p = getProject(projectId);
  const vid = p.activeVersion ?? p.versions[p.versions.length - 1]?.id;
  if (!vid) throw new Error('No model to paint');
  const v = p.versions.find((x) => x.id === vid)!;
  const n = glbFaceCount(versionFile(p, v));
  if (faces.length !== n) throw new Error(`The painting does not match ${vid} (${faces.length} vs ${n} faces). Reopen the paint panel and paint again.`);
  const rel = path.join('paint', `${vid}.bin`);
  const abs = projectPath(p, rel);
  fs.writeFileSync(abs, Buffer.from(faces.buffer, faces.byteOffset, faces.byteLength));
  const paint: PaintState = { versionId: vid, facesPath: rel, slots, updatedAt: Date.now() };
  updateProject(projectId, { paint });
  emit({ type: 'project-updated', project: getProject(projectId) });
  return paint;
}

export function clearPaint(projectId: string) {
  updateProject(projectId, { paint: undefined });
  emit({ type: 'project-updated', project: getProject(projectId) });
}

/** Slice settings additions for the active version's paint (multicolour), if any. */
export function paintSettings(projectId: string): Partial<SliceSettings> {
  const p = getProject(projectId);
  const paint = p.paint;
  if (!paint || paint.versionId !== p.activeVersion || paint.slots.length < 2) return {};
  const abs = path.join(p.dir, paint.facesPath);
  if (!fs.existsSync(abs)) return {};
  const v = p.versions.find((x) => x.id === paint.versionId);
  if (!v || fs.statSync(abs).size !== glbFaceCount(versionFile(p, v))) return {}; // stale painting: ignore instead of failing the slice
  return { filamentSlots: paint.slots.map((s) => s.name), paintFacesPath: abs };
}

/** AI helper: paint by rules (height bands or spheres around points) onto the active version. */
export async function paintByRules(
  projectId: string,
  rules: { slot: number; zFrom?: number; zTo?: number; point?: [number, number, number]; radiusMm?: number }[],
  slots: FilamentSlot[],
): Promise<PaintState> {
  const p = getProject(projectId);
  const { file } = currentFile(p);
  const code = `
import json, numpy as np, trimesh
m = trimesh.load(${JSON.stringify(file)}, force='mesh', process=False)
c = m.triangles_center
faces = np.zeros(len(m.faces), dtype=np.uint8)
for r in json.loads(${JSON.stringify(JSON.stringify(rules))}):
    sel = np.ones(len(c), bool)
    if r.get('zFrom') is not None: sel &= c[:,2] >= r['zFrom']
    if r.get('zTo') is not None: sel &= c[:,2] <= r['zTo']
    if r.get('point') is not None: sel &= np.linalg.norm(c - np.array(r['point']), axis=1) <= r.get('radiusMm', 10)
    faces[sel] = max(0, int(r['slot']) - 1)
open(${JSON.stringify(projectPath(p, 'work', 'paint-rules.bin'))}, 'wb').write(faces.tobytes())
result = {'faces': int(len(faces)), 'painted': {str(int(k)+1): int(v) for k, v in zip(*np.unique(faces, return_counts=True))}}
`;
  await call('runPython', { code, workdir: path.join(p.dir, 'work') });
  const faces = new Uint8Array(fs.readFileSync(projectPath(p, 'work', 'paint-rules.bin')));
  return savePaint(projectId, faces, slots);
}

// ---------------------------------------------------------------- generators + add-ons

async function newVersionFrom(projectId: string, src: string, label: string, source: ModelVersion['source'] = 'edit'): Promise<ModelVersion> {
  const p = getProject(projectId);
  const next = nextVersionPath(p, 'glb');
  await call('transform', { in: src, out: next.abs, ops: [] });
  const stats = await call('info', { path: next.abs });
  const ver: ModelVersion = { id: next.id, label, file: next.file, createdAt: Date.now(), parent: p.activeVersion, source, stats };
  addVersion(projectId, ver);
  return ver;
}

export async function addAddon(projectId: string, kind: AddonKind, params: Record<string, unknown> = {}): Promise<{ version: ModelVersion; result: any }> {
  const p = getProject(projectId);
  const { file } = currentFile(p);
  const tmp = projectPath(p, 'work', `addon-${kind}-${uid(5)}.stl`);
  const result = await call('addon', { in: file, out: tmp, kind, params }, 10 * 60_000);
  const names: Record<AddonKind, string> = { plinth: 'Added a base', nameplate: 'Added a name plate', keyring: 'Added a keyring loop', wallmount: 'Added wall-mount holes', magnetBase: 'Added magnet pockets' };
  const version = await newVersionFrom(projectId, tmp, names[kind]);
  emit({ type: 'project-updated', project: getProject(projectId) });
  return { version, result };
}

/** Lithophane, relief, thread, snap-fit, hinge or a template. Every output file becomes a version. */
export async function generate(projectId: string, kind: GeneratorKind, params: Record<string, unknown> = {}): Promise<{ versions: ModelVersion[]; notes: string[] }> {
  const p = getProject(projectId);
  const dir = projectPath(p, 'work', `gen-${kind}-${uid(5)}`, 'x');
  const out = path.join(path.dirname(dir), `${kind}.stl`);
  let res: any;
  if (kind === 'lithophane' || kind === 'relief') {
    if (!params.image) throw new Error('Choose an image first.');
    res = await call(kind, { ...params, out }, 10 * 60_000);
  } else if (kind === 'thread' || kind === 'snapfit' || kind === 'hinge') {
    res = await call(kind, { ...params, out }, 10 * 60_000);
  } else {
    res = await call('template', { kind, out, params }, 10 * 60_000);
  }
  const files: string[] = (res.paths as string[] | undefined) ?? [res.path ?? out].filter((f: string) => fs.existsSync(f));
  const label: Record<GeneratorKind, string> = {
    lithophane: 'Lithophane',
    relief: 'Relief',
    thread: 'Threaded part',
    snapfit: 'Snap-fit',
    hinge: 'Print-in-place hinge',
    planter: 'Planter',
    lampshade: 'Lamp shade',
    keychain: 'Keychain',
    vase: 'Vase',
  };
  const versions: ModelVersion[] = [];
  for (const [i, f] of files.entries()) versions.push(await newVersionFrom(projectId, f, `${label[kind]}${files.length > 1 ? ` · part ${i + 1}` : ''}`));
  emit({ type: 'project-updated', project: getProject(projectId) });
  return { versions, notes: res.notes ?? res.warnings ?? [] };
}

// ---------------------------------------------------------------- media: renders, turntable, assembly PDF

export function saveRenders(projectId: string, dataUrls: string[], prefix = 'render'): string[] {
  const p = getProject(projectId);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return dataUrls.map((u, i) => {
    const file = projectPath(p, 'exports', 'renders', `${prefix}-${stamp}-${i + 1}.png`);
    fs.writeFileSync(file, Buffer.from(u.split(',')[1], 'base64'));
    return file;
  });
}

function ffmpegBin(): string {
  return ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find(fs.existsSync) ?? 'ffmpeg';
}

/** Turn turntable frames into an MP4 and a GIF in exports/renders. */
export async function turntable(projectId: string, frames: string[]): Promise<{ mp4: string; gif: string }> {
  const p = getProject(projectId);
  const dir = projectPath(p, 'work', `turntable-${uid(5)}`, 'x');
  const frameDir = path.dirname(dir);
  frames.forEach((u, i) => fs.writeFileSync(path.join(frameDir, `f${String(i).padStart(4, '0')}.png`), Buffer.from(u.split(',')[1], 'base64')));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const mp4 = projectPath(p, 'exports', 'renders', `turntable-${stamp}.mp4`);
  const gif = projectPath(p, 'exports', 'renders', `turntable-${stamp}.gif`);
  const input = path.join(frameDir, 'f%04d.png');
  await run(ffmpegBin(), ['-y', '-framerate', '30', '-i', input, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-movflags', '+faststart', mp4], { timeout: 180_000 });
  await run(ffmpegBin(), ['-y', '-framerate', '30', '-i', input, '-vf', 'fps=20,scale=480:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse', gif], { timeout: 180_000 });
  fs.rmSync(frameDir, { recursive: true, force: true });
  return { mp4, gif };
}

/** Assembly instructions as a PDF: parts list, exploded steps, joint notes. */
export async function assemblyPdf(projectId: string, assemblyId: string): Promise<string> {
  const p = getProject(projectId);
  const a = (p.assemblies ?? []).find((x) => x.id === assemblyId);
  if (!a) throw new Error('Assembly not found');
  const steps = [1, 0.5, 0];
  const shots: string[] = [];
  for (const e of steps) {
    const [s] = await viewerSnapshot(projectId, ['iso'], { assembly: assemblyId, explode: e });
    shots.push(s);
  }
  const front = (await viewerSnapshot(projectId, ['front'], { assembly: assemblyId, explode: 0.7 }))[0];
  const img = (f: string) => `data:image/png;base64,${fs.readFileSync(f).toString('base64')}`;
  const c = a.connector;
  // the engine may shrink pins to fit a thin cut face: describe the pins actually made
  const pin = a.parts.find((x) => x.kind === 'pin');
  const pinDims = /(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*mm/i.exec(pin?.name ?? '');
  const pinD = pinDims ? pinDims[1] : String(c.diameterMm);
  const pinL = pinDims ? pinDims[2] : String(c.lengthMm);
  const jointText: Record<string, string> = {
    dowel: `Push the ${pin?.count ?? ''} printed ${pinD} × ${pinL} mm dowel pins halfway into one part (a drop of CA glue helps), then press the other part on. ${c.clearanceMm} mm clearance: if tight, sand the pin lightly.`,
    peg: `Line up the peg with its socket and press together. Add CA glue or epoxy on the flat faces for a permanent join.`,
    keyed: `The D-shaped peg only fits one way, so rotate until it drops in, then glue the faces.`,
    magnet: `Press ${c.diameterMm} × ${c.magnetHeightMm ?? 3} mm magnets into the pockets with a drop of CA glue. Check polarity: put each pair together before gluing so they attract.`,
    screw: `Press ${c.screw ?? 'M3'} heat-set inserts into the insert holes with a soldering iron (~220 °C for PLA), then screw the parts together.`,
    none: `Flat joints: glue with CA glue (fast) or 2-part epoxy (strong). Clamp or hold for a minute.`,
  };
  const parts = a.parts
    .map(
      (x) =>
        `<tr><td class="id">${x.id === 'pin' ? '⌀' : x.id}</td><td>${x.name}</td><td>${x.count}</td><td>${x.stats ? x.stats.extents.map((e) => e.toFixed(0)).join(' × ') + ' mm' : ''}</td></tr>`,
    )
    .join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${p.name} assembly</title><style>
  body{font:12.5px -apple-system,Helvetica,sans-serif;color:#1b1a18;margin:28px 34px}
  h1{font-size:22px;margin:0 0 4px} .sub{color:#8a877f;margin-bottom:18px}
  table{border-collapse:collapse;width:100%;margin:8px 0 18px} td,th{border-bottom:1px solid #e4e2dc;padding:6px 8px;text-align:left}
  .id{font-weight:700;width:30px} .step{page-break-inside:avoid;margin:14px 0}
  .step h2{font-size:15px;margin:0 0 6px} img{width:100%;border:1px solid #e4e2dc;border-radius:10px}
  .note{background:#fff0e8;border-radius:10px;padding:10px 12px;margin:10px 0}
  </style></head><body>
  <h1>${p.name}: assembly guide</h1><div class="sub">${a.parts.filter((x) => x.kind === 'part').length} parts · joints: ${c.type === 'none' ? 'flat (glue)' : c.type} · made with Forge</div>
  <img src="${img(front)}"/>
  <h2>Parts</h2><table><tr><th></th><th>Part</th><th>Qty</th><th>Size</th></tr>${parts}</table>
  ${a.plates ? `<div class="note">Print all parts together: ${a.plates.timeText}, ${a.plates.filamentG.toFixed(1)} g on ${a.plates.plates} plate(s).</div>` : ''}
  <div class="step"><h2>1. Lay the parts out</h2><img src="${img(shots[0])}"/><p>Letters engraved on the joint faces show which faces meet (A to B …). Remove any support remains and test-fit before gluing.</p></div>
  <div class="step"><h2>2. Join</h2><img src="${img(shots[1])}"/><p>${jointText[c.type]}</p></div>
  <div class="step"><h2>3. Done</h2><img src="${img(shots[2])}"/><p>Let glue cure fully before handling. Fill and sand seams if you want them invisible.</p></div>
  ${a.warnings.length ? `<div class="note"><b>Notes:</b><br/>${a.warnings.join('<br/>')}</div>` : ''}
  </body></html>`;
  const tmpHtml = projectPath(p, 'work', `assembly-${a.id}.html`);
  fs.writeFileSync(tmpHtml, html);
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false } });
  try {
    await win.loadFile(tmpHtml);
    const pdf = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true });
    const out = projectPath(p, 'exports', `${p.name.replace(/[^\w\-]+/g, '-')}-assembly-${a.id}.pdf`);
    fs.writeFileSync(out, pdf);
    return out;
  } finally {
    win.destroy();
  }
}
