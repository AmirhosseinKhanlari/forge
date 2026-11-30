import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMeshyAdapter } from '../../electron/providers/meshy.ts';
import { KEY, fakeFetch, fakeFiles, json, noSleep, req } from './fake.ts';

const meshy = createMeshyAdapter();
const cost = (capability: Parameters<typeof req>[1], options: Record<string, unknown> = {}, extra = {}) =>
  meshy.estimateCost({ ...req('meshy', capability, extra), options });

test('meshy: image-to-3d cost defaults to untextured Meshy 7.1 (20)', () => {
  assert.equal(cost('image-to-3d').amount, 20);
});

test('meshy: image-to-3d cost with textures, 8K and Ultra surcharges', () => {
  assert.equal(cost('image-to-3d', { should_texture: true }).amount, 30);
  assert.equal(cost('image-to-3d', { should_texture: true, texture_resolution: '8k' }).amount, 35);
  assert.equal(cost('image-to-3d', { should_texture: true, geometry_resolution: '2k' }).amount, 35);
  assert.equal(cost('image-to-3d', { geometry_resolution: '4k' }).amount, 25);
  assert.equal(cost('image-to-3d', { ai_model: 'meshy-6-lite', should_texture: true }).amount, 15);
  assert.equal(cost('image-to-3d', { ai_model: 'meshy-t2.5' }).amount, 5);
  assert.equal(cost('image-to-3d', { ai_model: 'meshy-t2', should_texture: true, texture_resolution: '8k' }).amount, 20);
  // Ultra is ignored (and hidden) on models that cannot run it
  assert.equal(cost('image-to-3d', { ai_model: 'meshy-6', geometry_resolution: '2k' }).amount, 20);
});

test('meshy: non-default texture model = mesh-only + retexture price, noted', () => {
  const e = cost('image-to-3d', { should_texture: true, texture_model: 'meshy-n1' });
  assert.equal(e.amount, 30);
  assert.match(e.note ?? '', /retexture/);
  assert.equal(cost('image-to-3d', { ai_model: 'meshy-6-lite', should_texture: true, texture_model: 'meshy-7', texture_resolution: '8k' }).amount, 20);
});

test('meshy: other capability prices', () => {
  assert.equal(cost('text-to-3d', {}, { prompt: 'x' }).amount, 20);
  assert.equal(cost('text-to-3d', { ai_model: 'meshy-t2' }, { prompt: 'x' }).amount, 5);
  assert.equal(cost('text-to-3d-refine', { texture_resolution: '8k' }).amount, 15);
  assert.equal(cost('retexture').amount, 10);
  assert.equal(cost('animate', { action_ids: ['1', '2', '3'] }).amount, 9);
  assert.equal(cost('text-to-image', { ai_model: 'nano-banana-pro' }).amount, 9);
  assert.equal(cost('image-to-image', { ai_model: 'gpt-image-2' }).amount, 12);
  assert.equal(cost('text-to-image', { ai_model: 'gpt-image-2' }).amount, 9);
  assert.equal(cost('print-multicolor').amount, 10);
  assert.equal(cost('print-repair').amount, 10);
  assert.equal(cost('relief').amount, 20);
  assert.equal(cost('remesh').amount, 5);
  assert.equal(cost('rig').amount, 5);
  assert.equal(cost('convert').amount, 1);
});

test('meshy: validation catches missing inputs, ranges and incompatible combos', () => {
  const v = (capability: Parameters<typeof req>[1], options: Record<string, unknown>, extra = {}) => meshy.validate({ ...req('meshy', capability, extra), options });
  assert.ok(v('image-to-3d', {}).some((e) => /image/i.test(e)));
  assert.deepEqual(v('image-to-3d', {}, { images: ['/a.png'] }), []);
  assert.ok(v('image-to-3d', {}, { images: ['/a.gif'] }).some((e) => /JPG, PNG or WebP/.test(e)));
  assert.ok(v('image-to-3d', { ai_model: 'meshy-t2', target_polycount: 20000 }, { images: ['/a.png'] }).some((e) => /at most 15000/.test(e)));
  assert.ok(v('image-to-3d', { should_texture: true, texture_model: 'meshy-n1', texture_resolution: '4k' }, { images: ['/a.png'] }).some((e) => /4K/.test(e)));
  assert.ok(v('image-to-3d', { should_texture: true, texture_model: 'meshy-6' }, { images: ['/a.png'] }).some((e) => /Meshy 6 geometry/.test(e)));
  assert.ok(v('multi-image-to-3d', { should_texture: true, texture_model: 'meshy-6-lite' }, { images: ['/a.png', '/b.png'] }).length > 0);
  assert.ok(v('text-to-3d', {}, { prompt: 'x'.repeat(801) }).some((e) => /800/.test(e)));
  assert.ok(v('text-to-3d', {}).some((e) => /prompt/i.test(e)));
  assert.ok(v('print-split', {}, { modelPath: '/m.glb' }).some((e) => /previous Meshy task/.test(e)));
  assert.ok(v('print-split', { mode: 'by_parts' }, { inputTaskId: 't1' }).some((e) => /Name the parts/.test(e)));
  assert.ok(v('animate', { action_ids: Array.from({ length: 11 }, (_, i) => String(i)) }, { inputTaskId: 'r1' }).some((e) => /1–10/.test(e)));
  assert.ok(v('rig', {}, { modelPath: '/m.fbx' }).some((e) => /\.glb/.test(e)));
  assert.ok(v('retexture', {}, { modelPath: '/m.glb' }).some((e) => /style prompt or/.test(e)));
});

