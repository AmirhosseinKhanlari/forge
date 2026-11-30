// Hyper3D Rodin adapter. Source of truth: docs/providers/rodin-pages/*.txt.
// Base https://api.hyper3d.com/api/v2, Bearer auth, multipart/form-data submissions.
// Rejections can arrive as HTTP 201 with an `error` field: a submit is accepted only when
// `error` is empty AND a top-level `uuid` is present.

import type { Capability, CapabilityId, CostEstimate, GenerationRequest, OptionField, ProviderBalance, TaskStatus } from '../../shared/types';
import type { ProviderAdapter } from './types';
import {
  IMAGE_EXTS, MB, ProviderError, basename, bearer, blobOf, call, compact, decodeHandle, encodeHandle, extOf, findCap,
  formatFromUrl, httpError, imageMime, list, makeCtx, messageOf, modelMime, num, resolveOptions, round2, safeJson, str,
  validateFields, validateInputs,
} from './common.ts';
import type { Ctx, ExtDeps, Opts, Output } from './common.ts';

const BASE = 'https://api.hyper3d.com/api/v2';
const opt = (value: string, label = value) => ({ value, label });

const T25 = ['Gen-2.5-Extreme-Low', 'Gen-2.5-Low', 'Gen-2.5-Medium', 'Gen-2.5-High', 'Gen-2.5-Extreme-High'];
const TIERS = [...T25, 'Gen-2'];
const CREATIVE_OK = ['Gen-2.5-Medium', 'Gen-2.5-High', 'Gen-2.5-Extreme-High'];

/**
 * API access levels (docs: Get Started → Quick Start → Prerequisites).
 * Basic API access (Creator plans) allows only these Rodin tiers plus rigging; everything else
 * (Gen-2.5 Medium and up, Gen-2, Agentic, texture-only, PolyGen, BANG, images) needs Full API access
 * (Business / Unlimited). A request beyond the plan is rejected with API_NO_ACTIVE_SUBSCRIPTION.
 */
export type RodinAccess = 'basic' | 'full';
export const RODIN_BASIC_TIERS = ['Gen-2.5-Extreme-Low', 'Gen-2.5-Low'];
export const RODIN_DEFAULT_TIER = 'Gen-2.5-Low';
const FULL = ' · Business plan';
const MATERIALS = [opt('PBR', 'PBR'), opt('Shaded', 'Shaded (baked lighting)'), opt('All', 'PBR + Shaded'), opt('Hybrid', 'Hybrid')];
const GEO_FORMATS = ['glb', 'usdz', 'fbx', 'obj', 'stl'].map((f) => opt(f, f.toUpperCase()));
const TEX_MODES = ['legacy', 'extreme-low', 'low', 'medium', 'high', 'extreme-high'].map((m) => opt(m, m === 'extreme-high' ? 'extreme-high (+2 credits, up to 12K)' : m));
const LABELS = ['F', 'FL', 'FR', 'B', 'BL', 'BR', 'L', 'R', 'U', 'D', '?'].map((l) => opt(l));
const MODEL_EXTS = ['obj', 'glb', 'stl', 'fbx', 'usd', 'usda', 'usdz', 'usdc'];

type Showif = Record<string, Array<string | number | boolean>>;
const and = (a: Showif | undefined, b: Showif): Showif => ({ ...(a ?? {}), ...b });

