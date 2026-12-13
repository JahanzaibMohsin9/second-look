/** The whole build: three bundles, type declarations and the demo pages. */
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

process.chdir(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
rmSync('dist', { recursive: true, force: true })
rmSync('public', { recursive: true, force: true })
mkdirSync('public', { recursive: true })

const common = { bundle: true, minify: true, target: 'es2022', sourcemap: true, logLevel: 'warning' }
await build({ ...common, entryPoints: ['src/index.ts'], format: 'esm', outfile: 'dist/second-look.js' })
await build({ ...common, entryPoints: ['src/core/index.ts'], format: 'esm', outfile: 'dist/second-look.core.js' })
await build({ ...common, entryPoints: ['src/index.ts'], format: 'iife', globalName: 'SecondLook', outfile: 'dist/second-look.global.js' })
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.types.json'], { stdio: 'inherit' })

// Demo pages use the published bundle, exactly as a host would.
const pages = readdirSync('demo').filter((f) => f.endsWith('.ts') && !f.startsWith('_'))
await build({
  ...common,
  entryPoints: pages.map((f) => `demo/${f}`),
  format: 'esm',
  outdir: 'public',
  external: ['/lib/*'],
  alias: {},
  plugins: [{ name: 'use-published-library', setup: (b) => b.onResolve({ filter: /^second-look$/ }, () => ({ path: '/lib/second-look.js', external: true })) }],
})
for (const f of readdirSync('demo')) if (!f.endsWith('.ts')) cpSync(`demo/${f}`, `public/${f}`, { recursive: true })
const size = (gzipSync(readFileSync('dist/second-look.js')).length / 1024).toFixed(1)
writeFileSync('public/docs.html', readFileSync('demo/docs.html', 'utf8').replace('__SIZE__', size))
cpSync('dist', 'public/lib', { recursive: true })
// The Flutter app is optional here, because building it needs the Flutter SDK.
const app = 'flutter/example/build'
if (existsSync(`${app}/web`)) cpSync(`${app}/web`, 'public/flutter', { recursive: true })
if (existsSync(`${app}/app/outputs/flutter-apk/app-release.apk`)) cpSync(`${app}/app/outputs/flutter-apk/app-release.apk`, 'public/flutter/second-look.apk')

for (const f of ['second-look.js', 'second-look.core.js', 'second-look.global.js']) {
  const code = readFileSync(`dist/${f}`)
  console.log(`${f.padEnd(24)} ${(code.length / 1024).toFixed(1)} KiB, ${(gzipSync(code).length / 1024).toFixed(1)} KiB gzip`)
}
