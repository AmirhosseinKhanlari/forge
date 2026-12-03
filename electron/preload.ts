import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { ForgeAPI } from '../shared/api.ts';

const inv = (ch: string) => (...args: unknown[]) => ipcRenderer.invoke(ch, ...args);

const api: ForgeAPI = {
  settings: { get: inv('settings:get') as any, update: inv('settings:update') as any },
  keys: { status: inv('keys:status') as any, set: inv('keys:set') as any },
  projects: {
    list: inv('projects:list') as any,
    create: inv('projects:create') as any,
    get: inv('projects:get') as any,
    update: inv('projects:update') as any,
    trash: inv('projects:trash') as any,
    deleteVersion: inv('projects:deleteVersion') as any,
    reveal: inv('projects:reveal') as any,
    saveThumb: inv('projects:saveThumb') as any,
  },
  chat: {
    load: inv('chat:load') as any,
    send: inv('chat:send') as any,
    stop: inv('chat:stop') as any,
    resolveApproval: inv('chat:approval') as any,
    newSession: inv('chat:newSession') as any,
  },
  inputs: {
    pickImages: inv('inputs:pick') as any,
    importPaths: inv('inputs:import') as any,
    saveBuffer: inv('inputs:saveBuffer') as any,
    list: inv('inputs:list') as any,
  },
  models: {
    importDialog: inv('models:importDialog') as any,
    importPath: inv('models:importPath') as any,
    edit: inv('models:edit') as any,
    analyze: inv('models:analyze') as any,
    exportDialog: inv('models:exportDialog') as any,
    list3mf: inv('models:list3mf') as any,
    view3mf: inv('models:view3mf') as any,
    revealFile: inv('models:revealFile') as any,
  },
  slicing: {
    printers: inv('slicing:printers') as any,
    slice: inv('slicing:slice') as any,
    last: inv('slicing:last') as any,
    readSupports: inv('slicing:readSupports') as any,
    openInBambu: inv('slicing:openInBambu') as any,
    openFile: inv('slicing:openFile') as any,
  },
  providers: {
    catalog: inv('providers:catalog') as any,
    estimate: inv('providers:estimate') as any,
    balance: inv('providers:balance') as any,
    generate: inv('providers:generate') as any,
  },
  comments: {
    add: inv('comments:add') as any,
    update: inv('comments:update') as any,
    remove: inv('comments:remove') as any,
    saveShot: inv('comments:saveShot') as any,
  },
  ai: { claudeModels: inv('ai:claudeModels') as any, openaiModels: inv('ai:openaiModels') as any },
  readiness: {
    run: inv('readiness:run') as any,
    fix: inv('readiness:fix') as any,
    makePrintable: inv('readiness:makePrintable') as any,
    thickness: inv('readiness:thickness') as any,
    readBinary: inv('readiness:readBinary') as any,
    testPrint: inv('readiness:testPrint') as any,
    setProtect: inv('readiness:setProtect') as any,
  },
  assembly: {
    seams: inv('assembly:seams') as any,
    bedSplit: inv('assembly:bedSplit') as any,
    create: inv('assembly:create') as any,
    remove: inv('assembly:remove') as any,
    clearance: inv('assembly:clearance') as any,
    plates: inv('assembly:plates') as any,
    openPlates: inv('assembly:openPlates') as any,
    testFit: inv('assembly:testFit') as any,
  },
  prints: { add: inv('prints:add') as any, remove: inv('prints:remove') as any, diagnose: inv('prints:diagnose') as any },
  calibration: {
    list: inv('calibration:list') as any,
    save: inv('calibration:save') as any,
    makeTest: inv('calibration:makeTest') as any,
    makeFilamentTest: inv('calibration:makeFilamentTest') as any,
    finishFilamentTest: inv('calibration:finishFilamentTest') as any,
  },
  parts: { templates: inv('parts:templates') as any, build: inv('parts:build') as any },
  makers: { make: inv('makers:make') as any },
  texture: { apply: inv('texture:apply') as any },
  paint: {
    filaments: inv('paint:filaments') as any,
    photo: inv('paint:photo') as any,
    tdCard: inv('paint:tdCard') as any,
    clearLayers: inv('paint:clearLayers') as any,
  },
  scan: { pick: inv('scan:pick') as any, run: inv('scan:run') as any, cancel: inv('scan:cancel') as any },
  seller: { quote: inv('seller:quote') as any, listing: inv('seller:listing') as any },
  inventory: { syncAms: inv('inventory:syncAms') as any },
  detector: {
    status: inv('detector:status') as any,
    setup: inv('detector:setup') as any,
    tryImage: inv('detector:try') as any,
    remove: inv('detector:remove') as any,
  },
  onDetector(cb) {
    const a = (_e: unknown, s: any) => cb({ kind: 'state', state: s });
    const b = (_e: unknown, s: any) => cb({ kind: 'setup', setup: s });
    ipcRenderer.on('detector:state', a);
    ipcRenderer.on('detector:setup', b);
    return () => {
      ipcRenderer.removeListener('detector:state', a);
      ipcRenderer.removeListener('detector:setup', b);
    };
  },
  supports: {
    optimize: inv('supports:optimize') as any,
    apply: inv('supports:apply') as any,
    saveManual: inv('supports:saveManual') as any,
    readPaint: inv('supports:readPaint') as any,
    suggested: inv('supports:suggested') as any,
    clear: inv('supports:clear') as any,
  },
  fins: {
    generate: inv('fins:generate') as any,
    remove: inv('fins:remove') as any,
  },
  studio: {
    cutout: inv('studio:cutout') as any,
    adaptiveLayers: inv('studio:adaptiveLayers') as any,
    strength: inv('studio:strength') as any,
    compare: inv('studio:compare') as any,
    savePaint: inv('studio:savePaint') as any,
    clearPaint: inv('studio:clearPaint') as any,
    readPaint: inv('studio:readPaint') as any,
    addon: inv('studio:addon') as any,
    generate: inv('studio:generate') as any,
    saveRenders: inv('studio:saveRenders') as any,
    turntable: inv('studio:turntable') as any,
    assemblyPdf: inv('studio:assemblyPdf') as any,
    reveal: inv('studio:reveal') as any,
  },
  printer: {
    sendPrint: inv('printer:sendPrint') as any,
    camera: inv('printer:camera') as any,
    phoneStart: inv('printer:phoneStart') as any,
    phoneStop: inv('printer:phoneStop') as any,
    getConnection: inv('printer:getConnection') as any,
    saveConnection: inv('printer:saveConnection') as any,
    connect: inv('printer:connect') as any,
    status: inv('printer:status') as any,
  },
  onMonitor(cb) {
    const h = (_e: unknown, s: any) => cb(s);
    ipcRenderer.on('printer:monitor', h);
    return () => ipcRenderer.removeListener('printer:monitor', h);
  },
  onPhoneUpload(cb) {
    const h = (_e: unknown, s: any) => cb(s);
    ipcRenderer.on('phone:upload', h);
    return () => ipcRenderer.removeListener('phone:upload', h);
  },
  onPrinterStatus(cb) {
    const h = (_e: unknown, s: any) => cb(s);
    ipcRenderer.on('printer:status', h);
    return () => ipcRenderer.removeListener('printer:status', h);
  },
  system: {
    status: inv('system:status') as any,
    openPrivacy: inv('system:openPrivacy') as any,
    requestPermissions: inv('system:requestPermissions') as any,
    fileUrl: (abs: string) => `forge-file://local/${encodeURIComponent(abs)}`,
  },
  onEvent(cb) {
    const h = (_e: unknown, ev: any) => cb(ev);
    ipcRenderer.on('forge:event', h);
    return () => ipcRenderer.removeListener('forge:event', h);
  },
  onSnapshotRequest(cb) {
    const h = (_e: unknown, req: any) => cb(req);
    ipcRenderer.on('viewer:snapshot', h);
    return () => ipcRenderer.removeListener('viewer:snapshot', h);
  },
  sendSnapshot(id, dataUrls) {
    ipcRenderer.send('viewer:snapshot-result', id, dataUrls);
  },
  pathForFile(file: File) {
    return webUtils.getPathForFile(file);
  },
};

contextBridge.exposeInMainWorld('forge', api);