/** Rodin Gen-2.5 / Gen-2 generation fields. `gate` scopes them (e.g. pipeline = rodin). */
function genFields(kind: 'image' | 'multi' | 'text', gate?: Showif): OptionField[] {
  const tex = and(gate, { texture: [true] });
  const tex25 = and(gate, { texture: [true], tier: T25 });
  const f: OptionField[] = [
    {
      key: 'tier', label: 'Tier', type: 'select', default: RODIN_DEFAULT_TIER, showIf: gate,
      help: 'Creator plans (Basic API access) can use Extreme Low and Low only; the others need a Business or Unlimited plan.',
      options: [
        opt('Gen-2.5-Extreme-Low', 'Gen-2.5 Extreme Low (fast)'), opt('Gen-2.5-Low', 'Gen-2.5 Low'), opt('Gen-2.5-Medium', `Gen-2.5 Medium${FULL}`),
        opt('Gen-2.5-High', `Gen-2.5 High${FULL}`), opt('Gen-2.5-Extreme-High', `Gen-2.5 Extreme High (+0.5 credits)${FULL}`), opt('Gen-2', `Gen-2 (legacy)${FULL}`),
      ],
    },
    { key: 'texture', label: 'Texture', type: 'boolean', default: false, showIf: gate, help: 'Off sends material=None: geometry only, faster, best for prints.' },
    { key: 'material', label: 'Material', type: 'select', default: 'PBR', options: MATERIALS, showIf: tex },
    { key: 'texture_mode', label: 'Texture mode', type: 'select', default: '', showIf: tex25, options: [opt('', "Tier's default"), ...TEX_MODES] },
    { key: 'high_pack', label: 'HighPack (4K textures)', type: 'boolean', default: false, showIf: tex, help: 'Needs high-resolution export access.' },
    { key: 'hd_texture', label: 'Texture super-resolution', type: 'boolean', default: false, showIf: tex, advanced: true },
    { key: 'uhd_texture', label: 'Sharpen base colour', type: 'boolean', default: false, showIf: tex25, advanced: true },
    { key: 'texture_delight', label: 'Remove lighting from references', type: 'boolean', default: false, showIf: tex25, advanced: true },
    { key: 'mesh_mode', label: 'Faces', type: 'select', default: 'Raw', showIf: and(gate, { tier: T25 }), options: [opt('Raw', 'Triangles'), opt('Quad', 'Quads')] },
    { key: 'mesh_mode', label: 'Faces', type: 'select', default: 'Quad', showIf: and(gate, { tier: ['Gen-2'] }), options: [opt('Raw', 'Triangles'), opt('Quad', 'Quads')] },
    { key: 'face_count_mode', label: 'Face count', type: 'select', default: 'preset', showIf: gate, options: [opt('preset', 'Preset'), opt('custom', 'Custom number')] },
    {
      key: 'quality', label: 'Quality preset', type: 'select', default: 'medium', showIf: and(gate, { face_count_mode: ['preset'] }),
      options: [opt('high'), opt('medium'), opt('low'), opt('extra-low')],
      help: 'Gen-2.5 triangles: 1M / 500k / 60k / 20k; quads: 50k / 18k / 8k / 4k.',
    },
    {
      key: 'quality_override', label: 'Target faces', type: 'number', min: 500, max: 2000000, step: 1, default: 200000,
      showIf: and(gate, { face_count_mode: ['custom'], tier: ['Gen-2.5-High', 'Gen-2.5-Extreme-High'] }), help: 'Quads max 200,000.',
    },
    {
      key: 'quality_override', label: 'Target faces', type: 'number', min: 500, max: 1000000, step: 1, default: 200000,
      showIf: and(gate, { face_count_mode: ['custom'], tier: ['Gen-2.5-Extreme-Low', 'Gen-2.5-Low', 'Gen-2.5-Medium', 'Gen-2'] }), help: 'Quads max 200,000.',
    },
    { key: 'geometry_file_format', label: 'File format', type: 'select', default: 'glb', options: GEO_FORMATS, showIf: gate, help: 'One format per task; Forge converts to STL/3MF locally.' },
  ];
  if (kind === 'multi') {
    f.push({ key: 'image_label', label: 'View of each image', type: 'tags', options: LABELS, default: [], showIf: gate, help: 'In image order: F, B, L, R, FL… (? = unknown).' });
  }
  f.push(
    { key: 'TAPose', label: 'T/A-pose (characters)', type: 'boolean', default: false, showIf: gate, advanced: true },
    { key: 'is_symmetric', label: 'Symmetry', type: 'select', default: 'unknown', showIf: gate, advanced: true, options: [opt('unknown', 'Auto'), opt('symmetric', 'Symmetric'), opt('balanced', 'Mostly symmetric'), opt('asymmetric', 'Asymmetric')] },
    { key: 'bbox_condition', label: 'Bounding box W,H,L', type: 'text', showIf: gate, advanced: true, help: 'Three integers 1–2048, e.g. 100,200,100 (Y is up).' },
    { key: 'seed', label: 'Seed', type: 'number', min: 0, max: 65535, step: 1, showIf: gate, advanced: true },
    { key: 'geometry_instruct_mode', label: 'Geometry mode', type: 'select', default: '', showIf: and(gate, { tier: CREATIVE_OK }), advanced: true, options: [opt('', 'Default (creative)'), opt('creative', 'Creative'), opt('faithful', 'Faithful (experimental)')] },
    { key: 'is_micro', label: 'Micro surface detail', type: 'boolean', default: false, showIf: and(gate, { tier: ['Gen-2.5-Extreme-High'] }), advanced: true },
    { key: 'detail_level', label: 'Detail level', type: 'number', min: 1, max: 3, step: 1, showIf: gate, advanced: true, help: 'Leave empty unless needed.' },
    { key: 'soft', label: 'Smooth edges', type: 'boolean', default: false, showIf: gate, advanced: true },
    { key: 'quad_normal', label: 'Bake detail to normal map', type: 'boolean', default: false, showIf: gate, advanced: true },
    { key: 'preview_render', label: 'Extra preview render', type: 'boolean', default: false, showIf: gate, advanced: true },
  );
  if (kind !== 'text') f.push({ key: 'use_original_alpha', label: 'Use image alpha', type: 'boolean', default: false, showIf: gate, advanced: true });
  return f;
}

function agenticFields(): OptionField[] {
  const g = { pipeline: ['agentic'] };
  return [
    { key: 'agentic_tier', label: 'Agentic tier', type: 'select', default: 'standard', showIf: g, options: [opt('basic', 'Basic (0.5)'), opt('standard', 'Standard (1.0)'), opt('pro', 'Pro (2.0)')] },
    { key: 'export_type', label: 'File format', type: 'select', default: 'glb', showIf: g, options: ['glb', 'usdz', 'fbx', 'stl'].map((f) => opt(f, f.toUpperCase())) },
    { key: 'route', label: 'Build route', type: 'select', default: '', showIf: g, options: [opt('', 'Automatic'), opt('high-poly', 'High-poly (finer detail)'), opt('n-gons', 'N-gons (regular geometry)')] },
  ];
}

const pipelineField: OptionField = {
  key: 'pipeline', label: 'Pipeline', type: 'select', default: 'rodin',
  options: [opt('rodin', 'Rodin Gen-2.5 / Gen-2'), opt('agentic', `Rodin Agentic (beta)${FULL}`)],
};
const sizeField = (def: string): OptionField => ({
  key: 'size', label: 'Size', type: 'select', default: def,
  options: [...(def === '' ? [opt('', 'Match input')] : []), ...['2048x2048', '1024x1024', '512x512', '1536x1024', '1024x1536', '2048x1152', '1152x2048'].map((s) => opt(s))],
});

