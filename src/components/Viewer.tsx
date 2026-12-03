import { useEffect, useRef, useState } from 'react';
import { ForgeScene } from '../lib/scene';
import { api, editModel, getState, guard, refreshProjects, refreshSlice, setActiveVersion, setState, show3mf, showModel, toast, useStore, type ViewMode } from '../lib/state';
import { ago } from '../lib/time';
import type { Assembly, Comment, ThreeMfFile, ThreeMfView } from '../../shared/types';
import { Icon } from './Icon';
import { ToolPanel } from './ToolPanel';
import { setScene } from '../lib/sceneRef';

const MODES: { id: ViewMode; label: string }[] = [
  { id: 'standard', label: 'Standard' },
  { id: 'clay', label: 'Clay' },
  { id: 'wireframe', label: 'Wireframe' },
  { id: 'normals', label: 'Normals' },
  { id: 'xray', label: 'X-ray' },
  { id: 'thickness', label: 'Wall thickness' },
  { id: 'overhang', label: 'Overhangs' },
  { id: 'layers', label: 'Sliced layers' },
  { id: 'diff', label: 'Compare versions' },
];

const useStoreSnapshot = () => getState();
const nozzleOf = (printerId?: string) => Number(/(\d+(?:\.\d+)?) nozzle/.exec(printerId ?? '')?.[1] ?? 0.4);
function partsFor(dir: string, a: Assembly) {
  return a.parts
    .filter((p) => p.kind === 'part')
    .map((p) => ({ url: api().system.fileUrl(`${dir}/${p.assembledFile}`), explode: p.explode }));
}

const KIND_LABEL: Record<ThreeMfFile['kind'], string> = { export: 'Export', slice: 'Slice', print: 'Print file', plates: 'Plates' };

/** What the shown .3mf contains, as Bambu Studio will open it. */
function ThreeMfCard(props: {
  view: ThreeMfView;
  file?: ThreeMfFile;
  following: boolean;
  activeVersion?: { id: string; createdAt: number };
  versions: string[];
  onPlate: (n: number) => void;
  onClose: () => void;
}) {
  const { view: v, file, activeVersion } = props;
  const plate = v.plates.find((p) => p.index === v.plate);
  const at = file?.mtime ?? v.mtime;
  const from = file?.versionId && props.versions.includes(file.versionId) ? file.versionId : null;
  const older = activeVersion && at < activeVersion.createdAt && from !== activeVersion.id;
  const idx = v.plates.findIndex((p) => p.index === v.plate);
  // one row per filament, with the parts printed in it
  const byFilament = new Map<number, { color: string; filament?: string | null; parts: string[] }>();
  for (const p of v.parts) {
    const e = byFilament.get(p.extruder) ?? { color: p.color, filament: p.filament, parts: [] };
    e.parts.push(p.name + (p.painted ? ' (painted)' : ''));
    byFilament.set(p.extruder, e);
  }
  const grams = (ext: number) => plate?.filaments.find((f) => f.id === ext)?.usedG;
  return (
    <div className="float glass statsbox tmf-card">
      <div className="tmf-head">
        <span className="kind-chip">{file ? KIND_LABEL[file.kind] : '3MF'}</span>
        <span className="tmf-name" title={v.path}>
          {v.name}
        </span>
        <button className="tb-btn tmf-x" title="Back to the model" onClick={props.onClose}>
          <Icon name="x" size={13} />
        </button>
      </div>
      <div className="tmf-sub">
        {ago(at)}
        {from ? ` · made from ${from}` : ''}
        {props.following ? ' · newest' : ''}
      </div>
      {older && <div className="tmf-warn">Older than the model you're editing ({activeVersion!.id}). Re-export to include later changes.</div>}
      {v.plates.length > 1 && (
        <div className="r">
          <span className="k">Plate</span>
          <span className="v tmf-plates">
            <button className="tb-btn" disabled={idx <= 0} onClick={() => props.onPlate(v.plates[idx - 1].index)}>
              ‹
            </button>
            {v.plate} of {v.plates.length}
            <button className="tb-btn" disabled={idx >= v.plates.length - 1} onClick={() => props.onPlate(v.plates[idx + 1].index)}>
              ›
            </button>
          </span>
        </div>
      )}
      <div className="tmf-fils">
        {[...byFilament.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([ext, f]) => (
            <div key={ext} className="tmf-fil" title={f.filament ?? undefined}>
              <span className="sw" style={{ background: f.color }} />
              <span className="tmf-parts">{f.parts.join(', ')}</span>
              <span className="k">
                {ext}
                {grams(ext) !== undefined ? ` · ${grams(ext)!.toFixed(1)} g` : ''}
              </span>
            </div>
          ))}
      </div>
      <div className="r">
        <span className="k">Size</span>
        <span className="v">{v.extents.map((x) => x.toFixed(1)).join(' × ')} mm</span>
      </div>
      <div className="r">
        <span className="k">Print</span>
        <span className="v">{v.sliced && plate?.timeText ? `${plate.timeText} · ${plate.weightG?.toFixed(1) ?? '?'} g${plate.supportUsed ? ' · supports' : ''}` : 'not sliced yet'}</span>
      </div>
      {v.plateType && (
        <div className="r">
          <span className="k">Plate type</span>
          <span className="v">{v.plateType}</span>
        </div>
      )}
      <div className="r">
        <span className="k">Faces</span>
        <span className="v">{v.faces.toLocaleString()}</span>
      </div>
      <div className="row" style={{ marginTop: 8, gap: 6 }}>
        <button className="btn sm" onClick={() => guard(() => api().slicing.openFile(v.path))}>
          <Icon name="open" size={13} /> Open in Bambu Studio
        </button>
        <button className="btn sm ghost" title="Show in Finder" onClick={() => guard(() => api().models.revealFile(v.path))}>
          <Icon name="folder" size={13} />
        </button>
      </div>
    </div>
  );
}

const FEATURE_NAMES =['Outer wall', 'Inner wall', 'Overhang wall', 'Sparse infill', 'Solid infill', 'Top', 'Bottom', 'Support', 'Support interface', 'Bridge', 'Other'];
const hex = (n: number) => `#${n.toString(16).padStart(6, '0')}`;

function useDark() {
  const [dark, setDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const m = matchMedia('(prefers-color-scheme: dark)');
    const f = () => setDark(m.matches);
    m.addEventListener('change', f);
    return () => m.removeEventListener('change', f);
  }, []);
  return dark;
}

