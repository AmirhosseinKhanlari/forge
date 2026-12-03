import { dialog, ipcMain, nativeTheme, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { ExportFormat, GenerationRequest, KeyName, ProviderId, SliceSettings } from '../shared/types.ts';
import type { ProviderInfo } from '../shared/api.ts';
import { getSettings, updateSettings } from './settings.ts';
import { keyStatuses, requireKey, setKey } from './keys.ts';
import * as store from './store.ts';
import { emit, getWindow } from './events.ts';
import { estimate, providers, resolveApproval, runApproved, validate } from './hub.ts';
import { analyze, exportModel, importModel, lastSliceFor, listPrinters, meshEdit, openInBambu, slice, type MeshOp } from './ops.ts';
import { sendToAgent, stopAgent } from './agent/index.ts';
import { claudeModels } from './agent/claude.ts';
import { openaiModels, resetOpenAI } from './agent/openai.ts';
import { lastSlice } from './agent/tools.ts';
import { Turn } from './agent/session.ts';
import { permissions, requestPermissions } from './computer.ts';
import { applyFix, makePrintable, readiness, sliceAndAnalyze, testBand, thickness } from './readiness.ts';
import * as assembly from './assembly.ts';
import * as printlog from './printlog.ts';
import * as calibration from './calibration.ts';
import * as printer from './printer.ts';
import * as inventory from './inventory.ts';
import * as studio from './studio.ts';
import * as supports from './supports.ts';
import { emitRaw } from './events.ts';
import { ensureGcode3mf } from './ops.ts';
import { list3mf, view3mf } from './threemf.ts';
import { generateFins, removeFins } from './fins.ts';
import { BAMBU_BIN, nativeHelper, pythonBin } from './paths.ts';
import * as features from './features.ts';
import * as detector from './detector.ts';

const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;
const MODEL_EXT = /\.(stl|obj|glb|gltf|ply|3mf|off|fbx)$/i;

function handle(channel: string, fn: (...args: any[]) => any) {
  ipcMain.handle(channel, async (_e, ...args) => fn(...args));
}

function announce(projectId: string) {
  emit({ type: 'project-updated', project: store.getProject(projectId) });
}

export function registerIpc() {
  // settings + keys
  handle('settings:get', () => getSettings());
  handle('settings:update', (patch) => {
    const s = updateSettings(patch);
    if (patch.theme) nativeTheme.themeSource = s.theme;
    return s;
  });
  handle('keys:status', () => keyStatuses());
  handle('keys:set', (name: KeyName, value: string) => {
    setKey(name, value);
    return keyStatuses();
  });

  // projects
  handle('projects:list', () => store.listProjects());
  handle('projects:create', (name: string, printerId?: string) => store.createProject(name || 'Untitled', printerId));
  handle('projects:get', (id: string) => store.getProject(id));
  handle('projects:update', (id: string, patch) => store.updateProject(id, patch));
  handle('projects:trash', async (id: string) => {
    const dir = store.deleteProjectToTrash(id);
    await shell.trashItem(dir);
  });
  handle('projects:deleteVersion', async (id: string, versionId: string) => {
    if (!/^v\d+$/.test(versionId)) throw new Error('Bad version id');
    const { project, files } = store.deleteVersion(id, versionId);
    for (const f of files) await shell.trashItem(f).catch(() => {}); // recoverable from the Trash
    announce(id);
    return project;
  });
  handle('projects:reveal', (id: string) => shell.openPath(store.getProject(id).dir));
  handle('projects:saveThumb', (id: string, versionId: string, png: ArrayBuffer) => store.saveThumb(id, versionId, Buffer.from(png)));

  // chat
  handle('chat:load', (projectId: string) => store.loadChat(projectId));
  handle('chat:send', (args) => sendToAgent(args));
  handle('chat:stop', (projectId: string) => stopAgent(projectId));
  handle('chat:approval', (requestId: string, ok: boolean, edited?: { provider?: ProviderId; options?: Record<string, unknown> }) =>
    resolveApproval(requestId, ok, edited),
  );
  handle('chat:newSession', (projectId: string) => {
    store.updateProject(projectId, { agentSessionId: undefined });
    store.saveChat(projectId, []);
    resetOpenAI(projectId);
  });

  // inputs
  handle('inputs:pick', async (projectId: string) => {
    const r = await dialog.showOpenDialog(getWindow()!, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    });
    return r.canceled ? [] : r.filePaths.map((f) => store.importInput(projectId, f));
  });
  handle('inputs:import', (projectId: string, paths: string[]) =>
    paths.filter((f) => IMAGE_EXT.test(f)).map((f) => (store.isInsideProjects(f) ? f : store.importInput(projectId, f))),
  );
  handle('inputs:saveBuffer', (projectId: string, name: string, data: ArrayBuffer) =>
    store.writeInputBuffer(projectId, name, Buffer.from(data)),
  );
  handle('inputs:list', (projectId: string) => {
    const dir = path.join(store.getProject(projectId).dir, 'inputs');
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => IMAGE_EXT.test(f))
      .map((f) => path.join(dir, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  });

  // models
  handle('models:importDialog', async (projectId: string) => {
    const r = await dialog.showOpenDialog(getWindow()!, {
      properties: ['openFile'],
      filters: [{ name: '3D models', extensions: ['stl', 'obj', 'glb', 'gltf', 'ply', '3mf', 'off'] }],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const p = await importModel(projectId, r.filePaths[0]);
    announce(projectId);
    return p;
  });
  handle('models:importPath', async (projectId: string, file: string) => {
    if (!MODEL_EXT.test(file)) throw new Error('Unsupported model format.');
    const p = await importModel(projectId, file);
    announce(projectId);
    return p;
  });
  handle('models:edit', async (projectId: string, op: MeshOp, args: Record<string, unknown>, label: string) => {
    emit({ type: 'busy', projectId, busy: true, label: `${label}…` });
    try {
      const res = await meshEdit(projectId, op, args, label);
      announce(projectId);
      return res.project;
    } finally {
      emit({ type: 'busy', projectId, busy: false });
    }
  });
  handle('models:analyze', (projectId: string, versionId?: string) => analyze(projectId, versionId));
  handle('models:exportDialog', async (projectId: string, format: ExportFormat) => {
    const p = store.getProject(projectId);
    const r = await dialog.showSaveDialog(getWindow()!, {
      defaultPath: path.join(path.dirname(p.dir), `${p.name.replace(/[^\w\-]+/g, '-')}.${format}`),
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    });
    if (r.canceled || !r.filePath) return null;
    emit({ type: 'busy', projectId, busy: true, label: `Exporting ${format.toUpperCase()}…` });
    try {
      const out = await exportModel(projectId, format, r.filePath);
      shell.showItemInFolder(out);
      return out;
    } finally {
      emit({ type: 'busy', projectId, busy: false });
    }
  });

  handle('models:list3mf', (projectId: string) => list3mf(projectId));
  handle('models:view3mf', (projectId: string, file: string, plate?: number) => view3mf(projectId, file, plate ?? 0));
  handle('models:revealFile', (file: string) => {
    if (!store.isInsideProjects(file)) throw new Error('Only project files can be shown.');
    shell.showItemInFolder(file);
  });

  // slicing
  handle('slicing:printers', () => listPrinters());
  handle('slicing:slice', async (projectId: string, settings: Partial<SliceSettings>) => {
    const res = await sliceAndAnalyze(projectId, settings);
    lastSlice.set(projectId, res);
    return res;
  });
  handle('slicing:last', (projectId: string) => lastSliceFor(projectId));
  handle('slicing:readSupports', (file: string) => {
    if (!store.isInsideProjects(file)) throw new Error('Not a project file');
    const b = fs.readFileSync(file);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  });
  handle('slicing:openInBambu', (projectId: string) => openInBambu(projectId, lastSliceFor(projectId) ?? undefined));
  handle('slicing:openFile', async (file: string) => {
    if (!store.isInsideProjects(file) || !/\.(3mf|stl)$/i.test(file)) throw new Error('Only project .3mf/.stl files can be opened.');
    await new Promise<void>((resolve, reject) =>
      execFile('/usr/bin/open', ['-a', getSettings().bambuStudioPath, file], (err) => (err ? reject(err) : resolve())),
    );
  });

  // providers (direct use from the Generate panel)
  handle('providers:catalog', (): ProviderInfo[] =>
    (Object.values(providers) as any[]).map((p) => ({ id: p.id, name: p.name, website: p.website, capabilities: p.capabilities })),
  );
  handle('providers:estimate', (req: GenerationRequest) => ({ estimate: estimate(req), problems: validate(req) }));
  handle('providers:balance', (id: ProviderId) => providers[id].balance(requireKey(id)));
  handle('providers:generate', async (projectId: string, req: GenerationRequest) => {
    // The Generate button shows the exact cost; clicking it is the user's approval.
    const prov = providers[req.provider];
    const cap = prov.capabilities.find((c) => c.id === req.capability);
    const est = estimate(req);
    const turn = new Turn(projectId, [
      { type: 'text', text: `Generate · ${cap?.label ?? req.capability} with ${prov.name}${req.prompt ? `: "${req.prompt}"` : ''}` },
      ...(req.images ?? []).map((f) => ({ type: 'image' as const, path: f })),
    ]);
    turn.add({ type: 'cost', requestId: 'panel', provider: req.provider, capability: req.capability, estimate: est, options: req.options, status: 'approved' });
    emit({ type: 'busy', projectId, busy: true, label: `${prov.name}: submitting…` });
    try {
      const res = await runApproved(projectId, req, {
        onProgress: (s) => emit({ type: 'busy', projectId, busy: true, label: `${prov.name}: ${s.state} ${s.progress}%` }),
      });
      if (res.images) {
        for (const img of res.images) turn.add({ type: 'image', path: img });
        turn.text(`Saved ${res.images.length} reference image(s). Use one for image-to-3D next.`);
      } else if (res.version) {
        turn.add({ type: 'model', versionId: res.version.id });
        turn.text(`Done: **${res.version.id}** is ready (${res.status.creditsUsed ?? est.amount} ${est.unit}). Ask me to check printability, resize it or slice it for your printer.`);
      }
      turn.finish();
      announce(projectId);
    } catch (e: any) {
      turn.fail(String(e?.message ?? e));
      throw e;
    } finally {
      emit({ type: 'busy', projectId, busy: false });
    }
  });

  // comments
  handle('comments:add', (projectId: string, c) => {
    // only accept screenshot paths that live inside this project
    const shots = (c.shots ?? []).filter((f: string) => store.isInsideProjects(f) && fs.existsSync(f));
    return store.addComment(projectId, { ...c, shots });
  });
  handle('comments:saveShot', (projectId: string, name: string, png: ArrayBuffer) => {
    const p = store.getProject(projectId);
    const safe = name.replace(/[^\w.\-]+/g, '_').replace(/\.png$/i, '') + '.png';
    const file = store.projectPath(p, 'shots', 'pins', safe); // kept out of inputs/ so it is never used as a generation image
    fs.writeFileSync(file, Buffer.from(png));
    return file;
  });
  handle('comments:update', (projectId: string, id: string, patch) => store.updateComment(projectId, id, patch));
  handle('comments:remove', (projectId: string, id: string) => store.removeComment(projectId, id));

  // print readiness
  handle('readiness:run', (projectId: string, opts) => readiness(projectId, opts ?? {}));
  handle('readiness:fix', async (projectId: string, action: string, args) => {
    const msg = await applyFix(projectId, action, args ?? {});
    announce(projectId);
    return msg;
  });
  handle('readiness:makePrintable', async (projectId: string) => {
    const r = await makePrintable(projectId);
    announce(projectId);
    return r;
  });
  handle('readiness:thickness', (projectId: string) => thickness(projectId));
  handle('readiness:readBinary', (file: string) => {
    if (!store.isInsideProjects(file)) throw new Error('Not a project file');
    const b = fs.readFileSync(file);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  });
  handle('readiness:testPrint', (projectId: string, zFrom: number, zTo: number) => testBand(projectId, zFrom, zTo));
  handle('readiness:setProtect', (projectId: string, regions) => {
    const p = store.updateProject(projectId, { protect: regions });
    announce(projectId);
    return p;
  });

  // assembly studio
  handle('assembly:seams', (projectId: string, axes?: 'auto' | 'z') => assembly.seams(projectId, axes ?? 'auto'));
  handle('assembly:bedSplit', (projectId: string) => assembly.bedSplitCuts(projectId));
  handle('assembly:create', (projectId: string, cuts, connector, name?: string) => assembly.createAssembly(projectId, cuts, connector ?? {}, name));
  handle('assembly:remove', (projectId: string, id: string) => assembly.removeAssembly(projectId, id));
  handle('assembly:clearance', (projectId: string, id: string) => assembly.clearance(projectId, id));
  handle('assembly:plates', (projectId: string, id: string) => assembly.platesFor(projectId, id));
  handle('assembly:openPlates', async (projectId: string, id: string) => {
    const a = assembly.getAssembly(projectId, id);
    if (!a.plates?.projectPath) throw new Error('Slice the parts first.');
    await shell.openPath(a.plates.projectPath);
  });

  // print log
  handle('prints:add', (projectId: string, e) => printlog.addPrint(projectId, e));
  handle('prints:remove', (projectId: string, id: string) => printlog.removePrint(projectId, id));
  handle('prints:diagnose', async (projectId: string, id: string) => {
    const e = (store.getProject(projectId).printLog ?? []).find((x) => x.id === id);
    if (!e) throw new Error('Print not found');
    await sendToAgent({ projectId, text: printlog.diagnosisPrompt(e), images: e.photos ?? [] });
  });

  // calibration
  handle('calibration:list', () => calibration.listCalibrations());
  handle('calibration:save', (c) => calibration.saveCalibration(c));
  handle('calibration:makeTest', async (kind: calibration.CalibrationKind) => {
    const r = await calibration.makeCalibrationProject(kind, getSettings().defaultPrinterId);
    announce(r.projectId);
    return r;
  });

  // supports
  handle('fins:generate', async (projectId: string, options) => {
    await generateFins(projectId, options ?? undefined);
    return store.getProject(projectId);
  });
  handle('fins:remove', (projectId: string) => {
    removeFins(projectId);
    return store.getProject(projectId);
  });
  handle('supports:optimize', (projectId: string, opts) => supports.optimizeSupports(projectId, opts ?? {}));
  handle('supports:apply', async (projectId: string, id?: string) => {
    const r = await supports.applySupportPlan(projectId, id);
    lastSlice.set(projectId, r.slice);
    announce(projectId);
    return { project: store.getProject(projectId), slice: r.slice };
  });
  handle('supports:saveManual', (projectId: string, faces: ArrayBuffer) => {
    supports.saveSupportPaint(projectId, new Uint8Array(faces));
    return store.getProject(projectId);
  });
  handle('supports:readPaint', (projectId: string) => {
    const p = store.getProject(projectId);
    const sp = p.supportPaint;
    if (!sp || sp.versionId !== p.activeVersion) return null;
    const f = path.join(p.dir, sp.facesPath);
    if (!fs.existsSync(f)) return null;
    const b = fs.readFileSync(f);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  });
  handle('supports:suggested', (projectId: string) => supports.suggestedSupportMask(projectId));
  handle('supports:clear', (projectId: string) => {
    const p = store.updateProject(projectId, { supportPaint: undefined });
    announce(projectId);
    return p;
  });

  // studio
  handle('studio:cutout', (projectId: string, image: string, white?: boolean) => {
    if (!store.isInsideProjects(image)) throw new Error('Image must be in the project');
    return studio.cutout(projectId, image, !!white);
  });
  handle('studio:adaptiveLayers', (projectId: string, quality: number) => studio.adaptiveLayers(projectId, quality));
  handle('studio:strength', (projectId: string) => studio.strength(projectId));
  handle('studio:compare', (projectId: string, a: string, b: string) => studio.compareVersions(projectId, a, b));
  handle('studio:savePaint', (projectId: string, faces: ArrayBuffer, slots) => studio.savePaint(projectId, new Uint8Array(faces), slots));
  handle('studio:clearPaint', (projectId: string) => studio.clearPaint(projectId));
  handle('studio:readPaint', (projectId: string) => {
    const p = store.getProject(projectId);
    if (!p.paint || p.paint.versionId !== p.activeVersion) return null;
    const f = path.join(p.dir, p.paint.facesPath);
    if (!fs.existsSync(f)) return null;
    const b = fs.readFileSync(f);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  });
  handle('studio:addon', async (projectId: string, kind, params) => {
    emit({ type: 'busy', projectId, busy: true, label: 'Adding the feature…' });
    try {
      await studio.addAddon(projectId, kind, params ?? {});
      return store.getProject(projectId);
    } finally {
      emit({ type: 'busy', projectId, busy: false });
    }
  });
  handle('studio:generate', async (projectId: string, kind, params) => {
    emit({ type: 'busy', projectId, busy: true, label: `Generating ${kind}…` });
    try {
      const r = await studio.generate(projectId, kind, params ?? {});
      return { project: store.getProject(projectId), notes: r.notes };
    } finally {
      emit({ type: 'busy', projectId, busy: false });
    }
  });
  handle('studio:saveRenders', (projectId: string, urls: string[]) => studio.saveRenders(projectId, urls));
  handle('studio:turntable', async (projectId: string, frames: string[]) => {
    emit({ type: 'busy', projectId, busy: true, label: 'Encoding the turntable video…' });
    try {
      return await studio.turntable(projectId, frames);
    } finally {
      emit({ type: 'busy', projectId, busy: false });
    }
  });
  handle('studio:assemblyPdf', async (projectId: string, id: string) => {
    emit({ type: 'busy', projectId, busy: true, label: 'Writing the assembly guide…' });
    try {
      const f = await studio.assemblyPdf(projectId, id);
      await shell.openPath(f);
      return f;
    } finally {
      emit({ type: 'busy', projectId, busy: false });
    }
  });
  handle('studio:reveal', (file: string) => {
    if (store.isInsideProjects(file)) shell.showItemInFolder(file);
  });

  // printing, camera, phone
  handle('printer:sendPrint', async (projectId: string, opts) => {
    const last = lastSliceFor(projectId);
    if (!last?.projectPath) throw new Error('Slice the model first; the print uses the last slice.');
    const gcode3mf = await ensureGcode3mf(projectId, last);
    const r = await printer.sendPrint(gcode3mf, opts);
    if (r.ok) {
      // remember what this print uses, so its grams come off the spools when it ends
      const filaments = last.settings.filamentSlots?.length ? last.settings.filamentSlots : [last.settings.filament];
      const grams: number[] = (last as any).filamentPerSlotG ?? [last.filamentG];
      const map = opts?.amsMapping as number[] | undefined;
      const slots = filaments.map((_, i) => {
        if (!opts?.useAms) return 255;
        const t = map?.[i];
        return t === undefined || t < 0 ? undefined : t >= 254 ? 255 : t + 1;
      });
      inventory.trackJob({ file: gcode3mf, startedAt: Date.now(), grams, filaments, slots });
    }
    return r;
  });
  handle('printer:camera', async (projectId: string) => {
    const { grabFrame } = await import('./camera.ts');
    const p = store.getProject(projectId);
    return grabFrame(store.projectPath(p, 'shots', `camera-${Date.now()}.jpg`));
  });
  handle('printer:phoneStart', async (projectId: string) => {
    const phone = await import('./phone.ts');
    return phone.startPhoneServer(async (file: string, name: string) => {
      // iPhone photos are HEIC; providers and Forge's image tools need JPEG/PNG/WebP
      let src = file;
      if (/\.(heic|heif)$/i.test(file) || !/\.(png|jpe?g|webp)$/i.test(file)) {
        const jpg = file.replace(/\.[^.\/]+$/, '') + '.jpg';
        await new Promise<void>((resolve, reject) =>
          execFile('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '90', file, '--out', jpg], { timeout: 60_000 }, (err) => (err ? reject(err) : resolve())),
        );
        src = jpg;
      }
      const dest = store.importInput(projectId, src);
      emitRaw('phone:upload', { projectId, path: dest, name });
    });
  });
  handle('printer:phoneStop', async () => (await import('./phone.ts')).stopPhoneServer());

  // printer (read-only LAN status)
  handle('printer:getConnection', () => printer.getConnection());
  handle('printer:saveConnection', (c) => printer.saveConnection(c));
  handle('printer:connect', () => printer.connect());
  handle('printer:status', () => printer.getStatus());

  // AI models
  handle('ai:claudeModels', async () => {
    const models = await claudeModels();
    return models.map((m) => ({ value: m.value, displayName: m.displayName, description: m.description }));
  });
  handle('ai:openaiModels', () => openaiModels());

  // system
  handle('system:status', async () => ({
    bambuInstalled: fs.existsSync(BAMBU_BIN),
    pythonReady: pythonBin().includes('.venv'),
    computerUseHelper: fs.existsSync(nativeHelper()),
    ...(await permissions()),
    freecad: ['/Applications/FreeCAD.app'].some((f) => fs.existsSync(f)),
  }));
  handle('system:requestPermissions', () => requestPermissions());
  handle('system:openPrivacy', (kind: 'accessibility' | 'screen') =>
    shell.openExternal(
      kind === 'accessibility'
        ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
        : 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    ),
  );

  // ---------------------------------------------------------------- making tools
  handle('parts:templates', () => features.partTemplates());
  handle('parts:build', (projectId: string, spec) => features.buildPart(projectId, spec));
  handle('makers:make', (projectId: string, kind, params, image?: string) => features.makeMaker(projectId, kind, params ?? {}, image));
  handle('texture:apply', (projectId: string, opts) => features.applyTexture(projectId, opts));
  handle('paint:filaments', () => features.paintFilamentsFromSpools());
  handle('paint:photo', (projectId: string, opts) => features.filamentPaint(projectId, opts));
  handle('paint:tdCard', (projectId: string) => features.tdCard(projectId));
  handle('paint:clearLayers', (projectId: string) => {
    store.updateProject(projectId, { layerColors: undefined });
    announce(projectId);
    return store.getProject(projectId);
  });
  handle('scan:pick', async () => {
    const r = await dialog.showOpenDialog(getWindow()!, {
      title: 'Choose the photos of the object (or a folder of them)',
      properties: ['openFile', 'openDirectory', 'multiSelections'],
      filters: [{ name: 'Photos', extensions: ['jpg', 'jpeg', 'heic', 'png'] }],
    });
    if (r.canceled) return [];
    const out: string[] = [];
    for (const f of r.filePaths) {
      if (fs.statSync(f).isDirectory()) for (const x of fs.readdirSync(f)) out.push(path.join(f, x));
      else out.push(f);
    }
    return out.filter((f) => /\.(jpe?g|heic|png)$/i.test(f));
  });
  handle('scan:run', (projectId: string, images: string[], detail) => features.scanToModel(projectId, images, detail));
  handle('scan:cancel', () => features.cancelScan());
  handle('seller:quote', (projectId: string, opts) => features.priceQuote(projectId, opts ?? {}));
  handle('seller:listing', async (projectId: string, opts) => {
    const r = await features.listingPack(projectId, opts ?? {});
    shell.showItemInFolder(r.files[0]);
    return r;
  });
  handle('assembly:testFit', (projectId: string, assemblyId?: string) => features.testFitCoupon(projectId, assemblyId));

  // filament calibration (flow, pressure advance, temperature, max flow) + AMS
  handle('calibration:makeFilamentTest', async (kind, filament: string, params) => {
    const printerId = getSettings().defaultPrinterId;
    const printer = (await listPrinters()).find((x) => x.id === printerId);
    const r = await calibration.makeFilamentCalibration(kind, printerId, filament, (printer?.bed ?? [256, 256, 256]) as [number, number, number], params ?? {});
    announce(r.projectId);
    return r;
  });
  handle('calibration:finishFilamentTest', (projectId: string, pick) => {
    const run = store.getProject(projectId).calibrationRun;
    if (!run) throw new Error('This project is not a filament calibration test.');
    return calibration.finishFilamentCalibration(run, pick);
  });
  handle('inventory:syncAms', () => inventory.syncFromAms(printer.getStatus().ams));

  // on-device failure detector (alert only)
  handle('detector:status', () => detector.detectorState());
  handle('detector:setup', async () => {
    const m = detector.DETECTOR_MODEL;
    const r = await dialog.showMessageBox(getWindow()!, {
      type: 'question',
      buttons: ['Download and set up', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      message: 'Set up the on-device failure detector?',
      detail:
        `Forge will:\n• install onnxruntime into its Python (pip)\n• download ${m.file} (${Math.round(m.bytes / 1e6)} MB)\n  from ${m.source}\n  license ${m.license}, checked against its published SHA-256\n\n` +
        'Frames from the printer camera are scored on this Mac; nothing is uploaded. The detector only alerts you: it never pauses or stops a print.',
    });
    if (r.response !== 0) return detector.detectorState();
    return detector.setupDetector();
  });
  handle('detector:try', async () => {
    const r = await dialog.showOpenDialog(getWindow()!, { properties: ['openFile'], filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    return detector.scoreImage(r.filePaths[0]);
  });
  handle('detector:remove', () => detector.removeDetectorModel((p) => shell.trashItem(p)));
}
