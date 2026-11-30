import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { nativeImage } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MonitorEvent } from '../shared/types.ts';
import { grabFrame } from './camera.ts';
import { emitRaw } from './events.ts';
import { sendAlert } from './notify.ts';
import { childEnv } from './paths.ts';
import { getStatus, isPrinting, onStatus } from './printer.ts';
import { getSettings } from './settings.ts';

/**
 * Print monitor: while the printer is printing and Settings → monitor is on, grab a camera
 * frame every `intervalMin` minutes and ask Claude (Haiku) whether the print looks fine.
 * Failures and warnings raise a macOS notification and an optional ntfy.sh phone push.
 * ALERT ONLY: the monitor never pauses or stops the print.
 */

const TICK_MS = 30_000;
const ALERT_GAP_MS = 10 * 60_000;
const JUDGE_TIMEOUT_MS = 120_000;

let timer: NodeJS.Timeout | null = null;
let offStatus: (() => void) | null = null;
let wasPrinting = false;
let checking = false;
let lastCheckAt = 0;
let lastAlertAt = 0;
let lastAlertVerdict: MonitorEvent['verdict'] | null = null;
let last: MonitorEvent | null = null;

function monitorSettings(): { enabled: boolean; intervalMin: number; ntfyTopic?: string } {
  const m = getSettings().monitor;
  return { enabled: !!m?.enabled, intervalMin: Math.max(1, Number(m?.intervalMin) || 5), ntfyTopic: m?.ntfyTopic?.trim() || undefined };
}

export function startMonitor() {
  if (timer) return;
  timer = setInterval(() => void tick(), TICK_MS);
  offStatus = onStatus(() => void tick());
  void tick();
}

export function stopMonitor() {
  if (timer) clearInterval(timer);
  timer = null;
  offStatus?.();
  offStatus = null;
  wasPrinting = false;
}

export function monitorState(): {
  running: boolean;
  enabled: boolean;
  printing: boolean;
  checking: boolean;
  intervalMin: number;
  lastCheckAt?: number;
  nextCheckAt?: number;
  last?: MonitorEvent;
} {
  const s = monitorSettings();
  const printing = isPrinting();
  return {
    running: !!timer,
    enabled: s.enabled,
    printing,
    checking,
    intervalMin: s.intervalMin,
    lastCheckAt: lastCheckAt || undefined,
    nextCheckAt: timer && s.enabled && printing && lastCheckAt ? lastCheckAt + s.intervalMin * 60_000 : undefined,
    last: last ?? undefined,
  };
}

async function tick() {
  const s = monitorSettings();
  const printing = isPrinting();
  if (!printing) {
    wasPrinting = false;
    return;
  }
  if (!wasPrinting) {
    // a print just started (or we just started watching): first look after one interval,
    // so the nearly empty bed of the first layers isn't judged
    wasPrinting = true;
    lastCheckAt = Date.now();
    return;
  }
  if (!s.enabled || checking) return;
  if (Date.now() - lastCheckAt < s.intervalMin * 60_000) return;
  lastCheckAt = Date.now();
  checking = true;
  try {
    const ev = await checkOnce();
    last = ev;
    emitRaw('printer:monitor', ev);
    if (ev.verdict === 'failure' || ev.verdict === 'warning') await maybeAlert(ev, s.ntfyTopic);
  } finally {
    checking = false;
  }
}

function framePath(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  return path.join(os.homedir(), 'Forge', 'Monitor', day, `frame-${time}.jpg`);
}

async function checkOnce(): Promise<MonitorEvent> {
  const at = Date.now();
  let frame: string;
  try {
    frame = await grabFrame(framePath(new Date(at)));
  } catch (e: any) {
    return { at, verdict: 'unknown', detail: String(e?.message ?? e) };
  }
  try {
    const { verdict, detail } = await judgeFrame(frame);
    return { at, framePath: frame, verdict, detail };
  } catch (e: any) {
    return { at, framePath: frame, verdict: 'unknown', detail: `Couldn't judge the frame: ${e?.message ?? e}` };
  }
}

const INSTRUCTION = (ctx: string) =>
  [
    'This is a frame from the camera inside a 3D printer (Bambu Lab, FDM) that is printing right now.',
    ctx,
    'Judge whether the print is going well. Failure signs: spaghetti or loose filament strands, a part knocked over or detached from the bed,',
    'a blob of plastic stuck on the nozzle, an obvious layer shift, or an empty bed although the print is well under way.',
    'Use "warning" for things that may become a failure (heavy stringing, warping/curling corners, a small blob, poor first layers),',
    '"failure" only when the print is clearly ruined, and "ok" when it looks normal. A dark or blurry frame you cannot judge is "warning" with that detail.',
    'Answer with strict JSON only, no other text: {"verdict":"ok|warning|failure","detail":"one short sentence of what you see"}',
  ].join(' ');

