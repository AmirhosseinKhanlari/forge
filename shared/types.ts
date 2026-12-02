// Shared contracts between Forge's main process, renderer, providers and the Python worker.
// Keep this file free of Node/Electron/DOM imports so both sides can use it.

// ---------------------------------------------------------------- providers

export type ProviderId = 'meshy' | 'rodin' | 'tripo';

export type CapabilityId =
  | 'image-to-3d'
  | 'multi-image-to-3d'
  | 'text-to-3d'
  | 'text-to-3d-refine'
  | 'retexture'
  | 'remesh'
  | 'print-repair'
  | 'print-multicolor'
  | 'print-split'
  | 'relief'
  | 'rig'
  | 'animate'
  | 'text-to-image'
  | 'image-to-image'
  | 'low-poly'
  | 'segment'
  | 'convert';

/** One input control in a provider's options form. The UI renders these generically. */
export interface OptionField {
  key: string;
  label: string;
  type: 'select' | 'number' | 'boolean' | 'text' | 'textarea' | 'tags';
  options?: { value: string; label: string }[];
  default?: string | number | boolean | string[];
  min?: number;
  max?: number;
  step?: number;
  help?: string;
  /** Show this field only when every listed key currently has one of the listed values. */
  showIf?: Record<string, Array<string | number | boolean>>;
  /** Put this field under "Advanced" in the UI. */
  advanced?: boolean;
}

/** What a capability needs besides its option values. */
export interface CapabilityInputs {
  images?: 'none' | 'one' | 'many';
  maxImages?: number;
  prompt?: 'none' | 'optional' | 'required';
  /** Needs an existing model (a local file path or a previous task id of this provider). */
  model?: 'none' | 'optional' | 'required';
}

export interface Capability {
  id: CapabilityId;
  label: string;
  description: string;
  inputs: CapabilityInputs;
  fields: OptionField[];
}

export interface CostEstimate {
  amount: number;
  unit: string; // 'credits' for Meshy/Tripo, 'credits' (Rodin) too; text explains
  note?: string;
}

export interface GenerationRequest {
  provider: ProviderId;
  capability: CapabilityId;
  options: Record<string, unknown>;
  prompt?: string;
  /** Absolute local paths of input images. */
  images?: string[];
  /** Absolute local path of an input model, or a provider task id (inputTaskId). */
  modelPath?: string;
  inputTaskId?: string;
}

export type TaskState = 'pending' | 'running' | 'succeeded' | 'failed' | 'canceled';

export interface TaskStatus {
  state: TaskState;
  progress: number; // 0-100
  error?: string;
  /** Downloadable outputs once succeeded. */
  outputs?: { format: string; url: string; name?: string }[];
  thumbnailUrl?: string;
  creditsUsed?: number;
}

export interface ProviderBalance {
  amount: number;
  unit: string;
  detail?: string;
}

// ---------------------------------------------------------------- projects

export interface ModelVersion {
  id: string; // 'v1', 'v2', ...
  label: string; // e.g. "Generated with Meshy 7.1", "Mirrored left lion"
  file: string; // relative to project folder, e.g. models/v3.glb
  createdAt: number;
  parent?: string;
  source: 'generate' | 'import' | 'edit' | 'agent';
  stats?: MeshStats;
  provider?: { id: ProviderId; taskId: string; capability: CapabilityId };
}

export interface Comment {
  id: string;
  n: number; // pin number shown in the viewer
  versionId: string;
  point: [number, number, number];
  normal: [number, number, number];
  text: string;
  createdAt: number;
  resolved?: boolean;
  /** Absolute PNG paths: [your view crop, straight-on close-up], sent to the AI with the pin. */
  shots?: string[];
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  createdAt: number;
  /** Ordered parts so tool activity and text interleave like the real turn. */
  parts: ChatPart[];
}

