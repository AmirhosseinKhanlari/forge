import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';

/**
 * Phone companion: a tiny HTTP server on the LAN so the user can scan a QR code and send photos
 * from their phone straight into Forge. Only /<token> and /<token>/upload exist (random 24-char
 * token); everything else is 404. Images only (checked by magic bytes), 25 MB per file. Stops by
 * itself after 30 minutes without requests. No Electron imports so it can be unit-tested.
 */

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const IDLE_MS = 30 * 60_000;
const TOKEN_LEN = 24;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

let server: http.Server | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let current: { url: string; qrSvg: string } | null = null;

export function makeToken(): string {
  const bytes = crypto.randomBytes(TOKEN_LEN);
  let t = '';
  for (let i = 0; i < TOKEN_LEN; i++) t += ALPHABET[bytes[i] % ALPHABET.length];
  return t;
}

/** Constant-time token check. */
export function tokenMatches(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Route a request path: 'page', 'upload' or null (→ 404). */
export function routeFor(token: string, method: string, rawUrl: string): 'page' | 'upload' | null {
  const p = (rawUrl.split('?')[0] ?? '').replace(/\/+$/, '');
  const m = p.match(/^\/([^/]+)(\/upload)?$/);
  if (!m || !tokenMatches(token, m[1])) return null;
  if (!m[2]) return method === 'GET' ? 'page' : null;
  return method === 'POST' ? 'upload' : null;
}

/** Image type from magic bytes, or null. */
export function sniffImage(b: Buffer): { ext: 'jpg' | 'png' | 'webp' | 'heic'; mime: string } | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: 'png', mime: 'image/png' };
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  if (b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp') {
    const brand = b.toString('ascii', 8, 12);
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1'].includes(brand)) return { ext: 'heic', mime: 'image/heic' };
  }
  return null;
}

/** Check an upload: size limit and image magic bytes. Returns an error message or null. */
export function validateUpload(b: Buffer): string | null {
  if (b.length === 0) return 'Empty file.';
  if (b.length > MAX_UPLOAD_BYTES) return 'File is larger than 25 MB.';
  if (!sniffImage(b)) return 'Only photos (JPEG, PNG, HEIC, WebP) can be sent.';
  return null;
}

/** A safe local file name for an upload (keeps a readable stem, forces the sniffed extension). */
export function safeUploadName(original: string, ext: string): string {
  const stem = path.basename(original || 'photo').replace(/\.[^.]*$/, '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'photo';
  return `${stem}.${ext}`;
}

/** The Mac's LAN IPv4 (Wi-Fi/Ethernet), preferring private ranges. */
export function lanAddress(): string | null {
  const nets = os.networkInterfaces();
  const candidates: { name: string; address: string }[] = [];
  for (const [name, addrs] of Object.entries(nets)) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      if (/^(utun|bridge|awdl|llw|vmnet|vboxnet|docker)/.test(name)) continue;
      candidates.push({ name, address: a.address });
    }
  }
  const isPrivate = (ip: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  candidates.sort((x, y) => Number(isPrivate(y.address)) - Number(isPrivate(x.address)) || Number(y.name === 'en0') - Number(x.name === 'en0'));
  return candidates[0]?.address ?? null;
}

function resetIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => stopPhoneServer(), IDLE_MS);
  idleTimer.unref?.();
}

export async function startPhoneServer(
  onUpload: (file: string, name: string) => Promise<void> | void,
  opts: { host?: string; uploadDir?: string } = {},
): Promise<{ url: string; qrSvg: string }> {
  if (server && current) {
    resetIdle();
    return current;
  }
  const host = opts.host ?? lanAddress();
  if (!host) throw new Error("Your Mac isn't on a Wi-Fi or Ethernet network, so the phone can't reach it.");
  const dir = opts.uploadDir ?? path.join(os.tmpdir(), 'forge-phone');
  fs.mkdirSync(dir, { recursive: true });
  const token = makeToken();

  const srv = http.createServer((req, res) => {
    resetIdle();
    const route = routeFor(token, req.method ?? 'GET', req.url ?? '/');
    if (route === 'page') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src blob:; connect-src 'self'",
        'Referrer-Policy': 'no-referrer',
      });
      res.end(PAGE(token));
      return;
    }
    if (route === 'upload') return void handleUpload(req, res, dir, onUpload);
    req.resume();
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });
  srv.requestTimeout = 5 * 60_000;
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, host, () => resolve());
  });
  const port = (srv.address() as { port: number }).port;
  const url = `http://${host}:${port}/${token}`;
  const qrSvg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  server = srv;
  current = { url, qrSvg };
  resetIdle();
  return current;
}

