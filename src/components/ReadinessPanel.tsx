
import { api, guard, refreshSlice, setState, toast, useStore, usePanelState } from '../lib/state';
import type { ReadinessCheck, ReadinessReport } from '../../shared/types';
import { Icon } from './Icon';
import { describeSliceFixes } from '../../shared/sliceFixes';

const STATUS_ICON: Record<ReadinessCheck['status'], { icon: string; color: string }> = {
  pass: { icon: 'check', color: 'var(--good)' },
  warn: { icon: 'target', color: 'var(--warn)' },
  fail: { icon: 'x', color: 'var(--bad)' },
  skip: { icon: 'dots', color: 'var(--ink-4)' },
};

function Ring({ score, verdict }: { score: number; verdict: ReadinessReport['verdict'] }) {
  const r = 34;
  const c = 2 * Math.PI * r;
  const color = verdict === 'ready' ? 'var(--good)' : verdict === 'review' ? 'var(--warn)' : 'var(--bad)';
  return (
    <svg width="84" height="84" viewBox="0 0 84 84" aria-label={`Score ${score}`}>
      <circle cx="42" cy="42" r={r} fill="none" stroke="var(--line)" strokeWidth="7" />
      <circle
        cx="42"
        cy="42"
        r={r}
        fill="none"
        stroke={color}
        strokeWidth="7"
        strokeLinecap="round"
        strokeDasharray={`${(score / 100) * c} ${c}`}
        transform="rotate(-90 42 42)"
        style={{ transition: 'stroke-dasharray .5s' }}
      />
      <text x="42" y="47" textAnchor="middle" fontSize="20" fontWeight="700" fill="var(--ink)">
        {score}
      </text>
    </svg>
  );
}

