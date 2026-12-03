import { useEffect, useState } from 'react';
import { api, guard, setState, toast, useStore } from '../lib/state';
import type { Calibration, FilamentCalibrationKind, SellerSettings } from '../../shared/types';
import type { DetectorState } from '../../shared/api';
import { DEFAULT_SELLER, quote } from '../../shared/seller';
import { dryLimit, dryingRecipe } from '../../shared/drying';
import { Icon } from './Icon';

/** Settings sections for the inventory, filament tuning, selling and on-device detector features. */

const FILAMENTS = ['Bambu PLA Basic', 'Bambu PLA Matte', 'Bambu PLA Silk', 'Bambu PETG HF', 'Bambu ABS', 'Bambu ASA', 'Bambu TPU 95A'];

// ---------------------------------------------------------------- AMS + stock + drying

export function AmsSection() {
  const settings = useStore((s) => s.settings)!;
  const printer = useStore((s) => s.printer);
  const [busy, setBusy] = useState(false);
  const upd = async (p: any) => setState({ settings: await api().settings.update(p) });
  const units = printer?.ams?.units ?? [];
  return (
    <>
      <h2 style={{ marginTop: 18, fontSize: 14 }}>AMS & stock</h2>
      <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <button className={`switch ${settings.amsSync !== false ? 'on' : ''}`} onClick={() => upd({ amsSync: settings.amsSync === false })} />
        <div>
          <div style={{ fontWeight: 550 }}>Keep spools in step with the AMS</div>
          <div className="help">
            With the printer connected, spools appear for what is loaded; Bambu RFID spools report what is left. After a print Forge sent, its grams come off the other spools
            automatically (or the printed share if it stopped early).
          </div>
        </div>
      </div>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <div className="field" style={{ width: 170 }}>
          <label>Warn when a spool is below</label>
          <div className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
            <input className="input" type="number" step={25} value={settings.lowStockG ?? 150} onChange={(e) => upd({ lowStockG: Number(e.target.value) })} />
            <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>g</span>
          </div>
        </div>
        <button
          className="btn sm"
          style={{ marginBottom: 12 }}
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            const r = await guard(() => api().inventory.syncAms());
            setBusy(false);
            if (r) toast(`AMS read: ${r.added} spool${r.added === 1 ? '' : 's'} added, ${r.updated} updated.`);
          }}
        >
          {busy ? <span className="spin" /> : <Icon name="refresh" size={12} />} Read the AMS now
        </button>
      </div>
      {units.map((u) => {
        const loaded = u.trays.filter((t) => t.type);
        const wet = u.humidityPct !== undefined ? loaded.filter((t) => u.humidityPct! > dryLimit(t.type ?? 'PLA')) : [];
        return (
          <div key={u.id} className="keyrow" style={{ alignItems: 'flex-start' }}>
            <span className={`badge ${wet.length ? 'warn' : 'good'}`}>AMS {String.fromCharCode(65 + u.id)}</span>
            <div style={{ flex: 1, fontSize: 12.5 }}>
              {u.humidityPct !== undefined ? `${Math.round(u.humidityPct)}% humidity` : 'humidity not reported'}
              {u.tempC !== undefined ? ` · ${u.tempC} °C` : ''}
              <div className="row" style={{ gap: 4, marginTop: 4 }}>
                {u.trays.map((t) => (
                  <span key={t.slot} title={`${t.subBrand ?? t.type ?? 'empty'}${t.remainPct !== undefined && t.remainPct >= 0 ? ` · ${t.remainPct}% left` : ''}`} className="swatch" style={{ background: t.color ?? 'transparent', border: '1px solid var(--line)' }} />
                ))}
              </div>
              {wet.length > 0 && (
                <div className="help" style={{ color: 'var(--warn, #b26a00)' }}>
                  Dry {[...new Set(wet.map((t) => t.type))].join(', ')} before long prints ({dryingRecipe(wet[0].type ?? 'PLA')}); damp filament strings, bubbles and prints weak.
                </div>
              )}
            </div>
          </div>
        );
      })}
    </>
  );
}

// ---------------------------------------------------------------- filament tuning (flow, PA, temperature, max flow)

const TUNE_TESTS: { kind: FilamentCalibrationKind; label: string; help: string; field: keyof Calibration; unit: string }[] = [
  { kind: 'flow1', label: 'Flow ratio · pass 1', help: 'Nine blocks from −20 % to +20 %: pick the smoothest top.', field: 'flowRatio', unit: '' },
  { kind: 'flow2', label: 'Flow ratio · pass 2', help: 'Ten blocks from 0 to −9 % around the pass-1 result.', field: 'flowRatio', unit: '' },
  { kind: 'pa', label: 'Pressure advance', help: 'A tower whose K rises with height: pick the height with the sharpest corners.', field: 'pressureAdvance', unit: 'K' },
  { kind: 'temp', label: 'Temperature tower', help: 'Blocks 5 °C apart: pick the best bridges and least stringing.', field: 'nozzleTempC', unit: '°C' },
  { kind: 'maxflow', label: 'Max volumetric speed', help: 'Speed rises with height: find where the wall starts to fail.', field: 'maxVolumetricSpeed', unit: 'mm³/s' },
];

