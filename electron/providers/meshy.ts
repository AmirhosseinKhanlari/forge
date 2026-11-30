// Meshy adapter. Source of truth: docs/providers/meshy-pages/openapi.json + pricing.md.
// Base https://api.meshy.ai/openapi, Bearer auth, JSON bodies, images/models as data URIs.

import type { Capability, CapabilityId, CostEstimate, GenerationRequest, OptionField, ProviderBalance, TaskState, TaskStatus } from '../../shared/types';
import type { ProviderAdapter } from './types';
import {
  MB, ProviderError, bearer, bool, call, clampProgress, compact, decodeHandle, encodeHandle, extOf, findCap, formatFromUrl,
  httpError, imageMime, list, makeCtx, num, resolveOptions, safeJson, str, toBase64, validateFields, validateInputs,
} from './common.ts';
import type { Ctx, ExtDeps, Opts, Output } from './common.ts';

const BASE = 'https://api.meshy.ai/openapi';

// ------------------------------------------------------------------ option catalogue

const STANDARD = ['meshy-7.1', 'latest', 'meshy-6', 'meshy-6-lite', 'meshy-7'];
const SMART = ['meshy-t2', 'meshy-t2.5'];
const ULTRA_OK = ['meshy-7.1', 'latest', 'meshy-7'];
const opt = (value: string, label = value) => ({ value, label });

const AI_MODEL_OPTIONS = [
  opt('meshy-7.1', 'Meshy 7.1 (best detail, print)'),
  opt('latest', 'Latest (= Meshy 7.1)'),
  opt('meshy-6', 'Meshy 6'),
  opt('meshy-6-lite', 'Meshy 6 Lite (cheap drafts)'),
  opt('meshy-7', 'Meshy 7 (deprecated)'),
];
const SMART_OPTIONS = [opt('meshy-t2.5', 'Meshy T2.5 smart topology'), opt('meshy-t2', 'Meshy T2 smart topology (separated parts)')];

const FORMATS6 = ['glb', 'obj', 'fbx', 'stl', 'usdz', '3mf'].map((f) => opt(f, f.toUpperCase()));
const FORMATS7 = ['glb', 'obj', 'fbx', 'stl', 'usdz', 'blend', '3mf'].map((f) => opt(f, f.toUpperCase()));

const formatsField = (def: string[], seven = false): OptionField => ({
  key: 'target_formats', label: 'Output formats', type: 'tags', options: seven ? FORMATS7 : FORMATS6, default: def,
  help: 'GLB is always added so Forge can preview the result.',
});
const originField: OptionField = {
  key: 'origin_at', label: 'Origin', type: 'select', options: [opt('bottom', 'Bottom (sits on the bed)'), opt('center', 'Center')],
  default: 'bottom',
};
const alphaThumb: OptionField = { key: 'alpha_thumbnail', label: 'Transparent preview', type: 'boolean', default: false, advanced: true };
const moderation: OptionField = { key: 'moderation', label: 'Content moderation', type: 'boolean', default: false, advanced: true, help: 'Screen inputs before generating.' };
const poseField: OptionField = {
  key: 'pose_mode', label: 'Character pose', type: 'select', options: [opt('', 'As in input'), opt('a-pose', 'A-pose'), opt('t-pose', 'T-pose')],
  default: '', advanced: true,
};
const autoSize: OptionField = { key: 'auto_size', label: 'Auto real-world size', type: 'boolean', default: false, advanced: true, help: 'AI-estimate the real height and scale to it.' };
const turbo: OptionField = { key: 'turbo', label: 'Turbo mode (experimental)', type: 'boolean', default: false, advanced: true };
const decimation = (showIf: OptionField['showIf']): OptionField => ({
  key: 'decimation_mode', label: 'Adaptive face count', type: 'select', advanced: true, showIf, default: '',
  options: [opt('', 'Off (use target polycount)'), opt('1', 'Ultra'), opt('2', 'High'), opt('3', 'Medium'), opt('4', 'Low')],
  help: 'Overrides target polycount when set.',
});

/** Geometry fields shared by image / text generation. `smart` adds Smart Topology models. */
function geometryFields(smart: boolean, ultra4k: boolean): OptionField[] {
  const std = { ai_model: STANDARD };
  const remeshOn = { ai_model: STANDARD, remesh: ['default', 'true'] };
  const f: OptionField[] = [
    {
      key: 'ai_model', label: 'Model', type: 'select', options: smart ? [...AI_MODEL_OPTIONS, ...SMART_OPTIONS] : AI_MODEL_OPTIONS,
      default: 'meshy-7.1', help: 'Meshy 7.1 gives the most detail for prints; T2/T2.5 build clean low-poly meshes.',
    },
    {
      key: 'geometry_resolution', label: 'Geometry detail', type: 'select', default: 'standard', showIf: { ai_model: ULTRA_OK },
      options: ultra4k
        ? [opt('standard', 'Standard'), opt('2k', 'Ultra 2K (+5 credits)'), opt('4k', 'Ultra 4K (+5 credits, 7.1 only)')]
        : [opt('standard', 'Standard'), opt('2k', 'Ultra 2K (+5 credits)')],
      help: 'Ultra needs account entitlement.',
    },
    {
      key: 'remesh', label: 'Remesh', type: 'select', default: 'default', showIf: std,
      options: [opt('default', 'Model default (on for 6 Lite)'), opt('true', 'On'), opt('false', 'Off (highest quality)')],
    },
    {
      key: 'topology', label: 'Topology', type: 'select', default: 'triangle', showIf: remeshOn,
      options: [opt('triangle', 'Triangles'), opt('quad', 'Quads')], help: 'Applies when the mesh is remeshed.',
    },
    { key: 'target_polycount', label: 'Target faces', type: 'number', min: 100, max: 300000, step: 1, default: 30000, showIf: remeshOn, help: 'Used when remeshing.' },
  ];
  if (smart) {
    f.push(
      { key: 'target_polycount', label: 'Target faces', type: 'number', min: 100, max: 15000, step: 1, default: 4000, showIf: { ai_model: ['meshy-t2'] } },
      { key: 'target_polycount', label: 'Target faces', type: 'number', min: 100, max: 30000, step: 1, default: 15000, showIf: { ai_model: ['meshy-t2.5'] } },
    );
  }
  f.push(decimation(remeshOn));
  return f;
}

