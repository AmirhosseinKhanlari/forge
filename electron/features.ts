import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  FilamentSlot,
  LayerColors,
  MakerKind,
  ModelVersion,
  ParametricPart,
  PartTemplate,
  PriceQuote,
  Project,
  TexturePattern,
} from '../shared/types.ts';
import { call } from './worker.ts';
import { addVersion, getProject, nextVersionPath, projectPath, uid, updateProject } from './store.ts';
import { currentFile, lastSliceFor, printerFor, viewerSnapshot } from './ops.ts';
import { getSettings } from './settings.ts';
import { emit } from './events.ts';
import { nativeBinary } from './paths.ts';
import { costOf, saveRenders } from './studio.ts';
import { DEFAULT_SELLER, quote } from './seller.ts';
import { DEFAULT_CONNECTOR } from './assembly.ts';

/**
 * The newer making tools, one function each, used by IPC and the agent tools alike:
 * parametric parts, maker generators, surface textures, photo filament painting (+ TD card),
 * phone scans (Apple Object Capture), seller pricing and listing packs, and joint test-fit coupons.
 * Every result that is a model becomes a new version of the project, so nothing is ever overwritten.
 */

const announce = (projectId: string) => emit({ type: 'project-updated', project: getProject(projectId) });

async function versionFrom(
  projectId: string,
  src: string,
  label: string,
  source: ModelVersion['source'],
  transform: { zUpFromYUp?: boolean; ops?: unknown[] } = {},
): Promise<ModelVersion> {
  const p = getProject(projectId);
  const next = nextVersionPath(p, 'glb');
  await call('transform', { in: src, out: next.abs, ops: transform.ops ?? [], zUpFromYUp: !!transform.zUpFromYUp }, 10 * 60_000);
  const stats = await call('info', { path: next.abs });
  const ver: ModelVersion = { id: next.id, label, file: next.file, createdAt: Date.now(), parent: p.activeVersion, source, stats };
  addVersion(projectId, ver);
  return ver;
}

function busy(projectId: string, label: string | null) {
  emit(label ? { type: 'busy', projectId, busy: true, label } : { type: 'busy', projectId, busy: false });
}

// ---------------------------------------------------------------- parametric parts

let templateCache: PartTemplate[] | null = null;

export async function partTemplates(): Promise<PartTemplate[]> {
  templateCache ??= await call<PartTemplate[]>('parametricTemplates', {}, 60_000);
  return templateCache;
}

/**
 * Build a parametric part (a template or the AI's own script) as a new version, and remember its code and
 * values so the sliders can rebuild it. `basedOn` is the version whose part is being changed.
 */
export async function buildPart(
  projectId: string,
  spec: { templateId?: string; code?: string; params?: Record<string, unknown>; name?: string; basedOn?: string },
): Promise<{ project: Project; version: ModelVersion; part: ParametricPart; warnings: string[] }> {
  const p = getProject(projectId);
  const prev = spec.basedOn ? p.parametric?.[spec.basedOn] : undefined;
  let code = spec.code ?? prev?.code;
  let templateId = spec.templateId ?? (spec.code ? undefined : prev?.templateId);
  let name = spec.name ?? prev?.name;
  if (spec.templateId) {
    const t = (await partTemplates()).find((x) => x.id === spec.templateId);
    if (!t) throw new Error(`Unknown part template "${spec.templateId}".`);
    code = t.code;
    name ??= t.title;
  }
  if (!code) throw new Error('Choose a part template or give the part script.');
  const params = { ...(prev?.params ?? {}), ...(spec.params ?? {}) };
  const out = projectPath(p, 'work', `part-${uid(6)}.stl`);
  busy(projectId, `Building ${name ?? 'part'}…`);
  try {
    const res = await call<any>('parametricBuild', { code, params, out }, 5 * 60_000);
    const changed = prev ? Object.entries(res.params).filter(([k, v]) => prev.params[k] !== v).map(([k, v]) => `${k} ${v}`) : [];
    const label = prev ? `${name ?? 'Part'} · ${changed.slice(0, 3).join(', ') || 'rebuilt'}` : (name ?? 'Parametric part');
    const version = await versionFrom(projectId, res.path, label, 'parametric');
    const part: ParametricPart = { name: name ?? 'Parametric part', code, params: res.params, schema: res.schema, templateId };
    fs.writeFileSync(projectPath(getProject(projectId), 'work', `part-${version.id}.py`), code);
    updateProject(projectId, { parametric: { ...(getProject(projectId).parametric ?? {}), [version.id]: part } });
    announce(projectId);
    return { project: getProject(projectId), version, part, warnings: res.warnings ?? [] };
  } finally {
    busy(projectId, null);
  }
}

