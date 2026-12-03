import { useEffect, useState } from 'react';
import { api, guard, setState, toast, useStore } from '../lib/state';
import type { Calibration, KeyName } from '../../shared/types';
import type { SystemStatus } from '../../shared/api';
import { Icon } from './Icon';
import { AmsSection, DetectorSection, FilamentTuningSection, SellingTab } from './SettingsExtras';

const KEY_INFO: { name: KeyName; label: string; url: string; hint: string }[] = [
  { name: 'meshy', label: 'Meshy', url: 'https://www.meshy.ai/settings/api', hint: 'msy_…' },
  { name: 'rodin', label: 'Hyper3D Rodin', url: 'https://hyper3d.ai/api-dashboard', hint: 'Rodin API key' },
  { name: 'tripo', label: 'Tripo', url: 'https://platform.tripo3d.ai/api-keys', hint: 'tsk_…' },
  { name: 'openai', label: 'OpenAI (optional)', url: 'https://platform.openai.com/api-keys', hint: 'sk-… only for the OpenAI backend' },
];

function Keys() {
  const keys = useStore((s) => s.keys);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [bal, setBal] = useState<Record<string, string>>({});
  const save = async (name: KeyName, value: string) => {
    const k = await guard(() => api().keys.set(name, value));
    if (k) {
      setState({ keys: k });
      setDraft((d) => ({ ...d, [name]: '' }));
      toast(value ? 'Key saved to your Keychain' : 'Key removed');
    }
  };
  const test = async (name: KeyName) => {
    if (name === 'openai') {
      const m = await guard(() => api().ai.openaiModels());
      if (m) setBal((b) => ({ ...b, [name]: `works · ${m.length} models` }));
      return;
    }
    const r = await guard(() => api().providers.balance(name as any));
    if (r) setBal((b) => ({ ...b, [name]: `${r.amount} ${r.unit}` }));
  };
  return (
    <>
      <h2>API keys</h2>
      <p className="lead">Keys are encrypted with your macOS Keychain and only used from this Mac to call each provider. Forge asks before every paid call.</p>
      {KEY_INFO.map((k) => {
        const st = keys.find((x) => x.name === k.name);
        return (
          <div className="keyrow" key={k.name}>
            <div className="who">
              <b>{k.label}</b>
              <a href={k.url} target="_blank" rel="noreferrer">
                Get a key ↗
              </a>
            </div>
            <input
              className="input"
              type="password"
              placeholder={st?.set ? `•••• ${st.hint}` : k.hint}
              value={draft[k.name] ?? ''}
              onChange={(e) => setDraft((d) => ({ ...d, [k.name]: e.target.value }))}
              onKeyDown={(e) => e.key === 'Enter' && draft[k.name] && save(k.name, draft[k.name])}
              autoComplete="off"
              spellCheck={false}
            />
            {draft[k.name] ? (
              <button className="btn primary sm" onClick={() => save(k.name, draft[k.name])}>
                Save
              </button>
            ) : st?.set ? (
              <>
                <button className="btn sm" onClick={() => test(k.name)}>
                  {bal[k.name] ?? 'Test'}
                </button>
                <button className="btn sm ghost" title="Remove key" onClick={() => save(k.name, '')}>
                  <Icon name="trash" size={14} />
                </button>
              </>
            ) : (
              <span className="badge">not set</span>
            )}
          </div>
        );
      })}
    </>
  );
}

