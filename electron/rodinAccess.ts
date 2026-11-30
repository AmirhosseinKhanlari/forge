import type { GenerationRequest } from '../shared/types.ts';
import { RODIN_DEFAULT_TIER, rodinNeedsFullAccess, type RodinAccess } from './providers/rodin.ts';
import { getSettings, updateSettings } from './settings.ts';

/**
 * What Forge has learned about the user's Rodin API access level. Rodin has no endpoint that reports
 * it, so it is learned from results: API_NO_ACTIVE_SUBSCRIPTION on a Full-only request means Basic
 * (Creator plan); any accepted Full-only request means Full. "basic" is re-checked after 3 days or
 * when the Rodin key changes, so an upgraded plan is picked up.
 */
const BASIC_TTL = 3 * 86_400_000;

export function rodinAccess(): RodinAccess | undefined {
  const a = getSettings().rodinApiAccess;
  if (!a) return undefined;
  if (a.level === 'basic' && Date.now() - a.at > BASIC_TTL) return undefined;
  return a.level;
}

export function setRodinAccess(level: RodinAccess) {
  if (getSettings().rodinApiAccess?.level === level && level === 'full') return;
  updateSettings({ rodinApiAccess: { level, at: Date.now() } });
}

export function clearRodinAccess() {
  if (getSettings().rodinApiAccess) updateSettings({ rodinApiAccess: undefined });
}

const isGen = (r: GenerationRequest) => r.capability === 'image-to-3d' || r.capability === 'multi-image-to-3d' || r.capability === 'text-to-3d';

/**
 * On a Basic-access account, move a Rodin generation to the default (allowed) tier instead of
 * sending a request that would be rejected. Returns the note to show, or undefined if unchanged.
 */
export function fitRodinToAccess(req: GenerationRequest): { req: GenerationRequest; note?: string } {
  if (req.provider !== 'rodin' || rodinAccess() !== 'basic' || !isGen(req) || !rodinNeedsFullAccess(req)) return { req };
  if ((req.options ?? {}).pipeline === 'agentic') return { req };
  const was = String(req.options?.tier ?? 'default');
  return {
    req: { ...req, options: { ...req.options, tier: RODIN_DEFAULT_TIER } },
    note: `Switched ${was} → ${RODIN_DEFAULT_TIER}: your Rodin plan has Basic API access (Creator), which only allows Gen-2.5 Low / Extreme Low.`,
  };
}

/** Validation problem for a request the known access level can't run (undefined when fine or unknown). */
export function rodinAccessProblem(req: GenerationRequest): string | undefined {
  if (req.provider !== 'rodin' || rodinAccess() !== 'basic' || !rodinNeedsFullAccess(req)) return undefined;
  return 'Your Rodin plan has Basic API access (Creator): it allows Gen-2.5 Low, Gen-2.5 Extreme Low and rigging only. Choose Gen-2.5 Low, use another provider, or upgrade to a Rodin Business plan (after upgrading, re-save the Rodin key in Settings so Forge re-checks).';
}

/** One line for the AI describing the access level. */
export function rodinAccessLine(): string {
  const a = rodinAccess();
  if (a === 'basic') return 'Rodin API access: BASIC (Creator plan) — only tier Gen-2.5-Low or Gen-2.5-Extreme-Low, plus rig. Do not propose other Rodin tiers, Agentic, retexture, low-poly, segment or images.';
  if (a === 'full') return 'Rodin API access: FULL (Business/Unlimited) — every tier and capability is available.';
  return 'Rodin API access: unknown. Gen-2.5-Low / Gen-2.5-Extreme-Low (and rig) work on every API plan; Gen-2.5-Medium and above, Gen-2, Agentic, retexture, low-poly, segment and images need a Business/Unlimited plan. Prefer Gen-2.5-Low unless the user says they have Business access.';
}