export function stopPhoneServer() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  server?.close();
  server?.closeAllConnections?.();
  server = null;
  current = null;
}

function reply(res: http.ServerResponse, status: number, body: object) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function handleUpload(req: http.IncomingMessage, res: http.ServerResponse, dir: string, onUpload: (file: string, name: string) => Promise<void> | void) {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > MAX_UPLOAD_BYTES) {
    reply(res, 413, { ok: false, error: 'File is larger than 25 MB.' });
    req.destroy();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let aborted = false;
  req.on('data', (c: Buffer) => {
    if (aborted) return;
    size += c.length;
    if (size > MAX_UPLOAD_BYTES) {
      aborted = true;
      reply(res, 413, { ok: false, error: 'File is larger than 25 MB.' });
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('end', async () => {
    if (aborted) return;
    const buf = Buffer.concat(chunks);
    const err = validateUpload(buf);
    if (err) return reply(res, 415, { ok: false, error: err });
    let original = 'photo';
    try {
      original = decodeURIComponent(String(req.headers['x-filename'] ?? 'photo'));
    } catch {
      /* keep default */
    }
    const kind = sniffImage(buf)!;
    const name = safeUploadName(original, kind.ext);
    const file = path.join(dir, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${name}`);
    try {
      fs.writeFileSync(file, buf);
      await onUpload(file, name);
      reply(res, 200, { ok: true, name });
    } catch (e: any) {
      reply(res, 500, { ok: false, error: String(e?.message ?? 'Forge could not take the photo.') });
    }
  });
  req.on('error', () => reply(res, 400, { ok: false, error: 'Upload interrupted.' }));
}

const PAGE = (token: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Send to Forge</title>
<style>
:root{--bg:#f5f4f1;--fg:#1c1b19;--muted:#6b6862;--card:#fff;--accent:#ea580c;--ok:#15803d;--err:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#151514;--fg:#f2f0ec;--muted:#a19d96;--card:#22211f;--ok:#4ade80;--err:#f87171}}
*{box-sizing:border-box}body{margin:0;font:16px/1.4 -apple-system,system-ui,sans-serif;background:var(--bg);color:var(--fg);padding:24px 16px calc(24px + env(safe-area-inset-bottom))}
h1{font-size:22px;margin:0 0 4px}p{color:var(--muted);margin:0 0 20px}
label.pick{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;min-height:120px;border-radius:18px;background:linear-gradient(135deg,#ff6b2c,#c2410c);color:#fff;font-size:20px;font-weight:600;cursor:pointer;text-align:center;padding:16px}
input[type=file]{position:absolute;opacity:0;width:1px;height:1px}
#grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:20px}
.t{position:relative;aspect-ratio:1;border-radius:12px;overflow:hidden;background:var(--card)}
.t img{width:100%;height:100%;object-fit:cover;display:block}
.t span{position:absolute;left:0;right:0;bottom:0;font-size:12px;padding:4px 6px;background:rgba(0,0,0,.55);color:#fff}
.t.ok span{background:rgba(21,128,61,.85)}.t.err span{background:rgba(185,28,28,.85)}
</style></head><body>
<h1>Send photos to Forge</h1>
<p>Photos go straight to the Forge app on your Mac.</p>
<label class="pick">📷 Take photo / choose photos<input id="f" type="file" accept="image/*" capture="environment" multiple></label>
<div id="grid"></div>
<script>
const f=document.getElementById('f'),grid=document.getElementById('grid');
f.addEventListener('change',async()=>{const files=[...f.files];f.value='';for(const file of files){await send(file)}});
async function send(file){
  const d=document.createElement('div');d.className='t';const img=document.createElement('img');
  img.src=URL.createObjectURL(file);const s=document.createElement('span');s.textContent='Sending…';
  d.append(img,s);grid.prepend(d);
  if(file.size>${MAX_UPLOAD_BYTES}){d.className='t err';s.textContent='Over 25 MB';return}
  try{const r=await fetch('/${token}/upload',{method:'POST',headers:{'X-Filename':encodeURIComponent(file.name||'photo')},body:file});
    const j=await r.json().catch(()=>({}));
    if(r.ok&&j.ok){d.className='t ok';s.textContent='Sent to Forge ✓'}else{d.className='t err';s.textContent=j.error||('Error '+r.status)}}
  catch(e){d.className='t err';s.textContent='Not sent: check Wi-Fi'}
}
</script></body></html>`;