export function ReadinessPanel() {
  const project = useStore((s) => s.project);
  const vid = useStore((s) => s.project?.activeVersion);
  const report = project && vid ? project.readiness?.[vid] : undefined;
  const [running, setRunning] = usePanelState<string | null>('ReadinessPanel.running', null);
  const [steps, setSteps] = usePanelState<string[]>('ReadinessPanel.steps', []);
  const [open, setOpen] = usePanelState<string | null>('ReadinessPanel.open', null);
  const [result, setResult] = usePanelState<{ id: string; text: string; error?: boolean } | null>('ReadinessPanel.result', null);
  if (!project) return null;
  const faces = project.versions.find((v) => v.id === vid)?.stats?.faces ?? 0;
  const howLong = faces > 300_000 ? 'This model is very detailed, so the slice and checks take 2–4 minutes.' : 'This runs a real slice, about 10–60 s.';
  const fixes = describeSliceFixes(project.sliceFixes);

  const applyFix = (c: ReadinessCheck) => {
    const fix = c.fix!;
    if (fix.action === 'bedSplit') return setState({ toolPanel: 'assembly' });
    setResult(null);
    setOpen(c.id);
    run(fix.label, async () => {
      try {
        const msg = await api().readiness.fix(project.id, fix.action, fix.args ?? {});
        setResult({ id: c.id, text: msg });
        await api().readiness.run(project.id, { slice: true });
      } catch (e: any) {
        setResult({ id: c.id, text: String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), error: true });
      }
    });
  };

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setRunning(label);
    try {
      await guard(fn);
    } finally {
      setRunning(null);
      refreshSlice(project.id);
    }
  };

  const verdictText = report ? { ready: 'Ready to print', review: 'Printable, review the warnings', 'not-ready': 'Not ready yet' }[report.verdict] : 'Not checked yet';

  return (
    <>
      <div className="row" style={{ marginBottom: 2 }}>
        <h3 style={{ flex: 1 }}>Print readiness</h3>
        <button className="icon-btn" onClick={() => setState({ toolPanel: null })}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="desc">Every check Forge can run on {vid}, including a real Bambu slice and a toolpath analysis.</div>

      <div className="row" style={{ gap: 14, marginBottom: 12, flexWrap: 'nowrap' }}>
        {report ? <Ring score={report.score} verdict={report.verdict} /> : <div className="ready-empty"><Icon name="check" size={28} /></div>}
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 650, fontSize: 14 }}>{verdictText}</div>
          {report?.slice?.ok && (
            <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
              {report.slice.timeText} · {report.slice.filamentG.toFixed(1)} g · {report.slice.settings.supports} supports
            </div>
          )}
          {report && <div style={{ fontSize: 11, color: 'var(--ink-4)' }}>checked {new Date(report.createdAt).toLocaleTimeString()}</div>}
          {fixes.length > 0 && (
            <div style={{ fontSize: 11.5, color: 'var(--ink-3)', marginTop: 2 }}>
              Slicer fixes: {fixes.join(' · ')}{' '}
              <button
                className="linkish"
                disabled={!!running}
                onClick={() => guard(async () => toast(await api().readiness.fix(project.id, 'resetSlice')))}
              >
                Reset
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="row" style={{ marginBottom: 12, flexWrap: 'nowrap' }}>
        <button
          className="btn primary"
          style={{ flex: 1 }}
          disabled={!!running}
          onClick={() =>
            run('Making it printable…', async () => {
              const r = await api().readiness.makePrintable(project.id);
              setSteps(r.steps);
              toast(`Readiness ${r.report.score}/100`);
            })
          }
        >
          {running === 'Making it printable…' ? <span className="spin" /> : <Icon name="sparkle" size={15} />} Make printable
        </button>
        <button className="btn" disabled={!!running} onClick={() => run('Checking…', () => api().readiness.run(project.id, { slice: true }))}>
          {running === 'Checking…' ? <span className="spin" /> : <Icon name="refresh" size={15} />} Check
        </button>
      </div>
      {running && (
        <div className="row" style={{ fontSize: 12, color: 'var(--ink-3)', marginBottom: 10, flexWrap: 'nowrap', gap: 8 }}>
          <span className="spin" /> <span>{running.replace(/…$/, '')}… {howLong}</span>
        </div>
      )}
      {steps.length > 0 && (
        <ul style={{ fontSize: 12, color: 'var(--ink-2)', paddingLeft: 18, margin: '0 0 10px' }}>
          {steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      )}

      {report?.checks.map((c) => {
        const st = STATUS_ICON[c.status];
        return (
          <div key={c.id} className={`rcheck ${c.status}`}>
            <button className="rcheck-head" onClick={() => setOpen(open === c.id ? null : c.id)}>
              <span className="rdot" style={{ background: st.color }}>
                <Icon name={st.icon} size={11} stroke={2.6} />
              </span>
              <span style={{ flex: 1, textAlign: 'left' }}>{c.label}</span>
              <Icon name={open === c.id ? 'chevDown' : 'chevRight'} size={13} />
            </button>
            {(open === c.id || c.status === 'fail') && (
              <div className="rcheck-body">
                <div>{c.detail}</div>
                {c.issues && c.issues.length > 0 && (
                  <div className="issues">
                    {c.issues.slice(0, 6).map((i, k) => (
                      <button key={k} className="issue" onClick={() => setState({ focus: i.at, viewMode: c.id === 'thin' ? 'thickness' : c.id === 'air' || c.id === 'missing' ? 'layers' : 'standard' })}>
                        <span className={`sev ${i.severity}`} /> <span className="issue-msg">{i.message}</span> <span className="z">z {i.at[2].toFixed(0)}</span>
                      </button>
                    ))}
                  </div>
                )}
                {result?.id === c.id && <div className={`fix-result ${result.error ? 'bad' : 'good'}`}>{result.text}</div>}
                {c.fix && (
                  <button className="btn sm" style={{ marginTop: 6 }} disabled={!!running} onClick={() => applyFix(c)}>
                    {running === c.fix.label ? <span className="spin" /> : <Icon name="wrench" size={13} />} {running === c.fix.label ? 'Working…' : c.fix.label}
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}

      <div className="sep-line" />
      <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 6 }}>Test the risky part first</div>
      <div style={{ fontSize: 12, color: 'var(--ink-3)', marginBottom: 8 }}>Slice only a 20 mm band around the worst problem: a few minutes of printing instead of hours.</div>
      <button
        className="btn sm"
        disabled={!!running}
        onClick={() =>
          run('Slicing a test band…', async () => {
            const v = project.versions.find((x) => x.id === vid);
            const h = v?.stats?.extents[2] ?? 100;
            const issues = (report?.checks ?? []).flatMap((c) => c.issues ?? []);
            const worst = issues.find((i) => i.severity === 'red') ?? issues[0];
            const z = worst ? worst.at[2] : h * 0.6;
            const lo = Math.max(0, z - 10);
            const r = await api().readiness.testPrint(project.id, lo, Math.min(h, lo + 20));
            toast(`Test band z ${lo.toFixed(0)}–${Math.min(h, lo + 20).toFixed(0)} mm: ${r.timeText}, ${r.filamentG.toFixed(1)} g. Opening in Bambu Studio…`);
            if (r.projectPath) await api().slicing.openFile(r.projectPath);
          })
        }
      >
        <Icon name="layers" size={13} /> Make a test print
      </button>
    </>
  );
}
