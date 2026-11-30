import { build } from 'esbuild';

// Main process: ESM (the Claude Agent SDK is ESM-only). Preload: CJS (sandboxed preloads require it).
const banner = [
  "import { createRequire as __forgeCreateRequire } from 'node:module';",
  "import { fileURLToPath as __forgeFileURLToPath } from 'node:url';",
  "import { dirname as __forgeDirname } from 'node:path';",
  'const require = __forgeCreateRequire(import.meta.url);',
  'const __filename = __forgeFileURLToPath(import.meta.url);',
  'const __dirname = __forgeDirname(__filename);',
].join('\n');

export const mainOptions = {
  entryPoints: ['electron/main.ts'], outfile: 'dist-electron/main.mjs', bundle: true, platform: 'node', target: 'node22',
  format: 'esm', sourcemap: true, logLevel: 'info', external: ['electron', '@anthropic-ai/claude-agent-sdk'], banner: { js: banner },
};
export const preloadOptions = {
  entryPoints: ['electron/preload.ts'], outfile: 'dist-electron/preload.js', bundle: true, platform: 'node', target: 'node22',
  format: 'cjs', sourcemap: true, logLevel: 'info', external: ['electron'],
};

if (process.argv[1] && process.argv[1].endsWith('build-main.mjs')) {
  await build(mainOptions);
  await build(preloadOptions);
}