const CAPS: Capability[] = [
  {
    id: 'image-to-3d', label: 'Image to 3D', description: 'One image to a 3D model with Rodin Gen-2.5.',
    inputs: { images: 'one', maxImages: 1, prompt: 'optional', model: 'none' },
    fields: [pipelineField, ...genFields('image', { pipeline: ['rodin'] }), ...agenticFields()],
  },
  {
    id: 'multi-image-to-3d', label: 'Multi-image to 3D', description: 'Up to 5 views; the first image drives materials.',
    inputs: { images: 'many', maxImages: 5, prompt: 'optional', model: 'none' },
    fields: [pipelineField, ...genFields('multi', { pipeline: ['rodin'] }), ...agenticFields()],
  },
  {
    id: 'text-to-3d', label: 'Text to 3D', description: 'Prompt to a 3D model (rendered to an image first).',
    inputs: { images: 'none', prompt: 'required', model: 'none' },
    fields: genFields('text'),
  },
  {
    id: 'retexture', label: 'Generate texture', description: 'Texture an uploaded model from reference images.',
    inputs: { images: 'many', maxImages: 5, prompt: 'optional', model: 'required' },
    fields: [
      { key: 'material', label: 'Material', type: 'select', default: 'PBR', options: MATERIALS },
      { key: 'texture_mode', label: 'Texture mode', type: 'select', default: 'high', options: TEX_MODES },
      { key: 'resolution', label: 'Resolution', type: 'select', default: 'Basic', options: [opt('Basic', 'Basic (2K)'), opt('High', 'High (4K, needs access)')] },
      { key: 'escore', label: 'Texture richness', type: 'number', min: 0, max: 10, step: 0.1, default: 3.5 },
      { key: 'reference_scale', label: 'Follow reference', type: 'number', min: 0.5, max: 1, step: 0.05, default: 1 },
      { key: 'geometry_file_format', label: 'File format', type: 'select', default: 'glb', options: GEO_FORMATS },
      { key: 'hd_texture', label: 'Texture super-resolution', type: 'boolean', default: false, advanced: true },
      { key: 'uhd_texture', label: 'Sharpen base colour', type: 'boolean', default: false, advanced: true },
      { key: 'texture_delight', label: 'Remove lighting from references', type: 'boolean', default: false, advanced: true },
      { key: 'image_label', label: 'View of each image', type: 'tags', options: LABELS, default: [], advanced: true },
      { key: 'seed', label: 'Seed', type: 'number', min: 0, max: 65535, step: 1, advanced: true },
      { key: 'preview_render', label: 'Extra preview render', type: 'boolean', default: false, advanced: true },
    ],
  },
  {
    id: 'low-poly', label: 'Low-poly (PolyGen)', description: 'Clean low-poly mesh from a Rodin task, a model file, images or text.',
    inputs: { images: 'many', maxImages: 5, prompt: 'optional', model: 'optional' },
    fields: [
      { key: 'face_count', label: 'Target faces', type: 'number', min: 200, max: 10000, step: 1, help: 'Empty = 4,000 for uploads, automatic otherwise.' },
      { key: 'mesh_mode', label: 'Faces', type: 'select', default: 'Quad', options: [opt('Quad', 'Quads'), opt('Raw', 'Triangles'), opt('NGon', 'N-gons')] },
      { key: 'geometry_file_format', label: 'File format', type: 'select', default: 'glb', options: GEO_FORMATS, help: 'Rodin defaults to OBJ; GLB previews in Forge.' },
      { key: 'transfer_texture', label: 'Keep uploaded textures', type: 'boolean', default: true, help: 'Uploaded model only.' },
      { key: 'texture', label: 'Generate texture', type: 'boolean', default: false, help: 'For Rodin task, image or text input.' },
      { key: 'material', label: 'Material', type: 'select', default: 'PBR', options: MATERIALS, showIf: { texture: [true] } },
      { key: 'texture_mode', label: 'Texture mode', type: 'select', default: 'medium', options: TEX_MODES, showIf: { texture: [true] } },
      { key: 'uhd_texture', label: 'Sharpen base colour', type: 'boolean', default: false, showIf: { texture: [true] }, advanced: true },
      { key: 'resolution', label: 'Texture resolution', type: 'select', default: 'Basic', options: [opt('Basic', 'Basic (2K)'), opt('High', 'High (4K, needs access)')], advanced: true },
      { key: 'image_label', label: 'View of each image', type: 'tags', options: LABELS, default: [], advanced: true },
    ],
  },
  {
    id: 'segment', label: 'Split into parts (BANG)', description: 'Break a Rodin task or an uploaded model into parts. Image optional (needed to texture an upload).',
    inputs: { images: 'one', maxImages: 1, prompt: 'optional', model: 'required' },
    fields: [
      { key: 'strength', label: 'Split strength', type: 'number', min: 1, max: 12, step: 1, default: 5, help: 'Higher = more pieces.' },
      { key: 'instruction', label: 'Instruction', type: 'textarea', help: 'e.g. "Separate the head, arms and base".' },
      { key: 'texture', label: 'Texture parts', type: 'boolean', default: false },
      { key: 'material', label: 'Material', type: 'select', default: 'PBR', options: MATERIALS, showIf: { texture: [true] } },
      { key: 'resolution', label: 'Texture resolution', type: 'select', default: 'Basic', options: [opt('Basic', '2K'), opt('High', '4K')], showIf: { texture: [true] } },
      { key: 'escore', label: 'Texture richness', type: 'number', min: 0, max: 10, step: 0.1, default: 3.5, showIf: { texture: [true] }, advanced: true },
      { key: 'reference_scale', label: 'Follow reference', type: 'number', min: 0, max: 1, step: 0.05, default: 0.5, showIf: { texture: [true] }, advanced: true },
      { key: 'mesh_mode', label: 'Faces', type: 'select', default: 'Raw', options: [opt('Raw', 'Triangles'), opt('Quad', 'Quads')] },
      { key: 'quality_override', label: 'Total target faces', type: 'number', min: 500, max: 2000000, step: 1, advanced: true, help: 'Empty = 150k triangles / 18k quads.' },
      { key: 'geometry_file_format', label: 'File format', type: 'select', default: 'glb', options: GEO_FORMATS },
      { key: 'seed', label: 'Seed', type: 'number', min: 0, max: 65535, step: 1, advanced: true },
      { key: 'preview_render', label: 'Extra preview render', type: 'boolean', default: false, advanced: true },
    ],
  },
  {
    id: 'rig', label: 'Rig (+ animations)', description: 'Skeleton for a Rodin task or an uploaded model, optional stock animations.',
    inputs: { images: 'none', prompt: 'none', model: 'required' },
    fields: [
      {
        key: 'bone_template', label: 'Skeleton', type: 'select', default: 'auto',
        options: [opt('auto', 'Automatic'), opt('human'), opt('quadruped'), opt('bird'), opt('dragon'), opt('kaiju'), opt('custom', 'Custom')],
      },
      { key: 'skeleton_description', label: 'Describe the skeleton', type: 'textarea', showIf: { bone_template: ['custom'] }, help: 'Or give a hierarchy (advanced).' },
      { key: 'hierarchy', label: 'Hierarchy JSON', type: 'textarea', showIf: { bone_template: ['custom'] }, advanced: true, help: '[{"name":"root","parent":-1}, …] (1–256 nodes).' },
      { key: 'skinning_method', label: 'Skinning', type: 'select', default: 'shell', options: [opt('shell', 'Shell (general)'), opt('core', 'Core (humanoids)')] },
      { key: 'animation_preset', label: 'Animations', type: 'tags', default: [], help: 'Up to 10 IDs from the Rodin catalogue, e.g. human_000017.' },
      { key: 'in_place', label: 'Loops in place', type: 'boolean', default: false },
      { key: 'geometry_file_format', label: 'File format', type: 'select', default: 'glb', options: ['glb', 'fbx', 'usdz'].map((f) => opt(f, f.toUpperCase())) },
      { key: 'export_skeleton_type', label: 'FBX skeleton', type: 'select', default: 'rodin', advanced: true, options: [opt('rodin', 'Rodin'), opt('ue5', 'UE5 Manny'), opt('unity', 'Unity Humanoid'), opt('actorcore', 'ActorCore')] },
    ],
  },
  {
    id: 'text-to-image', label: 'Text to image', description: 'Synchronous image generation (0.5 credits).',
    inputs: { images: 'none', prompt: 'required', model: 'none' },
    fields: [sizeField('2048x2048')],
  },
  {
    id: 'image-to-image', label: 'Edit image', description: 'Edit 1–3 reference images with a prompt.',
    inputs: { images: 'many', maxImages: 3, prompt: 'required', model: 'none' },
    fields: [sizeField('')],
  },
];


