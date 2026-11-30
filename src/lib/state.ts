import { useSyncExternalStore } from 'react';
import type { ForgeAPI, ProviderInfo } from '../../shared/api';
import type {
  FilamentSlot,
  MonitorEvent,
  CutPlane,
  PrinterStatus,
  Vec3,
  AgentEvent,
  AppSettings,
  ChatMessage,
  KeyStatus,
  Printer,
  Project,
  ProjectSummary,
  SliceResult,
} from '../../shared/types';

declare global {
  interface Window {
    forge: ForgeAPI;
  }
}
export const api = (): ForgeAPI => window.forge;

export type ViewMode = 'standard' | 'clay' | 'wireframe' | 'normals' | 'xray' | 'thickness' | 'overhang' | 'layers' | 'diff';
export type ToolPanel =
  | null
  | 'scale'
  | 'rotate'
  | 'layflat'
  | 'cut'
  | 'symmetrize'
  | 'repair'
  | 'hollow'
  | 'smooth'
  | 'slice'
  | 'analyze'
  | 'readiness'
  | 'assembly'
  | 'prints'
  | 'create'
  | 'paint'
  | 'media'
  | 'supports';

export interface State {
  settings: AppSettings | null;
  keys: KeyStatus[];
  projects: ProjectSummary[];
  projectId: string | null;
  project: Project | null;
  messages: ChatMessage[];
  busy: Record<string, string | null>;
  /** The AI is working on a turn in this project (independent of operation labels). */
  agentRunning: Record<string, boolean>;
  providers: ProviderInfo[];
  printers: Printer[];
  lastSlice: Record<string, SliceResult | null>;
  viewMode: ViewMode;
  showSupports: boolean;
  showBed: boolean;
  annotating: boolean;
  toolPanel: ToolPanel;
  settingsOpen: false | 'keys' | 'ai' | 'printer' | 'filament' | 'general';
  generateOpen: boolean;
  sidebarCollapsed: boolean;
  pendingPins: string[]; // comment ids queued for the next message
  toasts: { id: number; text: string; kind?: 'error' }[];
  lightbox: string | null;
  /** Click-to-protect mode (surfaces supports must avoid). */
  protecting: boolean;
  protectRadius: number;
  /** Assembly shown in the viewer instead of the model. */
  assemblyView: { id: string; explode: number } | null;
  /** Planned cuts previewed in the viewer (Assembly Studio). */
  cutPreview: { planes: CutPlane[]; highlight: number };
  layerMax: number | null;
  printer: PrinterStatus | null;
  focus: Vec3 | null; // fly the camera to a problem spot
  /** Compare overlay: diff of the active version against this version id. */
  compareWith: string | null;
  monitor: MonitorEvent | null;
  phone: { url: string; qrSvg: string } | null;
  paintUI: { slot: number; tool: 'brush' | 'fill'; radius: number; angle: number; slots: FilamentSlot[] };
  /** Manual support painting: value 1 = enforce, 2 = block, 0 = erase. */
  supportUI: { value: 0 | 1 | 2; tool: 'brush' | 'fill'; radius: number; angle: number; manual: boolean };
}

let state: State = {
  settings: null,
  keys: [],
  projects: [],
  projectId: null,
  project: null,
  messages: [],
  busy: {},
  agentRunning: {},
  providers: [],
  printers: [],
  lastSlice: {},
  viewMode: 'standard',
  showSupports: true,
  showBed: true,
  annotating: false,
  toolPanel: null,
  settingsOpen: false,
  generateOpen: false,
  sidebarCollapsed: false,
  pendingPins: [],
  toasts: [],
  lightbox: null,
  protecting: false,
  protectRadius: 10,
  assemblyView: null,
  cutPreview: { planes: [], highlight: -1 },
  layerMax: null,
  printer: null,
  focus: null,
  compareWith: null,
  monitor: null,
  phone: null,
  supportUI: { value: 1, tool: 'brush', radius: 4, angle: 30, manual: false },
  paintUI: {
    slot: 1,
    tool: 'brush',
    radius: 4,
    angle: 30,
    slots: [
      { slot: 1, name: 'Bambu PLA Basic', color: '#f2efe8' },
      { slot: 2, name: 'Bambu PLA Basic', color: '#1f1f1f' },
    ],
  },
};

