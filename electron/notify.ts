import { Notification } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

/** macOS notifications and optional phone push through ntfy.sh. */

export function notifyLocal(title: string, body: string, imagePath?: string) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, silent: false, ...(imagePath && fs.existsSync(imagePath) ? { icon: imagePath } : {}) });
  n.show();
}

export function isValidNtfyTopic(topic: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(topic);
}

/** Header values must be Latin-1; ntfy accepts RFC 2047 encoded words for anything else. */
function headerValue(s: string): string {
  const clean = s.replace(/[\r\n]+/g, ' ').trim();
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

/**
 * Push to https://ntfy.sh/<topic>. With an image, the JPEG is the body (PUT, Filename header)
 * and the text goes in the Message header; without, the text is the body.
 */
export async function notifyNtfy(
  topic: string,
  msg: { title: string; message: string; imagePath?: string; priority?: 'default' | 'high' | 'urgent'; tags?: string[] },
): Promise<void> {
  if (!isValidNtfyTopic(topic)) throw new Error('The ntfy topic may only contain letters, digits, - and _.');
  const url = `https://ntfy.sh/${topic}`;
  const headers: Record<string, string> = { Title: headerValue(msg.title) };
  if (msg.priority) headers.Priority = msg.priority;
  if (msg.tags?.length) headers.Tags = msg.tags.join(',');
  let res: Response;
  if (msg.imagePath && fs.existsSync(msg.imagePath)) {
    headers.Filename = headerValue(path.basename(msg.imagePath));
    headers.Message = headerValue(msg.message);
    res = await fetch(url, { method: 'PUT', headers, body: fs.readFileSync(msg.imagePath), signal: AbortSignal.timeout(30_000) });
  } else {
    res = await fetch(url, { method: 'POST', headers, body: msg.message, signal: AbortSignal.timeout(30_000) });
  }
  if (!res.ok) throw new Error(`ntfy answered ${res.status}`);
}

/** Desktop notification plus (if a topic is set) a phone push. Never throws. */
export async function sendAlert(a: { title: string; message: string; imagePath?: string; level: 'warning' | 'failure'; ntfyTopic?: string }) {
  try {
    notifyLocal(a.title, a.message, a.imagePath);
  } catch {
    /* notifications unavailable */
  }
  if (a.ntfyTopic) {
    try {
      await notifyNtfy(a.ntfyTopic, {
        title: a.title,
        message: a.message,
        imagePath: a.imagePath,
        priority: a.level === 'failure' ? 'urgent' : 'high',
        tags: [a.level === 'failure' ? 'rotating_light' : 'warning', 'printer'],
      });
    } catch (e: any) {
      console.warn('[forge] ntfy push failed:', e?.message ?? e);
    }
  }
}