// ------------------------------------------------------------------ cost

const isGen = (c: CapabilityId) => c === 'image-to-3d' || c === 'multi-image-to-3d' || c === 'text-to-3d';

function estimate(req: GenerationRequest, o: Opts): CostEstimate {
  const unit = 'credits';
  if (isGen(req.capability)) {
    if (o.pipeline === 'agentic') {
      const t = str(o.agentic_tier) ?? 'standard';
      return { amount: t === 'basic' ? 0.5 : t === 'pro' ? 2 : 1, unit, note: `Rodin Agentic ${t} tier.` };
    }
    const tier = str(o.tier) ?? RODIN_DEFAULT_TIER;
    if (tier === 'Gen-2') return { amount: 0.5, unit, note: o.high_pack === true ? 'Gen-2 base 0.5. HighPack is a paid add-on whose price is not in the docs.' : 'Gen-2 base 0.5.' };
    let amount = 0.5;
    const parts = ['base 0.5'];
    if (tier === 'Gen-2.5-Extreme-High') { amount += 0.5; parts.push('Extreme-High +0.5'); }
    if (o.texture === true && o.texture_mode === 'extreme-high') { amount += 2; parts.push('extreme-high texture +2.0'); }
    let note = parts.join(' + ');
    if (o.texture === true && o.high_pack === true) note += '. HighPack is not priced in the Gen-2.5 table (assumed free); confirm on the Rodin pricing page.';
    return { amount: round2(amount), unit, note };
  }
  switch (req.capability) {
    case 'retexture': {
      const extreme = o.texture_mode === 'extreme-high';
      return { amount: extreme ? 2.5 : 0.5, unit, note: extreme ? 'Base 0.5 + extreme-high 2.0 (docs list 2.0 without saying "+"; treated as additive).' : 'Base 0.5.' };
    }
    case 'low-poly':
    case 'segment':
    case 'rig':
      return { amount: 0.5, unit };
    case 'text-to-image':
    case 'image-to-image':
      return { amount: 0.5, unit };
    default:
      return { amount: 0, unit, note: 'Not supported by Rodin.' };
  }
}

// ------------------------------------------------------------------ validation

function parseBbox(v: unknown): number[] | undefined | 'bad' {
  const s = str(v);
  if (!s) return undefined;
  const parts = s.replace(/[[\]\s]/g, '').split(',').filter(Boolean).map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 1 || n > 2048)) return 'bad';
  return parts;
}

function checkImages(paths: string[], errs: string[]) {
  for (const p of paths) if (!['jpg', 'jpeg', 'png', 'webp'].includes(extOf(p))) errs.push(`Image ${p} must be JPG, PNG or WebP.`);
}

