// Tripo adapter. Source of truth: docs/providers/tripo-pages/*.txt (v3 API).
// Base https://openapi.tripo3d.ai/v3, Bearer auth, JSON bodies. Local files go through
// POST /files (multipart field `file`) first; the returned file_token is passed as `input`.
// Credits: developers.tripo3d.ai/en/pricing (fetched 2026-11-30; not in the local docs).

import type { Capability, CapabilityId, CostEstimate, GenerationRequest, OptionField, ProviderBalance, TaskState, TaskStatus } from '../../shared/types';
import type { ProviderAdapter } from './types';
import {
  MB, ProviderError, basename, bearer, blobOf, bool, call, clampProgress, compact, decodeHandle, encodeHandle, extOf, findCap,
  formatFromUrl, httpError, imageMime, list, makeCtx, messageOf, modelMime, num, resolveOptions, round2, safeJson, str,
  validateFields, validateInputs,
} from './common.ts';
import type { Ctx, ExtDeps, Opts, Output } from './common.ts';

const BASE = 'https://openapi.tripo3d.ai/v3';
const opt = (value: string, label = value) => ({ value, label });

const H31 = 'v3.1-20260211';
const H30 = 'v3.0-20250812';
const H25 = 'v2.5-20250123';
const P2 = 'P2-20260801';
const P1 = 'P1-20260311';
const H = [H31, H30, H25];
const H3 = [H31, H30];
const MODELS = [opt(H31, 'H3.1 (best detail, printing)'), opt(H30, 'H3.0'), opt(H25, 'H2.5 (legacy)'), opt(P2, 'P2 (low-poly, quads)'), opt(P1, 'P1 (low-poly)')];
const VIEWS = ['front', 'left', 'back', 'right'];

type Kind = 'text' | 'image' | 'multi';

function genFields(kind: Kind): OptionField[] {
  const tex = { texture: [true] };
  const f: OptionField[] = [
    { key: 'model', label: 'Model', type: 'select', options: MODELS, default: H31 },
    { key: 'texture', label: 'Texture', type: 'boolean', default: false, help: 'Off gives bare geometry (best for single-colour prints).' },
    { key: 'pbr', label: 'PBR maps', type: 'boolean', default: false, showIf: tex },
    {
      key: 'texture_quality', label: 'Texture quality', type: 'select', default: 'standard', showIf: tex,
      options: [opt('fast', 'Fast'), opt('standard', 'Standard'), opt('detailed', 'HD (+10)'), opt('extreme', '8K Ultra (+20)')],
    },
    { key: 'geometry_quality', label: 'Geometry quality', type: 'select', default: 'standard', showIf: { model: H3 }, options: [opt('standard', 'Standard'), opt('detailed', 'Ultra (+20)')] },
    { key: 'face_limit', label: 'Max faces', type: 'number', min: 500, max: 20000, step: 1, showIf: { model: H3, smart_low_poly: [true] }, help: 'Smart low-poly: 500–20,000 (quads 10,000).' },
    { key: 'face_limit', label: 'Max faces', type: 'number', min: 1, max: 2000000, step: 1, showIf: { model: [H31] }, help: 'Empty = adaptive. 1.5M (2M with Ultra); quads 150k.' },
    { key: 'face_limit', label: 'Max faces', type: 'number', min: 1, max: 2000000, step: 1, showIf: { model: [H30] }, help: 'Empty = adaptive. 1M (2M with Ultra); quads 150k.' },
    { key: 'face_limit', label: 'Max faces', type: 'number', min: 1, max: 500000, step: 1, showIf: { model: [H25] }, help: 'Empty = adaptive.' },
    { key: 'face_limit', label: 'Max faces', type: 'number', min: 48, max: 50000, step: 1, showIf: { model: [P2] }, help: 'Empty = adaptive; quads max 25,000.' },
    { key: 'face_limit', label: 'Max faces', type: 'number', min: 50, max: 20000, step: 1, showIf: { model: [P1] }, help: 'Empty = adaptive.' },
    { key: 'quad', label: 'Quad mesh (+5 on H)', type: 'boolean', default: false, showIf: { model: [H31, H30, P2] }, help: 'H series forces FBX output.' },
    { key: 'smart_low_poly', label: 'Smart low-poly (+10)', type: 'boolean', default: false, showIf: { model: H3 }, help: 'Hand-made style topology; simple objects only.' },
    { key: 'generate_parts', label: 'Generate parts (+20)', type: 'boolean', default: false, showIf: { model: H3 }, help: 'Needs texture and PBR off, no quad / smart low-poly.' },
    { key: 'auto_size', label: 'Real-world size (m)', type: 'boolean', default: false, advanced: true },
  ];
  if (kind !== 'text') {
    f.push(
      { key: 'texture_alignment', label: 'Texture alignment', type: 'select', default: 'original_image', showIf: tex, advanced: true, options: [opt('original_image', 'Match image colours'), opt('geometry', 'Match geometry')] },
      { key: 'orientation', label: 'Orientation', type: 'select', default: 'default', showIf: tex, advanced: true, options: [opt('default', 'Automatic'), opt('align_image', 'Align to image view')] },
    );
  }
  f.push(
    { key: 'texture_version', label: 'Texture model', type: 'select', default: '', showIf: tex, advanced: true, options: [opt('', 'Default'), opt('v3.5-20260815', 'v3.5'), opt('v3.0-20250812', 'v3.0 (runs as v3.5)'), opt('v2.5-20250123', 'v2.5')] },
    { key: 'delight', label: 'Remove baked lighting', type: 'boolean', default: false, showIf: tex, advanced: true },
    { key: 'texture_seed', label: 'Texture seed', type: 'number', min: 0, step: 1, showIf: tex, advanced: true },
    { key: 'model_seed', label: 'Geometry seed', type: 'number', min: 0, step: 1, advanced: true },
    { key: 'compress', label: 'Compression', type: 'select', default: '', showIf: { model: H3 }, advanced: true, options: [opt('', 'None'), opt('geometry', 'Meshopt geometry')] },
    { key: 'export_uv', label: 'Unwrap UVs', type: 'boolean', default: true, advanced: true },
    { key: 'export_orientation', label: 'Forward axis', type: 'select', default: '+x', advanced: true, options: ['+x', '-x', '+y', '-y'].map((a) => opt(a)), help: 'Leave +x if you will post-process the model.' },
  );
  if (kind === 'image') f.push({ key: 'enable_image_autofix', label: 'Auto-fix input image', type: 'boolean', default: false, advanced: true });
  if (kind === 'text') {
    f.push(
      { key: 'negative_prompt', label: 'Negative prompt', type: 'text', advanced: true, help: 'Up to 255 characters.' },
      { key: 'image_seed', label: 'Image seed', type: 'number', min: 0, step: 1, advanced: true },
    );
  }
  if (kind === 'multi') f.unshift({ key: 'views', label: 'Views (in image order)', type: 'tags', options: VIEWS.map((v) => opt(v)), default: VIEWS, help: 'First image must be the front.' });
  return f;
}

