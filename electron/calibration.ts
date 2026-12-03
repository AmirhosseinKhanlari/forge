import fs from 'node:fs';
import path from 'node:path';
import type { Calibration, CalibrationRun, FilamentCalibrationKind, SliceSettings } from '../shared/types.ts';
import { userDataFile } from './paths.ts';
import { call } from './worker.ts';
import { getSettings } from './settings.ts';

/**
 * Per printer + filament limits measured with calibration prints. When present they replace the
 * generic rules (support angle, minimum wall, connector clearance).
 */
const FILE = () => userDataFile('calibration.json');
const key = (printerId: string, filament: string) => `${printerId}::${filament}`;

function readAll(): Record<string, Calibration> {
  try {
    return JSON.parse(fs.readFileSync(FILE(), 'utf8'));
  } catch {
    return {};
  }
}

export function getCalibration(printerId: string, filament: string): Calibration | undefined {
  const all = readAll();
  return all[key(printerId, filament)] ?? Object.values(all).find((c) => c.printerId === printerId);
}

export function listCalibrations(): Calibration[] {
  return Object.values(readAll());
}

export function saveCalibration(c: Omit<Calibration, 'updatedAt'>): Calibration {
  const all = readAll();
  const full = { ...c, updatedAt: Date.now() };
  all[key(c.printerId, c.filament)] = full;
  fs.writeFileSync(FILE(), JSON.stringify(all, null, 2));
  return full;
}

export const CALIBRATION_KINDS = ['overhang', 'tolerance', 'minFeature', 'bridge'] as const;
export type CalibrationKind = (typeof CALIBRATION_KINDS)[number];

/** Generate a calibration test piece STL into ~/Forge/Calibration and return its path + reading guide. */
export async function calibrationModel(kind: CalibrationKind, nozzleMm = 0.4) {
  const dir = path.join(path.dirname(getSettings().projectsDir), 'Calibration');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `forge-${kind}-test.stl`);
  const res = await call<{ description: string; howToRead: string }>('calibrationModel', { kind, out, nozzleMm });
  return { path: out, description: res.description, howToRead: res.howToRead };
}

/** Generate a calibration piece and import it as its own project (used by the UI and the AI). */
export async function makeCalibrationProject(kind: CalibrationKind, printerId: string) {
  const { createProject } = await import('./store.ts');
  const { importModel } = await import('./ops.ts');
  const t = await calibrationModel(kind, Number(/(\d+(?:\.\d+)?) nozzle/.exec(printerId)?.[1] ?? 0.4));
  const names = { overhang: 'Overhang test', tolerance: 'Joint clearance test', minFeature: 'Smallest feature test', bridge: 'Bridge test' } as const;
  const p = createProject(`Calibration · ${names[kind]}`, printerId);
  await importModel(p.id, t.path, names[kind]);
  return { projectId: p.id, description: t.description, howToRead: t.howToRead };
}

// ---------------------------------------------------------------- filament calibration (flow, PA, temperature, max flow)


const FIL_NAMES: Record<FilamentCalibrationKind, string> = {
  flow1: 'Flow rate · pass 1',
  flow2: 'Flow rate · pass 2',
  pa: 'Pressure advance',
  temp: 'Temperature tower',
  maxflow: 'Max volumetric speed',
};
const GENERIC = { maxOverhangDeg: 45, minFeatureMm: 0.8, clearanceMm: 0.2, maxBridgeMm: 20 };

/** The exact record for this printer + filament (no fallback to another filament: tuning is per filament). */
export function filamentTuning(printerId: string, filament: string): Calibration | undefined {
  return readAll()[key(printerId, filament)];
}

/** Filament profile overrides from measured tuning; `skip` leaves out the value a calibration print is testing. */
export function tuningOverrides(printerId: string, s: Partial<SliceSettings>, skip?: string): Record<string, string> | null {
  if (s.filamentSlots && new Set(s.filamentSlots).size > 1) return null; // different filaments: per-filament values can't be told apart
  const c = filamentTuning(printerId, s.filamentSlots?.[0] ?? s.filament ?? 'Bambu PLA Basic');
  if (!c) return null;
  const o: Record<string, string> = {};
  if (c.flowRatio && skip !== 'flowRatio') o.filament_flow_ratio = c.flowRatio.toFixed(4);
  if (c.pressureAdvance !== undefined && skip !== 'pressureAdvance') {
    o.pressure_advance = c.pressureAdvance.toFixed(4);
    o.enable_pressure_advance = '1';
  }
  if (c.nozzleTempC && skip !== 'nozzleTempC') o.nozzle_temperature = String(Math.round(c.nozzleTempC));
  if (c.maxVolumetricSpeed && skip !== 'maxVolumetricSpeed') o.filament_max_volumetric_speed = c.maxVolumetricSpeed.toFixed(1);
  return Object.keys(o).length ? o : null;
}