function validate(cap: Capability, req: GenerationRequest, o: Opts): string[] {
  const errs = [...validateInputs(cap, req, { promptMax: 1024 }), ...validateFields(cap, o)];
  const images = req.images ?? [];
  const prompt = (req.prompt ?? '').trim();
  checkImages(images, errs);
  if (req.modelPath && !req.inputTaskId && !MODEL_EXTS.includes(extOf(req.modelPath)) && cap.inputs.model !== 'none') {
    errs.push(`Rodin accepts ${MODEL_EXTS.join(', ')} models (got .${extOf(req.modelPath)}).`);
  }
  const labels = list(o.image_label);
  if (labels.length > images.length && images.length > 0) errs.push('More view labels than images.');

  if (isGen(req.capability)) {
    if (req.capability !== 'text-to-3d' && images.length === 0) errs.push('Add at least one image.');
    if (o.pipeline === 'agentic') return errs;
    const tier = str(o.tier) ?? '';
    if (o.is_micro === true && tier !== 'Gen-2.5-Extreme-High') errs.push('Micro detail is only allowed on Gen-2.5 Extreme High.');
    if (str(o.geometry_instruct_mode) && !CREATIVE_OK.includes(tier)) errs.push('Geometry mode can only be set on Gen-2.5 Medium or higher.');
    const qo = num(o.quality_override);
    if (o.face_count_mode === 'custom' && o.mesh_mode === 'Quad' && qo !== undefined && qo > 200000) errs.push('Quad meshes allow at most 200,000 faces.');
    if (parseBbox(o.bbox_condition) === 'bad') errs.push('Bounding box must be three integers 1–2048, e.g. 100,200,100.');
    return errs;
  }
  switch (req.capability) {
    case 'retexture':
      if (!req.modelPath) errs.push('Generate texture needs a model file (Rodin task ids are not accepted here).');
      if (images.length === 0) errs.push('Generate texture needs at least one reference image.');
      break;
    case 'low-poly':
      if (!req.inputTaskId && !req.modelPath && images.length === 0 && !prompt) errs.push('Give a Rodin task, a model file, images or a prompt.');
      break;
    case 'segment':
      if (req.modelPath && !req.inputTaskId) {
        if ((o.texture === true || str(o.instruction)) && images.length === 0) errs.push('An uploaded model needs a reference image when texturing or using an instruction.');
      } else if (req.inputTaskId && (images.length || prompt)) {
        errs.push('With a Rodin task as input, leave the image and prompt empty.');
      }
      break;
    case 'rig': {
      if (o.bone_template === 'custom') {
        const hasDesc = !!str(o.skeleton_description)?.trim();
        const h = str(o.hierarchy);
        if (hasDesc === !!h) errs.push('Custom skeleton: give exactly one of a description or a hierarchy.');
        if (h) {
          try {
            const arr = JSON.parse(h);
            if (!Array.isArray(arr) || arr.length < 1 || arr.length > 256) errs.push('Hierarchy must be a JSON array of 1–256 nodes.');
          } catch {
            errs.push('Hierarchy is not valid JSON.');
          }
        }
      }
      if (list(o.animation_preset).length > 10) errs.push('At most 10 animations.');
      if (o.export_skeleton_type && o.export_skeleton_type !== 'rodin') {
        if (o.geometry_file_format !== 'fbx') errs.push('UE5/Unity/ActorCore skeletons need FBX output.');
        if (!req.inputTaskId) errs.push('UE5/Unity/ActorCore skeletons need a Rodin task as input, not an uploaded model.');
      }
      break;
    }
    case 'image-to-image':
      if (images.length === 0) errs.push('Add 1–3 images to edit.');
      break;
  }
  const size = str(o.size);
  if (size) {
    const m = size.match(/^(\d+)x(\d+)$/);
    const px = m ? Number(m[1]) * Number(m[2]) : 0;
    if (!m || px < 512 * 512 || px > 2048 * 2048) errs.push('Size must be WIDTHxHEIGHT with 512² to 2048² pixels in total.');
  }
  return errs;
}

// ------------------------------------------------------------------ request building

async function appendImage(ctx: Ctx, fd: FormData, field: string, path: string, maxBytes: number) {
  const bytes = await ctx.readFile(path);
  if (bytes.byteLength > maxBytes) throw new ProviderError(`Rodin: ${basename(path)} is larger than ${Math.round(maxBytes / MB)} MB.`);
  fd.append(field, blobOf(bytes, imageMime(path)), basename(path));
}

async function appendModel(ctx: Ctx, fd: FormData, path: string) {
  const bytes = await ctx.readFile(path);
  fd.append('model', blobOf(bytes, modelMime(path)), basename(path));
}

function put(fd: FormData, key: string, v: unknown) {
  if (v === undefined || v === null || v === '') return;
  fd.append(key, typeof v === 'string' ? v : String(v));
}

function genForm(fd: FormData, o: Opts, prompt: string) {
  const tier = str(o.tier) ?? RODIN_DEFAULT_TIER;
  const g25 = T25.includes(tier);
  put(fd, 'tier', tier); // always sent: omitted tier silently falls back to Gen-1 "Regular"
  if (prompt) put(fd, 'prompt', prompt);
  put(fd, 'mesh_mode', o.mesh_mode);
  if (o.face_count_mode === 'custom') put(fd, 'quality_override', num(o.quality_override));
  else put(fd, 'quality', o.quality);
  put(fd, 'geometry_file_format', o.geometry_file_format ?? 'glb');
  if (o.texture === true) {
    put(fd, 'material', o.material ?? 'PBR');
    if (g25) put(fd, 'texture_mode', str(o.texture_mode));
    if (o.high_pack === true) fd.append('addons', 'HighPack');
    if (o.hd_texture === true) put(fd, 'hd_texture', true);
    if (g25 && o.uhd_texture === true) put(fd, 'uhd_texture', true);
    if (g25 && o.texture_delight === true) put(fd, 'texture_delight', true);
  } else {
    put(fd, 'material', 'None');
  }
  const bbox = parseBbox(o.bbox_condition);
  if (Array.isArray(bbox)) put(fd, 'bbox_condition', JSON.stringify(bbox));
  if (o.TAPose === true) put(fd, 'TAPose', true);
  if (o.use_original_alpha === true) put(fd, 'use_original_alpha', true);
  if (o.preview_render === true) put(fd, 'preview_render', true);
  if (str(o.is_symmetric) && o.is_symmetric !== 'unknown') put(fd, 'is_symmetric', o.is_symmetric);
  put(fd, 'seed', num(o.seed));
  if (g25) put(fd, 'geometry_instruct_mode', str(o.geometry_instruct_mode));
  if (g25 && o.is_micro === true) put(fd, 'is_micro', true);
  put(fd, 'detail_level', num(o.detail_level));
  if (o.soft === true) put(fd, 'soft', true);
  if (o.quad_normal === true) put(fd, 'quad_normal', true);
  const labels = list(o.image_label);
  if (labels.length) put(fd, 'image_label', JSON.stringify(labels));
}