const BIPED_V3 = ['idle', 'walk', 'run', 'dive', 'climb', 'jump', 'slash', 'shoot', 'hurt', 'fall', 'turn'].map((a) => `preset:${a}`);
const OTHER_V25 = ['preset:quadruped:walk', 'preset:hexapod:walk', 'preset:octopod:walk', 'preset:serpentine:march', 'preset:aquatic:march'];
const BIPED_V1 = (
  'afraid agree angry_01 angry_02 angry_03 basketball_shot bow box_01 box_02 box_03 cast_a_spell cheer chop clap climb complain_01 complain_02 ' +
  'cross_body_crunch crossover_dribble cry dance_01 dance_02 dance_03 dance_04 dance_05 dance_06 defeat_02 defeat_03 depressed dig dive dribble fall fire ' +
  'flee_01 flee_02 flip fold_arms football_catch football_pass football_save freaky frightened front_kick_01 front_kick_02 frustrated_01 frustrated_02 golf ' +
  'greet_01 greet_02 greet_03 greet_04 heart_pose hit_to_body_01 hit_to_body_02 hit_to_head hit_to_side hit_to_stomach hug hurt idle jump jump_down ' +
  'jump_rope_01 jump_rope_02 laugh_01 laugh_02 lift_heavy look_around make_a_call_01 make_a_call_02 pitch_baseball play_mobile_game play_video_game press ' +
  'run run_upstairs scared_01 scared_02 scratch shoot shovel sing_01 sing_02 sing_03 sing_04 sit slash sob standing_relax surf swagger swim turn ' +
  'victory_celebration volleyball wait walk warm_up wave_goodbye_01 wave_goodbye_02'
).split(' ').map((a) => `preset:biped:${a}`);

const IMG_MODELS = [
  opt('seedream_v4', 'Seedream v4 (5)'), opt('seedream_v5', 'Seedream v5 (5)'), opt('banana', 'Banana (5, ≤1K)'), opt('banana_pro', 'Banana Pro'),
  opt('banana2', 'Banana 2'), opt('chat_image_2', 'Chat Image 2'), opt('chat_image_2.5_flare', 'Chat Image 2.5 Flare'),
  opt('chat_image_2.5_sunburst', 'Chat Image 2.5 Sunburst'), opt('chat_image_1.5', 'Chat Image 1.5 (retiring)'), opt('chat_image_1', 'Chat Image 1 (retiring)'),
];
const ASPECT = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];

function imageFields(edit: boolean): OptionField[] {
  const c25 = ['chat_image_2.5_flare', 'chat_image_2.5_sunburst'];
  const models = edit ? IMG_MODELS.filter((m) => m.value !== 'seedream_v4') : IMG_MODELS;
  const templates = edit ? ['t_pose', 'character_completion', '3d_enhance', 'variants', 'figure'] : ['asset_extraction', 'character_completion', 't_pose', 'variants', 'figure'];
  return [
    { key: 'model', label: 'Image model', type: 'select', options: models, default: edit ? 'seedream_v5' : 'seedream_v4' },
    { key: 'size', label: 'Size', type: 'text', default: '2048x2048', showIf: { model: models.map((m) => m.value).filter((m) => !m.startsWith('banana')) }, help: '1K / 2K / 4K or WIDTHxHEIGHT.' },
    { key: 'aspect_ratio', label: 'Aspect ratio', type: 'select', default: '1:1', showIf: { model: ['banana', 'banana_pro'] }, options: ASPECT.map((a) => opt(a)) },
    { key: 'aspect_ratio', label: 'Aspect ratio', type: 'select', default: '1:1', showIf: { model: ['banana2'] }, options: [...ASPECT, '1:8', '1:4', '4:1', '8:1'].map((a) => opt(a)) },
    { key: 'quality', label: 'Quality', type: 'select', default: 'low', showIf: { model: ['chat_image_2'] }, options: [opt('low'), opt('medium'), opt('high', 'high (extra)')] },
    { key: 'quality', label: 'Quality', type: 'select', default: 'low', showIf: { model: c25 }, options: [opt('low'), opt('medium'), opt('high', 'high (extra)'), opt('xhigh', 'xhigh (extra)'), opt('max', 'max (extra)')] },
    { key: 'background', label: 'Background', type: 'select', default: '', showIf: { model: c25 }, options: [opt('', 'Model decides'), opt('auto'), opt('opaque'), opt('transparent', 'Transparent (PNG)')] },
    { key: 'output_format', label: 'Format', type: 'select', default: 'png', options: [opt('png', 'PNG'), opt('jpeg', 'JPEG')] },
    { key: 'watermark', label: 'AI watermark', type: 'boolean', default: false, showIf: { model: ['seedream_v4', 'seedream_v5'] }, advanced: true },
    { key: 'template', label: 'Template', type: 'select', default: '', options: [opt('', 'None'), ...templates.map((t) => opt(t))], help: edit ? 'With a template the prompt is optional.' : undefined },
  ];
}

