import fs from 'node:fs';
import path from 'node:path';
import type {
  Calibration,
  GcodeReport,
  Issue,
  PrintAnalysis,
  ProtectRegion,
  ReadinessCheck,
  ReadinessReport,
  SliceResult,
  SliceSettings,
  StabilityResult,
  ThicknessResult,
} from '../shared/types.ts';
import { call } from './worker.ts';
import { getProject, projectPath, uid, updateProject } from './store.ts';
import { humidityAdvice } from './inventory.ts';
import { getStatus as getPrinterStatus } from './printer.ts';
import { describeSliceFixes } from '../shared/sliceFixes.ts';
import { activeProtect, analyze, currentFile, DEFAULT_SLICE, lastSliceFor, meshEdit, printerFor, slice } from './ops.ts';
import { getCalibration } from './calibration.ts';
import { emit } from './events.ts';
import { costOf, paintSettings, stockFor, strength } from './studio.ts';
import { supportPaintSettings } from './supports.ts';
import type { StringingResult } from '../shared/types.ts';
import { rejectFix, scoreChecks } from './readinessScore.ts';

/**
 * Print readiness: every check Forge can run on the model and on the real slice, folded into one
 * score with a fix for each problem. "Make printable" applies the fixes automatically.
 */

const NOZZLE = (printerId: string) => Number(/(\d+(?:\.\d+)?) nozzle/.exec(printerId)?.[1] ?? 0.4);

export async function thickness(projectId: string, versionId?: string): Promise<ThicknessResult> {
  const p = getProject(projectId);
  const { v, file } = currentFile(p, versionId);
  const printer = await printerFor(p);
  const out = projectPath(p, 'work', `thickness-${v.id}.bin`);
  return call<ThicknessResult>('thickness', { path: file, nozzleMm: NOZZLE(printer.id), out });
}

export async function stability(projectId: string): Promise<StabilityResult> {
  const p = getProject(projectId);
  const { file } = currentFile(p);
  const printer = await printerFor(p);
  return call<StabilityResult>('stability', { path: file, bed: printer.bed });
}

/** Analyse the sliced G-code (missing geometry, printing into air, tiny layers, support contacts). */
export async function analyzeSlice(projectId: string, res: SliceResult): Promise<GcodeReport | undefined> {
  if (!res.ok || !res.gcodePath) return undefined;
  const p = getProject(projectId);
  const { file } = currentFile(p);
  const printer = await printerFor(p);
  const outDir = path.dirname(res.gcodePath);
  try {
    return await call<GcodeReport>(
      'gcodeReport',
      { gcode: res.gcodePath, model: file, modelOffset: res.modelOffset ?? [0, 0], outDir, lineWidth: NOZZLE(printer.id) * 1.05, nozzleMm: NOZZLE(printer.id), fins: res.settings?.finsPath },
      5 * 60_000,
    );
  } catch {
    return undefined;
  }
}

/** Slice and analyse in one go; the report is attached to the slice result and persisted. */
export async function sliceAndAnalyze(projectId: string, settings: Partial<SliceSettings> = {}): Promise<SliceResult> {
  const res = await slice(projectId, withCalibration(projectId, { ...paintSettings(projectId), ...supportPaintSettings(projectId, settings), ...settings }));
  if (res.ok) res.cost = costOf(res);
  // a calibration plate is Bambu's own test geometry laid out by Forge: nothing to check against the model
  if (getProject(projectId).calibrationRun) return res;
  emit({ type: 'busy', projectId, busy: true, label: 'Checking the toolpaths…' });
  try {
    res.report = await analyzeSlice(projectId, res);
    res.stringing = await stringingFor(projectId, res);
  } finally {
    emit({ type: 'busy', projectId, busy: false });
  }
  const p = getProject(projectId);
  const last = path.join(p.dir, 'slices', 'last.json');
  try {
    const saved = JSON.parse(fs.readFileSync(last, 'utf8'));
    fs.writeFileSync(last, JSON.stringify({ ...saved, report: res.report, stringing: res.stringing, cost: res.cost }, null, 1));
  } catch {
    /* slice() writes it; ignore */
  }
  return res;
}

