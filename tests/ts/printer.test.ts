import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildProjectFileCommand,
  cameraAuthPacket,
  confirmDetail,
  extractFirstJpeg,
  isPrintInProgress,
  listZipEntries,
  printerModel,
  projectFileTarget,
  redact,
  remoteFileName,
  rtspUrl,
  validateGcode3mf,
  validatePrintOptions,
} from '../../electron/bambu-protocol.ts';
import { writeZip } from './zip.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-printer-test-'));
const opts = { plate: 1, useAms: true, bedLevel: false, timelapse: false };

test('model detection: serial prefix wins, profile name is the fallback', () => {
  assert.equal(printerModel('22E0ABCDEF12345').family, 'p2s');
  assert.equal(printerModel('01P00A123456789').family, 'p1');
  assert.equal(printerModel('00M00A123456789').family, 'x1');
  assert.equal(printerModel('039000000000000').family, 'a1');
  assert.equal(printerModel('XYZ', 'Bambu Lab P2S 0.4 nozzle').family, 'p2s');
  assert.equal(printerModel('XYZ', 'Bambu Lab P2S 0.4 nozzle').name, 'Bambu Lab P2S');
  assert.equal(printerModel('XYZ', 'Bambu Lab A1 mini 0.4 nozzle').family, 'a1');
  assert.equal(printerModel('XYZ', 'Bambu Lab X1E 0.4 nozzle').family, 'x1e');
  assert.equal(printerModel('XYZ').family, 'unknown');
  assert.equal(printerModel('XYZ').camera, 'auto');
});

test('camera protocol per model', () => {
  assert.equal(printerModel('22E1').camera, 'rtsp');
  assert.equal(printerModel('00M1').camera, 'rtsp');
  assert.equal(printerModel('0941').camera, 'rtsp');
  assert.equal(printerModel('01S1').camera, 'tcp6000');
  assert.equal(printerModel('0301').camera, 'tcp6000');
});

test('upload path and URL per model family', () => {
  assert.deepEqual(projectFileTarget(printerModel('22E1'), 'a.gcode.3mf'), { uploadPath: '/cache/a.gcode.3mf', url: 'ftp:///cache/a.gcode.3mf' });
  assert.deepEqual(projectFileTarget(printerModel('0941'), 'a.gcode.3mf'), { uploadPath: '/a.gcode.3mf', url: 'ftp:///a.gcode.3mf' });
  assert.deepEqual(projectFileTarget(printerModel('00M1'), 'a.gcode.3mf'), { uploadPath: '/cache/a.gcode.3mf', url: 'file:///sdcard/cache/a.gcode.3mf' });
  assert.deepEqual(projectFileTarget(printerModel('0391'), 'a.gcode.3mf'), { uploadPath: '/a.gcode.3mf', url: 'file:///sdcard/a.gcode.3mf' });
});

test('busy states block a new print', () => {
  for (const s of ['RUNNING', 'PAUSE', 'PREPARE', 'running']) assert.equal(isPrintInProgress(s), true, s);
  for (const s of ['IDLE', 'FINISH', 'FAILED', undefined]) assert.equal(isPrintInProgress(s), false, String(s));
});

test('remote file names are ASCII and end in .gcode.3mf', () => {
  assert.equal(remoteFileName('/x/My Lion v2.3mf'), 'My_Lion_v2.gcode.3mf');
  assert.equal(remoteFileName('/x/part.gcode.3mf'), 'part.gcode.3mf');
  assert.equal(remoteFileName('/x/café déjà.3mf'), 'cafe_deja.gcode.3mf');
  assert.equal(remoteFileName('/x/日本.3mf'), 'forge_print.gcode.3mf');
});

test('project_file payload has the full field set', () => {
  const cmd = buildProjectFileCommand({ url: 'ftp:///cache/a.gcode.3mf', subtaskName: 'a', opts: { ...opts, amsMapping: [2, 0] }, sequenceId: '42' });
  assert.deepEqual(cmd, {
    print: {
      sequence_id: '42', command: 'project_file', param: 'Metadata/plate_1.gcode', project_id: '0', profile_id: '0', task_id: '0', subtask_id: '0',
      subtask_name: 'a', url: 'ftp:///cache/a.gcode.3mf', md5: '', timelapse: false, bed_type: 'auto',
      bed_leveling: false, bed_levelling: false, auto_bed_leveling: 0, flow_cali: true, extrude_cali_flag: 1,
      vibration_cali: true, layer_inspect: true, use_ams: true, ams_mapping: [2, 0],
    },
  });
  const p3 = buildProjectFileCommand({ url: 'u', subtaskName: 'b', opts: { plate: 3, useAms: false, bedLevel: true, timelapse: true }, sequenceId: '1' }).print;
  assert.equal(p3.param, 'Metadata/plate_3.gcode');
  assert.equal(p3.auto_bed_leveling, 1);
  assert.equal(p3.timelapse, true);
  assert.equal(p3.use_ams, false);
  assert.deepEqual(p3.ams_mapping, [0]);
});

