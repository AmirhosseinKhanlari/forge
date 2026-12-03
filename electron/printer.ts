import mqtt, { type MqttClient } from 'mqtt';
import { Client as FtpClient } from 'basic-ftp';
import { dialog } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { PrinterConnection, PrinterStatus } from '../shared/types.ts';
import { parseAms } from './inventoryCore.ts';
import { getKey } from './keys.ts';
import { emitRaw, getWindow } from './events.ts';
import { userDataFile } from './paths.ts';
import { getSettings } from './settings.ts';
import {
  buildProjectFileCommand,
  confirmDetail,
  isPrintInProgress,
  printerModel,
  projectFileTarget,
  redact,
  remoteFileName,
  validateGcode3mf,
  validatePrintOptions,
  type PrinterModelInfo,
  type PrintOptions,
} from './bambu-protocol.ts';

/**
 * Connection to a Bambu Lab printer on the local network (LAN MQTT, port 8883).
 * Status is read-only (subscribe + pushall). The ONLY command Forge ever sends is `project_file`
 * from sendPrint(), which runs only after the user clicks "Start print" in a native dialog and is
 * wired to a UI button only (never an AI tool). Forge never pauses, resumes or stops prints.
 * Needs the printer's IP, serial number and LAN access code (stored in the Keychain as 'bambu').
 * Newer Bambu firmware only allows third-party LAN access in LAN-only / Developer mode.
 */

const FILE = () => userDataFile('printer.json');
let client: MqttClient | null = null;
let status: PrinterStatus = { online: false };
/** Raw gcode_state from the printer (IDLE, PREPARE, RUNNING, PAUSE, FINISH, FAILED…). */
let gcodeState: string | undefined;
const statusListeners = new Set<(s: PrinterStatus, gcodeState?: string) => void>();
const reportListeners = new Set<(print: Record<string, any>) => void>();

export function getConnection(): PrinterConnection | null {
  try {
    return JSON.parse(fs.readFileSync(FILE(), 'utf8'));
  } catch {
    return null;
  }
}

export function saveConnection(c: PrinterConnection | null) {
  if (c) fs.writeFileSync(FILE(), JSON.stringify(c, null, 2));
  else fs.rmSync(FILE(), { force: true });
  disconnect();
}

export function getStatus(): PrinterStatus {
  return status;
}

/** Raw printer state, e.g. 'RUNNING' (status.state holds the friendly text). */
export function getGcodeState(): string | undefined {
  return status.online ? gcodeState : undefined;
}

/** True while the printer reports an active print (RUNNING). */
export function isPrinting(): boolean {
  return status.online && gcodeState === 'RUNNING';
}

/** Called on every status update; returns an unsubscribe function. */
export function onStatus(fn: (s: PrinterStatus, gcodeState?: string) => void): () => void {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}

/** The printer model, from the serial prefix or the default printer profile. */
export function printerInfo(): PrinterModelInfo | null {
  const c = getConnection();
  if (!c) return null;
  return printerModel(c.serial, getSettings().defaultPrinterId);
}

function publish(s: PrinterStatus) {
  status = s;
  if (!s.online) gcodeState = undefined;
  emitRaw('printer:status', s);
  for (const fn of statusListeners) {
    try {
      fn(s, gcodeState);
    } catch {
      /* a listener must not break status updates */
    }
  }
}

const STATE_TEXT: Record<string, string> = {
  IDLE: 'Idle',
  PREPARE: 'Preparing',
  RUNNING: 'Printing',
  PAUSE: 'Paused',
  FINISH: 'Finished',
  FAILED: 'Failed',
  SLICING: 'Slicing',
};