/** Stringing risk from the sliced G-code: how often the nozzle crosses open air, and where. */
export async function stringingFor(projectId: string, res: SliceResult): Promise<StringingResult | undefined> {
  if (!res.ok || !res.gcodePath) return undefined;
  const p = getProject(projectId);
  const { file } = currentFile(p);
  try {
    return await call<StringingResult>('stringingReport', { gcode: res.gcodePath, model: file, modelOffset: res.modelOffset ?? [0, 0] }, 3 * 60_000);
  } catch {
    return undefined;
  }
}

/** Slice settings that fight stringing: cooler nozzle, avoid crossing walls, wipe, a touch more retraction. */
export function antiStringingSettings(r: StringingResult | undefined, base: Partial<SliceSettings> = {}): Partial<SliceSettings> {
  const t = r?.nozzleTempC ?? 220;
  const cooler = String(Math.max(195, t - 10));
  return {
    ...base,
    overrides: { ...(base.overrides ?? {}), reduce_crossing_wall: '1' },
    filamentOverrides: {
      ...(base.filamentOverrides ?? {}),
      nozzle_temperature: cooler,
      nozzle_temperature_initial_layer: String(Math.max(200, t - 5)),
      filament_retraction_length: '1',
      filament_wipe: '1',
    },
  };
}

/** Merge slicer settings, combining the raw override maps instead of replacing them. */
export function mergeSlice(a: Partial<SliceSettings> = {}, b: Partial<SliceSettings> = {}): Partial<SliceSettings> {
  const out: Partial<SliceSettings> = { ...a, ...b };
  for (const k of ['overrides', 'filamentOverrides', 'machineOverrides'] as const) {
    if (a[k] || b[k]) (out as any)[k] = { ...((a as any)[k] ?? {}), ...((b as any)[k] ?? {}) };
  }
  return out;
}

/** Arachne walls keep features down to ~0.1 mm that the classic generator drops (Bambu's default is classic). */
// Bambu's own Arachne defaults (min feature 25%, min wall 85%); 0% values can make Arachne emit huge
// line widths on organic models (BambuStudio issue #9731), so they are left alone.
export const KEEP_THIN_DETAILS: Partial<SliceSettings> = { overrides: { wall_generator: 'arachne' } };

function withCalibration(projectId: string, s: Partial<SliceSettings>): Partial<SliceSettings> {
  const p = getProject(projectId);
  const cal = getCalibration(p.printerId ?? '', s.filament ?? DEFAULT_SLICE.filament);
  if (!cal || s.supportAngle !== undefined) return s;
  // Bambu's support threshold is measured from horizontal; calibration tells us what prints cleanly.
  return { ...s, supportAngle: Math.max(10, Math.min(60, 90 - cal.maxOverhangDeg)) };
}

function near(a: number[], b: number[], r: number) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) <= r;
}

export function supportsOnProtected(report: GcodeReport | undefined, protect: ProtectRegion[]): Issue[] {
  if (!report || !protect.length) return [];
  const issues: Issue[] = [];
  for (const r of protect) {
    const hits = report.supportContacts.filter((c) => near(c, r.point, r.radiusMm + 1));
    if (hits.length)
      issues.push({
        kind: 'support-on-protected',
        severity: 'red',
        at: r.point,
        message: `${hits.length} support contact${hits.length === 1 ? '' : 's'} on protected "${r.label}"`,
      });
  }
  return issues;
}

function check(id: string, label: string, status: ReadinessCheck['status'], detail: string, extra: Partial<ReadinessCheck> = {}): ReadinessCheck {
  return { id, label, status, detail, ...extra };
}

export interface ReadinessOptions {
  slice?: boolean; // run a real slice too (default true)
  settings?: Partial<SliceSettings>;
}