async function buildForm(ctx: Ctx, req: GenerationRequest, o: Opts): Promise<{ path: string; body: FormData | string; json?: boolean }> {
  const fd = new FormData();
  const images = req.images ?? [];
  const prompt = (req.prompt ?? '').trim();
  switch (req.capability) {
    case 'image-to-3d':
    case 'multi-image-to-3d':
    case 'text-to-3d': {
      if (o.pipeline === 'agentic') {
        for (const p of images) await appendImage(ctx, fd, 'images', p, 25 * MB);
        put(fd, 'prompt', prompt);
        put(fd, 'tier', o.agentic_tier ?? 'standard');
        put(fd, 'export_type', o.export_type ?? 'glb');
        put(fd, 'route', str(o.route));
        return { path: '/rodin_agentic', body: fd };
      }
      for (const p of images) await appendImage(ctx, fd, 'images', p, 100 * MB);
      genForm(fd, o, prompt);
      return { path: '/rodin', body: fd };
    }
    case 'retexture': {
      for (const p of images) await appendImage(ctx, fd, 'images', p, 100 * MB);
      await appendModel(ctx, fd, req.modelPath!);
      put(fd, 'prompt', prompt);
      for (const k of ['material', 'texture_mode', 'resolution', 'geometry_file_format']) put(fd, k, o[k]);
      put(fd, 'escore', num(o.escore));
      put(fd, 'reference_scale', num(o.reference_scale));
      put(fd, 'seed', num(o.seed));
      for (const k of ['hd_texture', 'uhd_texture', 'texture_delight', 'preview_render']) if (o[k] === true) put(fd, k, true);
      const labels = list(o.image_label);
      if (labels.length) put(fd, 'image_label', JSON.stringify(labels));
      return { path: '/rodin_texture_only', body: fd };
    }
    case 'low-poly': {
      if (req.inputTaskId) put(fd, 'asset_id', req.inputTaskId);
      else if (req.modelPath) {
        await appendModel(ctx, fd, req.modelPath);
        put(fd, 'transfer_texture', o.transfer_texture === false ? 'false' : 'true');
      }
      for (const p of images) await appendImage(ctx, fd, 'images', p, 100 * MB);
      if (prompt && !req.modelPath) put(fd, 'prompt', prompt);
      put(fd, 'face_count', num(o.face_count));
      put(fd, 'mesh_mode', o.mesh_mode);
      put(fd, 'geometry_file_format', o.geometry_file_format ?? 'glb');
      put(fd, 'resolution', o.resolution);
      if (o.texture === true && !(req.modelPath && !req.inputTaskId)) {
        put(fd, 'material', o.material ?? 'PBR');
        put(fd, 'texture_mode', o.texture_mode);
        if (o.uhd_texture === true) put(fd, 'uhd_texture', true);
      } else if (!req.modelPath || req.inputTaskId) {
        put(fd, 'material', 'None');
      }
      const labels = list(o.image_label);
      if (labels.length && images.length) put(fd, 'image_label', JSON.stringify(labels));
      return { path: '/polygen', body: fd };
    }
    case 'segment': {
      if (req.inputTaskId) put(fd, 'asset_id', req.inputTaskId);
      else {
        await appendModel(ctx, fd, req.modelPath!);
        if (images[0]) await appendImage(ctx, fd, 'image', images[0], 100 * MB);
        put(fd, 'prompt', prompt);
      }
      put(fd, 'strength', num(o.strength));
      put(fd, 'instruction', str(o.instruction)?.trim());
      if (o.texture === true) {
        put(fd, 'material', o.material ?? 'PBR');
        put(fd, 'resolution', o.resolution);
        put(fd, 'escore', num(o.escore));
        put(fd, 'reference_scale', num(o.reference_scale));
      } else put(fd, 'material', 'None');
      put(fd, 'mesh_mode', o.mesh_mode);
      put(fd, 'quality_override', num(o.quality_override));
      put(fd, 'geometry_file_format', o.geometry_file_format ?? 'glb');
      put(fd, 'seed', num(o.seed));
      if (o.preview_render === true) put(fd, 'preview_render', true);
      return { path: '/bang', body: fd };
    }
    case 'rig': {
      if (req.inputTaskId) put(fd, 'asset_id', req.inputTaskId);
      else await appendModel(ctx, fd, req.modelPath!);
      put(fd, 'bone_template', o.bone_template ?? 'auto');
      if (o.bone_template === 'custom') {
        put(fd, 'skeleton_description', str(o.skeleton_description)?.trim());
        put(fd, 'hierarchy', str(o.hierarchy));
      }
      put(fd, 'skinning_method', o.skinning_method);
      for (const a of list(o.animation_preset)) fd.append('animation_preset', a);
      if (o.in_place === true) put(fd, 'in_place', true);
      put(fd, 'export_skeleton_type', o.export_skeleton_type);
      put(fd, 'geometry_file_format', o.geometry_file_format ?? 'glb');
      return { path: '/rigging', body: fd };
    }
    case 'text-to-image':
      return { path: '/images', body: JSON.stringify(compact({ prompt, size: str(o.size) })), json: true };
    case 'image-to-image':
      put(fd, 'prompt', prompt);
      put(fd, 'size', str(o.size));
      for (const p of images) await appendImage(ctx, fd, 'images', p, 10 * MB);
      return { path: '/images', body: fd };
    default:
      throw new ProviderError(`Rodin does not support "${req.capability}".`);
  }
}

