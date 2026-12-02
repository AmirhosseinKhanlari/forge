import { useEffect } from 'react';
import { api, getState, guard, refreshSlice, setState, toast, useStore, usePanelState } from '../lib/state';
import { scene } from '../lib/sceneRef';
import type { FinsOptions, SupportCandidate } from '../../shared/types';
import { Icon } from './Icon';

type Mode = 'auto' | 'manual' | 'optimize' | 'fins';
const SUPPORT_COLORS = ['#d8d4cb', '#2f9e62', '#d64545']; // none, enforce, block

function sameBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function strategyText(s: SupportCandidate['strategy']) {
  return s === 'none' ? 'No supports' : s === 'fins' ? 'Support fins' : s === 'painted' ? 'Only where needed' : s === 'build-plate' ? 'Auto from plate' : 'Auto everywhere';
}

/** Supports: automatic, paint your own (enforce/block), or let Forge find the optimum by slicing every option. */
export function SupportsPanel() {
  const project = useStore((s) => s.project);
  const ui = useStore((s) => s.supportUI);
  const plan = useStore((s) => s.project?.supportPlan);
  const version = project?.versions.find((v) => v.id === project.activeVersion);
  const hasPaint = !!project?.supportPaint && project.supportPaint.versionId === project.activeVersion;
  const [mode, setMode] = usePanelState<Mode>('SupportsPanel.mode', hasPaint && project?.supportPaint?.source === 'manual' ? 'manual' : 'optimize');
  const [busy, setBusy] = usePanelState<string | null>('SupportsPanel.busy', null);
  const [reorient, setReorient] = usePanelState('SupportsPanel.reorient', true);
  const [thorough, setThorough] = usePanelState('SupportsPanel.thorough', false);

  // manual mode paints on a per-face copy of the model
  useEffect(() => {
    if (mode !== 'manual' || !project) return;
    let alive = true;
    let loaded: Uint8Array | null = null;
    const pid = project.id;
    const vid = version?.id;
    (async () => {
      await scene()?.ready().catch(() => {});
      const saved = await api().supports.readPaint(project.id).catch(() => null);
      if (!alive) return;
      scene()?.beginPaint(saved ? new Uint8Array(saved) : null, SUPPORT_COLORS);
      loaded = scene()?.paintedFaces()?.slice() ?? null;
    })();
    return () => {
      alive = false;
      // keep unsaved strokes: leaving the tab, the panel or the project saves them
      const f = scene()?.paintedFaces();
      const st = getState();
      const versionChanged = st.projectId === pid && st.project?.activeVersion !== vid;
      if (f && loaded && !versionChanged && !sameBytes(f, loaded)) {
        api()
          .supports.saveManual(pid, f.slice().buffer)
          .then((p) => {
            if (getState().projectId === pid) setState({ project: p });
            toast('Support painting saved.');
          })
          .catch(() => {});
      }
      scene()?.endPaint();
      scene()?.setControlsEnabled(true);
    };
  }, [mode, project?.id, version?.id]);

  // the viewer paints only while the Manual tab is open
  useEffect(() => {
    setState((s) => ({ supportUI: { ...s.supportUI, manual: mode === 'manual' } }));
    return () => setState((s) => ({ supportUI: { ...s.supportUI, manual: false } }));
  }, [mode]);

  if (!project || !version) return null;
  const set = (patch: Partial<typeof ui>) => setState((s) => ({ supportUI: { ...s.supportUI, ...patch } }));

  const work = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    try {
      await guard(fn);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <div className="row" style={{ marginBottom: 2 }}>
        <h3 style={{ flex: 1 }}>Supports</h3>
        <button className="icon-btn" onClick={() => setState({ toolPanel: null })}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="desc">Choose automatic supports, paint your own, or let Forge test every option and pick the least support that still prints cleanly.</div>
      <div className="seg" style={{ marginBottom: 12 }}>
        {(
          [
            ['optimize', 'Optimal'],
            ['fins', 'Fins'],
            ['manual', 'Manual'],
            ['auto', 'Automatic'],
          ] as const
        ).map(([m, l]) => (
          <button key={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>
            {l}
          </button>
        ))}
      </div>

      {mode === 'optimize' && (
        <>
          <div className="help" style={{ marginBottom: 10 }}>
            Forge tries several orientations (as is, upside down, the best tilts) with no supports, supports only where needed, auto supports and support fins. It slices every option
            in Bambu Studio and checks the real toolpaths. Options that print into air, drop details or touch protected surfaces are rejected, and the least support wins.
          </div>
          <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button className={`switch ${reorient ? 'on' : ''}`} onClick={() => setReorient(!reorient)} />
            <span style={{ fontSize: 12.5 }}>Allow turning the model (upside down, sideways, tilted)</span>
          </div>
          <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button className={`switch ${thorough ? 'on' : ''}`} onClick={() => setThorough(!thorough)} />
            <span style={{ fontSize: 12.5 }}>Thorough (more orientations, slower)</span>
          </div>
          <button
            className="btn primary lg"
            style={{ width: '100%' }}
            disabled={!!busy}
            onClick={() =>
              work('Optimising…', async () => {
                const p = await api().supports.optimize(project.id, { allowReorient: reorient, thorough });
                toast(p.summary);
              })
            }
          >
            {busy === 'Optimising…' ? <span className="spin" /> : <Icon name="sparkle" size={15} />} {busy === 'Optimising…' ? 'Testing options… (1–4 min)' : 'Find optimal supports'}
          </button>
          {plan && plan.candidates.length > 0 && (
            <>
              <div className="card" style={{ margin: '12px 0 8px' }}>
                <div style={{ fontSize: 12.5 }}>{plan.summary}</div>
                {plan.appliedVersion && <div className="help">Applied on {plan.appliedVersion}.</div>}
              </div>
              <div className="cand-list">
                {plan.candidates.map((c) => (
                  <div key={c.id} className={`cand ${c.ok ? 'ok' : 'bad'} ${plan.best === c.id ? 'best' : ''}`}>
                    <div className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
                      <span className={`badge ${c.ok ? 'good' : 'bad'}`}>{c.ok ? 'pass' : 'fail'}</span>
                      <b style={{ flex: 1, fontSize: 12.5 }}>
                        {c.orientation} · {strategyText(c.strategy)}
                      </b>
                      {plan.best === c.id && <span className="badge warn">best</span>}
                    </div>
                    <div className="cand-stats">
                      <span>{c.supportG.toFixed(1)} g support</span>
                      <span>{c.filamentG.toFixed(1)} g total</span>
                      <span>{c.timeText}</span>
                    </div>
                    {c.reasons.length > 0 && <div className="help">{c.reasons.join(' · ')}</div>}
                    {c.timeSeconds > 0 && (
                      <button
                        className={`btn sm ${plan.best === c.id ? 'primary' : ''}`}
                        disabled={!!busy}
                        onClick={() =>
                          work('Applying…', async () => {
                            const r = await api().supports.apply(project.id, c.id);
                            setState((s) => ({ project: r.project, lastSlice: { ...s.lastSlice, [project.id]: r.slice }, showSupports: true }));
                            toast(`Applied: ${r.slice.timeText}, ${(c.strategy === 'fins' ? c.supportG : r.slice.supportG ?? 0).toFixed(1)} g ${c.strategy === 'fins' ? 'of fins' : 'support'}`);
                          })
                        }
                      >
                        {busy === 'Applying…' ? <span className="spin" /> : null} Use this
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}

      {mode === 'fins' && <FinsTab projectId={project.id} versionId={version.id} busy={busy} work={work} />}

      {mode === 'manual' && (
        <>
          <div className="help" style={{ marginBottom: 10 }}>
            Paint <b style={{ color: SUPPORT_COLORS[1] }}>green</b> where supports must go and <b style={{ color: SUPPORT_COLORS[2] }}>red</b> where they must never touch. Then slice
            with "Only painted": supports appear only on green areas.
          </div>
          <div className="seg" style={{ marginBottom: 10 }}>
            <button className={ui.value === 1 ? 'on' : ''} onClick={() => set({ value: 1 })}>
              <span className="sw" style={{ display: 'inline-block', width: 9, height: 9, borderRadius: 3, background: SUPPORT_COLORS[1], marginRight: 5 }} />
              Support here
            </button>
            <button className={ui.value === 2 ? 'on' : ''} onClick={() => set({ value: 2 })}>
              <span className="sw" style={{ display: 'inline-block', width: 9, height: 9, borderRadius: 3, background: SUPPORT_COLORS[2], marginRight: 5 }} />
              Never here
            </button>
            <button className={ui.value === 0 ? 'on' : ''} onClick={() => set({ value: 0 })}>
              Erase
            </button>
          </div>
          <div className="seg" style={{ marginBottom: 10 }}>
            <button className={ui.tool === 'brush' ? 'on' : ''} onClick={() => set({ tool: 'brush' })}>
              Brush
            </button>
            <button className={ui.tool === 'fill' ? 'on' : ''} onClick={() => set({ tool: 'fill' })}>
              Fill region
            </button>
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
              <input type="range" min={5} max={80} value={ui.angle} style={{ width: '100%' }} onChange={(e) => set({ angle: Number(e.target.value) })} />
            </div>
          )}
          <div className="row" style={{ marginBottom: 8 }}>
            <button
              className="btn sm"
              disabled={!!busy}
              title="Start from what Forge computes: green where support is truly needed, red on protected areas"
              onClick={() =>
                work('Suggesting…', async () => {
                  const buf = await api().supports.suggested(project.id);
                  scene()?.beginPaint(new Uint8Array(buf), SUPPORT_COLORS);
                  toast('Painted where support is truly needed. Adjust, then save.');
                })
              }
            >
              <Icon name="sparkle" size={13} /> Suggest
            </button>
            <button className="btn sm ghost" onClick={() => scene()?.paintBand(-1e6, 1e6, 0)}>
              Clear
            </button>
          </div>
          <div className="row">
            <button
              className="btn primary sm"
              disabled={!!busy}
              onClick={() =>
                work('Saving…', async () => {
                  const f = scene()?.paintedFaces();
                  if (!f) return;
                  const p = await api().supports.saveManual(project.id, f.slice().buffer);
                  setState({ project: p });
                  toast('Support painting saved. Slice with "Only painted" to use it.');
                })
              }
            >
              Save painting
            </button>
            <button
              className="btn sm"
              disabled={!!busy}
              onClick={() =>
                work('Slicing…', async () => {
                  const f = scene()?.paintedFaces();
                  if (f) await api().supports.saveManual(project.id, f.slice().buffer);
                  const r = await api().slicing.slice(project.id, { supports: 'painted' });
                  setState((s) => ({ lastSlice: { ...s.lastSlice, [project.id]: r }, showSupports: true }));
                  toast(r.ok ? `Sliced with painted supports: ${r.timeText}, ${(r.supportG ?? 0).toFixed(1)} g support` : 'Slicing failed', r.ok ? undefined : 'error');
                })
              }
            >
              {busy === 'Slicing…' ? <span className="spin" /> : <Icon name="layers" size={13} />} Slice with only painted
            </button>
          </div>
        </>
      )}

      {mode === 'auto' && (
        <>
          <div className="help" style={{ marginBottom: 10 }}>Bambu Studio decides where supports go. Painted "never here" areas and protected surfaces are still respected.</div>
          <div className="row">
            {(
              [
                ['build-plate', 'Auto from plate'],
                ['everywhere', 'Auto everywhere'],
                ['none', 'No supports'],
              ] as const
            ).map(([s, l]) => (
              <button
                key={s}
                className="btn sm"
                disabled={!!busy}
                onClick={() =>
                  work('Slicing…', async () => {
                    const r = await api().slicing.slice(project.id, { supports: s });
                    setState((st) => ({ lastSlice: { ...st.lastSlice, [project.id]: r }, showSupports: true }));
                    refreshSlice(project.id);
                    toast(r.ok ? `${l}: ${r.timeText}, ${(r.supportG ?? 0).toFixed(1)} g support` : 'Slicing failed', r.ok ? undefined : 'error');
                  })
                }
              >
                {l}
              </button>
            ))}
          </div>
          {hasPaint && (
            <button className="btn sm ghost" style={{ marginTop: 10 }} onClick={() => guard(async () => setState({ project: await api().supports.clear(project.id) }))}>
              Remove painted supports ({getState().project?.supportPaint?.source})
            </button>
          )}
        </>
      )}
    </>
  );
}

const FIN_DEFAULTS: FinsOptions = { mode: 'auto', thresholdDeg: 45, gapMm: 0.2, tineDensity: 0, coverage: 100, pad: 'auto', sway: false };

/**
 * Support fins (support-fins by gittrahan, MIT): thin breakaway walls that stand 0.2 mm off the part,
 * held by one-layer tines, added to the model so the slicer's own supports stay off.
 */
function FinsTab(props: { projectId: string; versionId: string; busy: string | null; work: (label: string, fn: () => Promise<unknown>) => Promise<void> }) {
  const fins = useStore((s) => s.project?.fins);
  const current = fins && fins.versionId === props.versionId ? fins : undefined;
  const [o, setO] = usePanelState<FinsOptions>('SupportsPanel.fins', fins?.options ?? FIN_DEFAULTS);
  const set = (patch: Partial<FinsOptions>) => setO({ ...o, ...patch });
  const { busy, work, projectId } = props;
  const st = current?.stats;
  return (
    <>
      <div className="help" style={{ marginBottom: 10 }}>
        Thin walls that stand 0.2 mm off the part, held by one-layer <b>tines</b> that snap off. They're added to the model, so Bambu's supports stay off: less plastic, and the
        part only touches the fins at the tines. Best for parts printed tilted or on edge; very shallow overhangs are left to bridge.
      </div>
      <div className="field">
        <label>Placement</label>
        <div className="seg">
          <button className={o.mode === 'auto' ? 'on' : ''} onClick={() => set({ mode: 'auto' })}>
            Auto
          </button>
          <button className={o.mode === 'full' ? 'on' : ''} onClick={() => set({ mode: 'full' })} title="Walls under every overhang Auto leaves bare">
            Full coverage
          </button>
        </div>
      </div>
      <div className="field">
        <label>
          Overhang angle <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>{o.thresholdDeg}°</span>
        </label>
        <input type="range" min={30} max={70} step={1} value={o.thresholdDeg} style={{ width: '100%' }} onChange={(e) => set({ thresholdDeg: Number(e.target.value) })} />
      </div>
      <div className="field">
        <label>
          Gap to the part <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>{o.gapMm.toFixed(2)} mm{o.gapMm >= 0.3 ? ' (PETG)' : ''}</span>
        </label>
        <input type="range" min={0.1} max={0.4} step={0.05} value={o.gapMm} style={{ width: '100%' }} onChange={(e) => set({ gapMm: Number(e.target.value) })} />
      </div>
      <div className="field">
        <label>
          Wide-face coverage <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>{o.coverage ?? 100}%</span>
        </label>
        <input type="range" min={0} max={100} step={5} value={o.coverage ?? 100} style={{ width: '100%' }} onChange={(e) => set({ coverage: Number(e.target.value) })} />
      </div>
      <div className="field">
        <label>
          Tine grip <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>{o.tineDensity === 0 ? 'light' : o.tineDensity}</span>
        </label>
        <input type="range" min={0} max={100} step={5} value={o.tineDensity} style={{ width: '100%' }} onChange={(e) => set({ tineDensity: Number(e.target.value) })} />
      </div>
      <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <button className={`switch ${o.sway ? 'on' : ''}`} onClick={() => set({ sway: !o.sway })} />
        <span style={{ fontSize: 12.5 }}>Sway braces for tall, thin parts</span>
      </div>
      <div className="row" style={{ marginBottom: 10 }}>
        <button
          className="btn primary sm"
          disabled={!!busy}
          onClick={() =>
            work('Designing fins…', async () => {
              const p = await api().fins.generate(projectId, o);
              setState({ project: p, showSupports: true });
              toast(p.fins?.stats.summary ?? 'Fins made.');
            })
          }
        >
          {busy === 'Designing fins…' ? <span className="spin" /> : <Icon name="sparkle" size={13} />} {current ? 'Re-make fins' : 'Make fins'}
        </button>
        <button
          className="btn sm"
          disabled={!!busy || (!!current && !current.file)}
          title="Slice with the fins and Bambu's supports off, then check the toolpaths"
          onClick={() =>
            work('Slicing…', async () => {
              if (!current) setState({ project: await api().fins.generate(projectId, o) });
              const r = await api().slicing.slice(projectId, { supports: 'fins' });
              setState((s) => ({ lastSlice: { ...s.lastSlice, [projectId]: r }, showSupports: true }));
              const g = getState().project?.fins?.stats.grams ?? 0;
              toast(r.ok ? `Sliced with support fins: ${r.timeText}, ${g.toFixed(1)} g of fins` : 'Slicing failed', r.ok ? undefined : 'error');
            })
          }
        >
          {busy === 'Slicing…' ? <span className="spin" /> : <Icon name="layers" size={13} />} Slice with fins
        </button>
      </div>
      {st && current && (
        <div className="card" style={{ marginBottom: 8 }}>
          <div style={{ fontSize: 12.5, marginBottom: 4 }}>{st.summary}</div>
          {current.file && (
            <div className="cand-stats">
              <span>{st.walls} walls</span>
              <span>{st.tines} tines</span>
              <span>{st.grams.toFixed(1)} g</span>
            </div>
          )}
          {st.unserved > 0 && (
            <div className="help" style={{ color: 'var(--warn)' }}>
              {st.unserved} overhang{st.unserved === 1 ? ' is' : 's are'} too shallow for a fin this way up. Slice to check they bridge, try Full coverage, or tilt the part.
            </div>
          )}
          {st.protectedHits > 0 && <div className="help" style={{ color: 'var(--bad)' }}>Fins touch a protected area: re-orient or shrink the protected area.</div>}
          <button className="btn sm ghost" style={{ marginTop: 6 }} disabled={!!busy} onClick={() => guard(async () => setState({ project: await api().fins.remove(projectId) }))}>
            Remove fins
          </button>
        </div>
      )}
      {fins && !current && <div className="help">The fins were made for {fins.versionId}. Make them again for this version (slicing with fins does it for you).</div>}
      <div className="help" style={{ marginTop: 6 }}>
        Fins by{' '}
        <a href="https://github.com/gittrahan/support-fins" target="_blank" rel="noreferrer">
          support-fins
        </a>{' '}
        (MIT), run on your Mac.
      </div>
    </>
  );
}
