// The built library (dist/index.js) bundled once per worker as an IIFE exposing global `Meshpost`,
// for injection with `page.addScriptTag({ content: library })`.
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

export const library = (
  await build({
    entryPoints: [fileURLToPath(new URL('../../dist/index.js', import.meta.url))],
    bundle: true,
    globalName: 'Meshpost',
    format: 'iife',
    write: false
  })
).outputFiles[0].text
