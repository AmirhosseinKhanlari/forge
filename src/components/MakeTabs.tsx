import { useEffect, useRef, useState } from 'react';
import { api, ensureProject, guard, setState, toast, useStore, usePanelState } from '../lib/state';
import type { MakerKind, ParamSpec, PartTemplate, TexturePattern } from '../../shared/types';
import type { PaintFilament } from '../../shared/api';
import { Icon } from './Icon';

/** Create-panel tabs for the newer making tools: parametric parts, maker objects, textures, photo painting. */

// ---------------------------------------------------------------- shared bits

function ImagePicker({ value, onChange }: { value: string | null; onChange: (f: string | null) => void }) {
  const project = useStore((s) => s.project);
  const [inputs, setInputs] = useState<string[]>([]);
  useEffect(() => {
    if (!project) return;
    api()
      .inputs.list(project.id)
      .then((l) => {
        setInputs(l);
        if (!value && l[0]) onChange(l[0]);
      });
  }, [project?.id]);
  return (
    <div className="field">
      <label>Image</label>
      {inputs.length ? (
        <div className="thumbs" style={{ justifyContent: 'flex-start' }}>
          {inputs.slice(0, 8).map((f) => (
            <div key={f} className={`t ${value === f ? 'on' : ''}`} onClick={() => onChange(f)}>
              <img src={api().system.fileUrl(f)} style={{ width: 54, height: 54 }} />
            </div>
          ))}
        </div>
      ) : (
        <div className="help">Drop an image into the chat, or choose one.</div>
      )}
      <button
        className="btn sm ghost"
        style={{ marginTop: 6 }}
        onClick={async () => {
          const p = await ensureProject();
          const picked = await api().inputs.pickImages(p.id);
          if (picked[0]) {
            setInputs((l) => [...picked, ...l]);
            onChange(picked[0]);
          }
        }}
      >
        <Icon name="plus" size={12} /> Choose image
      </button>
    </div>
  );
}