const CAPS: Capability[] = [
  { id: 'image-to-3d', label: 'Image to 3D', description: 'One image to a 3D model (H or P series).', inputs: { images: 'one', maxImages: 1, prompt: 'none', model: 'none' }, fields: genFields('image') },
  { id: 'multi-image-to-3d', label: 'Multi-view to 3D', description: '2–4 views (front required) to a 3D model.', inputs: { images: 'many', maxImages: 4, prompt: 'none', model: 'none' }, fields: genFields('multi') },
  { id: 'text-to-3d', label: 'Text to 3D', description: 'Prompt to a 3D model.', inputs: { images: 'none', prompt: 'required', model: 'none' }, fields: genFields('text') },
  {
    id: 'retexture', label: 'Texture', description: 'Regenerate textures for a model from a prompt or reference images.',
    inputs: { images: 'many', maxImages: 4, prompt: 'optional', model: 'required' },
    fields: [
      { key: 'model', label: 'Texture model', type: 'select', default: 'v3.5-20260815', options: [opt('v3.5-20260815', 'v3.5'), opt('v3.0-20250812', 'v3.0 (runs as v3.5)'), opt('v2.5-20250123', 'v2.5 (for H2.5 models)')] },
      { key: 'texture_quality', label: 'Quality', type: 'select', default: 'standard', options: [opt('fast', 'Fast (10)'), opt('standard', 'Standard (10)'), opt('detailed', 'HD (20)'), opt('extreme', '8K Ultra (30)')] },
      { key: 'pbr', label: 'PBR maps', type: 'boolean', default: true },
      { key: 'image_use', label: 'Images are', type: 'select', default: 'reference', options: [opt('reference', 'Reference (1 image) / views (2–4)'), opt('style', 'Style image for the prompt')] },
      { key: 'views', label: 'Views (in image order)', type: 'tags', options: VIEWS.map((v) => opt(v)), default: VIEWS, advanced: true },
      { key: 'texture_alignment', label: 'Alignment', type: 'select', default: 'original_image', advanced: true, options: [opt('original_image', 'Match image colours'), opt('geometry', 'Match geometry')] },
      { key: 'delight', label: 'Remove baked lighting', type: 'boolean', default: false, advanced: true },
      { key: 'bake', label: 'Bake materials', type: 'boolean', default: true, advanced: true },
      { key: 'texture_seed', label: 'Seed', type: 'number', min: 0, step: 1, advanced: true },
      { key: 'part_names', label: 'Only these parts', type: 'tags', default: [], advanced: true },
      { key: 'compress', label: 'Compression', type: 'select', default: '', advanced: true, options: [opt('', 'None'), opt('geometry', 'Meshopt geometry')] },
    ],
  },
  {
    id: 'low-poly', label: 'Retopology', description: 'Reduce face count with clean topology (mesh/decimate).',
    inputs: { images: 'none', prompt: 'none', model: 'required' },
    fields: [
      { key: 'model', label: 'Algorithm', type: 'select', default: 'v2.0', options: [opt('v2.0', 'v2.0 Smart (30)'), opt('v3.0', 'v3.0 (35, quads 40)'), opt('v1.0', 'v1.0 Basic (10)')] },
      { key: 'face_limit', label: 'Target faces', type: 'number', min: 500, max: 20000, step: 1, showIf: { model: ['v3.0'] }, help: 'Empty = adaptive. Quads max 10,000.' },
      { key: 'face_limit', label: 'Target faces', type: 'number', min: 1, step: 1, default: 10000, showIf: { model: ['v1.0', 'v2.0'] } },
      { key: 'quad', label: 'Quad mesh', type: 'boolean', default: false },
      { key: 'smart_uv', label: 'Unwrap UVs', type: 'boolean', default: false, showIf: { model: ['v3.0'] } },
      { key: 'bake', label: 'Bake textures', type: 'boolean', default: true, showIf: { model: ['v2.0', 'v3.0'] } },
      { key: 'part_names', label: 'Only these parts', type: 'tags', default: [], showIf: { model: ['v2.0', 'v3.0'] }, advanced: true },
    ],
  },
  {
    id: 'segment', label: 'Segment into parts', description: 'Split a model into semantic parts.',
    inputs: { images: 'none', prompt: 'none', model: 'required' },
    fields: [
      { key: 'method', label: 'Method', type: 'select', default: 'segment', options: [opt('segment', 'Mesh segmentation (40)'), opt('smart', 'Smart segmentation, GLB (55)')] },
      { key: 'seg_model', label: 'Version', type: 'select', default: 'v1.0-20250506', showIf: { method: ['segment'] }, options: [opt('v1.0-20250506', 'v1 geometry'), opt('v2.0-20260430', 'v2 semantic (beta)')] },
      { key: 'segmentation_granularity', label: 'Granularity', type: 'select', default: 'balanced', showIf: { method: ['segment'], seg_model: ['v2.0-20260430'] }, options: [opt('simple'), opt('balanced'), opt('detailed')] },
      { key: 'split_by_connectivity', label: 'Split by connectivity', type: 'boolean', default: true, showIf: { method: ['segment'], seg_model: ['v2.0-20260430'] } },
      { key: 'granularity', label: 'Granularity', type: 'select', default: 'medium', showIf: { method: ['smart'] }, options: [opt('coarse'), opt('medium'), opt('fine')] },
      { key: 'hint', label: 'Parts hint', type: 'text', showIf: { method: ['smart'] }, help: 'e.g. "head, body, arms".' },
      { key: 'transform', label: '4×4 transform', type: 'text', default: '1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1', showIf: { method: ['smart'] }, advanced: true, help: '16 numbers, column-major.' },
    ],
  },
  {
    id: 'rig', label: 'Auto-rig', description: 'Add a skeleton (run on a generation task or a model file).',
    inputs: { images: 'none', prompt: 'none', model: 'required' },
    fields: [
      { key: 'model', label: 'Rig version', type: 'select', default: 'v1.0-20240301', options: [opt('v1.0-20240301', 'v1.0 (humanoid, 90+ presets)'), opt('v3.0-20260909', 'v3.0 (recommended humanoid)'), opt('v2.5-20260210', 'v2.5 (creatures)')] },
      { key: 'rig_type', label: 'Body type', type: 'select', default: 'biped', options: ['biped', 'quadruped', 'hexapod', 'octopod', 'avian', 'serpentine', 'aquatic', 'others'].map((r) => opt(r)) },
      { key: 'spec', label: 'Bone naming', type: 'select', default: 'tripo', showIf: { rig_type: ['biped'] }, options: ['tripo', 'mixamo', 'actorcore', 'unity', 'unreal', 'vrm'].map((s) => opt(s)) },
      { key: 'out_format', label: 'Format', type: 'select', default: 'glb', options: [opt('glb', 'GLB'), opt('fbx', 'FBX')] },
    ],
  },
  {
    id: 'animate', label: 'Animate (retarget)', description: 'Apply preset animations to a Tripo rig task.',
    inputs: { images: 'none', prompt: 'none', model: 'required' },
    fields: [
      { key: 'animations', label: 'Animations', type: 'tags', default: ['preset:walk'], options: [...BIPED_V3, ...OTHER_V25, ...BIPED_V1].map((a) => opt(a)), help: 'Up to 5; 10 credits each. preset:* for v3.0 rigs, preset:biped:* for v1.0 rigs.' },
      { key: 'out_format', label: 'Format', type: 'select', default: 'glb', options: [opt('glb', 'GLB'), opt('fbx', 'FBX')] },
      { key: 'export_with_geometry', label: 'Include mesh', type: 'boolean', default: true },
      { key: 'animate_in_place', label: 'In place', type: 'boolean', default: false },
    ],
  },
  { id: 'text-to-image', label: 'Text to image', description: 'Generate a reference image.', inputs: { images: 'none', prompt: 'required', model: 'none' }, fields: imageFields(false) },
  { id: 'image-to-image', label: 'Image to image', description: 'Edit or combine reference images.', inputs: { images: 'many', maxImages: 16, prompt: 'optional', model: 'none' }, fields: imageFields(true) },
  {
    id: 'convert', label: 'Convert format', description: 'Export to STL / 3MF / FBX / … (5 credits; 10 with mesh options).',
    inputs: { images: 'none', prompt: 'none', model: 'required' },
    fields: [
      { key: 'format', label: 'Format', type: 'select', default: 'STL', options: ['STL', '3MF', 'GLTF', 'FBX', 'OBJ', 'USDZ'].map((f) => opt(f)) },
      { key: 'face_limit', label: 'Max faces (advanced price)', type: 'number', min: 1, step: 1 },
      { key: 'quad', label: 'Quad mesh (advanced price)', type: 'boolean', default: false },
      { key: 'force_symmetry', label: 'Force symmetry', type: 'boolean', default: false, showIf: { quad: [true] } },
      { key: 'flatten_bottom', label: 'Flatten bottom (advanced price)', type: 'boolean', default: false },
      { key: 'flatten_bottom_threshold', label: 'Flatten depth', type: 'number', min: 0, step: 0.001, default: 0.01, showIf: { flatten_bottom: [true] } },
      { key: 'pivot_to_center_bottom', label: 'Pivot to bottom centre (advanced price)', type: 'boolean', default: false },
      { key: 'scale_factor', label: 'Scale (advanced price if ≠ 1)', type: 'number', min: 0, step: 0.01, default: 1 },
      { key: 'texture_size', label: 'Texture size (advanced price if ≠ 4096)', type: 'number', min: 1, step: 1, default: 4096, advanced: true },
      { key: 'texture_format', label: 'Texture format (advanced price if ≠ JPEG)', type: 'select', default: 'JPEG', advanced: true, options: ['JPEG', 'PNG', 'WEBP', 'BMP', 'DPX', 'HDR', 'OPEN_EXR', 'TARGA', 'TIFF'].map((f) => opt(f)) },
      { key: 'bake', label: 'Bake materials', type: 'boolean', default: true, advanced: true },
      { key: 'pack_uv', label: 'Pack UVs', type: 'boolean', default: false, advanced: true },
      { key: 'export_vertex_colors', label: 'Vertex colours', type: 'boolean', default: false, showIf: { format: ['OBJ', 'GLTF'] }, advanced: true },
      { key: 'with_animation', label: 'Keep skeleton/animation', type: 'boolean', default: true, advanced: true },
      { key: 'animate_in_place', label: 'Animation in place', type: 'boolean', default: false, advanced: true },
      { key: 'part_names', label: 'Only these parts', type: 'tags', default: [], advanced: true },
      { key: 'export_orientation', label: 'Forward axis', type: 'select', default: '+x', advanced: true, options: ['+x', '-x', '+y', '-y'].map((a) => opt(a)) },
      { key: 'fbx_preset', label: 'FBX preset', type: 'select', default: 'blender', showIf: { format: ['FBX'] }, advanced: true, options: ['blender', '3dsmax', 'mixamo', 'bake_scale'].map((p) => opt(p)) },
      { key: 'texture_packaging', label: 'FBX textures', type: 'select', default: 'embedded', showIf: { format: ['FBX'] }, advanced: true, options: [opt('embedded', 'Embedded'), opt('zip', 'Zip with separate images')] },
    ],
  },
];