export function connect(): Promise<PrinterStatus> {
  disconnect();
  const c = getConnection();
  const code = getKey('bambu');
  if (!c || !code) {
    publish({ online: false, error: 'Add the printer IP, serial and access code in Settings → Printer.' });
    return Promise.resolve(status);
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        resolve(status);
      }
    };
    client = mqtt.connect(`mqtts://${c.host}:8883`, {
      username: 'bblp',
      password: code,
      rejectUnauthorized: false, // the printer uses a self-signed certificate
      connectTimeout: 8000,
      reconnectPeriod: 15000,
    });
    const report = `device/${c.serial}/report`;
    client.on('connect', () => {
      client!.subscribe(report);
      // read-only request: ask the printer to send its full current status
      client!.publish(`device/${c.serial}/request`, JSON.stringify({ pushing: { sequence_id: '0', command: 'pushall' } }));
      publish({ ...status, online: true, error: undefined });
      setTimeout(done, 3000);
    });
    client.on('message', (_t, buf) => {
      try {
        const msg = JSON.parse(buf.toString());
        const pr = msg.print;
        if (!pr) return;
        for (const fn of reportListeners) fn(pr);
        const next: PrinterStatus = { ...status, online: true };
        if (pr.gcode_state) {
          gcodeState = String(pr.gcode_state).toUpperCase();
          next.state = STATE_TEXT[pr.gcode_state] ?? pr.gcode_state;
        }
        if (pr.mc_percent !== undefined) next.progress = pr.mc_percent;
        if (pr.layer_num !== undefined) next.layer = pr.layer_num;
        if (pr.total_layer_num !== undefined) next.totalLayers = pr.total_layer_num;
        if (pr.mc_remaining_time !== undefined) next.remainingMin = pr.mc_remaining_time;
        if (pr.nozzle_temper !== undefined) next.nozzleC = Math.round(pr.nozzle_temper);
        if (pr.bed_temper !== undefined) next.bedC = Math.round(pr.bed_temper);
        if (pr.subtask_name || pr.gcode_file) next.file = pr.subtask_name || pr.gcode_file;
        if (Array.isArray(pr.hms)) next.errors = pr.hms.map((h: any) => `HMS ${Number(h.attr).toString(16).toUpperCase()}-${Number(h.code).toString(16).toUpperCase()}`);
        if (pr.print_error) next.errors = [...(next.errors ?? []), `print_error ${pr.print_error}`];
        if (pr.ams?.ams || pr.vt_tray) next.ams = parseAms(pr, status.ams);
        publish(next);
        done();
      } catch {
        /* ignore malformed */
      }
    });
    client.on('error', (e) => {
      publish({ online: false, error: `Printer connection failed: ${e.message}` });
      done();
    });
    client.on('close', () => {
      if (status.online) publish({ ...status, online: false });
    });
    setTimeout(() => {
      if (!status.online) publish({ online: false, error: 'No answer from the printer. Check the IP, LAN-only/Developer mode and the access code.' });
      done();
    }, 10000);
  });
}

export function disconnect() {
  client?.end(true);
  client = null;
  status = { online: false };
  gcodeState = undefined;
}

// ---------------------------------------------------------------- send a print

let sending = false;

/**
 * Upload a sliced .gcode.3mf to the printer and start it. SAFETY: shows a native confirmation
 * dialog first and only continues on an explicit "Start print" click. Refuses while the printer
 * is offline or busy. Must only be wired to a UI button, never exposed as an AI tool.
 */
export async function sendPrint(
  file3mf: string,
  opts: { plate: number; useAms: boolean; bedLevel: boolean; timelapse: boolean; amsMapping?: number[] },
): Promise<{ ok: boolean; message: string }> {
  if (sending) return { ok: false, message: 'A print is already being sent. Wait for it to finish.' };
  sending = true;
  try {
    return await sendPrintInner(file3mf, { ...opts });
  } catch (e: any) {
    return { ok: false, message: `Couldn't send the print: ${redact(String(e?.message ?? e), [getKey('bambu')])}` };
  } finally {
    sending = false;
  }
}

