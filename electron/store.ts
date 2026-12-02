import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ChatMessage, Comment, ModelVersion, Project, ProjectSummary } from '../shared/types.ts';
import { getSettings } from './settings.ts';

/**
 * Projects live on disk so they can be opened in Bambu Studio or Finder directly:
 *   <projectsDir>/<slug>/project.json   metadata, versions, comments
 *   <projectsDir>/<slug>/chat.json      conversation
 *   <projectsDir>/<slug>/models/        v1.glb, v2.glb ...
 *   <projectsDir>/<slug>/inputs/        uploaded reference images
 *   <projectsDir>/<slug>/slices/        slicer runs
 *   <projectsDir>/<slug>/exports/       exported files
 *   <projectsDir>/<slug>/shots/         screenshots (viewer + computer use)
 */

export const uid = (n = 10) => crypto.randomBytes(n).toString('base64url').slice(0, n);

function root(): string {
  const dir = getSettings().projectsDir;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return s || 'project';
}

const SUBDIRS = ['models', 'inputs', 'slices', 'exports', 'shots', 'work'];

const byId = new Map<string, Project>();

function save(p: Project) {
  p.updatedAt = Date.now();
  fs.writeFileSync(path.join(p.dir, 'project.json'), JSON.stringify(p, null, 2));
  byId.set(p.id, p);
}

/** The sidebar picture of a project: a render of its active version, made by the viewer. */
export function saveThumb(projectId: string, versionId: string, png: Buffer) {
  const p = getProject(projectId);
  if (png.length < 100 || png.length > 4_000_000 || png.subarray(1, 4).toString() !== 'PNG') throw new Error('not a PNG thumbnail');
  fs.writeFileSync(path.join(p.dir, 'thumb.png'), png);
  fs.writeFileSync(path.join(p.dir, 'thumb.json'), JSON.stringify({ versionId, at: Date.now() }));
}

export function listProjects(): ProjectSummary[] {
  const out: ProjectSummary[] = [];
  for (const entry of fs.readdirSync(root(), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root(), entry.name, 'project.json');
    if (!fs.existsSync(file)) continue;
    try {
      const p = JSON.parse(fs.readFileSync(file, 'utf8')) as Project;
      p.dir = path.join(root(), entry.name); // survive folder moves
      byId.set(p.id, p);
      const thumb = path.join(p.dir, 'thumb.png');
      let thumbAt: number | undefined;
      let thumbVersion: string | undefined;
      try {
        thumbAt = fs.statSync(thumb).mtimeMs;
        thumbVersion = JSON.parse(fs.readFileSync(path.join(p.dir, 'thumb.json'), 'utf8')).versionId;
      } catch {
        /* no thumbnail, or one from a provider */
      }
      out.push({
        id: p.id,
        name: p.name,
        updatedAt: p.updatedAt,
        pinned: p.pinned,
        versions: p.versions.length,
        thumbnail: thumbAt ? thumb : undefined,
        thumbVersion,
        thumbAt,
      });
    } catch {
      /* skip unreadable */
    }
  }
  return out.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt);
}

export function getProject(id: string): Project {
  const cached = byId.get(id);
  if (cached) return cached;
  listProjects();
  const p = byId.get(id);
  if (!p) throw new Error(`Project ${id} not found`);
  return p;
}

