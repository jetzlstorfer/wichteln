import { copyFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

await build({
  entryPoints: { 'server/index': 'server/src/index.ts', functions: 'server/src/functions.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // The Functions worker supplies this virtual module at runtime.
  external: ['@azure/functions-core'],
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
});
await copyFile('server/host.json', 'dist/host.json');
await writeFile('dist/package.json', JSON.stringify({ private: true, type: 'module', main: 'functions.js' }));