function ParamField({ spec, value, onChange, onCommit }: { spec: ParamSpec; value: unknown; onChange: (v: unknown) => void; onCommit?: () => void }) {
  if (spec.type === 'bool')
    return (
      <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }} title={spec.help}>
        <button
          className={`switch ${value ? 'on' : ''}`}
          onClick={() => {
            onChange(!value);
            setTimeout(() => onCommit?.(), 0);
          }}
        />
        <span>{spec.label}</span>
      </div>
    );
  if (spec.type === 'choice')
    return (
      <div className="field" title={spec.help}>
        <label>{spec.label}</label>
        <select
          className="select"
          value={String(value ?? spec.default)}
          onChange={(e) => {
            onChange(e.target.value);
            setTimeout(() => onCommit?.(), 0);
          }}
        >
          {spec.options!.map((o) => (
            <option key={o}>{o}</option>
          ))}
        </select>
      </div>
    );
  if (spec.type === 'text')
    return (
      <div className="field" title={spec.help}>
        <label>{spec.label}</label>
        <input className="input" value={String(value ?? spec.default)} onChange={(e) => onChange(e.target.value)} onBlur={onCommit} />
      </div>
    );
  const n = Number(value ?? spec.default);
  const step = spec.step ?? ((spec.max ?? 100) - (spec.min ?? 0) > 50 ? 1 : 0.1);
  return (
    <div className="field" title={spec.help}>
      <label style={{ display: 'flex' }}>
        <span style={{ flex: 1 }}>{spec.label}</span>
        <input
          className="input"
          type="number"
          style={{ width: 70, height: 22, padding: '0 6px', fontSize: 12 }}
          value={n}
          step={step}
          onChange={(e) => onChange(Number(e.target.value))}
          onBlur={onCommit}
        />
        <span style={{ width: 28, fontSize: 11, color: 'var(--ink-3)', paddingLeft: 4 }}>{spec.unit ?? ''}</span>
      </label>
      {spec.min !== undefined && spec.max !== undefined && (
        <input type="range" min={spec.min} max={spec.max} step={step} value={n} onChange={(e) => onChange(Number(e.target.value))} onMouseUp={onCommit} onKeyUp={onCommit} style={{ width: '100%' }} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- parametric parts

export function PartsTab() {
  const project = useStore((s) => s.project);
  const [templates, setTemplates] = useState<PartTemplate[]>([]);
  const [tid, setTid] = usePanelState<string>('Parts.tid', 'bracket');
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [live, setLive] = usePanelState('Parts.live', true);
  const [fresh, setFresh] = useState(false);
  const active = !fresh && project?.activeVersion ? project.parametric?.[project.activeVersion] : undefined;
  const schema: ParamSpec[] = active?.schema ?? templates.find((t) => t.id === tid)?.schema ?? [];
  const valuesRef = useRef(values);
  valuesRef.current = values;

  useEffect(() => {
    api().parts.templates().then(setTemplates).catch(() => null);
  }, []);
  useEffect(() => {
    setValues(active ? { ...active.params } : Object.fromEntries(schema.map((s) => [s.name, s.default])));
  }, [project?.activeVersion, tid, templates.length, fresh]);
  useEffect(() => setFresh(false), [project?.activeVersion]);

  const build = async (fromActive: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      const p = await ensureProject(templates.find((t) => t.id === tid)?.title);
      const r = await guard(() =>
        api().parts.build(p.id, fromActive && active ? { basedOn: p.activeVersion, params: valuesRef.current } : { templateId: tid, params: valuesRef.current }),
      );
      if (r) {
        setState({ project: r.project });
        if (r.warnings.length) toast(r.warnings[0]);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {active ? (
        <div className="help" style={{ marginBottom: 8 }}>
          <b>{active.name}</b> is a parametric part: change a value and it rebuilds as a new version.{' '}
          <a href="#" onClick={(e) => (e.preventDefault(), setFresh(true))}>
            New part from the library
          </a>
        </div>
      ) : (
        <>
          <div className="gen-grid">
            {templates.map((t) => (
              <button key={t.id} className={`gen ${tid === t.id ? 'on' : ''}`} onClick={() => setTid(t.id)} title={t.description}>
                <Icon name="cube" size={18} />
                {t.title}
              </button>
            ))}
          </div>
          <div className="help" style={{ marginBottom: 10 }}>
            {templates.find((t) => t.id === tid)?.description ?? 'Loading the part library…'} Or describe any part in the chat ("a wall bracket for a 32 mm pipe with two M4 screws") and
            the AI writes it as a parametric part.
          </div>
        </>
      )}
      {schema.map((spec) => (
        <ParamField
          key={spec.name}
          spec={spec}
          value={values[spec.name]}
          onChange={(v) => setValues((x) => ({ ...x, [spec.name]: v }))}
          onCommit={active && live ? () => build(true) : undefined}
        />
      ))}
      {active && (
        <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button className={`switch ${live ? 'on' : ''}`} onClick={() => setLive(!live)} />
          <span className="help" style={{ margin: 0 }}>
            Rebuild when I let go of a slider
          </span>
        </div>
      )}
      <button className="btn primary lg" style={{ width: '100%' }} disabled={busy || !schema.length} onClick={() => build(!!active)}>
        {busy ? <span className="spin" /> : <Icon name="sparkle" size={15} />} {active ? 'Rebuild' : 'Create part'}
      </button>
      {active && (
        <button
          className="btn sm ghost"
          style={{ width: '100%', marginTop: 6 }}
          onClick={async () => {
            setBusy(true);
            const p = await ensureProject();
            const r = await guard(() => api().parts.build(p.id, { templateId: active.templateId ?? tid, params: {} }));
            setBusy(false);
            if (r) setState({ project: r.project });
          }}
          disabled={busy || !active.templateId}
          title={active.templateId ? 'Rebuild from the template defaults' : 'This part was written by the AI'}
        >
          Reset to defaults
        </button>
      )}
    </>
  );
}

// ---------------------------------------------------------------- maker objects

const MAKERS: { kind: MakerKind; label: string; icon: string; hint: string; image?: boolean; params: ParamSpec[] }[] = [
  {
    kind: 'gridfinityBin',
    label: 'Gridfinity bin',
    icon: 'grid',
    hint: 'A storage bin on the 42 mm Gridfinity grid, with optional dividers, label shelf and finger scoop.',
    params: [
      { name: 'unitsX', label: 'Width (units)', type: 'number', default: 2, min: 1, max: 6, step: 1 },
      { name: 'unitsY', label: 'Depth (units)', type: 'number', default: 1, min: 1, max: 6, step: 1 },
      { name: 'heightUnits', label: 'Height (7 mm units)', type: 'number', default: 6, min: 2, max: 15, step: 1 },
      { name: 'dividersX', label: 'Dividers across', type: 'number', default: 0, min: 0, max: 5, step: 1 },
      { name: 'dividersY', label: 'Dividers along', type: 'number', default: 0, min: 0, max: 5, step: 1 },
      { name: 'lip', label: 'Stacking lip', type: 'bool', default: true },
      { name: 'label', label: 'Label shelf', type: 'bool', default: false },
      { name: 'scoop', label: 'Finger scoop', type: 'bool', default: false },
      { name: 'magnets', label: 'Magnet holes', type: 'bool', default: false },
    ],
  },
  {
    kind: 'gridfinityBaseplate',
    label: 'Gridfinity base',
    icon: 'grid',
    hint: 'The baseplate the bins sit in.',
    params: [
      { name: 'unitsX', label: 'Width (units)', type: 'number', default: 3, min: 1, max: 6, step: 1 },
      { name: 'unitsY', label: 'Depth (units)', type: 'number', default: 3, min: 1, max: 6, step: 1 },
      { name: 'magnets', label: 'Magnet holes', type: 'bool', default: false },
    ],
  },
  {
    kind: 'deskOrganizer',
    label: 'Desk organizer',
    icon: 'layers',
    hint: 'Compartments with rounded corners and optional pen cups.',
    params: [
      { name: 'widthMm', label: 'Width', type: 'number', default: 160, min: 60, max: 250, unit: 'mm' },
      { name: 'depthMm', label: 'Depth', type: 'number', default: 100, min: 40, max: 250, unit: 'mm' },
      { name: 'heightMm', label: 'Height', type: 'number', default: 45, min: 20, max: 150, unit: 'mm' },
      { name: 'columns', label: 'Columns', type: 'number', default: 3, min: 1, max: 6, step: 1 },
      { name: 'rows', label: 'Rows', type: 'number', default: 2, min: 1, max: 4, step: 1 },
      { name: 'penCups', label: 'Pen cups', type: 'number', default: 0, min: 0, max: 4, step: 1 },
    ],
  },
  {
    kind: 'sign',
    label: 'Sign',
    icon: 'comment',
    hint: 'Two-colour sign: the AMS swaps filament for the raised text and border.',
    params: [
      { name: 'text', label: 'Text', type: 'text', default: 'WORKSHOP' },
      { name: 'widthMm', label: 'Width', type: 'number', default: 160, min: 40, max: 250, unit: 'mm' },
      { name: 'shape', label: 'Shape', type: 'choice', default: 'rounded', options: ['rounded', 'rect', 'oval'] },
      { name: 'border', label: 'Raised border', type: 'bool', default: true },
      { name: 'holes', label: 'Screw holes', type: 'choice', default: 'none', options: ['none', 'top', 'corners'] },
    ],
  },
  {
    kind: 'flexiSnake',
    label: 'Flexi snake',
    icon: 'refresh',
    hint: 'An articulated print-in-place toy that moves right off the bed.',
    params: [
      { name: 'lengthMm', label: 'Length', type: 'number', default: 180, min: 60, max: 250, unit: 'mm' },
      { name: 'segments', label: 'Segments', type: 'number', default: 16, min: 5, max: 30, step: 1 },
      { name: 'clearanceMm', label: 'Joint clearance', type: 'number', default: 0.35, min: 0.2, max: 0.6, step: 0.05, unit: 'mm' },
    ],
  },
  {
    kind: 'lightbox',
    label: 'Light box',
    icon: 'sparkle',
    hint: 'A lithophane panel for a backlit box: the photo shows when the light is on.',
    image: true,
    params: [
      { name: 'widthMm', label: 'Width', type: 'number', default: 100, min: 50, max: 200, unit: 'mm' },
      { name: 'depthMm', label: 'Box depth', type: 'number', default: 40, min: 20, max: 100, unit: 'mm' },
      { name: 'invert', label: 'Invert', type: 'bool', default: false },
    ],
  },
  {
    kind: 'shadowbox',
    label: 'Shadow box',
    icon: 'palette',
    hint: 'A layered colour picture: each height level is one AMS filament.',
    image: true,
    params: [
      { name: 'widthMm', label: 'Width', type: 'number', default: 120, min: 50, max: 220, unit: 'mm' },
      { name: 'levels', label: 'Colours', type: 'number', default: 4, min: 2, max: 8, step: 1 },
      { name: 'invert', label: 'Brightest lowest', type: 'bool', default: false },
    ],
  },
];

export function MakersTab() {
  const [kind, setKind] = usePanelState<MakerKind>('Makers.kind', 'gridfinityBin');
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [image, setImage] = usePanelState<string | null>('Makers.image', null);
  const [busy, setBusy] = useState(false);
  const m = MAKERS.find((x) => x.kind === kind)!;
  useEffect(() => setValues(Object.fromEntries(m.params.map((p) => [p.name, p.default]))), [kind]);
  return (
    <>
      <div className="gen-grid">
        {MAKERS.map((x) => (
          <button key={x.kind} className={`gen ${kind === x.kind ? 'on' : ''}`} onClick={() => setKind(x.kind)} title={x.hint}>
            <Icon name={x.icon} size={18} />
            {x.label}
          </button>
        ))}
      </div>
      <div className="help" style={{ marginBottom: 10 }}>
        {m.hint}
      </div>
      {m.image && <ImagePicker value={image} onChange={setImage} />}
      {m.params.map((spec) => (
        <ParamField key={spec.name} spec={spec} value={values[spec.name]} onChange={(v) => setValues((x) => ({ ...x, [spec.name]: v }))} />
      ))}
      <button
        className="btn primary lg"
        style={{ width: '100%' }}
        disabled={busy || (m.image && !image)}
        onClick={async () => {
          setBusy(true);
          try {
            const p = await ensureProject(m.label);
            const params = { ...values };
            if (typeof params.text === 'string') params.text = params.text.replace(/\\n/g, '\n');
            const r = await guard(() => api().makers.make(p.id, kind, params, m.image ? image ?? undefined : undefined));
            if (r) {
              setState({ project: r.project });
              const lc = r.project.layerColors;
              toast(
                lc && r.versions.some((v) => v.id === lc.versionId)
                  ? `Created. Slicing swaps filament at ${lc.changes.slice(1).map((c) => `${c.zFrom} mm`).join(', ')}; load ${lc.slots.length} colours in the AMS.`
                  : `Created ${r.project.activeVersion}${r.notes[0] ? `. ${r.notes[0]}` : ''}`,
              );
            }
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? <span className="spin" /> : <Icon name="sparkle" size={15} />} Create
      </button>
    </>
  );
}

// ---------------------------------------------------------------- textures

const PATTERNS: { id: TexturePattern; label: string }[] = [
  { id: 'knurl', label: 'Knurl' },
  { id: 'hex', label: 'Hex' },
  { id: 'voronoi', label: 'Voronoi' },
  { id: 'woven', label: 'Woven' },
  { id: 'wood', label: 'Wood' },
  { id: 'bricks', label: 'Bricks' },
  { id: 'stripes', label: 'Stripes' },
  { id: 'noise', label: 'Stone' },
  { id: 'image', label: 'Image' },
];

export function TextureTab() {
  const project = useStore((s) => s.project);
  const [pattern, setPattern] = usePanelState<TexturePattern>('Texture.pattern', 'knurl');
  const [depth, setDepth] = usePanelState('Texture.depth', 0.6);
  const [scale, setScale] = usePanelState('Texture.scale', 4);
  const [angle, setAngle] = usePanelState('Texture.angle', 0);
  const [invert, setInvert] = usePanelState('Texture.invert', false);
  const [region, setRegion] = usePanelState<'all' | 'sides' | 'pins'>('Texture.region', 'all');
  const [radius, setRadius] = usePanelState('Texture.radius', 15);
  const [image, setImage] = usePanelState<string | null>('Texture.image', null);
  const [busy, setBusy] = useState(false);
  const pins = (project?.comments ?? []).filter((c) => c.versionId === project?.activeVersion && !c.resolved);
  if (!project?.versions.length) return <div className="help">Make or import a model first, then add a texture to its surface.</div>;
  return (
    <>
      <div className="gen-grid">
        {PATTERNS.map((x) => (
          <button key={x.id} className={`gen ${pattern === x.id ? 'on' : ''}`} onClick={() => setPattern(x.id)}>
            <Icon name="grid" size={18} />
            {x.label}
          </button>
        ))}
      </div>
      {pattern === 'image' && <ImagePicker value={image} onChange={setImage} />}
      <ParamField spec={{ name: 'd', label: 'Depth', type: 'number', default: 0.6, min: 0.1, max: 3, step: 0.1, unit: 'mm' }} value={depth} onChange={(v) => setDepth(Number(v))} />
      <ParamField spec={{ name: 's', label: 'Pattern size', type: 'number', default: 4, min: 1, max: 30, step: 0.5, unit: 'mm' }} value={scale} onChange={(v) => setScale(Number(v))} />
      {!['voronoi', 'wood', 'noise'].includes(pattern) && (
        <ParamField spec={{ name: 'a', label: 'Angle', type: 'number', default: 0, min: -90, max: 90, step: 5, unit: '°' }} value={angle} onChange={(v) => setAngle(Number(v))} />
      )}
      <div className="field">
        <label>Where</label>
        <div className="seg">
          {(
            [
              ['all', 'Whole model'],
              ['sides', 'Sides only'],
              ['pins', `Pinned areas (${pins.length})`],
            ] as const
          ).map(([id, l]) => (
            <button key={id} className={region === id ? 'on' : ''} onClick={() => setRegion(id)}>
              {l}
            </button>
          ))}
        </div>
        {region === 'pins' && (
          <>
            <div className="help">Drop comment pins (the pin tool in the viewer) on the areas to texture, e.g. a grip.</div>
            <ParamField spec={{ name: 'r', label: 'Radius around each pin', type: 'number', default: 15, min: 3, max: 80, step: 1, unit: 'mm' }} value={radius} onChange={(v) => setRadius(Number(v))} />
          </>
        )}
      </div>
      <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <button className={`switch ${invert ? 'on' : ''}`} onClick={() => setInvert(!invert)} />
        <span>Engrave instead of raise</span>
      </div>
      <div className="help">The bottom stays flat so the model still sits on the bed. Depth is reduced automatically where walls are thin.</div>
      <button
        className="btn primary lg"
        style={{ width: '100%', marginTop: 8 }}
        disabled={busy || (region === 'pins' && !pins.length) || (pattern === 'image' && !image)}
        onClick={async () => {
          setBusy(true);
          const r = await guard(() =>
            api().texture.apply(project.id, { pattern, depthMm: depth, scaleMm: scale, angleDeg: angle, invert, region, radiusMm: radius, image: image ?? undefined }),
          );
          setBusy(false);
          if (r) {
            setState({ project: r.project });
            const w = r.result.warnings?.[0];
            toast(w ? `Textured. ${w}` : `Textured ${Math.round(r.result.texturedAreaPct ?? 0)}% of the surface → ${r.version.id}`);
          }
        }}
      >
        {busy ? <span className="spin" /> : <Icon name="sparkle" size={15} />} Apply texture
      </button>
    </>
  );
}

// ---------------------------------------------------------------- photo → filament painting

export function PhotoPaintTab() {
  const project = useStore((s) => s.project);
  const [image, setImage] = usePanelState<string | null>('Paint.image', null);
  const [width, setWidth] = usePanelState('Paint.width', 100);
  const [fils, setFils] = useState<PaintFilament[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    api()
      .paint.filaments()
      .then((l) =>
        setFils(
          l.length >= 2
            ? l
            : [
                { slot: 1, color: '#111111', name: 'Bambu PLA Basic', td: 0.6, tdGuessed: true },
                { slot: 2, color: '#808080', name: 'Bambu PLA Basic', td: 1.6, tdGuessed: true },
                { slot: 3, color: '#F2EFE8', name: 'Bambu PLA Basic', td: 3.5, tdGuessed: true },
              ],
        ),
      );
  }, []);
  const lc = project?.layerColors;
  const showing = lc && lc.versionId === project?.activeVersion && lc.source === 'photo' ? lc : null;
  return (
    <>
      <div className="help" style={{ marginBottom: 8 }}>
        Turns a photo into a thin panel printed in a few filaments that blend through each other (the HueForge technique). Forge plans where the AMS swaps filament; hang it
        in front of light or on a wall.
      </div>
      <ImagePicker value={image} onChange={setImage} />
      <ParamField spec={{ name: 'w', label: 'Width', type: 'number', default: 100, min: 40, max: 250, step: 5, unit: 'mm' }} value={width} onChange={(v) => setWidth(Number(v))} />
      <div className="field">
        <label>Filaments (bottom to top; from your AMS spools)</label>
        {fils.map((f, i) => (
          <div key={i} className="row" style={{ gap: 6, flexWrap: 'nowrap', marginBottom: 4 }}>
            <span style={{ width: 34, fontSize: 11, color: 'var(--ink-3)' }}>AMS {f.slot}</span>
            <label className="swatch" style={{ background: f.color }}>
              <input type="color" value={f.color} onChange={(e) => setFils((l) => l.map((x, j) => (j === i ? { ...x, color: e.target.value } : x)))} />
            </label>
            <span style={{ flex: 1, fontSize: 12 }}>{f.name.replace(/^Bambu /, '')}</span>
            <span style={{ fontSize: 11, color: 'var(--ink-3)' }} title="Transmission distance: how thick before it hides what is under it">
              TD
            </span>
            <input
              className="input"
              type="number"
              step={0.1}
              style={{ width: 62 }}
              value={f.td ?? ''}
              onChange={(e) => setFils((l) => l.map((x, j) => (j === i ? { ...x, td: Number(e.target.value), tdGuessed: false } : x)))}
            />
            {f.tdGuessed && (
              <span className="badge warn" title="Guessed from the colour. Print a TD card to measure it.">
                guess
              </span>
            )}
            <button className="icon-btn" disabled={fils.length <= 2} onClick={() => setFils((l) => l.filter((_, j) => j !== i))}>
              <Icon name="x" size={12} />
            </button>
          </div>
        ))}
        <button
          className="btn sm ghost"
          disabled={fils.length >= 8}
          onClick={() => setFils((l) => [...l, { slot: Math.max(0, ...l.map((x) => x.slot)) + 1, color: '#C0392B', name: 'Bambu PLA Basic', td: 1.2, tdGuessed: true }])}
        >
          <Icon name="plus" size={12} /> Add filament
        </button>
      </div>
      <button
        className="btn primary lg"
        style={{ width: '100%' }}
        disabled={!!busy || !image || fils.length < 2}
        onClick={async () => {
          setBusy('paint');
          try {
            const p = await ensureProject('Photo painting');
            const r = await guard(() => api().paint.photo(p.id, { image: image!, widthMm: width, filaments: fils }));
            if (r) {
              setState({ project: r.project });
              toast(`Planned ${r.result.swaps ?? r.result.changes.length - 1} filament swaps over ${r.result.layers} layers. Slice to see it.`);
            }
          } finally {
            setBusy(null);
          }
        }}
      >
        {busy === 'paint' ? <span className="spin" /> : <Icon name="palette" size={15} />} Make filament painting
      </button>
      {showing?.previewPath && (
        <div className="field" style={{ marginTop: 10 }}>
          <label>Predicted look</label>
          <img src={api().system.fileUrl(showing.previewPath)} style={{ width: '100%', borderRadius: 8, cursor: 'zoom-in' }} onClick={() => setState({ lightbox: api().system.fileUrl(showing.previewPath!) })} />
          <div className="help">
            Swaps: {showing.changes.map((c) => `AMS ${c.slot} from ${c.zFrom} mm`).join(' → ')}. Print it flat with {showing.layerHeight} mm layers (Forge sets this when slicing).
          </div>
        </div>
      )}
      <button
        className="btn sm ghost"
        style={{ width: '100%', marginTop: 8 }}
        disabled={!!busy}
        onClick={async () => {
          setBusy('td');
          const p = await ensureProject('TD test card');
          const r = await guard(() => api().paint.tdCard(p.id));
          setBusy(null);
          if (r) {
            setState({ project: r.project });
            toast(r.howToRead);
          }
        }}
      >
        {busy === 'td' ? <span className="spin" /> : null} Make a TD test card (measure a filament)
      </button>
    </>
  );
}