const PATH: Partial<Record<CapabilityId, string>> = {
  'image-to-3d': '/generation/image-to-model',
  'multi-image-to-3d': '/generation/multiview-to-model',
  'text-to-3d': '/generation/text-to-model',
  retexture: '/models/texture',
  'low-poly': '/mesh/decimate',
  segment: '/mesh/segment',
  rig: '/animations/rig',
  animate: '/animations/retarget',
  'text-to-image': '/generation/text-to-image',
  'image-to-image': '/generation/image-to-image',
  convert: '/models/convert',
};

// ------------------------------------------------------------------ cost

const isGen = (c: CapabilityId) => c === 'image-to-3d' || c === 'multi-image-to-3d' || c === 'text-to-3d';
const TEX_ADD: Record<string, number> = { fast: 10, standard: 10, detailed: 20, extreme: 30 };

function sizeTier(size: string | undefined): '1K' | '2K' | '4K' {
  const s = (size ?? '2048x2048').trim().toUpperCase();
  if (s === '1K' || s === '2K' || s === '4K') return s;
  if (s === 'AUTO') return '2K';
  const m = s.match(/^(\d+)X(\d+)$/);
  if (!m) return '2K';
  const edge = Math.max(Number(m[1]), Number(m[2]));
  return edge <= 1024 ? '1K' : edge <= 2048 ? '2K' : '4K';
}

const IMG_PRICE: Record<string, [number, number, number]> = {
  seedream_v4: [5, 5, 5], seedream_v5: [5, 5, 5], banana: [5, 5, 5], banana2: [10, 10, 15], banana_pro: [15, 15, 20],
  chat_image_1: [5, 5, 5], 'chat_image_1.5': [10, 10, 10], chat_image_2: [10, 10, 15], 'chat_image_2.5_flare': [10, 10, 15], 'chat_image_2.5_sunburst': [10, 10, 15],
};
const QUALITY_PRICE: Record<string, [number, number, number]> = { high: [20, 25, 40], xhigh: [25, 30, 45], max: [30, 50, 50] };