function textureFields(textureModels: string[] | null, removeLightingModels: string[]): OptionField[] {
  const tex = { should_texture: [true] };
  const f: OptionField[] = [
    { key: 'should_texture', label: 'Texture', type: 'boolean', default: false, help: 'Off gives a plain mesh — best for single-colour prints.' },
  ];
  if (textureModels) {
    f.push({
      key: 'texture_model', label: 'Texture model', type: 'select', default: '', showIf: tex,
      options: [opt('', "Model's default"), ...textureModels.map((m) => opt(m, m === 'meshy-n1' ? 'Meshy N1 (2K, from images)' : m))],
      help: 'A non-default texture model costs mesh price + retexture price.',
    });
  }
  f.push(
    { key: 'texture_resolution', label: 'Texture resolution', type: 'select', default: '2k', showIf: tex, options: [opt('2k', '2K'), opt('4k', '4K'), opt('8k', '8K (+5 credits)')] },
    { key: 'enable_pbr', label: 'PBR maps', type: 'boolean', default: false, showIf: tex },
    { key: 'texture_prompt', label: 'Texture prompt', type: 'textarea', showIf: tex, advanced: true, help: 'Up to 800 characters.' },
    { key: 'remove_lighting', label: 'Remove baked lighting', type: 'boolean', default: true, showIf: { should_texture: [true], ai_model: removeLightingModels }, advanced: true },
  );
  return f;
}

const IMAGE_MODELS = [
  opt('nano-banana', 'Nano Banana (3)'), opt('nano-banana-2', 'Nano Banana 2 (6)'), opt('nano-banana-2-lite', 'Nano Banana 2 Lite (3)'),
  opt('nano-banana-2-1', 'Nano Banana 2.1 (4)'), opt('nano-banana-pro', 'Nano Banana Pro (9)'), opt('gpt-image-2', 'GPT Image 2'),
  opt('gpt-image-2-5-flare', 'GPT Image 2.5 Flare'), opt('gpt-image-2-5-sunburst', 'GPT Image 2.5 Sunburst'),
  opt('gpt-image-2-6-flare', 'GPT Image 2.6 Flare'), opt('gpt-image-2-6-sunburst', 'GPT Image 2.6 Sunburst'),
];
const NANO = IMAGE_MODELS.map((o) => o.value).filter((m) => m.startsWith('nano'));
const GPT = IMAGE_MODELS.map((o) => o.value).filter((m) => m.startsWith('gpt'));

