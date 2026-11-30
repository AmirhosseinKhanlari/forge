import fs from 'node:fs';
import type { ChatPart } from '../../shared/types.ts';
import { getProject } from '../store.ts';
import { getSettings } from '../settings.ts';
import { emit } from '../events.ts';
import { Turn } from './session.ts';
import { declineAll } from '../hub.ts';
import { runClaudeTurn, stopClaude } from './claude.ts';
import { runOpenAITurn, stopOpenAI } from './openai.ts';

const busy = new Set<string>();

export interface SendArgs {
  projectId: string;
  text: string;
  images?: string[]; // absolute paths already inside the project
  commentIds?: string[];
}

/** Compose the user's message (text, attached images, referenced pins) and run one agent turn. */
export async function sendToAgent({ projectId, text, images = [], commentIds = [] }: SendArgs) {
  if (busy.has(projectId)) throw new Error('Forge is still working on the previous message. Stop it or wait.');
  const p = getProject(projectId);
  const pins = p.comments.filter((c) => commentIds.includes(c.id));
  let prompt = text.trim();
  if (pins.length) {
    const lines = pins.map(
      (c) =>
        `#${c.n} [${c.id}] on ${c.versionId} at (${c.point.map((x) => x.toFixed(1)).join(', ')}) mm, surface normal (${c.normal
          .map((x) => x.toFixed(2))
          .join(', ')}): "${c.text}"`,
    );
    prompt = `${prompt ? prompt + '\n\n' : ''}Pinned comments on the model:\n${lines.join('\n')}`;
  }
  // Each pin carries two images: the user's own view (pin marked) and a straight-on close-up of the spot.
  const pinShots: string[] = [];
  const shotLines: string[] = [];
  for (const c of pins) {
    const shots = (c.shots ?? []).filter((f) => fs.existsSync(f));
    if (!shots.length) continue;
    pinShots.push(...shots);
    shotLines.push(
      `#${c.n}: ${shots.length === 2 ? 'image 1 = the user\'s view when pinning, image 2 = straight-on close-up' : 'image = close-up'}; the lime marker numbered ${c.n} is the exact spot`,
    );
  }
  if (shotLines.length) prompt += `\n\nPin images attached (in order):\n${shotLines.join('\n')}`;
  const parts: ChatPart[] = [];
  if (prompt) parts.push({ type: 'text', text: prompt });
  for (const img of images) parts.push({ type: 'image', path: img });
  for (const img of pinShots) parts.push({ type: 'image', path: img });
  const turn = new Turn(projectId, parts);
  busy.add(projectId);
  emit({ type: 'agent', projectId, running: true });
  emit({ type: 'busy', projectId, busy: true, label: 'Thinking…' });
  const backend = getSettings().backend;
  const run = backend === 'openai' ? runOpenAITurn : runClaudeTurn;
  const imageNote = images.length ? `\n\n(Attached image files: ${images.join(', ')})` : '';
  run(turn, (prompt || 'See the attached image.') + imageNote, [...images, ...pinShots])
    .catch((e) => turn.fail(String(e?.message ?? e)))
    .finally(() => {
      busy.delete(projectId);
      emit({ type: 'agent', projectId, running: false });
      emit({ type: 'busy', projectId, busy: false });
    });
  return { messageId: turn.message.id };
}

export async function stopAgent(projectId: string) {
  declineAll(projectId); // open cost cards: nothing gets charged after Stop
  await stopClaude(projectId);
  stopOpenAI(projectId);
}

export function isBusy(projectId: string) {
  return busy.has(projectId);
}