function AI() {
  const settings = useStore((s) => s.settings)!;
  const [claude, setClaude] = useState<{ value: string; displayName: string; description: string }[]>([]);
  const [openai, setOpenai] = useState<string[]>([]);
  const [err, setErr] = useState('');
  useEffect(() => {
    api()
      .ai.claudeModels()
      .then(setClaude)
      .catch((e) => setErr(String(e.message ?? e)));
    api()
      .ai.openaiModels()
      .then(setOpenai)
      .catch(() => {});
  }, []);
  const upd = async (p: any) => setState({ settings: await api().settings.update(p) });
  return (
    <>
      <h2>AI reasoning</h2>
      <p className="lead">The chat agent that plans, edits and checks your models. Claude runs through the Claude Code login on this Mac, so no extra key or credits are needed.</p>
      <div className="field">
        <label>Backend</label>
        <div className="seg">
          <button className={settings.backend === 'claude' ? 'on' : ''} onClick={() => upd({ backend: 'claude' })}>
            Claude (this Mac)
          </button>
          <button className={settings.backend === 'openai' ? 'on' : ''} onClick={() => upd({ backend: 'openai' })}>
            OpenAI / ChatGPT
          </button>
        </div>
      </div>
      {settings.backend === 'claude' ? (
        <>
          <div className="field">
            <label>Claude model</label>
            <select className="select" value={settings.claudeModel} onChange={(e) => upd({ claudeModel: e.target.value })}>
              {claude.length === 0 && <option value={settings.claudeModel}>{settings.claudeModel}</option>}
              {claude.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.displayName}
                </option>
              ))}
            </select>
            <div className="help">{claude.find((m) => m.value === settings.claudeModel)?.description ?? (err ? `Could not list models: ${err}` : 'Models available to your Claude account.')}</div>
          </div>
          <div className="field">
            <label>Effort</label>
            <div className="seg">
              {(['low', 'medium', 'high', 'xhigh', 'max'] as const).map((e) => (
                <button key={e} className={settings.claudeEffort === e ? 'on' : ''} onClick={() => upd({ claudeEffort: e })}>
                  {e}
                </button>
              ))}
            </div>
            <div className="help">Higher effort thinks longer on tricky edits; lower is faster.</div>
          </div>
        </>
      ) : (
        <div className="field">
          <label>OpenAI model</label>
          {openai.length ? (
            <select className="select" value={settings.openaiModel} onChange={(e) => upd({ openaiModel: e.target.value })}>
              {openai.map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          ) : (
            <input className="input" value={settings.openaiModel} onChange={(e) => upd({ openaiModel: e.target.value })} />
          )}
          <div className="help">Needs an OpenAI key under API keys.</div>
        </div>
      )}
    </>
  );
}

function PrinterTab() {
  const printers = useStore((s) => s.printers);
  const settings = useStore((s) => s.settings)!;
  const project = useStore((s) => s.project);
  const [q, setQ] = useState('');
  const list = printers.filter((p) => p.id.toLowerCase().includes(q.toLowerCase()));
  const pick = async (id: string) => {
    setState({ settings: await api().settings.update({ defaultPrinterId: id }) });
    if (project) setState({ project: await api().projects.update(project.id, { printerId: id }) });
    toast(`Printer: ${id}`);
  };
  const current = project?.printerId ?? settings.defaultPrinterId;
  return (
    <>
      <CalibrationSection printerId={current} />
      <ConnectionSection />
      <h2 style={{ marginTop: 22 }}>Printer</h2>
      <p className="lead">Forge sizes, checks and slices for this printer using Bambu Studio's own profiles ({printers.length} found).</p>
      <input className="input" placeholder="Search printers…" value={q} onChange={(e) => setQ(e.target.value)} style={{ marginBottom: 10 }} />
      <div className="field" style={{ marginBottom: 12 }}>
        <label>Build plate</label>
        <div className="seg">
          {['Textured PEI Plate', 'Cool Plate', 'High Temp Plate', 'Engineering Plate'].map((pl) => (
            <button
              key={pl}
              className={(settings.plateType || 'Textured PEI Plate') === pl ? 'on' : ''}
              onClick={async () => setState({ settings: await api().settings.update({ plateType: pl }) })}
            >
              {pl.replace(' Plate', '')}
            </button>
          ))}
        </div>
        <div className="help">Written into every slice and project file, so Bambu Studio uses the right plate and bed temperature.</div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        {list.map((p) => (
          <button key={p.id} className={`ptab ${p.id === current ? 'on' : ''}`} onClick={() => pick(p.id)}>
            <b>{p.model.replace('Bambu Lab ', '')}</b>
            <span>
              {p.nozzle} mm nozzle · {p.bed.join(' × ')} mm
            </span>
          </button>
        ))}
      </div>
    </>
  );
}