export async function readiness(projectId: string, opts: ReadinessOptions = {}): Promise<ReadinessReport> {
  const p = getProject(projectId);
  const { v } = currentFile(p);
  const printer = await printerFor(p);
  const nozzle = NOZZLE(printer.id);
  const cal: Calibration | undefined = getCalibration(printer.id, opts.settings?.filament ?? DEFAULT_SLICE.filament);
  const minWall = cal?.minFeatureMm ?? nozzle * 2;
  const checks: ReadinessCheck[] = [];
  emit({ type: 'busy', projectId, busy: true, label: 'Checking printability…' });
  try {
    const [a, th, st] = await Promise.all([
      analyze(projectId) as Promise<PrintAnalysis>,
      thickness(projectId).catch(() => undefined),
      stability(projectId).catch(() => undefined),
    ]);

    // 1 mesh integrity
    if (!a.watertight || a.holes > 0)
      checks.push(check('mesh', 'Solid, closed mesh', 'fail', `Not watertight (${a.holes} holes). Slicers may skip or fill parts unpredictably.`, { fix: { action: 'repair', label: 'Repair' } }));
    else checks.push(check('mesh', 'Solid, closed mesh', 'pass', 'Watertight with no holes.'));

    // 2 fits bed
    if (!a.fitsBed)
      checks.push(
        check('bed', 'Fits the printer', 'fail', `${a.extents.map((x) => x.toFixed(0)).join(' × ')} mm does not fit ${printer.bed.join(' × ')} mm.`, {
          fix: { action: 'bedSplit', label: 'Split into parts that fit' },
        }),
      );
    else checks.push(check('bed', 'Fits the printer', 'pass', `${a.extents.map((x) => x.toFixed(0)).join(' × ')} mm on a ${printer.bed[0]} mm bed.`));

    // 3 debris / extra bodies
    if (a.bodies > 1)
      checks.push(check('bodies', 'One piece, no loose bits', 'warn', `${a.bodies} separate bodies. Small floating bits print as spaghetti.`, { fix: { action: 'cleanup', label: 'Clean up' } }));
    else checks.push(check('bodies', 'One piece, no loose bits', 'pass', 'Single body.'));

    // 4 bed contact
    if (a.bedContactMm2 < 50)
      checks.push(
        check('contact', 'Grips the bed', a.bedContactMm2 < 15 ? 'fail' : 'warn', `Only ${a.bedContactMm2.toFixed(0)} mm² touches the bed; it can pop off mid-print.`, {
          fix: { action: 'cleanup', label: 'Flatten the base', args: { flattenBaseMm: 'auto' } },
        }),
      );
    else checks.push(check('contact', 'Grips the bed', 'pass', `${a.bedContactMm2.toFixed(0)} mm² of bed contact.`));

    // 5 thin walls
    if (th) {
      // Judged by how much of the surface is thin, not by the single thinnest point: every organic mesh
      // has a near-zero tip somewhere. Meshy's repair likewise thickens only when > 5% of the surface is thin.
      const under = th.underLinePct ?? 0;
      const status: ReadinessCheck['status'] = under > 5 ? 'fail' : th.thinPct > 5 || under > 1 ? 'warn' : 'pass';
      const thin = status !== 'pass';
      checks.push(
        check(
          'thin',
          'Walls thick enough',
          status,
          thin
            ? `${th.thinPct.toFixed(1)}% of the surface is thinner than ${minWall.toFixed(1)} mm and ${under.toFixed(1)}% thinner than one ${nozzle} mm line; those parts may come out fragile or lose detail.`
            : `Walls are fine: ${th.thinPct.toFixed(1)}% of the surface is under ${minWall.toFixed(1)} mm (only tips and edges).`,
          thin
            ? {
                fix: { action: 'thicken', label: `Thicken to ${Math.max(minWall, 1.2).toFixed(1)} mm`, args: { minMm: Math.max(minWall, 1.2) } },
                issues: th.thinRegions.map((r) => ({ kind: 'thin', severity: r.minMm < nozzle ? 'red' : 'amber', at: r.at, sizeMm: r.minMm, message: `${r.minMm.toFixed(2)} mm thin` })),
              }
            : {},
        ),
      );
    }

    // 6 overhangs / floating regions
    const islands = a.floatingIslands.length;
    checks.push(
      check(
        'overhang',
        'Overhangs and floating regions',
        islands > 0 || a.overhangAreaPct > 15 ? 'warn' : 'pass',
        islands > 0
          ? `${islands} spot${islands === 1 ? '' : 's'} start in mid-air and ${a.overhangAreaPct.toFixed(0)}% of the surface overhangs. Needs supports or a better orientation.`
          : `${a.overhangAreaPct.toFixed(0)}% overhang, no floating regions.`,
        islands > 0 || a.overhangAreaPct > 15
          ? {
              fix: { action: 'orient', label: 'Find a better orientation' },
              issues: a.floatingIslands.map((i) => ({ kind: 'overhang', severity: 'amber', at: [i.xy[0], i.xy[1], i.z], message: `starts in mid-air (${i.areaMm2.toFixed(1)} mm²)` })),
            }
          : {},
      ),
    );

    // 7 stability
    if (st) {
      const bad = st.tipRisk === 'high' || st.wobbleRisk === 'high';
      checks.push(
        check(
          'stability',
          'Stays put while printing',
          bad ? 'warn' : 'pass',
          bad ? `Tip-over risk ${st.tipRisk}, wobble risk ${st.wobbleRisk}. ${st.recommendations[0] ?? ''}` : `Stable (centre of mass ${st.comMarginMm.toFixed(0)} mm inside the base).`,
          bad ? { fix: { action: 'slice', label: 'Slice with a brim', args: { brim: 'outer' } } } : {},
        ),
      );
    }

    // 7b strength of thin parts in this orientation
    const sr = await strength(projectId).catch(() => undefined);
    if (sr) {
      const red = sr.fragile.filter((i) => i.severity === 'red');
      checks.push(
        check(
          'strength',
          'Thin parts strong enough',
          red.length ? 'warn' : 'pass',
          sr.fragile.length
            ? `${sr.fragile.length} thin part${sr.fragile.length === 1 ? '' : 's'} run${sr.fragile.length === 1 ? 's' : ''} along the layers and may snap (strength ${sr.score}/100).`
            : `No fragile thin parts in this orientation (strength ${sr.score}/100).`,
          sr.fragile.length ? { issues: sr.fragile, fix: { action: 'orient', label: 'Orient for strength', args: { weights: { strength: 0.7 } } } } : {},
        ),
      );
    }

    // 8–12 real slice
    let sliced: SliceResult | undefined;
    if (opts.slice !== false) {
      const settings = mergeSlice(p.sliceFixes, opts.settings);
      if (st && (st.tipRisk === 'high' || st.wobbleRisk === 'high') && !settings.brim) settings.brim = 'outer';
      sliced = await sliceAndAnalyze(projectId, settings);
      if (!sliced.ok)
        checks.push(check('slice', 'Slices in Bambu Studio', 'fail', sliced.warnings.join(' ') || 'Bambu Studio could not slice it.'));
      else if (sliced.projectCheck && !sliced.projectCheck.ok)
        // fail loudly: the saved project would silently revert to the stock preset when opened
        checks.push(
          check('slice', 'Slices in Bambu Studio', 'fail', `The G-code is fine, but the saved project file would not keep Forge's settings in Bambu Studio: ${sliced.projectCheck.problems.slice(0, 4).join('; ')}.`),
        );
      else {
        checks.push(
          check(
            'slice',
            'Slices in Bambu Studio',
            sliced.warnings.length ? 'warn' : 'pass',
            sliced.warnings.length ? sliced.warnings.join(' ') : `${sliced.timeText}, ${sliced.filamentG.toFixed(1)} g${sliced.supportG ? ` (${sliced.supportG.toFixed(1)} g support)` : ''}.`,
          ),
        );
        const stock = stockFor(sliced.settings.filament);
        if (stock !== undefined)
          checks.push(
            check(
              'filament',
              'Enough filament',
              stock < sliced.filamentG * 1.05 ? 'fail' : stock < sliced.filamentG * 1.3 ? 'warn' : 'pass',
              `Needs ${sliced.filamentG.toFixed(0)} g of ${sliced.settings.filament}; you have ${stock.toFixed(0)} g.`,
            ),
          );
        // damp filament: the AMS humidity (percent, when the AMS reports it) against what each material tolerates
        const wet = humidityAdvice(getPrinterStatus().ams, sliced.settings.filamentSlots ?? [sliced.settings.filament]);
        if (wet) checks.push(check('humidity', 'Filament is dry', wet.level, wet.text));
        const r = sliced.report;
        if (r) {
          const missRed = r.missing.filter((i) => i.severity === 'red');
          checks.push(
            check(
              'missing',
              'Nothing dropped by the slicer',
              missRed.length ? 'fail' : r.missing.length ? 'warn' : 'pass',
              r.missing.length
                ? `${r.missing.length} place${r.missing.length === 1 ? '' : 's'} of the model are not in the toolpaths (too thin or too small to print).`
                : 'Every part of the model is in the toolpaths.',
              r.missing.length
                ? {
                    issues: r.missing,
                    fix:
                      sliced.settings.overrides?.wall_generator === 'arachne'
                        ? { action: 'thicken', label: 'Thicken thin features', args: { minMm: Math.max(minWall, 1.2) } }
                        : { action: 'slice', label: 'Keep thin details (Arachne walls)', args: KEEP_THIN_DETAILS },
                  }
                : {},
            ),
          );
          const airRed = r.air.filter((i) => i.severity === 'red');
          checks.push(
            check(
              'air',
              'No printing into thin air',
              airRed.length ? 'fail' : r.air.length ? 'warn' : 'pass',
              r.air.length ? `${r.air.length} spot${r.air.length === 1 ? '' : 's'} where plastic is laid on nothing (droops, spaghetti).` : 'Every line has something underneath.',
              r.air.length
                ? { issues: r.air, fix: sliced.settings.supports === 'everywhere' ? { action: 'orient', label: 'Find a better orientation' } : { action: 'slice', label: 'Add supports everywhere', args: { supports: 'everywhere' } } }
                : {},
            ),
          );
          // Bambu already slows layers to its own minimum (~4 s); only layers still faster than that overheat.
          const hot = r.smallLayers.filter((l) => l.seconds < 4.5);
          checks.push(
            check(
              'cooling',
              'Small layers cool in time',
              hot.length > 3 ? 'warn' : 'pass',
              hot.length > 3
                ? `${hot.length} layers print in under 4.5 s (shortest ${Math.min(...hot.map((l) => l.seconds)).toFixed(1)} s); small tips can melt and sag.`
                : 'Layer times are long enough to cool.',
              hot.length > 3
                ? {
                    issues: hot.slice(0, 6).map((l) => ({ kind: 'small-layer', severity: 'amber', at: [0, 0, l.z], z: l.z, message: `${l.seconds.toFixed(1)} s layer` })),
                    fix: { action: 'slice', label: 'Slice with slower small layers', args: { overrides: { slow_down_layer_time: '8', slow_down_min_speed: '10' } } },
                  }
                : {},
            ),
          );
          const sr = sliced.stringing;
          if (sr) {
            const tuned = !!sliced.settings.filamentOverrides?.nozzle_temperature;
            checks.push(
              check(
                'stringing',
                'No stringing (spider webs)',
                sr.risk === 'low' || tuned ? 'pass' : 'warn', // a settings/filament matter, never a model blocker
                sr.risk === 'low'
                  ? `Low risk: ${sr.airTravels} short hops over air.`
                  : `${sr.risk === 'high' ? 'High' : 'Some'} risk: the nozzle crosses open air ${sr.airTravels.toLocaleString()} times (${(sr.airTravelMm / 1000).toFixed(1)} m), at ${sr.nozzleTempC ?? '?'} °C.${tuned ? ' Anti-stringing settings are already on; dry the filament if strings remain.' : ''} Damp filament makes it much worse.`,
                sr.risk !== 'low'
                  ? {
                      issues: sr.hotspots,
                      fix: tuned ? undefined : { action: 'stringing', label: 'Re-slice with anti-stringing settings' },
                    }
                  : {},
              ),
            );
          }
          const prot = supportsOnProtected(r, activeProtect(p));
          // support fins print as part of the model, so the toolpath check can't see where their tines
          // touch: use the fins' own contact check
          const finHits = sliced.settings?.supports === 'fins' && p.fins && p.fins.versionId === p.activeVersion ? p.fins.stats.protectedHits : 0;
          if (finHits)
            prot.push({ kind: 'support-on-protected', severity: 'red', at: activeProtect(p)[0].point, message: `Support fins touch ${finHits} protected area${finHits === 1 ? '' : 's'}` });
          if (activeProtect(p).length)
            checks.push(
              check(
                'protect',
                'Protected surfaces stay clean',
                prot.length ? 'fail' : 'pass',
                prot.length ? prot.map((i) => i.message).join('; ') + '.' : `No supports touch ${activeProtect(p).length} protected area${activeProtect(p).length === 1 ? '' : 's'}.`,
                prot.length ? { issues: prot, fix: { action: 'orient', label: 'Re-orient to keep supports off' } } : {},
              ),
            );
        }
      }
    }

    if (opts.slice === false)
      checks.push(
        check('slice', 'Slices in Bambu Studio', 'skip', 'Quick check only: not sliced, so dropped geometry, printing into air and cooling were not tested. Run a full check before printing.', {
          fix: { action: 'slice', label: 'Slice and check' },
        }),
      );
    // Once Bambu has sliced it, the slice is the authority: overhang statistics, a brim-fixed wobble and
    // small mesh holes the slicer repaired are notes, not problems.
    if (sliced?.ok) {
      const airOk = !checks.some((c) => c.id === 'air' && c.status === 'fail');
      for (const c of checks) {
        if (c.id === 'overhang' && c.status === 'warn' && airOk) {
          c.status = 'pass';
          c.detail += ' The slice shows supports carry them.';
        }
        // the mesh only touches the plate a little, but supports and brim can anchor it: trust the first layer
        const anchor = sliced.report?.firstLayerAreaMm2 ?? 0;
        if (c.id === 'contact' && c.status !== 'pass' && anchor >= 60) {
          c.status = anchor >= 150 ? 'pass' : 'warn';
          c.detail += ` The sliced first layer covers ${anchor.toFixed(0)} mm² with supports${sliced.settings.brim ? ' and brim' : ''}, which ${anchor >= 150 ? 'holds it down' : 'helps but is still small'}.`;
          if (c.status === 'pass') delete c.fix;
        }
        if (c.id === 'stability' && c.status === 'warn' && sliced.settings.brim) {
          c.status = 'pass';
          c.detail = `A brim was added for grip. ${c.detail}`;
        }
        if (c.id === 'mesh' && c.status === 'fail' && !checks.some((x) => x.id === 'missing' && x.status === 'fail')) {
          c.status = 'warn';
          c.detail += ' Bambu Studio closed them when slicing and nothing was lost.';
        }
      }
    }
    const { score, verdict } = scoreChecks(checks, opts.slice !== false);
    const report: ReadinessReport = { versionId: v.id, score, verdict, checks, slice: sliced, createdAt: Date.now() };
    const fresh = getProject(projectId);
    updateProject(projectId, { readiness: { ...(fresh.readiness ?? {}), [v.id]: report } });
    emit({ type: 'project-updated', project: getProject(projectId) });
    return report;
  } finally {
    emit({ type: 'busy', projectId, busy: false });
  }
}

