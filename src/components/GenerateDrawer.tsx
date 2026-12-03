import { useEffect, useMemo, useState } from 'react';
import { api, ensureProject, guard, sendMessage, setState, toast, useStore, usePanelState } from '../lib/state';
import type { CapabilityId, CostEstimate, ProviderId } from '../../shared/types';
import { Icon } from './Icon';
import { OptionForm, defaultsFor } from './OptionForm';
import { ScanCard } from './ScanCard';

const TAGLINES: Record<ProviderId, string> = {
  meshy: 'Print tools, multicolor, split',
  rodin: 'High-detail geometry, parts',
  tripo: 'Fast, smart low-poly, parts',
};

export function GenerateDrawer() {
  const providers = useStore((s) => s.providers);
  const keys = useStore((s) => s.keys);
  const settings = useStore((s) => s.settings);
  const project = useStore((s) => s.project);
  const [provider, setProvider] = usePanelState<ProviderId>('Generate.provider', settings?.defaultProvider ?? 'meshy');
  const prov = providers.find((p) => p.id === provider);
  const [capId, setCapId] = usePanelState<CapabilityId>('Generate.capId', 'image-to-3d');
  const cap = prov?.capabilities.find((c) => c.id === capId) ?? prov?.capabilities[0];
  const [values, setValues] = usePanelState<Record<string, unknown>>('Generate.values', {});
  const [prompt, setPrompt] = usePanelState('Generate.prompt', '');
  const [inputs, setInputs] = usePanelState<string[]>('Generate.inputs', []);
  const [selected, setSelected] = usePanelState<string[]>('Generate.selected', []);
  const [useModel, setUseModel] = usePanelState('Generate.useModel', true);
  const [est, setEst] = useState<{ estimate: CostEstimate; problems: string[] } | null>(null);
  const [drag, setDrag] = useState(false);
  const [balance, setBalance] = useState<string | null>(null);
  const [running, setRunning] = usePanelState('Generate.running', false);
  const [cutting, setCutting] = usePanelState('Generate.cutting', false);
  const hasKey = keys.find((k) => k.name === provider)?.set;

  useEffect(() => {
    if (cap) setValues(defaultsFor(cap.fields));
  }, [provider, cap?.id]);

  useEffect(() => {
    if (prov && !prov.capabilities.some((c) => c.id === capId)) setCapId(prov.capabilities[0].id);
  }, [provider]);

  useEffect(() => {
    if (!project) return;
    api()
      .inputs.list(project.id)
      .then((l) => {
        setInputs(l);
        setSelected((s) => (s.length ? s.filter((x) => l.includes(x)) : l.slice(0, 1)));
      });
  }, [project?.id]);

  useEffect(() => {
    setBalance(null);
    if (!hasKey) return;
    api()
      .providers.balance(provider)
      .then((b) => setBalance(`${b.amount} ${b.unit}`))
      .catch(() => setBalance(null));
  }, [provider, hasKey]);

  const req = useMemo(() => {
    if (!cap) return null;
    const needImgs = cap.inputs.images && cap.inputs.images !== 'none';
    return {
      provider,
      capability: cap.id,
      options: values,
      prompt: cap.inputs.prompt && cap.inputs.prompt !== 'none' && prompt.trim() ? prompt.trim() : undefined,
      images: needImgs ? (cap.inputs.images === 'one' ? selected.slice(0, 1) : selected.slice(0, cap.inputs.maxImages ?? 4)) : undefined,
      modelPath: cap.inputs.model && cap.inputs.model !== 'none' && useModel && project?.activeVersion ? '(current model)' : undefined,
    };
  }, [provider, cap, values, prompt, selected, useModel, project?.activeVersion]);

  useEffect(() => {
    if (!req) return;
    api()
      .providers.estimate(req as any)
      .then(setEst)
      .catch(() => setEst(null));
  }, [JSON.stringify(req)]);

  const addFiles = async (files: File[]) => {
    const p = await ensureProject(files[0]?.name.replace(/\.[^.]+$/, ''));
    const paths = files.map((f) => api().pathForFile(f)).filter(Boolean);
    const added = await api().inputs.importPaths(p.id, paths);
    setInputs((x) => [...added, ...x]);
    setSelected((s) => (cap?.inputs.images === 'one' ? added.slice(0, 1) : [...added, ...s]));
  };

  const go = async () => {
    if (!req || !cap) return;
    const p = await ensureProject(prompt.slice(0, 40) || undefined);
    const finalReq: any = { ...req };
    if (finalReq.modelPath) {
      const v = p.versions.find((x) => x.id === p.activeVersion);
      finalReq.modelPath = v ? `${p.dir}/${v.file}` : undefined;
      if (v?.provider?.id === provider) finalReq.inputTaskId = v.provider.taskId;
    }
    setRunning(true);
    setState({ generateOpen: false });
    toast(`${prov?.name}: started ${cap.label}. Progress shows in the viewer.`);
    await guard(() => api().providers.generate(p.id, finalReq));
    setRunning(false);
  };

  if (!prov || !cap) return null;
  const needsImages = cap.inputs.images && cap.inputs.images !== 'none';
  const needsPrompt = cap.inputs.prompt && cap.inputs.prompt !== 'none';
  const needsModel = cap.inputs.model && cap.inputs.model !== 'none';
  const problems = est?.problems ?? [];

  return (
    <div className="drawer">
      <div className="drawer-head">
        <Icon name="sparkle" />
        <h2>Generate</h2>
        <span style={{ color: 'var(--ink-3)', fontSize: 12 }}>with your own provider key</span>
        <div style={{ flex: 1 }} />
        <button className="icon-btn" onClick={() => setState({ generateOpen: false })}>
          <Icon name="x" />
        </button>
      </div>
      <div className="drawer-body">
        <ScanCard />
        <div className="provider-tabs">
          {providers.map((p) => (
            <button key={p.id} className={`ptab ${p.id === provider ? 'on' : ''}`} onClick={() => setProvider(p.id)}>
              <b>{p.name}</b>
              <span>{keys.find((k) => k.name === p.id)?.set ? TAGLINES[p.id] : 'No key yet'}</span>
            </button>
          ))}
        </div>
        <div className="cap-grid">
          {prov.capabilities.map((c) => (
            <button key={c.id} className={`cap ${c.id === cap.id ? 'on' : ''}`} onClick={() => setCapId(c.id)} title={c.description}>
              {c.label}
            </button>
          ))}
        </div>
        <div style={{ color: 'var(--ink-3)', fontSize: 12.5, margin: '-4px 0 14px' }}>{cap.description}</div>

        {needsImages && (
          <div
            className={`dropzone ${drag ? 'drag' : ''}`}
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
            <div>
              Drop {cap.inputs.images === 'one' ? 'an image' : `up to ${cap.inputs.maxImages ?? 4} images`} here, or{' '}
              <a
                href="#"
                onClick={async (e) => {
                  e.preventDefault();
                  const p = await ensureProject();
                  const picked = await api().inputs.pickImages(p.id);
                  setInputs((x) => [...picked, ...x]);
                  setSelected((s) => (cap.inputs.images === 'one' ? picked.slice(0, 1) : [...picked, ...s]));
                }}
              >
                choose files
              </a>
            </div>
            {selected.length > 0 && project && (
              <div className="row" style={{ justifyContent: 'center', marginTop: 8 }}>
                <button
                  className="btn sm"
                  disabled={cutting}
                  title="Free, on-device: cut the subject out so the 3D model only contains it"
                  onClick={async () => {
                    setCutting(true);
                    const out: string[] = [];
                    for (const f of selected) {
                      const c = await guard(() => api().studio.cutout(project.id, f));
                      if (c) out.push(c);
                    }
                    setCutting(false);
                    if (out.length) {
                      setInputs((x) => [...out, ...x.filter((y) => !out.includes(y))]);
                      setSelected(out);
                      toast('Background removed');
                    }
                  }}
                >
                  {cutting ? <span className="spin" /> : <Icon name="sparkle" size={13} />} Remove background (free)
                </button>
              </div>
            )}
            {inputs.length > 0 && (
              <div className="thumbs">
                {inputs.slice(0, 12).map((f) => (
                  <div
                    key={f}
                    className={`t ${selected.includes(f) ? 'on' : ''}`}
                    onClick={() =>
                      setSelected((s) =>
                        cap.inputs.images === 'one' ? [f] : s.includes(f) ? s.filter((x) => x !== f) : [...s, f].slice(0, cap.inputs.maxImages ?? 4),
                      )
                    }
                  >
                    <img src={api().system.fileUrl(f)} />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {needsPrompt && (
          <div className="field">
            <label>Prompt {cap.inputs.prompt === 'optional' && <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>optional</span>}</label>
            <textarea className="textarea" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Describe the object, style, material…" />
          </div>
        )}
        {needsModel && (
          <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button className={`switch ${useModel ? 'on' : ''}`} onClick={() => setUseModel(!useModel)} />
            <div style={{ fontSize: 12.5 }}>
              Use the model in the viewer {project?.activeVersion ? `(${project.activeVersion})` : '(none yet)'}
            </div>
          </div>
        )}
        <OptionForm fields={cap.fields} values={values} onChange={setValues} />
      </div>
      <div className="drawer-foot">
        <div style={{ minWidth: 0, flex: 1 }}>
          {!hasKey ? (
            <div style={{ fontSize: 12.5 }}>
              Add your {prov.name} API key to generate.{' '}
              <a href="#" onClick={(e) => (e.preventDefault(), setState({ settingsOpen: 'keys' }))}>
                Open API keys
              </a>
            </div>
          ) : problems.length ? (
            <ul className="problems">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          ) : (
            <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
              {est?.estimate.note ?? 'Charged by the provider when the task starts.'}
              {balance && <div>Balance: {balance}</div>}
            </div>
          )}
        </div>
        {cap.id === 'image-to-3d' && keys.filter((k) => k.set && k.name !== 'openai' && k.name !== 'bambu').length > 0 && (
          <button
            className="btn lg"
            title="Cheap drafts from your providers; the AI compares them with your photo and keeps the best"
            disabled={!selected.length}
            onClick={async () => {
              const p = await ensureProject();
              setState({ generateOpen: false });
              await sendMessage(
                `Use generate_drafts on ${selected[0].split('/').pop()} with every provider I have a key for, compare the drafts with my photo and keep the best one. Then tell me if refining it at full quality is worth the credits.`,
                [],
              );
              void p;
            }}
          >
            Try cheap drafts
          </button>
        )}
        <button className="btn lg primary" disabled={!hasKey || !!problems.length || running} onClick={go}>
          <Icon name="sparkle" size={16} /> Generate · {est ? `${est.estimate.amount} ${est.estimate.unit}` : '…'}
        </button>
      </div>
    </div>
  );
}
