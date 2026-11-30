import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTripoAdapter, normaliseTripoTask, TRIPO_URL_TTL_MS } from '../../electron/providers/tripo.ts';
import { KEY, fakeFetch, fakeFiles, json, noSleep, req } from './fake.ts';

const tripo = createTripoAdapter();
const cost = (capability: Parameters<typeof req>[1], options: Record<string, unknown> = {}) => tripo.estimateCost({ ...req('tripo', capability), options });

test('tripo: H-series generation cost = base + add-ons', () => {
  assert.equal(cost('image-to-3d').amount, 20, 'H3.1 untextured');
  assert.equal(cost('text-to-3d').amount, 10);
  assert.equal(cost('multi-image-to-3d').amount, 20);
  assert.equal(cost('image-to-3d', { texture: true }).amount, 30);
  assert.equal(cost('image-to-3d', { texture: true, texture_quality: 'fast' }).amount, 30);
  assert.equal(cost('image-to-3d', { texture: true, texture_quality: 'detailed' }).amount, 40);
  assert.equal(cost('image-to-3d', { texture: true, texture_quality: 'extreme', geometry_quality: 'detailed', quad: true }).amount, 75);
  assert.equal(cost('image-to-3d', { smart_low_poly: true }).amount, 30);
  assert.equal(cost('image-to-3d', { generate_parts: true }).amount, 40);
  assert.equal(cost('text-to-3d', { texture: true, geometry_quality: 'detailed' }).amount, 40);
  // H2.5 has no geometry_quality / quad / smart add-ons
  assert.equal(cost('image-to-3d', { model: 'v2.5-20250123', geometry_quality: 'detailed' }).amount, 20);
});

test('tripo: P-series and processing costs', () => {
  assert.equal(cost('image-to-3d', { model: 'P2-20260801' }).amount, 100);
  assert.equal(cost('image-to-3d', { model: 'P2-20260801', texture: true, texture_quality: 'detailed' }).amount, 120);
  assert.equal(cost('text-to-3d', { model: 'P2-20260801', texture: true, texture_quality: 'extreme' }).amount, 130);
  assert.match(cost('image-to-3d', { model: 'P1-20260311' }).note ?? '', /verify/);
  assert.equal(cost('retexture').amount, 10);
  assert.equal(cost('retexture', { texture_quality: 'extreme' }).amount, 30);
  assert.equal(cost('convert').amount, 5);
  assert.equal(cost('convert', { scale_factor: 2 }).amount, 10);
  assert.equal(cost('convert', { flatten_bottom: true }).amount, 10);
  assert.equal(cost('convert', { texture_format: 'JPEG', texture_size: 4096, scale_factor: 1 }).amount, 5, 'defaults stay basic');
  assert.equal(cost('low-poly').amount, 30);
  assert.equal(cost('low-poly', { model: 'v3.0', quad: true }).amount, 40);
  assert.equal(cost('low-poly', { model: 'v3.0' }).amount, 35);
  assert.equal(cost('low-poly', { model: 'v1.0' }).amount, 10);
  assert.equal(cost('segment').amount, 40);
  assert.equal(cost('segment', { method: 'smart' }).amount, 55);
  assert.equal(cost('rig').amount, 25);
  assert.equal(cost('animate', { animations: ['preset:walk', 'preset:run', 'preset:idle'] }).amount, 30);
  assert.equal(cost('text-to-image').amount, 5);
  assert.equal(cost('text-to-image', { model: 'chat_image_2', quality: 'high', size: '4K' }).amount, 40);
  assert.equal(cost('image-to-image', { model: 'chat_image_2.5_flare', quality: 'max', size: '1024x1024' }).amount, 30);
  assert.equal(cost('image-to-image', { model: 'banana_pro' }).amount, 15);
});