/** Apply one readiness fix. Returns a short description of what changed. */
const MESH_FIXES = new Set(['repair', 'cleanup', 'thicken']);

export async function applyFix(projectId: string, action: string, args: Record<string, unknown> = {}): Promise<string> {
  if (!MESH_FIXES.has(action)) return applyFixRaw(projectId, action, args);
  const before = getProject(projectId);
  const parent = before.versions.find((v) => v.id === before.activeVersion);
  const msg = await applyFixRaw(projectId, action, args);
  const after = getProject(projectId);
  const made = after.versions.find((v) => v.id === after.activeVersion);
  if (parent?.stats && made?.stats && made.id !== parent.id) {
    const why = rejectFix(action, parent.stats, made.stats);
    if (why) {
      // keep the user's model: switch back and mark the rejected version
      updateProject(projectId, {
        activeVersion: parent.id,
        versions: after.versions.map((v) => (v.id === made.id ? { ...v, label: `${v.label} (rejected)` } : v)),
      });
      throw new Error(`The ${action} fix was undone because ${why}. Your model is unchanged (still ${parent.id}).`);
    }
  }
  return msg;
}

async function applyFixRaw(projectId: string, action: string, args: Record<string, unknown> = {}): Promise<string> {
  const p = getProject(projectId);
  const printer = await printerFor(p);
  const label = (s: string) => s;
  switch (action) {
    case 'repair':
      await meshEdit(projectId, 'repair', { keepLargest: false }, label('Repaired mesh'));
      return 'Repaired the mesh.';
    case 'cleanup':
      await meshEdit(projectId, 'cleanup', { flattenBaseMm: 'auto', ...args }, label('Cleaned up (debris, base)'));
      return 'Removed loose bits and flattened the base.';
    case 'thicken': {
      const { result: r } = await meshEdit(projectId, 'thicken', { minMm: 1.2, nozzleMm: NOZZLE(printer.id), ...args }, label(`Thickened to ${args.minMm ?? 1.2} mm`));
      return `Thickened to ${args.minMm ?? 1.2} mm: thin area ${Math.round(r?.thinAreaBeforeMm2 ?? 0)} → ${Math.round(r?.thinAreaAfterMm2 ?? 0)} mm² (new version).`;
    }
    case 'orient':
      await meshEdit(projectId, 'orient', { overhangAngle: 45, ...args }, label('Re-oriented'));
      return 'Re-oriented for fewer overhangs.';
    case 'slice': {
      // Saved on the project so every later check and slice keeps it (the re-check used to slice with
      // defaults again, silently undoing the fix).
      const next = mergeSlice(p.sliceFixes, args as Partial<SliceSettings>);
      updateProject(projectId, { sliceFixes: next });
      return `Slicer settings now include ${describeSliceFixes(args as Partial<SliceSettings>).join(', ') || 'the suggested change'}. Re-checking with them…`;
    }
    case 'stringing': {
      const last = lastSliceFor(projectId);
      const next = antiStringingSettings(last?.stringing, p.sliceFixes ?? {});
      updateProject(projectId, { sliceFixes: next });
      return `Anti-stringing on: ${next.filamentOverrides?.nozzle_temperature} °C, no crossing walls, wipe and 1 mm retraction (stringing score was ${last?.stringing?.score ?? '?'}). Re-checking… If strings remain, dry the filament.`;
    }
    case 'resetSlice':
      updateProject(projectId, { sliceFixes: undefined });
      return 'Slicer fixes cleared. Press Check to re-slice with the defaults.';
    case 'bedSplit':
      return 'Open Assembly Studio and use "Split to fit the bed".';
    default:
      throw new Error(`Unknown fix ${action}`);
  }
}