const CAL_TESTS: { kind: 'overhang' | 'tolerance' | 'minFeature' | 'bridge'; label: string; field: keyof Omit<Calibration, 'printerId' | 'filament' | 'updatedAt'>; unit: string; help: string }[] = [
  { kind: 'overhang', label: 'Overhang', field: 'maxOverhangDeg', unit: '°', help: 'Steepest overhang that printed cleanly' },
  { kind: 'tolerance', label: 'Joint clearance', field: 'clearanceMm', unit: 'mm', help: 'Smallest gap where the pin came free' },
  { kind: 'minFeature', label: 'Smallest feature', field: 'minFeatureMm', unit: 'mm', help: 'Thinnest pin/wall that printed complete' },
  { kind: 'bridge', label: 'Bridging', field: 'maxBridgeMm', unit: 'mm', help: 'Longest bridge without sagging' },
];

function CalibrationSection({ printerId }: { printerId: string }) {
  const [filament, setFilament] = useState('Bambu PLA Basic');
  const [cals, setCals] = useState<Calibration[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    api().calibration.list().then(setCals);
  }, []);
  const cal = cals.find((c) => c.printerId === printerId && c.filament === filament);
  const [vals, setVals] = useState<Record<string, number>>({});
  useEffect(() => {
    setVals({
      maxOverhangDeg: cal?.maxOverhangDeg ?? 45,
      clearanceMm: cal?.clearanceMm ?? 0.2,
      minFeatureMm: cal?.minFeatureMm ?? 0.8,
      maxBridgeMm: cal?.maxBridgeMm ?? 20,
    });
  }, [cal?.updatedAt, printerId, filament]);
  return (
    <>
      <h2>Calibration</h2>
      <p className="lead">
        Print four small tests (about 5–10 min each) and enter what worked. Forge then uses your printer's real limits for support angles, minimum walls and joint gaps instead
        of generic ones. {cal ? `Last calibrated ${new Date(cal.updatedAt).toLocaleDateString()}.` : 'Not calibrated yet.'}
      </p>
      <div className="field">
        <label>Filament</label>
        <select className="select" value={filament} onChange={(e) => setFilament(e.target.value)}>
          {['Bambu PLA Basic', 'Bambu PLA Matte', 'Bambu PETG HF', 'Bambu ABS', 'Bambu ASA', 'Bambu TPU 95A'].map((f) => (
            <option key={f}>{f}</option>
          ))}
        </select>
      </div>
      {CAL_TESTS.map((t) => (
        <div key={t.kind} className="keyrow">
          <div className="who">
            <b>{t.label}</b>
            <span style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>{t.help}</span>
          </div>
          <input
            className="input"
            type="number"
            step={t.unit === '°' ? 5 : 0.05}
            value={vals[t.field] ?? ''}
            onChange={(e) => setVals((v) => ({ ...v, [t.field]: Number(e.target.value) }))}
            style={{ width: 90 }}
          />
          <span style={{ fontSize: 12, color: 'var(--ink-3)', width: 22 }}>{t.unit}</span>
          <button
            className="btn sm"
            disabled={!!busy}
            onClick={async () => {
              setBusy(t.kind);
              const r = await guard(() => api().calibration.makeTest(t.kind));
              setBusy(null);
              if (r) {
                toast(`Test piece added as a new project. ${r.howToRead}`);
                const { openProject, refreshProjects } = await import('../lib/state');
                await refreshProjects();
                await openProject(r.projectId);
                setState({ settingsOpen: false });
              }
            }}
          >
            {busy === t.kind ? <span className="spin" /> : null} Make test
          </button>
        </div>
      ))}
      <button
        className="btn primary sm"
        style={{ marginTop: 10 }}
        onClick={async () => {
          const c = await guard(() =>
            api().calibration.save({
              printerId,
              filament,
              maxOverhangDeg: vals.maxOverhangDeg,
              clearanceMm: vals.clearanceMm,
              minFeatureMm: vals.minFeatureMm,
              maxBridgeMm: vals.maxBridgeMm,
            }),
          );
          if (c) {
            setCals(await api().calibration.list());
            toast('Calibration saved; readiness checks and joints now use it.');
          }
        }}
      >
        Save calibration
      </button>
    </>
  );
}

