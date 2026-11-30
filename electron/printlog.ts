import fs from 'node:fs';
import path from 'node:path';
import type { PrintLogEntry } from '../shared/types.ts';
import { getProject, uid, updateProject } from './store.ts';
import { emit } from './events.ts';
import { lastSliceFor } from './ops.ts';

/** Real print outcomes, with photos, so Forge (and Claude) can learn what fails on this printer. */

export function addPrint(projectId: string, e: Omit<PrintLogEntry, 'id' | 'createdAt' | 'photos'> & { photoPaths?: string[] }): PrintLogEntry {
  const p = getProject(projectId);
  const id = uid(6);
  const dir = path.join(p.dir, 'prints', id);
  fs.mkdirSync(dir, { recursive: true });
  const photos = (e.photoPaths ?? [])
    .filter((f) => /\.(png|jpe?g|webp|heic)$/i.test(f) && fs.existsSync(f))
    .map((f, i) => {
      const dest = path.join(dir, `photo-${i + 1}${path.extname(f).toLowerCase()}`);
      fs.copyFileSync(f, dest);
      return dest;
    });
  const entry: PrintLogEntry = {
    id,
    createdAt: Date.now(),
    versionId: e.versionId ?? p.activeVersion,
    outcome: e.outcome,
    problems: e.problems ?? [],
    notes: e.notes,
    photos,
    settings: e.settings ?? lastSliceFor(projectId)?.settings,
  };
  updateProject(projectId, { printLog: [...(p.printLog ?? []), entry] });
  emit({ type: 'project-updated', project: getProject(projectId) });
  return entry;
}

export function setDiagnosis(projectId: string, id: string, diagnosis: string) {
  const p = getProject(projectId);
  updateProject(projectId, { printLog: (p.printLog ?? []).map((x) => (x.id === id ? { ...x, diagnosis } : x)) });
}

export function removePrint(projectId: string, id: string) {
  const p = getProject(projectId);
  updateProject(projectId, { printLog: (p.printLog ?? []).filter((x) => x.id !== id) });
  fs.rmSync(path.join(p.dir, 'prints', id), { recursive: true, force: true });
  emit({ type: 'project-updated', project: getProject(projectId) });
}

/** The message Forge sends to the agent to diagnose a failed or partial print. */
export function diagnosisPrompt(e: PrintLogEntry): string {
  const s = e.settings;
  return [
    `I printed ${e.versionId ?? 'the model'} and the result was: ${e.outcome.toUpperCase()}.`,
    e.problems.length ? `Problems I saw: ${e.problems.join(', ')}.` : '',
    e.notes ? `Notes: ${e.notes}` : '',
    s ? `Slice settings used: ${s.layerHeight} mm layers, supports ${s.supports} (${s.supportType}, ${s.supportAngle}°), ${s.walls} walls, ${s.infillPct}% ${s.infillPattern}, ${s.filament}${s.brim ? `, brim ${s.brim}` : ''}.` : '',
    e.photos?.length ? `Photos of the print are attached.` : '',
    `Please diagnose what went wrong (look at the photos closely), explain the cause in plain words, then fix what can be fixed in the model or slice settings and re-check readiness. Use record_print_diagnosis to save a one-paragraph diagnosis for print ${e.id}.`,
  ]
    .filter(Boolean)
    .join('\n');
}
