import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRodinAdapter } from '../../electron/providers/rodin.ts';
import { KEY, fakeFetch, fakeFiles, json, noSleep, req } from './fake.ts';

const rodin = createRodinAdapter();
const cost = (capability: Parameters<typeof req>[1], options: Record<string, unknown> = {}) => rodin.estimateCost({ ...req('rodin', capability), options });
const accepted = { message: 'Submitted.', uuid: 'task-uuid-1', jobs: { uuids: ['j1', 'j2'], subscription_key: 'sub-key-1' }, consumed: 0.5 };

test('rodin: Gen-2.5 cost maths', () => {
  assert.equal(cost('image-to-3d').amount, 0.5);
  assert.equal(cost('image-to-3d', { tier: 'Gen-2.5-Extreme-High' }).amount, 1);
  assert.equal(cost('image-to-3d', { tier: 'Gen-2.5-Extreme-High', texture: true, texture_mode: 'extreme-high' }).amount, 3);
  assert.equal(cost('text-to-3d', { texture: true, texture_mode: 'extreme-high' }).amount, 2.5);
  // texture_mode is ignored (and not sent) when untextured
  assert.equal(cost('image-to-3d', { texture: false, texture_mode: 'extreme-high' }).amount, 0.5);
  assert.equal(cost('image-to-3d', { tier: 'Gen-2' }).amount, 0.5);
  assert.equal(cost('image-to-3d', { pipeline: 'agentic', agentic_tier: 'pro' }).amount, 2);
  assert.equal(cost('image-to-3d', { pipeline: 'agentic', agentic_tier: 'basic' }).amount, 0.5);
  assert.equal(cost('retexture', { texture_mode: 'extreme-high' }).amount, 2.5);
  assert.equal(cost('low-poly').amount, 0.5);
  assert.equal(cost('segment').amount, 0.5);
  assert.equal(cost('rig').amount, 0.5);
  assert.equal(cost('text-to-image').amount, 0.5);
  assert.match(cost('image-to-3d', { texture: true, high_pack: true }).note ?? '', /HighPack/);
});

test('rodin: validation', () => {
  const v = (capability: Parameters<typeof req>[1], options: Record<string, unknown>, extra = {}) => rodin.validate({ ...req('rodin', capability, extra), options });
  const img = { images: ['/a.png'] };
  assert.deepEqual(v('image-to-3d', {}, img), []);
  assert.ok(v('image-to-3d', {}).some((e) => /image/i.test(e)));
  assert.ok(v('image-to-3d', { tier: 'Gen-2.5-Medium', is_micro: true }, img).length === 0, 'hidden is_micro is dropped, not sent');
  assert.ok(v('image-to-3d', { face_count_mode: 'custom', mesh_mode: 'Quad', quality_override: 300000 }, img).some((e) => /200,000/.test(e)));
  assert.ok(v('image-to-3d', { face_count_mode: 'custom', tier: 'Gen-2.5-Low', quality_override: 1500000 }, img).some((e) => /at most 1000000/.test(e)));
  assert.deepEqual(v('image-to-3d', { face_count_mode: 'custom', tier: 'Gen-2.5-High', quality_override: 1500000 }, img), []);
  assert.ok(v('image-to-3d', { bbox_condition: '10,20' }, img).some((e) => /Bounding box/.test(e)));
  assert.ok(v('text-to-3d', {}).some((e) => /prompt/i.test(e)));
  assert.ok(v('text-to-3d', {}, { prompt: 'x'.repeat(1025) }).some((e) => /1024/.test(e)));
  assert.ok(v('multi-image-to-3d', { image_label: ['F', 'B', 'L'] }, { images: ['/a.png', '/b.png'] }).some((e) => /labels/.test(e)));
  assert.ok(v('segment', { texture: true }, { modelPath: '/m.glb' }).some((e) => /reference image/.test(e)));
  assert.ok(v('rig', { export_skeleton_type: 'ue5' }, { modelPath: '/m.glb' }).some((e) => /FBX/.test(e)));
  assert.ok(v('rig', { bone_template: 'custom' }, { inputTaskId: 'a' }).some((e) => /exactly one/.test(e)));
  assert.ok(v('retexture', {}, { inputTaskId: 'a', images: ['/r.png'] }).some((e) => /model file/.test(e)));
  assert.ok(v('low-poly', {}).some((e) => /Rodin task, a model file/.test(e)));
});

