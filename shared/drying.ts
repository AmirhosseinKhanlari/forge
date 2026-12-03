/** Highest AMS humidity (%) a filament tolerates before it should be dried (shared by main and renderer). */
export function dryLimit(filament: string): number {
  if (/PVA|PA\b|PA-|PAHT|PA6|PET-CF|PPS|PC\b/i.test(filament)) return 20;
  if (/TPU|PETG|PET\b/i.test(filament)) return 35;
  if (/ABS|ASA|HIPS/i.test(filament)) return 45;
  return 55; // PLA
}

/** Typical drying temperature and time for a filament family. */
export function dryingRecipe(filament: string): string {
  if (/TPU/i.test(filament)) return '55 °C for 8 h';
  if (/PETG|PET\b/i.test(filament)) return '65 °C for 8 h';
  if (/ABS|ASA/i.test(filament)) return '80 °C for 8 h';
  if (/PA|PC|PVA/i.test(filament)) return '80–90 °C for 12 h';
  return '50–55 °C for 6–8 h';
}
