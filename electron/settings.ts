import fs from 'node:fs';
import type { AppSettings } from '../shared/types.ts';
import { BAMBU_APP, defaultProjectsDir, userDataFile } from './paths.ts';

const DEFAULTS: AppSettings = {
  backend: 'claude',
  claudeModel: 'opus',
  claudeEffort: 'high',
  openaiModel: 'gpt-5',
  defaultPrinterId: 'Bambu Lab P2S 0.4 nozzle',
  defaultProvider: 'meshy',
  bambuStudioPath: BAMBU_APP,
  projectsDir: defaultProjectsDir(),
  confirmPaidCalls: true,
  allowComputerUse: true,
  theme: 'system',
  currency: 'USD',
  electricityPerKwh: 0.17,
  printerWatts: 110,
  spools: [],
  monitor: { enabled: false, intervalMin: 3 },
  draftMode: false,
};

let cache: AppSettings | null = null;

export function getSettings(): AppSettings {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(userDataFile('settings.json'), 'utf8'));
    cache = { ...DEFAULTS, ...raw, confirmPaidCalls: true };
  } catch {
    cache = { ...DEFAULTS };
  }
  return cache!;
}

export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  const next = { ...getSettings(), ...patch, confirmPaidCalls: true as const };
  fs.writeFileSync(userDataFile('settings.json'), JSON.stringify(next, null, 2));
  cache = next;
  return next;
}
