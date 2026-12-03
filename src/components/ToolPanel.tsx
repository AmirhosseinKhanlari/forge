import { useEffect, useState } from 'react';
import { api, editModel, guard, setState, toast, useStore, usePanelState } from '../lib/state';
import type { PrintAnalysis, SliceSettings } from '../../shared/types';
import { CalibrationRunCard, LayerColorsNote, SellCard } from './SliceExtras';
import { Icon } from './Icon';
import { ReadinessPanel } from './ReadinessPanel';
import { AssemblyPanel } from './AssemblyPanel';
import { PrintLogPanel } from './PrintLogPanel';
import { PaintPanel } from './PaintPanel';
import { CreatePanel } from './CreatePanel';
import { MediaPanel } from './MediaPanel';
import { SupportsPanel } from './SupportsPanel';

function Num({ label, value, onChange, step = 1, min, max, unit }: { label: string; value: number; onChange: (n: number) => void; step?: number; min?: number; max?: number; unit?: string }) {
  return (
    <div className="field">
      <label>
        {label} {unit && <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>{unit}</span>}
      </label>
      <input className="input" type="number" value={Number.isFinite(value) ? value : ''} step={step} min={min} max={max} onChange={(e) => onChange(Number(e.target.value))} />
    </div>
  );
}

function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="seg" style={{ marginBottom: 12 }}>
      {options.map(([v, l]) => (
        <button key={v} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>
          {l}
        </button>
      ))}
    </div>
  );
}

function Head({ title, desc }: { title: string; desc: string }) {
  return (
    <>
      <div className="row" style={{ marginBottom: 2 }}>
        <h3 style={{ flex: 1 }}>{title}</h3>
        <button className="icon-btn" onClick={() => setState({ toolPanel: null })}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="desc">{desc}</div>
    </>
  );
}

function Scale() {
  const v = useStore((s) => s.project?.versions.find((x) => x.id === s.project?.activeVersion));
  const ext = v?.stats?.extents ?? [0, 0, 0];
  const [mode, setMode] = usePanelState<'height' | 'longest' | 'percent' | 'size'>('Scale.mode', 'height');
  const [h, setH] = usePanelState('Scale.h', Math.round(ext[2]), { perVersion: true });
  const [pct, setPct] = usePanelState('Scale.pct', 100);
  const [size, setSize] = usePanelState<[number, number, number]>('Scale.size', [ext[0], ext[1], ext[2]].map((x) => Math.round(x * 10) / 10) as any, { perVersion: true });
  const run = () => {
    if (mode === 'height') editModel('transform', { ops: [{ type: 'scale', toHeight: h }] }, `Scaled to ${h} mm tall`);
    if (mode === 'longest') editModel('transform', { ops: [{ type: 'scale', toLongest: h }] }, `Longest side ${h} mm`);
    if (mode === 'percent') editModel('transform', { ops: [{ type: 'scale', factor: pct / 100 }] }, `Scaled ${pct}%`);
    if (mode === 'size') editModel('transform', { ops: [{ type: 'scale', toSize: size, uniform: false }] }, `Resized to ${size.join('×')} mm`);
  };
  return (
    <>
      <Head title="Scale" desc={`Now ${ext.map((x) => x.toFixed(1)).join(' × ')} mm.`} />
      <Seg value={mode} onChange={setMode} options={[['height', 'Height'], ['longest', 'Longest'], ['percent', '%'], ['size', 'X·Y·Z']]} />
      {(mode === 'height' || mode === 'longest') && <Num label={mode === 'height' ? 'Target height' : 'Longest side'} unit="mm" value={h} onChange={setH} />}
      {mode === 'percent' && <Num label="Scale" unit="%" value={pct} onChange={setPct} />}
      {mode === 'size' && (
        <div className="row" style={{ flexWrap: 'nowrap' }}>
          {(['X', 'Y', 'Z'] as const).map((a, i) => (
            <Num key={a} label={a} unit="mm" value={size[i]} onChange={(n) => setSize((s) => s.map((x, j) => (j === i ? n : x)) as any)} />
          ))}
        </div>
      )}
      <button className="btn primary" style={{ width: '100%' }} onClick={run}>
        Apply
      </button>
    </>
  );
}

