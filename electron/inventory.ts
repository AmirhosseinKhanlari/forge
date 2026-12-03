import fs from 'node:fs';
import type { AmsState, Spool } from '../shared/types.ts';
import { deductJob, mergeAms, slotLabel, type PrintJob } from './inventoryCore.ts';
export * from './inventoryCore.ts';
import { getSettings, updateSettings } from './settings.ts';
import { userDataFile } from './paths.ts';
import { notifyLocal } from './notify.ts';
import { emit } from './events.ts';

/**
 * Filament inventory that keeps itself up to date:
 * - AMS sync: spools appear for what is loaded in the AMS (Bambu RFID spools report what's left);
 * - after a print Forge sent finishes, its grams come off the spools it used (or the printed share if it
 *   failed or was cancelled), except RFID spools, which the AMS keeps exact by itself;
 * - low-stock alerts, and drying advice from the AMS humidity.
 * Nothing here talks to the printer; it only reads the status the printer module already receives.
 */

const JOB_FILE = () => userDataFile('pending-print.json');
const DEFAULT_LOW_G = 150;
const ACTIVE = new Set(['RUNNING', 'PREPARE', 'PAUSE', 'SLICING']);

export function syncFromAms(ams: AmsState | undefined): { added: number; updated: number; spools: Spool[] } {
  if (!ams) throw new Error('No AMS data yet. Connect the printer in Settings → Printer (LAN) first.');
  const r = mergeAms(getSettings().spools, ams);
  if (r.added || r.updated) {
    updateSettings({ spools: r.spools });
    emit({ type: 'settings-updated', settings: getSettings() });
  }
  lowStockAlerts(r.spools);
  return r;
}

// ---------------------------------------------------------------- deduction after a print

export function trackJob(job: PrintJob) {
  fs.writeFileSync(JOB_FILE(), JSON.stringify(job));
}

function pendingJob(): PrintJob | null {
  try {
    return JSON.parse(fs.readFileSync(JOB_FILE(), 'utf8'));
  } catch {
    return null;
  }
}

function finishJob(fraction: number, how: string) {
  const job = pendingJob();
  fs.rmSync(JOB_FILE(), { force: true });
  if (!job) return;
  const r = deductJob(getSettings().spools, job, fraction);
  if (!r.used.length) return;
  updateSettings({ spools: r.spools });
  emit({ type: 'settings-updated', settings: getSettings() });
  notifyLocal(`Filament used (${how})`, r.used.map((u) => `${u.grams.toFixed(0)} g ${u.spool}`).join(', '));
  lowStockAlerts(r.spools);
}

/** Watch the printer state: a print Forge started that ends takes its filament off the spools. */
export function startInventory(onStatus: (fn: (s: { progress?: number; ams?: AmsState }, state?: string) => void) => () => void) {
  let last: string | undefined;
  let lastProgress = 0;
  let lastSync = 0;
  return onStatus((s, state) => {
    if (s.progress !== undefined) lastProgress = s.progress;
    if (state && last && ACTIVE.has(last) && !ACTIVE.has(state)) {
      if (state === 'FINISH') finishJob(1, 'print finished');
      else if (state === 'FAILED' || state === 'IDLE') finishJob(lastProgress / 100, `print stopped at ${lastProgress}%`);
    }
    if (state) last = state;
    // keep RFID spools in step with the AMS (at most once a minute)
    if (s.ams && getSettings().amsSync !== false && Date.now() - lastSync > 60_000) {
      lastSync = Date.now();
      try {
        const r = mergeAms(getSettings().spools, s.ams);
        if (r.added || r.updated) {
          updateSettings({ spools: r.spools });
          emit({ type: 'settings-updated', settings: getSettings() });
          lowStockAlerts(r.spools);
        }
      } catch {
        /* a malformed report: try again next time */
      }
    }
  });
}

// ---------------------------------------------------------------- alerts and advice

export function lowStockAlerts(spools: Spool[]) {
  const limit = getSettings().lowStockG ?? DEFAULT_LOW_G;
  const day = 24 * 3600_000;
  const low = spools.filter((s) => s.remainingG < limit && (!s.lowAlertAt || Date.now() - s.lowAlertAt > 3 * day));
  if (!low.length) return;
  notifyLocal('Filament running low', low.map((s) => `${s.name}${s.amsSlot ? ` (${slotLabel(s.amsSlot)})` : ''}: ${Math.round(s.remainingG)} g left`).join('\n'));
  const ids = new Set(low.map((s) => s.id));
  updateSettings({ spools: getSettings().spools.map((s) => (ids.has(s.id) ? { ...s, lowAlertAt: Date.now() } : s)) });
}

