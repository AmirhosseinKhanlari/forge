import fs from 'node:fs';
import path from 'node:path';
import type {
  CostEstimate,
  GenerationRequest,
  ModelVersion,
  Project,
  ProviderId,
  TaskStatus,
} from '../shared/types.ts';
import { createProviders } from './providers/index.ts';
import type { ProviderAdapter } from './providers/types.ts';
import { requireKey } from './keys.ts';
import { addVersion, getProject, nextVersionPath, uid } from './store.ts';
import { call } from './worker.ts';
import { rodinNeedsFullAccess } from './providers/rodin.ts';
import { rodinAccessProblem, setRodinAccess } from './rodinAccess.ts';

/**
 * The generation hub: the only code path that spends provider credits.
 * Every paid call goes through requestApproval() first; the UI shows a cost card and
 * resolves it. Nothing is ever charged without an explicit "Approve" click.
 */

export const providers: Record<ProviderId, ProviderAdapter> = createProviders();

export interface ApprovalResult {
  ok: boolean;
  /** The request to run: the AI's proposal, or the user's edited version from the cost card. */
  req: GenerationRequest;
  edited: boolean;
}
type Approval = { resolve: (r: ApprovalResult) => void; req: GenerationRequest; estimate: CostEstimate; projectId?: string };
const approvals = new Map<string, Approval>();

export type ApprovalAsk = (requestId: string, req: GenerationRequest, estimate: CostEstimate) => void;

export function estimate(req: GenerationRequest): CostEstimate {
  return providers[req.provider].estimateCost(req);
}

export function validate(req: GenerationRequest): string[] {
  const prov = providers[req.provider];
  if (!prov) return [`Unknown provider ${req.provider}`];
  if (!prov.capabilities.some((c) => c.id === req.capability))
    return [`${prov.name} does not offer ${req.capability}`];
  const access = rodinAccessProblem(req);
  return [...prov.validate(req), ...(access ? [access] : [])];
}

/** Ask the UI for approval; resolves true only on an explicit user click. */
export function requestApproval(req: GenerationRequest, ask: ApprovalAsk, projectId?: string): { requestId: string; done: Promise<ApprovalResult> } {
  const requestId = uid(12);
  const est = estimate(req);
  const done = new Promise<ApprovalResult>((resolve) => approvals.set(requestId, { resolve, req, estimate: est, projectId }));
  ask(requestId, req, est);
  return { requestId, done };
}

/**
 * The user's click on a cost card. With `edited` (provider / options changed on the card), the
 * edited request is validated first; problems are thrown back to the card and nothing is approved.
 */
export function resolveApproval(
  requestId: string,
  ok: boolean,
  edited?: { provider?: GenerationRequest['provider']; options?: Record<string, unknown> },
): { ok: boolean; estimate?: CostEstimate } {
  const a = approvals.get(requestId);
  if (!a) return { ok: false };
  if (!ok) {
    approvals.delete(requestId);
    a.resolve({ ok: false, req: a.req, edited: false });
    return { ok: true };
  }
  let req = a.req;
  let changed = false;
  if (edited && (edited.provider || edited.options)) {
    const provider = edited.provider ?? a.req.provider;
    if (!providers[provider]?.capabilities.some((c) => c.id === a.req.capability))
      throw new Error(`${providers[provider]?.name ?? provider} can't do ${a.req.capability}.`);
    req = { ...a.req, provider, options: edited.options ?? a.req.options };
    // a model from another provider can't be reused as input
    if (provider !== a.req.provider) delete req.inputTaskId;
    const problems = validate(req);
    if (problems.length) throw new Error(problems.join(' · '));
    changed = provider !== a.req.provider || JSON.stringify(req.options) !== JSON.stringify(a.req.options);
  }
  approvals.delete(requestId);
  a.resolve({ ok: true, req, edited: changed });
  return { ok: true, estimate: estimate(req) };
}

/** Decline every open cost card of a project (e.g. when the user stops the AI). */
export function declineAll(projectId: string) {
  for (const [id, a] of approvals) {
    if (a.projectId === projectId) {
      approvals.delete(id);
      a.resolve({ ok: false, req: a.req, edited: false });
    }
  }
}

export function pendingApprovals(): string[] {
  return [...approvals.keys()];
}

function keyFor(id: ProviderId) {
  return requireKey(id);
}

async function download(url: string, dest: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status}) for ${path.basename(dest)}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

export interface RunOptions {
  onProgress?: (s: TaskStatus) => void;
  label?: string;
  signal?: AbortSignal;
}

/**
 * Submit an ALREADY-APPROVED request, wait for it, download the result into the project
 * and register a new model version. Image-only capabilities return image paths instead.
 */