function Rotate() {
  const [axis, setAxis] = usePanelState<'x' | 'y' | 'z'>('Rotate.axis', 'x');
  const [deg, setDeg] = usePanelState('Rotate.deg', 90);
  return (
    <>
      <Head title="Rotate" desc="Rotates about the model centre, then re-seats it on the bed." />
      <Seg value={axis} onChange={setAxis} options={[['x', 'X'], ['y', 'Y'], ['z', 'Z']]} />
      <div className="row" style={{ marginBottom: 10 }}>
        {[-90, 90, 180, 45].map((d) => (
          <button key={d} className={`btn sm ${deg === d ? 'primary' : ''}`} onClick={() => setDeg(d)}>
            {d}°
          </button>
        ))}
      </div>
      <Num label="Angle" unit="°" value={deg} onChange={setDeg} />
      <button className="btn primary" style={{ width: '100%' }} onClick={() => editModel('transform', { ops: [{ type: 'rotate', axis, deg }] }, `Rotated ${deg}° about ${axis.toUpperCase()}`)}>
        Rotate
      </button>
    </>
  );
}

/** A full-width option with an icon, a title and a wrapping description. */
function OptionButton({ icon, title, desc, onClick }: { icon: string; title: string; desc: string; onClick: () => void }) {
  return (
    <button className="opt-btn" onClick={onClick}>
      <span className="opt-icon">
        <Icon name={icon} size={16} />
      </span>
      <span className="opt-text">
        <b>{title}</b>
        <span>{desc}</span>
      </span>
    </button>
  );
}

function LayFlat() {
  return (
    <>
      <Head title="Orientation" desc="Let Forge pick how the model sits on the bed." />
      <OptionButton
        icon="supports"
        title="Fewest supports"
        desc="Tries about 24 orientations and scores each by overhang area and height."
        onClick={() => editModel('layFlat', { mode: 'minSupport' }, 'Oriented for fewest supports')}
      />
      <OptionButton icon="flat" title="Largest flat face down" desc="Best bed adhesion." onClick={() => editModel('layFlat', { mode: 'largestFace' }, 'Laid on largest flat face')} />
      <OptionButton icon="target" title="Most stable" desc="Lowest centre of gravity." onClick={() => editModel('layFlat', { mode: 'stable' }, 'Most stable pose')} />
    </>
  );
}

function Cut() {
  const v = useStore((s) => s.project?.versions.find((x) => x.id === s.project?.activeVersion));
  const ext = v?.stats?.extents ?? [0, 0, 100];
  const [axis, setAxis] = usePanelState<'z' | 'x' | 'y'>('Cut.axis', 'z');
  const [at, setAt] = usePanelState('Cut.at', Math.round(ext[2] / 2), { perVersion: true });
  const [layFlat, setLayFlat] = usePanelState('Cut.layFlat', true);
  const b = v?.stats?.bounds;
  const origin: [number, number, number] = axis === 'z' ? [0, 0, at] : axis === 'x' ? [at, 0, 0] : [0, at, 0];
  const normal: [number, number, number] = axis === 'z' ? [0, 0, 1] : axis === 'x' ? [1, 0, 0] : [0, 1, 0];
  const range = b ? (axis === 'z' ? [b[0][2], b[1][2]] : axis === 'x' ? [b[0][0], b[1][0]] : [b[0][1], b[1][1]]) : [0, 100];
  return (
    <>
      <Head title="Cut" desc="Split with a plane. Both halves are capped and saved as new versions, ready to print without supports on the cut face." />
      <Seg value={axis} onChange={(a) => (setAxis(a), setAt(Math.round(a === 'z' ? ext[2] / 2 : 0)))} options={[['z', 'Horizontal (Z)'], ['x', 'X'], ['y', 'Y']]} />
      <div className="field">
        <label>
          Position <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>{at.toFixed(1)} mm</span>
        </label>
        <input type="range" style={{ width: '100%' }} min={range[0]} max={range[1]} step={0.5} value={at} onChange={(e) => setAt(Number(e.target.value))} />
      </div>
      <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <button className={`switch ${layFlat ? 'on' : ''}`} onClick={() => setLayFlat(!layFlat)} />
        <span style={{ fontSize: 12.5 }}>Lay each part on its cut face</span>
      </div>
      <button className="btn primary" style={{ width: '100%' }} onClick={() => editModel('cut', { origin, normal, cap: true, layFlat }, `Cut at ${axis.toUpperCase()}=${at.toFixed(1)}`)}>
        <Icon name="cut" size={15} /> Cut
      </button>
    </>
  );
}

