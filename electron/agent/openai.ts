import fs from 'node:fs';
import { z } from 'zod';
import { requireKey } from '../keys.ts';
import { getSettings } from '../settings.ts';
import { SYSTEM_PROMPT } from './prompt.ts';
import { TOOLS, imageBlock, runTool, type ToolCtx } from './tools.ts';
import type { Turn } from './session.ts';

/**
 * Optional OpenAI backend (user's own key), using Chat Completions function calling with the
 * same Forge tools. Conversation history is kept in memory per project.
 */

const histories = new Map<string, any[]>();
const aborts = new Map<string, AbortController>();

function toolSchemas() {
  return TOOLS.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: z.toJSONSchema(z.object(t.shape), { target: 'draft-7', io: 'input' }),
    },
  }));
}

function imagePart(file: string) {
  const b = imageBlock(file);
  return { type: 'image_url', image_url: { url: `data:${b.mimeType};base64,${b.data}` } };
}

export async function openaiModels(): Promise<string[]> {
  const key = requireKey('openai');
  const res = await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`OpenAI models: ${res.status}`);
  const data: any = await res.json();
  return (data.data as any[])
    .map((m) => m.id as string)
    .filter((id) => /^(gpt|o\d|chatgpt)/.test(id) && !/audio|realtime|tts|transcribe|image|search|embedding/.test(id))
    .sort();
}

export async function runOpenAITurn(turn: Turn, userText: string, imagePaths: string[]) {
  const projectId = turn.projectId;
  const key = requireKey('openai');
  const model = getSettings().openaiModel || 'gpt-5';
  const abort = new AbortController();
  aborts.set(projectId, abort);
  const ctx: ToolCtx = { projectId, turn, signal: abort.signal };
  const history = histories.get(projectId) ?? [{ role: 'system', content: SYSTEM_PROMPT }];
  histories.set(projectId, history);

  const content: any[] = [{ type: 'text', text: userText }];
  for (const img of imagePaths) if (fs.existsSync(img)) content.push(imagePart(img));
  history.push({ role: 'user', content });

  try {
    for (let step = 0; step < 40; step++) {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        signal: abort.signal,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: history, tools: toolSchemas() }),
      });
      if (!res.ok) throw new Error(`OpenAI ${res.status}: ${(await res.text()).slice(0, 400)}`);
      const data: any = await res.json();
      const msg = data.choices?.[0]?.message;
      if (!msg) throw new Error('OpenAI returned no message');
      history.push(msg);
      if (msg.content) turn.text(msg.content);
      const calls: any[] = msg.tool_calls ?? [];
      if (!calls.length) break;
      const followImages: string[] = [];
      for (const c of calls) {
        let args: unknown = {};
        try {
          args = JSON.parse(c.function.arguments || '{}');
        } catch {
          history.push({ role: 'tool', tool_call_id: c.id, content: 'Error: arguments were not valid JSON' });
          continue;
        }
        const out = await runTool(c.function.name, args, ctx);
        history.push({ role: 'tool', tool_call_id: c.id, content: out.text });
        followImages.push(...(out.images ?? []));
      }
      // tool messages are text-only; show images in a follow-up user message
      if (followImages.length) {
        history.push({
          role: 'user',
          content: [{ type: 'text', text: 'Images returned by the tools above:' }, ...followImages.filter(fs.existsSync).map(imagePart)],
        });
      }
      turn.breakText();
    }
    turn.finish();
  } catch (e: any) {
    if (abort.signal.aborted) turn.finish();
    else turn.fail(String(e?.message ?? e));
  } finally {
    aborts.delete(projectId);
  }
}

export function stopOpenAI(projectId: string) {
  aborts.get(projectId)?.abort();
}

export function resetOpenAI(projectId: string) {
  histories.delete(projectId);
}
