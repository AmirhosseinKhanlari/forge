// Shared helpers for the provider adapters: option resolution, generic field validation,
// HTTP with a single Retry-After retry, file encoding and output normalisation.
// Pure Node (no Electron). Never put API keys in error messages or logs.

import { readFile as fsReadFile } from 'node:fs/promises';
import type { Capability, CapabilityId, GenerationRequest, OptionField, TaskStatus } from '../../shared/types';
import type { AdapterDeps, FetchLike } from './types';

export type Opts = Record<string, unknown>;

/** AdapterDeps plus test hooks. Extra members are optional, so plain AdapterDeps still fits. */
export interface ExtDeps extends AdapterDeps {
  /** Used for Retry-After waits; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
}

export interface Ctx {
  provider: string;
  fetchImpl: FetchLike;
  readFile: (path: string) => Promise<Uint8Array>;
  sleep: (ms: number) => Promise<void>;
  /** Where the user can see tasks, used in "may have been created" errors. */
  taskListHint: string;
}

export function makeCtx(provider: string, taskListHint: string, deps?: ExtDeps): Ctx {
  return {
    provider,
    taskListHint,
    fetchImpl: deps?.fetchImpl ?? ((url, init) => globalThis.fetch(url, init)),
    readFile: deps?.readFile ?? (async (p) => new Uint8Array(await fsReadFile(p))),
    sleep: deps?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
  };
}

export class ProviderError extends Error {
  status?: number;
  code?: string;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.code = code;
  }
}

// ------------------------------------------------------------------ options

function coerce(field: OptionField, raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined;
  switch (field.type) {
    case 'number': {
      if (raw === '') return undefined;
      const n = typeof raw === 'number' ? raw : Number(raw);
      return Number.isFinite(n) ? n : raw; // leave junk for validation to report
    }
    case 'boolean':
      if (raw === 'true') return true;
      if (raw === 'false') return false;
      return raw;
    case 'tags':
      if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
      if (typeof raw === 'string') return raw.split(',').map((x) => x.trim()).filter(Boolean);
      return raw;
    default:
      return raw;
  }
}

function visible(field: OptionField, values: Opts): boolean {
  if (!field.showIf) return true;
  return Object.entries(field.showIf).every(([k, allowed]) => allowed.includes(values[k] as never));
}

/**
 * Resolve user options against a capability's fields: apply defaults, coerce types and drop
 * fields hidden by `showIf`. Several fields may share a key (e.g. ranges that depend on the
 * model); the first visible one wins. Iterates so showIf chains settle.
 */
export function resolveOptions(cap: Capability, options: Opts | undefined): Opts {
  const input = options ?? {};
  let resolved: Opts = {};
  for (let pass = 0; pass < 6; pass++) {
    const next: Opts = {};
    const seen = new Set<string>();
    for (const f of cap.fields) {
      if (seen.has(f.key) || !visible(f, resolved)) continue;
      seen.add(f.key);
      const v = coerce(f, input[f.key]);
      const value = v === undefined ? f.default : v;
      if (value !== undefined) next[f.key] = Array.isArray(value) ? [...value] : value;
    }
    const same = JSON.stringify(next) === JSON.stringify(resolved);
    resolved = next;
    if (same) break;
  }
  return resolved;
}

/** The visible field definition for a key, given resolved values (for range checks). */
function visibleField(cap: Capability, key: string, values: Opts): OptionField | undefined {
  return cap.fields.find((f) => f.key === key && visible(f, values));
}