function estimate(req: GenerationRequest, o: Opts): CostEstimate {
  const unit = 'credits';
  if (isGen(req.capability)) {
    const model = str(o.model) ?? H31;
    const textured = o.texture === true || o.pbr === true;
    const tq = str(o.texture_quality) ?? 'standard';
    if (model === P2 || model === P1) {
      const base = model === P2 ? 100 : req.capability === 'text-to-3d' ? 30 : 40;
      const amount = base + (textured ? TEX_ADD[tq] ?? 10 : 0);
      const note = model === P2 ? 'P2: 100 untextured; 110/120/130 with standard/HD/8K texture.' : 'P1 base price (30 text / 40 image) is from the older Tripo pricing table; verify.';
      return { amount, unit, note };
    }
    const base = req.capability === 'text-to-3d' ? 10 : 20;
    let amount = base;
    const parts = [`base ${base}`];
    const add = (n: number, what: string) => { amount += n; parts.push(`${what} +${n}`); };
    if (textured) add(10, 'texture');
    if (textured && tq === 'detailed') add(10, 'HD texture');
    if (textured && tq === 'extreme') add(20, '8K texture');
    if (H3.includes(model) && o.geometry_quality === 'detailed') add(20, 'HD geometry');
    if (H3.includes(model) && o.quad === true) add(5, 'quad');
    if (H3.includes(model) && o.smart_low_poly === true) add(10, 'smart low-poly');
    if (H3.includes(model) && o.generate_parts === true) add(20, 'parts');
    return { amount, unit, note: parts.join(' + ') };
  }
  switch (req.capability) {
    case 'retexture':
      return { amount: TEX_ADD[str(o.texture_quality) ?? 'standard'] ?? 10, unit };
    case 'low-poly': {
      const m = str(o.model) ?? 'v2.0';
      return { amount: m === 'v3.0' ? (o.quad === true ? 40 : 35) : m === 'v1.0' ? 10 : 30, unit };
    }
    case 'segment':
      return { amount: o.method === 'smart' ? 55 : 40, unit };
    case 'rig':
      return { amount: 25, unit };
    case 'animate': {
      const n = Math.max(1, list(o.animations).length);
      return { amount: 10 * n, unit, note: `10 credits × ${n} animation${n > 1 ? 's' : ''}.` };
    }
    case 'convert': {
      const adv = advancedConvert(o);
      return { amount: adv.length ? 10 : 5, unit, note: adv.length ? `Advanced convert (${adv.join(', ')}).` : 'Basic convert.' };
    }
    case 'text-to-image':
    case 'image-to-image': {
      const m = str(o.model) ?? (req.capability === 'text-to-image' ? 'seedream_v4' : 'seedream_v5');
      const banana = m.startsWith('banana');
      const tier = banana ? '2K' : sizeTier(str(o.size));
      const i = tier === '1K' ? 0 : tier === '2K' ? 1 : 2;
      const q = str(o.quality);
      const table = q && QUALITY_PRICE[q] && m.startsWith('chat_image_2') ? QUALITY_PRICE[q] : IMG_PRICE[m] ?? [10, 10, 15];
      const note = banana && m !== 'banana' ? 'Banana models size by aspect ratio; priced at the 2K tier (assumed).' : undefined;
      return compact({ amount: table[i], unit, note }) as CostEstimate;
    }
    default:
      return { amount: 0, unit, note: 'Not supported by Tripo.' };
  }
}

/** Options that switch convert to the 10-credit "advanced" price, when not default. */
function advancedConvert(o: Opts): string[] {
  const out: string[] = [];
  if (o.quad === true) out.push('quad');
  if (num(o.face_limit) !== undefined) out.push('face_limit');
  if (o.flatten_bottom === true) out.push('flatten_bottom');
  if (o.flatten_bottom === true && num(o.flatten_bottom_threshold) !== undefined && o.flatten_bottom_threshold !== 0.01) out.push('flatten_bottom_threshold');
  if (num(o.texture_size) !== undefined && o.texture_size !== 4096) out.push('texture_size');
  if (str(o.texture_format) && o.texture_format !== 'JPEG') out.push('texture_format');
  if (o.pivot_to_center_bottom === true) out.push('pivot_to_center_bottom');
  if (num(o.scale_factor) !== undefined && o.scale_factor !== 1) out.push('scale_factor');
  return out;
}

// ------------------------------------------------------------------ validation

const MODEL_EXTS = ['glb', 'gltf', 'fbx', 'obj', 'stl'];