test('tripo: validation', () => {
  const v = (capability: Parameters<typeof req>[1], options: Record<string, unknown>, extra = {}) => tripo.validate({ ...req('tripo', capability, extra), options });
  const img = { images: ['/a.png'] };
  assert.deepEqual(v('image-to-3d', {}, img), []);
  assert.ok(v('image-to-3d', { generate_parts: true, texture: true }, img).some((e) => /texture and PBR off/.test(e)));
  assert.ok(v('image-to-3d', { generate_parts: true, quad: true }, img).some((e) => /quad or smart/.test(e)));
  assert.deepEqual(v('image-to-3d', { generate_parts: true }, img), []);
  assert.ok(v('image-to-3d', { model: 'P2-20260801', quad: true, face_limit: 30000 }, img).some((e) => /25,000/.test(e)));
  assert.ok(v('image-to-3d', { model: 'P1-20260311', face_limit: 30000 }, img).some((e) => /at most 20000/.test(e)));
  assert.ok(v('image-to-3d', { smart_low_poly: true, face_limit: 30000 }, img).some((e) => /at most 20000/.test(e)));
  assert.ok(v('image-to-3d', {}, { images: ['/a.webp'] }).some((e) => /JPG or PNG/.test(e)));
  assert.ok(v('multi-image-to-3d', {}, img).some((e) => /at least 2/.test(e)));
  assert.ok(v('multi-image-to-3d', { views: ['left', 'back'] }, { images: ['/l.png', '/b.png'] }).some((e) => /front/.test(e)));
  assert.ok(v('text-to-3d', { negative_prompt: 'n'.repeat(256) }, { prompt: 'a cat' }).some((e) => /255/.test(e)));
  assert.deepEqual(v('low-poly', {}, { inputTaskId: 't' }), [], 'v2.0 gets the 10,000 face default');
  assert.ok(v('low-poly', { model: 'v3.0', quad: true, face_limit: 15000 }, { inputTaskId: 't' }).some((e) => /10,000/.test(e)));
  assert.ok(v('animate', { animations: ['preset:walk', 'preset:run', 'preset:idle', 'preset:jump', 'preset:dive', 'preset:fall'] }, { inputTaskId: 't' }).some((e) => /1–5/.test(e)));
  assert.ok(v('animate', {}, {}).some((e) => /rig task/.test(e)));
  assert.ok(v('image-to-image', {}, img).some((e) => /prompt or pick a template/.test(e)));
  assert.ok(v('text-to-image', { model: 'chat_image_2.5_flare', background: 'transparent', output_format: 'jpeg' }, { prompt: 'x' }).some((e) => /PNG/.test(e)));
});

test('tripo: image-to-3d uploads the image first, then passes the file_token', async () => {
  const { fetchImpl, calls } = fakeFetch((c) =>
    c.url.endsWith('/files') ? json(200, { code: 0, data: { file_token: 'file_tok_1' } }) : json(200, { code: 0, data: { task_id: 'tid-1' } }));
  const files = fakeFiles({ '/in/photo.jpg': new Uint8Array([5, 6]) });
  const a = createTripoAdapter({ fetchImpl, readFile: files.readFile, sleep: noSleep });
  const out = await a.submit(req('tripo', 'image-to-3d', { images: ['/in/photo.jpg'] }), KEY);
  assert.equal(out.taskId, 'tid-1');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://openapi.tripo3d.ai/v3/files');
  assert.equal(calls[0].headers.authorization, `Bearer ${KEY}`);
  const fd = calls[0].body as FormData;
  const file = fd.get('file') as File;
  assert.equal(file.name, 'photo.jpg');
  assert.equal(file.type, 'image/jpeg');
  assert.equal(calls[1].url, 'https://openapi.tripo3d.ai/v3/generation/image-to-model');
  assert.equal(calls[1].headers['content-type'], 'application/json');
  assert.deepEqual(calls[1].body, { input: 'file_tok_1', model: 'v3.1-20260211', texture: false, pbr: false });
});

