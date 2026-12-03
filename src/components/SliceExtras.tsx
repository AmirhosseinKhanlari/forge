import { useState } from 'react';
import { api, guard, setState, toast, useStore } from '../lib/state';
import type { PriceQuote } from '../../shared/types';
import { Icon } from './Icon';

/** Slice-panel cards: filament calibration result entry, AMS swaps by height, and the seller price. */

const money = (n: number, cur: string) => {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur }).format(n);
  } catch {
    return `${n.toFixed(2)} ${cur}`;
  }
};

export function CalibrationRunCard() {
  const project = useStore((s) => s.project);
  const run = project?.calibrationRun;
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);
  if (!project || !run) return null;
  const byHeight = run.kind === 'pa' || run.kind === 'maxflow';
  const label = byHeight ? 'Best height (mm, measured from the bed)' : run.kind === 'temp' ? 'Best block (1 = bottom)' : 'Number on the best block';
  return (
    <div className="card" style={{ marginBottom: 12, borderColor: 'var(--accent)' }}>
      <b>Calibration test · {run.filament}</b>
      <div className="help" style={{ margin: '4px 0 8px' }}>
        {run.description}
        <br />
        <b>How to read it:</b> {run.howToRead}
      </div>
      <details>
        <summary style={{ fontSize: 12, cursor: 'pointer' }}>Values on this test</summary>
        <div style={{ fontSize: 11.5, columns: 2, marginTop: 4 }}>
          {run.table.map((t) => (
            <div key={t.label}>
              {t.label}: {t.value}
              {run.unit ? ` ${run.unit}` : ''}
            </div>
          ))}
        </div>
      </details>
      <div className="row" style={{ flexWrap: 'nowrap', marginTop: 8, alignItems: 'flex-end' }}>
        <div className="field" style={{ flex: 1, margin: 0 }}>
          <label>{label}</label>
          <input className="input" type="number" step={byHeight ? 0.5 : 1} value={pick} onChange={(e) => setPick(e.target.value)} />
        </div>
        <button
          className="btn sm primary"
          disabled={busy || pick === ''}
          onClick={async () => {
            setBusy(true);
            const n = Number(pick);
            const r = await guard(() => api().calibration.finishFilamentTest(project.id, byHeight ? { heightMm: n } : { block: run.kind === 'temp' ? n : n }));
            setBusy(false);
            if (r) toast(r.text);
          }}
        >
          {busy ? <span className="spin" /> : <Icon name="check" size={12} />} Save result
        </button>
      </div>
      <div className="help">Print it from Bambu Studio or the Print button below; Forge never starts a print by itself.</div>
    </div>
  );
}

export function LayerColorsNote() {
  const project = useStore((s) => s.project);
  const lc = project?.layerColors;
  if (!project || !lc || lc.versionId !== project.activeVersion) return null;
  return (
    <div className="card" style={{ marginBottom: 10 }}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <b style={{ fontSize: 12.5 }}>Filament swaps by height</b>
        <button
          className="btn sm ghost"
          onClick={async () => {
            const p = await guard(() => api().paint.clearLayers(project.id));
            if (p) setState({ project: p });
          }}
        >
          Print in one colour
        </button>
      </div>
      <div className="row" style={{ gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
        {lc.changes.map((c) => {
          const slot = lc.slots.find((s) => s.slot === c.slot);
          return (
            <span key={`${c.zFrom}-${c.slot}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5 }}>
              <span className="swatch" style={{ background: slot?.color ?? '#888', width: 12, height: 12 }} /> AMS {c.slot} from {c.zFrom} mm
            </span>
          );
        })}
      </div>
      {lc.layerHeight && <div className="help">Slices with {lc.layerHeight} mm layers{lc.firstLayerHeight ? ` (first ${lc.firstLayerHeight} mm)` : ''}.</div>}
    </div>
  );
}

export function SellCard({ projectId }: { projectId: string }) {
  const [q, setQ] = useState<{ quote: PriceQuote; basis: string } | null>(null);
  const [items, setItems] = useState(1);
  const [busy, setBusy] = useState<string | null>(null);
  const load = async (n = items) => {
    setBusy('quote');
    const r = await guard(() => api().seller.quote(projectId, { items: n }));
    setBusy(null);
    if (r) setQ(r);
  };
  return (
    <details className="adv" style={{ marginTop: 8 }} onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && !q && load()}>
      <summary>Selling it? Price & listing</summary>
      <div className="row" style={{ flexWrap: 'nowrap', alignItems: 'flex-end' }}>
        <div className="field" style={{ width: 110, margin: 0 }}>
          <label>Items per plate</label>
          <input
            className="input"
            type="number"
            min={1}
            value={items}
            onChange={(e) => {
              const n = Math.max(1, Number(e.target.value) || 1);
              setItems(n);
              load(n);
            }}
          />
        </div>
        <button className="btn sm ghost" onClick={() => setState({ settingsOpen: 'selling' })}>
          Costs & marketplace…
        </button>
      </div>
      {busy === 'quote' && <span className="spin" />}
      {q && (
        <>
          <div style={{ fontSize: 18, fontWeight: 650, marginTop: 8 }}>
            {money(q.quote.suggestedPrice, q.quote.currency)} <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--ink-3)' }}>suggested on {q.quote.marketplace}</span>
          </div>
          <div className="help">
            Profit {money(q.quote.profit, q.quote.currency)} ({q.quote.marginPct}% on cost) · break-even {money(q.quote.breakEvenPrice, q.quote.currency)}
          </div>
          <table style={{ width: '100%', fontSize: 11.5, marginTop: 6 }}>
            <tbody>
              {q.quote.lines.map((l) => (
                <tr key={l.label} title={l.note}>
                  <td>{l.label}</td>
                  <td style={{ textAlign: 'right' }}>{l.amount.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="help">{q.basis}. Fees change; check your marketplace.</div>
        </>
      )}
      <button
        className="btn sm"
        style={{ marginTop: 8 }}
        disabled={!!busy}
        onClick={async () => {
          setBusy('listing');
          const r = await guard(() => api().seller.listing(projectId, { items }));
          setBusy(null);
          if (r) toast(`Listing pack saved: ${r.files.length} files (opened in Finder).`);
        }}
      >
        {busy === 'listing' ? <span className="spin" /> : <Icon name="image" size={12} />} Make listing pack (renders + text)
      </button>
    </details>
  );
}