test('print options validation', () => {
  assert.equal(validatePrintOptions(opts), null);
  assert.match(validatePrintOptions({ ...opts, plate: 0 })!, /Plate/);
  assert.match(validatePrintOptions({ ...opts, plate: 1.5 })!, /Plate/);
  assert.match(validatePrintOptions({ ...opts, amsMapping: [] })!, /AMS/);
  assert.match(validatePrintOptions({ ...opts, amsMapping: [99] })!, /AMS/);
  assert.equal(validatePrintOptions({ ...opts, amsMapping: [0, 3, 254, -1] }), null);
});

test('gcode 3mf validation: accepts sliced, rejects project-only and wrong plate', () => {
  const sliced = path.join(tmp, 'sliced.3mf');
  writeZip(sliced, { '3D/3dmodel.model': '<model/>', 'Metadata/plate_1.gcode': 'G28\n', 'Metadata/plate_2.gcode': 'G28\n', 'Metadata/plate_1.gcode.md5': 'x' });
  assert.deepEqual(listZipEntries(sliced).sort(), ['3D/3dmodel.model', 'Metadata/plate_1.gcode', 'Metadata/plate_1.gcode.md5', 'Metadata/plate_2.gcode']);
  assert.deepEqual(validateGcode3mf(sliced, 2), { ok: true, plates: [1, 2] });
  const wrong = validateGcode3mf(sliced, 3);
  assert.equal(wrong.ok, false);
  assert.match((wrong as any).error, /Plate 3 isn't sliced.*1, 2/);

  const project = path.join(tmp, 'project.3mf');
  writeZip(project, { '3D/3dmodel.model': '<model/>', 'Metadata/plate_1.png': 'png' });
  const r = validateGcode3mf(project, 1);
  assert.equal(r.ok, false);
  assert.match((r as any).error, /no sliced G-code.*--slice 0 --export-3mf/);

  const junk = path.join(tmp, 'junk.3mf');
  fs.writeFileSync(junk, 'not a zip at all, just text that is long enough');
  assert.match((validateGcode3mf(junk, 1) as any).error, /not a valid 3MF/);
  assert.match((validateGcode3mf(path.join(tmp, 'missing.3mf'), 1) as any).error, /not found/);
  const stl = path.join(tmp, 'x.stl');
  fs.writeFileSync(stl, 'solid');
  assert.match((validateGcode3mf(stl, 1) as any).error, /Only sliced .3mf/);
});

test('confirmation text lists the settings and the plate warning', () => {
  const d = confirmDetail('lion.gcode.3mf', { ...opts, plate: 2 });
  assert.match(d, /lion\.gcode\.3mf/);
  assert.match(d, /Plate: 2/);
  assert.match(d, /AMS: on/);
  assert.match(d, /Bed levelling: off/);
  assert.match(d, /Make sure the build plate is clear\./);
});

test('camera auth packet layout (port 6000)', () => {
  const p = cameraAuthPacket('bblp', '12345678');
  assert.equal(p.length, 80);
  assert.deepEqual([...p.subarray(0, 8)], [0x40, 0, 0, 0, 0, 0x30, 0, 0]);
  assert.ok(p.subarray(8, 16).every((b) => b === 0));
  assert.equal(p.toString('ascii', 16, 20), 'bblp');
  assert.ok(p.subarray(20, 48).every((b) => b === 0));
  assert.equal(p.toString('ascii', 48, 56), '12345678');
  assert.ok(p.subarray(56, 80).every((b) => b === 0));
});

test('port-6000 frame parsing waits for a whole JPEG', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
  const header = Buffer.alloc(16);
  header.writeUInt32LE(jpeg.length, 0);
  const stream = Buffer.concat([header, jpeg, Buffer.from([9, 9, 9])]);
  assert.equal(extractFirstJpeg(stream.subarray(0, 10)), null);
  assert.equal(extractFirstJpeg(stream.subarray(0, 20)), null);
  assert.deepEqual(extractFirstJpeg(stream), jpeg);
  const bad = Buffer.concat([header, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9])]);
  assert.throws(() => extractFirstJpeg(bad), /not a JPEG/);
});

test('secrets are scrubbed from error text', () => {
  const url = rtspUrl('192.168.1.5', 'ab/cd12');
  assert.equal(url, 'rtsps://bblp:ab%2Fcd12@192.168.1.5:322/streaming/live/1');
  const msg = redact(`[rtsp @ 0x1] method DESCRIBE failed: ${url} code ab/cd12`, ['ab/cd12']);
  assert.ok(!msg.includes('ab/cd12') && !msg.includes('ab%2Fcd12'), msg);
  assert.match(redact('rtsps://bblp:secret@h:322/x', []), /bblp:\*\*\*@/);
});

test('a real Bambu Studio sliced export validates (if one exists locally)', (t) => {
  const real = path.join(os.homedir(), 'Forge/Projects/reindeer-test/assemblies/HWAups/plates-1796049611344/assembly.3mf');
  if (!fs.existsSync(real)) return t.skip('no local sliced 3mf');
  assert.equal(validateGcode3mf(real, 1).ok, true);
});
