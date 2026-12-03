import { useEffect, useMemo, useRef, useState } from 'react';
import { api, getState, guard, sendMessage, setActiveVersion, setState, toast, useStore, usePanelState, openMake, openScan } from '../lib/state';
import { renderMarkdown } from '../lib/markdown';
import type { ChatMessage, ChatPart, ModelVersion, SliceResult } from '../../shared/types';
import { Icon } from './Icon';
import { GenerateDrawer } from './GenerateDrawer';
import { OptionForm, defaultsFor } from './OptionForm';

const TOOL_LABELS: Record<string, string> = {
  project_state: 'Read project',
  list_capabilities: 'Checked provider options',
  estimate_cost: 'Estimated cost',
  provider_balance: 'Checked credits',
  mesh_edit: 'Edited mesh',
  run_mesh_python: 'Ran mesh script',
  analyze_printability: 'Checked printability',
  slice_model: 'Sliced in Bambu Studio',
  view_model: 'Looked at the model',
  set_active_version: 'Switched version',
  list_printers: 'Listed printers',
  set_printer: 'Changed printer',
  export_model: 'Exported',
  open_in_bambu: 'Opened Bambu Studio',
  bambu_screenshot: 'Looked at Bambu Studio',
  bambu_click: 'Clicked in Bambu Studio',
  bambu_drag: 'Dragged in Bambu Studio',
  bambu_scroll: 'Scrolled in Bambu Studio',
  bambu_type: 'Typed in Bambu Studio',
  bambu_key: 'Pressed a key in Bambu Studio',
  resolve_comment: 'Resolved a comment',
  readiness_check: 'Checked print readiness',
  apply_fix: 'Applied a fix',
  make_printable: 'Made it printable',
  thickness_check: 'Measured wall thickness',
  stability_check: 'Checked stability',
  protected_surfaces: 'Protected surfaces',
  test_print: 'Made a test print',
  suggest_seams: 'Found seams',
  plan_bed_split: 'Planned a bed split',
  split_into_parts: 'Split into parts',
  assembly_clearance: 'Checked part fit',
  slice_assembly: 'Sliced all parts',
  calibration: 'Calibration',
  printer_status: 'Checked the printer',
  print_history: 'Read print history',
  record_print_diagnosis: 'Saved a diagnosis',
  stringing_check: 'Checked stringing',
  strength_check: 'Checked strength',
  adaptive_layers: 'Planned adaptive layers',
  remove_background: 'Removed the background',
  generate_drafts: 'Made cheap drafts',
  compare_versions: 'Compared versions',
  paint_colors: 'Painted colours',
  add_feature: 'Added a feature',
  create_part: 'Created a part',
  filament_inventory: 'Checked filament',
  assembly_instructions: 'Wrote assembly guide',
  printer_camera: 'Looked through the printer camera',
  optimize_supports: 'Optimised supports',
  WebSearch: 'Searched the web',
  WebFetch: 'Read a web page',
  Read: 'Read a file',
  Glob: 'Listed files',
  Grep: 'Searched files',
};

function fmtTime(s: number) {
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}

function ModelCard({ versionId }: { versionId: string }) {
  const project = useStore((s) => s.project);
  const v: ModelVersion | undefined = project?.versions.find((x) => x.id === versionId);
  if (!v) return null;
  const active = project?.activeVersion === v.id;
  const e = v.stats?.extents;
  return (
    <div className="card model-card">
      <div className="preview">
        <Icon name="cube" size={30} stroke={1.4} />
      </div>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div className="title">
          {v.id} · {v.label}
        </div>
        <div className="sub">
          {e ? `${e.map((x) => x.toFixed(1)).join(' × ')} mm` : ''} {v.stats ? `· ${v.stats.faces.toLocaleString()} faces` : ''}
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          {!active && (
            <button className="btn sm" onClick={() => setActiveVersion(v.id)}>
              <Icon name="eye" size={14} /> Show
            </button>
          )}
          {active && <span className="badge good">In viewer</span>}
          <button className="btn sm ghost" onClick={() => setState({ toolPanel: 'slice' })}>
            <Icon name="layers" size={14} /> Slice
          </button>
        </div>
      </div>
    </div>
  );
}