function Symmetrize() {
  const [axis, setAxis] = usePanelState<'x' | 'y'>('Symmetrize.axis', 'x');
  const [keep, setKeep] = usePanelState<'positive' | 'negative'>('Symmetrize.keep', 'positive');
  return (
    <>
      <Head title="Mirror & symmetrize" desc="Mirror the whole model, or copy one half onto the other so both sides match (e.g. two matching lions)." />
      <Seg value={axis} onChange={setAxis} options={[['x', 'Left ↔ Right (X)'], ['y', 'Front ↔ Back (Y)']]} />
      <Seg value={keep} onChange={setKeep} options={[['positive', axis === 'x' ? 'Keep right' : 'Keep back'], ['negative', axis === 'x' ? 'Keep left' : 'Keep front']]} />
      <button className="btn primary" style={{ width: '100%', marginBottom: 8 }} onClick={() => editModel('symmetrize', { axis, keep }, `Symmetrized (kept ${keep === 'positive' ? '+' : '−'}${axis.toUpperCase()})`)}>
        <Icon name="mirror" size={15} /> Symmetrize
      </button>
      <button className="btn" style={{ width: '100%' }} onClick={() => editModel('transform', { ops: [{ type: 'mirror', axis }] }, `Mirrored ${axis.toUpperCase()}`)}>
        Mirror whole model
      </button>
    </>
  );
}

function Repair() {
  const [keepLargest, setKeepLargest] = usePanelState('Repair.keepLargest', false);
  return (
    <>
      <Head title="Repair" desc="Merge vertices, remove degenerate and duplicate faces, fix normals, close holes. Free and local." />
      <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <button className={`switch ${keepLargest ? 'on' : ''}`} onClick={() => setKeepLargest(!keepLargest)} />
        <span style={{ fontSize: 12.5 }}>Keep only the largest piece (drop floating bits)</span>
      </div>
      <button className="btn primary" style={{ width: '100%' }} onClick={() => editModel('repair', { keepLargest }, 'Repaired mesh')}>
        <Icon name="wrench" size={15} /> Repair
      </button>
    </>
  );
}

function Hollow() {
  const [wall, setWall] = usePanelState('Hollow.wall', 2);
  const [hole, setHole] = usePanelState('Hollow.hole', 5);
  return (
    <>
      <Head title="Hollow" desc="Shell the model to save filament and time. A drain hole lets resin or loose infill escape and stops warping." />
      <Num label="Wall thickness" unit="mm" step={0.2} min={0.8} value={wall} onChange={setWall} />
      <Num label="Drain hole" unit="mm (0 = none)" step={1} min={0} value={hole} onChange={setHole} />
      <button className="btn primary" style={{ width: '100%' }} onClick={() => editModel('hollow', { wallMm: wall, drainHoleMm: hole }, `Hollowed (${wall} mm walls)`)}>
        <Icon name="hollow" size={15} /> Hollow
      </button>
    </>
  );
}

function Smooth() {
  const v = useStore((s) => s.project?.versions.find((x) => x.id === s.project?.activeVersion));
  const [it, setIt] = usePanelState('Smooth.it', 10);
  const [faces, setFaces] = usePanelState('Smooth.faces', Math.min(200000, Math.round((v?.stats?.faces ?? 200000) / 2)), { perVersion: true });
  return (
    <>
      <Head title="Smooth & simplify" desc="Smooth bumpy AI surfaces, or reduce faces for faster slicing and smaller files." />
      <Num label="Smoothing passes" value={it} min={1} max={100} onChange={setIt} />
      <button className="btn" style={{ width: '100%', marginBottom: 14 }} onClick={() => editModel('smooth', { iterations: it, method: 'taubin' }, `Smoothed ×${it}`)}>
        <Icon name="smooth" size={15} /> Smooth (Taubin, keeps volume)
      </button>
      <Num label="Target faces" value={faces} step={1000} min={1000} onChange={setFaces} />
      <button className="btn primary" style={{ width: '100%' }} onClick={() => editModel('simplify', { targetFaces: faces }, `Simplified to ${faces.toLocaleString()} faces`)}>
        Simplify
      </button>
    </>
  );
}