function imageGenFields(): OptionField[] {
  const single = { generate_multi_view: [false] };
  return [
    { key: 'ai_model', label: 'Image model', type: 'select', options: IMAGE_MODELS, default: 'nano-banana-2' },
    { key: 'generate_multi_view', label: '4-view sheet', type: 'boolean', default: false, help: 'One image split into four views.' },
    { key: 'aspect_ratio', label: 'Aspect ratio', type: 'select', default: '1:1', showIf: { ...single, ai_model: NANO }, options: ['1:1', '16:9', '9:16', '4:3', '3:4'].map((a) => opt(a)) },
    { key: 'aspect_ratio', label: 'Aspect ratio', type: 'select', default: '1:1', showIf: { ...single, ai_model: GPT }, options: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'].map((a) => opt(a)) },
    { key: 'remove_background', label: 'Transparent background', type: 'boolean', default: false, showIf: single },
  ];
}

const sizing = (prefix: string): OptionField[] => [
  {
    key: 'sizing', label: 'Resize', type: 'select', default: 'none', advanced: true,
    options: [opt('none', 'Keep size'), opt('height', 'Set height'), opt('longest', 'Set longest side'), opt('auto', 'Auto real-world size')],
  },
  { key: `${prefix}height`, label: 'Height (m)', type: 'number', min: 0, step: 0.001, default: 0.1, showIf: { sizing: ['height'] }, advanced: true },
  { key: `${prefix}longest_side`, label: 'Longest side (m)', type: 'number', min: 0, step: 0.001, default: 0.1, showIf: { sizing: ['longest'] }, advanced: true },
];

const CAPS: Capability[] = [
  {
    id: 'image-to-3d', label: 'Image to 3D', description: 'One photo or render to a 3D model.',
    inputs: { images: 'one', maxImages: 1, prompt: 'none', model: 'none' },
    fields: [
      ...geometryFields(true, true),
      ...textureFields(['meshy-7', 'meshy-n1', 'meshy-6-lite', 'meshy-6'], ['meshy-6']),
      formatsField(['glb', 'stl', '3mf']),
      originField,
      { key: 'image_enhancement', label: 'Enhance input image', type: 'boolean', default: true, advanced: true, showIf: { ai_model: ['meshy-6', 'meshy-7.1', 'latest'] }, help: 'Off keeps the exact look of the image.' },
      { key: 'save_pre_remeshed_model', label: 'Keep pre-remesh GLB', type: 'boolean', default: false, advanced: true, showIf: { ai_model: STANDARD } },
      poseField, autoSize,
      { key: 'multi_view_thumbnails', label: 'Four-view thumbnails', type: 'boolean', default: false, advanced: true },
      alphaThumb, moderation, turbo,
    ],
  },
  {
    id: 'multi-image-to-3d', label: 'Multi-image to 3D', description: '1–4 views of the same object to a 3D model.',
    inputs: { images: 'many', maxImages: 4, prompt: 'none', model: 'none' },
    fields: [
      ...geometryFields(false, false),
      ...textureFields(['meshy-7', 'meshy-n1'], ['meshy-6']),
      formatsField(['glb', 'stl', '3mf']),
      originField,
      { key: 'image_enhancement', label: 'Enhance input images', type: 'boolean', default: true, advanced: true },
      { key: 'save_pre_remeshed_model', label: 'Keep pre-remesh GLB', type: 'boolean', default: false, advanced: true, showIf: { ai_model: STANDARD } },
      poseField, autoSize,
      { key: 'multi_view_thumbnails', label: 'Four-view thumbnails', type: 'boolean', default: false, advanced: true },
      alphaThumb, moderation,
    ],
  },
  {
    id: 'text-to-3d', label: 'Text to 3D (preview)', description: 'Untextured mesh from a prompt; texture it with Refine.',
    inputs: { images: 'none', prompt: 'required', model: 'none' },
    fields: [...geometryFields(true, true), formatsField(['glb', 'stl', '3mf']), originField, poseField, autoSize, alphaThumb, moderation, turbo],
  },
  {
    id: 'text-to-3d-refine', label: 'Text to 3D refine', description: 'Texture a Text to 3D preview task.',
    inputs: { images: 'none', prompt: 'none', model: 'required' },
    fields: [
      {
        key: 'ai_model', label: 'Texture model', type: 'select', default: '',
        options: [opt('', 'Same as preview'), opt('latest', 'Latest (Meshy 7)'), opt('meshy-7'), opt('meshy-6'), opt('meshy-6-lite'), opt('meshy-n1', 'Meshy N1 (2K base colour)')],
      },
      { key: 'texture_prompt', label: 'Texture prompt', type: 'textarea', help: 'Up to 800 characters.' },
      { key: 'texture_resolution', label: 'Texture resolution', type: 'select', default: '2k', options: [opt('2k', '2K'), opt('4k', '4K'), opt('8k', '8K (+5 credits)')] },
      { key: 'enable_pbr', label: 'PBR maps', type: 'boolean', default: false },
      { key: 'remove_lighting', label: 'Remove baked lighting', type: 'boolean', default: true, advanced: true, showIf: { ai_model: ['meshy-6'] } },
      formatsField(['glb', 'stl', '3mf']), alphaThumb, moderation,
    ],
  },
  {
    id: 'retexture', label: 'Retexture', description: 'New texture on an existing model from a prompt or reference images.',
    inputs: { images: 'many', maxImages: 4, prompt: 'optional', model: 'required' },
    fields: [
      { key: 'ai_model', label: 'Texture model', type: 'select', default: 'latest', options: [opt('latest', 'Latest (Meshy 7)'), opt('meshy-7'), opt('meshy-6'), opt('meshy-6-lite'), opt('meshy-n1', 'Meshy N1 (images only, 2K)')] },
      { key: 'image_mode', label: 'Images are', type: 'select', default: 'style', options: [opt('style', 'A style reference (first image)'), opt('multiview', 'Views of this object (Meshy 7 / N1)')] },
      { key: 'texture_resolution', label: 'Texture resolution', type: 'select', default: '2k', options: [opt('2k', '2K'), opt('4k', '4K'), opt('8k', '8K (+5 credits)')] },
      { key: 'enable_pbr', label: 'PBR maps', type: 'boolean', default: false },
      { key: 'enable_original_uv', label: 'Keep original UVs', type: 'boolean', default: false },
      { key: 'remove_lighting', label: 'Remove baked lighting', type: 'boolean', default: true, advanced: true, showIf: { ai_model: ['meshy-6'] } },
      { key: 'art_style', label: 'Art style', type: 'select', default: 'realistic', advanced: true, options: [opt('realistic', 'Realistic'), opt('cartoon', 'Cartoon')] },
      formatsField(['glb']), alphaThumb,
    ],
  },
  {
    id: 'remesh', label: 'Remesh', description: 'Rebuild topology / face count, resize or re-export.',
    inputs: { images: 'none', prompt: 'none', model: 'required' },
    fields: [
      { key: 'topology', label: 'Topology', type: 'select', default: 'triangle', options: [opt('triangle', 'Triangles'), opt('quad', 'Quads')] },
      { key: 'target_polycount', label: 'Target faces', type: 'number', min: 100, max: 300000, step: 1, default: 30000 },
      decimation(undefined),
      ...sizing('resize_'),
      originField,
      formatsField(['glb', 'stl'], true),
      { key: 'convert_format_only', label: 'Only re-export formats', type: 'boolean', default: false, advanced: true },
      alphaThumb,
    ],
  },
  {
    id: 'print-repair', label: 'Repair for printing', description: 'Fix holes, non-manifold edges and thin walls.',
    inputs: { images: 'none', prompt: 'none', model: 'required' },
    fields: [
      { key: 'printer_type', label: 'Printer', type: 'select', default: '', options: [opt('', 'Auto (FDM when a size is set)'), opt('fdm', 'FDM'), opt('sla', 'Resin (SLA)'), opt('full_color', 'Full colour')] },
      { key: 'print_size', label: 'Planned print size', type: 'select', default: 'none', options: [opt('none', 'Not size-aware'), opt('height', 'Height'), opt('longest', 'Longest side')], help: 'Size-aware repair thickens walls for that size.' },
      { key: 'intended_print_height_mm', label: 'Print height (mm)', type: 'number', min: 1, max: 1000, step: 1, default: 100, showIf: { print_size: ['height'] } },
      { key: 'intended_print_longest_side_mm', label: 'Longest side (mm)', type: 'number', min: 1, max: 1000, step: 1, default: 100, showIf: { print_size: ['longest'] } },
      alphaThumb,
    ],
  },
  {
    id: 'print-multicolor', label: 'Multi-colour print', description: 'Split a textured model into filament colours (3MF).',
    inputs: { images: 'none', prompt: 'none', model: 'required' },
    fields: [
      { key: 'max_colors', label: 'Colours', type: 'number', min: 1, max: 16, step: 1, default: 4 },
      { key: 'style', label: 'Colour placement', type: 'select', default: 'realistic', options: [opt('realistic', 'Realistic'), opt('cartoon', 'Cartoon')] },
      { key: 'max_depth', label: 'Detail depth', type: 'number', min: 3, max: 6, step: 1, default: 4, showIf: { style: ['realistic'] }, advanced: true },
      {
        key: 'printer_brand', label: 'Printer brand', type: 'select', default: 'bambu',
        options: ['bambu', 'anycubic', 'creality', 'flashforge', 'snapmaker', 'elegoo', 'prusa', 'qidi', 'ankermake'].map((b) => opt(b, b[0].toUpperCase() + b.slice(1))),
        help: 'Slicer preset written into the 3MF.',
      },
    ],
  },
  {
    id: 'print-split', label: 'Split into parts', description: 'Cut a model into printable parts (previous Meshy task only).',
    inputs: { images: 'none', prompt: 'optional', model: 'required' },
    fields: [
      { key: 'mode', label: 'Split by', type: 'select', default: 'auto', options: [opt('auto', 'Automatic'), opt('by_parts', 'Named parts (prompt)'), opt('by_color', 'Named colour regions (prompt)')] },
      formatsField(['glb', '3mf', 'stl'], true),
      { key: 'layout', label: 'Layout', type: 'select', default: 'assembled', options: [opt('assembled', 'Assembled'), opt('on_plate', 'Laid flat on the plate')] },
      { key: 'keep_texture', label: 'Keep texture', type: 'boolean', default: false },
      { key: 'connectors', label: 'Add connectors', type: 'boolean', default: false, help: 'Mortise-and-tenon pegs at each cut.' },
      { key: 'connector_type', label: 'Connector shape', type: 'select', default: 'cube', showIf: { connectors: [true] }, options: [opt('cube', 'Cube'), opt('cylinder', 'Cylinder')] },
      { key: 'connector_size', label: 'Connector size', type: 'number', min: 0.1, max: 0.8, step: 0.05, default: 0.5, showIf: { connectors: [true] }, help: 'Relative to the cut face.' },
      { key: 'connector_height', label: 'Connector height', type: 'number', min: 0.1, max: 0.8, step: 0.05, default: 0.1, showIf: { connectors: [true] } },
    ],
  },
  {
    id: 'relief', label: 'Relief', description: 'Photo to a carved relief / plaque.',
    inputs: { images: 'one', maxImages: 1, prompt: 'none', model: 'none' },
    fields: [
      { key: 'variant', label: 'Style', type: 'select', default: 'high', options: [opt('high', 'Deep (3D printing)'), opt('low', 'Shallow (laser / CNC / plaques)')] },
      { key: 'size_mm', label: 'Size (mm, longer side)', type: 'number', min: 20, max: 250, step: 1, default: 60 },
      { key: 'carving_mode', label: 'Carving', type: 'select', default: 'emboss', options: [opt('emboss', 'Emboss'), opt('engrave', 'Engrave')] },
      { key: 'carving_depth_mm', label: 'Depth (mm)', type: 'number', min: 0, max: 60, step: 0.1, help: 'Default 6 (deep) or 3 (shallow).' },
      { key: 'remove_base', label: 'Cut out background', type: 'boolean', default: false },
      { key: 'removal_threshold', label: 'Cut-out threshold', type: 'number', min: 0.01, max: 1, step: 0.01, default: 0.01, showIf: { remove_base: [true] } },
      { key: 'base_thickness_mm', label: 'Base thickness (mm)', type: 'number', min: 0.1, max: 10, step: 0.1, default: 1, showIf: { remove_base: [false] } },
      { key: 'bend_mode', label: 'Bend', type: 'select', default: 'off', options: [opt('off', 'Flat'), opt('convex', 'Convex'), opt('concave', 'Concave')] },
      { key: 'bend_axis', label: 'Bend axis', type: 'select', default: 'xz', showIf: { bend_mode: ['convex', 'concave'] }, options: [opt('xz', 'Left/right edges'), opt('yz', 'Top/bottom edges')] },
      { key: 'bend_angle', label: 'Bend angle (°)', type: 'number', min: 0, max: 360, step: 1, default: 60, showIf: { bend_mode: ['convex', 'concave'] } },
      { key: 'mesh_resolution', label: 'Mesh resolution', type: 'number', min: 512, max: 2048, step: 1, default: 1024, advanced: true, help: 'Points along the longer side; 2048 makes very large files.' },
      { key: 'color_mapping', label: 'Colour from photo', type: 'boolean', default: false, advanced: true },
      { key: 'should_generate_model', label: 'Build the model', type: 'boolean', default: true, advanced: true, help: 'Off returns only the depth map (same price).' },
      { key: 'target_formats', label: 'Output formats', type: 'tags', options: FORMATS6, default: ['glb', 'stl'], help: 'GLB is always added.' },
    ],
  },
  {
    id: 'rig', label: 'Auto-rig', description: 'Add a skeleton to a humanoid or four-legged model (GLB).',
    inputs: { images: 'none', prompt: 'none', model: 'required' },
    fields: [
      { key: 'animation_type', label: 'Character', type: 'select', default: 'biped', options: [opt('biped', 'Humanoid'), opt('quadruped', 'Four-legged')] },
      { key: 'height_meters', label: 'Height (m)', type: 'number', min: 0, step: 0.01, default: 1.7, showIf: { animation_type: ['biped'] } },
      { key: 'height_meters', label: 'Height (m, 0 = keep)', type: 'number', min: 0, step: 0.01, default: 0, showIf: { animation_type: ['quadruped'] } },
      {
        key: 'skeleton_template', label: 'Skeleton', type: 'select', default: 'meshyrig', showIf: { animation_type: ['biped'] },
        options: ['meshyrig', 'mixamo', 'ue5_mannequin', 'max_biped', 'unity_humanoid', 'maya_human_ik', 'blender_rigify_basic_human', 'cc5_hd_neutral_base', 'daz_genesis9'].map((s) => opt(s)),
      },
      { key: 'include_fingers', label: 'Finger bones', type: 'boolean', default: false, showIf: { animation_type: ['biped'] } },
    ],
  },
  {
    id: 'animate', label: 'Animate', description: 'Apply library animations to a Meshy rigging task.',
    inputs: { images: 'none', prompt: 'none', model: 'required' },
    fields: [
      { key: 'action_ids', label: 'Animation IDs', type: 'tags', default: [], help: 'Up to 10 action IDs from the Meshy animation library; 3 credits each.' },
      { key: 'post_process', label: 'Post-process', type: 'select', default: '', advanced: true, options: [opt('', 'None'), opt('change_fps', 'Change FPS'), opt('fbx2usdz', 'FBX to USDZ'), opt('extract_armature', 'Extract armature')] },
      { key: 'fps', label: 'FPS', type: 'select', default: '30', advanced: true, showIf: { post_process: ['change_fps'] }, options: ['24', '25', '30', '60'].map((f) => opt(f)) },
    ],
  },
  {
    id: 'text-to-image', label: 'Text to image', description: 'Generate a reference image for 3D.',
    inputs: { images: 'none', prompt: 'required', model: 'none' },
    fields: [...imageGenFields(), poseField],
  },
  {
    id: 'image-to-image', label: 'Image to image', description: 'Edit 1–5 reference images with a prompt.',
    inputs: { images: 'many', maxImages: 5, prompt: 'required', model: 'none' },
    fields: imageGenFields(),
  },
  {
    id: 'convert', label: 'Convert format', description: 'Re-export a model (1 credit).',
    inputs: { images: 'none', prompt: 'none', model: 'required' },
    fields: [{ key: 'target_formats', label: 'Formats', type: 'tags', options: FORMATS7, default: ['stl', '3mf', 'glb'], help: 'At least one.' }],
  },
];

const ENDPOINT: Partial<Record<CapabilityId, string>> = {
  'image-to-3d': '/v1/image-to-3d',
  'multi-image-to-3d': '/v1/multi-image-to-3d',
  'text-to-3d': '/v2/text-to-3d',
  'text-to-3d-refine': '/v2/text-to-3d',
  retexture: '/v1/retexture',
  remesh: '/v1/remesh',
  'print-repair': '/v1/print/repair',
  'print-multicolor': '/v1/print/multi-color',
  'print-split': '/v1/print/split',
  relief: '/v1/relief',
  rig: '/v1/rigging',
  animate: '/v1/animations',
  'text-to-image': '/v1/text-to-image',
  'image-to-image': '/v1/image-to-image',
  convert: '/v1/convert',
};

// ------------------------------------------------------------------ pricing (pricing.md)

const LOW_MESH = ['meshy-6-lite', 'meshy-t2', 'meshy-t2.5'];
const meshPrice = (m: string) => (LOW_MESH.includes(m) ? 5 : 20);
const texPrice = (res: string | undefined) => (res === '8k' ? 15 : 10);
const IMAGE_PRICE: Record<string, number> = { 'nano-banana': 3, 'nano-banana-2': 6, 'nano-banana-2-lite': 3, 'nano-banana-2-1': 4, 'nano-banana-pro': 9 };

function defaultTextureModel(aiModel: string): string {
  if (aiModel === 'meshy-6') return 'meshy-6';
  if (aiModel === 'meshy-6-lite') return 'meshy-6-lite';
  return 'meshy-7';
}

function estimate(req: GenerationRequest, o: Opts): CostEstimate {
  const unit = 'credits';
  const ai = str(o.ai_model) ?? 'latest';
  const ultra = ULTRA_OK.includes(ai) && (o.geometry_resolution === '2k' || o.geometry_resolution === '4k') ? 5 : 0;
  switch (req.capability) {
    case 'image-to-3d':
    case 'multi-image-to-3d': {
      const textured = o.should_texture === true;
      const amount = meshPrice(ai) + (textured ? texPrice(str(o.texture_resolution)) : 0) + ultra;
      const parts = [`mesh ${meshPrice(ai)}`];
      if (textured) parts.push(`texture ${texPrice(str(o.texture_resolution))} (${str(o.texture_resolution) ?? '2k'})`);
      if (ultra) parts.push('Ultra geometry +5');
      const tm = str(o.texture_model);
      const note = textured && tm && tm !== defaultTextureModel(ai) ? `${parts.join(' + ')}; non-default texture model ${tm} = mesh-only + retexture price.` : parts.join(' + ');
      return { amount, unit, note };
    }
    case 'text-to-3d':
      return { amount: meshPrice(ai) + ultra, unit, note: `Preview only (untextured)${ultra ? '; includes Ultra +5' : ''}. Texturing is a separate Refine task (10, or 15 at 8K).` };
    case 'text-to-3d-refine':
    case 'retexture':
      return { amount: texPrice(str(o.texture_resolution)), unit };
    case 'remesh':
      return { amount: 5, unit };
    case 'print-repair':
    case 'print-multicolor':
    case 'print-split':
      return { amount: 10, unit };
    case 'relief':
      return { amount: 20, unit };
    case 'rig':
      return { amount: 5, unit };
    case 'animate': {
      const n = Math.max(1, list(o.action_ids).length);
      return { amount: 3 * n, unit, note: `3 credits × ${n} action${n > 1 ? 's' : ''}.` };
    }
    case 'text-to-image':
    case 'image-to-image': {
      const m = str(o.ai_model) ?? 'nano-banana-2';
      if (m in IMAGE_PRICE) return { amount: IMAGE_PRICE[m], unit };
      const amount = req.capability === 'text-to-image' ? 9 : 12;
      const note = m.startsWith('gpt-image-2-6') ? 'GPT Image 2.6 is not in the pricing table; assumed the GPT Image price.' : undefined;
      return compact({ amount, unit, note }) as CostEstimate;
    }
    case 'convert':
      return { amount: 1, unit };
    default:
      return { amount: 0, unit, note: 'Not supported by Meshy.' };
  }
}

// ------------------------------------------------------------------ validation

const MODEL_EXTS = ['glb', 'gltf', 'obj', 'fbx', 'stl'];

function checkModel(req: GenerationRequest, errs: string[], exts: string[] = MODEL_EXTS) {
  if (req.modelPath && !req.inputTaskId && !exts.includes(extOf(req.modelPath))) {
    errs.push(`Meshy accepts ${exts.map((e) => '.' + e).join(', ')} here (got .${extOf(req.modelPath)}).`);
  }
}

function checkImages(paths: string[] | undefined, errs: string[]) {
  for (const p of paths ?? []) {
    if (!['jpg', 'jpeg', 'png', 'webp'].includes(extOf(p))) errs.push(`Image ${p} must be JPG, PNG or WebP.`);
  }
}

function checkTexture(o: Opts, errs: string[], effTm: string) {
  const res = str(o.texture_resolution);
  if ((res === '4k' || res === '8k') && !['meshy-7', 'meshy-6'].includes(effTm)) errs.push(`${res.toUpperCase()} textures need the Meshy 7 or Meshy 6 texture model (selected: ${effTm}).`);
  if (effTm === 'meshy-n1') {
    if (str(o.texture_prompt)) errs.push('Meshy N1 textures from images only; remove the texture prompt.');
    if (o.enable_pbr === true) errs.push('Meshy N1 does not make PBR maps.');
  }
  if ((effTm === 'meshy-n1' || effTm === 'meshy-6-lite') && o.remove_lighting === true) errs.push(`"Remove baked lighting" is not supported with ${effTm}.`);
  const tp = str(o.texture_prompt);
  if (tp && tp.length > 800) errs.push('Texture prompt must be at most 800 characters.');
}

function validate(cap: Capability, req: GenerationRequest, o: Opts): string[] {
  const errs = [...validateInputs(cap, req, { promptMax: req.capability === 'print-split' ? 600 : 800 }), ...validateFields(cap, o)];
  const images = req.images ?? [];
  const ai = str(o.ai_model) ?? '';
  checkImages(images, errs);
  switch (req.capability) {
    case 'image-to-3d':
    case 'multi-image-to-3d': {
      if (images.length === 0 && !req.inputTaskId) errs.push('Add an image (or pick a previous text-to-image task).');
      if (o.geometry_resolution === '4k' && !['meshy-7.1', 'latest'].includes(ai)) errs.push('Ultra 4K geometry needs Meshy 7.1.');
      if (o.should_texture === true) {
        const tm = str(o.texture_model) ?? defaultTextureModel(ai);
        if (str(o.texture_model) === 'meshy-6' && ai !== 'meshy-6') errs.push('Texture model Meshy 6 is only available with the Meshy 6 geometry model.');
        if (req.capability === 'multi-image-to-3d' && str(o.texture_model) && !['meshy-7', 'meshy-n1'].includes(str(o.texture_model)!)) {
          errs.push('Multi-image texturing only takes the meshy-7 or meshy-n1 texture model.');
        }
        checkTexture(o, errs, tm);
        if (tm === 'meshy-n1' && o.topology === 'quad' && (o.remesh === 'true' || (o.remesh === 'default' && ai === 'meshy-6-lite'))) {
          errs.push('Meshy N1 texturing does not support a quad-remeshed model.');
        }
      }
      break;
    }
    case 'text-to-3d':
      break;
    case 'text-to-3d-refine':
      if (!req.inputTaskId) errs.push('Refine needs the preview task (inputTaskId).');
      checkTexture(o, errs, ai === '' || ai === 'latest' ? 'meshy-7' : ai);
      break;
    case 'retexture': {
      checkModel(req, errs);
      const prompt = (req.prompt ?? '').trim();
      if (!prompt && images.length === 0) errs.push('Retexture needs a style prompt or at least one reference image.');
      const multiview = o.image_mode === 'multiview' && images.length > 0;
      if (multiview && !['meshy-7', 'meshy-n1'].includes(ai)) errs.push('Multi-view reference images need the meshy-7 or meshy-n1 texture model.');
      if (multiview && prompt) errs.push('Multi-view images cannot be combined with a text prompt.');
      if (!multiview && images.length > 1) errs.push('Only the first image is used as a style reference; choose "Views of this object" to use several.');
      if (ai === 'meshy-n1' && images.length === 0) errs.push('Meshy N1 needs a reference image.');
      checkTexture(o, errs, ai === 'latest' ? 'meshy-7' : ai);
      break;
    }
    case 'remesh':
    case 'print-repair':
      checkModel(req, errs);
      if (req.capability === 'print-repair' && o.print_size === 'height' && req.modelPath && !req.inputTaskId && extOf(req.modelPath) !== 'glb') {
        errs.push('A size-aware repair by height needs a GLB model or a previous task.');
      }
      break;
    case 'print-multicolor':
      checkModel(req, errs, ['glb', 'fbx']);
      break;
    case 'print-split':
      if (!req.inputTaskId) errs.push('Split works on a previous Meshy task only; generate or remesh the model with Meshy first.');
      if (o.mode !== 'auto' && !(req.prompt ?? '').trim()) errs.push('Name the parts or colours to split by in the prompt (1–10).');
      break;
    case 'relief':
      if (images.length !== 1) errs.push('Relief needs exactly one image.');
      if (o.remove_base === true && num(o.base_thickness_mm)) errs.push('Base thickness must be empty when cutting out the background.');
      break;
    case 'rig':
      checkModel(req, errs, ['glb']);
      break;
    case 'animate': {
      if (!req.inputTaskId) errs.push('Animate needs a completed Meshy rigging task (inputTaskId).');
      const ids = list(o.action_ids);
      if (ids.length < 1 || ids.length > 10) errs.push('Pick 1–10 animation IDs.');
      for (const id of ids) {
        const n = Number(id);
        if (!Number.isInteger(n) || n < 0 || n > 32767) errs.push(`Animation ID "${id}" must be a whole number 0–32767.`);
      }
      break;
    }
    case 'image-to-image':
      if (images.length === 0 && !req.inputTaskId) errs.push('Add 1–5 reference images (or a previous image task).');
      break;
    case 'convert':
      checkModel(req, errs);
      if (list(o.target_formats).length === 0) errs.push('Pick at least one output format.');
      break;
  }
  return errs;
}

// ------------------------------------------------------------------ request building

async function imageDataUri(ctx: Ctx, path: string): Promise<string> {
  const mime = imageMime(path);
  const bytes = await ctx.readFile(path);
  if (bytes.byteLength > 20 * MB) throw new ProviderError(`Meshy: ${path} is over 20 MB.`);
  return `data:${mime};base64,${toBase64(bytes)}`;
}

async function modelInput(ctx: Ctx, req: GenerationRequest): Promise<Record<string, string>> {
  if (req.inputTaskId) return { input_task_id: req.inputTaskId };
  if (!req.modelPath) throw new ProviderError('Meshy: a model is required.');
  const bytes = await ctx.readFile(req.modelPath);
  if (bytes.byteLength > 100 * MB) throw new ProviderError('Meshy: models sent from disk must be 100 MB or smaller.');
  return { model_url: `data:application/octet-stream;base64,${toBase64(bytes)}` };
}

const withGlb = (formats: string[]) => (formats.includes('glb') ? formats : ['glb', ...formats]);

function geometryBody(o: Opts, includeFormats = true): Record<string, unknown> {
  const ai = str(o.ai_model) ?? 'meshy-7.1';
  const smart = SMART.includes(ai);
  const b: Record<string, unknown> = { ai_model: ai };
  if (smart) {
    b.model_type = 'smart-topology';
    b.target_polycount = num(o.target_polycount);
  } else {
    if (o.remesh === 'true') b.should_remesh = true;
    if (o.remesh === 'false') b.should_remesh = false;
    const remeshing = o.remesh === 'true' || (o.remesh === 'default' && ai === 'meshy-6-lite');
    if (remeshing) {
      b.topology = str(o.topology);
      const dm = str(o.decimation_mode);
      if (dm) b.decimation_mode = Number(dm);
      else b.target_polycount = num(o.target_polycount);
    }
  }
  if (ULTRA_OK.includes(ai) && str(o.geometry_resolution) && o.geometry_resolution !== 'standard') b.geometry_resolution = o.geometry_resolution;
  if (str(o.pose_mode)) b.pose_mode = o.pose_mode;
  if (o.auto_size === true) b.auto_size = true;
  b.origin_at = str(o.origin_at);
  if (includeFormats) b.target_formats = withGlb(list(o.target_formats));
  if (o.alpha_thumbnail === true) b.alpha_thumbnail = true;
  if (o.moderation === true) b.moderation = true;
  if (o.turbo === true) b.experimental = { turbo: true };
  return b;
}

function textureBody(o: Opts): Record<string, unknown> {
  if (o.should_texture !== true) return { should_texture: false };
  return compact({
    should_texture: true,
    texture_model: str(o.texture_model),
    texture_resolution: str(o.texture_resolution),
    enable_pbr: bool(o.enable_pbr),
    texture_prompt: str(o.texture_prompt),
    remove_lighting: bool(o.remove_lighting),
  });
}

async function buildBody(ctx: Ctx, req: GenerationRequest, o: Opts): Promise<Record<string, unknown>> {
  const images = req.images ?? [];
  const prompt = (req.prompt ?? '').trim();
  switch (req.capability) {
    case 'image-to-3d': {
      const b = { ...geometryBody(o), ...textureBody(o) };
      if (images[0]) b.image_url = await imageDataUri(ctx, images[0]);
      else b.input_task_id = req.inputTaskId;
      if (bool(o.image_enhancement) !== undefined) b.image_enhancement = o.image_enhancement;
      if (o.save_pre_remeshed_model === true) b.save_pre_remeshed_model = true;
      if (o.multi_view_thumbnails === true) b.multi_view_thumbnails = true;
      return compact(b);
    }
    case 'multi-image-to-3d': {
      const b = { ...geometryBody(o), ...textureBody(o) };
      if (images.length) b.image_urls = await Promise.all(images.map((p) => imageDataUri(ctx, p)));
      else b.input_task_id = req.inputTaskId;
      if (bool(o.image_enhancement) !== undefined) b.image_enhancement = o.image_enhancement;
      if (o.save_pre_remeshed_model === true) b.save_pre_remeshed_model = true;
      if (o.multi_view_thumbnails === true) b.multi_view_thumbnails = true;
      return compact(b);
    }
    case 'text-to-3d':
      return compact({ mode: 'preview', prompt, ...geometryBody(o) });
    case 'text-to-3d-refine':
      return compact({
        mode: 'refine',
        preview_task_id: req.inputTaskId,
        ai_model: str(o.ai_model),
        texture_prompt: str(o.texture_prompt),
        texture_resolution: str(o.texture_resolution),
        enable_pbr: bool(o.enable_pbr),
        remove_lighting: o.ai_model === 'meshy-6' ? bool(o.remove_lighting) : undefined,
        target_formats: withGlb(list(o.target_formats)),
        alpha_thumbnail: o.alpha_thumbnail === true ? true : undefined,
        moderation: o.moderation === true ? true : undefined,
      });
    case 'retexture': {
      const b: Record<string, unknown> = {
        ...(await modelInput(ctx, req)),
        ai_model: str(o.ai_model),
        texture_resolution: str(o.texture_resolution),
        enable_pbr: bool(o.enable_pbr),
        enable_original_uv: bool(o.enable_original_uv),
        art_style: str(o.art_style),
        remove_lighting: o.ai_model === 'meshy-6' ? bool(o.remove_lighting) : undefined,
        target_formats: withGlb(list(o.target_formats)),
        alpha_thumbnail: o.alpha_thumbnail === true ? true : undefined,
      };
      if (o.image_mode === 'multiview' && images.length) b.multiview_image_urls = await Promise.all(images.map((p) => imageDataUri(ctx, p)));
      else {
        if (prompt) b.text_style_prompt = prompt;
        if (images[0]) b.image_style_url = await imageDataUri(ctx, images[0]);
      }
      return compact(b);
    }
    case 'remesh': {
      const dm = str(o.decimation_mode);
      return compact({
        ...(await modelInput(ctx, req)),
        topology: str(o.topology),
        target_polycount: dm ? undefined : num(o.target_polycount),
        decimation_mode: dm ? Number(dm) : undefined,
        resize_height: o.sizing === 'height' ? num(o.resize_height) : undefined,
        resize_longest_side: o.sizing === 'longest' ? num(o.resize_longest_side) : undefined,
        auto_size: o.sizing === 'auto' ? true : undefined,
        origin_at: str(o.origin_at),
        target_formats: withGlb(list(o.target_formats)),
        convert_format_only: o.convert_format_only === true ? true : undefined,
        alpha_thumbnail: o.alpha_thumbnail === true ? true : undefined,
      });
    }
    case 'print-repair':
      return compact({
        ...(await modelInput(ctx, req)),
        printer_type: str(o.printer_type),
        intended_print_height_mm: o.print_size === 'height' ? num(o.intended_print_height_mm) : undefined,
        intended_print_longest_side_mm: o.print_size === 'longest' ? num(o.intended_print_longest_side_mm) : undefined,
        alpha_thumbnail: o.alpha_thumbnail === true ? true : undefined,
      });
    case 'print-multicolor':
      return compact({
        ...(await modelInput(ctx, req)),
        style: str(o.style),
        max_colors: num(o.max_colors),
        max_depth: o.style === 'realistic' ? num(o.max_depth) : undefined,
        printer_brand: str(o.printer_brand),
      });
    case 'print-split':
      return compact({
        input_task_id: req.inputTaskId,
        mode: str(o.mode),
        prompt: o.mode !== 'auto' && prompt ? prompt : undefined,
        target_formats: withGlb(list(o.target_formats)),
        layout: str(o.layout),
        keep_texture: bool(o.keep_texture),
        connectors: bool(o.connectors),
        connector_type: o.connectors === true ? str(o.connector_type) : undefined,
        connector_size: o.connectors === true ? num(o.connector_size) : undefined,
        connector_height: o.connectors === true ? num(o.connector_height) : undefined,
      });
    case 'relief':
      return compact({
        image_url: await imageDataUri(ctx, images[0]),
        variant: str(o.variant),
        should_generate_model: bool(o.should_generate_model),
        size_mm: num(o.size_mm),
        carving_mode: str(o.carving_mode),
        carving_depth_mm: num(o.carving_depth_mm),
        remove_base: bool(o.remove_base),
        removal_threshold: o.remove_base === true ? num(o.removal_threshold) : undefined,
        base_thickness_mm: o.remove_base === true ? undefined : num(o.base_thickness_mm),
        bend_mode: str(o.bend_mode),
        bend_axis: o.bend_mode !== 'off' ? str(o.bend_axis) : undefined,
        bend_angle: o.bend_mode !== 'off' ? num(o.bend_angle) : undefined,
        mesh_resolution: num(o.mesh_resolution),
        target_formats: withGlb(list(o.target_formats)),
        color_mapping: bool(o.color_mapping),
      });
    case 'rig': {
      const biped = o.animation_type !== 'quadruped';
      const h = num(o.height_meters);
      return compact({
        ...(await modelInput(ctx, req)),
        animation_type: str(o.animation_type),
        height_meters: biped || (h !== undefined && h > 0) ? h : undefined,
        skeleton_template: biped ? str(o.skeleton_template) : undefined,
        include_fingers: biped ? bool(o.include_fingers) : undefined,
      });
    }
    case 'animate': {
      const ids = list(o.action_ids).map(Number);
      const pp = str(o.post_process);
      return compact({
        rig_task_id: req.inputTaskId,
        action_id: ids.length === 1 ? ids[0] : undefined,
        action_ids: ids.length > 1 ? ids : undefined,
        post_process: pp ? compact({ operation_type: pp, fps: pp === 'change_fps' ? Number(o.fps) : undefined }) : undefined,
      });
    }
    case 'text-to-image':
    case 'image-to-image': {
      const multi = o.generate_multi_view === true;
      const b: Record<string, unknown> = {
        ai_model: str(o.ai_model),
        prompt,
        generate_multi_view: multi ? true : undefined,
        aspect_ratio: multi ? undefined : str(o.aspect_ratio),
        remove_background: multi ? undefined : bool(o.remove_background),
      };
      if (req.capability === 'text-to-image') b.pose_mode = str(o.pose_mode);
      else if (images.length) b.reference_image_urls = await Promise.all(images.map((p) => imageDataUri(ctx, p)));
      else b.input_task_id = req.inputTaskId;
      return compact(b);
    }
    case 'convert':
      return { ...(await modelInput(ctx, req)), target_formats: list(o.target_formats) };
    default:
      throw new ProviderError(`Meshy does not support "${req.capability}".`);
  }
}

// ------------------------------------------------------------------ status

const STATE: Record<string, TaskState> = { PENDING: 'pending', IN_PROGRESS: 'running', SUCCEEDED: 'succeeded', FAILED: 'failed', CANCELED: 'canceled' };

function collectUrls(obj: unknown, prefix: string, out: Output[]) {
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v === 'string' && /^https?:\/\//.test(v)) {
      const m = k.match(/_(glb|fbx|usdz|obj|blend|stl|3mf)_url$/);
      out.push({ format: m?.[1] ?? formatFromUrl(v), url: v, name: `${prefix}${k.replace(/_url$/, '')}` });
    } else if (v && typeof v === 'object') collectUrls(v, `${prefix}${k}.`, out);
  }
}