export function FilamentTuningSection({ printerId }: { printerId: string }) {
  const [filament, setFilament] = useState('Bambu PLA Basic');
  const [cals, setCals] = useState<Calibration[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    api().calibration.list().then(setCals);
  }, []);
  const cal = cals.find((c) => c.printerId === printerId && c.filament === filament);
  return (
    <>
      <h2 style={{ marginTop: 22 }}>Filament tuning</h2>
      <p className="lead">
        Short test prints that tune one filament on this printer. Each makes its own project with the right settings: slice and print it, then enter what you see on the test's
        card. Saved values apply to every later slice with that filament. (Retraction is not offered: the Bambu Studio command line cannot change it by height.)
      </p>
      <div className="field">
        <label>Filament</label>
        <select className="select" value={filament} onChange={(e) => setFilament(e.target.value)}>
          {FILAMENTS.map((f) => (
            <option key={f}>{f}</option>
          ))}
        </select>
      </div>
      {TUNE_TESTS.map((t) => (
        <div key={t.kind} className="keyrow">
          <div className="who">
            <b>{t.label}</b>
            <span style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>{t.help}</span>
          </div>
          <span style={{ fontSize: 12, minWidth: 80, textAlign: 'right' }}>{cal?.[t.field] !== undefined ? `${cal[t.field]} ${t.unit}` : <span style={{ color: 'var(--ink-3)' }}>default</span>}</span>
          <button
            className="btn sm"
            disabled={!!busy}
            onClick={async () => {
              setBusy(t.kind);
              const r = await guard(() => api().calibration.makeFilamentTest(t.kind, filament));
              setBusy(null);
              if (r) {
                const { openProject, refreshProjects } = await import('../lib/state');
                await refreshProjects();
                await openProject(r.projectId);
                setState({ settingsOpen: false, toolPanel: 'slice' });
                toast(`Test project created. ${r.run.howToRead}`);
              }
            }}
          >
            {busy === t.kind ? <span className="spin" /> : null} Make test
          </button>
        </div>
      ))}
    </>
  );
}

// ---------------------------------------------------------------- selling

const MARKETS: [SellerSettings['marketplace'], string][] = [
  ['etsy', 'Etsy'],
  ['ebay', 'eBay'],
  ['shopify', 'Shopify'],
  ['amazon-handmade', 'Amazon Handmade'],
  ['direct', 'Direct / in person'],
];

export function SellingTab() {
  const settings = useStore((s) => s.settings)!;
  const s: SellerSettings = { ...DEFAULT_SELLER, ...(settings.seller ?? {}) };
  const upd = async (patch: Partial<SellerSettings>) => setState({ settings: await api().settings.update({ seller: { ...s, ...patch } }) });
  const num = (k: keyof SellerSettings, label: string, unit: string, step = 1) => (
    <div className="field" style={{ flex: 1, minWidth: 140 }}>
      <label>{label}</label>
      <div className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
        <input className="input" type="number" step={step} value={s[k] as number} onChange={(e) => upd({ [k]: Number(e.target.value) } as any)} />
        <span style={{ fontSize: 11.5, color: 'var(--ink-3)', minWidth: 24 }}>{unit}</span>
      </div>
    </div>
  );
  const example = quote({ filamentCost: 1.2, electricityCost: 0.05, hours: 2.5, currency: settings.currency }, s);
  return (
    <>
      <h2>Selling prints</h2>
      <p className="lead">
        The true cost of one item and a price that keeps your margin after marketplace fees. The slice card shows it for every model. Fees are from December 2026; check your
        marketplace's current fees.
      </p>
      <div className="field">
        <label>Where you sell</label>
        <div className="seg" style={{ flexWrap: 'wrap' }}>
          {MARKETS.map(([id, l]) => (
            <button key={id} className={s.marketplace === id ? 'on' : ''} onClick={() => upd({ marketplace: id })}>
              {l}
            </button>
          ))}
        </div>
      </div>
      {s.marketplace === 'etsy' && (
        <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button className={`switch ${s.offsiteAds ? 'on' : ''}`} onClick={() => upd({ offsiteAds: !s.offsiteAds })} />
          <span>Count Etsy offsite ads (15 % when a sale comes through them)</span>
        </div>
      )}
      <div className="row">
        {num('marginPct', 'Profit on top of cost', '%')}
        {num('shippingCharged', 'Shipping the buyer pays', settings.currency, 0.5)}
        {num('packaging', 'Packaging per item', settings.currency, 0.1)}
      </div>
      <div className="row">
        {num('labourMinutes', 'Your time per item', 'min')}
        {num('labourPerHour', 'Your hourly rate', `${settings.currency}/h`)}
        {num('failurePct', 'Prints that fail', '%')}
      </div>
      <div className="row">
        {num('machineCost', 'Printer price', settings.currency, 10)}
        {num('machineLifeHours', 'Printer lifetime', 'h', 100)}
        {num('maintenancePerHour', 'Parts & upkeep', `${settings.currency}/h`, 0.01)}
      </div>
      <div className="help" style={{ marginTop: 6 }}>
        Example, a 2.5 h print with 1.20 of filament: cost {example.costPerItem.toFixed(2)}, fees {example.fees.toFixed(2)}, suggested price{' '}
        <b>
          {settings.currency} {example.suggestedPrice.toFixed(2)}
        </b>{' '}
        (break-even {example.breakEvenPrice.toFixed(2)}).
      </div>
    </>
  );
}

