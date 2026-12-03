import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grabFrame } from './camera.ts';
import { emitRaw } from './events.ts';
import { sendAlert } from './notify.ts';
import { childEnv, pythonBin, userDataFile } from './paths.ts';
import { isPrinting, onStatus } from './printer.ts';
import { getSettings } from './settings.ts';
import { call } from './worker.ts';

/**
 * On-device failure detector: while a print runs, score a camera frame every `intervalSec` seconds with
 * the open Obico model (onnxruntime, on this Mac, nothing uploaded), smooth the scores and alert when
 * they stay high. ALERT ONLY: it never pauses or stops a print, and it has no way to.
 *
 * The model (about 200 MB, AGPL-3.0) and onnxruntime are not shipped; setupDetector() fetches them
 * when the user clicks "Set up on-device detector" in Settings after reading what will be downloaded.
 */

export const DETECTOR_MODEL = {
  name: 'Obico failure detection model',
  file: 'model-weights-5a6b1be1fa.onnx',
  url: 'https://github.com/TheSpaghettiDetective/obico-server/releases/download/ml-models-2026-11-23/model-weights-5a6b1be1fa.onnx',
  source: 'github.com/TheSpaghettiDetective/obico-server (release ml-models-2026-11-23)',
  bytes: 202_223_918,
  sha256: '0a6ebd8e30dbf6a450c50f9c0a5406f04ba7eb1c99fd5996e888c78bb383b9aa',
  license: 'AGPL-3.0',
};

/** Obico's smoothing: an exponential average over ~12 frames; warn above LOW, failure above HIGH. */
const ALPHA = 2 / (12 + 1);
const WARMUP_MS = 3 * 60_000; // the first minutes (nearly empty bed, purge line) are not judged
const ALERT_GAP_MS = 10 * 60_000;

export interface DetectorState {
  runtime: boolean;
  model: boolean;
  ready: boolean;
  enabled: boolean;
  printing: boolean;
  intervalSec: number;
  threshold: number;
  lastAt?: number;
  lastScore?: number;
  smoothed?: number;
  level?: 'ok' | 'warning' | 'failure';
  error?: string;
  setup?: { stage: string; fraction: number; error?: string; done?: boolean };
  model_info: typeof DETECTOR_MODEL;
}

export const modelPath = () => path.join(path.dirname(userDataFile('x')), 'models', DETECTOR_MODEL.file);

let timer: NodeJS.Timeout | null = null;
let offStatus: (() => void) | null = null;
let printStart = 0;
let busy = false;
let smoothed = 0;
let lastAt = 0;
let lastScore: number | undefined;
let lastError: string | undefined;
let lastAlertAt = 0;
let runtimeOk: boolean | null = null;
let setup: DetectorState['setup'];

function cfg() {
  const d = getSettings().detector;
  return {
    enabled: !!d?.enabled,
    intervalSec: Math.max(10, Number(d?.intervalSec) || 30),
    threshold: Math.min(1.5, Math.max(0.15, Number(d?.threshold) || 0.38)),
  };
}

/** Pure smoothing step (exported for tests). */
export function smooth(prev: number, score: number, alpha = ALPHA): number {
  return prev + alpha * (score - prev);
}

export function levelFor(v: number, threshold: number): 'ok' | 'warning' | 'failure' {
  if (v >= threshold * 2) return 'failure';
  if (v >= threshold) return 'warning';
  return 'ok';
}

async function checkRuntime(): Promise<boolean> {
  try {
    const r = await call<{ runtime: boolean }>('detectorStatus', {}, 60_000);
    runtimeOk = r.runtime;
  } catch {
    runtimeOk = false;
  }
  return runtimeOk;
}

export async function detectorState(): Promise<DetectorState> {
  const c = cfg();
  if (runtimeOk === null) await checkRuntime();
  const model = fs.existsSync(modelPath());
  return {
    runtime: !!runtimeOk,
    model,
    ready: !!runtimeOk && model,
    ...c,
    printing: isPrinting(),
    lastAt: lastAt || undefined,
    lastScore,
    smoothed: lastAt ? Math.round(smoothed * 1000) / 1000 : undefined,
    level: lastAt ? levelFor(smoothed, c.threshold) : undefined,
    error: lastError,
    setup,
    model_info: DETECTOR_MODEL,
  };
}

export function startDetector() {
  if (timer) return;
  timer = setInterval(() => void tick(), 5_000);
  offStatus = onStatus(() => {
    if (!isPrinting()) {
      printStart = 0;
      smoothed = 0;
    } else if (!printStart) printStart = Date.now();
  });
}

export function stopDetector() {
  if (timer) clearInterval(timer);
  timer = null;
  offStatus?.();
  offStatus = null;
}

