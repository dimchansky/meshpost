import { build, transform } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = new URL('./playground/', import.meta.url)
const [html, rawCss, bundle] = await Promise.all([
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
const css = (await transform(rawCss, { loader: 'css', minify: true })).code.replace(
  /<\/style/gi,
  '<\\/style'
)
const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')

function replaceOnce(source, pattern, replacer, label) {
  let matched = false
  const next = source.replace(pattern, (...args) => {
    matched = true
    return typeof replacer === 'function' ? replacer(...args) : replacer
  })
  if (!matched) throw new Error(`Missing placeholder in index.html: ${label}`)
  return next
}

let page = html
page = replaceOnce(
  page,
  /<link\b[^>]*href="\.\/style\.css"[^>]*>/,
  () => '<style>' + css + '</style>',
  'style.css link'
)
page = replaceOnce(page, /<script\b[^>]*src="\.\/app\.js"[^>]*>\s*<\/script>/, '', 'app.js script')
page = replaceOnce(page, '</body>', () => '<script>' + script + '</script></body>', '</body> tag')

const output = new URL('../dist/playground.html', import.meta.url)
await writeFile(output, page)
console.log('Open this file in a browser: ' + fileURLToPath(output))