/** One-click pipeline: clean, repair, thicken, orient, slice, verify. Every step is a new version. */
export async function makePrintable(projectId: string, settings: Partial<SliceSettings> = {}): Promise<{ steps: string[]; report: ReadinessReport }> {
  const steps: string[] = [];
  const start = getProject(projectId);
  const startVersion = start.activeVersion;
  const startFixes = start.sliceFixes;
  // A full check first, so the result can be compared and nothing is kept that made things worse.
  const base = await readiness(projectId, { slice: true, settings });
  const status = (id: string) => base.checks.find((c) => c.id === id)?.status;
  emit({ type: 'busy', projectId, busy: true, label: 'Making it printable…' });
  // Like Meshy's analyze → repair: fix what fails, leave warnings for the user to judge. Every mesh fix
  // is verified against its parent and undone if it reshapes the model (applyFix). The model is never
  // re-oriented automatically: turning a figurine upside down is a choice for the user.
  const attempt = async (action: string, args: Record<string, unknown> = {}) => {
    try {
      steps.push(await applyFix(projectId, action, args));
    } catch (e: any) {
      steps.push(`Skipped ${action}: ${String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`);
    }
  };
  try {
    const contactFails = status('contact') === 'fail';
    // flatten the base only when grip really fails; otherwise just drop loose debris
    if (contactFails || status('bodies') === 'warn') await attempt('cleanup', { flattenBaseMm: contactFails ? 'auto' : 0 });
    if (status('mesh') === 'fail') await attempt('repair');
    const thin = base.checks.find((c) => c.id === 'thin');
    if (thin?.status === 'fail') await attempt('thicken', thin.fix?.args ?? {});
  } finally {
    emit({ type: 'busy', projectId, busy: false });
  }
  let report = getProject(projectId).activeVersion === startVersion ? base : await readiness(projectId, { slice: true, settings });
  // second round: fix what the slice found (each fix is saved on the project, then one re-check)
  const second: string[] = [];
  const air = report.checks.find((c) => c.id === 'air');
  if (air?.status === 'fail' && (report.slice?.settings.supports ?? 'build-plate') !== 'everywhere') {
    await applyFix(projectId, 'slice', { supports: 'everywhere' });
    second.push('supports everywhere');
  }
  const missing = report.checks.find((c) => c.id === 'missing');
  if (missing?.status === 'fail' && report.slice?.settings.overrides?.wall_generator !== 'arachne') {
    await applyFix(projectId, 'slice', KEEP_THIN_DETAILS as Record<string, unknown>);
    second.push('Arachne walls to keep thin details');
  }
  if (second.length) {
    steps.push(`The slice still had problems; re-sliced with ${second.join(' and ')}.`);
    report = await readiness(projectId, { slice: true, settings });
  }
  // Keep the result only if it is really better; otherwise put model and slicer settings back.
  if (report.score <= base.score && (getProject(projectId).activeVersion !== startVersion || second.length)) {
    updateProject(projectId, { activeVersion: startVersion, sliceFixes: startFixes });
    steps.push(`That didn't improve the result (${base.score} → ${report.score}), so your model and slicer settings are back as they were.`);
    report = base;
  } else if (report.score > base.score) {
    steps.push(`Readiness ${base.score} → ${report.score}.`);
  } else if (!steps.length) {
    steps.push('Nothing needed fixing automatically; the remaining notes are for you to judge.');
  }
  return { steps, report };
}

