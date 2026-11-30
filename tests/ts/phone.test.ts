import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_UPLOAD_BYTES, makeToken, routeFor, safeUploadName, sniffImage, startPhoneServer, stopPhoneServer, tokenMatches, validateUpload } from '../../electron/phone.ts';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]);
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(8)]);

test('tokens are 24 chars and compared exactly', () => {
  const t = makeToken();
  assert.equal(t.length, 24);
  assert.match(t, /^[A-Za-z0-9]+$/);
  assert.notEqual(makeToken(), t);
  assert.equal(tokenMatches(t, t), true);
  assert.equal(tokenMatches(t, t.slice(0, 23)), false);
  assert.equal(tokenMatches(t, t.slice(0, 23) + (t[23] === 'a' ? 'b' : 'a')), false);
});

test('routing: only /<token> (GET) and /<token>/upload (POST)', () => {
  const t = makeToken();
  assert.equal(routeFor(t, 'GET', `/${t}`), 'page');
  assert.equal(routeFor(t, 'GET', `/${t}/`), 'page');
  assert.equal(routeFor(t, 'GET', `/${t}?x=1`), 'page');
  assert.equal(routeFor(t, 'POST', `/${t}/upload`), 'upload');
  assert.equal(routeFor(t, 'GET', `/${t}/upload`), null);
  assert.equal(routeFor(t, 'POST', `/${t}`), null);
  assert.equal(routeFor(t, 'GET', '/'), null);
  assert.equal(routeFor(t, 'GET', '/favicon.ico'), null);
  assert.equal(routeFor(t, 'GET', `/${makeToken()}`), null);
  assert.equal(routeFor(t, 'GET', `/${t}/../etc`), null);
});

test('image sniffing by magic bytes', () => {
  assert.equal(sniffImage(JPEG)?.ext, 'jpg');
  assert.equal(sniffImage(PNG)?.ext, 'png');
  assert.equal(sniffImage(WEBP)?.ext, 'webp');
  assert.equal(sniffImage(HEIC)?.ext, 'heic');
  assert.equal(sniffImage(Buffer.from('<html>hello</html>')), null);
  assert.equal(sniffImage(Buffer.from('%PDF-1.7 aaaaaaaa')), null);
});

test('upload validation: size and type', () => {
  assert.equal(validateUpload(JPEG), null);
  assert.match(validateUpload(Buffer.alloc(0))!, /Empty/);
  assert.match(validateUpload(Buffer.from('#!/bin/sh\nrm -rf /'))!, /Only photos/);
  const big = Buffer.alloc(MAX_UPLOAD_BYTES + 1);
  JPEG.copy(big);
  assert.match(validateUpload(big)!, /25 MB/);
  assert.equal(safeUploadName('../../etc/IMG 0001.HEIC', 'heic'), 'IMG_0001.heic');
  assert.equal(safeUploadName('', 'jpg'), 'photo.jpg');
  assert.equal(safeUploadName('evil.sh', 'png'), 'evil.png');
});

test('server: serves the page, accepts images, rejects others, 404s everything else', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-phone-test-'));
  const got: { file: string; name: string }[] = [];
  const { url, qrSvg } = await startPhoneServer((file, name) => void got.push({ file, name }), { host: '127.0.0.1', uploadDir: dir });
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9]{24}$/);
    assert.match(qrSvg, /^<svg/);
    const page = await fetch(url);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /accept="image\/\*" capture="environment" multiple/);

    const origin = new URL(url).origin;
    assert.equal((await fetch(`${origin}/`)).status, 404);
    assert.equal((await fetch(`${origin}/nottoken`)).status, 404);
    assert.equal((await fetch(`${url}/upload`)).status, 404); // GET on upload

    const ok = await fetch(`${url}/upload`, { method: 'POST', headers: { 'X-Filename': encodeURIComponent('My photo.jpg') }, body: JPEG });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, name: 'My_photo.jpg' });
    assert.equal(got.length, 1);
    assert.equal(got[0].name, 'My_photo.jpg');
    assert.deepEqual(fs.readFileSync(got[0].file), JPEG);
    assert.ok(got[0].file.startsWith(dir));

    const bad = await fetch(`${url}/upload`, { method: 'POST', body: Buffer.from('not an image') });
    assert.equal(bad.status, 415);
    assert.equal(got.length, 1);

    const again = await startPhoneServer(() => {}, { host: '127.0.0.1', uploadDir: dir });
    assert.equal(again.url, url, 'a running server is reused');
  } finally {
    stopPhoneServer();
  }
});