function ConnectionSection() {
  const keys = useStore((s) => s.keys);
  const status = useStore((s) => s.printer);
  const [host, setHost] = useState('');
  const [serial, setSerial] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api()
      .printer.getConnection()
      .then((c) => {
        if (c) {
          setHost(c.host);
          setSerial(c.serial);
        }
      });
  }, []);
  const hasCode = keys.find((k) => k.name === 'bambu')?.set;
  return (
    <>
      <h2 style={{ marginTop: 22 }}>Printer connection</h2>
      <p className="lead">
        Optional and read-only: Forge shows live progress, temperatures and errors from your printer on the local network. It can never start, pause or stop a print. Find the IP,
        serial and access code on the printer under Settings → Network (LAN-only or Developer mode may be required on newer firmware).
      </p>
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <div className="field" style={{ flex: 1 }}>
          <label>IP address</label>
          <input className="input" placeholder="192.168.1.50" value={host} onChange={(e) => setHost(e.target.value.trim())} />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label>Serial number</label>
          <input className="input" value={serial} onChange={(e) => setSerial(e.target.value.trim())} />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label>Access code</label>
          <input className="input" type="password" placeholder={hasCode ? '•••• saved' : '8 digits'} value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" />
        </div>
      </div>
      <div className="row">
        <button
          className="btn primary sm"
          disabled={!host || !serial || busy}
          onClick={async () => {
            setBusy(true);
            if (code) setState({ keys: await api().keys.set('bambu', code) });
            setCode('');
            await api().printer.saveConnection({ host, serial });
            const s = await api().printer.connect();
            setState({ printer: s });
            setBusy(false);
            toast(s.online ? `Connected: ${s.state ?? 'online'}` : s.error ?? 'Could not connect', s.online ? undefined : 'error');
          }}
        >
          {busy ? <span className="spin" /> : null} Save & connect
        </button>
        {status && <span className={`badge ${status.online ? 'good' : 'warn'}`}>{status.online ? status.state ?? 'online' : 'offline'}</span>}
        {status?.error && <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>{status.error}</span>}
      </div>
      <MonitorSection />
    </>
  );
}

function MonitorSection() {
  const settings = useStore((s) => s.settings)!;
  const last = useStore((s) => s.monitor);
  const upd = async (m: any) => setState({ settings: await api().settings.update({ monitor: { ...settings.monitor, ...m } }) });
  return (
    <>
      <h2 style={{ marginTop: 22, fontSize: 14 }}>Print monitor</h2>
      <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <button className={`switch ${settings.monitor?.enabled ? 'on' : ''}`} onClick={() => upd({ enabled: !settings.monitor?.enabled })} />
        <div>
          <div style={{ fontWeight: 550 }}>Watch prints through the printer camera</div>
          <div className="help">
            While printing, Forge looks at a camera frame every few minutes (Claude Haiku, on your Claude plan) and alerts you about spaghetti, a detached part or blobs. It only
            alerts; it never pauses or stops the print.
          </div>
        </div>
      </div>
      {settings.monitor?.enabled && (
        <div className="row" style={{ flexWrap: 'nowrap' }}>
          <div className="field" style={{ flex: 1 }}>
            <label>Every (minutes)</label>
            <input className="input" type="number" min={1} max={30} value={settings.monitor.intervalMin} onChange={(e) => upd({ intervalMin: Number(e.target.value) })} />
          </div>
          <div className="field" style={{ flex: 2 }}>
            <label>Phone alerts via ntfy (optional topic)</label>
            <input
              className="input"
              placeholder="e.g. forge-a8f3k2 (install the ntfy app, subscribe to it)"
              value={settings.monitor.ntfyTopic ?? ''}
              onChange={(e) => upd({ ntfyTopic: e.target.value.trim() || undefined })}
            />
          </div>
        </div>
      )}
      {last && (
        <div className="help">
          Last check {new Date(last.at).toLocaleTimeString()}: <b>{last.verdict}</b> · {last.detail}
        </div>
      )}
      <DetectorSection />
    </>
  );
}