test('rodin: Gen-2.5 multipart body (untextured -> material None, tier always sent)', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(201, accepted));
  const files = fakeFiles({ '/in/front.png': new Uint8Array([7, 7, 7]) });
  const a = createRodinAdapter({ fetchImpl, readFile: files.readFile, sleep: noSleep });
  const out = await a.submit(req('rodin', 'image-to-3d', { images: ['/in/front.png'] }), KEY);
  assert.equal(out.taskId, 'task-uuid-1');
  assert.deepEqual(JSON.parse(out.handle), { uuid: 'task-uuid-1', key: 'sub-key-1', consumed: 0.5 });
  const c = calls[0];
  assert.equal(c.url, 'https://api.hyper3d.com/api/v2/rodin');
  assert.equal(c.headers.authorization, `Bearer ${KEY}`);
  assert.equal(c.headers['content-type'], undefined, 'FormData sets its own multipart boundary');
  assert.ok(c.body instanceof FormData);
  const fd = c.body as FormData;
  const imgs = fd.getAll('images');
  assert.equal(imgs.length, 1);
  assert.equal((imgs[0] as File).name, 'front.png');
  assert.equal((imgs[0] as File).type, 'image/png');
  assert.deepEqual([...new Uint8Array(await (imgs[0] as File).arrayBuffer())], [7, 7, 7]);
  assert.equal(fd.get('tier'), 'Gen-2.5-Low', 'default tier works on every API plan (Basic access too)');
  assert.equal(fd.get('material'), 'None');
  assert.equal(fd.get('geometry_file_format'), 'glb');
  assert.equal(fd.get('mesh_mode'), 'Raw');
  assert.equal(fd.get('quality'), 'medium');
  assert.equal(fd.get('texture_mode'), null);
  assert.equal(fd.get('quality_override'), null);
});

test('rodin: textured / custom face count / labels / bbox wire format', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(201, accepted));
  const a = createRodinAdapter({ fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  await a.submit({
    ...req('rodin', 'multi-image-to-3d', { images: ['/f.png', '/b.jpg'] }),
    options: {
      tier: 'Gen-2.5-Extreme-High', texture: true, material: 'Hybrid', texture_mode: 'extreme-high', high_pack: true,
      face_count_mode: 'custom', quality_override: 800000, image_label: ['F', 'B'], bbox_condition: '100, 200, 50', is_micro: true,
    },
  }, KEY);
  const fd = calls[0].body as FormData;
  assert.equal(fd.getAll('images').length, 2);
  assert.equal(fd.get('tier'), 'Gen-2.5-Extreme-High');
  assert.equal(fd.get('material'), 'Hybrid');
  assert.equal(fd.get('texture_mode'), 'extreme-high');
  assert.deepEqual(fd.getAll('addons'), ['HighPack']);
  assert.equal(fd.get('quality_override'), '800000');
  assert.equal(fd.get('quality'), null);
  assert.equal(fd.get('image_label'), '["F","B"]');
  assert.equal(fd.get('bbox_condition'), '[100,200,50]');
  assert.equal(fd.get('is_micro'), 'true');
});

test('rodin: rig / bang / polygen field names', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(201, accepted));
  const a = createRodinAdapter({ fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  await a.submit({ ...req('rodin', 'rig', { inputTaskId: 'asset-1' }), options: { bone_template: 'human', animation_preset: ['human_000017', 'human_000069'], in_place: true } }, KEY);
  let fd = calls[0].body as FormData;
  assert.equal(calls[0].url, 'https://api.hyper3d.com/api/v2/rigging');
  assert.equal(fd.get('asset_id'), 'asset-1');
  assert.deepEqual(fd.getAll('animation_preset'), ['human_000017', 'human_000069']);
  assert.equal(fd.get('in_place'), 'true');
  assert.equal(fd.get('model'), null);

  await a.submit({ ...req('rodin', 'segment', { modelPath: '/m.glb' }), options: { strength: 8 } }, KEY);
  fd = calls[1].body as FormData;
  assert.equal(calls[1].url, 'https://api.hyper3d.com/api/v2/bang');
  assert.equal((fd.get('model') as File).name, 'm.glb');
  assert.equal(fd.get('strength'), '8');
  assert.equal(fd.get('material'), 'None');

  await a.submit({ ...req('rodin', 'low-poly', { modelPath: '/m.obj' }), options: { face_count: 3000 } }, KEY);
  fd = calls[2].body as FormData;
  assert.equal(calls[2].url, 'https://api.hyper3d.com/api/v2/polygen');
  assert.equal(fd.get('face_count'), '3000');
  assert.equal(fd.get('transfer_texture'), 'true');
  assert.equal(fd.get('geometry_file_format'), 'glb');
});