export function normaliseMeshyTask(t: Record<string, unknown>): TaskStatus {
  const state = STATE[String(t.status)] ?? 'running';
  const outputs: Output[] = [];
  const modelUrls = (t.model_urls ?? {}) as Record<string, unknown>;
  for (const [fmt, url] of Object.entries(modelUrls)) {
    if (typeof url !== 'string' || !url) continue;
    if (fmt === 'pre_remeshed_glb') outputs.push({ format: 'glb', url, name: 'pre_remeshed.glb' });
    else outputs.push({ format: fmt, url, name: `model.${fmt}` });
  }
  if (t.result) collectUrls(t.result, '', outputs);
  if (Array.isArray(t.image_urls)) t.image_urls.forEach((u, i) => typeof u === 'string' && outputs.push({ format: formatFromUrl(u, 'png'), url: u, name: `image-${i + 1}` }));
  if (typeof t.depth_map_url === 'string' && t.depth_map_url) outputs.push({ format: 'png', url: t.depth_map_url, name: 'depth_map.png' });
  if (Array.isArray(t.texture_urls)) {
    t.texture_urls.forEach((tex, i) => {
      if (tex && typeof tex === 'object') {
        for (const [k, u] of Object.entries(tex as Record<string, unknown>)) {
          if (typeof u === 'string' && u) outputs.push({ format: formatFromUrl(u, 'png'), url: u, name: `texture${i ? i + 1 : ''}_${k}` });
        }
      }
    });
  }
  const expiresAt = num(t.expires_at);
  if (expiresAt) for (const out of outputs) out.expiresAt = expiresAt;
  outputs.sort((a, b) => Number(b.format === 'glb') - Number(a.format === 'glb'));
  const err = t.task_error as { message?: string } | null | undefined;
  return compact({
    state,
    progress: state === 'succeeded' ? 100 : clampProgress(t.progress, 0),
    error: state === 'failed' ? err?.message || 'Meshy task failed.' : state === 'canceled' ? 'Canceled.' : undefined,
    outputs: state === 'succeeded' ? outputs : undefined,
    thumbnailUrl: str(t.thumbnail_url),
    creditsUsed: num(t.consumed_credits),
  }) as TaskStatus;
}