async function sendPrintInner(file3mf: string, opts: PrintOptions): Promise<{ ok: boolean; message: string }> {
  const c = getConnection();
  const code = getKey('bambu');
  if (!c || !code) return { ok: false, message: 'Add the printer IP, serial and access code in Settings → Printer first.' };
  const bad = validatePrintOptions(opts);
  if (bad) return { ok: false, message: bad };
  const valid = validateGcode3mf(file3mf, opts.plate);
  if (!valid.ok) return { ok: false, message: valid.error };

  const ready = await freshStatus();
  if (!ready.ok) return ready;

  const model = printerModel(c.serial, getSettings().defaultPrinterId);
  const printerName = `${model.name} (${c.host})`;
  const fileName = path.basename(file3mf);
  const win = getWindow();
  const box = {
    type: 'warning' as const,
    buttons: ['Cancel', 'Start print'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: 'Start print',
    message: `Start this print on ${printerName}?`,
    detail: confirmDetail(fileName, opts),
  };
  const answer = win ? await dialog.showMessageBox(win, box) : await dialog.showMessageBox(box);
  if (answer.response !== 1) return { ok: false, message: 'Print cancelled. Nothing was sent to the printer.' };

  // time has passed while the dialog was open: check again before touching the printer
  const still = await freshStatus();
  if (!still.ok) return still;

  const remoteName = remoteFileName(file3mf);
  const target = projectFileTarget(model, remoteName);
  await uploadFtps(c.host, code, file3mf, target.uploadPath);

  if (!client?.connected) return { ok: false, message: 'The file was uploaded, but the printer connection dropped before the print could start. Nothing is printing.' };
  const sequenceId = String(Date.now() % 1_000_000_000);
  const cmd = buildProjectFileCommand({ url: target.url, subtaskName: remoteName.replace(/\.gcode\.3mf$/i, ''), opts, sequenceId });
  const ack = waitForPrintAck(20_000);
  await new Promise<void>((resolve, reject) =>
    client!.publish(`device/${c.serial}/request`, JSON.stringify(cmd), { qos: 1 }, (err) => (err ? reject(err) : resolve())),
  );
  const result = await ack;
  if (result === 'started') return { ok: true, message: `Printing ${fileName} on ${printerName}.` };
  if (result === 'sent') return { ok: true, message: `Sent ${fileName} to ${printerName}. The printer hasn't confirmed yet; watch its screen.` };
  return { ok: false, message: `The printer rejected the job: ${result.slice('error:'.length)}` };
}

/** Make sure we have a live connection and a current state; refuse when offline or busy. */
async function freshStatus(): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!client?.connected || !status.online) await connect();
  else {
    // ask for a full push and give the printer a moment to answer
    const c = getConnection()!;
    await new Promise<void>((resolve) => {
      const t = setTimeout(done, 2500);
      const off = onStatus(() => done());
      function done() {
        clearTimeout(t);
        off();
        resolve();
      }
      client!.publish(`device/${c.serial}/request`, JSON.stringify({ pushing: { sequence_id: '0', command: 'pushall' } }));
    });
  }
  if (!status.online) return { ok: false, message: `The printer is offline. ${status.error ?? 'Check that it is on and on the same network.'}` };
  if (!gcodeState) return { ok: false, message: "The printer didn't report its state, so Forge won't start a print. Try again in a moment." };
  if (isPrintInProgress(gcodeState)) return { ok: false, message: `The printer is busy (${status.state ?? gcodeState}). Wait for the current print to finish.` };
  return { ok: true };
}

/** Wait for the printer's answer to project_file: 'started', 'sent' (no answer yet) or 'error:<why>'. */
function waitForPrintAck(timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    const t = setTimeout(() => finish('sent'), timeoutMs);
    function finish(r: string) {
      clearTimeout(t);
      reportListeners.delete(onReport);
      resolve(r);
    }
    function onReport(pr: Record<string, any>) {
      if (pr.command === 'project_file' && typeof pr.result === 'string') {
        if (pr.result.toLowerCase() === 'success') return finish('started');
        return finish(`error:${pr.reason || pr.result}`);
      }
      const st = String(pr.gcode_state ?? '').toUpperCase();
      // (print_error isn't checked: it can be left over from an earlier print)
      if (st === 'PREPARE' || st === 'RUNNING' || st === 'SLICING') return finish('started');
    }
    reportListeners.add(onReport);
  });
}

/** Upload over implicit FTPS (port 990, user bblp). The printer's certificate is self-signed. */
async function uploadFtps(host: string, code: string, local: string, remotePath: string) {
  const ftp = new FtpClient(60_000);
  try {
    await ftp.access({ host, port: 990, user: 'bblp', password: code, secure: 'implicit', secureOptions: { rejectUnauthorized: false } });
    const dir = path.posix.dirname(remotePath);
    if (dir !== '/') {
      try {
        await ftp.ensureDir(dir); // also changes into it
      } catch {
        /* the folder usually exists already */
      }
      await ftp.cd('/');
    }
    await ftp.uploadFrom(local, remotePath);
  } catch (e: any) {
    throw new Error(`upload to the printer failed (${redact(String(e?.message ?? e), [code])}). Check that the printer has storage inserted and LAN mode is on.`);
  } finally {
    ftp.close();
  }
}
