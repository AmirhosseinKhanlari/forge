// Fake fetch for provider tests: no network, no real keys.

import type { GenerationRequest } from '../../shared/types.ts';

export interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

export type Responder = (call: Call, index: number) => Response | Promise<Response>;

export const KEY = 'test-key-not-real';

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** Builds a fetch that records every call and answers with `responder`. */
export function fakeFetch(responder: Responder) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    let body: unknown = init?.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        /* keep text */
      }
    }
    const call: Call = { url, method: init?.method ?? 'GET', headers, body };
    calls.push(call);
    return responder(call, calls.length - 1);
  };
  return { fetchImpl, calls };
}

/** Bytes keyed by path; unknown paths get a small PNG-ish buffer. */
export function fakeFiles(files: Record<string, Uint8Array> = {}) {
  const reads: string[] = [];
  const readFile = async (p: string) => {
    reads.push(p);
    return files[p] ?? new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  };
  return { readFile, reads };
}

export const noSleep = async () => {};

export function req(provider: GenerationRequest['provider'], capability: GenerationRequest['capability'], extra: Partial<GenerationRequest> = {}): GenerationRequest {
  return { provider, capability, options: {}, ...extra };
}
