import fs from 'node:fs';
import path from 'node:path';
import type { FinsOptions, GcodeReport, ModelVersion, SliceResult, SliceSettings, SupportCandidate, SupportPaint, SupportPlan } from '../shared/types.ts';
import { DEFAULT_FINS, generateFins, makeFins } from './fins.ts';
import { call } from './worker.ts';
import { getProject, projectPath, uid, updateProject, versionFile } from './store.ts';
import { activeProtect, currentFile, DEFAULT_SLICE, meshEdit, printerFor } from './ops.ts';
import { getCalibration } from './calibration.ts';
import { sliceAndAnalyze, supportsOnProtected } from './readiness.ts';
import { BAMBU_BIN } from './paths.ts';
import { glbFaceCount } from './studio.ts';
import { emit } from './events.ts';

/**
 * Optimal supports. For several orientations (as is, upside down, the best tilts from the
 * orientation search) and support strategies (none, painted-only-where-needed, auto from the plate,
 * auto everywhere) Forge slices each candidate with Bambu, analyses the real toolpaths and keeps
 * only candidates that pass every hard check:
 *   - no plastic laid on thin air (red), nothing dropped by the slicer (red),
 *   - no support touching a protected surface, fits the bed, slices without errors.
 * Among those it picks the least support (then shortest time). Every step is verified, not guessed.
 */

type Mat3 = number[][];
const I3: Mat3 = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const FLIP_X: Mat3 = [
  [1, 0, 0],
  [0, -1, 0],
  [0, 0, -1],
];

const mat4 = (r: Mat3) => [[...r[0], 0], [...r[1], 0], [...r[2], 0], [0, 0, 0, 1]];

function describe(r: Mat3): string {
  // where does the model's original "up" (+Z) point now?
  const up = [r[0][2], r[1][2], r[2][2]];
  const tilt = (Math.acos(Math.max(-1, Math.min(1, up[2]))) * 180) / Math.PI;
  if (tilt < 3) return 'as is';
  if (tilt > 177) return 'upside down';
  if (Math.abs(tilt - 90) < 3) return 'on its side';
  return `tilted ${tilt.toFixed(0)}°`;
}

function sameRot(a: Mat3, b: Mat3) {
  let d = 0;
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) d += Math.abs(a[i][j] - b[i][j]);
  return d < 0.15;
}

function rotateProtect(r: Mat3, pts: { point: number[]; normal: number[]; radiusMm: number }[]) {
  // rotation only: the re-seat translation is recovered from the output file below
  return pts.map((p) => ({ ...p, point: [0, 1, 2].map((i) => r[i][0] * p.point[0] + r[i][1] * p.point[1] + r[i][2] * p.point[2]) }));
}

export interface OptimizeOptions {
  allowReorient?: boolean; // default true
  thorough?: boolean; // more orientations
  supportType?: 'tree' | 'normal';
  /** Also try support fins in each orientation (default true). */
  fins?: boolean;
}

