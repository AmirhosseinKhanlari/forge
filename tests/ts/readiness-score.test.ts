import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rejectFix, scoreChecks } from '../../electron/readinessScore.ts';
import type { MeshStats, ReadinessCheck } from '../../shared/types.ts';

const c = (id: string, status: ReadinessCheck['status']): ReadinessCheck => ({ id, label: id, status, detail: '' });

test('a clean sliced model is ready at 100', () => {
  assert.deepEqual(scoreChecks(['mesh', 'bed', 'thin', 'slice', 'missing', 'air'].map((id) => c(id, 'pass')), true), { score: 100, verdict: 'ready' });
});

test('cosmetic and settings notes cannot sink a model', () => {
  const notes = ['stringing', 'cooling', 'strength', 'overhang', 'missing', 'bodies', 'stability', 'thin', 'mesh', 'air', 'slice', 'contact'].map((id) => c(id, 'warn'));
  const r = scoreChecks(notes, true);
  assert.equal(r.score, 70, 'all warnings together cost at most 30');
  assert.equal(r.verdict, 'review');
  assert.equal(scoreChecks([c('strength', 'warn'), c('stringing', 'warn')], true).verdict, 'ready', 'two small notes are still ready');
});

test('real blockers dominate', () => {
  assert.equal(scoreChecks([c('slice', 'fail')], true).score, 40);
  assert.equal(scoreChecks([c('bed', 'fail')], true).verdict, 'not-ready');
  assert.equal(scoreChecks([c('air', 'fail'), c('missing', 'fail')], true).score, 55);
});

test('an unsliced check never claims ready', () => {
  assert.deepEqual(scoreChecks([c('mesh', 'pass')], false), { score: 85, verdict: 'review' });
});

const st = (volumeCm3: number, extents: [number, number, number], watertight = true, bodies = 1): MeshStats =>
  ({ faces: 1, vertices: 1, bounds: [[0, 0, 0], extents], extents, watertight, bodies, volumeCm3, areaCm2: 1 });

test('fixes that reshape the model are rejected', () => {
  // the Daena case: thicken grew the volume 25%
  assert.match(rejectFix('thicken', st(329.6, [56, 181, 156]), st(410.9, [56.2, 182.8, 158.2])) ?? '', /grew the volume by 25%/);
  assert.equal(rejectFix('thicken', st(100, [50, 50, 50]), st(103, [50.6, 50, 50])), undefined, 'a real local thickening is kept');
  assert.match(rejectFix('repair', st(100, [50, 50, 50], false), st(80, [50, 50, 50])) ?? '', /volume/);
  assert.match(rejectFix('repair', st(100, [50, 50, 50], false), st(100.2, [50, 50, 50], false)) ?? '', /still open/);
  assert.equal(rejectFix('repair', st(100, [50, 50, 50], false), st(100.1, [50, 50, 50], true)), undefined);
  assert.match(rejectFix('cleanup', st(100, [50, 50, 50]), st(70, [50, 50, 40])) ?? '', /removed 30%/);
  assert.equal(rejectFix('orient', st(100, [50, 50, 50]), st(100, [50, 50, 50])), undefined);
});