/** Range / enum checks derived from the field schema. */
export function validateFields(cap: Capability, values: Opts): string[] {
  const errs: string[] = [];
  for (const key of Object.keys(values)) {
    const f = visibleField(cap, key, values);
    if (!f) continue;
    const v = values[key];
    if (f.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        errs.push(`${f.label} must be a number.`);
        continue;
      }
      if (f.min !== undefined && v < f.min) errs.push(`${f.label} must be at least ${f.min} (got ${v}).`);
      if (f.max !== undefined && v > f.max) errs.push(`${f.label} must be at most ${f.max} (got ${v}).`);
      if (f.step !== undefined && f.step >= 1 && !Number.isInteger(v)) errs.push(`${f.label} must be a whole number.`);
    } else if (f.type === 'boolean') {
      if (typeof v !== 'boolean') errs.push(`${f.label} must be on or off.`);
    } else if (f.type === 'select' && f.options) {
      if (!f.options.some((o) => o.value === String(v))) {
        errs.push(`${f.label}: "${String(v)}" is not one of ${f.options.map((o) => o.value || '(default)').join(', ')}.`);
      }
    } else if (f.type === 'tags') {
      if (!Array.isArray(v)) {
        errs.push(`${f.label} must be a list.`);
      } else if (f.options) {
        const bad = v.filter((x) => !f.options!.some((o) => o.value === String(x)));
        if (bad.length) errs.push(`${f.label}: unsupported value(s) ${bad.join(', ')}.`);
      }
    }
  }
  return errs;
}

/** Common input checks from Capability.inputs. Providers add specifics. */
export function validateInputs(cap: Capability, req: GenerationRequest, opts?: { promptMax?: number }): string[] {
  const errs: string[] = [];
  const images = req.images ?? [];
  const inp = cap.inputs;
  if (inp.images === 'one' && images.length > 1) errs.push(`${cap.label} takes one image (got ${images.length}).`);
  if (inp.maxImages !== undefined && images.length > inp.maxImages) {
    errs.push(`${cap.label} takes at most ${inp.maxImages} images (got ${images.length}).`);
  }
  if (inp.images === 'none' && images.length > 0) errs.push(`${cap.label} does not take images.`);
  const prompt = (req.prompt ?? '').trim();
  if (inp.prompt === 'required' && !prompt) errs.push(`${cap.label} needs a prompt.`);
  if (opts?.promptMax && prompt.length > opts.promptMax) {
    errs.push(`Prompt is ${prompt.length} characters; the limit is ${opts.promptMax}.`);
  }
  if (inp.model === 'required' && !req.modelPath && !req.inputTaskId) {
    errs.push(`${cap.label} needs a model (a local file or a previous task).`);
  }
  return errs;
}

export function findCap(caps: Capability[], id: CapabilityId, provider: string): Capability {
  const cap = caps.find((c) => c.id === id);
  if (!cap) throw new ProviderError(`${provider} does not support "${id}".`);
  return cap;
}

// ------------------------------------------------------------------ small value helpers

export const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
export const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
export const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
export const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

/** Copy only defined values. */
export function compact<T extends Record<string, unknown>>(o: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
}

export const round2 = (n: number): number => Math.round(n * 100) / 100;

// ------------------------------------------------------------------ files

export function extOf(path: string): string {
  const base = basename(path);
  const i = base.lastIndexOf('.');
  return i >= 0 ? base.slice(i + 1).toLowerCase() : '';
}

export function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

const IMAGE_MIME: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

export function imageMime(path: string, allowed: string[] = ['jpg', 'jpeg', 'png', 'webp']): string {
  const ext = extOf(path);
  if (!allowed.includes(ext) || !IMAGE_MIME[ext]) {
    throw new ProviderError(`Unsupported image type ".${ext}" for ${basename(path)}; use ${allowed.join(', ')}.`);
  }
  return IMAGE_MIME[ext];
}

const MODEL_MIME: Record<string, string> = {
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  obj: 'model/obj',
  stl: 'model/stl',
  fbx: 'application/octet-stream',
  usdz: 'model/vnd.usdz+zip',
  '3mf': 'model/3mf',
};
export const modelMime = (path: string): string => MODEL_MIME[extOf(path)] ?? 'application/octet-stream';

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

export function blobOf(bytes: Uint8Array, type: string): Blob {
  return new Blob([new Uint8Array(bytes)], { type });
}

export const MB = 1024 * 1024;

