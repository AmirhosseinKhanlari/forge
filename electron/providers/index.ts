// Provider registry: one adapter per 3D-generation service.

import type { Capability, CapabilityId, ProviderId } from '../../shared/types';
import type { ProviderAdapter } from './types';
import type { ExtDeps } from './common.ts';
import { createMeshyAdapter } from './meshy.ts';
import { createRodinAdapter } from './rodin.ts';
import { createTripoAdapter } from './tripo.ts';

export type Providers = Record<ProviderId, ProviderAdapter>;

export function createProviders(deps?: ExtDeps): Providers {
  return {
    meshy: createMeshyAdapter(deps),
    rodin: createRodinAdapter(deps),
    tripo: createTripoAdapter(deps),
  };
}

/** The capability schema, or undefined when that provider does not offer it. */
export function getCapability(providers: Providers, id: ProviderId, capId: CapabilityId): Capability | undefined {
  return providers[id]?.capabilities.find((c) => c.id === capId);
}

export { createMeshyAdapter, createRodinAdapter, createTripoAdapter };
export { ProviderError, resolveOptions } from './common.ts';
export type { ProviderAdapter };
