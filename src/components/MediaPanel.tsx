
import { api, guard, setState, toast, useStore, usePanelState } from '../lib/state';
import { scene } from '../lib/sceneRef';
import { Icon } from './Icon';

const FINISHES = [
  { label: 'As shown', color: '' },
  { label: 'Matte white', color: '#efede6' },
  { label: 'Charcoal', color: '#2b2a28' },
  { label: 'Forest', color: '#3d5a40' },
  { label: 'Terracotta', color: '#c0643f' },
  { label: 'Gold', color: '#c9a227' },
];

/** Product renders, a turntable video, and assembly guides. */
export function MediaPanel() {
  const project = useStore((s) => s.project);
  const view = useStore((s) => s.assemblyView);
  const [finish, setFinish] = usePanelState('MediaPanel.finish', '');
  const [busy, setBusy] = usePanelState<string | null>('MediaPanel.busy', null);
  const [files, setFiles] = usePanelState<string[]>('MediaPanel.files', []);
  if (!project) return null;

  const renders = async () => {
    const s = scene();
    if (!s) return;
    setBusy('renders');
    try {
      const urls = s.studioShots(['iso', 'front', 'right', 'back'], 1600, finish || undefined);
      const out = await guard(() => api().studio.saveRenders(project.id, urls));
      if (out) {
        setFiles(out);
        toast(`Saved ${out.length} renders`);
      }
    } finally {
      setBusy(null);
    }
  };

  const spin = async () => {
    const s = scene();
    if (!s) return;
    setBusy('turntable');
    try {
      await new Promise((r) => setTimeout(r, 30));
      const frames = s.turntableFrames(120, 720, finish || undefined);
      const r = await guard(() => api().studio.turntable(project.id, frames));
      if (r) {
        setFiles([r.mp4, r.gif]);
        toast('Turntable video ready');
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <div className="row" style={{ marginBottom: 2 }}>
        <h3 style={{ flex: 1 }}>Renders & video</h3>
        <button className="icon-btn" onClick={() => setState({ toolPanel: null })}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="desc">Clean product shots and a 360° turntable for sharing or selling your print.</div>
      <div className="field">
        <label>Finish</label>
        <div className="cap-grid" style={{ marginBottom: 0 }}>
          {FINISHES.map((f) => (
            <button key={f.label} className={`cap ${finish === f.color ? 'on' : ''}`} onClick={() => setFinish(f.color)}>
              {f.color && <span className="sw" style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 3, marginRight: 5, background: f.color, verticalAlign: -1 }} />}
              {f.label}
            </button>
          ))}
        </div>
      </div>
      <div className="row" style={{ marginBottom: 12 }}>
        <button className="btn primary sm" disabled={!!busy} onClick={renders}>
          {busy === 'renders' ? <span className="spin" /> : <Icon name="image" size={13} />} 4 product shots
        </button>
        <button className="btn sm" disabled={!!busy} onClick={spin}>
          {busy === 'turntable' ? <span className="spin" /> : <Icon name="refresh" size={13} />} Turntable video
        </button>
      </div>
      {view && (
        <button className="btn sm" style={{ marginBottom: 12 }} disabled={!!busy} onClick={async () => {
          setBusy('pdf');
          const f = await guard(() => api().studio.assemblyPdf(project.id, view.id));
          setBusy(null);
          if (f) setFiles([f]);
        }}>
          {busy === 'pdf' ? <span className="spin" /> : <Icon name="download" size={13} />} Assembly guide (PDF)
        </button>
      )}
      {files.length > 0 && (
        <>
          <div className="thumbs" style={{ justifyContent: 'flex-start' }}>
            {files.filter((f) => /\.(png|gif)$/i.test(f)).map((f) => (
              <img key={f} src={api().system.fileUrl(f)} style={{ width: 70, height: 70 }} onClick={() => setState({ lightbox: api().system.fileUrl(f) })} />
            ))}
          </div>
          <button className="btn sm ghost" onClick={() => api().studio.reveal(files[0])}>
            <Icon name="folder" size={13} /> Show in Finder
          </button>
        </>
      )}
    </>
  );
}
