import type { SliceSettings } from './types';

/** Plain-language list of the slicer fixes a project uses (readiness panel and messages). */
export function describeSliceFixes(s: Partial<SliceSettings> | undefined): string[] {
  if (!s) return [];
  const out: string[] = [];
  if (s.supports) out.push(`supports ${s.supports}`);
  if (s.brim) out.push(`brim ${s.brim}`);
  if (s.overrides?.wall_generator === 'arachne') out.push('Arachne walls (keep thin details)');
  if (s.overrides?.slow_down_layer_time) out.push('slower small layers');
  if (s.filamentOverrides?.nozzle_temperature) out.push(`anti-stringing (${s.filamentOverrides.nozzle_temperature} °C)`);
  return out;
}