const subs = new Set<() => void>();
export function getState() {
  return state;
}
export function setState(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  subs.forEach((f) => f());
}
export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    () => sel(state),
  );
}

/**
 * Panel memory: state that must survive closing a panel or switching projects (the open tab, form
 * values, results, and "working…" status of a job still running in the background). Stored per
 * project (and per model version with perVersion), outside React, so a remounted panel picks up
 * exactly where it was. A setter keeps writing to the project it was created for, so a job that
 * finishes after the user switched away still lands in the right place.
 */
const panelMem = new Map<string, unknown>();
const panelSubs = new Set<() => void>();
function panelKey(key: string, perVersion?: boolean) {
  const p = state.project;
  return `${state.projectId ?? '-'}${perVersion ? `@${p?.activeVersion ?? '-'}` : ''}::${key}`;
}
export function usePanelState<T>(key: string, init: T | (() => T), opts: { perVersion?: boolean } = {}): [T, (v: T | ((prev: T) => T)) => void] {
  const k = useStore(() => panelKey(key, opts.perVersion));
  const value = useSyncExternalStore(
    (cb) => {
      panelSubs.add(cb);
      return () => panelSubs.delete(cb);
    },
    () => {
      if (!panelMem.has(k)) panelMem.set(k, typeof init === 'function' ? (init as () => T)() : init);
      return panelMem.get(k) as T;
    },
  );
  const set = (v: T | ((prev: T) => T)) => {
    const prev = (panelMem.has(k) ? panelMem.get(k) : value) as T;
    panelMem.set(k, typeof v === 'function' ? (v as (p: T) => T)(prev) : v);
    panelSubs.forEach((f) => f());
  };
  return [value, set];
}

let toastId = 0;
export function toast(text: string, kind?: 'error') {
  const id = ++toastId;
  setState((s) => ({ toasts: [...s.toasts, { id, text, kind }] }));
  setTimeout(() => setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), kind === 'error' ? 7000 : 3500);
}

export async function guard<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e: any) {
    toast(String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error');
    return undefined;
  }
}

// ---------------------------------------------------------------- actions

export async function boot() {
  const [settings, keys, projects, providers, printers] = await Promise.all([
    api().settings.get(),
    api().keys.status(),
    api().projects.list(),
    api().providers.catalog(),
    api().slicing.printers(),
  ]);
  setState({ settings, keys, projects, providers, printers });
  api().onEvent(onEvent);
  api().onPrinterStatus((printer) => setState({ printer }));
  api().onMonitor((m) => {
    setState({ monitor: m });
    if (m.verdict === 'failure' || m.verdict === 'warning') toast(`Print monitor: ${m.detail}`, m.verdict === 'failure' ? 'error' : undefined);
  });
  api().onPhoneUpload(async (e) => {
    toast('Photo received from your phone');
    if (e.projectId === getState().projectId) setState({ generateOpen: true });
  });
  // connect to the printer quietly if it was set up before
  api()
    .printer.getConnection()
    .then((c) => (c ? api().printer.connect().then((printer) => setState({ printer })) : null))
    .catch(() => {});
  const last = localStorageGet('forge.lastProject');
  const start = projects.find((p) => p.id === last) ?? projects[0];
  if (start) await openProject(start.id);
}

function localStorageGet(k: string) {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function localStorageSet(k: string, v: string) {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* ignore */
  }
}

export async function refreshProjects() {
  setState({ projects: await api().projects.list() });
}

export async function openProject(id: string) {
  const [project, messages, slice] = await Promise.all([api().projects.get(id), api().chat.load(id), api().slicing.last(id)]);
  localStorageSet('forge.lastProject', id);
  setState((s) => ({
    projectId: id,
    project,
    messages,
    pendingPins: [],
    annotating: false,
    protecting: false,
    compareWith: null,
    viewMode: s.viewMode === 'diff' || s.viewMode === 'layers' ? 'standard' : s.viewMode,
    assemblyView: null,
    cutPreview: { planes: [], highlight: -1 },
    layerMax: null,
    toolPanel: null,
    lastSlice: { ...s.lastSlice, [id]: slice },
  }));
}