export async function runApproved(
  projectId: string,
  req: GenerationRequest,
  opts: RunOptions = {},
): Promise<{ version?: ModelVersion; images?: string[]; status: TaskStatus; project: Project }> {
  const prov = providers[req.provider];
  const key = keyFor(req.provider);
  const problems = prov.validate(req);
  if (problems.length) throw new Error(problems.join('\n'));

  let submitted: { taskId: string; handle: string };
  try {
    submitted = await prov.submit(req, key);
  } catch (e: any) {
    // Rodin tells us the plan's API access level only by rejecting what it doesn't cover.
    if (req.provider === 'rodin' && e?.code === 'API_NO_ACTIVE_SUBSCRIPTION' && rodinNeedsFullAccess(req)) setRodinAccess('basic');
    throw e;
  }
  if (req.provider === 'rodin' && rodinNeedsFullAccess(req)) setRodinAccess('full');
  const { taskId, handle } = submitted;
  let status: TaskStatus = { state: 'pending', progress: 0 };
  const started = Date.now();
  let delay = 3000;
  while (true) {
    if (opts.signal?.aborted) {
      await prov.cancel(handle, key).catch(() => false);
      throw new Error('Canceled');
    }
    await new Promise((r) => setTimeout(r, delay));
    try {
      status = await prov.poll(handle, key);
    } catch (e) {
      // transient network trouble: keep polling, the task is already paid for
      if (Date.now() - started > 90 * 60_000) throw e;
      continue;
    }
    opts.onProgress?.(status);
    if (status.state === 'succeeded' || status.state === 'failed' || status.state === 'canceled') break;
    if (Date.now() - started > 90 * 60_000) throw new Error(`Still running after 90 min (task ${taskId}). Check ${prov.name}'s dashboard.`);
    delay = Math.min(10_000, delay + 1000);
  }
  if (status.state !== 'succeeded') throw new Error(status.error || `${prov.name} task ${status.state}`);

  const p = getProject(projectId);
  const outputs = status.outputs ?? [];

  // Image capabilities (text-to-image, image-to-image) produce reference images, not models.
  if (req.capability === 'text-to-image' || req.capability === 'image-to-image') {
    const images: string[] = [];
    for (const [i, o] of outputs.entries()) {
      const ext = (o.format || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
      const dest = path.join(p.dir, 'inputs', `${req.provider}-${taskId.slice(0, 8)}-${i + 1}.${ext}`);
      await download(o.url, dest);
      images.push(dest);
    }
    return { images, status, project: p };
  }

  // Prefer GLB for the viewer; also keep STL / 3MF / others next to it.
  const pick = (fmt: string) => outputs.find((o) => o.format.toLowerCase() === fmt);
  const primary = pick('glb') ?? pick('stl') ?? pick('obj') ?? pick('fbx') ?? outputs[0];
  if (!primary) throw new Error(`${prov.name} finished but returned no model files.`);

  const next = nextVersionPath(p, 'glb');
  const rawDir = path.join(p.dir, 'models', `${next.id}-${req.provider}`);
  fs.mkdirSync(rawDir, { recursive: true });
  for (const o of outputs) {
    const ext = o.format.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!ext || ['mtl'].includes(ext) && outputs.length > 4) continue;
    try {
      await download(o.url, path.join(rawDir, `${o.name ?? 'model'}.${ext}`.replace(/[^\w.\-]+/g, '_')));
    } catch {
      /* secondary formats are best effort */
    }
  }
  const primaryLocal = fs
    .readdirSync(rawDir)
    .map((f) => path.join(rawDir, f))
    .find((f) => f.toLowerCase().endsWith('.' + primary.format.toLowerCase()));
  if (!primaryLocal) throw new Error('Could not download the generated model.');

  // Normalise into the version GLB (Z-up, on the bed, centred) through the mesh worker.
  await call('transform', { in: primaryLocal, out: next.abs, ops: [], zUpFromYUp: primaryLocal.endsWith('.glb') || primaryLocal.endsWith('.gltf') });
  const stats = await call('info', { path: next.abs });
  if (status.thumbnailUrl) {
    await download(status.thumbnailUrl, path.join(p.dir, 'thumb.png')).catch(() => {});
  }
  const capLabel = prov.capabilities.find((c) => c.id === req.capability)?.label ?? req.capability;
  const version: ModelVersion = {
    id: next.id,
    label: opts.label ?? `${capLabel} · ${prov.name}`,
    file: next.file,
    createdAt: Date.now(),
    parent: p.activeVersion,
    source: 'generate',
    stats,
    provider: { id: req.provider, taskId, capability: req.capability },
  };
  const project = addVersion(projectId, version);
  return { version, status, project };
}