test('rodin: HTTP 201 with an error field is a failure', async () => {
  const { fetchImpl } = fakeFetch(() => json(201, { error: 'API_INSUFFICIENT_FUNDS', message: 'The fund in your wallet is insufficient.' }));
  const a = createRodinAdapter({ fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  await assert.rejects(a.submit(req('rodin', 'image-to-3d', { images: ['/a.png'] }), KEY), (e: Error & { code?: string }) =>
    e.code === 'API_INSUFFICIENT_FUNDS' && /insufficient/.test(e.message));

  const noUuid = fakeFetch(() => json(201, { message: 'Submitted.', jobs: { uuids: [], subscription_key: 'k' } }));
  const b = createRodinAdapter({ fetchImpl: noUuid.fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  await assert.rejects(b.submit(req('rodin', 'image-to-3d', { images: ['/a.png'] }), KEY), /no task uuid/);

  const emptyErr = fakeFetch(() => json(201, { ...accepted, error: '' }));
  const c = createRodinAdapter({ fetchImpl: emptyErr.fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  assert.equal((await c.submit(req('rodin', 'image-to-3d', { images: ['/a.png'] }), KEY)).taskId, 'task-uuid-1');
});

test('rodin: agentic returns `job` (singular)', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(201, { uuid: 'ag-1', job: { uuids: ['j'], subscription_key: 'ag-key' }, producer: 'high-poly' }));
  const a = createRodinAdapter({ fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  const out = await a.submit({ ...req('rodin', 'image-to-3d', { images: ['/a.png'] }), options: { pipeline: 'agentic', route: 'n-gons' } }, KEY);
  assert.equal(calls[0].url, 'https://api.hyper3d.com/api/v2/rodin_agentic');
  const fd = calls[0].body as FormData;
  assert.equal(fd.get('tier'), 'standard');
  assert.equal(fd.get('export_type'), 'glb');
  assert.equal(fd.get('route'), 'n-gons');
  assert.equal(JSON.parse(out.handle).key, 'ag-key');
});

test('rodin: poll uses subscription_key for status and uuid for download', async () => {
  const handle = JSON.stringify({ uuid: 'task-uuid-1', key: 'sub-key-1', consumed: 0.5 });
  const seq = [
    json(201, { jobs: [{ uuid: 'j1', status: 'Waiting', queue_length: 3 }, { uuid: 'j2', status: 'Waiting' }] }),
    json(201, { jobs: [{ uuid: 'j1', status: 'Done' }, { uuid: 'j2', status: 'Generating' }] }),
    json(201, { jobs: [{ uuid: 'j1', status: 'Done' }, { uuid: 'j2', status: 'Done' }] }),
    json(201, { list: [{ name: 'base_basic_pbr.obj', url: 'https://f/a.obj' }, { name: 'preview.webp', url: 'https://f/p.webp' }, { name: 'model.glb', url: 'https://f/m.glb?sig' }] }),
    json(201, { jobs: [{ uuid: 'j1', status: 'Done' }, { uuid: 'j2', status: 'Failed' }] }),
    json(201, { error: 'NO_SUCH_TASK', message: 'expired' }),
  ];
  const { fetchImpl, calls } = fakeFetch((_c, i) => seq[i]);
  const a = createRodinAdapter({ fetchImpl, sleep: noSleep });
  assert.deepEqual(await a.poll(handle, KEY), { state: 'pending', progress: 0 });
  assert.deepEqual(calls[0].body, { subscription_key: 'sub-key-1' });
  assert.equal(calls[0].url, 'https://api.hyper3d.com/api/v2/status');
  const mid = await a.poll(handle, KEY);
  assert.equal(mid.state, 'running');
  assert.ok(mid.progress > 0 && mid.progress < 100);
  const done = await a.poll(handle, KEY);
  assert.equal(calls[3].url, 'https://api.hyper3d.com/api/v2/download');
  assert.deepEqual(calls[3].body, { task_uuid: 'task-uuid-1' });
  assert.equal(done.state, 'succeeded');
  assert.equal(done.outputs?.[0].format, 'glb');
  assert.equal(done.thumbnailUrl, 'https://f/p.webp');
  assert.equal(done.creditsUsed, 0.5);
  assert.equal((await a.poll(handle, KEY)).state, 'failed');
  const gone = await a.poll(handle, KEY);
  assert.equal(gone.state, 'failed');
  assert.match(gone.error ?? '', /NO_SUCH_TASK/);
});

test('rodin: synchronous images (JSON text-to-image, multipart edit)', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).toString('base64');
  const { fetchImpl, calls } = fakeFetch(() => json(201, { created: 1, data: [{ b64_json: png }], consumed: 0.5 }));
  const a = createRodinAdapter({ fetchImpl, readFile: fakeFiles().readFile, sleep: noSleep });
  const out = await a.submit({ ...req('rodin', 'text-to-image', { prompt: 'an owl' }), options: { size: '1024x1024' } }, KEY);
  assert.equal(calls[0].headers['content-type'], 'application/json');
  assert.deepEqual(calls[0].body, { prompt: 'an owl', size: '1024x1024' });
  const st = await a.poll(out.handle, KEY);
  assert.equal(st.state, 'succeeded');
  assert.equal(st.outputs?.[0].format, 'png');
  assert.equal(st.outputs?.[0].url, `data:image/png;base64,${png}`);
  assert.equal(calls.length, 1, 'no polling request for a synchronous result');

  await a.submit({ ...req('rodin', 'image-to-image', { prompt: 'add a moon', images: ['/c.png'] }), options: {} }, KEY);
  const fd = calls[1].body as FormData;
  assert.equal(fd.get('prompt'), 'add a moon');
  assert.equal(fd.getAll('images').length, 1);
  assert.equal(fd.get('size'), null, 'empty size = match input');
});

test('rodin: balance', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(200, { balance: 42.5 }));
  const b = await createRodinAdapter({ fetchImpl }).balance(KEY);
  assert.equal(calls[0].url, 'https://api.hyper3d.com/api/v2/check_balance');
  assert.deepEqual(b, { amount: 42.5, unit: 'credits' });
});

test('rodin: API access levels (Quick Start prerequisites)', async () => {
  const { rodinNeedsFullAccess, explainRodinError } = await import('../../electron/providers/rodin.ts');
  const r = (capability: Parameters<typeof req>[1], options: Record<string, unknown> = {}) => ({ ...req('rodin', capability), options });
  assert.equal(rodinNeedsFullAccess(r('image-to-3d')), false, 'default tier is Basic-safe');
  assert.equal(rodinNeedsFullAccess(r('image-to-3d', { tier: 'Gen-2.5-Extreme-Low' })), false);
  assert.equal(rodinNeedsFullAccess(r('text-to-3d', { tier: 'Gen-2.5-Low' })), false);
  assert.equal(rodinNeedsFullAccess(r('rig')), false, 'rigging is in Basic access');
  for (const tier of ['Gen-2.5-Medium', 'Gen-2.5-High', 'Gen-2.5-Extreme-High', 'Gen-2']) assert.equal(rodinNeedsFullAccess(r('image-to-3d', { tier })), true, tier);
  assert.equal(rodinNeedsFullAccess(r('image-to-3d', { pipeline: 'agentic' })), true);
  for (const c of ['retexture', 'low-poly', 'segment', 'text-to-image', 'image-to-image'] as const) assert.equal(rodinNeedsFullAccess(r(c)), true, c);
  assert.match(explainRodinError('API_NO_ACTIVE_SUBSCRIPTION', r('image-to-3d', { tier: 'Gen-2.5-Medium' })), /Gen-2\.5-Medium.*Gen-2\.5 Low.*Business/s);
  assert.match(explainRodinError('API_SUBSCRIPTION_PLAN_TOO_LOW', r('image-to-3d')), /doesn't include API access/);
});

test('rodin: a 201 rejection becomes a clear, coded ProviderError', async () => {
  const { fetchImpl } = fakeFetch(() => json(201, { error: 'API_NO_ACTIVE_SUBSCRIPTION', message: 'No active subscription.' }));
  const files = fakeFiles({ '/in/a.png': new Uint8Array([1]) });
  const a = createRodinAdapter({ fetchImpl, readFile: files.readFile, sleep: noSleep });
  await assert.rejects(
    a.submit({ ...req('rodin', 'image-to-3d', { images: ['/in/a.png'] }), options: { tier: 'Gen-2.5-High' } }, KEY),
    (e: any) => e.code === 'API_NO_ACTIVE_SUBSCRIPTION' && /Basic API access/.test(e.message) && /Nothing was charged/.test(e.message),
  );
});
