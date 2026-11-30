import type { OptionField } from '../../shared/types';

function visible(f: OptionField, values: Record<string, unknown>) {
  if (!f.showIf) return true;
  return Object.entries(f.showIf).every(([k, allowed]) => allowed.includes(values[k] as never));
}

function Field({ f, value, onChange }: { f: OptionField; value: unknown; onChange: (v: unknown) => void }) {
  const v = value ?? f.default;
  let control;
  if (f.type === 'select') {
    control = (
      <select className="select" value={String(v ?? '')} onChange={(e) => onChange(e.target.value)}>
        {f.options?.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    );
  } else if (f.type === 'boolean') {
    return (
      <div className="field" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <button className={`switch ${v ? 'on' : ''}`} onClick={() => onChange(!v)} aria-label={f.label} />
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 12.5, fontWeight: 550 }}>{f.label}</div>
          {f.help && <div className="help">{f.help}</div>}
        </div>
      </div>
    );
  } else if (f.type === 'number') {
    control = (
      <input
        className="input"
        type="number"
        min={f.min}
        max={f.max}
        step={f.step ?? 'any'}
        value={v === undefined || v === null ? '' : String(v)}
        placeholder={f.default !== undefined ? String(f.default) : 'auto'}
        onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
      />
    );
  } else if (f.type === 'textarea') {
    control = <textarea className="textarea" value={String(v ?? '')} onChange={(e) => onChange(e.target.value)} />;
  } else if (f.type === 'tags') {
    const arr = Array.isArray(v) ? (v as string[]) : [];
    if (f.options?.length) {
      control = (
        <div className="cap-grid" style={{ marginBottom: 0 }}>
          {f.options.map((o) => (
            <button
              key={o.value}
              className={`cap ${arr.includes(o.value) ? 'on' : ''}`}
              onClick={() => onChange(arr.includes(o.value) ? arr.filter((x) => x !== o.value) : [...arr, o.value])}
            >
              {o.label}
            </button>
          ))}
        </div>
      );
    } else {
      control = (
        <input className="input" value={arr.join(', ')} onChange={(e) => onChange(e.target.value.split(',').map((s) => s.trim()).filter(Boolean))} />
      );
    }
  } else {
    control = <input className="input" value={String(v ?? '')} onChange={(e) => onChange(e.target.value)} />;
  }
  return (
    <div className="field">
      <label>
        {f.label}
        {f.type === 'number' && (f.min !== undefined || f.max !== undefined) && (
          <span style={{ color: 'var(--ink-4)', fontWeight: 400 }}>
            {f.min ?? ''}–{f.max ?? ''}
          </span>
        )}
      </label>
      {control}
      {f.help && <div className="help">{f.help}</div>}
    </div>
  );
}

export function OptionForm({ fields, values, onChange }: { fields: OptionField[]; values: Record<string, unknown>; onChange: (v: Record<string, unknown>) => void }) {
  const set = (k: string, v: unknown) => onChange({ ...values, [k]: v });
  const basic = fields.filter((f) => !f.advanced && visible(f, values));
  const adv = fields.filter((f) => f.advanced && visible(f, values));
  return (
    <div>
      {basic.map((f) => (
        <Field key={f.key} f={f} value={values[f.key]} onChange={(v) => set(f.key, v)} />
      ))}
      {adv.length > 0 && (
        <details className="adv">
          <summary>Advanced ({adv.length})</summary>
          {adv.map((f) => (
            <Field key={f.key} f={f} value={values[f.key]} onChange={(v) => set(f.key, v)} />
          ))}
        </details>
      )}
    </div>
  );
}

export function defaultsFor(fields: OptionField[]): Record<string, unknown> {
  return Object.fromEntries(fields.filter((f) => f.default !== undefined).map((f) => [f.key, f.default]));
}