// ---------------------------------------------------------------- maker generators

const MAKER_LABEL: Record<MakerKind, string> = {
  gridfinityBin: 'Gridfinity bin',
  gridfinityBaseplate: 'Gridfinity baseplate',
  deskOrganizer: 'Desk organizer',
  sign: 'Sign',
  flexiSnake: 'Flexi snake',
  lightbox: 'Light box',
  shadowbox: 'Shadow box',
};

function slotsFromColors(colors: string[]): FilamentSlot[] {
  const spools = getSettings().spools;
  return colors.map((c, i) => {
    const s = spools.find((x) => x.amsSlot === i + 1);
    return { slot: i + 1, name: s?.name ?? 'Bambu PLA Basic', color: c };
  });
}

export async function makeMaker(
  projectId: string,
  kind: MakerKind,
  params: Record<string, unknown> = {},
  image?: string,
): Promise<{ project: Project; versions: ModelVersion[]; notes: string[]; warnings: string[] }> {
  const p = getProject(projectId);
  const out = projectPath(p, 'work', `maker-${kind}-${uid(5)}.stl`);
  busy(projectId, `Making a ${MAKER_LABEL[kind].toLowerCase()}…`);
  try {
    const res = await call<any>('maker', { kind, params, out, ...(image ? { image } : {}) }, 10 * 60_000);
    const files: string[] = (res.paths?.length ? res.paths : [res.path]).filter((f: string) => fs.existsSync(f));
    const versions: ModelVersion[] = [];
    for (const [i, f] of files.entries())
      versions.push(await versionFrom(projectId, f, `${MAKER_LABEL[kind]}${files.length > 1 ? ` · part ${i + 1}` : ''}`, 'generate'));
    if (res.layerColors?.length && versions.length) {
      const n = Math.max(...res.layerColors.map((c: any) => c.slot));
      const colors: string[] = res.slots ?? (kind === 'sign' ? ['#FFFFFF', '#1A1A1A'] : []);
      const lc: LayerColors = {
        versionId: versions[versions.length - 1].id,
        changes: res.layerColors.map((c: any) => ({ zFrom: c.zFrom, slot: c.slot })),
        slots: slotsFromColors(Array.from({ length: n }, (_, i) => colors[i] ?? '#808080')),
        layerHeight: kind === 'shadowbox' ? 0.2 : undefined,
        source: 'maker',
      };
      updateProject(projectId, { layerColors: lc });
    }
    announce(projectId);
    return { project: getProject(projectId), versions, notes: res.notes ?? [], warnings: res.warnings ?? [] };
  } finally {
    busy(projectId, null);
  }
}

// ---------------------------------------------------------------- surface textures

export interface TextureOptions {
  pattern: TexturePattern;
  depthMm?: number;
  scaleMm?: number;
  angleDeg?: number;
  invert?: boolean;
  /** all = whole surface, sides = not top/bottom, pins = only around these comment pins */
  region?: 'all' | 'sides' | 'pins';
  commentIds?: string[];
  radiusMm?: number;
  skipBottom?: boolean;
  skipTop?: boolean;
  image?: string;
}

