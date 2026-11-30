import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { getKey } from './keys.ts';
import { childEnv } from './paths.ts';
import { getConnection, printerInfo } from './printer.ts';
import { cameraAuthPacket, extractFirstJpeg, isJpeg, redact, rtspUrl } from './bambu-protocol.ts';

/**
 * One JPEG from the printer camera on the LAN.
 * - X1 / X1E / X2D / H2 / P2S: RTSPS on port 322, read with ffmpeg ("LAN Only Liveview" must be on).
 * - P1P / P1S / A1 / A1 mini: TLS socket on port 6000 that pushes framed JPEGs.
 * - Unknown model: try RTSPS, then port 6000.
 * The access code is never logged; error text is scrubbed before it is returned.
 */

const TIMEOUT_MS = 15_000;

export async function grabFrame(outPath: string): Promise<string> {
  const c = getConnection();
  const code = getKey('bambu');
  if (!c || !code) throw new Error('Add the printer IP, serial and access code in Settings → Printer first.');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const kind = printerInfo()?.camera ?? 'auto';
  try {
    if (kind === 'tcp6000') return await grabTcp(c.host, code, outPath);
    if (kind === 'rtsp') return await grabRtsp(c.host, code, outPath);
    try {
      return await grabRtsp(c.host, code, outPath);
    } catch (first: any) {
      try {
        return await grabTcp(c.host, code, outPath);
      } catch (second: any) {
        throw new Error(`RTSPS: ${first?.message ?? first}; port 6000: ${second?.message ?? second}`);
      }
    }
  } catch (e: any) {
    throw new Error(`Couldn't get a camera frame: ${redact(String(e?.message ?? e), [code])}`);
  }
}

function ffmpegBin(): string {
  return fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg';
}

function grabRtsp(host: string, code: string, outPath: string): Promise<string> {
  const url = rtspUrl(host, code);
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-y', '-i', url, '-frames:v', '1', '-q:v', '3', outPath];
    const p = spawn(ffmpegBin(), args, { env: childEnv(), stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err = (err + d.toString()).slice(-2000)));
    const t = setTimeout(() => {
      p.kill('SIGKILL');
      reject(new Error('no video from the printer within 15 s (is LAN Only Liveview on?)'));
    }, TIMEOUT_MS);
    p.on('error', (e: any) => {
      clearTimeout(t);
      reject(new Error(e?.code === 'ENOENT' ? 'ffmpeg is not installed (brew install ffmpeg)' : String(e?.message ?? e)));
    });
    p.on('close', (rc) => {
      clearTimeout(t);
      if (rc === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return resolve(outPath);
      reject(new Error(`ffmpeg failed (exit ${rc}): ${redact(err.trim().split('\n').slice(-3).join(' '), [code, url])}`));
    });
  });
}

function grabTcp(host: string, code: string, outPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let done = false;
    const sock = tls.connect({ host, port: 6000, rejectUnauthorized: false, timeout: TIMEOUT_MS }, () => {
      sock.write(cameraAuthPacket('bblp', code));
    });
    const finish = (err: Error | null, file?: string) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      sock.destroy();
      if (err) reject(err);
      else resolve(file!);
    };
    const t = setTimeout(() => finish(new Error('no image from the printer camera within 15 s')), TIMEOUT_MS);
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      try {
        const jpeg = extractFirstJpeg(buf);
        if (!jpeg) return;
        if (!isJpeg(jpeg)) return finish(new Error('camera sent an incomplete image'));
        fs.writeFileSync(outPath, jpeg);
        finish(null, outPath);
      } catch (e: any) {
        finish(new Error(String(e?.message ?? e)));
      }
    });
    sock.on('timeout', () => finish(new Error('camera connection timed out')));
    sock.on('error', (e) => finish(new Error(e.message)));
    sock.on('close', () => finish(new Error('the camera closed the connection (wrong access code?)')));
  });
}
