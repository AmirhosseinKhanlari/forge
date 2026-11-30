import fs from 'node:fs';
import path from 'node:path';
import type { Calibration } from '../shared/types.ts';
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