function SliceCard({ r }: { r: SliceResult }) {
  const projectId = useStore((s) => s.projectId);
  return (
    <div className="card slice-card">
      <div className="row">
        <Icon name="layers" size={16} />
        <b>Bambu Studio slice</b>
        <span className={`badge ${r.ok ? 'good' : 'bad'}`}>{r.ok ? 'ok' : 'failed'}</span>
        <span style={{ marginLeft: 'auto', color: 'var(--ink-3)', fontSize: 12 }}>{r.printerId}</span>
      </div>
      {r.ok && (
        <div className="stats">
          <div className="stat">
            <div className="v">{r.timeText || fmtTime(r.timeSeconds)}</div>
            <div className="k">print time</div>
          </div>
          <div className="stat">
            <div className="v">{r.filamentG.toFixed(1)} g</div>
            <div className="k">filament</div>
          </div>
          <div className="stat">
            <div className="v">{r.supportG != null ? `${r.supportG.toFixed(1)} g` : '–'}</div>
            <div className="k">supports</div>
          </div>
          {r.cost && (
            <div className="stat">
              <div className="v">
                {(() => {
                  try {
                    return new Intl.NumberFormat(undefined, { style: 'currency', currency: r.cost!.currency }).format(r.cost!.total);
                  } catch {
                    return r.cost!.total.toFixed(2);
                  }
                })()}
              </div>
              <div className="k">cost</div>
            </div>
          )}
        </div>
      )}
      <div className="kv">
        <span>{r.settings.layerHeight} mm layers</span>
        <span>supports: {r.settings.supports}</span>
        <span>{r.settings.walls} walls</span>
        <span>{r.settings.infillPct}% {r.settings.infillPattern}</span>
      </div>
      {r.warnings.length > 0 && (
        <ul className="warnlist">
          {r.warnings.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}
      {r.report && (
        <div className="row" style={{ marginBottom: 10, gap: 6 }}>
          <span className={`badge ${r.report.missing.length ? (r.report.missing.some((i) => i.severity === 'red') ? 'bad' : 'warn') : 'good'}`}>
            {r.report.missing.length ? `${r.report.missing.length} dropped by slicer` : 'nothing dropped'}
          </span>
          <span className={`badge ${r.report.air.length ? (r.report.air.some((i) => i.severity === 'red') ? 'bad' : 'warn') : 'good'}`}>
            {r.report.air.length ? `${r.report.air.length} printing into air` : 'no printing into air'}
          </span>
          {r.stringing && (
            <span className={`badge ${r.stringing.risk === 'high' ? 'bad' : r.stringing.risk === 'medium' ? 'warn' : 'good'}`}>
              stringing {r.stringing.risk}
            </span>
          )}
          <span className={`badge ${r.report.smallLayers.length > 3 ? 'warn' : 'good'}`}>{r.report.smallLayers.length > 3 ? `${r.report.smallLayers.length} hot small layers` : 'cooling ok'}</span>
          <button className="btn sm ghost" onClick={() => setState({ viewMode: 'layers' })}>
            View layers
          </button>
        </div>
      )}
      <div className="row">
        <button className="btn sm primary" onClick={() => projectId && guard(() => api().slicing.openInBambu(projectId))}>
          <Icon name="open" size={14} /> Open in Bambu Studio
        </button>
        <button className="btn sm" onClick={() => setState({ showSupports: true })}>
          <Icon name="supports" size={14} /> Show supports
        </button>
      </div>
    </div>
  );
}

function CostCard({ part }: { part: Extract<ChatPart, { type: 'cost' }> }) {
  const providers = useStore((s) => s.providers);
  const keys = useStore((s) => s.keys);
  const prov = providers.find((p) => p.id === part.provider);
  const cap = prov?.capabilities.find((c) => c.id === part.capability);
  const awaiting = part.status === 'awaiting';
  const imageCount = Array.isArray(part.options.images) ? (part.options.images as unknown[]).length : 1;
  const prompt = typeof part.options.prompt === 'string' ? part.options.prompt : undefined;
  const baseOptions = Object.fromEntries(Object.entries(part.options).filter(([k]) => k !== 'images' && k !== 'prompt'));

  // editing state: provider + options, with a live price
  const [editing, setEditing] = usePanelState(`CostCard.${part.requestId}.editing`, false);
  const [provider, setProvider] = usePanelState(`CostCard.${part.requestId}.provider`, part.provider);
  const [options, setOptions] = usePanelState<Record<string, unknown>>(`CostCard.${part.requestId}.options`, baseOptions);
  const [est, setEst] = useState(part.estimate);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = usePanelState(`CostCard.${part.requestId}.busy`, false);
  const editProv = providers.find((p) => p.id === provider);
  const editCap = editProv?.capabilities.find((c) => c.id === part.capability);
  const changed = provider !== part.provider || JSON.stringify(options) !== JSON.stringify(baseOptions);

  useEffect(() => {
    if (!editing) return;
    let alive = true;
    api()
      .providers.estimate({ provider, capability: part.capability, options, images: Array(imageCount).fill('x.png'), prompt })
      .then((r) => {
        if (!alive) return;
        setEst(r.estimate);
        setProblems(r.problems);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [editing, provider, JSON.stringify(options)]);

  const switchProvider = (id: typeof provider) => {
    const p = providers.find((x) => x.id === id);
    const c = p?.capabilities.find((x) => x.id === part.capability);
    if (!c) return;
    setProvider(id);
    // the AI's choices only make sense for its provider; others start from their defaults
    setOptions(id === part.provider ? baseOptions : defaultsFor(c.fields));
  };

  const decide = async (ok: boolean) => {
    setBusy(true);
    try {
      await api().chat.resolveApproval(part.requestId, ok, ok && changed ? { provider, options } : undefined);
    } catch (e: any) {
      toast(String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error');
    } finally {
      setBusy(false);
    }
  };

  const shown = editing ? est : part.estimate;
  const entries = Object.entries(part.options).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length));
  return (
    <div className="card cost-card">
      <div className="head">
        <Icon name="sparkle" size={16} />
        {(editing ? editCap : cap)?.label ?? part.capability} · {(editing ? editProv : prov)?.name ?? part.provider}
        <span className="amount">
          {shown.amount}
          <small>{shown.unit}</small>
        </span>
      </div>
      {part.estimate.note && !editing && <div className="note">{part.estimate.note}</div>}

      {editing && awaiting ? (
        <div className="cost-edit">
          <div className="provider-tabs" style={{ marginBottom: 10 }}>
            {providers.map((p) => {
              const can = p.capabilities.some((c) => c.id === part.capability);
              const hasKey = keys.find((k) => k.name === p.id)?.set;
              return (
                <button
                  key={p.id}
                  className={`ptab ${p.id === provider ? 'on' : ''}`}
                  disabled={!can || !hasKey}
                  title={!can ? `${p.name} can't do this` : !hasKey ? `Add a ${p.name} key in Settings` : ''}
                  onClick={() => switchProvider(p.id)}
                >
                  <b>{p.name}</b>
                  <span>{!can ? 'not available' : !hasKey ? 'no key' : p.id === part.provider ? "AI's choice" : 'switch'}</span>
                </button>
              );
            })}
          </div>
          {editCap && <OptionForm fields={editCap.fields} values={options} onChange={setOptions} />}
          {problems.length > 0 && (
            <ul className="problems" style={{ marginBottom: 8 }}>
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
          {est.note && <div className="note">{est.note}</div>}
        </div>
      ) : (
        <div className="kv">
          {entries.slice(0, 16).map(([k, v]) => (
            <span key={k}>
              {k}: {Array.isArray(v) ? v.join(', ') : String(v)}
            </span>
          ))}
        </div>
      )}

      {awaiting ? (
        <div className="row">
          <button className="btn primary" disabled={busy || (editing && problems.length > 0)} onClick={() => decide(true)}>
            {busy ? <span className="spin" /> : <Icon name="check" size={15} />} Approve · {shown.amount} {shown.unit}
          </button>
          <button className="btn" disabled={busy} onClick={() => setEditing(!editing)}>
            <Icon name="settings" size={14} /> {editing ? 'Hide options' : 'Change model & options'}
          </button>
          {editing && changed && (
            <button
              className="btn ghost"
              onClick={() => {
                setProvider(part.provider);
                setOptions(baseOptions);
              }}
            >
              Reset
            </button>
          )}
          <button className="btn ghost" disabled={busy} onClick={() => decide(false)}>
            Decline
          </button>
        </div>
      ) : (
        <span className={`badge ${part.status === 'approved' ? 'good' : ''}`}>{part.status === 'approved' ? 'Approved' : 'Declined, nothing charged'}</span>
      )}
    </div>
  );
}

function Parts({ msg, live }: { msg: ChatMessage; live: boolean }) {
  // group consecutive tool chips into one "steps" block
  const blocks: (ChatPart | ChatPart[])[] = [];
  for (const p of msg.parts) {
    const last = blocks[blocks.length - 1];
    if (p.type === 'tool') {
      if (Array.isArray(last)) last.push(p);
      else blocks.push([p]);
    } else blocks.push(p);
  }
  return (
    <>
      {blocks.map((b, i) => {
        if (Array.isArray(b))
          return (
            <div className="steps" key={i}>
              {b.map((t) => {
                if (t.type !== 'tool') return null;
                const code = (t.input as any)?.code as string | undefined;
                const chip = (
                  <>
                    {t.status === 'running' ? <span className="spin" /> : t.status === 'error' ? <Icon name="x" size={13} /> : <Icon name="check" size={13} />}
                    <span className="label">{TOOL_LABELS[t.name.replace(/^mcp__forge__/, '')] ?? t.name}</span>
                    {t.summary && <span className="sum">{t.summary}</span>}
                  </>
                );
                if (code)
                  return (
                    <details key={t.id} className="step-code">
                      <summary className={`step ${t.status}`} title={t.summary}>
                        {chip}
                        <Icon name="chevDown" size={12} />
                      </summary>
                      <pre className="selectable">{code}</pre>
                    </details>
                  );
                return (
                  <div key={t.id} className={`step ${t.status}`} title={t.summary}>
                    {chip}
                  </div>
                );
              })}
            </div>
          );
        const p = b;
        if (p.type === 'text') return <div key={i} className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(p.text) }} />;
        if (p.type === 'image' || p.type === 'screenshot')
          return (
            <img
              key={i}
              className="shot"
              src={api().system.fileUrl(p.path)}
              style={p.type === 'image' ? { maxWidth: 220 } : undefined}
              onClick={() => setState({ lightbox: api().system.fileUrl(p.path) })}
            />
          );
        if (p.type === 'cost') return <CostCard key={i} part={p} />;
        if (p.type === 'model') return <ModelCard key={i} versionId={p.versionId} />;
        if (p.type === 'slice') return <SliceCard key={i} r={p.result} />;
        return null;
      })}
      {live && <span className="caret" />}
    </>
  );
}

function Message({ msg, live }: { msg: ChatMessage; live: boolean }) {
  if (msg.role === 'user') {
    const text = msg.parts.filter((p) => p.type === 'text').map((p: any) => p.text).join('\n');
    const imgs = msg.parts.filter((p) => p.type === 'image') as { path: string }[];
    return (
      <div className="msg user">
        <div className="bubble">
          {text}
          {imgs.length > 0 && (
            <div className="imgs">
              {imgs.map((im) => (
                <img key={im.path} src={api().system.fileUrl(im.path)} onClick={() => setState({ lightbox: api().system.fileUrl(im.path) })} />
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="msg assistant">
      <Parts msg={msg} live={live} />
    </div>
  );
}

const SUGGESTIONS = [
  'Check printability and fix what you can',
  'Scale it to 150 mm tall and slice for my printer',
  'Find the orientation that needs the fewest supports',
  'Open it in Bambu Studio and check the slice preview',
  'Cut it so it prints without supports on the front',
];

function Composer() {
  const project = useStore((s) => s.project);
  const projectId = useStore((s) => s.projectId);
  const busy = useStore((s) => (s.projectId ? s.busy[s.projectId] || (s.agentRunning[s.projectId] ? 'Thinking…' : null) : null));
  const settings = useStore((s) => s.settings);
  const pendingPins = useStore((s) => s.pendingPins);
  const [text, setText] = usePanelState('Composer.text', '');
  const [images, setImages] = usePanelState<string[]>('Composer.images', []);
  // model files dropped or pasted into the chat: shown at once, imported in the background
  const [files, setFiles] = usePanelState<ModelAttachment[]>('Composer.files', []);
  const patchFile = (id: string, patch: Partial<ModelAttachment>) => setFiles((xs) => xs.map((f) => (f.id === id ? { ...f, ...patch } : f)));
  const [drag, setDrag] = useState(false);
  const [models, setModels] = useState<{ value: string; displayName: string }[]>([]);
  const ta = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (settings?.backend === 'claude') {
      api()
        .ai.claudeModels()
        .then(setModels)
        .catch(() => setModels([{ value: settings.claudeModel, displayName: settings.claudeModel }]));
    } else if (settings?.backend === 'openai') {
      api()
        .ai.openaiModels()
        .then((m) => setModels(m.map((x) => ({ value: x, displayName: x }))))
        .catch(() => setModels([{ value: settings.openaiModel, displayName: settings.openaiModel }]));
    }
  }, [settings?.backend]);

  useEffect(() => {
    if (ta.current) {
      ta.current.style.height = 'auto';
      ta.current.style.height = `${Math.min(220, ta.current.scrollHeight)}px`;
    }
  }, [text]);

  const addFiles = async (files: File[]) => {
    const models = files
      .filter((f) => MODEL_RE.test(f.name))
      .map((f) => ({ id: Math.random().toString(36).slice(2, 10), name: f.name, size: f.size, status: 'importing' as const, file: f }));
    if (models.length) setFiles((xs) => [...xs, ...models.map(({ file: _f, ...m }) => m)]);
    const st = getState();
    let pid = st.projectId;
    if (!pid) {
      const p = await api().projects.create(files[0]?.name.replace(/\.[^.]+$/, '') || 'Untitled project', st.settings?.defaultPrinterId);
      const { openProject, refreshProjects } = await import('../lib/state');
      await refreshProjects();
      await openProject(p.id);
      pid = p.id;
    }
    const imgs: string[] = [];
    for (const f of files) {
      if (/\.(png|jpe?g|webp)$/i.test(f.name)) {
        const path = api().pathForFile(f);
        if (path) imgs.push(...(await api().inputs.importPaths(pid!, [path])));
        else imgs.push(await api().inputs.saveBuffer(pid!, f.name, await f.arrayBuffer()));
      } else if (MODEL_RE.test(f.name)) {
        const m = models.find((x) => x.file === f)!;
        const path = api().pathForFile(f);
        if (!path) {
          patchFile(m.id, { status: 'error', error: 'Could not read this file' });
          continue;
        }
        try {
          const proj = await api().models.importPath(pid!, path);
          patchFile(m.id, { status: 'done', versionId: proj.activeVersion });
        } catch (e: any) {
          patchFile(m.id, { status: 'error', error: String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') });
        }
      }
    }
    setImages((x) => [...x, ...imgs]);
  };

  const importing = files.some((f) => f.status === 'importing');
  const readyFiles = files.filter((f) => f.status === 'done');
  const submit = () => {
    if (importing) return; // wait for the model to be in the project
    if (busy && !text.trim()) return;
    if (!text.trim() && !images.length && !pendingPins.length && !readyFiles.length) return;
    // tell the AI which files the message is about (each import is already a model version)
    const attached = readyFiles.map((f) => `Attached ${f.name} (imported as ${f.versionId}).`).join('\n');
    const body = [attached, text.trim()].filter(Boolean).join('\n\n') || (readyFiles.length ? 'I attached a model.' : text);
    sendMessage(body, images);
    setText('');
    setImages([]);
    setFiles([]);
  };

  const modelValue = settings?.backend === 'openai' ? settings.openaiModel : settings?.claudeModel;
  const pins = project?.comments.filter((c) => pendingPins.includes(c.id)) ?? [];

  return (
    <div className="composer-wrap">
      <div
        className={`composer ${drag ? 'drag' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          addFiles([...e.dataTransfer.files]);
        }}
      >
        {(images.length > 0 || pins.length > 0 || files.length > 0) && (
          <div className="attachments">
            {files.map((f) => (
              <div key={f.id} className={`file-chip ${f.status}`} title={f.error ?? (f.versionId ? `Imported as ${f.versionId}` : 'Importing…')}>
                <div className="fi">{f.status === 'importing' ? <span className="spin" /> : <Icon name="cube" size={18} />}</div>
                <div className="fm">
                  <div className="fn">{f.name}</div>
                  <div className="fs">
                    {f.name.split('.').pop()!.toUpperCase()} · {fmtSize(f.size)}
                    {f.status === 'importing' ? ' · importing…' : f.status === 'done' ? ` · ${f.versionId}` : ` · ${f.error ?? 'failed'}`}
                  </div>
                </div>
                <button className="x" title="Remove from this message" onClick={() => setFiles((xs) => xs.filter((x) => x.id !== f.id))}>
                  ×
                </button>
              </div>
            ))}
            {images.map((im) => (
              <div className="attach" key={im}>
                <img src={api().system.fileUrl(im)} />
                <button className="x" onClick={() => setImages((x) => x.filter((y) => y !== im))}>
                  ×
                </button>
              </div>
            ))}
            {pins.map((c) => (
              <span key={c.id} className="pin-ref" title={c.shots?.length ? 'Sent with your view and a close-up of this spot' : undefined}>
                <span className="n">{c.n}</span>
                {c.shots?.[1] && <img className="pin-ref-img" src={api().system.fileUrl(c.shots[1])} alt="" />}
                {c.text.slice(0, 40)}
                <button onClick={() => setState((s) => ({ pendingPins: s.pendingPins.filter((x) => x !== c.id) }))}>×</button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={ta}
          rows={2}
          placeholder={project?.versions.length ? 'Ask Forge to edit, check or slice this model…' : 'Drop an image or describe what you want to print…'}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length) {
              e.preventDefault();
              addFiles(files);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="bar">
          <button
            className="icon-btn"
            title="Attach images"
            onClick={async () => {
              const st = getState();
              let pid = st.projectId;
              if (!pid) pid = (await (await import('../lib/state')).newProject()).id;
              const picked = await api().inputs.pickImages(pid!);
              setImages((x) => [...x, ...picked]);
            }}
          >
            <Icon name="plus" />
          </button>
          <button className="icon-btn" title="Generate 3D with a provider" onClick={() => setState({ generateOpen: true })}>
            <Icon name="sparkle" />
          </button>
          <button className="icon-btn" title="Import a model file" onClick={() => projectId && guard(() => api().models.importDialog(projectId))}>
            <Icon name="cube" />
          </button>
          <button
            className="icon-btn"
            title="Take photos with your iPhone"
            onClick={async () => {
              const { ensureProject } = await import('../lib/state');
              const p = await ensureProject();
              const r = await guard(() => api().printer.phoneStart(p.id));
              if (r) setState({ phone: r });
            }}
          >
            <Icon name="phone" />
          </button>
          <div className="grow" />
          <span className="select-pill" title="AI backend">
            <Icon name="bot" size={14} />
            {settings?.backend === 'openai' ? 'OpenAI' : 'Claude'}
            <select
              value={settings?.backend}
              onChange={async (e) => setState({ settings: await api().settings.update({ backend: e.target.value as any }) })}
            >
              <option value="claude">Claude (this Mac)</option>
              <option value="openai">OpenAI</option>
            </select>
          </span>
          <span className="select-pill" title="Model">
            {models.find((m) => m.value === modelValue)?.displayName ?? modelValue}
            <Icon name="chevDown" size={13} />
            <select
              value={modelValue}
              onChange={async (e) =>
                setState({
                  settings: await api().settings.update(settings?.backend === 'openai' ? { openaiModel: e.target.value } : { claudeModel: e.target.value }),
                })
              }
            >
              {models.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.displayName}
                </option>
              ))}
            </select>
          </span>
          {busy ? (
            <button className="send stop" title="Stop" onClick={() => projectId && api().chat.stop(projectId)}>
              <Icon name="stop" size={14} />
            </button>
          ) : (
            <button
              className="send"
              disabled={importing || (!text.trim() && !images.length && !pins.length && !readyFiles.length)}
              onClick={submit}
              title={importing ? 'Waiting for the model to import' : 'Send'}
            >
              <Icon name="send" size={16} stroke={2.2} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

const MODEL_RE = /\.(stl|obj|glb|gltf|ply|3mf|off)$/i;
interface ModelAttachment {
  id: string;
  name: string;
  size: number;
  status: 'importing' | 'done' | 'error';
  versionId?: string;
  error?: string;
}
const fmtSize = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

export function ChatPanel() {
  const messages = useStore((s) => s.messages);
  const project = useStore((s) => s.project);
  const busy = useStore((s) => (s.projectId ? s.busy[s.projectId] : null));
  const generateOpen = useStore((s) => s.generateOpen);
  const list = useRef<HTMLDivElement>(null);
  const lastId = messages[messages.length - 1]?.id;
  const lastLen = useMemo(() => JSON.stringify(messages[messages.length - 1]?.parts ?? []).length, [messages]);

  useEffect(() => {
    const el = list.current;
    if (!el) return;
    // always follow a message the user just sent (and the reply that starts after it); otherwise only when already near the bottom
    const last = messages[messages.length - 1];
    const prev = messages[messages.length - 2];
    const justSent = last?.role === 'user' || (last?.role === 'assistant' && prev?.role === 'user' && last.parts.length === 0);
    if (justSent || el.scrollHeight - el.scrollTop - el.clientHeight < 240) el.scrollTop = el.scrollHeight;
  }, [lastId, lastLen]);

  // jump to the latest message when switching projects
  useEffect(() => {
    requestAnimationFrame(() => {
      const el = list.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, [project?.id]);

  return (
    <section className="chat">
      <div className="chat-head drag-region">
        <div className="crumb">
          {project ? (
            <>
              <b>{project.name}</b> · {project.printerId?.replace(' 0.4 nozzle', '') ?? ''}
            </>
          ) : (
            'New project'
          )}
        </div>
        <div className="grow" />
        {project && (
          <button
            className="icon-btn no-drag"
            title="Start a fresh conversation (keeps the models)"
            onClick={async () => {
              if (!confirm('Clear this conversation? Models and versions are kept.')) return;
              await api().chat.newSession(project.id);
              setState({ messages: [] });
            }}
          >
            <Icon name="refresh" size={16} />
          </button>
        )}
      </div>
      <div className="messages" ref={list}>
        {messages.length === 0 && (
          <div style={{ padding: '40px 6px 0' }}>
            <div style={{ fontSize: 22, fontWeight: 680, letterSpacing: '-0.02em' }}>What are we printing?</div>
            <div style={{ color: 'var(--ink-3)', marginTop: 6, maxWidth: 420 }}>
              Drop a picture and Forge turns it into a printable model for your Bambu printer, then edits, checks and slices it with you.
            </div>
            <div className="suggest">
              <div className="hint">Try</div>
              {(project?.versions.length ? SUGGESTIONS : ['Turn my image into a 120 mm tall print', 'Make a keychain from this logo', 'Generate a low-poly fox figurine']).map((s) => (
                <button key={s} className="chip" onClick={() => sendMessage(s, [])}>
                  {s}
                </button>
              ))}
            </div>
            <div className="suggest">
              <div className="hint">Or make something (free, on this Mac)</div>
              {(
                [
                  ['A bracket, box or adapter with exact sizes', () => openMake('parts')],
                  ['Gridfinity bins, signs, organizers', () => openMake('makers')],
                  ['A photo as a multi-filament painting', () => openMake('photo')],
                  ['Scan a real object from photos', () => openScan()],
                ] as [string, () => void][]
              ).map(([l, go]) => (
                <button key={l} className="chip" onClick={go}>
                  {l}
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m, i) => (
          <Message key={m.id} msg={m} live={!!busy && i === messages.length - 1 && m.role === 'assistant'} />
        ))}
        {busy && messages[messages.length - 1]?.role !== 'assistant' && (
          <div className="steps">
            <div className="step">
              <span className="spin" /> {busy}
            </div>
          </div>
        )}
      </div>
      <Composer />
      {generateOpen && <GenerateDrawer />}
    </section>
  );
}
