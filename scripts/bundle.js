import esbuild from 'esbuild';
import fs from 'node:fs';

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
// Bundle pure-JS deps into dist/*.js; keep only pm2 external (spawns scripts from disk)
// and optional native ws addons external so JS fallbacks are used at runtime.
const external = ['pm2', 'bufferutil', 'utf-8-validate', 'node:*'];

const sharedOptions = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minify: true,
  external,
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
};

await Promise.all([
  esbuild.build({
    ...sharedOptions,
    entryPoints: ['packages/master/src/index.ts'],
    outfile: 'dist/master.js',
  }),
  esbuild.build({
    ...sharedOptions,
    entryPoints: ['packages/agent-core/src/index.ts'],
    outfile: 'dist/agent.js',
  }),
]);

console.log('✅ Bundled dist/master.js and dist/agent.js (only pm2 external)');