function validate(cap: Capability, req: GenerationRequest, o: Opts): string[] {
  const errs = [...validateInputs(cap, req, { promptMax: 1024 }), ...validateFields(cap, o)];
  const images = req.images ?? [];
  const prompt = (req.prompt ?? '').trim();
  for (const p of images) if (!['jpg', 'jpeg', 'png'].includes(extOf(p))) errs.push(`Tripo uploads take JPG or PNG images (${basename(p)}).`);
  if (req.modelPath && !req.inputTaskId && cap.inputs.model !== 'none') {
    const allowed = req.capability === 'rig' ? ['glb', 'fbx', 'obj', 'stl'] : req.capability === 'segment' && o.method === 'smart' ? ['glb'] : MODEL_EXTS;
    if (!allowed.includes(extOf(req.modelPath))) errs.push(`Tripo accepts ${allowed.join(', ')} here (got .${extOf(req.modelPath)}).`);
  }

  if (isGen(req.capability)) {
    const model = str(o.model) ?? H31;
    if (req.capability === 'image-to-3d' && images.length !== 1 && !req.inputTaskId) errs.push('Add one image (or pick a previous image task).');
    if (req.capability === 'multi-image-to-3d') {
      if (images.length < 2) errs.push('Multi-view needs at least 2 images (front + others).');
      const views = list(o.views).slice(0, images.length);
      if (views.length < images.length) errs.push('Give a view (front/left/back/right) for every image.');
      if (!views.includes('front')) errs.push('One image must be the front view.');
      if (new Set(views).size !== views.length) errs.push('Each view can be used once.');
    }
    const neg = str(o.negative_prompt);
    if (neg && neg.length > 255) errs.push('Negative prompt must be at most 255 characters.');
    if (o.generate_parts === true) {
      if (o.texture === true || o.pbr === true) errs.push('Generate parts needs texture and PBR off.');
      if (o.quad === true || o.smart_low_poly === true) errs.push('Generate parts cannot be combined with quad or smart low-poly.');
    }
    if (o.quad === true && model === P1) errs.push('P1 does not support quad meshes (use P2).');
    const fl = num(o.face_limit);
    if (fl !== undefined) {
      if (model === P2 && o.quad === true && fl > 25000) errs.push('P2 quads allow at most 25,000 faces.');
      if (H.includes(model) && o.quad === true && o.smart_low_poly !== true && fl > 150000) errs.push('Quad meshes allow at most 150,000 faces.');
      if (H3.includes(model) && o.smart_low_poly === true && o.quad === true && fl > 10000) errs.push('Smart low-poly quads allow 500–10,000 faces.');
      const ultra = o.geometry_quality === 'detailed';
      if (model === H31 && !ultra && o.smart_low_poly !== true && fl > 1500000) errs.push('H3.1 allows 1.5M faces (2M with Ultra geometry).');
      if (model === H30 && !ultra && o.smart_low_poly !== true && fl > 1000000) errs.push('H3.0 allows 1M faces (2M with Ultra geometry).');
    }
    if (o.texture === true && o.texture_quality === 'fast' && (o.texture_version === H25 || (model === H25 && !str(o.texture_version)))) {
      errs.push('Fast texture quality needs the v3.5 texture model.');
    }
    return errs;
  }
  switch (req.capability) {
    case 'retexture': {
      if (o.image_use === 'style' && !prompt) errs.push('A style image needs a text prompt.');
      if (images.length > 1 && o.image_use !== 'style') {
        const views = list(o.views).slice(0, images.length);
        if (!views.includes('front')) errs.push('Reference views must include the front.');
      }
      if (o.image_use === 'style' && images.length > 1) errs.push('Use one style image.');
      if (o.texture_quality === 'fast' && o.model === 'v2.5-20250123') errs.push('Fast quality needs texture model v3.5.');
      break;
    }
    case 'low-poly': {
      const fl = num(o.face_limit);
      if (o.model !== 'v3.0' && fl === undefined) errs.push('Set a target face count (required for v1.0 / v2.0).');
      if (o.model === 'v3.0' && o.quad === true && fl !== undefined && fl > 10000) errs.push('v3.0 quads allow 500–10,000 faces.');
      break;
    }
    case 'segment':
      if (o.method === 'smart') {
        const t = String(o.transform ?? '').split(/[\s,[\]]+/).filter(Boolean).map(Number);
        if (t.length !== 16 || t.some((n) => !Number.isFinite(n))) errs.push('Transform must be 16 numbers.');
      }
      break;
    case 'animate': {
      if (!req.inputTaskId) errs.push('Animate needs a Tripo rig task (inputTaskId).');
      const n = list(o.animations).length;
      if (n < 1 || n > 5) errs.push('Pick 1–5 animations.');
      break;
    }
    case 'image-to-image': {
      if (images.length === 0 && !req.inputTaskId) errs.push('Add at least one reference image.');
      if (!prompt && !str(o.template)) errs.push('Write an edit prompt or pick a template.');
      const m = str(o.model) ?? 'seedream_v5';
      const max = m.startsWith('seedream') ? 4 : m.startsWith('banana') ? 10 : 16;
      if (images.length > max) errs.push(`${m} takes at most ${max} reference images.`);
      break;
    }
  }
  if ((req.capability === 'text-to-image' || req.capability === 'image-to-image') && o.background === 'transparent' && o.output_format !== 'png') {
    errs.push('A transparent background needs PNG output.');
  }
  return errs;
}

// ------------------------------------------------------------------ upload + request building

async function upload(ctx: Ctx, apiKey: string, path: string, kind: 'image' | 'model'): Promise<string> {
  const bytes = await ctx.readFile(path);
  const limit = kind === 'image' ? 20 * MB : 150 * MB;
  if (bytes.byteLength > limit) throw new ProviderError(`Tripo: ${basename(path)} is over ${limit / MB} MB.`);
  const mime = kind === 'image' ? imageMime(path, ['jpg', 'jpeg', 'png']) : modelMime(path);
  const fd = new FormData();
  fd.append('file', blobOf(bytes, mime), basename(path));
  const res = await call(ctx, `${BASE}/files`, { method: 'POST', headers: bearer(apiKey), body: fd }, { timeoutMs: 300_000 });
  const body = (await safeJson(res)) as { code?: number; data?: { file_token?: string } } | undefined;
  if (!res.ok || body?.code !== 0) throw httpError(ctx, res, body, `upload of ${basename(path)}`);
  const token = body.data?.file_token;
  if (!token) throw new ProviderError('Tripo: upload returned no file_token.');
  return token;
}

async function modelInput(ctx: Ctx, apiKey: string, req: GenerationRequest): Promise<string> {
  if (req.inputTaskId) return req.inputTaskId;
  if (!req.modelPath) throw new ProviderError('Tripo: a model is required.');
  return upload(ctx, apiKey, req.modelPath, 'model');
}

/** Send only when it differs from the provider default (keeps payloads and prices minimal). */
const changed = (v: unknown, def: unknown) => (v === undefined || v === def || v === '' ? undefined : v);

function genBody(o: Opts): Record<string, unknown> {
  const model = str(o.model) ?? H31;
  const h3 = H3.includes(model);
  const textured = o.texture === true;
  return compact({
    model,
    texture: textured,
    pbr: textured ? o.pbr === true : false, // pbr=true would force texture on
    texture_quality: textured ? changed(o.texture_quality, 'standard') : undefined,
    texture_alignment: textured ? changed(o.texture_alignment, 'original_image') : undefined,
    orientation: textured ? changed(o.orientation, 'default') : undefined,
    texture_version: textured ? str(o.texture_version) : undefined,
    delight: textured ? bool(o.delight) : undefined,
    texture_seed: textured ? num(o.texture_seed) : undefined,
    geometry_quality: h3 ? changed(o.geometry_quality, 'standard') : undefined,
    face_limit: num(o.face_limit),
    quad: (h3 || model === P2) && o.quad === true ? true : undefined,
    smart_low_poly: h3 && o.smart_low_poly === true ? true : undefined,
    generate_parts: h3 && o.generate_parts === true ? true : undefined,
    auto_size: o.auto_size === true ? true : undefined,
    compress: h3 ? str(o.compress) : undefined,
    export_uv: o.export_uv === false ? false : undefined,
    export_orientation: changed(o.export_orientation, '+x'),
    model_seed: num(o.model_seed),
    enable_image_autofix: o.enable_image_autofix === true ? true : undefined,
    negative_prompt: str(o.negative_prompt),
    image_seed: num(o.image_seed),
  });
}

