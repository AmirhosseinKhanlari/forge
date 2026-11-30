import { useEffect, useState } from 'react';
import { api, getState, guard, setState, toast, useStore, usePanelState } from '../lib/state';
import { scene } from '../lib/sceneRef';
import { Icon } from './Icon';

const FILAMENTS = ['Bambu PLA Basic', 'Bambu PLA Matte', 'Bambu PETG HF', 'Bambu ABS', 'Bambu PLA Silk', 'Bambu TPU 95A'];
const SWATCHES = ['#f2efe8', '#1f1f1f', '#c8102e', '#ff8c1a', '#ffd23f', '#3fa34d', '#2f6fdb', '#7b3fbf', '#e85d9e', '#8a5a3c', '#9aa0a6', '#c9a227'];

/** AMS colour painting: brush or flood-fill faces with a filament slot, then slice multicolour. */
export function PaintPanel() {
  const project = useStore((s) => s.project);
  const ui = useStore((s) => s.paintUI);
  const version = project?.versions.find((v) => v.id === project.activeVersion);
  const [ready, setReady] = useState(false);
  const [band, setBand] = usePanelState<[number, number]>('PaintPanel.band', [0, 10]);
  const h = version?.stats?.extents[2] ?? 100;

  // enter / leave paint mode
  useEffect(() => {
    let alive = true;
    let loaded: Uint8Array | null = null;
    const pid = project?.id;
    const vid = version?.id;
    (async () => {
      const s = scene();
      if (!s || !project) return;
      await scene()?.ready().catch(() => {});
      const saved = await api().studio.readPaint(project.id).catch(() => null);
      if (!alive) return;
      const own = project.paint && project.paint.versionId === project.activeVersion ? project.paint.slots : [];
      const slots = own.length ? own : getState().paintUI.slots;
      setState((st) => ({ paintUI: { ...st.paintUI, slots } }));
      const n = s.beginPaint(saved ? new Uint8Array(saved) : null, slots.map((x) => x.color));
      loaded = s.paintedFaces()?.slice() ?? null;
      setReady(n > 0);
      setBand([Math.round(h * 0.8), Math.round(h)]);
    })();
    return () => {
      alive = false;
      // keep unsaved strokes when leaving the panel or the project
      const f = scene()?.paintedFaces();
      const st = getState();
      const versionChanged = st.projectId === pid && st.project?.activeVersion !== vid;
      if (pid && f && loaded && !versionChanged && (f.length !== loaded.length || f.some((x, i) => x !== loaded![i]))) {
        api()
          .studio.savePaint(pid, f.slice().buffer, st.paintUI.slots)
          .then(() => toast('Colour painting saved.'))
          .catch(() => {});
      }
      scene()?.endPaint();
      scene()?.setControlsEnabled(true);
    };
  }, [project?.id, version?.id]);

  useEffect(() => scene()?.setPaintColors(ui.slots.map((x) => x.color)), [JSON.stringify(ui.slots)]);

  if (!project || !version) return null;
  const set = (patch: Partial<typeof ui>) => setState((s) => ({ paintUI: { ...s.paintUI, ...patch } }));
  const setSlot = (i: number, patch: Partial<(typeof ui.slots)[number]>) => set({ slots: ui.slots.map((x, j) => (j === i ? { ...x, ...patch } : x)) });

  const save = async () => {
    const faces = scene()?.paintedFaces();
    if (!faces) return;
    const used = new Set(faces);
    const p = await guard(() => api().studio.savePaint(project.id, faces.slice().buffer, ui.slots));
    if (p) toast(`Painted with ${used.size} colour${used.size === 1 ? '' : 's'}. Slice to see per-colour grams.`);
  };

  return (
    <>
      <div className="row" style={{ marginBottom: 2 }}>
        <h3 style={{ flex: 1 }}>Paint colours (AMS)</h3>
        <button className="icon-btn" onClick={() => setState({ toolPanel: null })}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="desc">Paint regions with your AMS filaments. Free, and slicing turns it into a multicolour print.</div>
      {!ready && <div className="help">Preparing the model…</div>}

      <div className="field">
        <label>Filament slots</label>
        {ui.slots.map((s, i) => (
          <div key={i} className={`slot-row ${ui.slot === s.slot ? 'on' : ''}`} onClick={() => set({ slot: s.slot })}>
            <span className="slot-n">{s.slot}</span>
            <label className="swatch" style={{ background: s.color }}>
              <input type="color" value={s.color} onChange={(e) => setSlot(i, { color: e.target.value })} />
            </label>
            <select className="select" style={{ height: 28 }} value={s.name} onChange={(e) => setSlot(i, { name: e.target.value })} onClick={(e) => e.stopPropagation()}>
              {FILAMENTS.map((f) => (
                <option key={f}>{f}</option>
              ))}
            </select>
            {ui.slots.length > 2 && (
              <button className="icon-btn" onClick={(e) => (e.stopPropagation(), set({ slots: ui.slots.filter((_, j) => j !== i).map((x, k) => ({ ...x, slot: k + 1 })), slot: 1 }))}>
                <Icon name="x" size={12} />
              </button>
            )}
          </div>
        ))}
        {ui.slots.length < 8 && (
          <button className="btn sm ghost" onClick={() => set({ slots: [...ui.slots, { slot: ui.slots.length + 1, name: 'Bambu PLA Basic', color: SWATCHES[ui.slots.length % SWATCHES.length] }] })}>
            <Icon name="plus" size={12} /> Add slot
          </button>
        )}
      </div>

      <div className="field">
        <label>Tool</label>
        <div className="seg">
          <button className={ui.tool === 'brush' ? 'on' : ''} onClick={() => set({ tool: 'brush' })}>
            Brush
          </button>
          <button className={ui.tool === 'fill' ? 'on' : ''} onClick={() => set({ tool: 'fill' })}>
            Fill region
          </button>
        </div>
        <div className="help">{ui.tool === 'brush' ? 'Click and drag on the model. Hold Space or right-drag to rotate.' : 'Click a surface: fills until a sharp edge.'}</div>
      </div>
      {ui.tool === 'brush' ? (
        <div className="field">
          <label>
            Brush size <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>{ui.radius} mm</span>
          </label>
          <input type="range" min={0.5} max={25} step={0.5} value={ui.radius} style={{ width: '100%' }} onChange={(e) => set({ radius: Number(e.target.value) })} />
        </div>
      ) : (
        <div className="field">
          <label>
            Edge sharpness <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>{ui.angle}°</span>
          </label>
          <input type="range" min={5} max={80} step={1} value={ui.angle} style={{ width: '100%' }} onChange={(e) => set({ angle: Number(e.target.value) })} />
        </div>
      )}
      <div className="field">
        <label>Paint a height band with slot {ui.slot}</label>
        <div className="row" style={{ flexWrap: 'nowrap' }}>
          <input className="input" type="number" value={band[0]} onChange={(e) => setBand([Number(e.target.value), band[1]])} />
          <span>to</span>
          <input className="input" type="number" value={band[1]} onChange={(e) => setBand([band[0], Number(e.target.value)])} />
          <button className="btn sm" onClick={() => scene()?.paintBand(band[0], band[1], ui.slot - 1)}>
            Apply
          </button>
        </div>
      </div>
      <div className="row">
        <button className="btn primary sm" onClick={save}>
          Save paint
        </button>
        <button className="btn sm ghost" onClick={() => scene()?.paintBand(-1e6, 1e6, 0)}>
          Reset to slot 1
        </button>
        {project.paint && (
          <button
            className="btn sm ghost"
            onClick={async () => {
              await guard(() => api().studio.clearPaint(project.id));
              scene()?.paintBand(-1e6, 1e6, 0);
            }}
          >
            Remove paint
          </button>
        )}
      </div>
    </>
  );
}