export async function applyTexture(projectId: string, o: TextureOptions): Promise<{ project: Project; version: ModelVersion; result: any }> {
  const p = getProject(projectId);
  const { v, file } = currentFile(p);
  const mode = o.region ?? 'all';
  let pins: { point: number[]; radiusMm: number }[] = [];
  if (mode === 'pins') {
    const chosen = (p.comments ?? []).filter((c) => c.versionId === v.id && !c.resolved && (!o.commentIds?.length || o.commentIds.includes(c.id)));
    if (!chosen.length) throw new Error('Drop a pin on the area to texture first (or choose "whole model" / "sides").');
    pins = chosen.map((c) => ({ point: c.point, radiusMm: o.radiusMm ?? 15 }));
  }
  const out = projectPath(p, 'work', `texture-${o.pattern}-${uid(5)}.stl`);
  busy(projectId, `Adding a ${o.pattern} texture…`);
  try {
    const res = await call<any>(
      'texture',
      {
        in: file,
        out,
        pattern: o.pattern,
        depthMm: o.depthMm,
        scaleMm: o.scaleMm,
        angleDeg: o.angleDeg,
        invert: !!o.invert,
        image: o.image,
        region: { mode, pins, skipBottom: o.skipBottom ?? true, skipTop: !!o.skipTop },
      },
      15 * 60_000,
    );
    const where = mode === 'pins' ? ` on ${pins.length} pinned area${pins.length > 1 ? 's' : ''}` : mode === 'sides' ? ' on the sides' : '';
    const version = await versionFrom(projectId, res.path ?? out, `${o.pattern[0].toUpperCase()}${o.pattern.slice(1)} texture${where}`, 'edit');
    announce(projectId);
    return { project: getProject(projectId), version, result: res };
  } finally {
    busy(projectId, null);
  }
}

// ---------------------------------------------------------------- photo filament painting

/** A rough TD guess from colour when the spool has none measured: dark filaments block light sooner. */
export function guessTd(hex: string): number {
  const n = parseInt(hex.replace('#', '').slice(0, 6), 16);
  const lin = (c: number) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const L = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return Math.round((0.6 + 3.4 * Math.sqrt(L)) * 10) / 10;
}

export interface PaintFilament {
  slot: number;
  color: string;
  name: string;
  td?: number;
}

/** AMS spools as photo-painting filaments (their measured TD, or a guess). */
export function paintFilamentsFromSpools(): (PaintFilament & { td: number; tdGuessed: boolean })[] {
  return getSettings()
    .spools.filter((s) => s.amsSlot)
    .sort((a, b) => a.amsSlot! - b.amsSlot!)
    .map((s) => ({ slot: s.amsSlot!, color: s.color, name: s.name, td: s.td ?? guessTd(s.color), tdGuessed: !s.td }));
}