// ------------------------------------------------------------------ status

interface RodinHandle {
  uuid?: string;
  key?: string;
  consumed?: number;
  /** Synchronous image result kept in memory. */
  image?: string;
}

const syncImages = new Map<string, { dataUrl: string; format: string; consumed?: number }>();

function imageFormat(b64: string): string {
  if (b64.startsWith('iVBOR')) return 'png';
  if (b64.startsWith('/9j/')) return 'jpg';
  if (b64.startsWith('UklGR')) return 'webp';
  return 'png';
}

export function normaliseRodinJobs(jobs: Array<{ status?: string }>): { state: TaskStatus['state']; progress: number; failed: boolean } {
  if (!jobs.length) return { state: 'pending', progress: 0, failed: false };
  const st = jobs.map((j) => String(j.status));
  if (st.includes('Failed')) return { state: 'failed', progress: 0, failed: true };
  const done = st.filter((s) => s === 'Done').length;
  const gen = st.filter((s) => s === 'Generating').length;
  if (done === st.length) return { state: 'succeeded', progress: 100, failed: false };
  const progress = Math.round(((done + gen * 0.5) / st.length) * 95);
  return { state: done + gen === 0 ? 'pending' : 'running', progress, failed: false };
}

export function normaliseRodinFiles(files: Array<{ name?: string; url?: string }>): { outputs: Output[]; thumbnailUrl?: string } {
  const outputs: Output[] = [];
  let thumb: string | undefined;
  for (const f of files) {
    if (!f.url) continue;
    const name = f.name ?? basename(new URL(f.url).pathname);
    const format = extOf(name) || formatFromUrl(f.url);
    outputs.push({ format, url: f.url, name });
    if (IMAGE_EXTS.includes(format) && (!thumb || /preview|render|thumb/i.test(name))) thumb = f.url;
  }
  outputs.sort((a, b) => Number(b.format === 'glb') - Number(a.format === 'glb'));
  return { outputs, thumbnailUrl: thumb };
}

// ------------------------------------------------------------------ API access

/** True when this request needs Full API access (Business / Unlimited), per the Quick Start prerequisites. */
export function rodinNeedsFullAccess(req: GenerationRequest): boolean {
  if (req.capability === 'rig') return false;
  if (!isGen(req.capability)) return true;
  const cap = CAPS.find((c) => c.id === req.capability);
  const o = cap ? resolveOptions(cap, req.options) : (req.options ?? {});
  if (o.pipeline === 'agentic') return true;
  return !RODIN_BASIC_TIERS.includes(str(o.tier) ?? RODIN_DEFAULT_TIER);
}

/** What the user asked for, in words, for error messages. */
function whatWasAsked(req: GenerationRequest): string {
  if (!isGen(req.capability)) return CAPS.find((c) => c.id === req.capability)?.label ?? req.capability;
  const cap = CAPS.find((c) => c.id === req.capability);
  const o = cap ? resolveOptions(cap, req.options) : (req.options ?? {});
  return o.pipeline === 'agentic' ? 'Rodin Agentic' : `tier ${str(o.tier) ?? RODIN_DEFAULT_TIER}`;
}

/** Plain explanation of Rodin's body-level error codes (docs: API Specification → Errors). */
export function explainRodinError(code: string, req: GenerationRequest, message?: string): string {
  const detail = message ? ` (Rodin: "${message}")` : '';
  switch (code) {
    case 'API_NO_ACTIVE_SUBSCRIPTION':
      return rodinNeedsFullAccess(req)
        ? `Your Rodin plan's API access doesn't cover ${whatWasAsked(req)}. Creator plans have Basic API access, which allows only Gen-2.5 Low and Gen-2.5 Extreme Low (and rigging); Medium, High, Extreme High, Gen-2, Agentic, texturing, low-poly, part splitting and images need a Business or Unlimited plan. Pick Gen-2.5 Low and run it again. Nothing was charged.`
        : `Your Rodin account has no active API access for ${whatWasAsked(req)}. Check the plan in the Hyper3D API dashboard (hyper3d.ai/workspace/api-dashboard). Nothing was charged.${detail}`;
    case 'API_SUBSCRIPTION_PLAN_TOO_LOW':
      return `Your Rodin plan doesn't include API access at all (credits alone aren't enough). A Creator plan or higher is needed. Nothing was charged.${detail}`;
    case 'API_INSUFFICIENT_FUNDS':
      return `Not enough Rodin credits for this request. Nothing was charged.${detail}`;
    case 'API_PARALLELISM_LIMIT_REACHED':
      return `Too many Rodin tasks are already running on your account. Try again when one finishes. Nothing was charged.`;
    case 'API_OBJECT_NOT_FOUND_ON_IMAGE':
      return `Rodin couldn't find an object in the image. Try a photo with one clear subject (or the background-removed cutout). Nothing was charged.`;
    case 'IMAGE_CONTENT_VIOLATION':
      return `Rodin refused the image (content not allowed in your region). Try another image. Nothing was charged.`;
    case 'INVALID_REQUEST':
      return `Rodin rejected the options as invalid${detail}. Nothing was charged.`;
    default:
      return `Rodin rejected the request (${code})${detail}. Nothing was charged.`;
  }
}

// ------------------------------------------------------------------ adapter

