import fs from 'node:fs';
import path from 'node:path';
import type { Assembly, AssemblyPart, ConnectorSpec, CutPlane, MeshStats, SeamSuggestion, SliceSettings } from '../shared/types.ts';
import { call } from './worker.ts';
import { getProject, uid, updateProject } from './store.ts';
import { currentFile, DEFAULT_SLICE, printerFor } from './ops.ts';
import { getCalibration } from './calibration.ts';
import { BAMBU_BIN, BAMBU_RESOURCES } from './paths.ts';
import { emit } from './events.ts';

/** Assembly Studio: split a model into printable parts with joints, preview the assembly, plate and slice all parts. */

export const DEFAULT_CONNECTOR: ConnectorSpec = { type: 'dowel', diameterMm: 5, lengthMm: 14, clearanceMm: 0.2, count: 'auto', magnetHeightMm: 3, screw: 'M3' };

export async function seams(projectId: string, axes: 'auto' | 'z' = 'auto'): Promise<SeamSuggestion[]> {
  const p = getProject(projectId);
  const { file } = currentFile(p);
  return call<SeamSuggestion[]>('seams', { path: file, count: 8, axes });
}

export async function bedSplitCuts(projectId: string): Promise<{ cuts: CutPlane[]; reason: string }> {
  const p = getProject(projectId);
  const { file } = currentFile(p);
  const printer = await printerFor(p);
  return call('bedSplit', { in: file, bed: printer.bed, margin: 5 });
}

export async function createAssembly(projectId: string, cuts: CutPlane[], connector: Partial<ConnectorSpec> = {}, name?: string): Promise<Assembly> {
  if (!cuts.length) throw new Error('Add at least one cut.');
  const p = getProject(projectId);
  const { v, file } = currentFile(p);
  const printer = await printerFor(p);
  const cal = getCalibration(printer.id, DEFAULT_SLICE.filament);
  const spec: ConnectorSpec = { ...DEFAULT_CONNECTOR, ...(cal ? { clearanceMm: Math.max(0.1, cal.clearanceMm) } : {}), ...connector };
  const id = uid(6);
  const dir = path.join(p.dir, 'assemblies', id);
  fs.mkdirSync(dir, { recursive: true });
  emit({ type: 'busy', projectId, busy: true, label: `Splitting into parts (${spec.type} joints)…` });
  try {
    const res = await call<{ parts: any[]; connectors: any[]; warnings: string[] }>(
      'split',
      { in: file, outDir: dir, cuts, connector: spec, label: true, layFlat: true, bed: printer.bed, explodeMm: 25 },
      15 * 60_000,
    );
    const rel = (f?: string) => (f ? path.relative(p.dir, f) : '');
    const parts: AssemblyPart[] = res.parts.map((x) => ({
      id: x.id,
      name: x.name ?? (x.kind === 'pin' ? 'Dowel pin' : `Part ${x.id}`),
      kind: x.kind ?? 'part',
      assembledFile: rel(x.assembledPath ?? x.printPath),
      printFile: rel(x.printPath),
      count: x.count ?? 1,
      explode: x.explode ?? [0, 0, 0],
      stats: x.stats as MeshStats,
      fitsBed: x.fitsBed,
    }));
    const n = (getProject(projectId).assemblies ?? []).length + 1;
    const asm: Assembly = {
      id,
      name: name ?? `Split ${n} · ${parts.filter((x) => x.kind === 'part').length} parts`,
      sourceVersion: v.id,
      cuts,
      connector: spec,
      parts,
      warnings: res.warnings ?? [],
      createdAt: Date.now(),
    };
    updateProject(projectId, { assemblies: [...(getProject(projectId).assemblies ?? []), asm] });
    emit({ type: 'project-updated', project: getProject(projectId) });
    return asm;
  } finally {
    emit({ type: 'busy', projectId, busy: false });
  }
}

export function getAssembly(projectId: string, id: string): Assembly {
  const a = (getProject(projectId).assemblies ?? []).find((x) => x.id === id);
  if (!a) throw new Error('Assembly not found');
  return a;
}

export function removeAssembly(projectId: string, id: string) {
  const p = getProject(projectId);
  if (!/^[\w-]+$/.test(id) || !(p.assemblies ?? []).some((a) => a.id === id)) throw new Error('Unknown assembly');
  updateProject(projectId, { assemblies: (p.assemblies ?? []).filter((a) => a.id !== id) });
  fs.rmSync(path.join(p.dir, 'assemblies', id), { recursive: true, force: true });
  emit({ type: 'project-updated', project: getProject(projectId) });
}

export async function clearance(projectId: string, id: string, minGapMm = 0.3) {
  const p = getProject(projectId);
  const a = getAssembly(projectId, id);
  const paths = a.parts.filter((x) => x.kind === 'part').map((x) => path.join(p.dir, x.assembledFile));
  return call<{ pairs: { a: string; b: string; minGapMm: number; intersecting: boolean }[]; ok: boolean }>('clearance', { paths, minGapMm });
}

/** Lay every part (and the pins) on Bambu plates, slice them together and save one .3mf. */
export async function platesFor(projectId: string, id: string, settings: Partial<SliceSettings> = {}) {
  const p = getProject(projectId);
  const a = getAssembly(projectId, id);
  const printer = await printerFor(p);
  const outDir = path.join(p.dir, 'assemblies', id, `plates-${Date.now()}`);
  fs.mkdirSync(outDir, { recursive: true });
  emit({ type: 'busy', projectId, busy: true, label: 'Arranging and slicing all parts…' });
  try {
    const res = await call<{ projectPath: string; timeText: string; timeSeconds: number; filamentG: number; plates: number; warnings: string[] }>(
      'plates',
      {
        parts: a.parts.map((x) => ({ path: path.join(p.dir, x.printFile), count: x.count, name: `${x.id} ${x.name}` })),
        printerId: printer.id,
        settings: { ...DEFAULT_SLICE, supports: 'build-plate', ...settings },
        outDir,
        bambuStudio: BAMBU_BIN,
        bambuResources: BAMBU_RESOURCES,
      },
      30 * 60_000,
    );
    const plates = { projectPath: res.projectPath, timeText: res.timeText, filamentG: res.filamentG, plates: res.plates };
    updateProject(projectId, {
      assemblies: (getProject(projectId).assemblies ?? []).map((x) => (x.id === id ? { ...x, plates, warnings: [...x.warnings, ...(res.warnings ?? [])] } : x)),
    });
    emit({ type: 'project-updated', project: getProject(projectId) });
    return res;
  } finally {
    emit({ type: 'busy', projectId, busy: false });
  }
}