export async function filamentPaint(
  projectId: string,
  o: { image: string; widthMm?: number; filaments?: PaintFilament[]; layerMm?: number; border?: number; order?: 'auto' | 'given' },
): Promise<{ project: Project; version: ModelVersion; result: any }> {
  const p = getProject(projectId);
  let fils = (o.filaments ?? paintFilamentsFromSpools()).map((f) => ({ ...f, td: f.td ?? guessTd(f.color) }));
  if (fils.length < 2) throw new Error('Photo painting needs at least two filaments (load them in the AMS or list them in Settings → Filament).');
  fils = fils.slice(0, 8);
  const guessed = fils.filter((f) => !getSettings().spools.find((s) => s.amsSlot === f.slot && s.td)).map((f) => f.name);
  const out = projectPath(p, 'work', `paint-${uid(5)}.stl`);
  const previewOut = projectPath(p, 'work', `paint-${uid(5)}-preview.png`);
  busy(projectId, 'Planning the filament layers…');
  try {
    const res = await call<any>(
      'filamentPaint',
      {
        image: o.image,
        out,
        previewOut,
        widthMm: o.widthMm ?? 100,
        layerMm: o.layerMm ?? 0.08,
        border: o.border ?? 0,
        order: o.order ?? 'auto',
        filaments: fils.map((f) => ({ slot: f.slot, color: f.color, td: f.td, name: f.name })),
      },
      10 * 60_000,
    );
    const version = await versionFrom(projectId, res.path ?? out, `Photo painting · ${fils.length} filaments`, 'generate');
    const lc: LayerColors = {
      versionId: version.id,
      changes: res.changes.map((c: any) => ({ zFrom: c.zFrom, slot: c.slot })),
      slots: (res.filaments ?? fils).map((f: any) => ({ slot: f.slot, name: fils.find((x) => x.slot === f.slot)?.name ?? f.name, color: f.color })),
      layerHeight: res.layerMm,
      firstLayerHeight: res.firstLayerMm,
      previewPath: res.previewPath ?? previewOut,
      source: 'photo',
    };
    updateProject(projectId, { layerColors: lc });
    announce(projectId);
    if (guessed.length) (res.notes ??= []).push(`TD was guessed from colour for ${guessed.join(', ')}; print a TD card and enter the real value in Settings → Filament for a closer match.`);
    return { project: getProject(projectId), version, result: res };
  } finally {
    busy(projectId, null);
  }
}

export async function tdCard(projectId: string): Promise<{ project: Project; version: ModelVersion; howToRead: string }> {
  const p = getProject(projectId);
  const out = projectPath(p, 'work', `td-card-${uid(5)}.stl`);
  const res = await call<any>('tdTestCard', { out }, 5 * 60_000);
  const version = await versionFrom(projectId, res.path ?? out, 'TD test card', 'generate');
  announce(projectId);
  return { project: getProject(projectId), version, howToRead: res.howToRead };
}

// ---------------------------------------------------------------- phone scan → model (Apple Object Capture)

let scanProc: ReturnType<typeof spawn> | null = null;

export function cancelScan() {
  scanProc?.kill('SIGTERM');
}

/**
 * Turn a folder of photos (or picked photos) into a model on this Mac. Object Capture works in metres with Y up;
 * the result is turned Z-up, scaled to mm, repaired and laid flat. Scale is only as right as the photos:
 * use "Scale so this edge is …" in the viewer to set the true size from one known length.
 */
