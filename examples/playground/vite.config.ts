// Vite build for the playground: one self-contained HTML file (inline JS + CSS, no external
// assets) so it works from file://, from examples/serve.mjs and on GitHub Pages alike.
// Library imports keep their public package paths (@dimchansky/meshpost/<module>) and are
// bundled from the TypeScript sources; type checking resolves them to the published .d.ts.
import { fileURLToPath } from 'node:url'
import preact from '@preact/preset-vite'
import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'

const librarySrc = fileURLToPath(new URL('../../src/', import.meta.url))
const backend = 'http://127.0.0.1:4173'

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  plugins: [preact(), viteSingleFile({ removeViteModuleLoader: true })],
  resolve: {
    alias: [{ find: /^@dimchansky\/meshpost\/(.+)$/, replacement: librarySrc + '$1.ts' }]
  },
  build: {
    outDir: '.out',
    emptyOutDir: true,
    target: 'es2022',
    modulePreload: false,
    cssCodeSplit: false,
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    reportCompressedSize: false
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/ws': { target: backend, ws: true },
      '/events': backend,
      '/signal': backend,
      '/dist': backend
    }
  }
})