/** Save measured filament values, keeping (or borrowing) the geometric limits. */
export function saveTuning(printerId: string, filament: string, patch: Partial<Pick<Calibration, 'flowRatio' | 'pressureAdvance' | 'nozzleTempC' | 'maxVolumetricSpeed'>>): Calibration {
  const prev = filamentTuning(printerId, filament) ?? getCalibration(printerId, filament);
  const base = prev ? { maxOverhangDeg: prev.maxOverhangDeg, minFeatureMm: prev.minFeatureMm, clearanceMm: prev.clearanceMm, maxBridgeMm: prev.maxBridgeMm } : GENERIC;
  const exact = filamentTuning(printerId, filament);
  return saveCalibration({ ...base, ...(exact ?? {}), ...patch, printerId, filament });
}

/** Make a filament calibration print as its own project. The project's slice uses the test's settings. */
export async function makeFilamentCalibration(
  kind: FilamentCalibrationKind,
  printerId: string,
  filament: string,
  bed: [number, number, number],
  params: Record<string, number> = {},
) {
  const { createProject, updateProject, projectPath } = await import('./store.ts');
  const { importModel } = await import('./ops.ts');
  const p = createProject(`Calibration · ${FIL_NAMES[kind]} · ${filament}`, printerId);
  const dir = projectPath(p, 'calibration', 'x');
  const out = path.join(path.dirname(dir), `${kind}.stl`);
  const out3mf = path.join(path.dirname(dir), `${kind}_input.3mf`);
  const tuned = filamentTuning(printerId, filament);
  const args: Record<string, unknown> = { kind, out, out3mf, bed, printerId, filament, ...params };
  if (kind === 'flow2' && tuned?.flowRatio) args.baseRatio = tuned.flowRatio;
  if (kind === 'flow1' && tuned?.flowRatio && params.baseRatio === undefined) args.baseRatio = tuned.flowRatio;
  const r = await call<any>('calibrationPlate', args, 5 * 60_000);
  const run: CalibrationRun = {
    kind,
    printerId,
    filament,
    settings: { ...r.settings, filament },
    prebuilt3mf: r.prebuilt3mf,
    table: r.table,
    key: r.key,
    unit: r.unit,
    description: r.description,
    howToRead: r.howToRead,
    createdAt: Date.now(),
  };
  updateProject(p.id, { calibrationRun: run });
  await importModel(p.id, r.path, FIL_NAMES[kind]);
  return { projectId: p.id, run };
}

/**
 * Turn what the user read off the print into a value and save it.
 * pick: { block } (flow blocks by their printed number, temperature blocks counted from the bottom)
 *    or { heightMm } (pressure advance, max flow), or { value } to enter the number directly.
 */
export function finishFilamentCalibration(run: CalibrationRun, pick: { block?: number; heightMm?: number; value?: number }): { saved: Calibration; value: number; text: string } {
  let value: number | undefined = pick.value;
  if (value === undefined && pick.block !== undefined) value = run.table.find((t) => t.block === pick.block)?.value;
  if (value === undefined && pick.heightMm !== undefined) {
    const rows = run.table.filter((t) => t.heightMm !== undefined).sort((a, b) => a.heightMm! - b.heightMm!);
    const h = pick.heightMm;
    if (run.kind === 'pa' && rows.length > 1) {
      // linear in height: interpolate between the millimetre steps
      const lo = [...rows].reverse().find((r) => r.heightMm! <= h) ?? rows[0];
      const hi = rows.find((r) => r.heightMm! > h) ?? rows[rows.length - 1];
      value = hi.heightMm === lo.heightMm ? lo.value : lo.value + ((hi.value - lo.value) * (h - lo.heightMm!)) / (hi.heightMm! - lo.heightMm!);
    } else value = ([...rows].reverse().find((r) => r.heightMm! <= h) ?? rows[0])?.value;
  }
  if (value === undefined || !Number.isFinite(value)) throw new Error('That block or height is not on this test. Check the number printed on the block, or the height in mm.');
  if (run.key === 'maxVolumetricSpeed' && pick.value === undefined) value = Math.round(value * 0.9 * 10) / 10; // 10 % safety margin
  const round = run.key === 'nozzleTempC' ? Math.round(value) : Math.round(value * 10000) / 10000;
  const saved = saveTuning(run.printerId, run.filament, { [run.key]: round });
  const label = { flowRatio: 'Flow ratio', pressureAdvance: 'Pressure advance K', nozzleTempC: 'Nozzle temperature', maxVolumetricSpeed: 'Max volumetric speed' }[run.key];
  return { saved, value: round, text: `${label} for ${run.filament}: ${round}${run.unit ? ` ${run.unit}` : ''}. Every slice with this filament on this printer now uses it.` };
}