export async function scanToModel(
  projectId: string,
  images: string[],
  detail: 'preview' | 'reduced' | 'medium' | 'full' = 'reduced',
): Promise<{ project: Project; version: ModelVersion; warnings: string[]; seconds: number }> {
  const bin = nativeBinary('forge-capture');
  if (!fs.existsSync(bin)) throw new Error('The photo-scan helper is not built. Run scripts/build-native.sh.');
  const p = getProject(projectId);
  const pics = images.filter((f) => /\.(jpe?g|heic|png)$/i.test(f) && fs.existsSync(f));
  if (pics.length < 10) throw new Error(`Object Capture needs at least 10 photos (30–80 all around works best); got ${pics.length}.`);
  const id = uid(5);
  const inDir = projectPath(p, 'inputs', `scan-${id}`, 'x');
  fs.mkdirSync(path.dirname(inDir), { recursive: true });
  for (const f of pics) fs.copyFileSync(f, path.join(path.dirname(inDir), path.basename(f)));
  const outDir = projectPath(p, 'work', `scan-${id}`);
  fs.mkdirSync(outDir, { recursive: true });
  const warnings: string[] = [];
  busy(projectId, `Reconstructing from ${pics.length} photos…`);
  try {
    const final = await new Promise<any>((resolve, reject) => {
      const proc = spawn(bin, [path.dirname(inDir), outDir, '--detail', detail]);
      scanProc = proc;
      let buf = '';
      let last: any = null;
      let err = '';
      proc.stdout.on('data', (d) => {
        buf += String(d);
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.event === 'progress') emit({ type: 'progress', projectId, label: 'Reconstructing', fraction: Number(ev.fraction) || 0 });
            else if (ev.event === 'warning') warnings.push(String(ev.message));
            else if ('ok' in ev) last = ev;
          } catch {
            /* not JSON */
          }
        }
      });
      proc.stderr.on('data', (d) => (err += String(d)));
      proc.on('error', reject);
      proc.on('close', (code) => {
        scanProc = null;
        if (last?.ok) resolve(last);
        else if (code === 130) reject(new Error('Scan cancelled.'));
        else if (code === 2) reject(new Error('This Mac does not support Object Capture (it needs Apple silicon or a Mac with a capable GPU).'));
        else reject(new Error(last?.error ?? (err.trim().split('\n').pop() || `forge-capture exited with ${code}`)));
      });
    });
    // Y-up metres -> Z-up millimetres, then repair (texture seams leave it open) and lay flat
    const raw = await versionFrom(projectId, final.obj, `Scan · ${pics.length} photos`, 'scan', { zUpFromYUp: true, ops: [{ type: 'scale', factor: 1000 }] });
    const q = getProject(projectId);
    const rawFile = path.join(q.dir, raw.file);
    const fixed = projectPath(q, 'work', `scan-${id}-fixed.stl`);
    await call('repair', { in: rawFile, out: fixed, keepLargest: true }, 10 * 60_000);
    const flat = projectPath(q, 'work', `scan-${id}-flat.stl`);
    await call('layFlat', { in: fixed, out: flat }, 5 * 60_000).catch(() => fs.copyFileSync(fixed, flat));
    const version = await versionFrom(projectId, fs.existsSync(flat) ? flat : fixed, `Scan · repaired`, 'scan');
    announce(projectId);
    return { project: getProject(projectId), version, warnings, seconds: final.seconds ?? 0 };
  } finally {
    busy(projectId, null);
  }
}

// ---------------------------------------------------------------- seller: price + listing pack

export async function priceQuote(projectId: string, opts: { items?: number } = {}): Promise<{ quote: PriceQuote; basis: string }> {
  const last = lastSliceFor(projectId);
  if (!last) throw new Error('Slice the model first: the price uses its filament and print time.');
  const c = costOf(last);
  const s = { ...DEFAULT_SELLER, ...(getSettings().seller ?? {}) };
  const q = quote({ filamentCost: c.filament, electricityCost: c.electricity, hours: last.timeSeconds / 3600, items: opts.items, currency: c.currency }, s);
  return { quote: q, basis: `${last.filamentG.toFixed(0)} g ${last.settings.filament}, ${last.timeText ?? `${(last.timeSeconds / 3600).toFixed(1)} h`}` };
}

