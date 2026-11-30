// Builds Forge's app icon: build/icon.svg → build/icon.png (1024×1024) → build/icon.icns.
// Run with `node scripts/make-icon.mjs`. The SVG is rasterised by Electron's offscreen renderer
// (this same file re-runs itself inside Electron), with Quick Look (qlmanage) as a fallback;
// sips makes the iconset sizes and iconutil packs the .icns.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const BUILD = path.join(ROOT, 'build');

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="bg" x1="0.15" y1="0" x2="0.85" y2="1">
      <stop offset="0" stop-color="#ff6b2c"/>
      <stop offset="0.55" stop-color="#ea580c"/>
      <stop offset="1" stop-color="#c2410c"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.62" r="0.42">
      <stop offset="0" stop-color="#fff3e0" stop-opacity="0.45"/>
      <stop offset="1" stop-color="#fff3e0" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="hl" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.32"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="flame" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#fffaf3"/>
      <stop offset="1" stop-color="#ffe2c2"/>
    </linearGradient>
    <linearGradient id="core" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffb347"/>
      <stop offset="1" stop-color="#f05a12"/>
    </linearGradient>
    <linearGradient id="anvil" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#4a2412"/>
      <stop offset="1" stop-color="#2b140a"/>
    </linearGradient>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="14" stdDeviation="18" flood-color="#5a1a02" flood-opacity="0.45"/>
    </filter>
    <clipPath id="sq"><rect x="100" y="100" width="824" height="824" rx="185"/></clipPath>
  </defs>
  <g filter="url(#shadow)">
    <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#bg)"/>
  </g>
  <g clip-path="url(#sq)">
    <rect x="100" y="100" width="824" height="824" fill="url(#glow)"/>
    <ellipse cx="512" cy="150" rx="520" ry="230" fill="url(#hl)"/>
  </g>
  <g filter="url(#shadow)">
    <path fill="url(#flame)" d="M512 214 C 548 300, 668 372, 676 520 C 683 640, 610 724, 512 724 C 414 724, 341 640, 348 540
      C 353 462, 398 418, 424 350 C 446 404, 466 430, 492 446 C 478 372, 482 290, 512 214 Z"/>
    <path fill="url(#core)" d="M514 430 C 540 486, 600 520, 602 600 C 604 662, 562 700, 512 700 C 462 700, 422 664, 424 612
      C 426 570, 452 548, 468 512 C 482 540, 494 552, 508 558 C 500 516, 500 474, 514 430 Z"/>
    <path fill="url(#anvil)" d="M300 752 H724 C 724 776, 704 790, 680 790 H612 C 598 790, 590 798, 590 812 V826 H648
      C 660 826, 668 834, 668 846 V858 H356 V846 C 356 834, 364 826, 376 826 H434 V812 C 434 798, 426 790, 412 790 H344
      C 320 790, 300 776, 300 752 Z"/>
  </g>
</svg>`;

// ---------------------------------------------------------------- inside Electron: render the SVG
if (process.versions.electron) {
  // No top-level await here: in an ESM Electron entry it would hold back the 'ready' event.
  const fail = setTimeout(() => process.exit(2), 30000);
  import('electron').then(({ app, BrowserWindow }) => {
    const [svgPath, pngPath] = process.argv.slice(-2);
    app.dock?.hide();
    app.whenReady().then(() => {
      const win = new BrowserWindow({
        show: false, width: 1024, height: 1024, frame: false, transparent: true, useContentSize: true,
        webPreferences: { offscreen: true },
      });
      const html = `<!doctype html><html><head><style>html,body{margin:0;background:transparent;overflow:hidden}</style></head>
        <body>${fs.readFileSync(svgPath, 'utf8')}</body></html>`;
      let saved = false;
      win.webContents.setFrameRate(5);
      win.webContents.on('paint', (_e, _dirty, image) => {
        if (saved || win.webContents.isLoading()) return;
        const { width, height } = image.getSize();
        if (width < 1024 || height < 1024) return;
        saved = true;
        const img = width === 1024 ? image : image.resize({ width: 1024, height: 1024, quality: 'best' });
        fs.writeFileSync(pngPath, img.toPNG());
        clearTimeout(fail);
        setTimeout(() => app.exit(0), 50);
      });
      win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(() => win.webContents.invalidate());
    });
  });
} else {
  // ---------------------------------------------------------------- in Node: orchestrate
  fs.mkdirSync(BUILD, { recursive: true });
  const svgPath = path.join(BUILD, 'icon.svg');
  const pngPath = path.join(BUILD, 'icon.png');
  fs.writeFileSync(svgPath, SVG);
  fs.rmSync(pngPath, { force: true });

  const electronBin = path.join(ROOT, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
  if (fs.existsSync(electronBin)) {
    const r = spawnSync(electronBin, [SELF, svgPath, pngPath], { stdio: 'inherit', timeout: 60000, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'ELECTRON_RUN_AS_NODE')) });
    if (r.status !== 0) console.warn(`Electron render exited with ${r.status}; trying Quick Look`);
  }
  if (!fs.existsSync(pngPath)) {
    // Quick Look fallback: renders the SVG with WebKit (corners may come out opaque)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-icon-'));
    execFileSync('qlmanage', ['-t', '-s', '1024', '-o', tmp, svgPath], { stdio: 'ignore' });
    fs.copyFileSync(path.join(tmp, 'icon.svg.png'), pngPath);
  }

  const iconset = path.join(BUILD, 'icon.iconset');
  fs.rmSync(iconset, { recursive: true, force: true });
  fs.mkdirSync(iconset);
  for (const s of [16, 32, 128, 256, 512]) {
    execFileSync('sips', ['-z', String(s), String(s), pngPath, '--out', path.join(iconset, `icon_${s}x${s}.png`)], { stdio: 'ignore' });
    execFileSync('sips', ['-z', String(s * 2), String(s * 2), pngPath, '--out', path.join(iconset, `icon_${s}x${s}@2x.png`)], { stdio: 'ignore' });
  }
  execFileSync('iconutil', ['-c', 'icns', iconset, '-o', path.join(BUILD, 'icon.icns')]);
  fs.rmSync(iconset, { recursive: true, force: true });
  console.log(`Icon: ${path.join(BUILD, 'icon.icns')}`);
}
