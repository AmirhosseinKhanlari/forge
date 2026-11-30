import type { BrowserWindow } from 'electron';
import type { AgentEvent } from '../shared/types.ts';

/** Tiny bridge so any main-process module can stream events to the window. */
let win: BrowserWindow | null = null;

export function setWindow(w: BrowserWindow | null) {
  win = w;
}

export function getWindow(): BrowserWindow | null {
  return win && !win.isDestroyed() ? win : null;
}

export function emit(ev: AgentEvent) {
  getWindow()?.webContents.send('forge:event', ev);
}

export function emitRaw(channel: string, payload: unknown) {
  getWindow()?.webContents.send(channel, payload);
}
