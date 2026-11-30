import fs from 'node:fs';
import path from 'node:path';

/**
 * Pure helpers for talking to Bambu Lab printers on the LAN: model detection, the MQTT
 * `project_file` print command, .gcode.3mf validation and the port-6000 camera protocol.
 * No Electron imports here, so tests can load this file directly with Node.
 *
 * Sources (checked Nov 2026):
 * - ha-bambulab pybambu/commands.py PRINT_PROJECT_FILE_TEMPLATE and pybambu/utils.py
 *   build_print_project_file_command: https://github.com/greghesp/ha-bambulab (PR #2224 / issue #2207:
 *   the P2S needs an ftp:/// URL and decides bed levelling / flow calibration from the integer
 *   auto_bed_leveling and extrude_cali_flag fields, as Bambu Studio sends them).
 * - OpenBambuAPI mqtt.md / video.md: https://github.com/Doridian/OpenBambuAPI (documents
 *   `bed_levelling`, the RTSPS URL for X1/P2S and the port-6000 JPEG protocol for P1/A1).
 * - bambu-printer-mcp src/printers/bambu.ts: https://github.com/DMontgomery40/bambu-printer-mcp
 *   (upload path per model: X1/P1/P2S upload to /cache, A1/H2 to the root; P2S verified on
 *   firmware 01.02.00.00 with ftp:///cache/<name>).
 * - Bambuddy camera_profiles.py: https://github.com/maziggy/bambuddy (RTSPS 322 for X1/X2D/H2/P2S,
 *   port 6000 chamber image for A1/A1 mini/P1P/P1S).
 */

export type PrinterFamily = 'x1' | 'x1e' | 'p1' | 'a1' | 'p2s' | 'h2' | 'x2d' | 'unknown';

export interface PrinterModelInfo {
  family: PrinterFamily;
  /** Human name, e.g. "Bambu Lab P2S". */
  name: string;
  /** How to get a camera frame. 'auto' = try RTSPS, then the port-6000 socket. */
  camera: 'rtsp' | 'tcp6000' | 'auto';
  /** Older firmware addresses the uploaded file as file:///sdcard/<path>; newer as ftp:///<path>. */
  sdcardUrl: boolean;
  /** FTPS directory the .3mf is uploaded to ('' = root). */
  uploadDir: '' | 'cache';
}

/** First three serial characters → model (Bambu serials start with a model code). */
const SERIAL_PREFIX: Record<string, PrinterFamily> = {
  '00M': 'x1', // X1 Carbon
  '00W': 'x1', // X1
  '03W': 'x1e',
  '01S': 'p1', // P1P
  '01P': 'p1', // P1S
  '030': 'a1', // A1 mini
  '039': 'a1', // A1
  '22E': 'p2s',
  '094': 'h2', // H2D
  '093': 'h2', // H2S
};

const FAMILY_INFO: Record<PrinterFamily, Omit<PrinterModelInfo, 'family'>> = {
  x1: { name: 'Bambu Lab X1', camera: 'rtsp', sdcardUrl: true, uploadDir: 'cache' },
  x1e: { name: 'Bambu Lab X1E', camera: 'rtsp', sdcardUrl: true, uploadDir: 'cache' },
  p1: { name: 'Bambu Lab P1', camera: 'tcp6000', sdcardUrl: true, uploadDir: 'cache' },
  a1: { name: 'Bambu Lab A1', camera: 'tcp6000', sdcardUrl: true, uploadDir: '' },
  p2s: { name: 'Bambu Lab P2S', camera: 'rtsp', sdcardUrl: false, uploadDir: 'cache' },
  h2: { name: 'Bambu Lab H2', camera: 'rtsp', sdcardUrl: false, uploadDir: '' },
  x2d: { name: 'Bambu Lab X2D', camera: 'rtsp', sdcardUrl: false, uploadDir: '' },
  unknown: { name: 'Bambu Lab printer', camera: 'auto', sdcardUrl: false, uploadDir: '' },
};

function familyFromName(hint: string): PrinterFamily {
  const h = hint.toUpperCase();
  if (/\bX1E\b/.test(h)) return 'x1e';
  if (/\bX1(C| CARBON)?\b/.test(h)) return 'x1';
  if (/\bP2S\b/.test(h)) return 'p2s';
  if (/\bP1[PS]\b/.test(h)) return 'p1';
  if (/\bA1( MINI)?\b/.test(h)) return 'a1';
  if (/\bH2[DSC]( PRO)?\b/.test(h)) return 'h2';
  if (/\bX2D\b/.test(h)) return 'x2d';
  return 'unknown';
}

/**
 * Work out the printer model from its serial number, falling back to a model name such as the
 * default printer profile ("Bambu Lab P2S 0.4 nozzle").
 */