export type ChatPart =
  | { type: 'text'; text: string }
  | { type: 'image'; path: string }
  | { type: 'tool'; id: string; name: string; input: unknown; status: 'running' | 'done' | 'error'; summary?: string }
  | { type: 'cost'; requestId: string; provider: ProviderId; capability: CapabilityId; estimate: CostEstimate; options: Record<string, unknown>; status: 'awaiting' | 'approved' | 'declined' }
  | { type: 'model'; versionId: string }
  | { type: 'slice'; result: SliceResult }
  | { type: 'screenshot'; path: string; caption?: string };

export interface Project {
  id: string;
  name: string;
  dir: string; // absolute
  createdAt: number;
  updatedAt: number;
  printerId?: string;
  activeVersion?: string;
  versions: ModelVersion[];
  comments: Comment[];
  /** Claude Agent SDK session id, so the conversation resumes. */
  agentSessionId?: string;
  pinned?: boolean;
  /** Surfaces that supports must never touch (e.g. a logo). */
  protect?: ProtectRegion[];
  /** Highest version number ever used, so a deleted version's number is never handed out again. */
  maxVersionNo?: number;
  /** Slicer settings chosen through readiness fixes (supports everywhere, Arachne walls, …); every re-check slices with them. */
  sliceFixes?: Partial<SliceSettings>;
  /** Multi-part splits made in Assembly Studio. */
  assemblies?: Assembly[];
  /** Real print outcomes the user logged. */
  printLog?: PrintLogEntry[];
  /** Last readiness report per version id. */
  readiness?: Record<string, ReadinessReport>;
  /** AMS colour painting of a version. */
  paint?: PaintState;
  /** Painted support enforcers/blockers of a version (manual or from the optimizer). */
  supportPaint?: SupportPaint;
  /** Last support optimisation result. */
  supportPlan?: SupportPlan;
  /** Breakaway support fins for one version (support-fins), and the options they were made with. */
  fins?: FinsState;
}

/** Options for support fins (a subset of support-fins' settings, in its units). */
export interface FinsOptions {
  /** auto: fins where a wall reaches; full: walls under every overhang auto leaves bare. */
  mode: 'auto' | 'full';
  /** Overhang angle from vertical that needs a fin, degrees (30-70). */
  thresholdDeg: number;
  /** Air between fin top and part, mm (0.1-0.4; wider for PETG). */
  gapMm: number;
  /** Tine grip 0-100 (0 = the default, light). */
  tineDensity: number;
  /** How much of a wide flat underside gets walls, 0-100. Forge uses 100: at the tool's 50 the
   *  middle of a wide shelf is left to bridge, which Forge's toolpath check flags. */
  coverage: number;
  /** Bed pad under the fins. */
  pad: 'off' | 'auto' | 'light' | 'sure';
  /** Braces that tie tall, slender parts' sides (off by default). */
  sway: boolean;
}

export interface FinsStats {
  walls: number;
  tines: number;
  /** Overhangs a fin cannot reach this way up (left to bridge or droop). */
  unserved: number;
  /** Pieces that start in mid-air. */
  floating: number;
  grams: number;
  pieces: number;
  /** Protected areas a fin or tine touches (they would leave marks there). */
  protectedHits: number;
  summary: string;
}

export interface FinsState {
  versionId: string;
  /** relative to the project folder: fins/<version>.stl, in the version's coordinates */
  file: string;
  options: FinsOptions;
  stats: FinsStats;
  tool: string; // support-fins version
  createdAt: number;
}

export interface SupportPaint {
  versionId: string;
  facesPath: string; // relative: Uint8 per face, 0 none / 1 enforce / 2 block
  source: 'manual' | 'optimizer';
  updatedAt: number;
}

export interface SupportCandidate {
  id: string;
  orientation: string; // "as is", "upside down", "tilted 35°"…
  rotation: number[][]; // 3×3
  strategy: 'none' | 'painted' | 'build-plate' | 'everywhere' | 'fins';
  /** Fin placement the candidate was tested with (strategy 'fins'). */
  finsMode?: 'auto' | 'full';
  ok: boolean; // passed every hard check
  reasons: string[]; // why it failed, or notes
  supportG: number;
  filamentG: number;
  timeSeconds: number;
  timeText: string;
  airRed: number;
  airAmber: number;
  missingRed: number;
  protectedContacts: number;
  supportContacts: number;
  score: number; // lower is better
}