export function createProject(name: string, printerId?: string): Project {
  let slug = slugify(name);
  let dir = path.join(root(), slug);
  for (let i = 2; fs.existsSync(dir); i++) dir = path.join(root(), `${slug}-${i}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const s of SUBDIRS) fs.mkdirSync(path.join(dir, s), { recursive: true });
  const p: Project = {
    id: uid(),
    name,
    dir,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    printerId: printerId ?? getSettings().defaultPrinterId,
    versions: [],
    comments: [],
  };
  save(p);
  fs.writeFileSync(path.join(dir, 'chat.json'), '[]');
  return p;
}

export function updateProject(id: string, patch: Partial<Project>): Project {
  const p = { ...getProject(id), ...patch, id };
  save(p);
  return p;
}

export function deleteProjectToTrash(id: string): string {
  const p = getProject(id);
  byId.delete(id);
  return p.dir; // caller moves it to the macOS Trash via shell.trashItem
}

export function projectPath(p: Project, ...parts: string[]): string {
  const full = path.join(p.dir, ...parts);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  return full;
}

export function activeVersion(p: Project): ModelVersion | undefined {
  return p.versions.find((v) => v.id === p.activeVersion) ?? p.versions[p.versions.length - 1];
}

export function versionFile(p: Project, v: ModelVersion): string {
  return path.join(p.dir, v.file);
}

/** Version numbers handed out but not registered yet (edits run concurrently). */
const reserved = new Map<string, Set<number>>();

/**
 * Reserve the next version id and its file path. Reservation is atomic (main process is single
 * threaded), so two edits started together can never get the same id and overwrite each other.
 */
export function nextVersionPath(p: Project, ext = 'glb'): { id: string; file: string; abs: string } {
  const taken = reserved.get(p.id) ?? new Set<number>();
  reserved.set(p.id, taken);
  const fresh = byId.get(p.id) ?? p;
  let n = fresh.versions.reduce((m, v) => Math.max(m, Number(v.id.slice(1)) || 0), fresh.maxVersionNo ?? 0) + 1;
  while (taken.has(n) || fs.existsSync(path.join(p.dir, 'models', `v${n}.${ext}`))) n++;
  taken.add(n);
  const id = `v${n}`;
  const file = path.join('models', `${id}.${ext}`);
  return { id, file, abs: path.join(p.dir, file) };
}

export function addVersion(projectId: string, v: ModelVersion): Project {
  const p = getProject(projectId);
  reserved.get(projectId)?.delete(Number(v.id.slice(1)));
  if (p.versions.some((x) => x.id === v.id)) throw new Error(`Version ${v.id} already exists`);
  p.versions.push(v);
  p.activeVersion = v.id;
  save(p);
  return p;
}

/**
 * Remove a model version from the project. Returns the files to move to the Trash (the version's
 * model and its raw provider downloads). Children are re-parented, the active version moves to the
 * parent, and the number is never reused (chat history refers to versions by number).
 */
export function deleteVersion(projectId: string, versionId: string): { project: Project; files: string[] } {
  const p = getProject(projectId);
  const v = p.versions.find((x) => x.id === versionId);
  if (!v) throw new Error(`Version ${versionId} not found`);
  if (p.versions.length <= 1) throw new Error("A project needs at least one version, so the only one can't be deleted.");
  p.versions = p.versions.filter((x) => x.id !== versionId).map((x) => (x.parent === versionId ? { ...x, parent: v.parent } : x));
  if (p.activeVersion === versionId) {
    p.activeVersion = (v.parent && p.versions.some((x) => x.id === v.parent) ? v.parent : p.versions[p.versions.length - 1].id);
  }
  p.maxVersionNo = Math.max(p.maxVersionNo ?? 0, Number(versionId.slice(1)) || 0);
  if (p.readiness) delete p.readiness[versionId];
  if (p.supportPaint?.versionId === versionId) p.supportPaint = undefined;
  if (p.paint?.versionId === versionId) p.paint = undefined;
  save(p);
  const files: string[] = [];
  const main = path.join(p.dir, v.file);
  if (path.resolve(main).startsWith(path.resolve(p.dir) + path.sep) && fs.existsSync(main)) files.push(main);
  const modelsDir = path.join(p.dir, 'models');
  if (fs.existsSync(modelsDir))
    for (const f of fs.readdirSync(modelsDir)) if (f.startsWith(`${versionId}-`)) files.push(path.join(modelsDir, f)); // raw provider downloads
  return { project: p, files };
}

export function addComment(projectId: string, c: Omit<Comment, 'id' | 'n' | 'createdAt'>): Project {
  const p = getProject(projectId);
  const n = p.comments.reduce((m, x) => Math.max(m, x.n), 0) + 1;
  p.comments.push({ ...c, id: uid(), n, createdAt: Date.now() });
  save(p);
  return p;
}

export function updateComment(projectId: string, commentId: string, patch: Partial<Comment>): Project {
  const p = getProject(projectId);
  p.comments = p.comments.map((c) => (c.id === commentId ? { ...c, ...patch, id: c.id } : c));
  save(p);
  return p;
}

export function removeComment(projectId: string, commentId: string): Project {
  const p = getProject(projectId);
  p.comments = p.comments.filter((c) => c.id !== commentId);
  save(p);
  return p;
}

// ---------------------------------------------------------------- chat

export function loadChat(projectId: string): ChatMessage[] {
  const p = getProject(projectId);
  try {
    return JSON.parse(fs.readFileSync(path.join(p.dir, 'chat.json'), 'utf8'));
  } catch {
    return [];
  }
}

export function saveChat(projectId: string, messages: ChatMessage[]) {
  const p = getProject(projectId);
  fs.writeFileSync(path.join(p.dir, 'chat.json'), JSON.stringify(messages, null, 1));
}

/** Copy an outside file (e.g. a dropped image) into the project's inputs folder. */
export function importInput(projectId: string, src: string): string {
  const p = getProject(projectId);
  const base = path.basename(src).replace(/[^\w.\-]+/g, '_');
  let dest = path.join(p.dir, 'inputs', base);
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(p.dir, 'inputs', `${i}-${base}`);
  fs.copyFileSync(src, dest);
  return dest;
}

export function writeInputBuffer(projectId: string, name: string, data: Buffer): string {
  const p = getProject(projectId);
  const base = name.replace(/[^\w.\-]+/g, '_') || 'image.png';
  let dest = path.join(p.dir, 'inputs', base);
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(p.dir, 'inputs', `${i}-${base}`);
  fs.writeFileSync(dest, data);
  return dest;
}

export function isInsideProjects(file: string): boolean {
  const rel = path.relative(root(), path.resolve(file));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}
