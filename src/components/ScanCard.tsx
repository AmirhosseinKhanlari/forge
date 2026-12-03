import { useState } from 'react';
import { api, ensureProject, guard, setState, toast, useStore, usePanelState } from '../lib/state';
import { Icon } from './Icon';

/** Generate drawer: photos of a real object → model on this Mac (Apple Object Capture). Free, nothing uploaded. */
export function ScanCard() {
  const project = useStore((s) => s.project);
  const busyLabel = useStore((s) => (s.projectId ? s.busy[s.projectId] : null));
  const [photos, setPhotos] = usePanelState<string[]>('Scan.photos', []);
  const [detail, setDetail] = usePanelState<'preview' | 'reduced' | 'medium' | 'full'>('Scan.detail', 'reduced');
  const [running, setRunning] = useState(false);
  const scanOpen = useStore((s) => s.scanOpen);
  return (
    <details className="adv" style={{ marginBottom: 14 }} open={scanOpen || undefined} onToggle={(e) => !(e.currentTarget as HTMLDetailsElement).open && scanOpen && setState({ scanOpen: false })}>
      <summary>
        <Icon name="phone" size={13} /> Scan a real object from photos <span style={{ color: 'var(--ink-3)', fontWeight: 400 }}>· free, on this Mac</span>
      </summary>
      <div className="help" style={{ margin: '6px 0 8px' }}>
        Walk around the object taking 30–80 sharp, overlapping photos (at least 10): one ring level with it, one from above, on a plain surface with even light. Shiny, clear or very
        thin objects scan badly. Then measure one edge in the viewer and scale it to the real length.
      </div>
      <div className="row">
        <button
          className="btn sm"
          onClick={async () => {
            const picked = await api().scan.pick();
            if (picked.length) setPhotos(picked);
          }}
        >
          <Icon name="folder" size={12} /> Choose photos or a folder
        </button>
        <button
          className="btn sm ghost"
          title="Take the photos with your iPhone; they land in this project"
          onClick={async () => {
            const p = await ensureProject('Scan');
            const r = await guard(() => api().printer.phoneStart(p.id));
            if (r) setState({ phone: r });
          }}
        >
          From iPhone…
        </button>
        <button
          className="btn sm ghost"
          disabled={!project}
          title="Use the photos already in this project"
          onClick={async () => {
            if (!project) return;
            const l = await api().inputs.list(project.id);
            setPhotos(l);
            if (l.length < 10) toast(`Only ${l.length} photos in this project; Object Capture needs at least 10.`, 'error');
          }}
        >
          Use project photos
        </button>
      </div>
      {photos.length > 0 && (
        <div className="help" style={{ marginTop: 6 }}>
          {photos.length} photo{photos.length === 1 ? '' : 's'} selected{photos.length < 10 ? ' (need at least 10)' : photos.length < 30 ? ' (30+ gives a better result)' : ''}
        </div>
      )}
      <div className="field" style={{ marginTop: 8 }}>
        <label>Detail</label>
        <div className="seg">
          {(
            [
              ['preview', 'Quick look'],
              ['reduced', 'Printable'],
              ['medium', 'Detailed'],
              ['full', 'Full'],
            ] as const
          ).map(([id, l]) => (
            <button key={id} className={detail === id ? 'on' : ''} onClick={() => setDetail(id)}>
              {l}
            </button>
          ))}
        </div>
      </div>
      <div className="row">
        <button
          className="btn primary sm"
          disabled={running || photos.length < 10}
          onClick={async () => {
            setRunning(true);
            const p = await ensureProject('Scan');
            const r = await guard(() => api().scan.run(p.id, photos, detail));
            setRunning(false);
            if (r) {
              setState({ project: r.project, generateOpen: false });
              toast(`Scanned in ${Math.round(r.seconds)} s. Measure a known edge (ruler tool) to set the real size.${r.warnings[0] ? ` ${r.warnings[0]}` : ''}`);
            }
          }}
        >
          {running ? <span className="spin" /> : <Icon name="cube" size={12} />} {running ? busyLabel ?? 'Reconstructing…' : 'Make model'}
        </button>
        {running && (
          <button className="btn sm ghost" onClick={() => api().scan.cancel()}>
            Cancel
          </button>
        )}
      </div>
    </details>
  );
}