function FilamentTab() {
  const settings = useStore((s) => s.settings)!;
  const upd = async (p: any) => setState({ settings: await api().settings.update(p) });
  const spools = settings.spools ?? [];
  const setSpool = (id: string, patch: any) => upd({ spools: spools.map((x) => (x.id === id ? { ...x, ...patch } : x)) });
  return (
    <>
      <h2>Filament & costs</h2>
      <p className="lead">Every slice shows what the print costs. Track your spools and Forge warns you before a print needs more filament than you have.</p>
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <div className="field" style={{ flex: 1 }}>
          <label>Currency</label>
          <select className="select" value={settings.currency} onChange={(e) => upd({ currency: e.target.value })}>
            {['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'IRR', 'TRY', 'AED', 'JPY'].map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label>Electricity per kWh</label>
          <input className="input" type="number" step={0.01} value={settings.electricityPerKwh} onChange={(e) => upd({ electricityPerKwh: Number(e.target.value) })} />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label>Printer power (W)</label>
          <input className="input" type="number" step={5} value={settings.printerWatts} onChange={(e) => upd({ printerWatts: Number(e.target.value) })} />
        </div>
      </div>
      <h2 style={{ marginTop: 18, fontSize: 14 }}>Spools</h2>
      {spools.length === 0 && <div className="help" style={{ marginBottom: 8 }}>No spools yet. Without spools, prices default to typical Bambu prices (PLA ≈ 20 per kg).</div>}
      {spools.map((sp) => (
        <div key={sp.id} className="keyrow" style={{ gap: 6 }}>
          <label className="swatch" style={{ background: sp.color }}>
            <input type="color" value={sp.color} onChange={(e) => setSpool(sp.id, { color: e.target.value })} />
          </label>
          <select className="select" style={{ flex: 2 }} value={sp.name} onChange={(e) => setSpool(sp.id, { name: e.target.value })}>
            {['Bambu PLA Basic', 'Bambu PLA Matte', 'Bambu PLA Silk', 'Bambu PETG HF', 'Bambu ABS', 'Bambu ASA', 'Bambu TPU 95A', 'Bambu Support For PLA'].map((f) => (
              <option key={f}>{f}</option>
            ))}
          </select>
          <input className="input" style={{ flex: 1 }} type="number" title="grams left" value={sp.remainingG} onChange={(e) => setSpool(sp.id, { remainingG: Number(e.target.value) })} />
          <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>g</span>
          <input className="input" style={{ flex: 1 }} type="number" step={0.5} title="price per kg" value={sp.pricePerKg} onChange={(e) => setSpool(sp.id, { pricePerKg: Number(e.target.value) })} />
          <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>/kg</span>
          <input
            className="input"
            style={{ width: 54 }}
            type="number"
            step={0.1}
            title="TD (transmission distance, mm) for photo painting: print a TD card to measure it"
            placeholder="TD"
            value={sp.td ?? ''}
            onChange={(e) => setSpool(sp.id, { td: e.target.value ? Number(e.target.value) : undefined })}
          />
          <select className="select" style={{ width: 70 }} title="AMS slot" value={sp.amsSlot ?? ''} onChange={(e) => setSpool(sp.id, { amsSlot: e.target.value ? Number(e.target.value) : undefined })}>
            <option value="">—</option>
            {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
              <option key={n} value={n}>
                AMS {n}
              </option>
            ))}
          </select>
          <button className="icon-btn" onClick={() => upd({ spools: spools.filter((x) => x.id !== sp.id) })}>
            <Icon name="trash" size={13} />
          </button>
        </div>
      ))}
      <button
        className="btn sm"
        style={{ marginTop: 10 }}
        onClick={() => upd({ spools: [...spools, { id: Math.random().toString(36).slice(2, 9), name: 'Bambu PLA Basic', color: '#f2efe8', remainingG: 1000, pricePerKg: 20 }] })}
      >
        <Icon name="plus" size={12} /> Add spool
      </button>
      <AmsSection />
      <FilamentTuningSection printerId={settings.defaultPrinterId} />
    </>
  );
}

