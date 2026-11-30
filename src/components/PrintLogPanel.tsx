import { useState } from 'react';
import { api, guard, setState, toast, useStore, usePanelState } from '../lib/state';
import type { PrintLogEntry } from '../../shared/types';
import { Icon } from './Icon';

const PROBLEMS = ['warping', 'came off the bed', 'spaghetti', 'drooping overhang', 'layer shift', 'stringing', 'support marks', 'broken thin part', 'gaps / missing detail', 'rough surface', 'parts don\'t fit'];

export function PrintLogPanel() {
  const project = useStore((s) => s.project);
  const [outcome, setOutcome] = usePanelState<PrintLogEntry['outcome']>('PrintLogPanel.outcome', 'success');
  const [problems, setProblems] = usePanelState<string[]>('PrintLogPanel.problems', []);
  const [notes, setNotes] = usePanelState('PrintLogPanel.notes', '');
  const [photos, setPhotos] = usePanelState<string[]>('PrintLogPanel.photos', []);
  const [drag, setDrag] = useState(false);
  if (!project) return null;
  const log = [...(project.printLog ?? [])].reverse();

  const save = async (diagnose: boolean) => {
    const e = await guard(() => api().prints.add(project.id, { outcome, problems, notes: notes || undefined, photoPaths: photos }));
    if (!e) return;
    setProblems([]);
    setNotes('');
    setPhotos([]);
    setOutcome('success');
    if (diagnose) {
      await guard(() => api().prints.diagnose(project.id, e.id));
      toast('Forge is looking at your print in the chat.');
    } else toast('Print logged.');
  };

  return (
    <>
      <div className="row" style={{ marginBottom: 2 }}>
        <h3 style={{ flex: 1 }}>Print log</h3>
        <button className="icon-btn" onClick={() => setState({ toolPanel: null })}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="desc">Tell Forge how real prints turned out. Failures with photos get diagnosed and fixed, and Forge learns what your printer can do.</div>
      <div className="seg" style={{ marginBottom: 10 }}>
        {(['success', 'partial', 'failed'] as const).map((o) => (
          <button key={o} className={outcome === o ? 'on' : ''} onClick={() => setOutcome(o)}>
            {o === 'success' ? 'Printed fine' : o === 'partial' ? 'Some issues' : 'Failed'}
          </button>
        ))}
      </div>
      {outcome !== 'success' && (
        <div className="cap-grid">
          {PROBLEMS.map((p) => (
            <button key={p} className={`cap ${problems.includes(p) ? 'on' : ''}`} onClick={() => setProblems((x) => (x.includes(p) ? x.filter((y) => y !== p) : [...x, p]))}>
              {p}
            </button>
          ))}
        </div>
      )}
      <div
        className={`dropzone ${drag ? 'drag' : ''}`}
        style={{ padding: 12 }}
        onDragOver={(e) => (e.preventDefault(), setDrag(true))}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          const paths = [...e.dataTransfer.files].map((f) => api().pathForFile(f)).filter((p) => /\.(png|jpe?g|webp|heic)$/i.test(p));
          setPhotos((x) => [...x, ...paths]);
        }}
      >
        {photos.length ? `${photos.length} photo${photos.length === 1 ? '' : 's'} attached` : 'Drop photos of the print here'}
      </div>
      <textarea className="textarea" placeholder="Anything else? (filament, what you changed…)" value={notes} onChange={(e) => setNotes(e.target.value)} style={{ marginBottom: 10 }} />
      <div className="row">
        <button className="btn primary sm" onClick={() => save(outcome !== 'success')}>
          {outcome === 'success' ? 'Log print' : 'Log & diagnose'}
        </button>
        {outcome !== 'success' && (
          <button className="btn sm ghost" onClick={() => save(false)}>
            Just log it
          </button>
        )}
      </div>

      {log.length > 0 && <div className="sep-line" />}
      {log.map((e) => (
        <div key={e.id} className="log-entry">
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <span className={`badge ${e.outcome === 'success' ? 'good' : e.outcome === 'failed' ? 'bad' : 'warn'}`}>{e.outcome}</span>
            <span style={{ fontSize: 12, color: 'var(--ink-3)', flex: 1 }}>
              {e.versionId} · {new Date(e.createdAt).toLocaleDateString()}
            </span>
            <button className="icon-btn" title="Remove" onClick={() => guard(() => api().prints.remove(project.id, e.id))}>
              <Icon name="trash" size={13} />
            </button>
          </div>
          {e.problems.length > 0 && <div style={{ fontSize: 12, margin: '4px 0' }}>{e.problems.join(', ')}</div>}
          {e.photos && e.photos.length > 0 && (
            <div className="thumbs" style={{ justifyContent: 'flex-start' }}>
              {e.photos.map((ph) => (
                <img key={ph} src={api().system.fileUrl(ph)} style={{ width: 52, height: 52 }} onClick={() => setState({ lightbox: api().system.fileUrl(ph) })} />
              ))}
            </div>
          )}
          {e.diagnosis && <div className="diag">{e.diagnosis}</div>}
        </div>
      ))}
    </>
  );
}