test('meshy: image-to-3d request body uses a data URI and print-ready defaults', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(202, { result: 'task-123' }));
  const files = fakeFiles({ '/in/cat.png': new Uint8Array([1, 2, 3, 4]) });
  const a = createMeshyAdapter({ fetchImpl, readFile: files.readFile, sleep: noSleep });
  const out = await a.submit(req('meshy', 'image-to-3d', { images: ['/in/cat.png'] }), KEY);
  assert.equal(out.taskId, 'task-123');
  assert.equal(calls.length, 1);
  const c = calls[0];
  assert.equal(c.url, 'https://api.meshy.ai/openapi/v1/image-to-3d');
  assert.equal(c.method, 'POST');
  assert.equal(c.headers.authorization, `Bearer ${KEY}`);
  assert.equal(c.headers['content-type'], 'application/json');
  const b = c.body as Record<string, unknown>;
  assert.equal(b.image_url, `data:image/png;base64,${Buffer.from([1, 2, 3, 4]).toString('base64')}`);
  assert.equal(b.ai_model, 'meshy-7.1');
  assert.equal(b.should_texture, false);
  assert.deepEqual(b.target_formats, ['glb', 'stl', '3mf']);
  assert.equal(b.origin_at, 'bottom');
  assert.equal(b.model_type, undefined);
  assert.equal(b.enable_pbr, undefined, 'texture-only options are not sent when untextured');
  assert.deepEqual(JSON.parse(out.handle), { path: '/v1/image-to-3d', id: 'task-123' });
});

test('meshy: smart topology and remesh mapping', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(202, { result: 't' }));
  const a = createMeshyAdapter({ fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  await a.submit({ ...req('meshy', 'image-to-3d', { images: ['/x.jpg'] }), options: { ai_model: 'meshy-t2.5', target_formats: ['stl'] } }, KEY);
  const b = calls[0].body as Record<string, unknown>;
  assert.equal(b.model_type, 'smart-topology');
  assert.equal(b.target_polycount, 15000);
  assert.equal(b.should_remesh, undefined);
  assert.deepEqual(b.target_formats, ['glb', 'stl'], 'GLB is always added');
  assert.match(String(b.image_url), /^data:image\/jpeg;base64,/);

  await a.submit({ ...req('meshy', 'image-to-3d', { images: ['/x.png'] }), options: { remesh: 'true', topology: 'quad', target_polycount: 5000 } }, KEY);
  const b2 = calls[1].body as Record<string, unknown>;
  assert.equal(b2.should_remesh, true);
  assert.equal(b2.topology, 'quad');
  assert.equal(b2.target_polycount, 5000);
});

test('meshy: model inputs are octet-stream data URIs or input_task_id', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(202, { result: 't' }));
  const a = createMeshyAdapter({ fetchImpl, readFile: fakeFiles({ '/m.glb': new Uint8Array([9, 9]) }).readFile, sleep: noSleep });
  await a.submit(req('meshy', 'remesh', { modelPath: '/m.glb' }), KEY);
  const b = calls[0].body as Record<string, unknown>;
  assert.equal(calls[0].url, 'https://api.meshy.ai/openapi/v1/remesh');
  assert.equal(b.model_url, `data:application/octet-stream;base64,${Buffer.from([9, 9]).toString('base64')}`);
  await a.submit({ ...req('meshy', 'animate', { inputTaskId: 'rig-1' }), options: { action_ids: ['92', '10'] } }, KEY);
  assert.deepEqual(calls[1].body, { rig_task_id: 'rig-1', action_ids: [92, 10] });
  await a.submit({ ...req('meshy', 'text-to-3d-refine', { inputTaskId: 'prev-1' }), options: { texture_resolution: '4k' } }, KEY);
  const r = calls[2].body as Record<string, unknown>;
  assert.equal(calls[2].url, 'https://api.meshy.ai/openapi/v2/text-to-3d');
  assert.equal(r.mode, 'refine');
  assert.equal(r.preview_task_id, 'prev-1');
});