/** Renders + a ready-to-edit listing.md (title, size, material, price) in the project's listing folder. */
export async function listingPack(projectId: string, opts: { title?: string; description?: string; items?: number } = {}): Promise<{ dir: string; files: string[] }> {
  const p = getProject(projectId);
  const { v } = currentFile(p);
  const urls = await viewerSnapshot(projectId, ['iso', 'front', 'right', 'top']);
  const shots = saveRenders(projectId, urls, 'listing');
  const dir = projectPath(p, 'listing', 'x');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const files: string[] = [];
  for (const [i, f] of shots.entries()) {
    const dest = path.join(path.dirname(dir), `photo-${i + 1}${path.extname(f)}`);
    fs.copyFileSync(f, dest);
    files.push(dest);
  }
  const ext = v.stats?.extents;
  const size = ext ? `${ext.map((n) => Math.round(n)).join(' × ')} mm (${ext.map((n) => (n / 25.4).toFixed(1)).join(' × ')} in)` : '';
  let price = '';
  try {
    const { quote: q, basis } = await priceQuote(projectId, { items: opts.items });
    price = `\n## Price\n\nSuggested: **${q.currency} ${q.suggestedPrice.toFixed(2)}** on ${q.marketplace} (cost ${q.costPerItem.toFixed(2)}, fees ${q.fees.toFixed(2)}, profit ${q.profit.toFixed(2)}; break-even ${q.breakEvenPrice.toFixed(2)}).\nBased on ${basis}.\n\n| Cost | Amount |\n|---|---|\n${q.lines.map((l) => `| ${l.label} | ${l.amount.toFixed(2)} |`).join('\n')}\n`;
  } catch {
    price = '\n## Price\n\nSlice the model in Forge to fill in a price.\n';
  }
  const last = lastSliceFor(projectId);
  const material = last?.settings.filament ?? 'PLA';
  const md = `# ${opts.title ?? p.name}\n\n${opts.description ?? 'Describe what it is, who it is for and how it is used.'}\n\n## Details\n\n- Size: ${size}\n- Material: ${material.replace(/^Bambu /, '')}${last?.settings.layerHeight ? `, ${last.settings.layerHeight} mm layers` : ''}\n- Made to order on a Bambu Lab 3D printer; small layer lines are part of the process.\n${price}\n## Photos\n\n${files.map((f) => `- ${path.basename(f)}`).join('\n')}\n\nRenders are of the 3D model. Most marketplaces ask for photos of the real item too.\n`;
  const mdPath = path.join(path.dirname(dir), 'listing.md');
  fs.writeFileSync(mdPath, md);
  files.unshift(mdPath);
  return { dir: path.dirname(dir), files };
}

// ---------------------------------------------------------------- joint test-fit coupon

/**
 * A small two-piece block joined by the same connector (type, size, clearance) as an assembly, to print in a few
 * minutes before committing to a long multi-part print. If it is too tight or loose, change the clearance.
 */
export async function testFitCoupon(projectId: string, assemblyId?: string): Promise<{ project: Project; versions: ModelVersion[]; note: string }> {
  const p = getProject(projectId);
  const asm = assemblyId ? p.assemblies?.find((a) => a.id === assemblyId) : p.assemblies?.[p.assemblies.length - 1];
  const spec = { ...DEFAULT_CONNECTOR, ...(asm?.connector ?? {}), count: 1 as const };
  const side = Math.max(20, spec.diameterMm * 3 + 8);
  const h = Math.max(16, spec.lengthMm + 8);
  const dir = projectPath(p, 'work', `fit-${uid(5)}`);
  fs.mkdirSync(dir, { recursive: true });
  const block = path.join(dir, 'block.stl');
  await call('runPython', {
    code: `import trimesh\ntrimesh.creation.box(extents=[${side}, ${side}, ${h}]).apply_translation([0, 0, ${h / 2}]).export(${JSON.stringify(block)})\nresult = {'ok': True}`,
    workdir: dir,
  });
  const printer = await printerFor(p);
  busy(projectId, 'Making a test-fit coupon…');
  try {
    const res = await call<{ parts: any[] }>(
      'split',
      { in: block, outDir: dir, cuts: [{ origin: [0, 0, h / 2], normal: [0, 0, 1] }], connector: spec, label: false, layFlat: true, bed: printer.bed, explodeMm: 10 },
      5 * 60_000,
    );
    const versions: ModelVersion[] = [];
    for (const part of res.parts) {
      const label = part.kind === 'pin' ? `Test fit · pin${part.count > 1 ? ` ×${part.count}` : ''}` : `Test fit · half ${part.id}`;
      versions.push(await versionFrom(projectId, part.printPath, label, 'generate'));
    }
    announce(projectId);
    const note = `${spec.type} joint, ${spec.diameterMm} mm, ${spec.clearanceMm} mm clearance per side. Print all pieces (a few minutes), push them together: too tight → raise the clearance by 0.05 mm; wobbly → lower it. Then split the real model with that clearance.`;
    return { project: getProject(projectId), versions, note };
  } finally {
    busy(projectId, null);
  }
}