export interface SupportPlan {
  versionId: string; // version the search started from
  appliedVersion?: string; // version created / chosen
  best?: string; // candidate id
  candidates: SupportCandidate[];
  neededAreaMm2: number;
  createdAt: number;
  summary: string;
}

// ---------------------------------------------------------------- print readiness

export type Vec3 = [number, number, number];

export interface ProtectRegion {
  id: string;
  /** The model version whose coordinates `point` is in (carried forward on edits). */
  versionId?: string;
  point: Vec3;
  normal: Vec3;
  radiusMm: number;
  label: string;
  createdAt: number;
}

/** A located problem found by an analysis (missing geometry, printing into air, thin wall…). */
export interface Issue {
  kind: 'missing' | 'air' | 'thin' | 'overhang' | 'small-layer' | 'tip-over' | 'support-on-protected' | 'clearance' | 'fragile' | 'filament' | 'stringing' | 'other';
  severity: 'red' | 'amber';
  at: Vec3;
  z?: number;
  sizeMm?: number; // length or area-equivalent size
  message: string;
}

export interface ThicknessResult {
  binPath: string; // Float32LE per vertex of the version GLB (same vertex order)
  vertexCount: number;
  minMm: number;
  p5Mm: number;
  thinPct: number; // % of surface area below 2 × nozzle
  underLinePct?: number; // % of surface area thinner than one nozzle line
  thinRegions: { at: Vec3; minMm: number; areaMm2: number }[];
}

export interface StabilityResult {
  com: Vec3;
  baseHullAreaMm2: number;
  comMarginMm: number; // distance from COM projection to base hull edge (negative = outside)
  heightToBase: number;
  tipRisk: 'low' | 'medium' | 'high';
  wobbleRisk: 'low' | 'medium' | 'high';
  recommendations: string[];
}

export interface GcodeReport {
  toolpathsPath: string; // Float32LE [x1,y1,x2,y2,z,type] in model coordinates
  layerCount: number;
  /** First layer's extruded footprint (model + supports + brim): what really holds the print down. */
  firstLayerAreaMm2?: number;
  missing: Issue[];
  air: Issue[];
  smallLayers: { z: number; seconds: number }[];
  supportContacts: Vec3[]; // support-interface tips touching the model (≤ 2000 samples)
  featureTypes: string[]; // index → name for toolpath type ids
}

export interface ReadinessCheck {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail' | 'skip';
  detail: string;
  issues?: Issue[];
  fix?: { action: string; label: string; args?: Record<string, unknown> };
}

export interface ReadinessReport {
  versionId: string;
  score: number; // 0-100
  verdict: 'ready' | 'review' | 'not-ready';
  checks: ReadinessCheck[];
  slice?: SliceResult;
  createdAt: number;
}

// ---------------------------------------------------------------- assembly studio

export type ConnectorType = 'dowel' | 'peg' | 'keyed' | 'magnet' | 'screw' | 'none';

export interface ConnectorSpec {
  type: ConnectorType;
  diameterMm: number; // pin / peg / magnet diameter
  lengthMm: number; // total pin length (dowel); pegs stand lengthMm / 2 tall
  clearanceMm: number; // per side
  count: 'auto' | 1 | 2 | 3 | 4;
  magnetHeightMm?: number;
  screw?: 'M2' | 'M3' | 'M4';
}

export interface CutPlane {
  origin: Vec3;
  normal: Vec3;
}

export interface SeamSuggestion extends CutPlane {
  sectionAreaMm2: number;
  score: number; // higher = better seam
  reason: string;
}

export interface AssemblyPart {
  id: string; // 'A', 'B', … or 'pin'
  name: string;
  kind: 'part' | 'pin';
  assembledFile: string; // relative to project dir; STL in assembled position (for exploded view)
  printFile: string; // relative; STL laid out for printing (flat face down, on bed)
  count: number; // pins can be > 1
  explode: Vec3; // direction × distance to move in exploded view
  stats?: MeshStats;
  fitsBed?: boolean;
}