function Analyze() {
  const projectId = useStore((s) => s.projectId);
  const vid = useStore((s) => s.project?.activeVersion);
  const [a, setA] = usePanelState<PrintAnalysis | null>('Analyze.a', null, { perVersion: true });
  const [busy, setBusy] = usePanelState('Analyze.busy', false);
  useEffect(() => {
    if (!projectId) return;
    setBusy(true);
    guard(() => api().models.analyze(projectId)).then((r) => {
      setA(r ?? null);
      setBusy(false);
    });
  }, [projectId, vid]);
  const row = (k: string, v: React.ReactNode, ok?: boolean) => (
    <div className="r" style={{ display: 'flex', justifyContent: 'space-between', padding: '5px 0', borderBottom: '1px solid var(--line)', fontSize: 12.5 }}>
      <span style={{ color: 'var(--ink-3)' }}>{k}</span>
      <span style={{ fontWeight: 550, color: ok === undefined ? undefined : ok ? 'var(--good)' : 'var(--warn)' }}>{v}</span>
    </div>
  );
  return (
    <>
      <Head title="Printability" desc="Local check for your printer. Free." />
      {busy && (
        <div className="row">
          <span className="spin" /> Checking…
        </div>
      )}
      {a && (
        <>
          {row('Fits the bed', a.fitsBed ? 'Yes' : 'No', a.fitsBed)}
          {row('Watertight', a.watertight ? 'Yes' : 'No', a.watertight)}
          {row('Bodies', a.bodies, a.bodies === 1)}
          {row('Floating regions', a.floatingIslands.length, a.floatingIslands.length === 0)}
          {row('Overhang area', `${a.overhangAreaPct.toFixed(1)} %`, a.overhangAreaPct < 8)}
          {row('Bed contact', `${a.bedContactMm2.toFixed(0)} mm²`, a.bedContactMm2 > 50)}
          {row('Degenerate faces', a.degenerateFaces.toLocaleString())}
          {row('Holes', a.holes, a.holes === 0)}
          {a.floatingIslands.length > 0 && (
            <div style={{ fontSize: 12, color: 'var(--ink-2)', margin: '10px 0' }}>
              Mid-air starts at{' '}
              {a.floatingIslands
                .slice(0, 6)
                .map((i) => `z ${i.z.toFixed(0)} mm`)
                .join(', ')}
              . They need supports or a different orientation.
            </div>
          )}
          {a.warnings.length > 0 && (
            <ul className="warnlist" style={{ marginTop: 10 }}>
              {a.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          <div className="row" style={{ marginTop: 10 }}>
            {!a.watertight || a.holes > 0 ? (
              <button className="btn sm" onClick={() => setState({ toolPanel: 'repair' })}>
                Repair
              </button>
            ) : null}
            <button className="btn sm" onClick={() => setState({ toolPanel: 'layflat' })}>
              Better orientation
            </button>
            <button className="btn sm primary" onClick={() => setState({ toolPanel: 'slice' })}>
              Slice
            </button>
          </div>
        </>
      )}
    </>
  );
}

const SLICE_DEFAULT: SliceSettings = {
  layerHeight: 0.2,
  supports: 'build-plate',
  supportType: 'tree',
  supportAngle: 20,
  walls: 2,
  infillPct: 10,
  infillPattern: 'gyroid',
  filament: 'Bambu PLA Basic',
};

function Slice() {
  const projectId = useStore((s) => s.projectId);
  const printers = useStore((s) => s.printers);
  const printerId = useStore((s) => s.project?.printerId);
  const last = useStore((s) => (s.projectId ? s.lastSlice[s.projectId] : null));
  const [cfg, setCfg] = usePanelState<SliceSettings>('Slice.cfg', () => {
    try {
      return { ...SLICE_DEFAULT, ...JSON.parse(localStorage.getItem('forge.slice') || '{}') };
    } catch {
      return SLICE_DEFAULT;
    }
  });
  const [running, setRunning] = usePanelState('Slice.running', false);
  const [adaptive, setAdaptive] = usePanelState('Slice.adaptive', false);
  const [quality, setQuality] = usePanelState('Slice.quality', 0.25);
  const [adaptiveInfo, setAdaptiveInfo] = usePanelState<string | null>('Slice.adaptiveInfo', null);
  const [printOpen, setPrintOpen] = useState(false); // never restored: a print dialog must not reopen by itself
  const printerOnline = useStore((s) => !!s.printer?.online);
  const paintSlots = useStore((s) => (s.project?.paint && s.project.paint.versionId === s.project.activeVersion ? s.project.paint.slots.length : 0));
  const set = (p: Partial<SliceSettings>) => setCfg((c) => ({ ...c, ...p }));
  const run = async () => {
    if (!projectId) return;
    try {
      localStorage.setItem('forge.slice', JSON.stringify(cfg));
    } catch {
      /* ignore */
    }
    setRunning(true);
    let settings: SliceSettings = { ...cfg, variableLayers: undefined };
    if (adaptive) {
      const prof = await guard(() => api().studio.adaptiveLayers(projectId, quality));
      if (prof) {
        settings = { ...settings, variableLayers: prof.profile };
        setAdaptiveInfo(`${prof.layers} layers instead of ${prof.baselineLayers} at ${prof.baselineHeight} mm (${prof.savedPct >= 0 ? `${Math.round(prof.savedPct)}% fewer` : `${Math.round(-prof.savedPct)}% more, for detail`})`);
      }
    }
    const r = await guard(() => api().slicing.slice(projectId, settings));
    setRunning(false);
    if (r) {
      setState((s) => ({ lastSlice: { ...s.lastSlice, [projectId]: r }, showSupports: true }));
      toast(r.ok ? `Sliced: ${r.timeText}, ${r.filamentG.toFixed(1)} g` : 'Slicing failed; see warnings', r.ok ? undefined : 'error');
    }
  };
  return (
    <>
      <Head title="Slice" desc="Runs the real Bambu Studio engine headless. Supports appear in the viewer." />
      <CalibrationRunCard />
      <LayerColorsNote />
      <div className="field">
        <label>Printer</label>
        <select
          className="select"
          value={printerId}
          onChange={async (e) => projectId && setState({ project: await api().projects.update(projectId, { printerId: e.target.value }) })}
        >
          {printers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.id}
            </option>
          ))}
        </select>
      </div>
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <div className="field" style={{ flex: 1 }}>
          <label>Layer height</label>
          <select className="select" value={cfg.layerHeight} onChange={(e) => set({ layerHeight: Number(e.target.value) })}>
            {[0.08, 0.12, 0.16, 0.2, 0.24, 0.28].map((l) => (
              <option key={l} value={l}>
                {l.toFixed(2)} mm
              </option>
            ))}
          </select>
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label>Walls</label>
          <input className="input" type="number" min={1} max={8} value={cfg.walls} onChange={(e) => set({ walls: Number(e.target.value) })} />
        </div>
      </div>
      <div className="field">
        <label>Supports</label>
        <Seg value={cfg.supports} onChange={(v) => set({ supports: v })} options={[['none', 'None'], ['build-plate', 'Plate'], ['everywhere', 'All'], ['painted', 'Painted'], ['fins', 'Fins']]} />
        <button className="btn sm ghost" style={{ marginTop: 6 }} onClick={() => setState({ toolPanel: 'supports' })}>
          <Icon name="sparkle" size={12} /> Find optimal supports…
        </button>
      </div>
      {cfg.supports !== 'none' && (
        <div className="row" style={{ flexWrap: 'nowrap' }}>
          <div className="field" style={{ flex: 1 }}>
            <label>Type</label>
            <select className="select" value={cfg.supportType} onChange={(e) => set({ supportType: e.target.value as any })}>
              <option value="tree">Tree</option>
              <option value="normal">Normal</option>
            </select>
          </div>
          <div className="field" style={{ flex: 1 }}>
            <label>Threshold</label>
            <input className="input" type="number" min={0} max={90} value={cfg.supportAngle} onChange={(e) => set({ supportAngle: Number(e.target.value) })} />
          </div>
        </div>
      )}
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <div className="field" style={{ flex: 1 }}>
          <label>Infill %</label>
          <input className="input" type="number" min={0} max={100} value={cfg.infillPct} onChange={(e) => set({ infillPct: Number(e.target.value) })} />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label>Pattern</label>
          <select className="select" value={cfg.infillPattern} onChange={(e) => set({ infillPattern: e.target.value })}>
            {['gyroid', 'grid', 'cubic', 'honeycomb', 'lightning', 'adaptivecubic', 'crosshatch'].map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        </div>
      </div>
      <div className="field">
        <label>Filament</label>
        <select className="select" value={cfg.filament} onChange={(e) => set({ filament: e.target.value })}>
          {['Bambu PLA Basic', 'Bambu PLA Matte', 'Bambu PETG HF', 'Bambu ABS', 'Bambu ASA', 'Bambu TPU 95A', 'Bambu Support For PLA'].map((f) => (
            <option key={f}>{f}</option>
          ))}
        </select>
      </div>
      <details className="adv">
        <summary>Quality: adaptive layers, seam, ironing, texture</summary>
        <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button className={`switch ${adaptive ? 'on' : ''}`} onClick={() => setAdaptive(!adaptive)} />
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 550, fontSize: 12.5 }}>Adaptive layer height</div>
            <div className="help">Fine layers only where detail or gentle slopes show; thick layers elsewhere.</div>
          </div>
        </div>
        {adaptive && (
          <div className="field">
            <label>
              Detail <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>{quality < 0.34 ? 'fast' : quality < 0.67 ? 'balanced' : 'finest'}</span>
            </label>
            <input type="range" min={0} max={1} step={0.05} value={quality} style={{ width: '100%' }} onChange={(e) => setQuality(Number(e.target.value))} />
            {adaptiveInfo && <div className="help">{adaptiveInfo}</div>}
          </div>
        )}
        <div className="row" style={{ flexWrap: 'nowrap' }}>
          <div className="field" style={{ flex: 1 }}>
            <label>Seam</label>
            <select className="select" value={cfg.seam ?? 'aligned'} onChange={(e) => set({ seam: e.target.value as any })}>
              <option value="back">Hidden at back</option>
              <option value="aligned">Aligned</option>
              <option value="nearest">Nearest</option>
              <option value="random">Random</option>
            </select>
          </div>
          <div className="field" style={{ flex: 1 }}>
            <label>Ironing</label>
            <select className="select" value={cfg.ironing ?? 'none'} onChange={(e) => set({ ironing: e.target.value as any })}>
              <option value="none">Off</option>
              <option value="topmost">Top surface</option>
              <option value="top">All tops</option>
            </select>
          </div>
          <div className="field" style={{ flex: 1 }}>
            <label>Fuzzy skin</label>
            <select className="select" value={cfg.fuzzySkin ?? 'none'} onChange={(e) => set({ fuzzySkin: e.target.value as any })}>
              <option value="none">Off</option>
              <option value="external">Outside</option>
              <option value="all">All walls</option>
            </select>
          </div>
        </div>
        <div className="field">
          <label>Scarf seam</label>
          <select className="select" value={cfg.scarfSeam ?? 'off'} onChange={(e) => set({ scarfSeam: e.target.value as any })}>
            <option value="off">Off</option>
            <option value="outer">Outer walls (hides the seam on round parts)</option>
            <option value="all">All walls</option>
          </select>
          <div className="help">Ramps each wall's start and end into each other, so the seam line almost disappears. Best on curved surfaces; adds a little time.</div>
        </div>
      </details>
      {paintSlots > 1 && <div className="help" style={{ marginBottom: 8 }}>Multicolour: {paintSlots} painted AMS slots will be used.</div>}
      <button className="btn primary lg" style={{ width: '100%' }} disabled={running} onClick={run}>
        {running ? <span className="spin" /> : <Icon name="layers" size={16} />} {running ? 'Slicing…' : 'Slice'}
      </button>
      {last && last.ok && (
        <div className="card" style={{ marginTop: 12 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <b>{last.timeText}</b>
            <span>{last.filamentG.toFixed(1)} g</span>
            {last.cost && (
              <span title={`filament ${last.cost.filament.toFixed(2)} + electricity ${last.cost.electricity.toFixed(2)}`}>
                {money(last.cost.total, last.cost.currency)}
              </span>
            )}
            {last.supportG != null && <span style={{ color: 'var(--ink-3)' }}>supports {last.supportG.toFixed(1)} g</span>}
          </div>
          <button className="btn sm accent" style={{ marginTop: 8, marginRight: 6 }} onClick={() => setPrintOpen(true)} disabled={!printerOnline} title={printerOnline ? 'Send to your printer' : 'Connect your printer in Settings → Printer'}>
            <Icon name="play" size={13} /> Print
          </button>
          {last.warnings.length > 0 && (
            <ul className="warnlist" style={{ marginTop: 6 }}>
              {last.warnings.slice(0, 4).map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          <button className="btn sm" style={{ marginTop: 8 }} onClick={() => projectId && guard(() => api().slicing.openInBambu(projectId))}>
            <Icon name="open" size={14} /> Open in Bambu Studio
          </button>
          {projectId && <SellCard projectId={projectId} />}
        </div>
      )}
      {printOpen && projectId && <PrintDialog projectId={projectId} onClose={() => setPrintOpen(false)} />}
    </>
  );
}

const money = (n: number, cur: string) => {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur }).format(n);
  } catch {
    return `${n.toFixed(2)} ${cur}`;
  }
};

/** Print options; the main process then shows a native "Start this print?" confirmation. */
function PrintDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [useAms, setUseAms] = usePanelState('PrintDialog.useAms', true);
  const [bedLevel, setBedLevel] = usePanelState('PrintDialog.bedLevel', true);
  const [timelapse, setTimelapse] = usePanelState('PrintDialog.timelapse', false);
  const [busy, setBusy] = usePanelState('PrintDialog.busy', false);
  const row = (label: string, v: boolean, set: (b: boolean) => void) => (
    <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
      <button className={`switch ${v ? 'on' : ''}`} onClick={() => set(!v)} />
      <span style={{ fontSize: 12.5 }}>{label}</span>
    </div>
  );
  return (
    <div className="card" style={{ marginTop: 10, borderColor: 'var(--accent)' }}>
      <b>Send to printer</b>
      <div className="help" style={{ margin: '4px 0 10px' }}>Uploads the last slice to your printer. You'll confirm once more before it starts. Make sure the plate is clear.</div>
      {row('Use AMS', useAms, setUseAms)}
      {row('Bed levelling', bedLevel, setBedLevel)}
      {row('Timelapse', timelapse, setTimelapse)}
      <div className="row">
        <button
          className="btn accent sm"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            const r = await guard(() => api().printer.sendPrint(projectId, { plate: 1, useAms, bedLevel, timelapse }));
            setBusy(false);
            if (r) {
              toast(r.message, r.ok ? undefined : 'error');
              if (r.ok) onClose();
            }
          }}
        >
          {busy ? <span className="spin" /> : <Icon name="play" size={13} />} Continue
        </button>
        <button className="btn sm ghost" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}

export function ToolPanel() {
  const panel = useStore((s) => s.toolPanel);
  const vid = useStore((s) => s.project?.activeVersion);
  const body = {
    scale: <Scale key={vid} />,
    rotate: <Rotate />,
    layflat: <LayFlat />,
    cut: <Cut key={vid} />,
    symmetrize: <Symmetrize />,
    repair: <Repair />,
    hollow: <Hollow />,
    smooth: <Smooth key={vid} />,
    slice: <Slice />,
    analyze: <Analyze />,
    readiness: <ReadinessPanel />,
    assembly: <AssemblyPanel />,
    prints: <PrintLogPanel />,
    paint: <PaintPanel />,
    create: <CreatePanel />,
    media: <MediaPanel />,
    supports: <SupportsPanel />,
  }[panel as string];
  const wide = ['readiness', 'assembly', 'prints', 'paint', 'create', 'media', 'supports'].includes(panel as string);
  return (
    <div className="float glass tool-panel" style={wide ? { width: 340 } : undefined} onClick={(e) => e.stopPropagation()}>
      {body}
    </div>
  );
}