async function tick() {
  const c = cfg();
  if (!c.enabled || busy || !isPrinting()) return;
  if (!printStart) printStart = Date.now();
  if (Date.now() - printStart < WARMUP_MS) return;
  if (Date.now() - lastAt < c.intervalSec * 1000) return;
  if (!fs.existsSync(modelPath())) return;
  busy = true;
  lastAt = Date.now();
  try {
    const frame = await grabFrame(path.join(os.tmpdir(), 'forge-detector', 'frame.jpg'));
    const r = await scoreImage(frame);
    lastScore = r.score;
    smoothed = smooth(smoothed, r.score);
    lastError = undefined;
    const level = levelFor(smoothed, c.threshold);
    emitRaw('detector:state', await detectorState());
    if (level !== 'ok' && Date.now() - lastAlertAt > ALERT_GAP_MS) {
      lastAlertAt = Date.now();
      const keep = saveAlertFrame(frame);
      await sendAlert({
        title: level === 'failure' ? 'Print may be failing' : 'Print looks off',
        message: `The on-device detector sees ${level === 'failure' ? 'a likely failure (spaghetti or detached part)' : 'something that may be going wrong'} (score ${smoothed.toFixed(2)}). Check the printer. Forge has not paused or stopped the print.`,
        imagePath: keep,
        level,
        ntfyTopic: getSettings().monitor?.ntfyTopic?.trim() || undefined,
      });
    }
  } catch (e: any) {
    lastError = String(e?.message ?? e);
  } finally {
    busy = false;
  }
}

function saveAlertFrame(frame: string): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const d = new Date();
  const dir = path.join(os.homedir(), 'Forge', 'Monitor', `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `detector-${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}.jpg`);
  fs.copyFileSync(frame, out);
  return out;
}

/** Score one image (a camera frame or a photo the user picks to try the detector). */
export async function scoreImage(image: string): Promise<{ score: number; detections: { confidence: number; box: number[] }[]; size: number[] }> {
  if (!fs.existsSync(modelPath())) throw new Error('The detector model is not downloaded yet. Use "Set up on-device detector" first.');
  return call('detectFailure', { image, model: modelPath() }, 120_000);
}

// ---------------------------------------------------------------- setup (user-initiated)

function progress(stage: string, fraction: number, extra: Partial<NonNullable<DetectorState['setup']>> = {}) {
  setup = { stage, fraction, ...extra };
  emitRaw('detector:setup', setup);
}

function pipInstall(): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(pythonBin(), ['-m', 'pip', 'install', '--disable-pip-version-check', 'onnxruntime'], { env: childEnv() });
    let err = '';
    p.stderr.on('data', (d) => (err += String(d)));
    p.stdout.on('data', () => progress('Installing onnxruntime', 0.05));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`pip install onnxruntime failed: ${err.trim().split('\n').slice(-3).join(' ')}`))));
  });
}

async function download(dest: string) {
  const part = `${dest}.part`;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const res = await fetch(DETECTOR_MODEL.url, { redirect: 'follow', signal: AbortSignal.timeout(30 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || DETECTOR_MODEL.bytes;
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(part);
  let got = 0;
  let lastEmit = 0;
  try {
    for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
      hash.update(chunk);
      got += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      if (Date.now() - lastEmit > 300) {
        lastEmit = Date.now();
        progress(`Downloading model (${Math.round(got / 1e6)} of ${Math.round(total / 1e6)} MB)`, 0.1 + 0.85 * (got / total));
      }
    }
  } finally {
    await new Promise((r) => out.end(r));
  }
  const digest = hash.digest('hex');
  if (digest !== DETECTOR_MODEL.sha256) {
    fs.rmSync(part, { force: true });
    throw new Error('The downloaded model does not match its published checksum, so it was discarded.');
  }
  fs.renameSync(part, dest);
}

/** Install onnxruntime into Forge's Python and download + verify the model. Only called from the Settings button. */
export async function setupDetector(): Promise<DetectorState> {
  try {
    progress('Checking', 0);
    if (!(await checkRuntime())) {
      progress('Installing onnxruntime', 0.02);
      await pipInstall();
      if (!(await checkRuntime())) throw new Error('onnxruntime installed but cannot be loaded by Forge’s Python.');
    }
    if (!fs.existsSync(modelPath())) await download(modelPath());
    progress('Ready', 1, { done: true });
  } catch (e: any) {
    progress('Setup failed', 0, { error: String(e?.message ?? e) });
  }
  return detectorState();
}

/** Remove the downloaded model (to the Trash, not deleted outright). */
export async function removeDetectorModel(trash: (p: string) => Promise<void>): Promise<DetectorState> {
  if (fs.existsSync(modelPath())) await trash(modelPath());
  return detectorState();
}