test('meshy: honours one 429 Retry-After, never resubmits a create after 5xx / network error', async () => {
  let n = 0;
  const ok = fakeFetch(() => (n++ === 0 ? json(429, { message: 'Rate limit exceeded' }, { 'retry-after': '0' }) : json(202, { result: 'abc' })));
  const a = createMeshyAdapter({ fetchImpl: ok.fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  assert.equal((await a.submit(req('meshy', 'image-to-3d', { images: ['/a.png'] }), KEY)).taskId, 'abc');
  assert.equal(ok.calls.length, 2);

  const twice = fakeFetch(() => json(429, { message: 'Rate limit exceeded' }, { 'retry-after': '0' }));
  const b = createMeshyAdapter({ fetchImpl: twice.fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  await assert.rejects(b.submit(req('meshy', 'image-to-3d', { images: ['/a.png'] }), KEY), /rate limited/);
  assert.equal(twice.calls.length, 2);

  const err = fakeFetch(() => json(503, {}));
  const c = createMeshyAdapter({ fetchImpl: err.fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  await assert.rejects(c.submit(req('meshy', 'image-to-3d', { images: ['/a.png'] }), KEY), /may still have been created.*task list/s);
  assert.equal(err.calls.length, 1);

  const net = fakeFetch(() => { throw new TypeError('fetch failed'); });
  const d = createMeshyAdapter({ fetchImpl: net.fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  await assert.rejects(d.submit(req('meshy', 'image-to-3d', { images: ['/a.png'] }), KEY), (e: Error) => /did not resubmit/.test(e.message) && !e.message.includes(KEY));
  assert.equal(net.calls.length, 1);
});

test('meshy: poll normalises statuses and outputs', async () => {
  const tasks: Record<string, unknown>[] = [
    { status: 'IN_PROGRESS', progress: 42 },
    {
      status: 'SUCCEEDED', progress: 100, thumbnail_url: 'https://x/t.png', consumed_credits: 20, expires_at: 1900000000000,
      model_urls: { stl: 'https://x/m.stl?s=1', glb: 'https://x/m.glb?s=1', pre_remeshed_glb: '' },
    },
    { status: 'FAILED', progress: 0, task_error: { message: 'Bad image' } },
    { status: 'SUCCEEDED', result: { rigged_character_glb_url: 'https://x/r.glb', rigged_character_fbx_url: 'https://x/r.fbx' }, consumed_credits: 5 },
  ];
  const { fetchImpl, calls } = fakeFetch((_c, i) => json(200, tasks[i]));
  const a = createMeshyAdapter({ fetchImpl, sleep: noSleep });
  const handle = JSON.stringify({ path: '/v1/image-to-3d', id: 'abc' });
  assert.deepEqual(await a.poll(handle, KEY), { state: 'running', progress: 42 });
  const done = await a.poll(handle, KEY);
  assert.equal(calls[1].url, 'https://api.meshy.ai/openapi/v1/image-to-3d/abc');
  assert.equal(done.state, 'succeeded');
  assert.equal(done.progress, 100);
  assert.equal(done.creditsUsed, 20);
  assert.equal(done.thumbnailUrl, 'https://x/t.png');
  assert.deepEqual(done.outputs?.map((o) => o.format), ['glb', 'stl']);
  const failed = await a.poll(handle, KEY);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error, 'Bad image');
  const rig = await a.poll(JSON.stringify({ path: '/v1/rigging', id: 'r' }), KEY);
  assert.deepEqual(rig.outputs?.map((o) => o.format).sort(), ['fbx', 'glb']);
});

test('meshy: cancel only deletes PENDING tasks', async () => {
  const pending = fakeFetch((c) => (c.method === 'GET' ? json(200, { status: 'PENDING' }) : json(200, {})));
  assert.equal(await createMeshyAdapter({ fetchImpl: pending.fetchImpl }).cancel(JSON.stringify({ path: '/v1/remesh', id: 'q' }), KEY), true);
  assert.deepEqual(pending.calls.map((c) => c.method), ['GET', 'DELETE']);
  const running = fakeFetch(() => json(200, { status: 'SUCCEEDED' }));
  assert.equal(await createMeshyAdapter({ fetchImpl: running.fetchImpl }).cancel(JSON.stringify({ path: '/v1/remesh', id: 'q' }), KEY), false);
  assert.deepEqual(running.calls.map((c) => c.method), ['GET']);
});

test('meshy: balance', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(200, { balance: 1234, monthly_credits: 1000, permanent_credits: 234, monthly_resets_at: null }));
  const b = await createMeshyAdapter({ fetchImpl }).balance(KEY);
  assert.equal(calls[0].url, 'https://api.meshy.ai/openapi/v1/balance');
  assert.equal(b.amount, 1234);
  assert.equal(b.unit, 'credits');
});
