import type { ChatMessage, ChatPart } from '../../shared/types.ts';
import { emit } from '../events.ts';
import { loadChat, saveChat, uid } from '../store.ts';

/**
 * One assistant turn being written. Appends parts (text, tool chips, cost cards, model cards…)
 * to the assistant message, streams them to the window and persists the chat.
 */
export class Turn {
  readonly projectId: string;
  readonly message: ChatMessage;
  private messages: ChatMessage[];
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(projectId: string, userParts: ChatPart[]) {
    this.projectId = projectId;
    this.messages = loadChat(projectId);
    const user: ChatMessage = { id: uid(), role: 'user', createdAt: Date.now(), parts: userParts };
    this.messages.push(user);
    emit({ type: 'message-start', projectId, message: user });
    this.message = { id: uid(), role: 'assistant', createdAt: Date.now(), parts: [] };
    this.messages.push(this.message);
    emit({ type: 'message-start', projectId, message: this.message });
    this.persist(true);
  }

  text(delta: string) {
    if (!delta) return;
    const last = this.message.parts[this.message.parts.length - 1];
    if (last && last.type === 'text') last.text += delta;
    else this.message.parts.push({ type: 'text', text: delta });
    emit({ type: 'text-delta', projectId: this.projectId, messageId: this.message.id, text: delta });
    this.persist();
  }

  /** Force the next text into a new paragraph block (after tool calls). */
  breakText() {
    const last = this.message.parts[this.message.parts.length - 1];
    if (last && last.type === 'text' && !last.text.endsWith('\n\n')) last.text += '\n\n';
  }

  add(part: ChatPart): number {
    this.message.parts.push(part);
    emit({ type: 'part', projectId: this.projectId, messageId: this.message.id, part });
    this.persist();
    return this.message.parts.length - 1;
  }

  update(index: number, part: ChatPart) {
    this.message.parts[index] = part;
    emit({ type: 'part-update', projectId: this.projectId, messageId: this.message.id, partIndex: index, part });
    this.persist();
  }

  partAt(index: number): ChatPart | undefined {
    return this.message.parts[index];
  }

  finish(costUsd?: number) {
    // close any tool chips that never reported back
    this.message.parts.forEach((p, i) => {
      if (p.type === 'tool' && p.status === 'running') this.update(i, { ...p, status: 'done' });
    });
    this.persist(true);
    emit({ type: 'done', projectId: this.projectId, messageId: this.message.id, costUsd });
  }

  fail(message: string) {
    this.text(`\n\n⚠️ ${message}`);
    this.finish();
  }

  private persist(now = false) {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    const write = () => saveChat(this.projectId, this.messages);
    if (now) write();
    else this.saveTimer = setTimeout(write, 400);
  }
}