/** Slice only a horizontal band of the model as a quick test print. */
export async function testBand(projectId: string, zFrom: number, zTo: number, settings: Partial<SliceSettings> = {}): Promise<SliceResult & { bandFile: string }> {
  const p = getProject(projectId);
  const { v, file } = currentFile(p);
  const out = projectPath(p, 'exports', `test-band-${v.id}-${zFrom.toFixed(0)}-${zTo.toFixed(0)}-${uid(4)}.stl`);
  await call('band', { in: file, out, zFrom, zTo });
  const printer = await printerFor(p);
  const outDir = projectPath(p, 'slices', `test-${v.id}-${Date.now()}`, 'x');
  const res = await call<SliceResult>(
    'slice',
    { in: out, printerId: printer.id, settings: { ...DEFAULT_SLICE, ...settings }, outDir: path.dirname(outDir), exportProject: true },
    20 * 60_000,
  );
  return { ...res, bandFile: out, testBand: true };
}

/** The riskiest Z band (around the most severe issue of the last report), ~20 mm tall. */
export function riskiestBand(report: ReadinessReport | undefined, height: number): [number, number] {
  const issues = (report?.checks ?? []).flatMap((c) => c.issues ?? []);
  const red = issues.find((i) => i.severity === 'red') ?? issues[0];
  const z = red ? red.at[2] : height * 0.6;
  const lo = Math.max(0, z - 10);
  return [lo, Math.min(height, lo + 20)];
}