async function buildBody(ctx: Ctx, apiKey: string, req: GenerationRequest, o: Opts): Promise<Record<string, unknown>> {
  const images = req.images ?? [];
  const prompt = (req.prompt ?? '').trim();
  const tokens = () => Promise.all(images.map((p) => upload(ctx, apiKey, p, 'image')));
  switch (req.capability) {
    case 'image-to-3d':
      return { input: images[0] ? await upload(ctx, apiKey, images[0], 'image') : req.inputTaskId, ...genBody(o) };
    case 'multi-image-to-3d': {
      const views = list(o.views);
      const toks = await tokens();
      return { inputs: toks.map((t, i) => ({ [views[i]]: t })), ...genBody(o) };
    }
    case 'text-to-3d':
      return { prompt, ...genBody(o) };
    case 'retexture': {
      const input = await modelInput(ctx, apiKey, req);
      let texture_prompt: Record<string, unknown> | undefined;
      if (prompt) {
        texture_prompt = { text: prompt };
        if (o.image_use === 'style' && images[0]) texture_prompt.style_image = { file_token: await upload(ctx, apiKey, images[0], 'image') };
      }
      if (!texture_prompt && images.length === 1) texture_prompt = { image: { file_token: await upload(ctx, apiKey, images[0], 'image') } };
      if (!texture_prompt && images.length > 1) {
        const views = list(o.views);
        texture_prompt = { images: (await tokens()).map((t, i) => ({ [views[i]]: t })) };
      }
      return compact({
        input,
        model: str(o.model),
        texture_prompt,
        pbr: bool(o.pbr),
        texture_quality: changed(o.texture_quality, 'standard'),
        texture_alignment: changed(o.texture_alignment, 'original_image'),
        delight: bool(o.delight),
        bake: o.bake === false ? false : undefined,
        texture_seed: num(o.texture_seed),
        part_names: list(o.part_names).length ? list(o.part_names) : undefined,
        compress: str(o.compress),
      });
    }
    case 'low-poly': {
      const m = str(o.model) ?? 'v2.0';
      return compact({
        input: await modelInput(ctx, apiKey, req),
        model: m,
        face_limit: num(o.face_limit),
        quad: o.quad === true ? true : undefined,
        smart_uv: m === 'v3.0' && o.smart_uv === true ? true : undefined,
        bake: m !== 'v1.0' && o.bake === false ? false : undefined,
        part_names: m !== 'v1.0' && list(o.part_names).length ? list(o.part_names) : undefined,
      });
    }
    case 'segment': {
      const input = await modelInput(ctx, apiKey, req);
      if (o.method === 'smart') {
        const transform = String(o.transform).split(/[\s,[\]]+/).filter(Boolean).map(Number);
        return compact({ seg_type: 'model', input, granularity: str(o.granularity), hint: str(o.hint)?.trim(), transform });
      }
      const v2 = o.seg_model === 'v2.0-20260430';
      return compact({
        input,
        model: str(o.seg_model),
        segmentation_granularity: v2 ? str(o.segmentation_granularity) : undefined,
        split_by_connectivity: v2 ? bool(o.split_by_connectivity) : undefined,
      });
    }
    case 'rig':
      return compact({
        input: await modelInput(ctx, apiKey, req),
        model: str(o.model),
        rig_type: str(o.rig_type),
        spec: o.rig_type === 'biped' ? str(o.spec) : undefined,
        out_format: str(o.out_format),
      });
    case 'animate': {
      const anims = list(o.animations);
      return compact({
        input: req.inputTaskId,
        animation: anims.length === 1 ? anims[0] : undefined,
        animations: anims.length > 1 ? anims : undefined,
        out_format: str(o.out_format),
        export_with_geometry: o.export_with_geometry === false ? false : undefined,
        animate_in_place: o.animate_in_place === true ? true : undefined,
      });
    }
    case 'text-to-image':
    case 'image-to-image': {
      const m = str(o.model);
      const b: Record<string, unknown> = compact({
        model: m,
        prompt: prompt || undefined,
        size: str(o.size),
        aspect_ratio: str(o.aspect_ratio),
        quality: str(o.quality),
        background: str(o.background),
        output_format: str(o.output_format),
        watermark: o.watermark === true ? true : undefined,
        template: str(o.template),
      });
      if (req.capability === 'image-to-image') {
        if (images.length) {
          const toks = await tokens();
          b.input = toks[0];
          if (toks.length > 1) b.inputs = toks.slice(1);
        } else b.input = req.inputTaskId;
      }
      return b;
    }
    case 'convert': {
      const fmt = str(o.format) ?? 'STL';
      return compact({
        input: await modelInput(ctx, apiKey, req),
        format: fmt,
        quad: o.quad === true ? true : undefined,
        force_symmetry: o.quad === true && o.force_symmetry === true ? true : undefined,
        face_limit: num(o.face_limit),
        flatten_bottom: o.flatten_bottom === true ? true : undefined,
        flatten_bottom_threshold: o.flatten_bottom === true ? changed(o.flatten_bottom_threshold, 0.01) : undefined,
        texture_size: changed(o.texture_size, 4096),
        texture_format: changed(o.texture_format, 'JPEG'),
        bake: o.bake === false ? false : undefined,
        pack_uv: o.pack_uv === true ? true : undefined,
        export_vertex_colors: (fmt === 'OBJ' || fmt === 'GLTF') && o.export_vertex_colors === true ? true : undefined,
        pivot_to_center_bottom: o.pivot_to_center_bottom === true ? true : undefined,
        scale_factor: changed(o.scale_factor, 1),
        with_animation: o.with_animation === false ? false : undefined,
        animate_in_place: o.animate_in_place === true ? true : undefined,
        part_names: list(o.part_names).length ? list(o.part_names) : undefined,
        export_orientation: changed(o.export_orientation, '+x'),
        fbx_preset: fmt === 'FBX' ? changed(o.fbx_preset, 'blender') : undefined,
        texture_packaging: fmt === 'FBX' ? changed(o.texture_packaging, 'embedded') : undefined,
      });
    }
    default:
      throw new ProviderError(`Tripo does not support "${req.capability}".`);
  }
}

// ------------------------------------------------------------------ status

