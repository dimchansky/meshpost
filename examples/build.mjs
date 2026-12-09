// Build the Vite + Preact playground into one self-contained HTML file: dist/playground.html.
// Vite writes only to examples/playground/.out; this script verifies the result and copies it,
// so the library's tsc output in dist/ is never touched by Vite.
import { copyFile, mkdir, readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const appRoot = fileURLToPath(new URL('./playground/', import.meta.url))
const outFile = new URL('./playground/.out/index.html', import.meta.url)
const target = new URL('../dist/playground.html', import.meta.url)

const startedAt = Date.now()
await build({ root: appRoot, configFile: appRoot + 'vite.config.ts', logLevel: 'warn' })

const info = await stat(outFile).catch(() => null)
if (!info || info.mtimeMs < startedAt - 1000) {
  throw new Error('Vite did not produce a fresh .out/index.html')
}
const html = await readFile(outFile, 'utf8')
// The page must be fully self-contained: file://, GitHub Pages and serve.mjs serve one file only.
const external = [...html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']*)["']/gi)]
  .map((m) => m[1])
  .filter((url) => url && !url.startsWith('data:') && !url.startsWith('#'))
// ...and the inlined CSS must not pull anything in either.
for (const [, css] of html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) {
  for (const m of css.matchAll(/@import\b|url\(\s*(?!["']?data:)([^)]*)\)/gi)) external.push(m[0])
}
if (external.length > 0) {
  throw new Error('Playground build references external resources: ' + external.join(', '))
}
await mkdir(new URL('.', target), { recursive: true })
await copyFile(outFile, target)
console.log(
  'Built (open it directly or via npm run demo:tabs): ' +
    fileURLToPath(target) +
    ' (' +
    Math.round(html.length / 1024) +
    ' KiB)'
)