export function Viewer() {
  const host = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<ForgeScene | null>(null);
  const project = useStore((s) => s.project);
  const printers = useStore((s) => s.printers);
  const viewMode = useStore((s) => s.viewMode);
  const showSupports = useStore((s) => s.showSupports);
  const showBed = useStore((s) => s.showBed);
  const annotating = useStore((s) => s.annotating);
  const toolPanel = useStore((s) => s.toolPanel);
  const busy = useStore((s) => (s.projectId ? s.busy[s.projectId] : null));
  const slice = useStore((s) => (s.projectId ? s.lastSlice[s.projectId] : null));
  const protecting = useStore((s) => s.protecting);
  const protectRadius = useStore((s) => s.protectRadius);
  const assemblyView = useStore((s) => s.assemblyView);
  const cutPreview = useStore((s) => s.cutPreview);
  const layerMax = useStore((s) => s.layerMax);
  const printerStatus = useStore((s) => s.printer);
  const focus = useStore((s) => s.focus);
  const [layers, setLayers] = useState<number[]>([]);
  // `${projectId}:${versionId}` of the model the scene has finished loading (heat maps key on this)
  const [loadedKey, setLoadedKey] = useState('');
  const dark = useDark();
  const [pinScreen, setPinScreen] = useState<Record<string, { x: number; y: number; visible: boolean; occluded: boolean }>>({});
  const [draft, setDraft] = useState<{ point: [number, number, number]; normal: [number, number, number]; x: number; y: number } | null>(null);
  const [measuring, setMeasuring] = useState(false);
  const [measurePts, setMeasurePts] = useState<[number, number, number][]>([]);
  const [realLen, setRealLen] = useState('');
  useEffect(() => {
    sceneRef.current?.setMeasure(measuring ? measurePts : []);
  }, [measuring, measurePts]);
  const measureKey = useStore((s) => s.project?.activeVersion);
  useEffect(() => {
    setMeasurePts([]);
  }, [measureKey]);
  const [openPin, setOpenPin] = useState<string | null>(null);
  const [menu, setMenu] = useState<null | 'recent' | 'more' | 'export' | '3mf'>(null);
  const files3mf = useStore((s) => (s.projectId ? s.files3mf[s.projectId] : undefined)) ?? [];
  const source = useStore((s) => (s.projectId ? s.viewSource[s.projectId] : undefined)) ?? { kind: 'model' as const };
  // the .3mf on screen (path null = follow the newest one)
  const target3mf = source.kind === '3mf' ? source.path ?? files3mf[0]?.path ?? null : null;
  const plate3mf = source.kind === '3mf' ? source.plate ?? 0 : 0;
  const [view3mf, setView3mf] = useState<ThreeMfView | null>(null);
  const showing3mf = !!target3mf;
  const [loading, setLoading] = useState(false);
  const lastFitKey = useRef<string>('');
  const painting = useRef(false);
  const supportsManual = useStore((st) => st.supportUI.manual);
  const isPainting = toolPanel === 'paint' || (toolPanel === 'supports' && supportsManual);
  // the active brush: AMS colour slot (0-based) or support value (0 erase, 1 enforce, 2 block)
  const brush = () => {
    const st = getState();
    if (st.toolPanel === 'supports') return { tool: st.supportUI.tool, radius: st.supportUI.radius, angle: st.supportUI.angle, value: st.supportUI.value };
    return { tool: st.paintUI.tool, radius: st.paintUI.radius, angle: st.paintUI.angle, value: st.paintUI.slot - 1 };
  };
  const spaceDown = useRef(false);
  useEffect(() => {
    const d = (e: KeyboardEvent) => e.code === 'Space' && (spaceDown.current = true);
    const u = (e: KeyboardEvent) => e.code === 'Space' && (spaceDown.current = false);
    window.addEventListener('keydown', d);
    window.addEventListener('keyup', u);
    return () => {
      window.removeEventListener('keydown', d);
      window.removeEventListener('keyup', u);
    };
  }, []);

  const version = project?.versions.find((v) => v.id === project.activeVersion) ?? project?.versions[project.versions.length - 1];
  const printer = printers.find((p) => p.id === project?.printerId) ?? printers[0];
  const comments = (project?.comments ?? []).filter((c) => !c.resolved || openPin === c.id);
  const shownComments = showing3mf ? [] : comments;
  const readiness = version ? project?.readiness?.[version.id] : undefined;
  const readinessScore = readiness?.score;
  const readinessColor = readiness ? (readiness.verdict === 'ready' ? 'var(--good)' : readiness.verdict === 'review' ? 'var(--warn)' : 'var(--bad)') : undefined;

  useEffect(() => {
    const s = new ForgeScene(host.current!);
    sceneRef.current = s;
    (window as any).__forgeScene = s;
    setScene(s);
    const off = api().onSnapshotRequest(async (req) => {
      // the agent can ask for heat maps, sliced layers or an exploded assembly; restore the user's view afterwards
      const { getState } = await import('../lib/state');
      const st = getState();
      // only render the project that asked; another one may be open now
      if (req.projectId !== st.projectId || !st.project?.versions.length) {
        api().sendSnapshot(req.id, []);
        return;
      }
      const prevMode = st.viewMode;
      const prevAssembly = st.assemblyView;
      try {
        if (req.mode === 'thickness' && !s.hasThickness() && st.projectId) {
          const t = await api().readiness.thickness(st.projectId);
          s.setThickness(new Float32Array(await api().readiness.readBinary(t.binPath)), nozzleOf(st.project?.printerId));
        }
        if (req.mode === 'layers' && st.projectId) {
          const sl = st.lastSlice[st.projectId];
          if (sl?.report?.toolpathsPath) s.setToolpaths(new Float32Array(await api().readiness.readBinary(sl.report.toolpathsPath)));
        }
        if (req.assembly && st.project) {
          const a = st.project.assemblies?.find((x) => x.id === req.assembly);
          if (a) await s.showAssembly(partsFor(st.project.dir, a), req.explode ?? 0.6);
        }
        if (req.mode) s.applyMode(req.mode as ViewMode);
        const urls = s.snapshot(req.views, 1024, 768, { supports: req.showSupports, pins: req.showComments });
        api().sendSnapshot(req.id, urls);
      } catch {
        api().sendSnapshot(req.id, s.snapshot(req.views, 1024, 768, { pins: req.showComments }));
      } finally {
        if (req.mode) s.applyMode(prevMode);
        if (req.assembly) {
          // put back whatever the user was looking at
          const a = prevAssembly && getState().project?.assemblies?.find((x) => x.id === prevAssembly.id);
          await s.showAssembly(a ? partsFor(getState().project!.dir, a) : null, prevAssembly?.explode ?? 0);
        }
      }
    });
    return () => {
      off();
      s.dispose();
    };
  }, []);

  useEffect(() => sceneRef.current?.setDark(dark), [dark]);
  useEffect(() => {
    const bed = showing3mf && view3mf ? view3mf.bed : printer?.bed;
    if (bed) sceneRef.current?.setBed(bed, showBed);
  }, [printer?.id, showBed, dark, showing3mf ? view3mf?.bed.join() : '']);
  useEffect(() => sceneRef.current?.applyMode(viewMode), [viewMode]);

  // wall-thickness heat map: computed by the mesh engine on demand
  useEffect(() => {
    const s = sceneRef.current;
    if (!s || viewMode !== 'thickness' || !project || !version || loadedKey !== `${project.id}:${version.id}` || s.hasThickness()) return;
    let alive = true;
    setState({ busy: { ...(useStoreSnapshot().busy), [project.id]: 'Measuring wall thickness…' } });
    api()
      .readiness.thickness(project.id)
      .then(async (t) => {
        const buf = await api().readiness.readBinary(t.binPath);
        if (!alive) return;
        s.setThickness(new Float32Array(buf), nozzleOf(project.printerId));
        toast(`Thinnest wall ${t.minMm.toFixed(2)} mm · ${t.thinPct.toFixed(1)}% under ${(2 * nozzleOf(project.printerId)).toFixed(1)} mm`);
      })
      .catch((e) => toast(`Thickness map failed: ${e.message}`, 'error'))
      .finally(() => setState({ busy: { ...(useStoreSnapshot().busy), [project.id]: null } }));
    return () => {
      alive = false;
    };
  }, [viewMode, loadedKey]);

  // sliced toolpaths for the layer preview
  const toolpathsPath = slice?.report?.toolpathsPath;
  useEffect(() => {
    const s = sceneRef.current;
    if (!s) return;
    if (!toolpathsPath) {
      s.setToolpaths(null);
      setLayers([]);
      return;
    }
    api()
      .readiness.readBinary(toolpathsPath)
      .then((buf) => {
        s.setToolpaths(new Float32Array(buf));
        const zs = s.layerHeights();
        setLayers(zs);
        setState({ layerMax: zs[zs.length - 1] ?? null });
        s.applyMode(useStoreSnapshot().viewMode);
      })
      .catch(() => s.setToolpaths(null));
  }, [toolpathsPath]);
  useEffect(() => {
    sceneRef.current?.setLayerMax(layerMax ?? 1e6);
  }, [layerMax]);

  // protected surfaces of the version in the viewer
  const protect = (project?.protect ?? []).filter((r) => (r.versionId ?? version?.id) === version?.id);
  useEffect(() => sceneRef.current?.setProtect(protect), [JSON.stringify(protect.map((r) => [r.id, r.point, r.radiusMm]))]);

  // planned cut planes
  useEffect(() => sceneRef.current?.setCutPlanes(cutPreview.planes, cutPreview.highlight), [JSON.stringify(cutPreview)]);

  // assembly view
  const asmKey = assemblyView ? `${assemblyView.id}` : '';
  useEffect(() => {
    const s = sceneRef.current;
    if (!s || !project) return;
    const a = project.assemblies?.find((x) => x.id === assemblyView?.id);
    s.showAssembly(a ? partsFor(project.dir, a) : null, assemblyView?.explode ?? 0).catch((e) => toast(`Could not show parts: ${e.message}`, 'error'));
  }, [asmKey, project?.assemblies?.length]);
  useEffect(() => {
    if (assemblyView) sceneRef.current?.setExplode(assemblyView.explode);
  }, [assemblyView?.explode]);

  // compare overlay: distance of the shown version to another version
  const compareWith = useStore((st) => st.compareWith);
  useEffect(() => {
    const s = sceneRef.current;
    if (!s || !project || !version || !compareWith || compareWith === version.id || loadedKey !== `${project.id}:${version.id}`) return;
    api()
      .studio.compare(project.id, compareWith, version.id)
      .then(async (d) => {
        s.setDiff(new Float32Array(await api().readiness.readBinary(d.binPath)), Math.max(0.2, Math.min(d.maxMm, 3)));
        setState({ viewMode: 'diff' });
        toast(`${version.id} vs ${compareWith}: max ${d.maxMm.toFixed(2)} mm, ${d.changedAreaPct.toFixed(0)}% of the surface changed, volume ${d.volumeChangeCm3 >= 0 ? '+' : ''}${d.volumeChangeCm3.toFixed(1)} cm³`);
      })
      .catch((e) => toast(`Compare failed: ${e.message}`, 'error'));
  }, [compareWith, loadedKey]);

  // fly to a problem spot picked in the readiness panel
  useEffect(() => {
    if (focus) {
      sceneRef.current?.flyTo(focus);
      setState({ focus: null });
    }
  }, [focus]);

  // 3D pin markers for the images the AI looks at (open pins on the version in the viewer)
  const pinKey = (project?.comments ?? []).map((c) => `${c.id}:${c.n}:${c.resolved ? 1 : 0}:${c.versionId}`).join('|') + version?.id;
  useEffect(() => {
    sceneRef.current?.setPins(showing3mf ? [] : (project?.comments ?? []).filter((c) => !c.resolved));
  }, [pinKey, showing3mf]);

  // sidebar thumbnail: a clean render of the active version, made once per version
  const makeThumb = async (pid: string, vid: string) => {
    const st = getState();
    const summary = st.projects.find((p) => p.id === pid);
    if (!summary || summary.thumbVersion === vid) return;
    if (st.viewMode !== 'standard' && st.viewMode !== 'clay') return; // heat maps would end up in the picture
    await new Promise((r) => setTimeout(r, 300)); // not requestAnimationFrame: it never fires while the window is hidden
    const s = sceneRef.current;
    if (!s || !s.hasModel() || getState().projectId !== pid) return;
    try {
      const [url] = s.studioShots(['iso'], 192);
      await api().projects.saveThumb(pid, vid, await (await fetch(url)).arrayBuffer());
      refreshProjects();
    } catch {
      /* cosmetic only */
    }
  };

  // load the active version, or the .3mf being shown
  const fileMtime = files3mf.find((f) => f.path === target3mf)?.mtime;
  useEffect(() => {
    const s = sceneRef.current;
    if (!s) return;
    let alive = true;
    if (project && target3mf) {
      const fitKey = `${project.id}:3mf:${target3mf}`;
      setLoading(true);
      api()
        .models.view3mf(project.id, target3mf, plate3mf)
        .then(async (v) => {
          if (!alive) return;
          await s.loadModel(api().system.fileUrl(v.glbPath), lastFitKey.current !== fitKey);
          if (!alive) return;
          lastFitKey.current = fitKey;
          setLoadedKey(`3mf:${v.path}:${v.plate}`);
          setView3mf(v);
        })
        .catch((e) => {
          if (!alive) return;
          toast(`Could not show ${target3mf.split('/').pop()}: ${e.message}`, 'error');
          showModel(project.id);
        })
        .finally(() => alive && setLoading(false));
      return () => {
        alive = false;
      };
    }
    setView3mf(null);
    if (!project || !version) {
      s.loadModel(null, false);
      return;
    }
    const url = api().system.fileUrl(`${project.dir}/${version.file}`);
    const fitKey = project.id;
    setLoading(true);
    s.loadModel(url, lastFitKey.current !== fitKey)
      .then(() => {
        if (!alive) return;
        lastFitKey.current = fitKey;
        setLoadedKey(`${project.id}:${version.id}`);
        makeThumb(project.id, version.id);
      })
      .catch((e) => alive && toast(`Could not load ${version.id}: ${e.message}`, 'error'))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [project?.id, version?.id, target3mf, plate3mf, fileMtime]);

  // tools work on a model version: using one while a 3MF is shown goes back to the model
  const needsModel = annotating || protecting || measuring || isPainting || !!assemblyView || viewMode === 'thickness' || viewMode === 'layers' || viewMode === 'diff';
  useEffect(() => {
    if (needsModel && project && getState().viewSource[project.id]?.kind === '3mf') showModel(project.id);
  }, [needsModel]);
  useEffect(() => {
    if (toolPanel && project && getState().viewSource[project.id]?.kind === '3mf') showModel(project.id);
  }, [toolPanel]);

  // supports overlay from the last slice
  useEffect(() => {
    const s = sceneRef.current;
    if (!s) return;
    if (!slice?.supportPreviewPath) {
      s.setSupports(null);
      return;
    }
    api()
      .slicing.readSupports(slice.supportPreviewPath)
      .then((buf) => {
        s.setSupports(new Float32Array(buf));
        const m = useStoreSnapshot().viewMode;
        s.setSupportsVisible(useStoreSnapshot().showSupports && m !== 'layers' && m !== 'thickness' && m !== 'overhang');
      })
      .catch(() => s.setSupports(null));
  }, [slice?.supportPreviewPath]);
  // support fins made for the version on screen
  const finsFile = project?.fins && project.fins.file && project.fins.versionId === version?.id ? `${project.dir}/${project.fins.file}` : null;
  const finsKey = finsFile ? `${finsFile}:${project?.fins?.createdAt}` : '';
  useEffect(() => {
    const hidden = viewMode === 'layers' || viewMode === 'thickness' || viewMode === 'overhang' || !!assemblyView || showing3mf;
    sceneRef.current?.setFins(finsFile ? `${api().system.fileUrl(finsFile)}?v=${project?.fins?.createdAt ?? 0}` : null, getState().showSupports && !hidden).catch(() => {});
  }, [finsKey]);
  const analysisMode = viewMode === 'layers' || viewMode === 'thickness' || viewMode === 'overhang' || !!assemblyView || showing3mf;
  useEffect(() => sceneRef.current?.setSupportsVisible(showSupports && !analysisMode), [showSupports, analysisMode]);

  // keep pins glued to the model
  useEffect(() => {
    const s = sceneRef.current;
    if (!s) return;
    s.onFrame = () => {
      if (!comments.length && !draft) return;
      const next: typeof pinScreen = {};
      for (const c of comments) next[c.id] = s.project(c.point);
      setPinScreen((prev) => {
        const same = Object.keys(next).every((k) => prev[k] && Math.abs(prev[k].x - next[k].x) < 0.5 && Math.abs(prev[k].y - next[k].y) < 0.5 && prev[k].occluded === next[k].occluded);
        return same && Object.keys(prev).length === Object.keys(next).length ? prev : next;
      });
      if (draft) {
        const d = s.project(draft.point);
        if (Math.abs(d.x - draft.x) > 0.5 || Math.abs(d.y - draft.y) > 0.5) setDraft({ ...draft, x: d.x, y: d.y });
      }
    };
  }, [comments.map((c) => c.id + c.resolved).join(), draft]);

  const onClick = async (e: React.MouseEvent) => {
    if ((!annotating && !protecting && !measuring) || !version || !project) return;
    const hit = sceneRef.current?.pick(e.clientX, e.clientY);
    if (!hit) return;
    if (measuring) {
      const pt: [number, number, number] = [hit.point.x, hit.point.y, hit.point.z];
      setMeasurePts((l) => (l.length >= 2 ? [pt] : [...l, pt]));
      return;
    }
    if (protecting) {
      const label = `Protected area ${protect.length + 1}`;
      const region = {
        id: Math.random().toString(36).slice(2, 10),
        versionId: version.id,
        point: [hit.point.x, hit.point.y, hit.point.z] as [number, number, number],
        normal: [hit.normal.x, hit.normal.y, hit.normal.z] as [number, number, number],
        radiusMm: protectRadius,
        label: label || 'Protected',
        createdAt: Date.now(),
      };
      const p = await guard(() => api().readiness.setProtect(project.id, [...(project.protect ?? []), region]));
      if (p) {
        setState({ project: p });
        toast(`"${region.label}" protected: supports will be kept off it.`);
      }
      return;
    }
    const pr = sceneRef.current!.project([hit.point.x, hit.point.y, hit.point.z]);
    setDraft({ point: [hit.point.x, hit.point.y, hit.point.z], normal: [hit.normal.x, hit.normal.y, hit.normal.z], x: pr.x, y: pr.y });
  };

  const saveDraft = async (text: string, send: boolean) => {
    if (!project || !version || !draft || !text.trim()) {
      setDraft(null);
      return;
    }
    // Two pictures go with the pin: the user's own view (cropped around it) and a straight-on close-up.
    const s = sceneRef.current;
    const n = (project.comments.reduce((m, c) => Math.max(m, c.n), 0) ?? 0) + 1;
    const shots: string[] = [];
    if (s) {
      const open = project.comments.filter((c) => !c.resolved);
      s.setPins([...open, { n, point: draft.point, normal: draft.normal }]);
      try {
        const stamp = Date.now();
        const views: [string, string][] = [
          [`pin-${n}-${stamp}-view`, s.captureUserView(draft.point)],
          [`pin-${n}-${stamp}-closeup`, s.captureCloseUp(draft.point, draft.normal)],
        ];
        for (const [name, url] of views) {
          const bytes = await (await fetch(url)).arrayBuffer();
          shots.push(await api().comments.saveShot(project.id, name, bytes));
        }
      } catch (e: any) {
        toast(`Pin saved without pictures: ${e?.message ?? e}`, 'error');
      }
    }
    const p = await guard(() =>
      api().comments.add(project.id, { versionId: version.id, point: draft.point, normal: draft.normal, text: text.trim(), shots }),
    );
    setDraft(null);
    if (!p) return;
    const c = p.comments[p.comments.length - 1];
    setState((s) => ({ project: p, pendingPins: send ? [...s.pendingPins, c.id] : s.pendingPins }));
    if (send) toast(`Pin #${c.n} added to your next message. Press Send in the chat.`);
  };

  // printer pill: while a print is active, and for a few minutes after it ends (seen live), then it goes away
  const ACTIVE = ['Printing', 'Preparing', 'Paused', 'Slicing'];
  const pState = printerStatus?.state ?? '';
  const prevState = useRef(pState);
  const [endedUntil, setEndedUntil] = useState(0);
  useEffect(() => {
    const was = prevState.current;
    prevState.current = pState;
    if (ACTIVE.includes(was) && !ACTIVE.includes(pState)) {
      const until = Date.now() + 3 * 60_000;
      setEndedUntil(until);
      const t = setTimeout(() => setEndedUntil(0), until - Date.now());
      return () => clearTimeout(t);
    }
    if (ACTIVE.includes(pState)) setEndedUntil(0);
  }, [pState]);
  const showPrinterPill = ACTIVE.includes(pState) || endedUntil > Date.now();

  const stats = version?.stats;
  const fmt = (n?: number) => (n === undefined ? '–' : n.toLocaleString());

  return (
    <main className={`viewer ${annotating || protecting || measuring || isPainting ? 'annotating' : ''}`}>
      <div
        ref={host}
        style={{ position: 'absolute', inset: 0 }}
        onClick={isPainting ? undefined : onClick}
        onPointerDownCapture={(e) => {
          if (!isPainting || e.button !== 0 || spaceDown.current) return;
          const s = sceneRef.current;
          const hit = s?.pickAny(e.clientX, e.clientY);
          if (!s || !hit) return; // empty space: let the camera rotate
          const b = brush();
          s.setControlsEnabled(false);
          if (b.tool === 'fill') {
            const n = s.paintFill(hit.point, b.value, b.angle);
            toast(`Filled ${n.toLocaleString()} faces`);
            return;
          }
          painting.current = true;
          s.paintAt(hit.point, b.radius, b.value);
        }}
        onPointerMove={(e) => {
          if (!painting.current) return;
          const s = sceneRef.current;
          const hit = s?.pickAny(e.clientX, e.clientY);
          const b = brush();
          if (s && hit) s.paintAt(hit.point, b.radius, b.value);
        }}
        onPointerUp={() => {
          painting.current = false;
          if (isPainting) sceneRef.current?.setControlsEnabled(true);
        }}
      />

      {!version && (
        <div className="empty-viewer">
          <div className="inner">
            <div className="glyph">
              <Icon name="cube" size={34} stroke={1.5} />
            </div>
            <h2>No model yet</h2>
            <div style={{ maxWidth: 300, margin: '0 auto 14px' }}>Generate one from an image, or import an STL, OBJ, GLB or 3MF.</div>
            <div className="row" style={{ justifyContent: 'center' }}>
              <button className="btn primary" onClick={() => setState({ generateOpen: true })}>
                <Icon name="sparkle" size={15} /> Image to 3D
              </button>
              <button
                className="btn"
                onClick={async () => {
                  const { ensureProject } = await import('../lib/state');
                  const p = await ensureProject();
                  guard(() => api().models.importDialog(p.id));
                }}
              >
                <Icon name="download" size={15} /> Import model
              </button>
            </div>
          </div>
        </div>
      )}

      {/* top-left: view mode + toggles */}
      <div className="float glass topbar">
        <span className="tb-btn" title="Shading">
          <Icon name="cube" size={15} /> {MODES.find((m) => m.id === viewMode)?.label}
          <Icon name="chevDown" size={13} />
          <select value={viewMode} onChange={(e) => setState({ viewMode: e.target.value as ViewMode })}>
            {MODES.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </span>
        <div className="sep" />
        {project && version && files3mf.length > 0 && (
          <>
            <span className="src-switch">
              <button className={`seg ${!showing3mf ? 'on' : ''}`} title={`Show the model (${version.id}), the version you edit`} onClick={() => showModel(project.id)}>
                <Icon name="cube" size={13} /> {version.id}
              </button>
              <button
                className={`seg ${showing3mf ? 'on' : ''}`}
                title="Show a .3mf the way Bambu Studio opens it: placement, parts and filament colours"
                onClick={() => (showing3mf ? setMenu(menu === '3mf' ? null : '3mf') : show3mf(project.id, null))}
              >
                <Icon name="printer" size={13} /> 3MF
                {!showing3mf && files3mf[0].mtime > (version.createdAt ?? 0) && <span className="new-dot" title="A .3mf newer than this model version" />}
              </button>
              <button className="seg chev" title="Choose a .3mf" onClick={() => setMenu(menu === '3mf' ? null : '3mf')}>
                <Icon name="chevDown" size={13} />
              </button>
              {menu === '3mf' && (
                <div className="menu" style={{ top: 40, left: 0, width: 'min(460px, calc(100cqw - 40px))', maxHeight: 420, overflowY: 'auto' }}>
                  <div className="label">Project files Bambu Studio opens</div>
                  <button
                    className={`item ${source.kind === '3mf' && source.path === null ? 'active' : ''}`}
                    onClick={() => (setMenu(null), show3mf(project.id, null))}
                  >
                    <Icon name="refresh" size={15} /> Always the newest
                    <span className="r">follows new exports</span>
                  </button>
                  <hr />
                  {files3mf.map((f) => (
                    <button
                      key={f.path}
                      className={`item ${source.kind === '3mf' && source.path === f.path ? 'active' : ''}`}
                      title={f.path}
                      onClick={() => (setMenu(null), show3mf(project.id, f.path))}
                    >
                      <span className="kind-chip">{KIND_LABEL[f.kind]}</span>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{f.name}</span>
                      <span className="r">
                        {ago(f.mtime)}
                        {Date.now() - f.mtime > 3600_000 ? ` · ${new Date(f.mtime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </span>
            <div className="sep" />
          </>
        )}
        <button className={`tb-btn ${showBed ? 'on' : ''}`} title="Printer bed" onClick={() => setState({ showBed: !showBed })}>
          <Icon name="bed" size={16} />
        </button>
        <button
          className={`tb-btn ${showSupports && (slice || finsFile) ? 'on' : ''}`}
          title={finsFile ? 'Support fins and supports from the last slice' : slice ? 'Supports from the last slice' : 'Slice first to see supports'}
          onClick={() => (slice || finsFile ? setState({ showSupports: !showSupports }) : setState({ toolPanel: 'slice' }))}
        >
          <Icon name="supports" size={16} />
        </button>
        <button className="tb-btn" title="Fit view" onClick={() => sceneRef.current?.fit('iso')}>
          <Icon name="target" size={16} />
        </button>
      </div>

      {showing3mf && view3mf && project && (
        <ThreeMfCard
          view={view3mf}
          file={files3mf.find((f) => f.path === view3mf.path)}
          following={source.kind === '3mf' && source.path === null}
          activeVersion={version}
          versions={project.versions.map((v) => v.id)}
          onPlate={(n) => show3mf(project.id, source.kind === '3mf' ? source.path : null, n)}
          onClose={() => showModel(project.id)}
        />
      )}
      {!showing3mf && version && stats && (
        <div className="float glass statsbox">
          <div className="r">
            <span className="k">Size</span>
            <span className="v">{stats.extents.map((x) => x.toFixed(1)).join(' × ')} mm</span>
          </div>
          <div className="r">
            <span className="k">Faces</span>
            <span className="v">{fmt(stats.faces)}</span>
          </div>
          <div className="r">
            <span className="k">Volume</span>
            <span className="v">{stats.volumeCm3.toFixed(1)} cm³</span>
          </div>
          <div className="r">
            <span className="k">Mesh</span>
            <span className="v" style={{ color: stats.watertight ? 'var(--good)' : 'var(--warn)' }}>
              {stats.watertight ? 'Watertight' : 'Open'} · {stats.bodies} bod{stats.bodies === 1 ? 'y' : 'ies'}
            </span>
          </div>
          {printer && (
            <div className="r">
              <span className="k">Printer</span>
              <span className="v">{printer.model.replace('Bambu Lab ', '')}</span>
            </div>
          )}
        </div>
      )}

      {/* top-right: export / open */}
      {version && (
        <div className="float glass topright">
          <button
            className="tb-btn"
            title={showing3mf && view3mf ? `Open ${view3mf.name} in Bambu Studio` : 'Open in Bambu Studio'}
            onClick={() => project && guard<unknown>(() => (showing3mf && view3mf ? api().slicing.openFile(view3mf.path) : api().slicing.openInBambu(project.id)))}
          >
            <Icon name="open" size={16} /> <span className="tb-label">Bambu Studio</span>
          </button>
          <button className="tb-btn" title="Export" onClick={() => setMenu(menu === 'export' ? null : 'export')}>
            <Icon name="share" size={16} />
          </button>
          <button className="tb-btn" title="More" onClick={() => setMenu(menu === 'more' ? null : 'more')}>
            <Icon name="dots" size={16} />
          </button>
          {menu === 'export' && (
            <div className="menu" style={{ top: 44, right: 0 }}>
              <div className="label">Export {version.id}</div>
              {(['stl', '3mf', 'obj', 'glb', 'ply', 'off', 'step'] as const).map((f) => (
                <button
                  key={f}
                  className="item"
                  onClick={() => {
                    setMenu(null);
                    project && guard(() => api().models.exportDialog(project.id, f));
                  }}
                >
                  <Icon name="download" size={15} /> {f.toUpperCase()}
                  <span className="r">
                    {{ stl: 'any slicer', '3mf': 'Bambu / Prusa', obj: 'with UVs', glb: 'web, AR, colour', ply: 'scan tools', off: 'geometry', step: 'CAD, via FreeCAD' }[f]}
                  </span>
                </button>
              ))}
            </div>
          )}
          {menu === 'more' && (
            <div className="menu" style={{ top: 44, right: 0 }}>
              <button className="item" onClick={() => (setMenu(null), project && api().projects.reveal(project.id))}>
                <Icon name="folder" size={15} /> Show project in Finder
              </button>
              <button className="item" onClick={() => (setMenu(null), setState({ settingsOpen: 'printer' }))}>
                <Icon name="printer" size={15} /> Printer, calibration & connection
              </button>
              <button className="item" onClick={() => (setMenu(null), setState({ toolPanel: 'media' }))}>
                <Icon name="video" size={15} /> Renders, turntable video & guides
              </button>
              <button className="item" onClick={() => (setMenu(null), setState({ toolPanel: 'prints' }))}>
                <Icon name="clock" size={15} /> Print log
                <span className="r">{project?.printLog?.length ? `${project.printLog.length} logged` : ''}</span>
              </button>
              {protect.length > 0 && (
                <button
                  className="item"
                  onClick={async () => {
                    setMenu(null);
                    if (!project) return;
                    const keep = (project.protect ?? []).filter((r) => (r.versionId ?? version?.id) !== version?.id);
                    const p = await guard(() => api().readiness.setProtect(project.id, keep));
                    if (p) setState({ project: p });
                  }}
                >
                  <Icon name="trash" size={15} /> Clear {protect.length} protected area{protect.length === 1 ? '' : 's'}
                </button>
              )}
              <button className="item" onClick={() => (setMenu(null), project && guard(() => api().models.importDialog(project.id)))}>
                <Icon name="download" size={15} /> Import a model file
              </button>
            </div>
          )}
        </div>
      )}

      {busy && (
        <div className="float glass busy-pill">
          <span className="spin" /> {busy}
        </div>
      )}
      {!busy && printerStatus?.online && showPrinterPill && (
        <div className="float glass printer-pill" title={printerStatus.errors?.join(', ') || 'Printer status (read-only)'}>
          <span className="dot" style={printerStatus.errors?.length ? { background: 'var(--bad)' } : undefined} />
          {printerStatus.state ?? 'Online'}
          {printerStatus.state === 'Printing' && printerStatus.progress !== undefined && (
            <span>
              {printerStatus.progress}% · layer {printerStatus.layer}/{printerStatus.totalLayers} · {printerStatus.remainingMin} min left
            </span>
          )}
        </div>
      )}

      {/* layer preview slider */}
      {viewMode === 'layers' && layers.length > 0 && (
        <div className="float glass layer-slider">
          <div className="lbl">
            {(layerMax ?? layers[layers.length - 1]).toFixed(2)}
            <br />
            mm
          </div>
          <input
            type="range"
            min={0}
            max={layers.length - 1}
            step={1}
            value={layerMax === null ? layers.length - 1 : Math.max(0, layers.findIndex((z) => z >= layerMax - 1e-3))}
            onChange={(e) => setState({ layerMax: layers[Number(e.target.value)] })}
          />
          <div className="lbl">
            {layerMax === null ? layers.length : Math.max(1, layers.findIndex((z) => z >= layerMax - 1e-3) + 1)}/{layers.length}
          </div>
        </div>
      )}
      {viewMode === 'layers' && !toolpathsPath && version && (
        <div className="float glass busy-pill" style={{ cursor: 'pointer', pointerEvents: 'auto' }} onClick={() => setState({ toolPanel: 'slice' })}>
          Slice first to see the layers
        </div>
      )}
      {(viewMode === 'thickness' || viewMode === 'overhang' || viewMode === 'layers' || viewMode === 'diff') && version && (
        <div className="float glass legend">
          {viewMode === 'layers' ? (
            FEATURE_NAMES.slice(0, 10).map((n, i) => (
              <div key={n}>
                <span className="sw" style={{ background: hex(ForgeScene.FEATURE_COLORS[i]) }} />
                {n}
              </div>
            ))
          ) : (
            <>
              <div>
                <span className="sw" style={{ background: '#db2929' }} />
                {viewMode === 'thickness' ? `under ${nozzleOf(project?.printerId)} mm: won't print` : viewMode === 'diff' ? `changed most (vs ${getState().compareWith ?? '?'})` : 'needs support'}
              </div>
              <div>
                <span className="sw" style={{ background: '#fa8c26' }} />
                {viewMode === 'thickness' ? 'thin, fragile' : viewMode === 'diff' ? 'changed' : 'steep, risky'}
              </div>
              <div>
                <span className="sw" style={{ background: '#f5d64d' }} />
                borderline
              </div>
              <div>
                <span className="sw" style={{ background: '#9ebd99' }} />
                {viewMode === 'diff' ? 'unchanged' : 'fine'}
              </div>
            </>
          )}
        </div>
      )}
      {loading && !busy && (
        <div className="float glass busy-pill">
          <span className="spin" /> Loading model…
        </div>
      )}

      {/* pins */}
      {shownComments.map((c: Comment) => {
        const sp = pinScreen[c.id];
        if (!sp || !sp.visible) return null;
        return (
          <div
            key={c.id}
            className={`pin ${c.resolved ? 'resolved' : ''} ${sp.occluded ? 'behind' : ''}`}
            style={{ left: sp.x, top: sp.y }}
            onMouseEnter={() => setOpenPin(c.id)}
            onMouseLeave={() => setOpenPin((o) => (o === c.id ? null : o))}
          >
            <div className="n">{c.n}</div>
            {openPin === c.id && (
              <div className="tip">
                {c.shots?.[1] && <img className="pin-thumb" src={api().system.fileUrl(c.shots[1])} alt="" />}
                <div>{c.text}</div>
                <div className="row" style={{ marginTop: 6 }}>
                  <button className="btn sm" onClick={() => setState((s) => ({ pendingPins: s.pendingPins.includes(c.id) ? s.pendingPins : [...s.pendingPins, c.id] }))}>
                    Ask Forge
                  </button>
                  <button
                    className="btn sm ghost"
                    onClick={async () => project && setState({ project: await api().comments.update(project.id, c.id, { resolved: !c.resolved }) })}
                  >
                    {c.resolved ? 'Reopen' : 'Resolve'}
                  </button>
                  <button className="btn sm ghost" onClick={async () => project && setState({ project: await api().comments.remove(project.id, c.id) })}>
                    <Icon name="trash" size={13} />
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
      {draft && (
        <div className="pin" style={{ left: draft.x, top: draft.y }}>
          <div className="n">{(project?.comments.reduce((m, c) => Math.max(m, c.n), 0) ?? 0) + 1}</div>
          <DraftBubble onDone={saveDraft} />
        </div>
      )}

      {measuring && measurePts.length === 2 && project && (() => {
        const [a, b] = measurePts;
        const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        const len = Math.hypot(d[0], d[1], d[2]);
        return (
          <div className="float glass" style={{ left: '50%', transform: 'translateX(-50%)', bottom: 76, padding: '10px 12px', minWidth: 300, zIndex: 6 }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <b style={{ fontSize: 15 }}>{len.toFixed(2)} mm</b>
              <span style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                X {Math.abs(d[0]).toFixed(1)} · Y {Math.abs(d[1]).toFixed(1)} · Z {Math.abs(d[2]).toFixed(1)}
              </span>
            </div>
            <div className="row" style={{ flexWrap: 'nowrap', marginTop: 8, gap: 6 }}>
              <span style={{ fontSize: 12 }}>This is really</span>
              <input className="input" style={{ width: 80 }} type="number" step={0.1} placeholder={len.toFixed(1)} value={realLen} onChange={(e) => setRealLen(e.target.value)} />
              <span style={{ fontSize: 12 }}>mm</span>
              <button
                className="btn sm primary"
                disabled={!(Number(realLen) > 0) || len < 1e-6}
                onClick={async () => {
                  const f = Number(realLen) / len;
                  await editModel('transform', { ops: [{ type: 'scale', factor: f }] }, `Scaled ×${f.toFixed(3)} (measured ${len.toFixed(1)} → ${Number(realLen)} mm)`);
                  setMeasurePts([]);
                  setRealLen('');
                }}
              >
                Scale model
              </button>
            </div>
            <div className="help" style={{ marginTop: 4 }}>Scales the whole model evenly so this distance matches, e.g. after a photo scan.</div>
          </div>
        );
      })()}
      {toolPanel && (version || toolPanel === 'create') && <ToolPanel />}

      {/* bottom dock */}
      {version && (
        <div className="float glass dock">
          <button
            className={`tb-btn ${measuring ? 'on' : ''}`}
            title="Measure: click two points on the model (and scale it so that distance is a real length)"
            onClick={() => {
              setMeasuring(!measuring);
              setMeasurePts([]);
              setState({ annotating: false, protecting: false });
            }}
          >
            <Icon name="scale" size={17} /> {measuring ? (measurePts.length === 1 ? 'Click the second point' : measurePts.length ? null : 'Click two points') : null}
          </button>
          <button className={`tb-btn ${annotating ? 'on' : ''}`} title="Pin a comment on the model" onClick={() => setState({ annotating: !annotating, protecting: false })}>
            <Icon name="comment" size={17} /> {annotating ? 'Click the model' : null}
          </button>
          <button
            className={`tb-btn ${protecting ? 'on' : ''}`}
            title="Protect a surface: click a spot (e.g. a logo) and supports will be kept off it"
            onClick={() => setState({ protecting: !protecting, annotating: false })}
          >
            <Icon name="eye" size={17} /> {protecting ? 'Click to protect' : null}
          </button>
          {protecting && (
            <span className="tb-btn" title="Radius of the protected area">
              {protectRadius} mm
              <select value={protectRadius} onChange={(e) => setState({ protectRadius: Number(e.target.value) })}>
                {[3, 5, 8, 10, 15, 20, 30, 45].map((r) => (
                  <option key={r} value={r}>
                    {r} mm radius
                  </option>
                ))}
              </select>
            </span>
          )}
          <div className="sep" />
          {(
            [
              ['scale', 'scale', 'Scale'],
              ['rotate', 'rotate', 'Rotate'],
              ['flat', 'layflat', 'Lay flat / best orientation'],
              ['cut', 'cut', 'Cut'],
              ['mirror', 'symmetrize', 'Mirror / symmetrize'],
              ['wrench', 'repair', 'Repair'],
              ['hollow', 'hollow', 'Hollow'],
              ['smooth', 'smooth', 'Smooth / simplify'],
            ] as const
          ).map(([icon, panel, title]) => (
            <button
              key={panel}
              className={`tb-btn ${toolPanel === panel || (panel === 'layflat' && toolPanel === ('rotate' as any) && false) ? 'on' : ''}`}
              title={title}
              onClick={() => setState({ toolPanel: toolPanel === (panel as any) ? null : (panel as any), assemblyView: null })}
            >
              <Icon name={icon} size={17} />
            </button>
          ))}
          <div className="sep" />
          <button className={`tb-btn ${toolPanel === 'create' ? 'on' : ''}`} title="Create: add a base, name plate, keyring, magnets… or make new parts" onClick={() => setState({ assemblyView: null, toolPanel: toolPanel === 'create' ? null : 'create' })}>
            <Icon name="plus" size={17} /> <span className="tb-label">Create</span>
          </button>
          <button className={`tb-btn ${toolPanel === 'supports' ? 'on' : ''}`} title="Supports: automatic, paint your own, or let the AI find the optimum" onClick={() => setState({ assemblyView: null, toolPanel: toolPanel === 'supports' ? null : 'supports', annotating: false, protecting: false })}>
            <Icon name="supports" size={17} />
          </button>
          <button className={`tb-btn ${toolPanel === 'paint' ? 'on' : ''}`} title="Paint colours for the AMS" onClick={() => setState({ assemblyView: null, toolPanel: toolPanel === 'paint' ? null : 'paint', annotating: false, protecting: false })}>
            <Icon name="palette" size={17} />
          </button>
          <button
            className={`tb-btn ${toolPanel === 'assembly' ? 'on' : ''}`}
            title="Assembly Studio: split into parts with joints"
            onClick={() => setState({ toolPanel: toolPanel === 'assembly' ? null : 'assembly', assemblyView: toolPanel === 'assembly' ? null : assemblyView })}
          >
            <Icon name="grid" size={17} />
          </button>
          <button className={`tb-btn ${toolPanel === 'readiness' ? 'on' : ''}`} title="Print readiness" onClick={() => setState({ assemblyView: null, toolPanel: toolPanel === 'readiness' ? null : 'readiness' })}>
            <Icon name="check" size={17} />
            {readinessScore !== undefined && (
              <span className="score-pill" style={{ background: readinessColor }}>
                {readinessScore}
              </span>
            )}
          </button>
          <button className={`tb-btn ${toolPanel === 'slice' ? 'on' : ''}`} title="Slice with Bambu Studio" onClick={() => setState({ assemblyView: null, toolPanel: toolPanel === 'slice' ? null : 'slice' })}>
            <Icon name="layers" size={17} /> Slice
          </button>
        </div>
      )}

      {/* bottom-left: versions */}
      {project && project.versions.length > 0 && (
        <div className="float recent">
          <button className="btn glass" style={{ height: 36 }} onClick={() => setMenu(menu === 'recent' ? null : 'recent')}>
            <Icon name="clock" size={15} /> {version?.id ?? 'Recent'} <Icon name="chevDown" size={13} />
          </button>
          {menu === 'recent' && (
            <div className="menu" style={{ bottom: 44, left: 0, maxHeight: 360, overflowY: 'auto', width: 300 }}>
              <div className="label">Versions</div>
              {[...project.versions].reverse().map((v) => (
                <button
                  key={v.id}
                  className={`item ${v.id === version?.id ? 'active' : ''}`}
                  onClick={() => {
                    setMenu(null);
                    setActiveVersion(v.id);
                  }}
                >
                  <b style={{ width: 30 }}>{v.id}</b>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{v.label}</span>
                  <span className="r">{v.source}</span>
                  {project.versions.length > 1 && (
                    <span
                      className="r ver-del"
                      role="button"
                      title={`Delete ${v.id}`}
                      onClick={async (e) => {
                        e.stopPropagation();
                        if (!confirm(`Delete ${v.id} "${v.label}"?\n\nIts file moves to the Trash, so you can still restore it from Finder.`)) return;
                        const p = await guard(() => api().projects.deleteVersion(project.id, v.id));
                        if (p) {
                          setState({ project: p });
                          refreshSlice(p.id);
                          toast(`Deleted ${v.id}.`);
                        }
                      }}
                    >
                      <Icon name="trash" size={13} />
                    </span>
                  )}
                  {v.id !== version?.id && (
                    <span
                      className="r cmp"
                      title={`Show how ${version?.id} differs from ${v.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenu(null);
                        setState({ compareWith: v.id });
                      }}
                    >
                      compare
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <button className="float glass fullscreen tb-btn" style={{ height: 36, width: 36 }} title="Full screen" onClick={() => document.fullscreenElement ? document.exitFullscreen() : host.current?.parentElement?.requestFullscreen()}>
        <Icon name="expand" size={16} />
      </button>
    </main>
  );
}

function DraftBubble({ onDone }: { onDone: (text: string, send: boolean) => void }) {
  const [t, setT] = useState('');
  // Esc cancels even when the text field isn't focused
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onDone('', false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onDone]);
  return (
    <div className="bubble2" onClick={(e) => e.stopPropagation()}>
      <input
        autoFocus
        placeholder="Add a comment…"
        value={t}
        onChange={(e) => setT(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onDone(t, true);
          if (e.key === 'Escape') onDone('', false);
        }}
      />
      <button className="btn sm primary" onClick={() => onDone(t, true)}>
        Send
      </button>
      <button className="btn sm ghost" onClick={() => onDone(t, false)} title="Save without sending">
        Save
      </button>
      <button className="icon-btn bubble-cancel" onClick={() => onDone('', false)} title="Cancel (Esc)" aria-label="Cancel comment">
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}
