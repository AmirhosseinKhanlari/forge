import { createSdkMcpServer, query, tool, type ModelInfo, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import fs from 'node:fs';
import { getProject, isInsideProjects, updateProject } from '../store.ts';
import path from 'node:path';
import { getSettings } from '../settings.ts';
import { childEnv } from '../paths.ts';
import { SYSTEM_PROMPT } from './prompt.ts';
import { TOOLS, imageBlock, runTool, type ToolCtx } from './tools.ts';
import type { Turn } from './session.ts';

/**
 * Claude backend: the Claude Agent SDK runs the agent loop using the user's own Claude Code
 * login (no API key in Forge). Forge's tools are exposed as an in-process MCP server.
 */

const BUILTIN_TOOLS = ['WebSearch', 'Read', 'Glob', 'Grep'];
const running = new Map<string, { q: Query; abort: AbortController }>();
const stopped = new Set<string>();

export async function claudeModels(): Promise<ModelInfo[]> {
  // Keep the prompt stream open (yielding nothing) just long enough to ask for the model list.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const q = query({
    prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
      await gate;
    })(),
    options: { tools: [], settingSources: [], persistSession: false, env: childEnv() },
  });
  try {
    return await q.supportedModels();
  } finally {
    release();
    q.close();
  }
}

function buildServer(ctx: ToolCtx) {
  return createSdkMcpServer({
    name: 'forge',
    version: '0.1.0',
    tools: TOOLS.map((t) =>
      tool(t.name, t.description, t.shape, async (args: any) => {
        const out = await runTool(t.name, args, ctx);
        const content: any[] = [{ type: 'text', text: out.text }];
        for (const img of out.images ?? []) {
          if (fs.existsSync(img)) content.push({ type: 'image', ...imageBlock(img) });
        }
        return { content, isError: out.isError };
      }),
    ),
  });
}

export async function runClaudeTurn(turn: Turn, userText: string, imagePaths: string[]) {
  const projectId = turn.projectId;
  const p = getProject(projectId);
  const settings = getSettings();
  const abort = new AbortController();
  const ctx: ToolCtx = { projectId, turn, signal: abort.signal };

  const content: any[] = [];
  for (const img of imagePaths) {
    if (!fs.existsSync(img)) continue;
    const b = imageBlock(img);
    content.push({ type: 'image', source: { type: 'base64', media_type: b.mimeType, data: b.data } });
  }
  content.push({ type: 'text', text: userText });
  const msg: SDKUserMessage = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null };

  const q = query({
    prompt: (async function* () {
      yield msg;
    })(),
    options: {
      model: settings.claudeModel || undefined,
      effort: settings.claudeEffort,
      cwd: p.dir,
      resume: p.agentSessionId,
      systemPrompt: SYSTEM_PROMPT,
      tools: BUILTIN_TOOLS,
      mcpServers: { forge: buildServer(ctx) },
      settingSources: [],
      permissionMode: 'default',
      includePartialMessages: true,
      abortController: abort,
      env: childEnv({ CLAUDE_AGENT_SDK_CLIENT_APP: 'forge/0.1.0' }),
      canUseTool: async (name, input) => {
        if (name.startsWith('mcp__forge__') || name === 'WebSearch') return { behavior: 'allow', updatedInput: input };
        if (name === 'Read' || name === 'Glob' || name === 'Grep') {
          // file tools only inside the projects folder (no reading keys, home folder, etc.)
          const target = String((input as any).file_path ?? (input as any).path ?? p.dir);
          const abs = path.isAbsolute(target) ? target : path.join(p.dir, target);
          if (isInsideProjects(abs) || abs === getSettings().projectsDir) return { behavior: 'allow', updatedInput: input };
          return { behavior: 'deny', message: 'Forge only lets you read files inside the projects folder.' };
        }
        return { behavior: 'deny', message: `${name} is not available in Forge.` };
      },
    },
  });
  running.set(projectId, { q, abort });

  let sawText = false;
  try {
    for await (const m of q) {
      if (m.type === 'system' && (m as any).subtype === 'init' && (m as any).session_id) {
        if (getProject(projectId).agentSessionId !== (m as any).session_id) {
          updateProject(projectId, { agentSessionId: (m as any).session_id });
        }
      } else if (m.type === 'stream_event' && !m.parent_tool_use_id) {
        const ev: any = m.event;
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
          turn.text(ev.delta.text);
          sawText = true;
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'text' && sawText) {
          turn.breakText();
        }
      } else if (m.type === 'assistant' && !m.parent_tool_use_id) {
        for (const b of m.message.content as any[]) {
          // Forge tools show their own chips; built-ins (web search, file reads) get a simple chip
          if (b.type === 'tool_use' && !String(b.name).startsWith('mcp__forge__')) {
            turn.add({ type: 'tool', id: b.id, name: b.name, input: b.input, status: 'done' });
          }
        }
        if ((m as any).error) turn.text(`\n\n⚠️ Claude error: ${(m as any).error}`);
      } else if (m.type === 'result') {
        if (m.session_id) updateProject(projectId, { agentSessionId: m.session_id });
        if (m.subtype !== 'success') {
          if (stopped.has(projectId)) {
            turn.text('\n\n_Stopped._');
            turn.finish();
            return;
          }
          const errs: string = (m as any).errors?.join?.('; ') ?? m.subtype;
          const friendly =
            m.subtype === 'error_max_turns'
              ? 'I hit the step limit for one message. Say "continue" to keep going.'
              : /diagnostic|stop_reason/.test(errs)
                ? 'The run ended unexpectedly. Send your message again to continue.'
                : `The agent stopped: ${errs}`;
          turn.fail(friendly);
          return;
        }
        turn.finish((m as any).total_cost_usd);
        return;
      }
    }
    turn.finish();
  } catch (e: any) {
    if (abort.signal.aborted) turn.finish();
    else {
      // a stale resumed session can fail; start fresh next time
      if (p.agentSessionId && /session|resume/i.test(String(e?.message))) updateProject(projectId, { agentSessionId: undefined });
      turn.fail(String(e?.message ?? e));
    }
  } finally {
    running.delete(projectId);
    stopped.delete(projectId);
  }
}

export async function stopClaude(projectId: string) {
  const r = running.get(projectId);
  if (!r) return;
  stopped.add(projectId);
  try {
    await r.q.interrupt();
  } catch {
    r.abort.abort();
  }
}
