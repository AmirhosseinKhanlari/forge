// Sanity checks over every provider's capability catalogue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProviders, getCapability } from '../../electron/providers/index.ts';
import { resolveOptions } from '../../electron/providers/common.ts';

const providers = createProviders();

test('registry exposes the three providers and getCapability', () => {
  assert.deepEqual(Object.keys(providers).sort(), ['meshy', 'rodin', 'tripo']);
  assert.equal(getCapability(providers, 'meshy', 'relief')?.id, 'relief');
  assert.equal(getCapability(providers, 'rodin', 'relief'), undefined);
  assert.equal(getCapability(providers, 'tripo', 'low-poly')?.label, 'Retopology');
});

test('field schemas are internally consistent', () => {
  for (const p of Object.values(providers)) {
    for (const cap of p.capabilities) {
      const keys = new Set(cap.fields.map((f) => f.key));
      for (const f of cap.fields) {
        const where = `${p.id}/${cap.id}/${f.key}`;
        if (f.type === 'select') {
          assert.ok(f.options?.length, `${where} has options`);
          if (f.default !== undefined) assert.ok(f.options!.some((o) => o.value === String(f.default)), `${where} default is an option`);
        }
        if (f.type === 'tags' && f.options && Array.isArray(f.default)) {
          for (const d of f.default) assert.ok(f.options.some((o) => o.value === d), `${where} tag default ${d}`);
        }
        if (f.type === 'number' && typeof f.default === 'number') {
          if (f.min !== undefined) assert.ok(f.default >= f.min, `${where} default >= min`);
          if (f.max !== undefined) assert.ok(f.default <= f.max, `${where} default <= max`);
        }
        for (const k of Object.keys(f.showIf ?? {})) assert.ok(keys.has(k), `${where} showIf refers to known key ${k}`);
      }
      // Defaults alone must never fail the schema checks.
      const errs = p.validate({ provider: p.id, capability: cap.id, options: {}, prompt: 'a small vase', images: ['/x.png'], modelPath: '/m.glb', inputTaskId: 'prev' })
        .filter((e) => /must be|is not one of|unsupported value/.test(e));
      assert.deepEqual(errs, [], `${p.id}/${cap.id} defaults validate`);
      assert.equal(typeof p.estimateCost({ provider: p.id, capability: cap.id, options: {} }).amount, 'number');
    }
  }
});

test('print-ready defaults', () => {
  const m = resolveOptions(getCapability(providers, 'meshy', 'image-to-3d')!, {});
  assert.equal(m.ai_model, 'meshy-7.1');
  assert.equal(m.should_texture, false);
  assert.deepEqual(m.target_formats, ['glb', 'stl', '3mf']);
  assert.equal(m.origin_at, 'bottom');
  assert.equal(m.texture_resolution, undefined, 'texture fields hidden while untextured');
  const r = resolveOptions(getCapability(providers, 'rodin', 'image-to-3d')!, {});
  assert.equal(r.tier, 'Gen-2.5-Low');
  assert.equal(r.geometry_file_format, 'glb');
  assert.equal(r.texture, false);
  const t = resolveOptions(getCapability(providers, 'tripo', 'image-to-3d')!, {});
  assert.equal(t.model, 'v3.1-20260211');
  assert.equal(t.texture, false);
  assert.equal(t.pbr, undefined);
});

test('showIf switches dependent ranges (Meshy target_polycount by model)', () => {
  const cap = getCapability(providers, 'meshy', 'image-to-3d')!;
  assert.equal(resolveOptions(cap, { ai_model: 'meshy-t2' }).target_polycount, 4000);
  assert.equal(resolveOptions(cap, { ai_model: 'meshy-t2.5' }).target_polycount, 15000);
  assert.equal(resolveOptions(cap, { ai_model: 'meshy-7.1', remesh: 'true' }).target_polycount, 30000);
  assert.equal(resolveOptions(cap, { ai_model: 'meshy-7.1', remesh: 'false' }).target_polycount, undefined);
  const rodin = getCapability(providers, 'rodin', 'image-to-3d')!;
  const custom = resolveOptions(rodin, { face_count_mode: 'custom' });
  assert.equal(custom.quality, undefined);
  assert.equal(custom.quality_override, 200000);
});
