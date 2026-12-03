import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { CapabilityId, ConnectorSpec, GenerationRequest, ProviderId, SliceResult } from '../../shared/types.ts';
import * as rd from '../readiness.ts';
import * as asm from '../assembly.ts';
import * as cal from '../calibration.ts';
import * as printer from '../printer.ts';
import * as plog from '../printlog.ts';
import * as studio from '../studio.ts';
import * as sup from '../supports.ts';
import { sliceAndAnalyze } from '../readiness.ts';
import { getProject, projectPath, updateComment, updateProject, uid } from '../store.ts';
import { estimate, providers, requestApproval, runApproved, validate } from '../hub.ts';
import { getKey, hasKey } from '../keys.ts';
import { fitRodinToAccess, rodinAccessLine } from '../rodinAccess.ts';
import {
  analyze,
  currentFile,
  exportModel,
  lastSliceFor,
  listPrinters,
  meshEdit,
  openInBambu,
  printerFor,
  runMeshPython,
  activeProtect,
  viewerSnapshot,
} from '../ops.ts';
import * as cu from '../computer.ts';
import { getSettings } from '../settings.ts';
import { emit } from '../events.ts';
import { list3mf, view3mf } from '../threemf.ts';
import { generateFins, removeFins } from '../fins.ts';
import * as feat from '../features.ts';
import * as inventory from '../inventory.ts';
import { scoreImage, detectorState } from '../detector.ts';
import type { Turn } from './session.ts';

/**
 * Forge's agent tools. Defined once (zod shape + handler) and exposed to both backends:
 * Claude via the Agent SDK's in-process MCP server, OpenAI via function calling.
 */

export interface ToolCtx {
  projectId: string;
  turn: Turn;
  signal?: AbortSignal;
}

export interface ToolOutput {
  text: string;
  images?: string[]; // absolute PNG/JPG paths shown to the model
  isError?: boolean;
}

export interface ForgeTool {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  run: (args: any, ctx: ToolCtx) => Promise<ToolOutput>;
}

export const lastSlice = new Map<string, SliceResult>();

const PROVIDER = z.enum(['meshy', 'rodin', 'tripo']);
const CAPABILITY = z.enum([
  'image-to-3d', 'multi-image-to-3d', 'text-to-3d', 'text-to-3d-refine', 'retexture', 'remesh', 'print-repair',
  'print-multicolor', 'print-split', 'relief', 'rig', 'animate', 'text-to-image', 'image-to-image', 'low-poly',
  'segment', 'convert',
]);

const json = (v: unknown) => JSON.stringify(v, null, 1);
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

function statsLine(s: any): string {
  if (!s) return '';
  const e = s.extents?.map((x: number) => round(x)).join(' × ');
  return `${e} mm, ${s.faces?.toLocaleString()} faces, ${s.watertight ? 'watertight' : 'NOT watertight'}, ${s.bodies} bod${s.bodies === 1 ? 'y' : 'ies'}, ${round(s.volumeCm3)} cm³`;
}

function newestImages(projectId: string, n = 4): string[] {
  const p = getProject(projectId);
  const dir = path.join(p.dir, 'inputs');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
    .map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
    .slice(0, n);
}

/** One readable line for the step chip. */
function summarize(name: string, text: string): string {
  const t = text.trim();
  if (t.startsWith('{')) {
    try {
      const o = JSON.parse(t);
      if (name === 'analyze_printability')
        return `${o.watertight ? 'watertight' : 'not watertight'}, ${o.floatingIslands?.length ?? 0} floating regions, ${round(o.overhangAreaPct ?? 0)}% overhang${o.fitsBed === false ? ', does NOT fit the bed' : ''}`;
      if (name === 'slice_model') return o.ok ? `${o.timeText}, ${round(o.filamentG)} g (supports ${round(o.supportG ?? 0)} g)` : 'slicing failed';
    } catch {
      /* fall through */
    }
  }
  return t.replace(/\s+/g, ' ').slice(0, 160);
}

/** Wrap a tool run with a visible chip in the chat. */
async function withChip(ctx: ToolCtx, name: string, input: unknown, fn: () => Promise<ToolOutput>): Promise<ToolOutput> {
  const idx = ctx.turn.add({ type: 'tool', id: uid(), name, input, status: 'running' });
  try {
    const out = await fn();
    const part = ctx.turn.partAt(idx);
    if (part?.type === 'tool') ctx.turn.update(idx, { ...part, status: out.isError ? 'error' : 'done', summary: summarize(name, out.text) });
    ctx.turn.breakText();
    return out;
  } catch (e: any) {
    const part = ctx.turn.partAt(idx);
    if (part?.type === 'tool') ctx.turn.update(idx, { ...part, status: 'error', summary: String(e?.message ?? e).slice(0, 200) });
    return { text: `Error: ${e?.message ?? e}`, isError: true };
  }
}

function announceProject(projectId: string) {
  emit({ type: 'project-updated', project: getProject(projectId) });
}

