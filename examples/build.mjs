import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = new URL('./playground/', import.meta.url)
const [html, css, bundle] = await Promise.all([
  readFile(new URL('index.html', root), 'utf8'),
  readFile(new URL('style.css', root), 'utf8'),
  build({
    entryPoints: [fileURLToPath(new URL('app.js', root))],
    bundle: true,
    format: 'iife',
    target: 'es2022',
    write: false,
    minify: true
  })
])
const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
const page = html
  .replace(/<link\b[^>]*href="\.\/style\.css"[^>]*>/, () => '<style>' + css + '</style>')
  .replace(/<script\b[^>]*src="\.\/app\.js"[^>]*>\s*<\/script>/, '')
  .replace('</body>', () => '<script>' + script + '</script></body>')
const output = new URL('../dist/playground.html', import.meta.url)
await writeFile(output, page)
console.log('Open this file in a browser: ' + fileURLToPath(output))