export function printerModel(serial: string, modelHint?: string): PrinterModelInfo {
  let family = SERIAL_PREFIX[serial.trim().slice(0, 3).toUpperCase()] ?? 'unknown';
  if (family === 'unknown' && modelHint) family = familyFromName(modelHint);
  const info = { family, ...FAMILY_INFO[family] };
  if (family !== 'unknown' && modelHint) {
    const exact = modelHint.match(/Bambu Lab (X1E|X1 Carbon|X1C|X1|P1P|P1S|A1 mini|A1|P2S|H2D Pro|H2D|H2S|H2C|X2D)/i);
    if (exact && familyFromName(exact[1]) === family) info.name = `Bambu Lab ${exact[1]}`;
  }
  return info;
}

// ---------------------------------------------------------------- print command

/** gcode_state values that mean a print is in progress and a new one must not be sent. */
const BUSY_STATES = new Set(['RUNNING', 'PAUSE', 'PREPARE', 'SLICING']);

export function isPrintInProgress(gcodeState: string | undefined): boolean {
  return !!gcodeState && BUSY_STATES.has(gcodeState.toUpperCase());
}

/** A printer-safe remote file name: ASCII only, no spaces, always ending in .gcode.3mf. */
export function remoteFileName(localPath: string): string {
  let base = path.basename(localPath).replace(/\.gcode\.3mf$/i, '').replace(/\.3mf$/i, '');
  base = base.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 60);
  return `${base || 'forge_print'}.gcode.3mf`;
}

export interface PrintOptions {
  plate: number;
  useAms: boolean;
  bedLevel: boolean;
  timelapse: boolean;
  amsMapping?: number[];
}

export interface ProjectFileTarget {
  /** Path to upload to over FTPS, e.g. "/cache/part.gcode.3mf". */
  uploadPath: string;
  /** URL the printer reads the file from, e.g. "ftp:///cache/part.gcode.3mf". */
  url: string;
}

export function projectFileTarget(model: PrinterModelInfo, fileName: string): ProjectFileTarget {
  const rel = model.uploadDir ? `${model.uploadDir}/${fileName}` : fileName;
  return { uploadPath: `/${rel}`, url: model.sdcardUrl ? `file:///sdcard/${rel}` : `ftp:///${rel}` };
}

export function validatePrintOptions(opts: PrintOptions): string | null {
  if (!Number.isInteger(opts.plate) || opts.plate < 1 || opts.plate > 99) return 'Plate must be a whole number from 1.';
  if (opts.amsMapping !== undefined) {
    if (!Array.isArray(opts.amsMapping) || opts.amsMapping.length === 0 || opts.amsMapping.length > 32) return 'AMS mapping must list one slot per filament.';
    // 0-15 = AMS trays (4 per unit), 254/255 = external spool, -1 = unused filament
    if (!opts.amsMapping.every((v) => Number.isInteger(v) && ((v >= -1 && v <= 15) || v === 254 || v === 255))) return 'AMS mapping has an invalid slot number.';
  }
  return null;
}

/**
 * The MQTT `project_file` command (published to device/<serial>/request).
 * Field set as Bambu Studio / ha-bambulab send it. Both spellings of bed levelling are sent
 * (`bed_leveling` is what Studio and ha-bambulab use, OpenBambuAPI documents `bed_levelling`);
 * the integer `auto_bed_leveling` / `extrude_cali_flag` are what newer firmware (P2S) obeys.
 */
export function buildProjectFileCommand(args: {
  url: string;
  subtaskName: string;
  opts: PrintOptions;
  sequenceId: string;
}): { print: Record<string, unknown> } {
  const { url, subtaskName, opts, sequenceId } = args;
  return {
    print: {
      sequence_id: sequenceId,
      command: 'project_file',
      param: `Metadata/plate_${opts.plate}.gcode`,
      project_id: '0',
      profile_id: '0',
      task_id: '0',
      subtask_id: '0',
      subtask_name: subtaskName,
      url,
      md5: '',
      timelapse: opts.timelapse,
      bed_type: 'auto',
      bed_leveling: opts.bedLevel,
      bed_levelling: opts.bedLevel,
      auto_bed_leveling: opts.bedLevel ? 1 : 0,
      flow_cali: true,
      extrude_cali_flag: 1,
      vibration_cali: true,
      layer_inspect: true,
      use_ams: opts.useAms,
      ams_mapping: opts.amsMapping && opts.amsMapping.length ? opts.amsMapping : [0],
    },
  };
}

/** Text for the native confirmation dialog. */
export function confirmDetail(fileName: string, opts: PrintOptions): string {
  return [
    `File: ${fileName}`,
    `Plate: ${opts.plate}`,
    `AMS: ${opts.useAms ? 'on' : 'off (external spool)'}`,
    `Bed levelling: ${opts.bedLevel ? 'on' : 'off'}`,
    `Timelapse: ${opts.timelapse ? 'on' : 'off'}`,
    '',
    'Make sure the build plate is clear.',
  ].join('\n');
}

// ---------------------------------------------------------------- .gcode.3mf validation

