import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ThreeMfFile, ThreeMfView } from '../shared/types.ts';
import { getProject } from './store.ts';
import { call } from './worker.ts';

/**
 * The .3mf files a project has produced: slices, exports (including ones the agent wrote with a script)
 * and Assembly Studio plates, newest first. These are what Bambu Studio opens, so the viewer can show
 * them as they really are: placed on the plate, with each part's filament colour.
 */
export function list3mf(projectId: string, limit = 30): ThreeMfFile[] {
  const p = getProject(projectId);
  const found: ThreeMfFile[] = [];
  const add = (file: string, kind: ThreeMfFile['kind'], versionId?: string) => {
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.size < 200) return;
      found.push({ path: file, name: path.basename(file), mtime: st.mtimeMs, size: st.size, kind, versionId });
    } catch {
      /* vanished while listing */
    }
  };
  const ls = (dir: string) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const versionIn = (name: string) => /(?:^|[-_])(v\d+)(?:[-_.]|$)/i.exec(name)?.[1]?.toLowerCase();

  for (const e of ls(path.join(p.dir, 'exports'))) {
    if (e.isFile() && /\.3mf$/i.test(e.name)) add(path.join(p.dir, 'exports', e.name), 'export', versionIn(e.name));
  }
  for (const d of ls(path.join(p.dir, 'slices'))) {
    if (!d.isDirectory()) continue;
    const dir = path.join(p.dir, 'slices', d.name);
    const files = ls(dir).filter((e) => e.isFile() && /\.3mf$/i.test(e.name) && e.name !== 'in.3mf');
    const plain = new Set(files.map((e) => e.name.toLowerCase()));
    for (const e of files) {
      // a .gcode.3mf made for the printer duplicates the project next to it
      if (/\.gcode\.3mf$/i.test(e.name) && plain.has(e.name.toLowerCase().replace(/\.gcode\.3mf$/, '.3mf'))) continue;
      add(path.join(dir, e.name), /\.gcode\.3mf$/i.test(e.name) ? 'print' : 'slice', versionIn(d.name));
    }
  }
  for (const a of ls(path.join(p.dir, 'assemblies'))) {
    if (!a.isDirectory()) continue;
    for (const run of ls(path.join(p.dir, 'assemblies', a.name))) {
      if (!run.isDirectory()) continue;
      const dir = path.join(p.dir, 'assemblies', a.name, run.name);
      for (const e of ls(dir)) if (e.isFile() && /\.3mf$/i.test(e.name) && e.name !== 'in.3mf') add(path.join(dir, e.name), 'plates');
    }
  }
  return found.sort((x, y) => y.mtime - x.mtime).slice(0, limit);
}

/** Convert a project .3mf into a viewer GLB (cached by path, size and time) plus its summary. */
export async function view3mf(projectId: string, file: string, plate = 0): Promise<ThreeMfView> {
  const p = getProject(projectId);
  const abs = path.resolve(file);
  const rel = path.relative(p.dir, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !/\.3mf$/i.test(abs)) throw new Error('Only .3mf files inside this project can be shown.');
  const st = fs.statSync(abs);
  const key = crypto.createHash('sha1').update(`v2|${abs}|${st.size}|${st.mtimeMs}|${plate}`).digest('hex').slice(0, 16);
  const cacheDir = path.join(p.dir, 'work', '3mf-view');
  const glb = path.join(cacheDir, `${key}.glb`);
  const meta = path.join(cacheDir, `${key}.json`);
  const stamp = (v: ThreeMfView) => ({ ...v, path: abs, name: path.basename(abs), mtime: st.mtimeMs });
  if (fs.existsSync(glb) && fs.existsSync(meta)) {
    try {
      return stamp(JSON.parse(fs.readFileSync(meta, 'utf8')));
    } catch {
      /* rebuild */
    }
  }
  fs.mkdirSync(cacheDir, { recursive: true });
  const res = await call<ThreeMfView>('view3mf', { in: abs, out: glb, plate }, 5 * 60_000);
  fs.writeFileSync(meta, JSON.stringify(res));
  prune(cacheDir, 8);
  return stamp(res);
}

function prune(dir: string, keep: number) {
  try {
    const glbs = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.glb'))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of glbs.slice(keep)) {
      fs.rmSync(path.join(dir, f), { force: true });
      fs.rmSync(path.join(dir, f.replace(/\.glb$/, '.json')), { force: true });
    }
  } catch {
    /* best effort */
  }
}