export interface Assembly {
  id: string;
  name: string;
  sourceVersion: string;
  cuts: CutPlane[];
  connector: ConnectorSpec;
  parts: AssemblyPart[];
  warnings: string[];
  createdAt: number;
  plates?: { projectPath: string; timeText: string; filamentG: number; plates: number };
}

// ---------------------------------------------------------------- print log + calibration

export interface PrintLogEntry {
  id: string;
  createdAt: number;
  versionId?: string;
  outcome: 'success' | 'partial' | 'failed';
  problems: string[]; // e.g. 'warping', 'spaghetti', 'layer shift', 'stringing', 'support marks'
  notes?: string;
  photos?: string[];
  diagnosis?: string;
  settings?: SliceSettings;
}

export interface Calibration {
  printerId: string;
  filament: string;
  maxOverhangDeg: number; // steepest overhang that printed cleanly (from horizontal)
  minFeatureMm: number; // smallest pin/wall that printed
  clearanceMm: number; // smallest gap that still separated
  maxBridgeMm: number;
  updatedAt: number;
}

export interface PrinterConnection {
  host: string; // LAN IP
  serial: string;
  // access code lives in the Keychain (key name 'bambu')
}

export interface PrinterStatus {
  online: boolean;
  state?: string; // IDLE, RUNNING, PAUSE, FINISH, FAILED
  progress?: number;
  layer?: number;
  totalLayers?: number;
  remainingMin?: number;
  nozzleC?: number;
  bedC?: number;
  file?: string;
  errors?: string[];
  error?: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  updatedAt: number;
  pinned?: boolean;
  thumbnail?: string;
  /** Model version the thumbnail shows (Forge renders it), and when it was saved. */
  thumbVersion?: string;
  thumbAt?: number;
  versions: number;
}

// ---------------------------------------------------------------- mesh + print

export interface MeshStats {
  faces: number;
  vertices: number;
  bounds: [[number, number, number], [number, number, number]];
  extents: [number, number, number];
  watertight: boolean;
  bodies: number;
  volumeCm3: number;
  areaCm2: number;
}

export interface PrintAnalysis extends MeshStats {
  fitsBed: boolean;
  overhangAreaPct: number;
  floatingIslands: { z: number; xy: [number, number]; areaMm2: number }[];
  degenerateFaces: number;
  nonManifoldEdges: number;
  holes: number;
  bedContactMm2: number;
  warnings: string[];
}

export interface Printer {
  id: string; // e.g. "Bambu Lab P2S 0.4 nozzle"
  model: string; // "Bambu Lab P2S"
  nozzle: number;
  bed: [number, number, number]; // printable x, y, z in mm
}

export interface SliceSettings {
  layerHeight: number;
  /** 'painted' = supports only where enforcers are painted (manual / optimizer). 'fins' = breakaway
   *  support fins joined to the model (support-fins), slicer supports off. */
  supports: 'none' | 'build-plate' | 'everywhere' | 'painted' | 'fins';
  supportType: 'tree' | 'normal';
  supportAngle: number;
  walls: number;
  infillPct: number;
  infillPattern: string;
  filament: string; // e.g. "Bambu PLA Basic"
  brim?: 'auto' | 'none' | 'outer';
  /** Raw Bambu process keys (string values), applied last; e.g. { slow_down_min_speed: "10" }. */
  overrides?: Record<string, string>;
  /** Build plate (curr_bed_type), e.g. "Textured PEI Plate"; default Textured PEI when the filament allows. */
  plateType?: string;
  /** Adaptive / variable layer heights: [z, layerHeight] pairs, last z = model height. */
  variableLayers?: LayerProfile;
  /** Where the Z seam goes. */
  seam?: 'back' | 'aligned' | 'nearest' | 'random';
  ironing?: 'none' | 'top' | 'topmost' | 'all';
  fuzzySkin?: 'none' | 'external' | 'all';
  /** Per-height overrides (Bambu height-range modifiers), e.g. ironing only on the top band. */
  heightRanges?: { zFrom: number; zTo: number; overrides: Record<string, string> }[];
  /** Multicolour: filament profile name per AMS slot (slot 1 first). Painted faces come from project.paint. */
  filamentSlots?: string[];
  /** Path of a Uint8 per-face slot file (0 = slot 1) for the model being sliced; set by the app. */
  paintFacesPath?: string;
  /** Uint8 per face: 0 none, 1 enforce support, 2 block support (set by the app from project.supportPaint). */
  supportPaintPath?: string;
  /** Fins STL in the model's coordinates (set by Forge when supports = 'fins'). */
  finsPath?: string;
  /** Raw Bambu FILAMENT profile keys (e.g. nozzle_temperature, filament_retraction_length, filament_wipe). */
  filamentOverrides?: Record<string, string>;
  /** Raw Bambu MACHINE profile keys (e.g. z_hop_types). */
  machineOverrides?: Record<string, string>;
}

