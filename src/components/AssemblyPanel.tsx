import { useEffect, useMemo } from 'react';
import { api, guard, setState, toast, useStore, usePanelState } from '../lib/state';
import type { ConnectorSpec, ConnectorType, CutPlane, SeamSuggestion, Vec3 } from '../../shared/types';
import { Icon } from './Icon';

const CONNECTORS: { type: ConnectorType; label: string; hint: string }[] = [
  { type: 'dowel', label: 'Dowel pins', hint: 'Holes on both sides plus printed pins. Strongest, easy to align.' },
  { type: 'keyed', label: 'Keyed peg', hint: 'D-shaped peg: only fits one way and cannot twist.' },
  { type: 'peg', label: 'Peg', hint: 'Round peg printed on one part, socket in the other.' },
  { type: 'magnet', label: 'Magnets', hint: 'Pockets for magnets: removable parts.' },
  { type: 'screw', label: 'Screw', hint: 'Heat-set insert on one side, screw hole on the other.' },
  { type: 'none', label: 'Flat (glue)', hint: 'Flat faces only. Glue or plain stacking.' },
];

const AXIS_NORMAL: Record<'z' | 'x' | 'y', Vec3> = { z: [0, 0, 1], x: [1, 0, 0], y: [0, 1, 0] };

export function AssemblyPanel() {
  const project = useStore((s) => s.project);
  const view = useStore((s) => s.assemblyView);
  const version = project?.versions.find((v) => v.id === project.activeVersion);
  const [seams, setSeams] = usePanelState<SeamSuggestion[] | null>('AssemblyPanel.seams', null, { perVersion: true });
  const [cuts, setCuts] = usePanelState<CutPlane[]>('AssemblyPanel.cuts', [], { perVersion: true });
  const [axis, setAxis] = usePanelState<'z' | 'x' | 'y'>('AssemblyPanel.axis', 'z');
  const [pos, setPos] = usePanelState('AssemblyPanel.pos', 0, { perVersion: true });
  const [conn, setConn] = usePanelState<ConnectorSpec>('AssemblyPanel.conn', { type: 'dowel', diameterMm: 5, lengthMm: 14, clearanceMm: 0.2, count: 'auto', magnetHeightMm: 3, screw: 'M3' });
  const [busy, setBusy] = usePanelState<string | null>('AssemblyPanel.busy', null);
  const assemblies = project?.assemblies ?? [];
  const current = assemblies.find((a) => a.id === view?.id) ?? null;
  const b = version?.stats?.bounds;
  const range = b ? (axis === 'z' ? [b[0][2], b[1][2]] : axis === 'x' ? [b[0][0], b[1][0]] : [b[0][1], b[1][1]]) : [0, 100];

  useEffect(() => setPos(Math.round(((range[0] + range[1]) / 2) * 2) / 2), [axis, version?.id]);

  const draft: CutPlane = useMemo(() => {
    const o: Vec3 = [0, 0, 0];
    o[axis === 'x' ? 0 : axis === 'y' ? 1 : 2] = pos;
    return { origin: o, normal: AXIS_NORMAL[axis] };
  }, [axis, pos]);

  // preview planned cuts + the draft cut
  useEffect(() => {
    if (current) setState({ cutPreview: { planes: [], highlight: -1 } });
    else setState({ cutPreview: { planes: [...cuts, draft], highlight: cuts.length } });
    return () => setState({ cutPreview: { planes: [], highlight: -1 } });
  }, [cuts, draft, current?.id]);

  if (!project) return null;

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
        <h3 style={{ flex: 1 }}>Assembly Studio</h3>
        <button className="icon-btn" onClick={() => setState({ toolPanel: null, assemblyView: null })}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="desc">Split the model into parts that print flat without supports, with joints that line up, then glue or snap them together.</div>

      {assemblies.length > 0 && (
        <div className="field">
          <label>Your splits</label>
          <div className="cap-grid" style={{ marginBottom: 0 }}>
            <button className={`cap ${!current ? 'on' : ''}`} onClick={() => setState({ assemblyView: null })}>
              + New split
            </button>
            {assemblies.map((a) => (
              <button key={a.id} className={`cap ${current?.id === a.id ? 'on' : ''}`} onClick={() => setState({ assemblyView: { id: a.id, explode: 0.6 } })}>
                {a.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {current ? (
        <>
          <div className="field">
            <label>
              Exploded view <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>{Math.round((view?.explode ?? 0) * 100)}%</span>
            </label>
            <input type="range" min={0} max={1} step={0.01} value={view?.explode ?? 0} style={{ width: '100%' }} onChange={(e) => setState({ assemblyView: { id: current.id, explode: Number(e.target.value) } })} />
          </div>
          <div className="parts">
            {current.parts.map((p) => (
              <div key={p.id} className="part-row">
                <span className="part-id">{p.id === 'pin' ? '⌀' : p.id}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 550 }}>
                    {p.name} {p.count > 1 && <span style={{ color: 'var(--ink-3)' }}>×{p.count}</span>}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>{p.stats ? `${p.stats.extents.map((x) => x.toFixed(0)).join(' × ')} mm · ${p.stats.volumeCm3.toFixed(1)} cm³` : ''}</div>
                </div>
                {p.fitsBed === false ? <span className="badge bad">too big</span> : <span className="badge good">fits</span>}
              </div>
            ))}
          </div>
          <div className="kv" style={{ marginTop: 8 }}>
            <span>joints: {current.connector.type}</span>
            {current.connector.type !== 'none' && <span>⌀ {current.connector.diameterMm} mm</span>}
            <span>clearance {current.connector.clearanceMm} mm</span>
          </div>
          {current.warnings.length > 0 && (
            <ul className="warnlist">
              {current.warnings.slice(0, 5).map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          {current.plates && (
            <div className="card" style={{ margin: '8px 0' }}>
              <b>{current.plates.timeText}</b> · {current.plates.filamentG.toFixed(1)} g · {current.plates.plates} plate{current.plates.plates === 1 ? '' : 's'}
            </div>
          )}
          <div className="row">
            <button className="btn primary sm" disabled={!!busy} onClick={() => work('Slicing all parts…', async () => {
              const r = await api().assembly.plates(project.id, current.id);
              toast(`${r.plates} plate(s): ${r.timeText}, ${r.filamentG.toFixed(1)} g`);
            })}>
              {busy === 'Slicing all parts…' ? <span className="spin" /> : <Icon name="layers" size={13} />} Plate & slice all
            </button>
            {current.plates && (
              <button className="btn sm" onClick={() => guard(() => api().assembly.openPlates(project.id, current.id))}>
                <Icon name="open" size={13} /> Open in Bambu
              </button>
            )}
            <button className="btn sm ghost" disabled={!!busy} onClick={() => work('Checking fit…', async () => {
              const r = await api().assembly.clearance(project.id, current.id);
              toast(r.ok ? 'Parts are clear of each other.' : `${r.pairs.filter((x) => x.intersecting).length} overlapping pair(s), ${r.pairs.length} too close.`, r.ok ? undefined : 'error');
            })}>
              Check fit
            </button>
            <button
              className="btn sm ghost"
              disabled={!!busy}
              title="A small two-piece block with this joint, to print in minutes and check the fit before the big print"
              onClick={() =>
                work('Making a test-fit coupon…', async () => {
                  const r = await api().assembly.testFit(project.id, current.id);
                  setState({ project: r.project, assemblyView: null });
                  toast(r.note);
                })
              }
            >
              Test fit first
            </button>
            <button className="btn sm ghost" title="Delete this split" onClick={async () => {
              if (!confirm(`Delete "${current.name}"? The model itself is not changed.`)) return;
              await guard(() => api().assembly.remove(project.id, current.id));
              setState({ assemblyView: null });
            }}>
              <Icon name="trash" size={13} />
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="field">
            <label>Where to cut</label>
            <div className="row" style={{ marginBottom: 6 }}>
              <button className="btn sm" disabled={!!busy} onClick={() => work('Finding seams…', async () => setSeams(await api().assembly.seams(project.id)))}>
                {busy === 'Finding seams…' ? <span className="spin" /> : <Icon name="sparkle" size={13} />} Suggest seams
              </button>
              <button className="btn sm" disabled={!!busy} onClick={() => work('Planning…', async () => {
                const r = await api().assembly.bedSplit(project.id);
                setCuts(r.cuts);
                toast(r.reason || `${r.cuts.length} cut(s) to fit the bed`);
              })}>
                Fit the bed
              </button>
            </div>
            {seams && (
              <div className="seams">
                {seams.length === 0 && <div className="help">No natural seams found; place a cut manually.</div>}
                {seams.slice(0, 6).map((s, i) => (
                  <button key={i} className="seam" onClick={() => setCuts((c) => [...c, { origin: s.origin, normal: s.normal }])} title="Add this cut">
                    <Icon name="plus" size={12} />
                    <span style={{ flex: 1, textAlign: 'left' }}>{s.reason}</span>
                    <span style={{ color: 'var(--ink-4)' }}>{s.sectionAreaMm2.toFixed(0)} mm²</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="field">
            <label>Manual cut</label>
            <div className="seg" style={{ marginBottom: 8 }}>
              {(['z', 'x', 'y'] as const).map((a) => (
                <button key={a} className={axis === a ? 'on' : ''} onClick={() => setAxis(a)}>
                  {a === 'z' ? 'Horizontal' : a.toUpperCase()}
                </button>
              ))}
            </div>
            <input type="range" min={range[0]} max={range[1]} step={0.5} value={pos} style={{ width: '100%' }} onChange={(e) => setPos(Number(e.target.value))} />
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                {axis.toUpperCase()} = {pos.toFixed(1)} mm
              </span>
              <button className="btn sm" onClick={() => setCuts((c) => [...c, draft])}>
                <Icon name="plus" size={12} /> Add cut
              </button>
            </div>
          </div>
          {cuts.length > 0 && (
            <div className="field">
              <label>Cuts ({cuts.length})</label>
              {cuts.map((c, i) => (
                <div key={i} className="part-row" style={{ padding: '4px 6px' }}>
                  <span className="part-id">{i + 1}</span>
                  <span style={{ flex: 1, fontSize: 12 }}>
                    through ({c.origin.map((x) => x.toFixed(0)).join(', ')}), normal ({c.normal.map((x) => x.toFixed(2)).join(', ')})
                  </span>
                  <button className="icon-btn" onClick={() => setCuts((cs) => cs.filter((_, j) => j !== i))}>
                    <Icon name="x" size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="field">
            <label>Joints</label>
            <div className="conn-grid">
              {CONNECTORS.map((c) => (
                <button key={c.type} className={`conn ${conn.type === c.type ? 'on' : ''}`} title={c.hint} onClick={() => setConn((x) => ({ ...x, type: c.type, diameterMm: c.type === 'magnet' ? 6 : c.type === 'screw' ? 3 : x.diameterMm }))}>
                  {c.label}
                </button>
              ))}
            </div>
            <div className="help">{CONNECTORS.find((c) => c.type === conn.type)?.hint}</div>
          </div>
          {conn.type !== 'none' && (
            <div className="row" style={{ flexWrap: 'nowrap' }}>
              {conn.type !== 'screw' && (
                <div className="field" style={{ flex: 1 }}>
                  <label>⌀ mm</label>
                  <input className="input" type="number" step={0.5} value={conn.diameterMm} onChange={(e) => setConn({ ...conn, diameterMm: Number(e.target.value) })} />
                </div>
              )}
              {conn.type === 'magnet' ? (
                <div className="field" style={{ flex: 1 }}>
                  <label>Height mm</label>
                  <input className="input" type="number" step={0.5} value={conn.magnetHeightMm} onChange={(e) => setConn({ ...conn, magnetHeightMm: Number(e.target.value) })} />
                </div>
              ) : conn.type === 'screw' ? (
                <div className="field" style={{ flex: 1 }}>
                  <label>Screw</label>
                  <select className="select" value={conn.screw} onChange={(e) => setConn({ ...conn, screw: e.target.value as any })}>
                    <option>M2</option>
                    <option>M3</option>
                    <option>M4</option>
                  </select>
                </div>
              ) : (
                <div className="field" style={{ flex: 1 }}>
                  <label>Length mm</label>
                  <input className="input" type="number" step={1} value={conn.lengthMm} onChange={(e) => setConn({ ...conn, lengthMm: Number(e.target.value) })} />
                </div>
              )}
              <div className="field" style={{ flex: 1 }}>
                <label>Gap mm</label>
                <input className="input" type="number" step={0.05} value={conn.clearanceMm} onChange={(e) => setConn({ ...conn, clearanceMm: Number(e.target.value) })} />
              </div>
            </div>
          )}
          <button
            className="btn primary lg"
            style={{ width: '100%' }}
            disabled={!cuts.length || !!busy}
            onClick={() =>
              work('Splitting…', async () => {
                const a = await api().assembly.create(project.id, cuts, conn);
                setCuts([]);
                setSeams(null);
                setState({ assemblyView: { id: a.id, explode: 0.6 } });
                toast(`${a.parts.filter((p) => p.kind === 'part').length} parts ready`);
              })
            }
          >
            {busy === 'Splitting…' ? <span className="spin" /> : <Icon name="cut" size={15} />} {busy === 'Splitting…' ? 'Splitting…' : `Split into ${cuts.length ? cuts.length + 1 : '…'} parts`}
          </button>
        </>
      )}
    </>
  );
}