export async function newProject(name = 'Untitled project') {
  const p = await api().projects.create(name, getState().settings?.defaultPrinterId);
  await refreshProjects();
  await openProject(p.id);
  return p;
}

export async function ensureProject(nameHint?: string): Promise<Project> {
  const s = getState();
  if (s.project) return s.project;
  return newProject(nameHint || 'Untitled project');
}

function onEvent(ev: AgentEvent) {
  const s = getState();
  if (ev.type === 'project-updated') {
    if (ev.project.id === s.projectId) {
      const versionChanged = s.project?.activeVersion !== ev.project.activeVersion;
      setState({ project: ev.project });
      if (versionChanged) refreshSlice(ev.project.id);
    }
    refreshProjects();
    return;
  }
  if (ev.type === 'agent') {
    setState({ agentRunning: { ...s.agentRunning, [ev.projectId]: ev.running }, busy: ev.running ? s.busy : { ...s.busy, [ev.projectId]: null } });
    return;
  }
  if (ev.type === 'busy') {
    // an operation finishing mid-turn must not hide that the AI is still working
    const label = ev.busy ? ev.label ?? 'Working…' : s.agentRunning[ev.projectId] ? 'Thinking…' : null;
    setState({ busy: { ...s.busy, [ev.projectId]: label } });
    return;
  }
  if (ev.type === 'error') {
    toast(ev.message, 'error');
    return;
  }
  if (ev.projectId !== s.projectId) return;
  if (ev.type === 'message-start') {
    setState({ messages: [...s.messages.filter((m) => m.id !== ev.message.id), ev.message] });
  } else if (ev.type === 'text-delta') {
    setState({
      messages: s.messages.map((m) => {
        if (m.id !== ev.messageId) return m;
        const parts = [...m.parts];
        const last = parts[parts.length - 1];
        if (last && last.type === 'text') parts[parts.length - 1] = { ...last, text: last.text + ev.text };
        else parts.push({ type: 'text', text: ev.text });
        return { ...m, parts };
      }),
    });
  } else if (ev.type === 'part') {
    setState({ messages: s.messages.map((m) => (m.id === ev.messageId ? { ...m, parts: [...m.parts, ev.part] } : m)) });
    if (ev.part.type === 'slice' && !(ev.part as any).result?.testBand)
      setState((st) => ({ lastSlice: { ...st.lastSlice, [ev.projectId]: (ev.part as any).result } }));
  } else if (ev.type === 'part-update') {
    setState({
      messages: s.messages.map((m) => {
        if (m.id !== ev.messageId) return m;
        const parts = [...m.parts];
        parts[ev.partIndex] = ev.part;
        return { ...m, parts };
      }),
    });
  } else if (ev.type === 'done') {
    refreshProjects();
  }
}

export async function sendMessage(text: string, images: string[]) {
  const s = getState();
  const project = await ensureProject(text.slice(0, 40) || 'Untitled project');
  const pins = s.pendingPins;
  setState({ pendingPins: [] });
  await guard(() => api().chat.send({ projectId: project.id, text, images, commentIds: pins }));
}

/** Supports shown in the viewer belong to the active version's last slice only. */
export async function refreshSlice(projectId: string) {
  const r = await api().slicing.last(projectId);
  setState((s) => ({ lastSlice: { ...s.lastSlice, [projectId]: r } }));
}

export async function setActiveVersion(versionId: string) {
  const s = getState();
  if (!s.projectId) return;
  const project = await api().projects.update(s.projectId, { activeVersion: versionId });
  setState({ project });
  refreshSlice(project.id);
}

export async function editModel(op: string, args: Record<string, unknown>, label: string) {
  const s = getState();
  if (!s.projectId) return;
  const project = await guard(() => api().models.edit(s.projectId!, op, args, label));
  if (project) {
    setState({ project });
    refreshSlice(project.id);
    toast(`${label} → ${project.activeVersion}`);
  }
}