export function createRodinAdapter(deps?: ExtDeps): ProviderAdapter {
  const ctx = makeCtx('Rodin', 'Hyper3D Rodin task history (hyper3d.ai)', deps);

  async function postJson(path: string, apiKey: string, payload: unknown, action: string): Promise<Record<string, unknown>> {
    const res = await call(ctx, `${BASE}${path}`, { method: 'POST', headers: { ...bearer(apiKey), 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const body = await safeJson(res);
    if (!res.ok) throw httpError(ctx, res, body, action);
    return (body ?? {}) as Record<string, unknown>;
  }

  return {
    id: 'rodin',
    name: 'Hyper3D Rodin',
    website: 'https://hyper3d.ai',
    capabilities: CAPS,

    estimateCost(req) {
      const cap = findCap(CAPS, req.capability, 'Rodin');
      return estimate(req, resolveOptions(cap, req.options));
    },

    validate(req) {
      const cap = CAPS.find((c) => c.id === req.capability);
      if (!cap) return [`Rodin does not support "${req.capability}".`];
      return validate(cap, req, resolveOptions(cap, req.options));
    },

    async balance(apiKey) {
      const res = await call(ctx, `${BASE}/check_balance`, { method: 'GET', headers: bearer(apiKey) });
      const body = (await safeJson(res)) as Record<string, unknown> | undefined;
      if (!res.ok) throw httpError(ctx, res, body, 'balance check');
      if (str(body?.error)) throw new ProviderError(`Rodin: balance check failed: ${messageOf(body)}`);
      return { amount: num(body?.balance) ?? 0, unit: 'credits' } as ProviderBalance;
    },

    async submit(req, apiKey) {
      const cap = findCap(CAPS, req.capability, 'Rodin');
      const o = resolveOptions(cap, req.options);
      const problems = validate(cap, req, o);
      if (problems.length) throw new ProviderError(`Rodin: ${problems.join(' ')}`);
      const { path, body, json } = await buildForm(ctx, req, o);
      const headers: Record<string, string> = { ...bearer(apiKey) };
      if (json) headers['Content-Type'] = 'application/json'; // FormData sets its own boundary
      const res = await call(ctx, `${BASE}${path}`, { method: 'POST', headers, body }, { create: true });
      const data = (await safeJson(res)) as Record<string, unknown> | undefined;
      if (!res.ok) throw httpError(ctx, res, data, 'submit');
      // HTTP 201 can still be a rejection.
      if (data && str(data.error)) {
        const msg = typeof data.message === 'string' && data.message ? data.message : undefined;
        throw new ProviderError(explainRodinError(String(data.error), req, msg), res.status, String(data.error));
      }
      const consumed = num(data?.consumed);
      if (path === '/images') {
        const first = Array.isArray(data?.data) ? (data!.data as Array<{ b64_json?: string }>)[0] : undefined;
        if (!first?.b64_json) throw new ProviderError('Rodin: image request returned no image.');
        const format = imageFormat(first.b64_json);
        const id = `image-${globalThis.crypto.randomUUID()}`;
        const mime = format === 'jpg' ? 'image/jpeg' : `image/${format}`;
        syncImages.set(id, { dataUrl: `data:${mime};base64,${first.b64_json}`, format, consumed });
        return { taskId: id, handle: encodeHandle({ image: id }) };
      }
      const uuid = str(data?.uuid);
      const jobs = (data?.jobs ?? data?.job) as { subscription_key?: string } | undefined; // Agentic returns `job`
      const key = str(jobs?.subscription_key);
      if (!uuid || !key) {
        throw new ProviderError(`Rodin did not accept the request (no task uuid). ${messageOf(data) ?? ''}`.trim(), res.status);
      }
      return { taskId: uuid, handle: encodeHandle(compact({ uuid, key, consumed })) };
    },

    async poll(handle, apiKey) {
      const h = decodeHandle<RodinHandle>(handle, 'Rodin');
      if (h.image) {
        const img = syncImages.get(h.image);
        if (!img) return { state: 'failed', progress: 0, error: 'The generated image is no longer in memory (Forge restarted before saving it).' };
        return compact({ state: 'succeeded', progress: 100, outputs: [{ format: img.format, url: img.dataUrl, name: `image.${img.format}` }], thumbnailUrl: img.dataUrl, creditsUsed: img.consumed }) as TaskStatus;
      }
      if (!h.uuid || !h.key) throw new ProviderError('Rodin: invalid task handle.');
      const st = await postJson('/status', apiKey, { subscription_key: h.key }, 'status check');
      if (str(st.error)) return { state: 'failed', progress: 0, error: `Rodin: ${st.error}${st.message ? ` — ${String(st.message)}` : ''}` };
      const jobs = Array.isArray(st.jobs) ? (st.jobs as Array<{ status?: string }>) : [];
      const n = normaliseRodinJobs(jobs);
      if (n.failed) return { state: 'failed', progress: 0, error: 'A Rodin job failed; no result will be produced.' };
      if (n.state !== 'succeeded') return { state: n.state, progress: n.progress };
      const dl = await postJson('/download', apiKey, { task_uuid: h.uuid }, 'download');
      if (str(dl.error)) return { state: 'failed', progress: 100, error: `Rodin download failed: ${dl.error}${dl.message ? ` — ${String(dl.message)}` : ''}` };
      const files = Array.isArray(dl.list) ? (dl.list as Array<{ name?: string; url?: string }>) : [];
      if (!files.length) return { state: 'running', progress: 99 };
      const { outputs, thumbnailUrl } = normaliseRodinFiles(files);
      return compact({ state: 'succeeded', progress: 100, outputs, thumbnailUrl, creditsUsed: h.consumed }) as TaskStatus;
    },

    async cancel() {
      return false; // Rodin has no cancel endpoint.
    },
  };
}
