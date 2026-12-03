import type { MeshStats, ReadinessCheck, ReadinessReport } from '../shared/types.ts';

/**
 * Readiness score. A failed check that really stops a print (won't slice, doesn't fit, pops off the
 * bed, plastic laid on nothing) costs a lot; cosmetic or settings matters (stringing, cooling,
 * overhang statistics, strength along layers) cost little, and all warnings together never cost more
 * than 30 points. So a model the slicer handles well scores high even when it has a few notes.
 */
const FAIL: Record<string, number> = { slice: 60, bed: 45, contact: 25, air: 25, mesh: 20, missing: 20, thin: 15, protect: 15, filament: 15, humidity: 10 };
const WARN: Record<string, number> = {
  contact: 6, mesh: 5, thin: 5, filament: 5, air: 4, bodies: 4, stability: 4, slice: 3, missing: 3,
  overhang: 3, cooling: 3, stringing: 3, strength: 2, humidity: 3,
};
const WARN_CAP = 30;

export function scoreChecks(checks: ReadinessCheck[], sliced: boolean): { score: number; verdict: ReadinessReport['verdict'] } {
  let fails = 0;
  let warns = 0;
  for (const c of checks) {
    if (c.status === 'fail') fails += FAIL[c.id] ?? 20;
    else if (c.status === 'warn') warns += WARN[c.id] ?? 4;
  }
  let score = 100 - fails - Math.min(warns, WARN_CAP);
  if (!sliced) score = Math.min(score, 85); // a quick (unsliced) check never claims "ready"
  score = Math.max(0, Math.min(100, Math.round(score)));
  const verdict: ReadinessReport['verdict'] = fails > 0 ? 'not-ready' : warns >= 10 || !sliced ? 'review' : 'ready';
  return { score, verdict };
}

/**
 * A mesh fix must do its job without reshaping the model. Compare the new version with its parent and
 * return why it should be rejected (or undefined to keep it).
 */
export function rejectFix(action: string, before: MeshStats, after: MeshStats): string | undefined {
  const dv = before.volumeCm3 > 0 ? (after.volumeCm3 - before.volumeCm3) / before.volumeCm3 : 0;
  const grow = Math.max(...after.extents.map((e, i) => Math.abs(e - before.extents[i])));
  switch (action) {
    case 'repair':
      if (Math.abs(dv) > 0.05) return `it changed the volume by ${(dv * 100).toFixed(0)}%`;
      if (grow > 1) return `it changed the size by ${grow.toFixed(1)} mm`;
      if (!after.watertight && !(after.bodies < before.bodies)) return 'the mesh was still open afterwards';
      return undefined;
    case 'cleanup':
      if (dv < -0.1) return `it removed ${(-dv * 100).toFixed(0)}% of the volume`;
      if (before.watertight && !after.watertight) return 'it opened the closed mesh';
      return undefined;
    case 'thicken':
      if (dv > 0.15) return `it grew the volume by ${(dv * 100).toFixed(0)}%`;
      if (grow > 3) return `it grew the model by ${grow.toFixed(1)} mm`;
      return undefined;
    default:
      return undefined;
  }
}

