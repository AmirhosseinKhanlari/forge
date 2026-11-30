import type {
  Capability,
  CapabilityId,
  CostEstimate,
  GenerationRequest,
  ProviderBalance,
  ProviderId,
  TaskStatus,
} from '../../shared/types';

/**
 * One 3D-generation provider (Meshy, Hyper3D Rodin, Tripo).
 * Implementations must be pure HTTP clients: no Electron imports, no file writes
 * other than reading input files they are given. `fetchImpl` is injectable for tests.
 */
export interface ProviderAdapter {
  id: ProviderId;
  name: string;
  website: string;
  /** Every capability this provider offers, with full option schemas. */
  capabilities: Capability[];
  /** Cost of a request before it is sent. Must never call the network. */
  estimateCost(req: GenerationRequest): CostEstimate;
  /** Validate a request locally; return human-readable problems (empty = ok). */
  validate(req: GenerationRequest): string[];
  balance(apiKey: string): Promise<ProviderBalance>;
  /** Create the task. Returns an opaque handle that poll() understands. */
  submit(req: GenerationRequest, apiKey: string): Promise<{ taskId: string; handle: string }>;
  poll(handle: string, apiKey: string): Promise<TaskStatus>;
  /** Cancel if the provider supports it; resolve false otherwise. */
  cancel(handle: string, apiKey: string): Promise<boolean>;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface AdapterDeps {
  fetchImpl?: FetchLike;
  /** Read a local file (images, models). Injected so tests avoid disk. */
  readFile?: (path: string) => Promise<Uint8Array>;
}

export type { Capability, CapabilityId };