/** Stringing risk read from the sliced G-code (travel moves across open air). */
export interface StringingResult {
  risk: 'low' | 'medium' | 'high';
  score: number; // 100 = no stringing risk
  airTravels: number;
  airTravelMm: number;
  unretracted: number;
  layers: number;
  busyLayers: number; // layers with 4+ hops across air
  layersWithManyIslands: number;
  nozzleTempC?: number;
  filament?: string;
  hotspots: Issue[];
  recommendations: string[];
}

export type LayerProfile = [number, number][];

export interface AdaptiveLayersResult {
  profile: LayerProfile;
  layers: number;
  baselineLayers: number; // at the uniform layer height compared against
  baselineHeight: number;
  savedPct: number; // percent fewer layers than uniform (negative = more, for detail)
  detailBands: { zFrom: number; zTo: number; reason: string }[];
}

export interface StrengthResult {
  fragile: Issue[]; // thin protrusions whose layers run across their length (snap easily)
  score: number; // 0 (fragile) … 100 (strong) for the current orientation
  notes: string[];
}

export interface DiffResult {
  binPath: string; // Float32LE per vertex of version B: distance to version A (mm)
  vertexCount: number;
  maxMm: number;
  meanMm: number;
  changedAreaPct: number; // surface area moved > 0.1 mm
  volumeChangeCm3: number;
}

export interface FilamentSlot {
  slot: number; // 1-based AMS slot
  name: string; // Bambu filament profile, e.g. "Bambu PLA Basic"
  color: string; // #rrggbb
}

export interface PaintState {
  versionId: string;
  facesPath: string; // relative to project dir: Uint8 per face, value = slot index (0 = slot 1)
  slots: FilamentSlot[];
  updatedAt: number;
}

export type AddonKind = 'plinth' | 'nameplate' | 'keyring' | 'wallmount' | 'magnetBase';
export type GeneratorKind = 'lithophane' | 'relief' | 'thread' | 'snapfit' | 'hinge' | 'planter' | 'lampshade' | 'keychain' | 'vase';

export interface Spool {
  id: string;
  name: string; // filament profile, e.g. "Bambu PLA Basic"
  color: string; // #rrggbb
  remainingG: number;
  pricePerKg: number;
  amsSlot?: number;
}

export interface CostEstimate3D {
  filament: number;
  electricity: number;
  total: number;
  currency: string;
}

export interface MonitorEvent {
  at: number;
  framePath?: string;
  verdict: 'ok' | 'warning' | 'failure' | 'unknown';
  detail: string;
}