export const TOOLS: ForgeTool[] = [
  {
    name: 'project_state',
    description:
      'Current project: name, printer and bed size, model versions (active one marked), stats of the active model, pinned comments, input images, and which provider API keys are configured. Call this first in a new conversation.',
    shape: {},
    run: async (_a, ctx) => {
      const p = getProject(ctx.projectId);
      const printer = await printerFor(p);
      const keys = (['meshy', 'rodin', 'tripo'] as const).filter((k) => hasKey(k));
      const lines = [
        `Project "${p.name}" (${p.dir})`,
        `Printer: ${printer.id}, bed ${printer.bed.join(' × ')} mm`,
        `Provider keys configured: ${keys.length ? keys.join(', ') : 'none (paid generation unavailable until the user adds a key in Settings)'}`,
        `Versions:`,
        ...p.versions.map((v) => `  ${v.id === p.activeVersion ? '▶' : ' '} ${v.id} "${v.label}" — ${statsLine(v.stats)}`),
        `Comments (pins on the model):`,
        ...p.comments.filter((c) => !c.resolved).map((c) => `  #${c.n} [${c.id}] on ${c.versionId} at (${c.point.map((x) => round(x)).join(', ')}) normal (${c.normal.map((x) => round(x, 2)).join(', ')}): "${c.text}"`),
        `Input images: ${newestImages(ctx.projectId, 10).map((f) => path.basename(f)).join(', ') || 'none'}`,
      ];
      return { text: lines.join('\n') };
    },
  },
  {
    name: 'list_capabilities',
    description:
      'List what a 3D provider can do (image-to-3d, text-to-3d, retexture, repair, multicolor, split, rig, …) with every option, allowed values and defaults. Use before generate_3d to pick options. Free.',
    shape: { provider: PROVIDER, capability: CAPABILITY.optional() },
    run: async ({ provider, capability }: { provider: ProviderId; capability?: CapabilityId }) => {
      const prov = providers[provider];
      const caps = capability ? prov.capabilities.filter((c) => c.id === capability) : prov.capabilities;
      const access = provider === 'rodin' ? `${rodinAccessLine()}\n` : '';
      if (!capability) {
        return { text: access + caps.map((c) => `${c.id}: ${c.label} — ${c.description} (inputs: ${json(c.inputs)})`).join('\n') };
      }
      return { text: access + json(caps) };
    },
  },
  {
    name: 'estimate_cost',
    description: 'Credit cost of a provider request before running it. Free, no network.',
    shape: {
      provider: PROVIDER,
      capability: CAPABILITY,
      options: z.record(z.string(), z.any()).default({}),
      image_count: z.number().int().min(0).max(8).optional(),
    },
    run: async ({ provider, capability, options, image_count }) => {
      const req: GenerationRequest = { provider, capability, options, images: Array(image_count ?? 1).fill('x.png') };
      const e = estimate(req);
      return { text: `${e.amount} ${e.unit}${e.note ? ` (${e.note})` : ''}` };
    },
  },
  {
    name: 'provider_balance',
    description: "Check the user's remaining credits with a provider. Free.",
    shape: { provider: PROVIDER },
    run: async ({ provider }) => {
      const key = getKey(provider);
      if (!key) return { text: `No ${provider} key configured.`, isError: true };
      const b = await providers[provider as ProviderId].balance(key);
      return { text: `${b.amount} ${b.unit}${b.detail ? ` (${b.detail})` : ''}` };
    },
  },
  {
    name: 'generate_3d',
    description:
      'Run a PAID provider task (image-to-3D, text-to-3D, retexture, print repair, multicolor, split, remesh, rig, text-to-image…). The user sees a cost card and must click Approve; this call waits for their decision, then waits for the provider, downloads the result and makes it the new active version (or saves images to the project inputs for image capabilities). Use local mesh_edit / run_mesh_python instead whenever they can do the job for free. images: absolute paths or file names in the project inputs folder; omit to use the newest uploaded image. Set use_current_model=true for capabilities that take a model (retexture, remesh, print-repair, print-multicolor, print-split, rig…).',
    shape: {
      provider: PROVIDER,
      capability: CAPABILITY,
      options: z.record(z.string(), z.any()).default({}),
      prompt: z.string().optional(),
      images: z.array(z.string()).optional(),
      use_current_model: z.boolean().optional(),
      why: z.string().describe('One sentence shown on the cost card explaining why this paid call is needed.'),
    },
    run: async (a, ctx) => {
      const p = getProject(ctx.projectId);
      const prov = providers[a.provider as ProviderId];
      const cap = prov.capabilities.find((c) => c.id === a.capability);
      if (!cap) return { text: `${prov.name} has no ${a.capability}.`, isError: true };
      let images: string[] | undefined;
      if (cap.inputs.images && cap.inputs.images !== 'none') {
        images = (a.images?.length ? a.images : newestImages(ctx.projectId, cap.inputs.images === 'one' ? 1 : cap.inputs.maxImages ?? 4)).map(
          (f: string) => (path.isAbsolute(f) ? f : path.join(p.dir, 'inputs', f)),
        );
      }
      const defaults = Object.fromEntries(cap.fields.filter((f) => f.default !== undefined).map((f) => [f.key, f.default]));
      let req: GenerationRequest = {
        provider: a.provider,
        capability: a.capability,
        options: { ...defaults, ...a.options },
        prompt: a.prompt,
        images,
      };
      if (a.use_current_model) {
        const cur = currentFile(p);
        const src = cur.v.provider;
        if (src && src.id === a.provider) req.inputTaskId = src.taskId;
        req.modelPath = cur.file;
      }
      const fitted = fitRodinToAccess(req);
      req = fitted.req;
      const problems = validate(req);
      if (problems.length) return { text: `Not sent — fix these first:\n${problems.join('\n')}`, isError: true };
      if (!hasKey(a.provider)) return { text: `No ${prov.name} API key. Ask the user to add it in Settings → API keys.`, isError: true };

      let cardIdx = -1;
      const { requestId, done } = requestApproval(req, (id, r, est) => {
        cardIdx = ctx.turn.add({
          type: 'cost',
          requestId: id,
          provider: r.provider,
          capability: r.capability,
          estimate: { ...est, note: [a.why, est.note, fitted.note].filter(Boolean).join(' · ') },
          options: { ...r.options, ...(r.prompt ? { prompt: r.prompt } : {}), ...(images ? { images: images.map((f) => path.basename(f)) } : {}) },
          status: 'awaiting',
        });
      }, ctx.projectId);
      const decision = await done;
      const ok = decision.ok;
      const finalReq = decision.req;
      const finalProv = providers[finalReq.provider];
      const card = ctx.turn.partAt(cardIdx);
      if (card?.type === 'cost')
        ctx.turn.update(cardIdx, {
          ...card,
          status: ok ? 'approved' : 'declined',
          ...(decision.edited ? { provider: finalReq.provider, options: { ...finalReq.options, ...(images ? { images: images.map((f) => path.basename(f)) } : {}) }, estimate: estimate(finalReq) } : {}),
        });
      if (!ok) return { text: `The user declined this ${prov.name} request (${requestId}). Nothing was charged. Ask what they would like instead.` };
      const editNote =
        (decision.edited
          ? ` The user changed the request on the cost card before approving: now ${finalProv.name} with options ${JSON.stringify(finalReq.options)}. Respect their choice.`
          : '') + (fitted.note && !decision.edited ? ` Note: ${fitted.note}` : '');

      emit({ type: 'busy', projectId: ctx.projectId, busy: true, label: `${finalProv.name}: queued…` });
      try {
        const res = await runApproved(ctx.projectId, finalReq, {
          signal: ctx.signal,
          onProgress: (s) => emit({ type: 'busy', projectId: ctx.projectId, busy: true, label: `${finalProv.name}: ${s.state} ${s.progress}%` }),
        });
        announceProject(ctx.projectId);
        if (res.images) {
          for (const img of res.images) ctx.turn.add({ type: 'image', path: img });
          return { text: `Saved ${res.images.length} image(s) to inputs: ${res.images.map((f) => path.basename(f)).join(', ')}.${editNote}`, images: res.images };
        }
        ctx.turn.add({ type: 'model', versionId: res.version!.id });
        const shots = await viewerSnapshot(ctx.projectId, ['front', 'iso']).catch(() => []);
        return {
          text: `New version ${res.version!.id} from ${finalProv.name}: ${statsLine(res.version!.stats)}. Credits used: ${res.status.creditsUsed ?? 'see provider'}.${editNote}`,
          images: shots,
        };
      } finally {
        emit({ type: 'busy', projectId: ctx.projectId, busy: false });
      }
    },
  },
  {
    name: 'mesh_edit',
    description: `Free local mesh operation on the active model; creates a new version. operation + args:
- transform {ops:[{type:'scale',factor|toHeight|toLongest|toSize:[x,y,z]}, {type:'rotate',axis:'x'|'y'|'z',deg}, {type:'translate',vec}, {type:'mirror',axis}]}  (always re-seated on the bed, centred)
- layFlat {mode:'stable'|'largestFace'|'minSupport'}
- cut {origin:[x,y,z], normal:[x,y,z], cap:true, layFlat:true}  (each part becomes its own version)
- symmetrize {axis:'x'|'y', keep:'positive'|'negative'}  (mirror one half onto the other)
- repair {keepLargest?:bool}
- simplify {targetFaces}
- smooth {iterations, method:'taubin'|'laplacian'|'humphrey'}
- hollow {wallMm, drainHoleMm}
- boolean {b:'/abs/path/other.stl', op:'union'|'difference'|'intersection'}
- cleanup {flattenBaseMm:'auto'|number, minShellPct, removeInternal, smoothIterations, maxFaces}  (fixes typical AI-model problems: floating specks, internal shells, rounded feet with little bed contact, too many faces)
- thicken {minMm, nozzleMm}  (grow walls thinner than minMm)
- orient {overhangAngle}  (best orientation for fewest overhangs that keeps supports off protected surfaces)
Units mm, Z up, bed at z=0.`,
    shape: {
      operation: z.enum(['transform', 'layFlat', 'cut', 'symmetrize', 'repair', 'simplify', 'smooth', 'hollow', 'boolean', 'cleanup', 'thicken', 'orient']),
      args: z.record(z.string(), z.any()).default({}),
      label: z.string().describe('Short version label, e.g. "Scaled to 150 mm"'),
    },
    run: async ({ operation, args, label }, ctx) => {
      const res = await meshEdit(ctx.projectId, operation, args, label, 'agent');
      announceProject(ctx.projectId);
      for (const v of res.versions) ctx.turn.add({ type: 'model', versionId: v.id });
      return { text: res.versions.map((v) => `${v.id}: ${statsLine(v.stats)}`).join('\n') + (res.result && operation === 'repair' ? `\nRepair: ${json(res.result.report ?? res.result)}` : '') };
    },
  },
  {
    name: 'run_mesh_python',
    description:
      'Free. Run Python against the active model for edits the fixed operations cannot do (e.g. mirror one lion onto the other side, remove a region, add a base plate, emboss text). Pre-defined: in_path, out_path, project_dir; available modules: trimesh, numpy as np, manifold3d (if installed), scipy, shapely, and helper `forge` (forge.load(path), forge.save(mesh, path), forge.info(path)). Write the edited mesh (Z-up, mm) to out_path to create a new version; assign `result = {...}` to return data; print() goes to stdout. Performance: for analysis on meshes over ~150k faces, work on a decimated copy (m.simplify_quadric_decimation(face_count=100000)); keep ray casts under ~20k; scripts are stopped after 10 minutes.',
    shape: { code: z.string(), label: z.string() },
    run: async ({ code, label }, ctx) => {
      const res = await runMeshPython(ctx.projectId, code, label);
      announceProject(ctx.projectId);
      if (res.version) ctx.turn.add({ type: 'model', versionId: res.version.id });
      const parts = [
        res.version ? `New version ${res.version.id}: ${statsLine(res.version.stats)}` : 'No model written to out_path (no new version).',
        res.stdout ? `stdout:\n${String(res.stdout).slice(-3000)}` : '',
        res.stderr ? `stderr:\n${String(res.stderr).slice(-2000)}` : '',
        res.result !== undefined && res.result !== null ? `result: ${json(res.result).slice(0, 3000)}` : '',
      ];
      return { text: parts.filter(Boolean).join('\n') };
    },
  },
  {
    name: 'analyze_printability',
    description:
      'Free local check of the active model for the selected printer: fits bed, watertight, bodies, overhang %, floating islands (regions that start in mid-air, like Bambu\'s "floating regions" warning), bed contact area, degenerate faces.',
    shape: { version_id: z.string().optional() },
    run: async ({ version_id }, ctx) => {
      const a = await analyze(ctx.projectId, version_id);
      return { text: json(a) };
    },
  },
  {
    name: 'slice_model',
    description:
      'Slice the active model with the real Bambu Studio engine for the project printer (headless), then analyse the G-code: places the slicer dropped (too thin), plastic laid on thin air, layers too fast to cool, and where supports touch the model. Returns time, grams, warnings and that report; saves a ready-to-open .3mf. Defaults: 0.2 mm layers, tree supports on build plate only at 20° (or the calibrated angle), 2 walls, 10% gyroid, Bambu PLA Basic. overrides = raw Bambu process keys (string values).',
    shape: {
      layerHeight: z.number().min(0.04).max(0.4).optional(),
      supports: z.enum(['none', 'build-plate', 'everywhere', 'painted', 'fins']).optional(),
      supportType: z.enum(['tree', 'normal']).optional(),
      supportAngle: z.number().min(0).max(90).optional(),
      walls: z.number().int().min(1).max(10).optional(),
      infillPct: z.number().min(0).max(100).optional(),
      infillPattern: z.string().optional(),
      filament: z.string().optional(),
      brim: z.enum(['auto', 'none', 'outer']).optional(),
      overrides: z.record(z.string(), z.string()).optional(),
    },
    run: async (s, ctx) => {
      const res = await sliceAndAnalyze(ctx.projectId, s);
      lastSlice.set(ctx.projectId, res);
      ctx.turn.add({ type: 'slice', result: res });
      const { log, report, ...rest } = res;
      const summary = report
        ? { missing: report.missing.slice(0, 12), air: report.air.slice(0, 12), smallLayers: report.smallLayers.slice(0, 8), supportContactCount: report.supportContacts.length, layerCount: report.layerCount }
        : 'G-code analysis unavailable';
      return { text: json({ ...rest, analysis: summary }), isError: !res.ok };
    },
  },
  {
    name: 'view_model',
    description:
      'Render the active model in Forge\'s viewer and look at it. views: any of front, back, left, right, top, bottom, iso. show_supports overlays the last slice\'s supports. mode: "standard", "thickness" (heat map: red = thinner than the nozzle can print, green = fine), "overhang" (red = needs support), "layers" (the sliced toolpaths, coloured by type). Pins and protected areas are drawn. Free.',
    shape: {
      views: z.array(z.enum(['front', 'back', 'left', 'right', 'top', 'bottom', 'iso'])).default(['front', 'iso']),
      show_supports: z.boolean().optional(),
      mode: z.enum(['standard', 'thickness', 'overhang', 'layers']).optional(),
    },
    run: async ({ views, show_supports, mode }, ctx) => {
      const shots = await viewerSnapshot(ctx.projectId, views, { showSupports: show_supports, showComments: true, mode });
      return { text: `Rendered ${views.join(', ')}${mode ? ` in ${mode} mode` : ''}.`, images: shots };
    },
  },
  {
    name: 'set_active_version',
    description: 'Switch the active model version (like the Recent menu). Free.',
    shape: { version_id: z.string() },
    run: async ({ version_id }, ctx) => {
      const p = getProject(ctx.projectId);
      if (!p.versions.some((v) => v.id === version_id)) return { text: `No version ${version_id}`, isError: true };
      updateProject(ctx.projectId, { activeVersion: version_id });
      announceProject(ctx.projectId);
      return { text: `Active version is now ${version_id}.` };
    },
  },
  {
    name: 'list_printers',
    description: 'Bambu Lab printers available for slicing, with bed sizes.',
    shape: {},
    run: async () => ({ text: (await listPrinters()).map((p) => `${p.id}: ${p.bed.join(' × ')} mm`).join('\n') }),
  },
  {
    name: 'set_printer',
    description: 'Change the project printer (affects bed size checks and slicing).',
    shape: { printer_id: z.string() },
    run: async ({ printer_id }, ctx) => {
      const all = await listPrinters();
      const hit = all.find((p) => p.id === printer_id) ?? all.find((p) => p.id.toLowerCase().includes(String(printer_id).toLowerCase()));
      if (!hit) return { text: `Unknown printer. Options:\n${all.map((p) => p.id).join('\n')}`, isError: true };
      updateProject(ctx.projectId, { printerId: hit.id });
      announceProject(ctx.projectId);
      return { text: `Printer set to ${hit.id} (${hit.bed.join(' × ')} mm).` };
    },
  },
  {
    name: 'export_model',
    description: 'Export the active model to the project exports folder. Formats: stl, obj, ply, glb, 3mf, off, step (step needs FreeCAD).',
    shape: { format: z.enum(['stl', 'obj', 'ply', 'glb', '3mf', 'off', 'step']) },
    run: async ({ format }, ctx) => ({ text: `Exported: ${await exportModel(ctx.projectId, format)}` }),
  },
  {
    name: 'show_3mf',
    description:
      'Show a .3mf project file in the viewer exactly as Bambu Studio will open it: every part placed on the plate in its filament colour, with print time and grams if it is sliced. Call this after you save or export a .3mf (including from run_python) so the user sees that file, not just the latest model version. path: a .3mf inside the project; omit for the newest one. Returns what the file contains.',
    shape: { path: z.string().optional(), plate: z.number().int().min(1).optional() },
    run: async ({ path: file, plate }, ctx) => {
      const p = getProject(ctx.projectId);
      const target = file ? (path.isAbsolute(file) ? file : path.join(p.dir, file)) : list3mf(ctx.projectId)[0]?.path;
      if (!target) return { text: 'This project has no .3mf files yet.', isError: true };
      const v = await view3mf(ctx.projectId, target, plate ?? 0);
      emit({ type: 'show-3mf', projectId: ctx.projectId, path: target });
      const pl = v.plates.find((x) => x.index === v.plate);
      const parts = v.parts.map((x) => `${x.name} (filament ${x.extruder}, ${x.color}${x.painted ? ', painted' : ''})`).join('; ');
      return {
        text:
          `Showing ${path.relative(p.dir, target)} in the viewer: plate ${v.plate} of ${v.plates.length}, ` +
          `${v.extents.map((x) => x.toFixed(1)).join(' × ')} mm, parts: ${parts}. ` +
          (v.sliced && pl?.timeText ? `Sliced: ${pl.timeText}, ${pl.weightG ?? '?'} g.` : 'Not sliced (no G-code inside).'),
      };
    },
  },
  {
    name: 'open_in_bambu',
    description:
      'Open the model in the Bambu Studio app (the sliced .3mf project if slice_model ran, otherwise a fresh 3MF). Use before bambu_screenshot to inspect it like a person would.',
    shape: {},
    run: async (_a, ctx) => {
      const file = await openInBambu(ctx.projectId, lastSliceFor(ctx.projectId) ?? undefined);
      await new Promise((r) => setTimeout(r, 6000));
      return { text: `Opened ${file} in Bambu Studio. Bambu may show a dialog; take a bambu_screenshot to see it.` };
    },
  },
  {
    name: 'bambu_screenshot',
    description:
      'Screenshot of the Bambu Studio window only (computer use). Returns the image; click/drag/scroll coordinates are pixels in THIS image. Use it to read the slice preview, warnings, dialogs, time and filament.',
    shape: {},
    run: async (_a, ctx) => {
      if (!getSettings().allowComputerUse) return { text: 'Computer use is turned off in Settings.', isError: true };
      const p = getProject(ctx.projectId);
      const shot = await cu.screenshot(projectPath(p, 'shots', `bambu-${Date.now()}.png`));
      ctx.turn.add({ type: 'screenshot', path: shot.path, caption: 'Bambu Studio' });
      return { text: shot.note, images: [shot.path] };
    },
  },
  {
    name: 'bambu_click',
    description:
      'Click inside Bambu Studio at pixel (x, y) of the last bambu_screenshot. NEVER click Print, Send, Upload or anything that starts a print or sends a job to a printer; the user does that.',
    shape: { x: z.number(), y: z.number(), button: z.enum(['left', 'right']).optional(), double: z.boolean().optional() },
    run: async ({ x, y, button, double }) => {
      if (!getSettings().allowComputerUse) return { text: 'Computer use is turned off in Settings.', isError: true };
      await cu.click(x, y, button ?? 'left', double ? 2 : 1);
      await new Promise((r) => setTimeout(r, 700));
      return { text: `Clicked (${x}, ${y}). Take a screenshot to see the result.` };
    },
  },
  {
    name: 'bambu_drag',
    description: 'Drag inside Bambu Studio between two pixel positions of the last screenshot (e.g. move the layer slider, rotate the view).',
    shape: { x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number() },
    run: async ({ x1, y1, x2, y2 }) => {
      if (!getSettings().allowComputerUse) return { text: 'Computer use is turned off in Settings.', isError: true };
      await cu.drag(x1, y1, x2, y2);
      return { text: 'Dragged.' };
    },
  },
  {
    name: 'bambu_scroll',
    description: 'Scroll (zoom the 3D view or scroll a panel) at a pixel of the last screenshot. Negative dy scrolls down / zooms out.',
    shape: { x: z.number(), y: z.number(), dy: z.number() },
    run: async ({ x, y, dy }) => {
      if (!getSettings().allowComputerUse) return { text: 'Computer use is turned off in Settings.', isError: true };
      await cu.scroll(x, y, dy);
      return { text: 'Scrolled.' };
    },
  },
  {
    name: 'bambu_type',
    description: 'Type text into the focused Bambu Studio field.',
    shape: { text: z.string().max(200) },
    run: async ({ text }) => {
      if (!getSettings().allowComputerUse) return { text: 'Computer use is turned off in Settings.', isError: true };
      await cu.typeText(text);
      return { text: 'Typed.' };
    },
  },
  {
    name: 'bambu_key',
    description: 'Press a key combo in Bambu Studio, e.g. "cmd+r" (slice plate), "tab" (toggle prepare/preview), "return", "escape". Quitting/closing is blocked.',
    shape: { combo: z.string() },
    run: async ({ combo }) => {
      if (!getSettings().allowComputerUse) return { text: 'Computer use is turned off in Settings.', isError: true };
      await cu.key(combo);
      await new Promise((r) => setTimeout(r, 700));
      return { text: `Pressed ${combo}.` };
    },
  },
  {
    name: 'readiness_check',
    description:
      'Full print-readiness check of the active model for the project printer: mesh integrity, fits bed, loose bits, bed contact, wall thickness vs nozzle, overhangs/floating regions, tip-over/wobble, a real Bambu slice, geometry the slicer dropped, printing into air, layers too fast to cool, supports touching protected surfaces. Returns a 0-100 score, verdict and every check with its fix. Free.',
    shape: { slice: z.boolean().optional().describe('Also slice (default true)') },
    run: async ({ slice: doSlice }, ctx) => {
      const r = await rd.readiness(ctx.projectId, { slice: doSlice !== false });
      if (r.slice) ctx.turn.add({ type: 'slice', result: r.slice });
      const lines = r.checks.map((c) => `[${c.status.toUpperCase()}] ${c.label}: ${c.detail}${c.fix ? `  → fix: ${c.fix.action}${c.fix.args ? ' ' + json(c.fix.args) : ''}` : ''}${c.issues?.length ? `\n    issues: ${json(c.issues.slice(0, 6))}` : ''}`);
      return { text: `Readiness ${r.score}/100 (${r.verdict}) for ${r.versionId}\n${lines.join('\n')}` };
    },
  },
  {
    name: 'apply_fix',
    description: 'Apply one readiness fix by its action name (repair, cleanup, thicken, orient, slice) with optional args from the readiness report. Creates a new version (or a new slice). Free.',
    shape: { action: z.enum(['repair', 'cleanup', 'thicken', 'orient', 'slice']), args: z.record(z.string(), z.any()).optional() },
    run: async ({ action, args }, ctx) => {
      const msg = await rd.applyFix(ctx.projectId, action, args ?? {});
      announceProject(ctx.projectId);
      const p = getProject(ctx.projectId);
      if (action !== 'slice' && p.activeVersion) ctx.turn.add({ type: 'model', versionId: p.activeVersion });
      return { text: msg };
    },
  },
  {
    name: 'make_printable',
    description:
      'One-shot pipeline: clean up AI-model problems, repair, thicken thin walls, orient for fewest supports (respecting protected surfaces), slice with Bambu, analyse the G-code, re-slice with supports everywhere if plastic would be printed into air, and return the final readiness report. Each step is a new version. Free.',
    shape: {},
    run: async (_a, ctx) => {
      const { steps, report } = await rd.makePrintable(ctx.projectId);
      announceProject(ctx.projectId);
      if (report.slice) ctx.turn.add({ type: 'slice', result: report.slice });
      return {
        text: `Steps:\n- ${steps.join('\n- ') || 'nothing needed'}\nReadiness ${report.score}/100 (${report.verdict}):\n${report.checks.map((c) => `[${c.status}] ${c.label}: ${c.detail}`).join('\n')}`,
      };
    },
  },
  {
    name: 'thickness_check',
    description: 'Wall-thickness map of the active model against the nozzle: thinnest wall, % of surface too thin, and where the thin regions are. Use view_model mode "thickness" to see it. Free.',
    shape: {},
    run: async (_a, ctx) => {
      const t = await rd.thickness(ctx.projectId);
      const { binPath, ...rest } = t;
      return { text: json(rest) };
    },
  },
  {
    name: 'stability_check',
    description: 'Will it tip over or wobble while printing? Centre of mass vs bed contact, slenderness, and recommendations (brim, speed, orientation). Free.',
    shape: {},
    run: async (_a, ctx) => ({ text: json(await rd.stability(ctx.projectId)) }),
  },
  {
    name: 'protected_surfaces',
    description:
      'List, add or remove protected surfaces: areas (e.g. a logo or face) that supports must never touch. Add one at a 3D point (from a pin or comment) with a radius. orient and readiness respect them.',
    shape: {
      action: z.enum(['list', 'add', 'remove']),
      point: z.array(z.number()).length(3).optional(),
      normal: z.array(z.number()).length(3).optional(),
      radius_mm: z.number().min(1).max(200).optional(),
      label: z.string().optional(),
      id: z.string().optional(),
    },
    run: async (a, ctx) => {
      const p = getProject(ctx.projectId);
      if (a.action === 'list') return { text: json(activeProtect(p)) };
      if (a.action === 'remove') {
        updateProject(ctx.projectId, { protect: (p.protect ?? []).filter((r) => r.id !== a.id) });
        announceProject(ctx.projectId);
        return { text: 'Removed.' };
      }
      if (!a.point) return { text: 'point is required', isError: true };
      const region = { id: uid(), versionId: p.activeVersion, point: a.point as any, normal: (a.normal ?? [0, -1, 0]) as any, radiusMm: a.radius_mm ?? 10, label: a.label ?? 'Protected', createdAt: Date.now() };
      updateProject(ctx.projectId, { protect: [...(p.protect ?? []), region] });
      announceProject(ctx.projectId);
      return { text: `Protected "${region.label}" (${region.radiusMm} mm around ${region.point.map((x: number) => x.toFixed(1)).join(', ')}).` };
    },
  },
  {
    name: 'test_print',
    description:
      'Make a short test print of only the riskiest slab of the model (default: a 20 mm band around the worst readiness issue) and slice it, so the user can try that part first in a few minutes. Returns time/grams and the .3mf path. Free.',
    shape: { z_from: z.number().optional(), z_to: z.number().optional() },
    run: async ({ z_from, z_to }, ctx) => {
      const p = getProject(ctx.projectId);
      const { v } = currentFile(p);
      const h = v.stats?.extents[2] ?? 100;
      const [lo, hi] = z_from !== undefined && z_to !== undefined ? [z_from, z_to] : rd.riskiestBand(p.readiness?.[v.id], h);
      const r = await rd.testBand(ctx.projectId, lo, hi);
      ctx.turn.add({ type: 'slice', result: { ...r, testBand: true } });
      return { text: `Test band z ${lo.toFixed(0)}–${hi.toFixed(0)} mm: ${r.timeText}, ${r.filamentG?.toFixed?.(1)} g. Project: ${r.projectPath}. File: ${r.bandFile}` };
    },
  },
  {
    name: 'suggest_seams',
    description: 'Assembly Studio: find good places to cut the model into parts (narrow necks, steps), with section area and a reason for each. Free.',
    shape: { axes: z.enum(['auto', 'z']).optional() },
    run: async ({ axes }, ctx) => ({ text: json(await asm.seams(ctx.projectId, axes ?? 'auto')) }),
  },
  {
    name: 'plan_bed_split',
    description: 'Assembly Studio: the cuts needed so every piece fits the printer bed (prefers natural seams). Free.',
    shape: {},
    run: async (_a, ctx) => ({ text: json(await asm.bedSplitCuts(ctx.projectId)) }),
  },
  {
    name: 'split_into_parts',
    description:
      'Assembly Studio: cut the active model with one or more planes into separately printable parts with joints on every cut face, engraved part letters, and each part laid flat on its cut face. connector.type: dowel (holes both sides + separate printed pins, strongest), peg, keyed (D-shaped, cannot rotate), magnet (pockets for magnets, default 6×3 mm), screw (M2/M3/M4 heat-set insert + clearance hole), none (glue only). The user sees the parts and an exploded view. Free.',
    shape: {
      cuts: z.array(z.object({ origin: z.array(z.number()).length(3), normal: z.array(z.number()).length(3) })).min(1),
      connector: z
        .object({
          type: z.enum(['dowel', 'peg', 'keyed', 'magnet', 'screw', 'none']).optional(),
          diameterMm: z.number().optional(),
          lengthMm: z.number().optional(),
          clearanceMm: z.number().optional(),
          count: z.union([z.literal('auto'), z.number().int().min(1).max(4)]).optional(),
          magnetHeightMm: z.number().optional(),
          screw: z.enum(['M2', 'M3', 'M4']).optional(),
        })
        .optional(),
      name: z.string().optional(),
    },
    run: async ({ cuts, connector, name }, ctx) => {
      const a = await asm.createAssembly(ctx.projectId, cuts as any, (connector ?? {}) as Partial<ConnectorSpec>, name);
      const shots = await viewerSnapshot(ctx.projectId, ['iso'], { assembly: a.id, explode: 1 } as any).catch(() => []);
      return {
        text: `Assembly ${a.id} "${a.name}": ${a.parts.map((x) => `${x.id} ${x.name}${x.count > 1 ? ` ×${x.count}` : ''} ${x.stats ? x.stats.extents.map((e) => e.toFixed(0)).join('×') + ' mm' : ''}${x.fitsBed === false ? ' (DOES NOT FIT BED)' : ''}`).join('; ')}${a.warnings.length ? `\nWarnings: ${a.warnings.join(' | ')}` : ''}`,
        images: shots,
      };
    },
  },
  {
    name: 'assembly_clearance',
    description: 'Check an assembly for parts that intersect or sit closer than min_gap_mm (fused parts, print-in-place gaps). Free.',
    shape: { assembly_id: z.string(), min_gap_mm: z.number().optional() },
    run: async ({ assembly_id, min_gap_mm }, ctx) => ({ text: json(await asm.clearance(ctx.projectId, assembly_id, min_gap_mm ?? 0.3)) }),
  },
  {
    name: 'slice_assembly',
    description: 'Arrange every part and pin of an assembly on Bambu plates, slice them together and save one .3mf. Returns total time, grams and plate count. Free.',
    shape: { assembly_id: z.string() },
    run: async ({ assembly_id }, ctx) => {
      const r = await asm.platesFor(ctx.projectId, assembly_id);
      return { text: `${r.plates} plate(s), ${r.timeText}, ${r.filamentG?.toFixed?.(1)} g. Project: ${r.projectPath}${r.warnings?.length ? `\nWarnings: ${r.warnings.join(' | ')}` : ''}` };
    },
  },
  {
    name: 'calibration',
    description:
      'Printer calibration. get: the measured limits for the project printer (overhang angle, smallest feature, joint clearance, bridge length) used by readiness and joints. save: store results the user reports. make_test: generate a calibration test piece (overhang, tolerance, minFeature, bridge) and import it as a new project so the user can slice and print it.',
    shape: {
      action: z.enum(['get', 'save', 'make_test']),
      kind: z.enum(['overhang', 'tolerance', 'minFeature', 'bridge']).optional(),
      maxOverhangDeg: z.number().optional(),
      minFeatureMm: z.number().optional(),
      clearanceMm: z.number().optional(),
      maxBridgeMm: z.number().optional(),
      filament: z.string().optional(),
    },
    run: async (a, ctx) => {
      const p = getProject(ctx.projectId);
      const pr = await printerFor(p);
      const fil = a.filament ?? 'Bambu PLA Basic';
      if (a.action === 'get') return { text: json(cal.getCalibration(pr.id, fil) ?? 'Not calibrated yet; using generic limits (45° overhang, 2× nozzle walls, 0.2 mm clearance).') };
      if (a.action === 'save') {
        const prev = cal.getCalibration(pr.id, fil);
        const c = cal.saveCalibration({
          printerId: pr.id,
          filament: fil,
          maxOverhangDeg: a.maxOverhangDeg ?? prev?.maxOverhangDeg ?? 45,
          minFeatureMm: a.minFeatureMm ?? prev?.minFeatureMm ?? 0.8,
          clearanceMm: a.clearanceMm ?? prev?.clearanceMm ?? 0.2,
          maxBridgeMm: a.maxBridgeMm ?? prev?.maxBridgeMm ?? 20,
        });
        return { text: `Saved: ${json(c)}` };
      }
      if (!a.kind) return { text: 'kind is required for make_test', isError: true };
      const t = await cal.makeCalibrationProject(a.kind, pr.id);
      return { text: `Created the project "Calibration" for the ${a.kind} test (open it in the sidebar, slice and print it).\n${t.description}\nHow to read it: ${t.howToRead}` };
    },
  },
  {
    name: 'printer_status',
    description: "Live status of the user's Bambu printer over the local network (read-only): state, progress, layer, temperatures, errors. Forge can never start, pause or stop a print.",
    shape: {},
    run: async () => {
      const s = printer.getStatus().online ? printer.getStatus() : await printer.connect();
      return { text: json(s) };
    },
  },
  {
    name: 'print_history',
    description: 'Prints the user logged for this project (outcome, problems, notes, photos, settings, diagnosis). Use it to learn what failed before.',
    shape: {},
    run: async (_a, ctx) => {
      const log = getProject(ctx.projectId).printLog ?? [];
      return { text: log.length ? json(log.map(({ photos, ...e }) => ({ ...e, photos: photos?.length ?? 0 }))) : 'No prints logged yet.' };
    },
  },
  {
    name: 'record_print_diagnosis',
    description: 'Save your one-paragraph diagnosis of a logged print (shown in the print log).',
    shape: { print_id: z.string(), diagnosis: z.string() },
    run: async ({ print_id, diagnosis }, ctx) => {
      plog.setDiagnosis(ctx.projectId, print_id, diagnosis);
      announceProject(ctx.projectId);
      return { text: 'Saved.' };
    },
  },
  {
    name: 'remove_background',
    description: 'Free, on-device: cut the subject out of an input photo (transparent PNG, cropped to the subject) before image-to-3D. Clean inputs give much better models. Returns the new image path in the project inputs.',
    shape: { image: z.string().describe('absolute path or file name in the project inputs'), white_background: z.boolean().optional() },
    run: async ({ image, white_background }, ctx) => {
      const p = getProject(ctx.projectId);
      const src = path.isAbsolute(image) ? image : path.join(p.dir, 'inputs', image);
      const out = await studio.cutout(ctx.projectId, src, !!white_background);
      ctx.turn.add({ type: 'image', path: out });
      return { text: `Saved ${out}`, images: [out] };
    },
  },
  {
    name: 'generate_drafts',
    description:
      'Draft-then-refine: run the CHEAPEST image-to-3D option of several providers on the same image (each needs its own cost approval; typically Meshy meshy-6-lite 5 credits, Hyper3D Rodin Gen-2.5-Extreme-Low 0.5 credits, Tripo H series 20 credits untextured), then show you renders of every draft so you can pick the one closest to the photo. Afterwards set_active_version to the winner and, if the user wants, run generate_3d at full quality with the same provider. Use when quality matters and the user wants to save credits.',
    shape: { providers: z.array(PROVIDER).min(1).max(3).optional(), image: z.string().optional(), why: z.string() },
    run: async ({ providers: list, image, why }, ctx) => {
      const p = getProject(ctx.projectId);
      const img = image ? (path.isAbsolute(image) ? image : path.join(p.dir, 'inputs', image)) : newestImages(ctx.projectId, 1)[0];
      if (!img) return { text: 'No input image. Ask the user for a photo first.', isError: true };
      const cheap: Record<ProviderId, Record<string, unknown>> = {
        meshy: { ai_model: 'meshy-6-lite', should_texture: false },
        rodin: { tier: 'Gen-2.5-Extreme-Low', material: 'None' },
        tripo: { texture: false, pbr: false },
      };
      const chosen = (list ?? (['meshy', 'rodin', 'tripo'] as ProviderId[])).filter((id: ProviderId) => hasKey(id));
      if (!chosen.length) return { text: 'No provider keys configured.', isError: true };
      const made: { provider: string; version?: string; error?: string }[] = [];
      for (const prov of chosen as ProviderId[]) {
        const out = await TOOLS.find((t) => t.name === 'generate_3d')!.run(
          { provider: prov, capability: 'image-to-3d', options: cheap[prov], images: [img], why: `Draft ${chosen.indexOf(prov) + 1}/${chosen.length}: ${why}` },
          ctx,
        );
        const m = /New version (v\d+)/.exec(out.text);
        made.push({ provider: prov, version: m?.[1], error: m ? undefined : out.text.slice(0, 200) });
      }
      const images: string[] = [];
      for (const d of made.filter((x) => x.version)) {
        updateProject(ctx.projectId, { activeVersion: d.version });
        announceProject(ctx.projectId);
        await new Promise((r) => setTimeout(r, 1200));
        images.push(...(await viewerSnapshot(ctx.projectId, ['front', 'iso']).catch(() => [])));
      }
      return {
        text: `Drafts: ${made.map((d) => `${d.provider} → ${d.version ?? 'failed: ' + d.error}`).join('; ')}. Images are in that order, two per draft (front, iso). The reference photo is ${img}. Compare them and set_active_version to the best.`,
        images: [img, ...images],
      };
    },
  },
  {
    name: 'adaptive_layers',
    description: 'Compute an adaptive layer-height profile (fine layers only where detail or shallow slopes show, thick layers elsewhere) and optionally slice with it. quality 0 (fastest, ~25% fewer layers) … 1 (finest; organic models then get MORE layers than 0.2 mm uniform). Default 0.25. Reports layers saved vs a uniform 0.2 mm.',
    shape: { quality: z.number().min(0).max(1).optional(), slice: z.boolean().optional() },
    run: async ({ quality, slice: doSlice }, ctx) => {
      const r = await studio.adaptiveLayers(ctx.projectId, quality ?? 0.25);
      let text = `Adaptive layers: ${r.layers} layers vs ${r.baselineLayers} at ${r.baselineHeight} mm (${r.savedPct >= 0 ? `${r.savedPct.toFixed(0)}% fewer` : `${(-r.savedPct).toFixed(0)}% more, for detail`}). Fine bands: ${r.detailBands.map((b) => `z ${b.zFrom.toFixed(0)}–${b.zTo.toFixed(0)} (${b.reason})`).join('; ') || 'none'}.`;
      if (doSlice) {
        const res = await sliceAndAnalyze(ctx.projectId, { variableLayers: r.profile });
        lastSlice.set(ctx.projectId, res);
        ctx.turn.add({ type: 'slice', result: res });
        text += ` Sliced: ${res.timeText}, ${res.filamentG.toFixed(1)} g.`;
      }
      return { text };
    },
  },
  {
    name: 'strength_check',
    description: 'Find thin parts (antlers, legs, pins) whose layers run across their length in the current orientation, so they snap easily. To fix, mesh_edit orient with args {weights:{strength:0.7}} or thicken.',
    shape: {},
    run: async (_a, ctx) => ({ text: json(await studio.strength(ctx.projectId)) }),
  },
  {
    name: 'compare_versions',
    description: 'How much version b differs from version a: max/mean surface deviation, changed area, volume change. The user can see it as a heat map.',
    shape: { a: z.string(), b: z.string() },
    run: async ({ a, b }, ctx) => {
      const { binPath, ...r } = await studio.compareVersions(ctx.projectId, a, b);
      return { text: json(r) };
    },
  },
  {
    name: 'paint_colors',
    description:
      'AMS multicolour painting of the active model (free; replaces paid provider multicolor). Give the filament for each AMS slot and rules: height bands {slot, zFrom, zTo} and/or spheres {slot, point, radiusMm}; later rules win, unpainted faces use slot 1. Slicing then produces a multicolour print with per-slot grams. The user can also paint by hand in the viewer.',
    shape: {
      slots: z.array(z.object({ slot: z.number().int().min(1).max(16), name: z.string(), color: z.string() })).min(2),
      rules: z.array(z.object({ slot: z.number().int().min(1), zFrom: z.number().optional(), zTo: z.number().optional(), point: z.array(z.number()).length(3).optional(), radiusMm: z.number().optional() })).min(1),
    },
    run: async ({ slots, rules }, ctx) => {
      const paint = await studio.paintByRules(ctx.projectId, rules as any, slots as any);
      announceProject(ctx.projectId);
      const shots = await viewerSnapshot(ctx.projectId, ['front', 'iso']).catch(() => []);
      return { text: `Painted ${paint.versionId} with ${slots.length} filaments.`, images: shots };
    },
  },
  {
    name: 'add_feature',
    description: 'Add a printable feature to the active model: plinth (base, optional engraved text), nameplate (raised text), keyring (loop), wallmount (keyhole slots on the back), magnetBase (magnet pockets underneath). params depend on the kind (e.g. {text:"Daena", shape:"round", heightMm:6}). Free; makes a new version.',
    shape: { kind: z.enum(['plinth', 'nameplate', 'keyring', 'wallmount', 'magnetBase']), params: z.record(z.string(), z.any()).optional() },
    run: async ({ kind, params }, ctx) => {
      const r = await studio.addAddon(ctx.projectId, kind, params ?? {});
      ctx.turn.add({ type: 'model', versionId: r.version.id });
      return { text: `${r.version.id}: ${statsLine(r.version.stats)}${r.result?.warnings?.length ? `\nWarnings: ${r.result.warnings.join('; ')}` : ''}` };
    },
  },
  {
    name: 'create_part',
    description:
      'Generate a printable part locally (free): lithophane {image, widthMm, shape:flat|curved|cylinder}, relief {image, widthMm, depthMm} (e.g. a logo plaque/keychain), thread {kind:bolt|nut|pair, diameterMm, pitchMm, lengthMm}, snapfit {widthMm, lengthMm}, hinge (print-in-place), or a template: planter, lampshade, vase, keychain {text}. Each output becomes a version.',
    shape: { kind: z.enum(['lithophane', 'relief', 'thread', 'snapfit', 'hinge', 'planter', 'lampshade', 'keychain', 'vase']), params: z.record(z.string(), z.any()).optional() },
    run: async ({ kind, params }, ctx) => {
      const p = getProject(ctx.projectId);
      const prm = { ...(params ?? {}) } as Record<string, unknown>;
      if (typeof prm.image === 'string' && !path.isAbsolute(prm.image)) prm.image = path.join(p.dir, 'inputs', prm.image);
      if ((kind === 'lithophane' || kind === 'relief') && !prm.image) prm.image = newestImages(ctx.projectId, 1)[0];
      const r = await studio.generate(ctx.projectId, kind, prm);
      for (const v of r.versions) ctx.turn.add({ type: 'model', versionId: v.id });
      const shots = await viewerSnapshot(ctx.projectId, ['iso']).catch(() => []);
      return { text: `${r.versions.map((v) => `${v.id} ${v.label}: ${statsLine(v.stats)}`).join('\n')}${r.notes.length ? `\nNotes: ${r.notes.join('; ')}` : ''}`, images: shots };
    },
  },
  {
    name: 'filament_inventory',
    description: "The user's filament spools (name, colour, grams left, price per kg, AMS slot). Readiness warns when a print needs more than is left. update: replace one spool's remaining grams.",
    shape: { action: z.enum(['list', 'update']), id: z.string().optional(), remainingG: z.number().optional() },
    run: async ({ action, id, remainingG }) => {
      const s = getSettings();
      if (action === 'update' && id && remainingG !== undefined) {
        const { updateSettings } = await import('../settings.ts');
        updateSettings({ spools: s.spools.map((x) => (x.id === id ? { ...x, remainingG } : x)) });
        return { text: 'Updated.' };
      }
      return { text: s.spools.length ? json(s.spools) : 'No spools tracked yet (Settings → Filament).' };
    },
  },
  {
    name: 'assembly_instructions',
    description: 'Make a PDF assembly guide for an Assembly Studio split: parts list, exploded steps, joint and glue instructions. Returns the PDF path.',
    shape: { assembly_id: z.string() },
    run: async ({ assembly_id }, ctx) => ({ text: `Assembly guide: ${await studio.assemblyPdf(ctx.projectId, assembly_id)}` }),
  },
  {
    name: 'printer_camera',
    description: "Look through the user's printer camera right now (read-only; needs the LAN connection set up). Use it to check a running print.",
    shape: {},
    run: async (_a, ctx) => {
      const { grabFrame } = await import('../camera.ts');
      const p = getProject(ctx.projectId);
      const f = await grabFrame(projectPath(p, 'shots', `camera-${Date.now()}.jpg`));
      ctx.turn.add({ type: 'screenshot', path: f, caption: 'Printer camera' });
      return { text: 'Camera frame attached.', images: [f] };
    },
  },
  {
    name: 'stringing_check',
    description:
      'Stringing (spider-web hairs) risk of the last slice: how often the nozzle travels across open air between separate parts of a layer, unretracted travels, nozzle temperature, and the hotspots where strings will form. fix=true re-slices with anti-stringing settings (10 °C cooler, avoid crossing walls, wipe, 1 mm retraction) and reports before/after. Remind the user that damp filament is the most common cause.',
    shape: { fix: z.boolean().optional() },
    run: async ({ fix }, ctx) => {
      let last = lastSliceFor(ctx.projectId);
      if (!last?.ok) {
        last = await sliceAndAnalyze(ctx.projectId, {});
        ctx.turn.add({ type: 'slice', result: last });
      }
      const before = last.stringing ?? (await rd.stringingFor(ctx.projectId, last));
      if (!fix) return { text: json(before ?? 'Could not analyse stringing.') };
      const res = await sliceAndAnalyze(ctx.projectId, rd.antiStringingSettings(before, last.settings));
      lastSlice.set(ctx.projectId, res);
      ctx.turn.add({ type: 'slice', result: res });
      return { text: json({ before: before && { risk: before.risk, score: before.score, airTravels: before.airTravels, tempC: before.nozzleTempC }, after: res.stringing && { risk: res.stringing.risk, score: res.stringing.score, airTravels: res.stringing.airTravels, tempC: res.stringing.nozzleTempC }, time: res.timeText }) };
    },
  },
  {
    name: 'optimize_supports',
    description:
      'Find the best way to support the active model: tries several orientations (as is, upside down, the best tilts) × strategies (no supports, supports ONLY where needed via painted enforcers, auto from the plate, auto everywhere, support fins), slices EVERY candidate with Bambu and verifies the real toolpaths. Candidates with plastic printed into air, dropped details or supports on protected surfaces are rejected; the passing one with the least support (then time) wins. Takes 1–4 minutes. apply=true then re-orients if needed, saves the support painting and slices the winner. Explain the trade-off (support grams, time, where supports touch) to the user.',
    shape: { apply: z.boolean().optional(), allow_reorient: z.boolean().optional(), thorough: z.boolean().optional(), try_fins: z.boolean().optional() },
    run: async ({ apply, allow_reorient, thorough, try_fins }, ctx) => {
      const plan = await sup.optimizeSupports(ctx.projectId, { allowReorient: allow_reorient !== false, thorough: !!thorough, fins: try_fins !== false });
      const rows = plan.candidates
        .slice(0, 10)
        .map((c) => `${c.ok ? 'PASS' : 'fail'} ${c.id}: ${c.orientation}, ${c.strategy}: support ${c.supportG.toFixed(1)} g, total ${c.filamentG.toFixed(1)} g, ${c.timeText}${c.reasons.length ? ` (${c.reasons.join('; ')})` : ''}`);
      let text = `${plan.summary}\nNeeded-support area: ${plan.neededAreaMm2.toFixed(0)} mm².\n${rows.join('\n')}`;
      if (apply && plan.best) {
        const r = await sup.applySupportPlan(ctx.projectId, plan.best);
        lastSlice.set(ctx.projectId, r.slice);
        announceProject(ctx.projectId);
        ctx.turn.add({ type: 'model', versionId: r.version.id });
        ctx.turn.add({ type: 'slice', result: r.slice });
        text += `\nApplied ${plan.best} on ${r.version.id}: ${r.slice.timeText}, ${r.slice.filamentG.toFixed(1)} g (${(r.slice.supportG ?? 0).toFixed(1)} g support).`;
      }
      const shots = apply ? await viewerSnapshot(ctx.projectId, ['iso', 'front'], { showSupports: true }).catch(() => []) : [];
      return { text, images: shots };
    },
  },
  {
    name: 'support_fins',
    description:
      'Breakaway support fins (support-fins, MIT, runs locally, free): thin walls that stand 0.2 mm off the part, held by one-layer tines that fuse into it and snap off, added to the model so Bambu\'s own supports stay off. Usually much less support plastic and far fewer contact marks than tree supports; best for parts printed tilted or on edge and for mechanical parts; very shallow overhangs (and some organic details) are left unsupported, so ALWAYS slice with supports="fins" afterwards (slice_model) and check the toolpath report before recommending them. action "make" makes or re-makes fins for the active version (mode auto|full: full adds walls under every overhang auto leaves bare; threshold_deg overhang angle 30-70; gap_mm 0.1-0.4, 0.3 for PETG; tine_density 0-100; sway for tall thin parts); "remove" deletes them. Returns walls, tines, grams and overhangs no fin reached. optimize_supports already compares fins with the other strategies.',
    shape: {
      action: z.enum(['make', 'remove']),
      mode: z.enum(['auto', 'full']).optional(),
      threshold_deg: z.number().min(30).max(70).optional(),
      gap_mm: z.number().min(0.1).max(0.4).optional(),
      tine_density: z.number().min(0).max(100).optional(),
      sway: z.boolean().optional(),
    },
    run: async ({ action, mode, threshold_deg, gap_mm, tine_density, sway }, ctx) => {
      if (action === 'remove') {
        removeFins(ctx.projectId);
        return { text: 'Support fins removed.' };
      }
      const opts: Record<string, unknown> = {};
      if (mode) opts.mode = mode;
      if (threshold_deg !== undefined) opts.thresholdDeg = threshold_deg;
      if (gap_mm !== undefined) opts.gapMm = gap_mm;
      if (tine_density !== undefined) opts.tineDensity = tine_density;
      if (sway !== undefined) opts.sway = sway;
      const f = await generateFins(ctx.projectId, opts);
      const st = f.stats;
      const shots = f.file ? await viewerSnapshot(ctx.projectId, ['iso', 'front'], { showSupports: true }).catch(() => []) : [];
      return {
        text:
          `${st.summary}\n${f.file ? `${st.walls} walls, ${st.tines} tines, ${st.grams.toFixed(1)} g of fins on ${f.versionId}. ` : ''}` +
          (st.unserved ? `${st.unserved} overhang(s) too shallow for a fin this way up. ` : '') +
          (st.protectedHits ? `Fins touch ${st.protectedHits} protected area(s). ` : '') +
          (f.file ? 'Next: slice_model with supports="fins" and read the toolpath report.' : ''),
        images: shots,
      };
    },
  },
  {
    name: 'parametric_part',
    description: `Exact, dimension-driven parts (text-to-CAD): brackets, boxes, spacers, adapters, mounts, anything that must fit something. Free and local.
action "templates": the built-in library (id, title, PARAMS).
action "build": build template_id with params, OR your own script in code. Each build is a new version whose sliders the user can drag in the Make panel.
action "update": change values of an existing parametric version (version_id + params) and rebuild.
Script = Python with PARAMS = {"name": {"default", "min", "max", "step"?, "unit"?, "label"?, "options"? (choice), bool default (toggle)}} and def build(p) returning a manifold3d solid (mm, Z up; Forge puts it on the bed).
Helpers in cad: box(x,y,z,center="xy"|True|False), cylinder(h, r|d, r2|d2, center, segments), sphere(r), rounded_box(x,y,z,r), chamfer_box(x,y,z,c), extrude(cs,h,twist,scale), revolve(cs,deg), hull(*), union(*), difference(a,*cut), intersection(*); 2D: circle(r), rect(x,y), rounded_rect(x,y,r), polygon(pts), text(s,size); fasteners: screw_hole(size "M2".."M6", depth, head none|counterbore|countersink|nut|insert) — top at z=0 pointing down, so translate it to the surface; layout: spread(n,length) -> x positions, grid(solid,nx,ny,dx,dy), polar(solid,n,radius). Solids support + - ^ and .translate([x,y,z]) .rotate([rx,ry,rz]) .scale(). Also mf (manifold3d), np, math. Measure things the user gives you; leave 0.2–0.3 mm clearance for fits.`,
    shape: {
      action: z.enum(['templates', 'build', 'update']),
      template_id: z.string().optional(),
      code: z.string().optional(),
      params: z.record(z.string(), z.any()).optional(),
      name: z.string().optional(),
      version_id: z.string().optional(),
    },
    run: async (a, ctx) => {
      if (a.action === 'templates') {
        const t = await feat.partTemplates();
        return { text: json(t.map((x) => ({ id: x.id, title: x.title, description: x.description, params: x.schema.map((s) => `${s.name}=${s.default}${s.unit ? ` ${s.unit}` : ''}${s.min !== undefined ? ` [${s.min}..${s.max}]` : ''}${s.options ? ` (${s.options.join('|')})` : ''}`) }))) };
      }
      if (a.action === 'update' && !a.version_id) return { text: 'version_id is required for update', isError: true };
      const r = await feat.buildPart(ctx.projectId, { templateId: a.template_id, code: a.code, params: a.params, name: a.name, basedOn: a.action === 'update' ? a.version_id : undefined });
      ctx.turn.add({ type: 'model', versionId: r.version.id });
      const shots = await viewerSnapshot(ctx.projectId, ['iso']).catch(() => []);
      return {
        text: `${r.version.id} ${r.version.label}: ${statsLine(r.version.stats)}\nValues: ${json(r.part.params)}${r.warnings.length ? `\nWarnings: ${r.warnings.join('; ')}` : ''}`,
        images: shots,
      };
    },
  },
  {
    name: 'make_object',
    description: `Ready-made maker objects, generated locally (free). Each becomes a version; two-colour ones also set up the AMS filament swaps by height for the slice.
gridfinityBin {unitsX, unitsY, heightUnits, dividersX, dividersY, lip, magnets, scoop, label, wallMm, floorMm}
gridfinityBaseplate {unitsX, unitsY, magnets}
deskOrganizer {widthMm, depthMm, heightMm, columns, rows, penCups, penCupDiameterMm, penCupHeightMm, wallMm, cornerMm}
sign {text (\\n for lines), widthMm, heightMm, shape, border, holes, holeDiameterMm, plateMm, textMm, textSizeMm} — two colours
flexiSnake {lengthMm, widthMm, heightMm, segments, clearanceMm, maxAngleDeg} — print-in-place
lightbox {image, widthMm, heightMm, depthMm, minThicknessMm, maxThicknessMm, invert, resolutionMm} — lithophane panel for a backlit box
shadowbox {image, widthMm, levels, stepMm, baseMm, frameMm, frameHeightMm, invert, minFeatureMm, resolutionMm} — layered colour picture, one AMS slot per level
image: a file name in the project inputs (defaults to the newest).`,
    shape: { kind: z.enum(['gridfinityBin', 'gridfinityBaseplate', 'deskOrganizer', 'sign', 'flexiSnake', 'lightbox', 'shadowbox']), params: z.record(z.string(), z.any()).optional(), image: z.string().optional() },
    run: async ({ kind, params, image }, ctx) => {
      const p = getProject(ctx.projectId);
      let img = image;
      if (img && !path.isAbsolute(img)) img = path.join(p.dir, 'inputs', img);
      if ((kind === 'lightbox' || kind === 'shadowbox') && !img) img = newestImages(ctx.projectId, 1)[0];
      const r = await feat.makeMaker(ctx.projectId, kind, params ?? {}, img);
      for (const v of r.versions) ctx.turn.add({ type: 'model', versionId: v.id });
      const shots = await viewerSnapshot(ctx.projectId, ['iso']).catch(() => []);
      const lc = getProject(ctx.projectId).layerColors;
      return {
        text: `${r.versions.map((v) => `${v.id} ${v.label}: ${statsLine(v.stats)}`).join('\n')}${lc && r.versions.some((v) => v.id === lc.versionId) ? `\nFilament swaps: ${lc.changes.map((c) => `slot ${c.slot} from ${c.zFrom} mm`).join(', ')}` : ''}${r.notes.length ? `\nNotes: ${r.notes.join('; ')}` : ''}${r.warnings.length ? `\nWarnings: ${r.warnings.join('; ')}` : ''}`,
        images: shots,
      };
    },
  },
  {
    name: 'apply_texture',
    description:
      'Displace the surface with a texture (grip, decoration): knurl, hex, voronoi, woven, wood, bricks, stripes, noise, or image (a grayscale picture as a height map). region: all (default, bottom stays flat), sides (top and bottom flat), or pins (only around the pinned comments, comment_ids or all open pins; radiusMm 15). depthMm 0.6 (0.1–3), scaleMm 4 (0.8–50) = pattern size, angleDeg, invert (engrave instead of raise). Makes a new version. Free.',
    shape: {
      pattern: z.enum(['knurl', 'hex', 'voronoi', 'woven', 'wood', 'bricks', 'stripes', 'noise', 'image']),
      depthMm: z.number().optional(),
      scaleMm: z.number().optional(),
      angleDeg: z.number().optional(),
      invert: z.boolean().optional(),
      region: z.enum(['all', 'sides', 'pins']).optional(),
      comment_ids: z.array(z.string()).optional(),
      radiusMm: z.number().optional(),
      skipTop: z.boolean().optional(),
      image: z.string().optional(),
    },
    run: async (a, ctx) => {
      const p = getProject(ctx.projectId);
      let image = a.image;
      if (image && !path.isAbsolute(image)) image = path.join(p.dir, 'inputs', image);
      if (a.pattern === 'image' && !image) image = newestImages(ctx.projectId, 1)[0];
      const r = await feat.applyTexture(ctx.projectId, { ...a, commentIds: a.comment_ids, image });
      ctx.turn.add({ type: 'model', versionId: r.version.id });
      const shots = await viewerSnapshot(ctx.projectId, ['iso']).catch(() => []);
      const w = [...(r.result.warnings ?? []), ...(r.result.notes ?? [])];
      return { text: `${r.version.id} ${r.version.label}: ${statsLine(r.version.stats)}; depth ${r.result.depthMm} mm, scale ${r.result.scaleMm} mm, ${round(r.result.texturedAreaPct ?? 0)}% of the surface${w.length ? `\n${w.join('; ')}` : ''}`, images: shots };
    },
  },
  {
    name: 'filament_paint',
    description:
      'Photo -> filament painting (HueForge style): a thin picture panel whose stacked semi-transparent filaments, swapped by height with the AMS, blend into a full-tone image. Uses the AMS spools (their TD, transmission distance, or a guess) unless filaments are given [{slot, color, name, td}]. 2–8 filaments, darkest usually first. widthMm 100, layerMm 0.08. Saves the swap heights for the slice and a predicted preview image. action td_card makes a step card to measure a filament\'s TD.',
    shape: {
      action: z.enum(['paint', 'td_card']).optional(),
      image: z.string().optional(),
      widthMm: z.number().optional(),
      layerMm: z.number().optional(),
      border: z.number().optional(),
      filaments: z.array(z.object({ slot: z.number(), color: z.string(), name: z.string(), td: z.number().optional() })).optional(),
    },
    run: async (a, ctx) => {
      if (a.action === 'td_card') {
        const r = await feat.tdCard(ctx.projectId);
        ctx.turn.add({ type: 'model', versionId: r.version.id });
        return { text: `${r.version.id} TD card: ${statsLine(r.version.stats)}\nHow to read it: ${r.howToRead}` };
      }
      const p = getProject(ctx.projectId);
      let image = a.image;
      if (image && !path.isAbsolute(image)) image = path.join(p.dir, 'inputs', image);
      image ??= newestImages(ctx.projectId, 1)[0];
      if (!image) return { text: 'Attach a photo first.', isError: true };
      const r = await feat.filamentPaint(ctx.projectId, { image, widthMm: a.widthMm, layerMm: a.layerMm, border: a.border, filaments: a.filaments });
      ctx.turn.add({ type: 'model', versionId: r.version.id });
      const res = r.result;
      const swaps = res.changes.map((c: any) => `${c.name ?? `slot ${c.slot}`} from ${c.zFrom} mm`).join(', ');
      return {
        text: `${r.version.id}: ${statsLine(r.version.stats)}\nSwaps: ${swaps}\nColour error ΔE ${round(res.deltaE ?? 0)} (single-colour-per-height naive ${round(res.deltaENaive ?? 0)})${[...(res.warnings ?? []), ...(res.notes ?? [])].length ? `\n${[...(res.warnings ?? []), ...(res.notes ?? [])].join('; ')}` : ''}\nThe predicted look is attached.`,
        images: res.previewPath && fs.existsSync(res.previewPath) ? [res.previewPath] : [],
      };
    },
  },
  {
    name: 'scan_to_model',
    description:
      'Turn photos of a real object (taken all around it, 30–80 is best, at least 10) into a model on this Mac with Apple Object Capture (free, local). photos: file names in the project inputs (default: all images there). detail preview|reduced (default)|medium|full. The result is repaired and laid flat; its size comes from the photos, so ask the user for one real measurement and scale with mesh_edit (scale toLongest or factor).',
    shape: { photos: z.array(z.string()).optional(), detail: z.enum(['preview', 'reduced', 'medium', 'full']).optional() },
    run: async ({ photos, detail }, ctx) => {
      const p = getProject(ctx.projectId);
      const dir = path.join(p.dir, 'inputs');
      const files = photos?.length
        ? photos.map((f: string) => (path.isAbsolute(f) ? f : path.join(dir, f)))
        : fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.(jpe?g|heic|png)$/i.test(f)).map((f) => path.join(dir, f)) : [];
      const r = await feat.scanToModel(ctx.projectId, files, detail);
      ctx.turn.add({ type: 'model', versionId: r.version.id });
      const shots = await viewerSnapshot(ctx.projectId, ['iso']).catch(() => []);
      return { text: `${r.version.id}: ${statsLine(r.version.stats)} (took ${round(r.seconds)} s)${r.warnings.length ? `\nWarnings: ${r.warnings.join('; ')}` : ''}`, images: shots };
    },
  },
  {
    name: 'seller_tools',
    description:
      'For people who sell prints. price: the true cost of one item (filament, power, printer wear, maintenance, failed-print reprints, labour, packaging) plus marketplace fees (Etsy, eBay, Shopify, Amazon Handmade, direct; from Settings → Selling) and a suggested price with the user\'s margin; needs a slice. items = how many come off one plate. listing: renders + listing.md (title, size, material, price) in the project\'s listing folder.',
    shape: { action: z.enum(['price', 'listing']), items: z.number().optional(), title: z.string().optional(), description: z.string().optional() },
    run: async (a, ctx) => {
      if (a.action === 'price') {
        const { quote: q, basis } = await feat.priceQuote(ctx.projectId, { items: a.items });
        return { text: `${json(q)}\nBased on ${basis}.` };
      }
      const r = await feat.listingPack(ctx.projectId, { title: a.title, description: a.description, items: a.items });
      return { text: `Listing pack in ${r.dir}:\n${r.files.map((f) => `- ${path.basename(f)}`).join('\n')}`, images: r.files.filter((f) => /\.png$/i.test(f)).slice(0, 2) };
    },
  },
  {
    name: 'test_fit',
    description: 'Before a long multi-part print: make a small two-piece block joined by the same connector as the assembly (type, diameter, clearance) so the user can print it in minutes and check the fit. Each piece becomes a version.',
    shape: { assembly_id: z.string().optional() },
    run: async ({ assembly_id }, ctx) => {
      const r = await feat.testFitCoupon(ctx.projectId, assembly_id);
      for (const v of r.versions) ctx.turn.add({ type: 'model', versionId: v.id });
      return { text: `${r.versions.map((v) => `${v.id} ${v.label}: ${statsLine(v.stats)}`).join('\n')}\n${r.note}` };
    },
  },
  {
    name: 'filament_calibration',
    description:
      'Tune a filament on the user\'s printer. make: create a test print as its own project — flow1 (coarse flow, blocks −20…+20 %), flow2 (fine, 0…−9 % around the pass-1 result), pa (pressure advance tower, K rises with height), temp (temperature tower, 5 °C per block), maxflow (max volumetric speed: speed rises with height). finish: save what the user read off the print — block (the number on the best flow block, or the temperature block counted from the bottom), heightMm (PA / max flow: where it still looks good), or value. Saved values apply to every slice with that filament on that printer. Retraction tests are not offered: the Bambu CLI cannot change retraction per height. Forge never starts the print; the user does.',
    shape: {
      action: z.enum(['make', 'finish', 'get']),
      kind: z.enum(['flow1', 'flow2', 'pa', 'temp', 'maxflow']).optional(),
      filament: z.string().optional(),
      project_id: z.string().optional(),
      block: z.number().optional(),
      heightMm: z.number().optional(),
      value: z.number().optional(),
    },
    run: async (a, ctx) => {
      const p = getProject(ctx.projectId);
      const pr = await printerFor(p);
      const fil = a.filament ?? 'Bambu PLA Basic';
      if (a.action === 'get') return { text: json(cal.filamentTuning(pr.id, fil) ?? 'No tuning saved for this filament yet.') };
      if (a.action === 'make') {
        if (!a.kind) return { text: 'kind is required', isError: true };
        const r = await cal.makeFilamentCalibration(a.kind, pr.id, fil, pr.bed, {});
        announceProject(r.projectId);
        return { text: `Created the project "${getProject(r.projectId).name}" (project_id ${r.projectId}). The user opens it, slices and prints it.\n${r.run.description}\nHow to read it: ${r.run.howToRead}` };
      }
      const target = getProject(a.project_id ?? ctx.projectId);
      if (!target.calibrationRun) return { text: 'Give the project_id of the calibration test project (this project is not one).', isError: true };
      const r = cal.finishFilamentCalibration(target.calibrationRun, { block: a.block, heightMm: a.heightMm, value: a.value });
      return { text: r.text };
    },
  },
  {
    name: 'ams_sync',
    description: 'Read what is loaded in the AMS (type, colour, RFID remaining %, humidity) from the printer and update the filament inventory. Read-only towards the printer.',
    shape: {},
    run: async () => {
      const st = printer.getStatus().online ? printer.getStatus() : await printer.connect();
      const r = inventory.syncFromAms(st.ams);
      const advice = (st.ams?.units ?? []).map((u) => `AMS ${u.id + 1}: ${u.humidityPct ?? '?'}% RH${u.tempC !== undefined ? `, ${u.tempC} °C` : ''}`);
      return { text: `${r.added} added, ${r.updated} updated.\n${advice.join('\n')}\n${json(r.spools.map((s) => ({ name: s.name, color: s.color, g: Math.round(s.remainingG), slot: s.amsSlot })))}` };
    },
  },
  {
    name: 'failure_detector',
    description: 'The on-device print failure detector (alert only; it can never pause or stop a print). status: set up? enabled? latest score. check_frame: score a printer camera frame now.',
    shape: { action: z.enum(['status', 'check_frame']) },
    run: async ({ action }, ctx) => {
      const st = await detectorState();
      if (action === 'status') {
        const { model_info, ...rest } = st;
        return { text: json(rest) };
      }
      if (!st.ready) return { text: 'The detector is not set up. The user can set it up in Settings → Monitor (it downloads a ~200 MB model).', isError: true };
      const { grabFrame } = await import('../camera.ts');
      const p = getProject(ctx.projectId);
      const frame = await grabFrame(projectPath(p, 'shots', `detector-${Date.now()}.jpg`));
      const r = await scoreImage(frame);
      return { text: `Score ${r.score} (warning at ${st.threshold}, failure at ${st.threshold * 2}); ${r.detections.length} suspicious region(s).`, images: [frame] };
    },
  },
  {
    name: 'resolve_comment',
    description: 'Mark a pinned comment as handled once its request is done.',
    shape: { comment_id: z.string() },
    run: async ({ comment_id }, ctx) => {
      updateComment(ctx.projectId, comment_id, { resolved: true });
      announceProject(ctx.projectId);
      return { text: 'Resolved.' };
    },
  },
];

/** Run a tool by name with chip + error capture. */
export async function runTool(name: string, args: unknown, ctx: ToolCtx): Promise<ToolOutput> {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) return { text: `Unknown tool ${name}`, isError: true };
  const parsed = z.object(t.shape).safeParse(args ?? {});
  if (!parsed.success) return { text: `Invalid arguments: ${parsed.error.message}`, isError: true };
  // generate_3d shows its own cost card; others get a chip
  if (name === 'generate_3d') {
    try {
      return await t.run(parsed.data, ctx);
    } catch (e: any) {
      return { text: `Error: ${e?.message ?? e}`, isError: true };
    }
  }
  return withChip(ctx, name, parsed.data, () => t.run(parsed.data, ctx));
}

export function imageBlock(file: string): { data: string; mimeType: string } {
  const ext = path.extname(file).toLowerCase();
  const mimeType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  return { data: fs.readFileSync(file).toString('base64'), mimeType };
}
