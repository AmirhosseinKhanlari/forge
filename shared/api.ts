import type {
  FinsOptions,
  ThreeMfFile,
  ThreeMfView,
  SupportPlan,
  AdaptiveLayersResult,
  AddonKind,
  DiffResult,
  FilamentSlot,
  GeneratorKind,
  MonitorEvent,
  PaintState,
  StrengthResult,
  Assembly,
  Calibration,
  ConnectorSpec,
  CutPlane,
  PrinterConnection,
  PrinterStatus,
  PrintLogEntry,
  ProtectRegion,
  ReadinessReport,
  SeamSuggestion,
  ThicknessResult,
  AgentEvent,
  AppSettings,
  Capability,
  ChatMessage,
  CostEstimate,
  ExportFormat,
  GenerationRequest,
  KeyName,
  KeyStatus,
  PrintAnalysis,
  Printer,
  Project,
  ProjectSummary,
  ProviderBalance,
  ProviderId,
  SliceResult,
  SliceSettings,
  CalibrationRun,
  FilamentCalibrationKind,
  MakerKind,
  ModelVersion,
  ParametricPart,
  PartTemplate,
  PriceQuote,
  Spool,
  TexturePattern,
} from './types';

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  website: string;
  capabilities: Capability[];
}

export interface ClaudeModelOption {
  value: string;
  displayName: string;
  description: string;
}

export interface DetectorSetup {
  stage: string;
  fraction: number;
  error?: string;
  done?: boolean;
}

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
  setup?: DetectorSetup;
  model_info: { name: string; file: string; url: string; source: string; bytes: number; sha256: string; license: string };
}

export interface PaintFilament {
  slot: number;
  color: string;
  name: string;
  td?: number;
  tdGuessed?: boolean;
}

export interface TextureOptions {
  pattern: TexturePattern;
  depthMm?: number;
  scaleMm?: number;
  angleDeg?: number;
  invert?: boolean;
  region?: 'all' | 'sides' | 'pins';
  commentIds?: string[];
  radiusMm?: number;
  skipBottom?: boolean;
  skipTop?: boolean;
  image?: string;
}

export interface SystemStatus {
  bambuInstalled: boolean;
  pythonReady: boolean;
  computerUseHelper: boolean;
  accessibility: boolean;
  screenRecording: boolean;
  freecad: boolean;
}