/** Names of the entries in a zip file (reads only the central directory). */
export function listZipEntries(file: string): string[] {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size < 22) throw new Error('not a zip file');
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('not a zip file');
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      // zip64: the locator sits right before the classic end record
      const loc = eocd - 20;
      if (loc < 0 || tail.readUInt32LE(loc) !== 0x07064b50) throw new Error('unsupported zip64 file');
      const z64Off = Number(tail.readBigUInt64LE(loc + 8));
      const z64 = Buffer.alloc(56);
      fs.readSync(fd, z64, 0, 56, z64Off);
      if (z64.readUInt32LE(0) !== 0x06064b50) throw new Error('bad zip64 record');
      count = Number(z64.readBigUInt64LE(32));
      cdSize = Number(z64.readBigUInt64LE(40));
      cdOffset = Number(z64.readBigUInt64LE(48));
    }
    if (cdOffset + cdSize > size) throw new Error('truncated zip file');
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOffset);
    const names: string[] = [];
    let p = 0;
    for (let i = 0; i < count && p + 46 <= cd.length; i++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip directory');
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      names.push(cd.toString('utf8', p + 46, p + 46 + nameLen));
      p += 46 + nameLen + extraLen + commentLen;
    }
    return names;
  } finally {
    fs.closeSync(fd);
  }
}

export const GCODE_3MF_HELP =
  'Slice it first: Bambu Studio CLI `--slice 0 --export-3mf <out>.3mf` (or File → Export → Export plate sliced file in Bambu Studio).';

/**
 * A printable file is a "gcode 3mf": a 3MF with the sliced G-code inside (Metadata/plate_<N>.gcode).
 * A plain project 3MF has only the model and settings and the printer cannot run it.
 */
export function validateGcode3mf(file: string, plate: number): { ok: true; plates: number[] } | { ok: false; error: string } {
  if (!fs.existsSync(file)) return { ok: false, error: `File not found: ${path.basename(file)}` };
  if (!/\.3mf$/i.test(file)) return { ok: false, error: 'Only sliced .3mf files can be sent to the printer.' };
  let names: string[];
  try {
    names = listZipEntries(file);
  } catch (e: any) {
    return { ok: false, error: `${path.basename(file)} is not a valid 3MF (${e?.message ?? e}).` };
  }
  const plates = names
    .map((n) => n.match(/^Metadata\/plate_(\d+)\.gcode$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => Number(m[1]))
    .sort((a, b) => a - b);
  if (!plates.length) return { ok: false, error: `${path.basename(file)} has no sliced G-code inside (it's a project file, not a sliced "gcode 3mf"). ${GCODE_3MF_HELP}` };
  if (!plates.includes(plate)) return { ok: false, error: `Plate ${plate} isn't sliced in ${path.basename(file)}. Sliced plates: ${plates.join(', ')}.` };
  return { ok: true, plates };
}

// ---------------------------------------------------------------- camera

export function rtspUrl(host: string, accessCode: string): string {
  return `rtsps://bblp:${encodeURIComponent(accessCode)}@${host}:322/streaming/live/1`;
}

/**
 * Port-6000 auth packet (P1/A1 chamber camera, OpenBambuAPI video.md): 0x40 0 0 0, 0x00 0x30 0 0,
 * 8 zero bytes, username padded to 32 bytes, access code padded to 32 bytes = 80 bytes.
 */
export function cameraAuthPacket(user: string, accessCode: string): Buffer {
  const b = Buffer.alloc(80);
  b.writeUInt32LE(0x40, 0);
  b.writeUInt32LE(0x3000, 4);
  b.write(user, 16, 32, 'ascii');
  b.write(accessCode, 48, 32, 'ascii');
  return b;
}

/**
 * Pull the first complete JPEG out of a port-6000 stream buffer. Each frame is a 16-byte header
 * (bytes 0-3: little-endian payload length) followed by the JPEG. Returns null until a whole
 * frame has arrived; throws if the data isn't JPEG.
 */
export function extractFirstJpeg(buf: Buffer): Buffer | null {
  if (buf.length < 16) return null;
  const len = buf.readUInt32LE(0);
  if (len === 0 || len > 20 * 1024 * 1024) throw new Error('unexpected camera frame header');
  if (buf.length < 16 + len) return null;
  const jpeg = buf.subarray(16, 16 + len);
  if (!isJpeg(jpeg)) throw new Error('camera frame is not a JPEG');
  return Buffer.from(jpeg);
}

export function isJpeg(b: Buffer): boolean {
  return b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9;
}

/** Remove secrets from text (e.g. ffmpeg error output that echoes the RTSP URL). */
export function redact(text: string, secrets: (string | null | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (!s) continue;
    out = out.split(s).join('***');
    const enc = encodeURIComponent(s);
    if (enc !== s) out = out.split(enc).join('***');
  }
  return out.replace(/(rtsps?:\/\/[^:\s/]+:)[^@\s]+@/gi, '$1***@');
}