function printContext(): string {
  const st = getStatus();
  const parts: string[] = [];
  if (st.file) parts.push(`File: ${st.file}.`);
  if (st.progress !== undefined) parts.push(`Progress: ${st.progress}%.`);
  if (st.layer !== undefined && st.totalLayers) parts.push(`Layer ${st.layer} of ${st.totalLayers}.`);
  if (st.layer !== undefined && st.layer < 5) parts.push('It is still on the first layers, so very little plastic on the bed is normal.');
  return parts.join(' ');
}

/** Smaller image = fewer tokens; 1280 px wide is plenty to see a failed print. */
function imageForModel(file: string): { data: string; mediaType: 'image/jpeg' } {
  try {
    const img = nativeImage.createFromPath(file);
    if (!img.isEmpty()) {
      const { width } = img.getSize();
      const out = width > 1280 ? img.resize({ width: 1280, quality: 'good' }) : img;
      return { data: out.toJPEG(85).toString('base64'), mediaType: 'image/jpeg' };
    }
  } catch {
    /* fall back to the raw file */
  }
  return { data: fs.readFileSync(file).toString('base64'), mediaType: 'image/jpeg' };
}

export function parseVerdict(text: string): { verdict: MonitorEvent['verdict']; detail: string } {
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const j = JSON.parse(m[0]);
      const v = String(j.verdict ?? '').toLowerCase();
      if (v === 'ok' || v === 'warning' || v === 'failure') return { verdict: v, detail: String(j.detail ?? '').slice(0, 500) || v };
    } catch {
      /* not JSON */
    }
  }
  return { verdict: 'unknown', detail: `Unclear answer from the model: ${text.slice(0, 200)}` };
}

async function judgeFrame(file: string): Promise<{ verdict: MonitorEvent['verdict']; detail: string }> {
  const img = imageForModel(file);
  const msg: SDKUserMessage = {
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } },
        { type: 'text', text: INSTRUCTION(printContext()) },
      ],
    },
    parent_tool_use_id: null,
  };
  const abort = new AbortController();
  const t = setTimeout(() => abort.abort(), JUDGE_TIMEOUT_MS);
  const q = query({
    prompt: (async function* () {
      yield msg;
    })(),
    options: {
      model: 'haiku',
      tools: [],
      settingSources: [],
      persistSession: false,
      maxTurns: 1,
      abortController: abort,
      env: childEnv({ CLAUDE_AGENT_SDK_CLIENT_APP: 'forge/0.1.0' }),
    },
  });
  let text = '';
  try {
    for await (const m of q) {
      if (m.type === 'assistant' && !m.parent_tool_use_id) {
        const t2 = (m.message.content as any[]).filter((b) => b.type === 'text').map((b) => b.text).join('');
        if (t2) text = t2;
      } else if (m.type === 'result') {
        if (m.subtype === 'success' && typeof (m as any).result === 'string' && (m as any).result) text = (m as any).result;
        else if (m.subtype !== 'success' && !text) throw new Error((m as any).errors?.join?.('; ') ?? m.subtype);
        break;
      }
    }
  } finally {
    clearTimeout(t);
    try {
      q.close();
    } catch {
      /* already closed */
    }
  }
  return parseVerdict(text);
}

async function maybeAlert(ev: MonitorEvent, ntfyTopic?: string) {
  const now = Date.now();
  const escalation = ev.verdict === 'failure' && lastAlertVerdict === 'warning';
  if (now - lastAlertAt < ALERT_GAP_MS && !escalation) return;
  lastAlertAt = now;
  lastAlertVerdict = ev.verdict;
  const st = getStatus();
  const where = st.progress !== undefined ? ` (${st.progress}%${st.layer !== undefined ? `, layer ${st.layer}` : ''})` : '';
  await sendAlert({
    title: ev.verdict === 'failure' ? `Print may have failed${where}` : `Check your print${where}`,
    message: `${ev.detail} Forge has not paused the print.`,
    imagePath: ev.framePath,
    level: ev.verdict === 'failure' ? 'failure' : 'warning',
    ntfyTopic,
  });
}