test('tripo: multiview view-keys, model token, and minimal convert body', async () => {
  let tok = 0;
  const { fetchImpl, calls } = fakeFetch((c) =>
    c.url.endsWith('/files') ? json(200, { code: 0, data: { file_token: `ft${++tok}` } }) : json(200, { code: 0, data: { task_id: 'tid' } }));
  const a = createTripoAdapter({ fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  await a.submit({ ...req('tripo', 'multi-image-to-3d', { images: ['/f.png', '/b.png', '/r.png'] }), options: { views: ['front', 'back', 'right'], texture: true, pbr: true } }, KEY);
  const gen = calls.find((c) => c.url.endsWith('/multiview-to-model'))!;
  assert.deepEqual((gen.body as Record<string, unknown>).inputs, [{ front: 'ft1' }, { back: 'ft2' }, { right: 'ft3' }]);
  assert.equal((gen.body as Record<string, unknown>).pbr, true);

  calls.length = 0;
  const out = await a.submit({ ...req('tripo', 'convert', { modelPath: '/m.glb' }), options: { format: '3MF' } }, KEY);
  assert.equal((calls[0].body as FormData).get('file') instanceof Blob, true);
  assert.deepEqual(calls[1].body, { input: 'ft4', format: '3MF' }, 'only non-default values are sent (keeps basic price)');
  assert.deepEqual(JSON.parse(out.handle), { id: 'tid', fmt: '3mf' });

  calls.length = 0;
  await a.submit({ ...req('tripo', 'animate', { inputTaskId: 'rig-9' }), options: { animations: ['preset:walk', 'preset:run'] } }, KEY);
  assert.deepEqual(calls[0].body, { input: 'rig-9', animations: ['preset:walk', 'preset:run'], out_format: 'glb' });
  assert.equal(calls.length, 1, 'task ids need no upload');
});

test('tripo: error codes and the no-resubmit rule', async () => {
  const credit = fakeFetch(() => json(403, { code: 2010, message: "You don't have enough credit to create this task", suggestion: 'Please purchase more credit' }));
  const a = createTripoAdapter({ fetchImpl: credit.fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  await assert.rejects(a.submit(req('tripo', 'text-to-3d', { prompt: 'a cat' }), KEY), (e: Error & { code?: string }) => e.code === '2010' && /enough credit/.test(e.message));

  const boom = fakeFetch(() => json(502, {}));
  const b = createTripoAdapter({ fetchImpl: boom.fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  await assert.rejects(b.submit(req('tripo', 'text-to-3d', { prompt: 'a cat' }), KEY), /may still have been created/);
  assert.equal(boom.calls.length, 1);

  let n = 0;
  const limited = fakeFetch(() => (n++ === 0 ? json(429, { code: 2000 }, { 'retry-after': '1' }) : json(200, { code: 0, data: { task_id: 'ok' } })));
  const waits: number[] = [];
  const c = createTripoAdapter({ fetchImpl: limited.fetchImpl, readFile: fakeFiles().readFile, sleep: async (ms) => { waits.push(ms); } });
  assert.equal((await c.submit(req('tripo', 'text-to-3d', { prompt: 'a cat' }), KEY)).taskId, 'ok');
  assert.deepEqual(waits, [1000]);
});

test('tripo: status normalisation', async () => {
  const now = 1_000_000;
  const ok = normaliseTripoTask({
    task_id: 't', status: 'success', progress: 100, credits_consumed: 30.5,
    output: { model_url: 'https://cdn/x/model_pbr.glb?sig', rendered_image_url: 'https://cdn/x/preview.png' },
  }, undefined, now);
  assert.equal(ok.state, 'succeeded');
  assert.equal(ok.creditsUsed, 30.5);
  assert.equal(ok.thumbnailUrl, 'https://cdn/x/preview.png');
  assert.equal(ok.outputs?.[0].format, 'glb');
  assert.equal((ok.outputs?.[0] as { expiresAt?: number }).expiresAt, now + TRIPO_URL_TTL_MS);

  assert.equal(normaliseTripoTask({ status: 'queued', progress: 0 }).state, 'pending');
  assert.deepEqual(normaliseTripoTask({ status: 'running', progress: 37 }), { state: 'running', progress: 37 });
  assert.equal(normaliseTripoTask({ status: 'unknown', progress: 10 }).state, 'running', 'unknown is not terminal');
  const banned = normaliseTripoTask({ status: 'banned', progress: 0 });
  assert.equal(banned.state, 'failed');
  const failed = normaliseTripoTask({ status: 'failed', error_code: 1004, error_message: 'bad params' });
  assert.match(failed.error ?? '', /bad params.*1004/);
  assert.equal(normaliseTripoTask({ status: 'cancelled' }).state, 'canceled');
  const conv = normaliseTripoTask({ status: 'success', output: { model_url: 'https://cdn/converted-model' } }, 'stl');
  assert.equal(conv.outputs?.[0].format, 'stl');

  const { fetchImpl, calls } = fakeFetch(() => json(200, { code: 0, data: { status: 'running', progress: 12 } }));
  const st = await createTripoAdapter({ fetchImpl }).poll(JSON.stringify({ id: 'abc' }), KEY);
  assert.equal(calls[0].url, 'https://openapi.tripo3d.ai/v3/tasks/abc');
  assert.equal(st.progress, 12);
});

test('tripo: balance and cancel', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(200, { code: 0, data: { balance: 41465.0, frozen: 200.0 } }));
  const a = createTripoAdapter({ fetchImpl });
  const b = await a.balance(KEY);
  assert.equal(calls[0].url, 'https://openapi.tripo3d.ai/v3/account/balance');
  assert.equal(b.amount, 41465);
  assert.match(b.detail ?? '', /200 frozen/);
  assert.equal(await a.cancel('{"id":"x"}', KEY), false);
});