// ---------------------------------------------------------------- on-device failure detector

export function DetectorSection() {
  const settings = useStore((s) => s.settings)!;
  const [st, setSt] = useState<DetectorState | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api().detector.status().then(setSt);
    return api().onDetector((e) => {
      if (e.kind === 'state') setSt(e.state);
      else setSt((x) => (x ? { ...x, setup: e.setup } : x));
    });
  }, []);
  const d = { enabled: false, intervalSec: 30, threshold: 0.38, ...(settings.detector ?? {}) };
  const upd = async (p: Partial<typeof d>) => setState({ settings: await api().settings.update({ detector: { ...d, ...p } }) });
  const setup = st?.setup;
  const working = busy || (setup && !setup.done && !setup.error && setup.fraction > 0 && setup.fraction < 1);
  return (
    <>
      <h2 style={{ marginTop: 22, fontSize: 14 }}>On-device failure detector</h2>
      <div className="help" style={{ marginBottom: 8 }}>
        A failure-detection model that runs on this Mac every {d.intervalSec} s while printing: free, nothing uploaded, faster than the AI check above. It alerts you (and your phone,
        with an ntfy topic); it never pauses or stops a print.
      </div>
      {!st?.ready ? (
        <div className="keyrow" style={{ alignItems: 'flex-start' }}>
          <span className="badge warn">not set up</span>
          <div style={{ flex: 1, fontSize: 12 }}>
            Needs onnxruntime and the open Obico model ({st ? `${Math.round(st.model_info.bytes / 1e6)} MB, ${st.model_info.license}` : '…'}). Forge shows exactly what it will
            download and asks first.
            {setup && (
              <div className="help" style={{ color: setup.error ? 'var(--bad, #c0392b)' : undefined }}>
                {setup.error ?? `${setup.stage}${setup.fraction > 0 && setup.fraction < 1 ? ` · ${Math.round(setup.fraction * 100)}%` : ''}`}
              </div>
            )}
          </div>
          <button
            className="btn sm primary"
            disabled={!!working}
            onClick={async () => {
              setBusy(true);
              const r = await guard(() => api().detector.setup());
              setBusy(false);
              if (r) setSt(r);
            }}
          >
            {working ? <span className="spin" /> : <Icon name="download" size={12} />} Set up
          </button>
        </div>
      ) : (
        <>
          <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button className={`switch ${d.enabled ? 'on' : ''}`} onClick={() => upd({ enabled: !d.enabled })} />
            <span style={{ fontWeight: 550 }}>Watch prints with the on-device detector</span>
          </div>
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <div className="field" style={{ flex: 1 }}>
              <label>Every (seconds)</label>
              <input className="input" type="number" min={10} max={300} step={5} value={d.intervalSec} onChange={(e) => upd({ intervalSec: Number(e.target.value) })} />
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label>Sensitivity</label>
              <select className="select" value={String(d.threshold)} onChange={(e) => upd({ threshold: Number(e.target.value) })}>
                <option value="0.25">High (more alerts)</option>
                <option value="0.38">Normal</option>
                <option value="0.55">Low (fewer alerts)</option>
              </select>
            </div>
          </div>
          {st.lastAt && (
            <div className="help">
              Last frame {new Date(st.lastAt).toLocaleTimeString()}: score {st.lastScore?.toFixed(2)}, trend {st.smoothed?.toFixed(2)} · <b>{st.level}</b>
            </div>
          )}
          {st.error && <div className="help">Last error: {st.error}</div>}
          <div className="row" style={{ marginTop: 6 }}>
            <button
              className="btn sm"
              onClick={async () => {
                const r = await guard(() => api().detector.tryImage());
                if (r) toast(`Score ${r.score.toFixed(2)}: ${r.score >= d.threshold * 2 ? 'looks like a failure' : r.score >= d.threshold ? 'something looks off' : 'looks fine'} (${r.detections.length} region${r.detections.length === 1 ? '' : 's'})`);
              }}
            >
              Try it on a photo
            </button>
            <button
              className="btn sm ghost"
              onClick={async () => {
                const r = await guard(() => api().detector.remove());
                if (r) {
                  setSt(r);
                  toast('Model moved to the Trash.');
                }
              }}
            >
              Remove model
            </button>
          </div>
        </>
      )}
    </>
  );
}