export interface SliceResult {
  ok: boolean;
  /** Read back from the saved .3mf: would Bambu Studio keep every setting Forge applied? */
  projectCheck?: { ok: boolean; problems: string[] } | null;
  printerId: string;
  settings: SliceSettings;
  timeSeconds: number;
  timeText: string;
  filamentG: number;
  filamentM: number;
  layers: number;
  supportG?: number;
  gcodePath?: string;
  projectPath?: string; // .3mf ready to open in Bambu Studio
  /** Downsampled support toolpaths for the viewer: flat [x1,y1,x2,y2,z, ...] in model coordinates. */
  supportPreviewPath?: string;
  /** XY translation the worker applied to put the model on the bed centre (G-code = model + offset). */
  modelOffset?: [number, number] | [number, number, number];
  /** Filled in after slicing by the G-code analysis (missing geometry, printing into air…). */
  report?: GcodeReport;
  /** Money cost from settings (filament price, electricity). */
  cost?: CostEstimate3D;
  /** Stringing risk from the G-code travel moves. */
  stringing?: StringingResult;
  /** A test print of a slab only; never the project's printable slice. */
  testBand?: boolean;
  warnings: string[];
  log?: string;
}

/** A .3mf the project produced (what Bambu Studio opens). */
export interface ThreeMfFile {
  path: string;
  name: string;
  mtime: number;
  size: number;
  kind: 'export' | 'slice' | 'print' | 'plates';
  /** Model version it was made from, when the file name or slice folder says. */
  versionId?: string;
}

/** A .3mf read back for the viewer: its parts as placed on one plate, with filament colours. */
export interface ThreeMfView {
  path: string;
  name: string;
  mtime: number;
  glbPath: string;
  plate: number;
  plates: { index: number; objects: string[]; timeSeconds?: number | null; timeText?: string | null; weightG?: number | null; filaments: { id: number; type?: string; color?: string; usedG: number }[]; supportUsed?: boolean | null }[];
  parts: { name: string; object: string; extruder: number; color: string; filament?: string | null; faces: number; painted: boolean }[];
  faces: number;
  extents: [number, number, number];
  bed: [number, number, number];
  printer?: string | null;
  plateType?: string | null;
  colours: string[];
  sliced: boolean;
}

export type ExportFormat = 'stl' | 'obj' | 'ply' | 'glb' | '3mf' | 'off' | 'step';

// ---------------------------------------------------------------- settings + agent

export type ReasoningBackend = 'claude' | 'openai';

export interface AppSettings {
  backend: ReasoningBackend;
  claudeModel: string; // value from supportedModels(), e.g. 'opus'
  claudeEffort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  openaiModel: string;
  defaultPrinterId: string;
  defaultProvider: ProviderId;
  bambuStudioPath: string;
  projectsDir: string;
  /** Ask before every paid provider call (always on; kept as a setting for clarity). */
  confirmPaidCalls: true;
  allowComputerUse: boolean;
  theme: 'system' | 'light' | 'dark';
  currency: string;
  electricityPerKwh: number;
  printerWatts: number;
  spools: Spool[];
  /** Watch prints through the printer camera and alert on failures. */
  monitor: { enabled: boolean; intervalMin: number; ntfyTopic?: string };
  /** Generate cheap drafts from several providers and let the AI pick before spending full credits. */
  draftMode: boolean;
  /** The build plate on the printer (written into every project file). Empty = Textured PEI Plate. */
  plateType?: string;
  /** Learned Rodin API access level (Basic = Creator plan, Full = Business/Unlimited). */
  rodinApiAccess?: { level: 'basic' | 'full'; at: number };
}

export type KeyName = 'meshy' | 'rodin' | 'tripo' | 'openai' | 'bambu';

export interface KeyStatus {
  name: KeyName;
  set: boolean;
  hint?: string; // last 4 chars
}

/** Events streamed from main to renderer while the agent works. */
export type AgentEvent =
  | { type: 'message-start'; projectId: string; message: ChatMessage }
  | { type: 'text-delta'; projectId: string; messageId: string; text: string }
  | { type: 'part'; projectId: string; messageId: string; part: ChatPart }
  | { type: 'part-update'; projectId: string; messageId: string; partIndex: number; part: ChatPart }
  | { type: 'done'; projectId: string; messageId: string; costUsd?: number }
  | { type: 'error'; projectId: string; message: string }
  | { type: 'project-updated'; project: Project }
  | { type: 'busy'; projectId: string; busy: boolean; label?: string }
  | { type: 'agent'; projectId: string; running: boolean }
  | { type: 'show-3mf'; projectId: string; path: string | null };