const STATE: Record<string, TaskState> = {
  queued: 'pending', running: 'running', success: 'succeeded', failed: 'failed', banned: 'failed', expired: 'failed', cancelled: 'canceled',
};
/** Tripo output URLs expire about five minutes after the task succeeds. */
export const TRIPO_URL_TTL_MS = 5 * 60 * 1000;

interface TripoHandle { id: string; fmt?: string }

export function normaliseTripoTask(d: Record<string, unknown>, fmtHint?: string, now = Date.now()): TaskStatus {
  const raw = String(d.status ?? '');
  const state: TaskState = STATE[raw] ?? 'running'; // `unknown` and new values are not terminal
  const out = (d.output ?? {}) as Record<string, unknown>;
  const outputs: Output[] = [];
  const expiresAt = now + TRIPO_URL_TTL_MS;
  const model = (key: string, name: string) => {
    const u = str(out[key]);
    if (u) outputs.push({ format: fmtHint ?? formatFromUrl(u, 'glb'), url: u, name, expiresAt });
  };
  model('model_url', 'model');
  model('pbr_model_url', 'pbr_model');
  model('base_model_url', 'base_model');
  if (str(out.seg_model_url)) outputs.push({ format: formatFromUrl(String(out.seg_model_url), 'glb'), url: String(out.seg_model_url), name: 'segmented', expiresAt });
  for (const k of ['generated_image_url', 'mask_url', 'uv_render_url']) {
    const u = str(out[k]);
    if (u) outputs.push({ format: formatFromUrl(u, 'png'), url: u, name: k.replace(/_url$/, ''), expiresAt });
  }
  if (Array.isArray(out.generated_image_urls)) {
    out.generated_image_urls.forEach((u, i) => typeof u === 'string' && outputs.push({ format: formatFromUrl(u, 'png'), url: u, name: `image-${i + 1}`, expiresAt }));
  }
  for (const o of outputs) if (o.format !== 'png' && o.format !== 'jpg' && o.format !== 'jpeg' && o.format !== 'webp' && o.name && !o.name.includes('.')) o.name = `${o.name}.${o.format}`;
  const errMsg = [str(d.error_message), d.error_code !== undefined ? `(code ${String(d.error_code)})` : undefined].filter(Boolean).join(' ');
  return compact({
    state,
    progress: state === 'succeeded' ? 100 : clampProgress(d.progress, 0),
    error: state === 'failed' ? errMsg || `Tripo task ${raw || 'failed'}.` : state === 'canceled' ? 'Canceled.' : undefined,
    outputs: state === 'succeeded' ? outputs : undefined,
    thumbnailUrl: str(out.rendered_image_url) ?? str(out.generated_image_url),
    creditsUsed: num(typeof d.credits_consumed === 'string' ? Number(d.credits_consumed) : d.credits_consumed),
  }) as TaskStatus;
}

// ------------------------------------------------------------------ adapter

export function createTripoAdapter(deps?: ExtDeps): ProviderAdapter {
  const ctx = makeCtx('Tripo', 'Tripo console task list (developers.tripo3d.ai)', deps);

  function tripoError(res: Response, body: unknown, action: string): ProviderError {
    const b = body as { code?: number } | undefined;
    if (b && typeof b.code === 'number' && b.code !== 0) {
      return new ProviderError(`Tripo: ${action} failed (code ${b.code}). ${messageOf(body) ?? ''}`.trim(), res.status, String(b.code));
    }
    return httpError(ctx, res, body, action);
  }

  return {
    id: 'tripo',
    name: 'Tripo',
    website: 'https://www.tripo3d.ai',
    capabilities: CAPS,

    estimateCost(req) {
      const cap = findCap(CAPS, req.capability, 'Tripo');
      return estimate(req, resolveOptions(cap, req.options));
    },

    validate(req) {
      const cap = CAPS.find((c) => c.id === req.capability);
      if (!cap) return [`Tripo does not support "${req.capability}".`];
      return validate(cap, req, resolveOptions(cap, req.options));
    },

    async balance(apiKey) {
      const res = await call(ctx, `${BASE}/account/balance`, { method: 'GET', headers: bearer(apiKey) });
      const body = (await safeJson(res)) as { code?: number; data?: { balance?: number; frozen?: number } } | undefined;
      if (!res.ok || body?.code !== 0) throw tripoError(res, body, 'balance check');
      const frozen = num(body.data?.frozen);
      return compact({ amount: round2(Number(body.data?.balance ?? 0)), unit: 'credits', detail: frozen ? `${frozen} frozen by running tasks` : undefined }) as ProviderBalance;
    },

    async submit(req, apiKey) {
      const cap = findCap(CAPS, req.capability, 'Tripo');
      const o = resolveOptions(cap, req.options);
      const problems = validate(cap, req, o);
      if (problems.length) throw new ProviderError(`Tripo: ${problems.join(' ')}`);
      const body = await buildBody(ctx, apiKey, req, o); // uploads happen here (safe to retry)
      const res = await call(ctx, `${BASE}${PATH[req.capability]}`, {
        method: 'POST', headers: { ...bearer(apiKey), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }, { create: true });
      const json = (await safeJson(res)) as { code?: number; data?: { task_id?: string } } | undefined;
      if (!res.ok || json?.code !== 0) throw tripoError(res, json, 'create task');
      const id = json.data?.task_id;
      if (!id) throw new ProviderError('Tripo: create succeeded but no task_id was returned. Check the Tripo console before retrying.');
      const fmt = req.capability === 'convert' ? (str(o.format) ?? 'STL').toLowerCase() : undefined;
      return { taskId: id, handle: encodeHandle(compact({ id, fmt })) };
    },

    async poll(handle, apiKey) {
      const h = decodeHandle<TripoHandle>(handle, 'Tripo');
      const res = await call(ctx, `${BASE}/tasks/${encodeURIComponent(h.id)}`, { method: 'GET', headers: bearer(apiKey) });
      const body = (await safeJson(res)) as { code?: number; data?: Record<string, unknown> } | undefined;
      if (!res.ok || body?.code !== 0 || !body.data) throw tripoError(res, body, 'status check');
      const fmtHint = h.fmt === 'gltf' ? undefined : h.fmt; // convert URLs carry no extension
      return normaliseTripoTask(body.data, fmtHint);
    },

    async cancel() {
      return false; // Tripo v3 has no cancel endpoint.
    },
  };
}