export async function optimizeSupports(projectId: string, opts: OptimizeOptions = {}): Promise<SupportPlan> {
  const p = getProject(projectId);
  const { v, file } = currentFile(p);
  const printer = await printerFor(p);
  const cal = getCalibration(printer.id, DEFAULT_SLICE.filament);
  const needAngle = cal ? Math.max(10, Math.min(70, 90 - cal.maxOverhangDeg)) : 45;
  const protect = activeProtect(p).map((r) => ({ point: r.point, normal: r.normal, radiusMm: r.radiusMm }));
  const work = path.dirname(projectPath(p, 'work', `supports-${uid(6)}`, 'x'));
  const status = (label: string) => emit({ type: 'busy', projectId, busy: true, label });

  try {
    // 1. orientations to try
    status('Finding orientations…');
    const rots: Mat3[] = [I3];
    if (opts.allowReorient !== false) {
      rots.push(FLIP_X);
      const o = await call<{ candidates: { rotation: Mat3 }[] }>(
        'orient',
        { in: file, out: path.join(work, 'orient-probe.stl'), protect, overhangAngle: 90 - needAngle, candidates: opts.thorough ? 120 : 60, weights: { strength: 0.3 } },
        5 * 60_000,
      ).catch(() => ({ candidates: [] }));
      for (const c of o.candidates) {
        if (rots.length >= (opts.thorough ? 7 : 5)) break;
        if (!rots.some((r) => sameRot(r, c.rotation))) rots.push(c.rotation);
      }
    }

    const candidates: SupportCandidate[] = [];
    let neededAreaMm2 = 0;
    let conflict = false;
    const base: SliceSettings = { ...DEFAULT_SLICE, supportType: opts.supportType ?? 'tree', supportAngle: needAngle };

    for (const [ri, rot] of rots.entries()) {
      const label = describe(rot);
      // 2. the model in this orientation (re-seated on the bed, centred)
      const model = path.join(work, `o${ri}.stl`);
      const t = await call<{ extents: number[]; matrix: number[][] }>('transform', { in: file, out: model, ops: [{ type: 'matrix', matrix: mat4(rot) }] });
      if (t.extents[0] > printer.bed[0] - 4 || t.extents[1] > printer.bed[1] - 4 || t.extents[2] > printer.bed[2]) {
        candidates.push(failed(`o${ri}`, label, rot, 'painted', ['does not fit the bed']));
        continue;
      }
      // protected points follow the full transform (rotation + re-seat)
      const M = t.matrix;
      const prot = protect.map((q) => ({
        ...q,
        point: [0, 1, 2].map((i) => M[i][0] * q.point[0] + M[i][1] * q.point[1] + M[i][2] * q.point[2] + M[i][3]),
      }));
      void rotateProtect;

      // 3. where support is truly needed in this orientation
      const maskPath = path.join(work, `o${ri}-mask.bin`);
      const mask = await call<{ neededAreaMm2: number; conflictAreaMm2: number; enforcedAreaMm2: number }>('supportMask', {
        path: model,
        out: maskPath,
        angleDeg: needAngle,
        protect: prot,
      });
      if (ri === 0) neededAreaMm2 = mask.neededAreaMm2;
      if (mask.conflictAreaMm2 > 0.5) conflict = true;

      const strategies: SupportCandidate['strategy'][] = mask.neededAreaMm2 < 2 ? ['none'] : ['painted', 'build-plate'];
      for (const strategy of strategies) {
        status(`Testing ${label} · ${strategy === 'painted' ? 'supports only where needed' : strategy === 'none' ? 'no supports' : 'auto supports'} (${candidates.length + 1})…`);
        const c = await evaluate(`o${ri}-${strategy}`, label, rot, strategy, model, maskPath, prot, base, printer.id, work);
        candidates.push(c);
      }
      // support fins (breakaway walls joined to the model) as another option for this orientation
      if (mask.neededAreaMm2 >= 2 && opts.fins !== false) {
        status(`Testing ${label} · support fins (${candidates.length + 1})…`);
        const finOpts = { ...DEFAULT_FINS, ...(p.fins?.options ?? {}) };
        let c = await evaluateFins(`o${ri}-fins`, label, rot, model, prot, base, printer.id, work, finOpts);
        // Auto leaves some overhang to bridge; if that prints into air, Full coverage puts walls under it
        if (c && !c.ok && c.airRed > 0 && finOpts.mode !== 'full') {
          status(`Testing ${label} · support fins, full coverage (${candidates.length + 1})…`);
          c = (await evaluateFins(`o${ri}-fins-full`, label, rot, model, prot, base, printer.id, work, { ...finOpts, mode: 'full' })) ?? c;
        }
        if (c) candidates.push(c);
      }
      // auto everywhere only if nothing in this orientation passed
      if (!candidates.some((c) => c.id.startsWith(`o${ri}-`) && c.ok) && mask.neededAreaMm2 >= 2) {
        status(`Testing ${label} · supports everywhere…`);
        candidates.push(await evaluate(`o${ri}-everywhere`, label, rot, 'everywhere', model, maskPath, prot, base, printer.id, work));
      }
    }

    // 4. choose: passing candidates by least support, then time; otherwise the least-bad
    const passing = candidates.filter((c) => c.ok).sort((a, b) => a.score - b.score);
    const best = passing[0] ?? [...candidates].filter((c) => c.timeSeconds > 0).sort((a, b) => a.score - b.score)[0];
    const plan: SupportPlan = {
      versionId: v.id,
      best: best?.id,
      candidates: candidates.sort((a, b) => Number(b.ok) - Number(a.ok) || a.score - b.score),
      neededAreaMm2,
      createdAt: Date.now(),
      summary: best
        ? passing.length
          ? `Best: ${best.orientation}, ${strategyText(best.strategy)}: ${best.supportG.toFixed(1)} g support, ${best.timeText}. ${passing.length} of ${candidates.length} options passed every check.`
          : `No option passed every check. The least-bad is ${best.orientation}, ${strategyText(best.strategy)} (${best.reasons.join('; ')}). ${
              conflict
                ? 'A protected area itself needs support in ' + (opts.allowReorient === false ? 'this orientation; allow turning the model, shrink the protected area,' : 'every orientation tried; shrink the protected area') + ' or split the model in Assembly Studio.'
                : 'Consider splitting the model in Assembly Studio.'
            }`
        : 'Nothing could be sliced.',
    };
    updateProject(projectId, { supportPlan: plan });
    emit({ type: 'project-updated', project: getProject(projectId) });
    return plan;
  } finally {
    emit({ type: 'busy', projectId, busy: false });
    // every candidate was a trial slice (often 1 GB or more in all); the plan keeps only the numbers and
    // applying it re-slices, so nothing here is needed afterwards
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** Fins for one candidate orientation, sliced and checked like every other option (null: none needed). */
async function evaluateFins(
  id: string,
  orientation: string,
  rotation: Mat3,
  model: string,
  prot: { point: number[]; normal: number[]; radiusMm: number }[],
  base: SliceSettings,
  printerId: string,
  work: string,
  options?: FinsOptions,
): Promise<SupportCandidate | null> {
  const finsPath = path.join(work, `${id}.stl`);
  let st;
  try {
    st = await makeFins(model, finsPath, options ?? DEFAULT_FINS, nozzleOf(printerId), base.layerHeight ?? 0.2, prot as any);
  } catch (e: any) {
    return failed(id, orientation, rotation, 'fins', [`support fins failed: ${String(e?.message ?? e).slice(0, 120)}`]);
  }
  if (st.empty) return null;
  const c = await evaluate(id, orientation, rotation, 'fins', model, '', prot, base, printerId, work, { finsPath }, st);
  c.finsMode = (options ?? DEFAULT_FINS).mode;
  if (st.unserved && c.ok) c.reasons.push(`${st.unserved} overhang${st.unserved === 1 ? '' : 's'} too shallow for a fin (the toolpath check passed them)`);
  return c;
}

const nozzleOf = (printerId: string) => Number(/(\d+(?:\.\d+)?) nozzle/.exec(printerId)?.[1] ?? 0.4);

function strategyText(s: SupportCandidate['strategy']) {
  return s === 'none'
    ? 'no supports'
    : s === 'fins'
      ? 'support fins'
      : s === 'painted'
        ? 'supports only where needed'
        : s === 'build-plate'
          ? 'auto supports from the plate'
          : 'auto supports everywhere';
}

function failed(id: string, orientation: string, rotation: Mat3, strategy: SupportCandidate['strategy'], reasons: string[]): SupportCandidate {
  return { id, orientation, rotation, strategy, ok: false, reasons, supportG: 0, filamentG: 0, timeSeconds: 0, timeText: '–', airRed: 0, airAmber: 0, missingRed: 0, protectedContacts: 0, supportContacts: 0, score: 1e9 };
}

async function evaluate(
  id: string,
  orientation: string,
  rotation: Mat3,
  strategy: SupportCandidate['strategy'],
  model: string,
  maskPath: string,
  prot: { point: number[]; normal: number[]; radiusMm: number }[],
  base: SliceSettings,
  printerId: string,
  work: string,
  extra: Partial<SliceSettings> = {},
  fins?: { grams: number; tines: number; protectedHits: number },
): Promise<SupportCandidate> {
  const outDir = path.join(work, id);
  fs.mkdirSync(outDir, { recursive: true });
  // blockers apply to every strategy; enforcers only matter for 'painted'
  let paintPath: string | undefined = maskPath;
  if (strategy === 'fins') paintPath = undefined; // the slicer's supports are off: nothing to block
  else if (strategy !== 'painted') {
    const m = new Uint8Array(fs.readFileSync(maskPath));
    const blocksOnly = m.map((x) => (x === 2 ? 2 : 0));
    paintPath = blocksOnly.some((x) => x === 2) ? path.join(work, `${id}-blocks.bin`) : undefined;
    if (paintPath) fs.writeFileSync(paintPath, Buffer.from(blocksOnly));
  }
  const settings: SliceSettings = { ...base, supports: strategy, ...(paintPath ? { supportPaintPath: paintPath } : {}), ...extra };
  let res: SliceResult;
  try {
    res = await call<SliceResult>('slice', { in: model, printerId, settings, outDir, bambuStudio: BAMBU_BIN, exportProject: false }, 15 * 60_000);
  } catch (e: any) {
    return failed(id, orientation, rotation, strategy, [`slice failed: ${String(e?.message ?? e).slice(0, 120)}`]);
  }
  if (!res.ok) return failed(id, orientation, rotation, strategy, ['Bambu could not slice it']);
  let rep: GcodeReport | undefined;
  try {
    rep = await call<GcodeReport>('gcodeReport', { gcode: res.gcodePath, model, modelOffset: res.modelOffset ?? [0, 0], outDir, lineWidth: 0.42, fins: extra.finsPath }, 5 * 60_000);
  } catch {
    rep = undefined;
  }
  const airRed = rep?.air.filter((i) => i.severity === 'red').length ?? 0;
  const airAmber = rep?.air.filter((i) => i.severity === 'amber').length ?? 0;
  const missingRed = rep?.missing.filter((i) => i.severity === 'red').length ?? 0;
  const protectedContacts =
    supportsOnProtected(rep, prot.map((q, i) => ({ id: String(i), point: q.point as any, normal: q.normal as any, radiusMm: q.radiusMm, label: `area ${i + 1}`, createdAt: 0 }))).length +
    (fins?.protectedHits ?? 0);
  const reasons: string[] = [];
  if (!rep) reasons.push('toolpath analysis failed');
  if (airRed) reasons.push(`${airRed} place${airRed === 1 ? '' : 's'} printed into air`);
  if (missingRed) reasons.push(`${missingRed} detail${missingRed === 1 ? '' : 's'} dropped by the slicer`);
  if (protectedContacts) reasons.push('supports touch a protected surface');
  const ok = !!rep && airRed === 0 && missingRed === 0 && protectedContacts === 0;
  // fins print as model plastic, so the slicer doesn't count them as support: use their own weight
  const supportG = fins ? fins.grams : res.supportG ?? 0;
  const contacts = fins ? fins.tines : rep?.supportContacts.length ?? 0;
  // least support first; amber droop and support marks on the model count a little; time breaks ties
  const score = supportG * 10 + airAmber * 4 + contacts * 0.01 + res.timeSeconds / 600;
  if (ok && airAmber) reasons.push(`${airAmber} minor droop spot${airAmber === 1 ? '' : 's'}`);
  return {
    id,
    orientation,
    rotation,
    strategy,
    ok,
    reasons,
    supportG,
    filamentG: res.filamentG,
    timeSeconds: res.timeSeconds,
    timeText: res.timeText,
    airRed,
    airAmber,
    missingRed,
    protectedContacts,
    supportContacts: contacts,
    score: ok ? score : score + 1e6,
  };
}

/** Apply a candidate: re-orient (new version) if needed, store its support paint, slice it for real. */
export async function applySupportPlan(projectId: string, candidateId?: string): Promise<{ version: ModelVersion; slice: SliceResult }> {
  const p = getProject(projectId);
  const plan = p.supportPlan;
  if (!plan) throw new Error('Run the support optimiser first.');
  const c = plan.candidates.find((x) => x.id === (candidateId ?? plan.best));
  if (!c) throw new Error('Unknown option');
  if (p.activeVersion !== plan.versionId) updateProject(projectId, { activeVersion: plan.versionId });
  let version = currentFile(getProject(projectId)).v;
  if (!sameRot(c.rotation, I3)) {
    const r = await meshEdit(projectId, 'transform', { ops: [{ type: 'matrix', matrix: mat4(c.rotation) }] }, `Oriented ${c.orientation} for optimal supports`);
    version = r.versions[0];
  }
  if (c.strategy === 'fins') {
    // fins for the version actually printed, with the options the search used
    await generateFins(projectId, { ...DEFAULT_FINS, ...(getProject(projectId).fins?.options ?? {}), mode: c.finsMode ?? 'auto' });
    updateProject(projectId, { supportPlan: { ...plan, appliedVersion: version.id } });
    const slice = await sliceAndAnalyze(projectId, { supports: 'fins', supportAngle: undefined });
    emit({ type: 'project-updated', project: getProject(projectId) });
    return { version, slice };
  }
  // support paint for the version actually printed (computed on its own file, so face order matches)
  const fresh = getProject(projectId);
  const vfile = versionFile(fresh, version);
  const rel = path.join('supports', `${version.id}.bin`);
  const abs = projectPath(fresh, rel);
  const cal = getCalibration((await printerFor(fresh)).id, DEFAULT_SLICE.filament);
  await call('supportMask', {
    path: vfile,
    out: abs,
    angleDeg: cal ? Math.max(10, Math.min(70, 90 - cal.maxOverhangDeg)) : 45,
    protect: activeProtect(fresh).map((r) => ({ point: r.point, normal: r.normal, radiusMm: r.radiusMm })),
  });
  if (c.strategy !== 'painted') {
    const m = new Uint8Array(fs.readFileSync(abs)).map((x) => (x === 2 ? 2 : 0));
    fs.writeFileSync(abs, Buffer.from(m));
  }
  const sp: SupportPaint = { versionId: version.id, facesPath: rel, source: 'optimizer', updatedAt: Date.now() };
  updateProject(projectId, { supportPaint: sp, supportPlan: { ...plan, appliedVersion: version.id } });
  const slice = await sliceAndAnalyze(projectId, { supports: c.strategy, supportAngle: undefined });
  emit({ type: 'project-updated', project: getProject(projectId) });
  return { version, slice };
}

/** Manual painting from the viewer: Uint8 per face 0/1/2 for the active version. */
export function saveSupportPaint(projectId: string, faces: Uint8Array): SupportPaint {
  const p = getProject(projectId);
  const vid = p.activeVersion ?? p.versions[p.versions.length - 1]?.id;
  if (!vid) throw new Error('No model');
  const n = glbFaceCount(versionFile(p, p.versions.find((x) => x.id === vid)!));
  if (faces.length !== n) throw new Error(`The support painting does not match ${vid} (${faces.length} vs ${n} faces). Reopen Manual mode and paint again.`);
  const rel = path.join('supports', `${vid}.bin`);
  fs.writeFileSync(projectPath(p, rel), Buffer.from(faces.buffer, faces.byteOffset, faces.byteLength));
  const sp: SupportPaint = { versionId: vid, facesPath: rel, source: 'manual', updatedAt: Date.now() };
  updateProject(projectId, { supportPaint: sp });
  emit({ type: 'project-updated', project: getProject(projectId) });
  return sp;
}

/** Slice settings additions for painted supports of the active version. */
export function supportPaintSettings(projectId: string, s: Partial<SliceSettings>): Partial<SliceSettings> {
  const p = getProject(projectId);
  const sp = p.supportPaint;
  if (!sp || sp.versionId !== p.activeVersion || s.supports === 'none') return {};
  const abs = path.join(p.dir, sp.facesPath);
  if (!fs.existsSync(abs)) return {};
  const v = p.versions.find((x) => x.id === sp.versionId);
  if (!v || fs.statSync(abs).size !== glbFaceCount(versionFile(p, v))) return {};
  return { supportPaintPath: abs };
}

/** Starting mask for manual painting: the needed regions (enforce) + protected (block). */
export async function suggestedSupportMask(projectId: string): Promise<ArrayBuffer> {
  const p = getProject(projectId);
  const { file } = currentFile(p);
  const out = projectPath(p, 'work', `support-suggest-${uid(4)}.bin`);
  const cal = getCalibration((await printerFor(p)).id, DEFAULT_SLICE.filament);
  await call('supportMask', {
    path: file,
    out,
    angleDeg: cal ? Math.max(10, Math.min(70, 90 - cal.maxOverhangDeg)) : 45,
    protect: activeProtect(p).map((r) => ({ point: r.point, normal: r.normal, radiusMm: r.radiusMm })),
  });
  const b = fs.readFileSync(out);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}