function General() {
  const settings = useStore((s) => s.settings)!;
  const [sys, setSys] = useState<SystemStatus | null>(null);
  useEffect(() => {
    api().system.status().then(setSys);
  }, []);
  const upd = async (p: any) => setState({ settings: await api().settings.update(p) });
  const check = (ok: boolean | undefined, label: string, fix?: React.ReactNode) => (
    <div className="keyrow">
      <span className={`badge ${ok ? 'good' : 'warn'}`}>{ok ? 'ready' : 'needs setup'}</span>
      <div style={{ flex: 1 }}>{label}</div>
      {!ok && fix}
    </div>
  );
  return (
    <>
      <h2>General</h2>
      <p className="lead">Appearance, computer use and system checks.</p>
      <div className="field">
        <label>Appearance</label>
        <div className="seg">
          {(['system', 'light', 'dark'] as const).map((t) => (
            <button key={t} className={settings.theme === t ? 'on' : ''} onClick={() => upd({ theme: t })}>
              {t[0].toUpperCase() + t.slice(1)}
            </button>
          ))}
        </div>
      </div>
      <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <button className={`switch ${settings.allowComputerUse ? 'on' : ''}`} onClick={() => upd({ allowComputerUse: !settings.allowComputerUse })} />
        <div>
          <div style={{ fontWeight: 550 }}>Let Forge operate Bambu Studio</div>
          <div className="help">Computer use: the agent can open your model in Bambu Studio, look at it and click around to check the slice. It only sees Bambu Studio and never starts a print.</div>
        </div>
      </div>
      <div className="field">
        <label>Projects folder</label>
        <input className="input" value={settings.projectsDir} readOnly />
      </div>
      <h2 style={{ marginTop: 20, fontSize: 14 }}>System</h2>
      {sys && (
        <>
          {check(sys.bambuInstalled, 'Bambu Studio installed (slicing, open in Bambu)')}
          {check(sys.pythonReady, 'Mesh engine (Python)', <code style={{ fontSize: 11 }}>npm run setup:python</code>)}
          {check(sys.computerUseHelper, 'Computer-use helper', <code style={{ fontSize: 11 }}>npm run setup:native</code>)}
          {check(
            sys.accessibility,
            'Accessibility permission (clicking in Bambu Studio)',
            <button
              className="btn sm"
              onClick={async () => {
                await api().system.requestPermissions().catch(() => null);
                api().system.openPrivacy('accessibility');
              }}
            >
              Request access
            </button>,
          )}
          {check(
            sys.screenRecording,
            'Screen Recording permission (Bambu screenshots)',
            <button
              className="btn sm"
              onClick={async () => {
                await api().system.requestPermissions().catch(() => null);
                api().system.openPrivacy('screen');
              }}
            >
              Request access
            </button>,
          )}
          {(!sys.accessibility || !sys.screenRecording) && (
            <div className="help" style={{ marginTop: 6 }}>
              Already turned on but still refused? Remove Forge from the list with "−", add /Applications/Forge.app with "+", then quit and
              reopen Forge.
            </div>
          )}
          {check(sys.freecad, 'FreeCAD (only for STEP export)')}
        </>
      )}
    </>
  );
}

export function SettingsModal() {
  const tab = useStore((s) => s.settingsOpen) || 'general';
  const tabs: [typeof tab, string, string][] = [
    ['keys', 'API keys', 'key'],
    ['ai', 'AI reasoning', 'bot'],
    ['printer', 'Printer', 'printer'],
    ['filament', 'Filament & costs', 'layers'],
    ['selling', 'Selling', 'share'],
    ['general', 'General', 'settings'],
  ];
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && setState({ settingsOpen: false })}>
      <div className="modal">
        <div className="modal-nav">
          {tabs.map(([id, label, icon]) => (
            <button key={id} className={`item ${tab === id ? 'on' : ''}`} onClick={() => setState({ settingsOpen: id })}>
              <Icon name={icon} size={16} /> {label}
            </button>
          ))}
        </div>
        <div className="modal-body">
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: -26 }}>
            <button className="icon-btn" onClick={() => setState({ settingsOpen: false })}>
              <Icon name="x" />
            </button>
          </div>
          {tab === 'keys' && <Keys />}
          {tab === 'ai' && <AI />}
          {tab === 'printer' && <PrinterTab />}
          {tab === 'filament' && <FilamentTab />}
          {tab === 'selling' && <SellingTab />}
          {tab === 'general' && <General />}
        </div>
      </div>
    </div>
  );
}