/** Everything the renderer can ask of the main process (exposed as window.forge). */
export interface ForgeAPI {
  settings: {
    get(): Promise<AppSettings>;
    update(patch: Partial<AppSettings>): Promise<AppSettings>;
  };
  keys: {
    status(): Promise<KeyStatus[]>;
    set(name: KeyName, value: string): Promise<KeyStatus[]>;
  };
  projects: {
    list(): Promise<ProjectSummary[]>;
    create(name: string, printerId?: string): Promise<Project>;
    get(id: string): Promise<Project>;
    update(id: string, patch: Partial<Pick<Project, 'name' | 'pinned' | 'printerId' | 'activeVersion'>>): Promise<Project>;
    trash(id: string): Promise<void>;
    /** Delete one model version (its files go to the macOS Trash). */
    deleteVersion(id: string, versionId: string): Promise<Project>;
    reveal(id: string): Promise<void>;
    /** Save the sidebar thumbnail rendered by the viewer for this version (PNG bytes). */
    saveThumb(id: string, versionId: string, png: ArrayBuffer): Promise<void>;
  };
  chat: {
    load(projectId: string): Promise<ChatMessage[]>;
    send(args: { projectId: string; text: string; images?: string[]; commentIds?: string[] }): Promise<{ messageId: string }>;
    stop(projectId: string): Promise<void>;
    /** Approve or decline a cost card; `edited` carries provider/options changed on the card. */
    resolveApproval(
      requestId: string,
      ok: boolean,
      edited?: { provider?: ProviderId; options?: Record<string, unknown> },
    ): Promise<{ ok: boolean; estimate?: CostEstimate }>;
    newSession(projectId: string): Promise<void>;
  };
  inputs: {
    pickImages(projectId: string): Promise<string[]>;
    importPaths(projectId: string, paths: string[]): Promise<string[]>;
    saveBuffer(projectId: string, name: string, data: ArrayBuffer): Promise<string>;
    list(projectId: string): Promise<string[]>;
  };
  models: {
    importDialog(projectId: string): Promise<Project | null>;
    importPath(projectId: string, path: string): Promise<Project>;
    edit(projectId: string, op: string, args: Record<string, unknown>, label: string): Promise<Project>;
    analyze(projectId: string, versionId?: string): Promise<PrintAnalysis>;
    exportDialog(projectId: string, format: ExportFormat): Promise<string | null>;
    /** The project's .3mf files (slices, exports, plates), newest first. */
    list3mf(projectId: string): Promise<ThreeMfFile[]>;
    /** Read a project .3mf for the viewer: a GLB of one plate plus parts, colours and print stats. */
    view3mf(projectId: string, file: string, plate?: number): Promise<ThreeMfView>;
    revealFile(file: string): Promise<void>;
  };
  slicing: {
    printers(): Promise<Printer[]>;
    slice(projectId: string, settings: Partial<SliceSettings>): Promise<SliceResult>;
    last(projectId: string): Promise<SliceResult | null>;
    readSupports(file: string): Promise<ArrayBuffer>;
    openInBambu(projectId: string): Promise<string>;
    /** Open a project file (e.g. a test-print .3mf) in Bambu Studio. */
    openFile(file: string): Promise<void>;
  };
  providers: {
    catalog(): Promise<ProviderInfo[]>;
    estimate(req: GenerationRequest): Promise<{ estimate: CostEstimate; problems: string[] }>;
    balance(id: ProviderId): Promise<ProviderBalance>;
    /** Called only after the user clicked the Generate button that shows the cost. */
    generate(projectId: string, req: GenerationRequest): Promise<void>;
  };
  comments: {
    add(
      projectId: string,
      c: { versionId: string; point: [number, number, number]; normal: [number, number, number]; text: string; shots?: string[] },
    ): Promise<Project>;
    /** Save a pin screenshot (PNG bytes) under the project's shots/pins folder; returns its path. */
    saveShot(projectId: string, name: string, png: ArrayBuffer): Promise<string>;
    update(projectId: string, id: string, patch: { text?: string; resolved?: boolean }): Promise<Project>;
    remove(projectId: string, id: string): Promise<Project>;
  };
  ai: {
    claudeModels(): Promise<ClaudeModelOption[]>;
    openaiModels(): Promise<string[]>;
  };
  readiness: {
    run(projectId: string, opts?: { slice?: boolean; settings?: Partial<SliceSettings> }): Promise<ReadinessReport>;
    fix(projectId: string, action: string, args?: Record<string, unknown>): Promise<string>;
    makePrintable(projectId: string): Promise<{ steps: string[]; report: ReadinessReport }>;
    thickness(projectId: string): Promise<ThicknessResult>;
    readBinary(file: string): Promise<ArrayBuffer>;
    testPrint(projectId: string, zFrom: number, zTo: number): Promise<SliceResult & { bandFile: string }>;
    setProtect(projectId: string, regions: ProtectRegion[]): Promise<Project>;
  };
  assembly: {
    seams(projectId: string, axes?: 'auto' | 'z'): Promise<SeamSuggestion[]>;
    bedSplit(projectId: string): Promise<{ cuts: CutPlane[]; reason: string }>;
    create(projectId: string, cuts: CutPlane[], connector: Partial<ConnectorSpec>, name?: string): Promise<Assembly>;
    remove(projectId: string, id: string): Promise<void>;
    clearance(projectId: string, id: string): Promise<{ pairs: { a: string; b: string; minGapMm: number; intersecting: boolean }[]; ok: boolean }>;
    plates(projectId: string, id: string): Promise<{ projectPath: string; timeText: string; filamentG: number; plates: number; warnings?: string[] }>;
    openPlates(projectId: string, id: string): Promise<void>;
    /** A small two-piece block with the same joint, to check the fit before the big print. */
    testFit(projectId: string, assemblyId?: string): Promise<{ project: Project; versions: ModelVersion[]; note: string }>;
  };
  prints: {
    add(projectId: string, e: { outcome: PrintLogEntry['outcome']; problems: string[]; notes?: string; photoPaths?: string[] }): Promise<PrintLogEntry>;
    remove(projectId: string, id: string): Promise<void>;
    diagnose(projectId: string, id: string): Promise<void>;
  };
  calibration: {
    list(): Promise<Calibration[]>;
    save(c: Omit<Calibration, 'updatedAt'>): Promise<Calibration>;
    makeTest(kind: 'overhang' | 'tolerance' | 'minFeature' | 'bridge'): Promise<{ projectId: string; description: string; howToRead: string }>;
    /** Flow (two passes), pressure advance, temperature or max volumetric speed test for one filament, as its own project. */
    makeFilamentTest(kind: FilamentCalibrationKind, filament: string, params?: Record<string, number>): Promise<{ projectId: string; run: CalibrationRun }>;
    /** Save the result read off the printed test: a block number, a height in mm, or the value itself. */
    finishFilamentTest(projectId: string, pick: { block?: number; heightMm?: number; value?: number }): Promise<{ saved: Calibration; value: number; text: string }>;
  };
  parts: {
    templates(): Promise<PartTemplate[]>;
    /** Build a template or script as a new version; basedOn rebuilds that version's part with changed values. */
    build(
      projectId: string,
      spec: { templateId?: string; code?: string; params?: Record<string, unknown>; name?: string; basedOn?: string },
    ): Promise<{ project: Project; version: ModelVersion; part: ParametricPart; warnings: string[] }>;
  };
  makers: {
    make(projectId: string, kind: MakerKind, params?: Record<string, unknown>, image?: string): Promise<{ project: Project; versions: ModelVersion[]; notes: string[]; warnings: string[] }>;
  };
  texture: {
    apply(projectId: string, opts: TextureOptions): Promise<{ project: Project; version: ModelVersion; result: any }>;
  };
  paint: {
    /** AMS spools as photo-painting filaments (measured TD, or a guess from colour). */
    filaments(): Promise<PaintFilament[]>;
    photo(
      projectId: string,
      opts: { image: string; widthMm?: number; filaments?: PaintFilament[]; layerMm?: number; border?: number; order?: 'auto' | 'given' },
    ): Promise<{ project: Project; version: ModelVersion; result: any }>;
    tdCard(projectId: string): Promise<{ project: Project; version: ModelVersion; howToRead: string }>;
    clearLayers(projectId: string): Promise<Project>;
  };
  scan: {
    pick(): Promise<string[]>;
    run(projectId: string, images: string[], detail?: 'preview' | 'reduced' | 'medium' | 'full'): Promise<{ project: Project; version: ModelVersion; warnings: string[]; seconds: number }>;
    cancel(): Promise<void>;
  };
  seller: {
    quote(projectId: string, opts?: { items?: number }): Promise<{ quote: PriceQuote; basis: string }>;
    listing(projectId: string, opts?: { title?: string; description?: string; items?: number }): Promise<{ dir: string; files: string[] }>;
  };
  inventory: {
    syncAms(): Promise<{ added: number; updated: number; spools: Spool[] }>;
  };
  detector: {
    status(): Promise<DetectorState>;
    /** Shows a native dialog with what will be downloaded; sets up only if the user agrees. */
    setup(): Promise<DetectorState>;
    tryImage(): Promise<{ score: number; detections: { confidence: number; box: number[] }[]; size: number[] } | null>;
    remove(): Promise<DetectorState>;
  };
  supports: {
    optimize(projectId: string, opts?: { allowReorient?: boolean; thorough?: boolean }): Promise<SupportPlan>;
    apply(projectId: string, candidateId?: string): Promise<{ project: Project; slice: SliceResult }>;
    saveManual(projectId: string, faces: ArrayBuffer): Promise<Project>;
    readPaint(projectId: string): Promise<ArrayBuffer | null>;
    suggested(projectId: string): Promise<ArrayBuffer>;
    clear(projectId: string): Promise<Project>;
  };
  /** Breakaway support fins (support-fins), joined to the model instead of slicer supports. */
  fins: {
    generate(projectId: string, options?: Partial<FinsOptions>): Promise<Project>;
    remove(projectId: string): Promise<Project>;
  };
  studio: {
    cutout(projectId: string, image: string, white?: boolean): Promise<string>;
    adaptiveLayers(projectId: string, quality: number): Promise<AdaptiveLayersResult>;
    strength(projectId: string): Promise<StrengthResult>;
    compare(projectId: string, a: string, b: string): Promise<DiffResult>;
    savePaint(projectId: string, faces: ArrayBuffer, slots: FilamentSlot[]): Promise<PaintState>;
    clearPaint(projectId: string): Promise<void>;
    readPaint(projectId: string): Promise<ArrayBuffer | null>;
    addon(projectId: string, kind: AddonKind, params: Record<string, unknown>): Promise<Project>;
    generate(projectId: string, kind: GeneratorKind, params: Record<string, unknown>): Promise<{ project: Project; notes: string[] }>;
    saveRenders(projectId: string, dataUrls: string[]): Promise<string[]>;
    turntable(projectId: string, frames: string[]): Promise<{ mp4: string; gif: string }>;
    assemblyPdf(projectId: string, assemblyId: string): Promise<string>;
    reveal(file: string): Promise<void>;
  };
  printer: {
    /** Start a print of the last sliced project. Main process shows a native confirm dialog first. */
    sendPrint(projectId: string, opts: { plate: number; useAms: boolean; bedLevel: boolean; timelapse: boolean }): Promise<{ ok: boolean; message: string }>;
    camera(projectId: string): Promise<string>;
    phoneStart(projectId: string): Promise<{ url: string; qrSvg: string }>;
    phoneStop(): Promise<void>;
    getConnection(): Promise<PrinterConnection | null>;
    saveConnection(c: PrinterConnection | null): Promise<void>;
    connect(): Promise<PrinterStatus>;
    status(): Promise<PrinterStatus>;
  };
  system: {
    status(): Promise<SystemStatus>;
    openPrivacy(kind: 'accessibility' | 'screen'): Promise<void>;
    /** Ask macOS for Accessibility and Screen Recording (adds Forge to both lists). */
    requestPermissions(): Promise<{ accessibility: boolean; screenRecording: boolean }>;
    fileUrl(absPath: string): string;
  };
  onEvent(cb: (ev: AgentEvent) => void): () => void;
  onPrinterStatus(cb: (s: PrinterStatus) => void): () => void;
  onMonitor(cb: (e: MonitorEvent) => void): () => void;
  onDetector(cb: (e: { kind: 'state'; state: DetectorState } | { kind: 'setup'; setup: DetectorSetup }) => void): () => void;
  onPhoneUpload(cb: (e: { projectId: string; path: string }) => void): () => void;
  onSnapshotRequest(
    cb: (req: {
      id: string;
      projectId: string;
      views: string[];
      showSupports?: boolean;
      showComments?: boolean;
      mode?: string;
      assembly?: string;
      explode?: number;
    }) => void,
  ): () => void;
  sendSnapshot(id: string, dataUrls: string[]): void;
  pathForFile(file: File): string;
}