// ------------------------------------------------------------------ adapter

interface MeshyHandle { path: string; id: string }

export function createMeshyAdapter(deps?: ExtDeps): ProviderAdapter {
  const ctx = makeCtx('Meshy', 'Meshy task list (meshy.ai > API > Tasks)', deps);
  const headers = (key: string) => ({ ...bearer(key), 'Content-Type': 'application/json' });

  async function getJson(url: string, apiKey: string, action: string): Promise<Record<string, unknown>> {
    const res = await call(ctx, url, { method: 'GET', headers: bearer(apiKey) });
    const body = await safeJson(res);
    if (!res.ok) throw httpError(ctx, res, body, action);
    return (body ?? {}) as Record<string, unknown>;
  }

  return {
    id: 'meshy',
    name: 'Meshy',
    website: 'https://www.meshy.ai',
    capabilities: CAPS,

    estimateCost(req) {
      const cap = findCap(CAPS, req.capability, 'Meshy');
      return estimate(req, resolveOptions(cap, req.options));
    },

    validate(req) {
      const cap = CAPS.find((c) => c.id === req.capability);
      if (!cap) return [`Meshy does not support "${req.capability}".`];
      return validate(cap, req, resolveOptions(cap, req.options));
    },

    async balance(apiKey) {
      const b = await getJson(`${BASE}/v1/balance`, apiKey, 'balance check');
      const detail = [
        num(b.monthly_credits) !== undefined ? `${b.monthly_credits} monthly` : '',
        num(b.permanent_credits) !== undefined ? `${b.permanent_credits} permanent` : '',
      ].filter(Boolean).join(', ');
      return compact({ amount: num(b.balance) ?? 0, unit: 'credits', detail: detail || undefined }) as ProviderBalance;
    },

    async submit(req, apiKey) {
      const cap = findCap(CAPS, req.capability, 'Meshy');
      const o = resolveOptions(cap, req.options);
      const problems = validate(cap, req, o);
      if (problems.length) throw new ProviderError(`Meshy: ${problems.join(' ')}`);
      const path = ENDPOINT[req.capability]!;
      const body = await buildBody(ctx, req, o);
      const res = await call(ctx, `${BASE}${path}`, { method: 'POST', headers: headers(apiKey), body: JSON.stringify(body) }, { create: true });
      const json = (await safeJson(res)) as Record<string, unknown> | undefined;
      if (!res.ok) throw httpError(ctx, res, json, 'create task');
      const id = str(json?.result);
      if (!id) throw new ProviderError('Meshy: create succeeded but no task id was returned. Check the Meshy task list before retrying.');
      return { taskId: id, handle: encodeHandle({ path, id }) };
    },

    async poll(handle, apiKey) {
      const h = decodeHandle<MeshyHandle>(handle, 'Meshy');
      const t = await getJson(`${BASE}${h.path}/${encodeURIComponent(h.id)}`, apiKey, 'status check');
      return normaliseMeshyTask(t);
    },

    async cancel(handle, apiKey) {
      // DELETE only cancels a PENDING task; on a finished task it would delete the asset.
      const h = decodeHandle<MeshyHandle>(handle, 'Meshy');
      const url = `${BASE}${h.path}/${encodeURIComponent(h.id)}`;
      const t = await getJson(url, apiKey, 'status check');
      if (t.status !== 'PENDING') return false;
      const res = await call(ctx, url, { method: 'DELETE', headers: bearer(apiKey) });
      return res.ok;
    },
  };
}
