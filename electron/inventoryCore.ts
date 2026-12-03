import type { AmsState, AmsTray, Spool } from '../shared/types.ts';
import crypto from 'node:crypto';

/** Pure inventory logic (no Electron): AMS merge, deductions, drying limits. See inventory.ts. */

export interface PrintJob {
  file: string;
  startedAt: number;
  /** grams per filament of the sliced plate (slot order of the slice) */
  grams: number[];
  /** filament profile per entry of grams */
  filaments: string[];
  /** AMS slot (1-based, 255 external) each filament was mapped to, when known */
  slots: (number | undefined)[];
  /** printer layers, to tell how far a failed print got */
  totalLayers?: number;
}

// ---------------------------------------------------------------- names

const KNOWN_TYPES = ['PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'PA', 'PC', 'PVA', 'HIPS', 'PET'];

/** The Bambu Studio filament profile for an AMS tray, e.g. "Bambu PLA Basic" or "Generic PETG". */
export function profileFor(t: Pick<AmsTray, 'type' | 'subBrand' | 'infoIdx'>): string {
  const type = (t.type ?? 'PLA').toUpperCase();
  if (t.subBrand && /^GF/i.test(t.infoIdx ?? '')) return `Bambu ${t.subBrand}`.replace(/\s+/g, ' ').trim();
  const base = KNOWN_TYPES.find((k) => type.startsWith(k)) ?? 'PLA';
  return `Generic ${base}`;
}

export function slotLabel(slot: number | undefined): string {
  if (!slot) return '';
  if (slot === 255 || slot === 254) return 'external spool';
  const unit = Math.floor((slot - 1) / 4);
  return `AMS ${String.fromCharCode(65 + unit)}${((slot - 1) % 4) + 1}`;
}

// ---------------------------------------------------------------- AMS sync

/**
 * Bring the spool list in line with what the AMS reports. Pure: returns the new list (callers save it).
 * RFID spools are matched by their tag id; others by slot + profile + colour. A tray Forge has never seen
 * becomes a new spool (assumed full when the AMS can't tell how much is left).
 */
export function mergeAms(spools: Spool[], ams: AmsState, now = Date.now()): { spools: Spool[]; added: number; updated: number } {
  const out = spools.map((s) => ({ ...s }));
  let added = 0;
  let updated = 0;
  const trays = [...ams.units.flatMap((u) => u.trays), ...(ams.external ? [ams.external] : [])];
  const seenSlots = new Set<number>();
  for (const t of trays) {
    seenSlots.add(t.slot);
    const name = profileFor(t);
    const color = t.color ?? '#CCCCCC';
    let s =
      (t.uuid && out.find((x) => x.trayUuid === t.uuid)) ||
      out.find((x) => x.amsSlot === t.slot && x.name === name && (x.color ?? '').toUpperCase() === color.toUpperCase()) ||
      out.find((x) => !x.amsSlot && !x.trayUuid && x.name === name && (x.color ?? '').toUpperCase() === color.toUpperCase());
    const weight = t.weightG && t.weightG > 0 ? t.weightG : 1000;
    const remaining = t.remainPct !== undefined ? Math.round((t.remainPct / 100) * weight) : undefined;
    if (!s) {
      s = {
        id: crypto.randomBytes(6).toString('base64url'),
        name,
        color,
        remainingG: remaining ?? weight,
        pricePerKg: defaultPrice(name),
        amsSlot: t.slot,
        trayUuid: t.uuid,
        spoolG: weight,
        source: 'ams',
        updatedAt: now,
      };
      out.push(s);
      added++;
      continue;
    }
    const before = JSON.stringify(s);
    s.amsSlot = t.slot;
    if (t.uuid) s.trayUuid = t.uuid;
    if (remaining !== undefined) s.remainingG = remaining;
    s.spoolG = s.spoolG ?? weight;
    if (JSON.stringify(s) !== before) {
      s.updatedAt = now;
      updated++;
    }
  }
  // a spool whose slot now holds something else (or nothing) is no longer loaded
  for (const s of out)
    if (s.amsSlot && !seenSlots.has(s.amsSlot) && s.source === 'ams') {
      s.amsSlot = undefined;
      updated++;
    }
  return { spools: out, added, updated };
}

function defaultPrice(name: string): number {
  if (/TPU/i.test(name)) return 35;
  if (/ASA|ABS|PETG/i.test(name)) return 22;
  if (/PA|PC|CF/i.test(name)) return 40;
  return 20;
}

/** Which spool each filament of a print uses: the AMS slot it was mapped to, else the only spool of that name. */
export function spoolFor(spools: Spool[], filament: string, slot?: number): Spool | undefined {
  if (slot) {
    const s = spools.find((x) => x.amsSlot === slot);
    if (s) return s;
  }
  const same = spools.filter((x) => x.name === filament);
  return same.length === 1 ? same[0] : same.find((x) => x.amsSlot) ?? same[0];
}

/** Pure: spools after taking `fraction` of the job's grams off (RFID spools are left to the AMS). */
export function deductJob(spools: Spool[], job: PrintJob, fraction: number, now = Date.now()): { spools: Spool[]; used: { spool: string; grams: number }[] } {
  const out = spools.map((s) => ({ ...s }));
  const used: { spool: string; grams: number }[] = [];
  const f = Math.max(0, Math.min(1, fraction));
  job.grams.forEach((g, i) => {
    const grams = Math.round(g * f * 10) / 10;
    if (grams <= 0) return;
    const s = spoolFor(out, job.filaments[i] ?? job.filaments[0], job.slots[i]);
    if (!s || s.trayUuid) return;
    s.remainingG = Math.max(0, Math.round((s.remainingG - grams) * 10) / 10);
    s.updatedAt = now;
    used.push({ spool: `${s.name}${s.amsSlot ? ` (${slotLabel(s.amsSlot)})` : ''}`, grams });
  });
  return { spools: out, used };
}

/** Relative humidity above which a filament should be dried before printing (percent). */
export { dryLimit } from '../shared/drying.ts';
import { dryLimit } from '../shared/drying.ts';

/**
 * Drying advice for the filaments of a print from the AMS humidity. Returns null when the AMS doesn't
 * report a percentage or nothing needs drying.
 */
export function humidityAdvice(ams: AmsState | undefined, filaments: string[]): { level: 'warn' | 'fail'; text: string } | null {
  if (!ams) return null;
  const wet: string[] = [];
  let worst = 0;
  for (const u of ams.units) {
    if (u.humidityPct === undefined) continue;
    for (const f of filaments) {
      const lim = dryLimit(f);
      if (u.humidityPct > lim && u.trays.some((t) => profileFor(t) === f || (t.type && f.toUpperCase().includes(t.type.toUpperCase())))) {
        wet.push(`${f} in AMS ${String.fromCharCode(65 + u.id)} (${Math.round(u.humidityPct)}% humidity; keep it under ${lim}%)`);
        worst = Math.max(worst, u.humidityPct - lim);
      }
    }
  }
  if (!wet.length) return null;
  return {
    level: worst > 15 ? 'fail' : 'warn',
    text: `Damp filament strings, pops and prints weak: ${[...new Set(wet)].join('; ')}. Dry it first (PLA 50–55 °C, PETG 65 °C, TPU 55 °C, 6–8 h) and refresh the AMS desiccant.`,
  };
}

/**
 * AMS units and the external spool from a report (pushall sends everything; later reports only what changed,
 * so a missing part keeps the previous value). Read-only.
 */
export function parseAms(pr: Record<string, any>, prev?: AmsState): AmsState {
  const num = (v: unknown): number | undefined => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    return Number.isFinite(n) ? n : undefined;
  };
  const tray = (t: Record<string, any>, slot: number): AmsTray | null => {
    if (!t || !t.tray_type) return null; // empty slot
    const color = typeof t.tray_color === 'string' && /^[0-9a-f]{6}/i.test(t.tray_color) ? `#${t.tray_color.slice(0, 6).toUpperCase()}` : undefined;
    const remain = num(t.remain);
    const uuid = typeof t.tray_uuid === 'string' && /[1-9a-f]/i.test(t.tray_uuid) ? t.tray_uuid : undefined;
    return {
      slot,
      type: String(t.tray_type),
      subBrand: t.tray_sub_brands ? String(t.tray_sub_brands) : undefined,
      color,
      // remain is a percentage for Bambu RFID spools and -1 when the AMS can't tell
      remainPct: remain !== undefined && remain >= 0 && remain <= 100 && uuid ? remain : undefined,
      weightG: num(t.tray_weight) || undefined,
      uuid,
      infoIdx: t.tray_info_idx ? String(t.tray_info_idx) : undefined,
    };
  };
  let units = prev?.units ?? [];
  if (Array.isArray(pr.ams?.ams)) {
    units = pr.ams.ams.map((u: any) => {
      const id = Number(u.id) || 0;
      return {
        id,
        // humidity_raw is percent; the 1-5 'humidity' index runs the other way on some models, so it is not used
        humidityPct: num(u.humidity_raw),
        tempC: num(u.temp),
        trays: (Array.isArray(u.tray) ? u.tray : []).map((t: any) => tray(t, id * 4 + (Number(t.id) || 0) + 1)).filter(Boolean) as AmsTray[],
      };
    });
  }
  const external = pr.vt_tray ? (tray(pr.vt_tray, 255) ?? undefined) : prev?.external;
  return { units, external, at: Date.now() };
}