/** Format guess from a URL path or file name: "…/model.glb?sig" -> "glb". */
export function formatFromUrl(url: string, fallback = 'bin'): string {
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    /* plain name */
  }
  const ext = extOf(path);
  return ext && ext.length <= 5 ? ext : fallback;
}

export const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'exr', 'hdr'];

// ------------------------------------------------------------------ HTTP

export interface CallOpts {
  /** A create call: never auto-resubmitted after a timeout / network error / 5xx. */
  create?: boolean;
  timeoutMs?: number;
}

function parseRetryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const s = Number(h);
  if (Number.isFinite(s)) return Math.max(0, s);
  const t = Date.parse(h);
  return Number.isFinite(t) ? Math.max(0, (t - Date.now()) / 1000) : undefined;
}

function createdMaybe(ctx: Ctx, what: string): ProviderError {
  return new ProviderError(
    `${ctx.provider}: ${what} while creating the task. It may still have been created and charged, so Forge did not resubmit it. ` +
      `Check your ${ctx.taskListHint} before trying again.`,
  );
}

/**
 * fetch with: a timeout, one retry on 429 when Retry-After is present, and the
 * "never resubmit a create" rule for timeouts, network errors and 5xx responses.
 * Other statuses are returned to the caller.
 */
export async function call(ctx: Ctx, url: string, init: RequestInit, opts: CallOpts = {}): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? (opts.create ? 180_000 : 60_000);
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      const signal = typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(timeoutMs) : undefined;
      res = await ctx.fetchImpl(url, signal ? { ...init, signal } : init);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (opts.create) throw createdMaybe(ctx, `no response (${msg})`);
      throw new ProviderError(`${ctx.provider}: network error (${msg}).`);
    }
    if (res.status === 429) {
      const wait = parseRetryAfter(res.headers.get('retry-after'));
      if (attempt === 0 && wait !== undefined) {
        await ctx.sleep(Math.min(wait, 120) * 1000);
        continue;
      }
      const body = await safeJson(res);
      throw new ProviderError(`${ctx.provider}: rate limited (429). ${messageOf(body) ?? 'Try again later.'}`, 429);
    }
    if (res.status >= 500 && opts.create) throw createdMaybe(ctx, `server error ${res.status}`);
    return res;
  }
}

export async function safeJson(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 500);
  }
}

export function messageOf(body: unknown): string | undefined {
  if (body == null) return undefined;
  if (typeof body === 'string') return body;
  if (typeof body !== 'object') return String(body);
  const b = body as Record<string, unknown>;
  const parts = [b.message, b.error, b.detail, b.suggestion]
    .map((x) => (typeof x === 'string' ? x : x && typeof x === 'object' ? messageOf(x) : undefined))
    .filter(Boolean);
  return parts.length ? [...new Set(parts)].join(' — ') : undefined;
}

export function httpError(ctx: Ctx, res: Response, body: unknown, action: string): ProviderError {
  const hint =
    res.status === 401 ? ' Check the API key in Settings.' : res.status === 402 ? ' The account may be out of credits.' : '';
  return new ProviderError(`${ctx.provider}: ${action} failed (HTTP ${res.status}). ${messageOf(body) ?? ''}${hint}`.trim(), res.status);
}

export const bearer = (apiKey: string): Record<string, string> => ({ Authorization: `Bearer ${apiKey}` });

// ------------------------------------------------------------------ status helpers

export type Output = NonNullable<TaskStatus['outputs']>[number] & { expiresAt?: number };

export function clampProgress(p: unknown, fallback: number): number {
  const n = typeof p === 'number' ? p : Number(p);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function encodeHandle(o: Record<string, unknown>): string {
  return JSON.stringify(o);
}

export function decodeHandle<T>(handle: string, provider: string): T {
  try {
    const v = JSON.parse(handle);
    if (v && typeof v === 'object') return v as T;
  } catch {
    /* fallthrough */
  }
  throw new ProviderError(`${provider}: invalid task handle.`);
}
