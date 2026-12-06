// Verifies root README.md stays npmjs.com-compatible (no relative links, Mermaid, or GitHub Alerts)
// and that every GitHub blob/tree URL pointing into this repository resolves to a real path on disk.
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const readmePath = resolve(repoRoot, 'README.md')
const text = readFileSync(readmePath, 'utf8')
const errors = []

if (/^[ \t]*(?:```|~~~)\s*mermaid\b/im.test(text)) {
  errors.push('README.md must not contain mermaid code fences (not rendered on npmjs.com)')
}

// Strip fenced code blocks and inline code spans before inspecting prose links & alerts.
const withoutFences = text.replace(/^[ \t]*(?:```|~~~)[\s\S]*?^[ \t]*(?:```|~~~)[ \t]*$/gm, '')
const prose = withoutFences.replace(/`[^`\n]+`/g, '')

if (/^[ \t]*>\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/im.test(prose)) {
  errors.push(
    'README.md must not contain GitHub Alert blocks (> [!NOTE], etc.; not rendered on npmjs.com)'
  )
}

const linkRe = /\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g
const repoUrlRe = /^https:\/\/github\.com\/dimchansky\/meshpost\/(?:blob|tree)\/main\/(.+)$/

for (const match of prose.matchAll(linkRe)) {
  const target = match[1].trim()
  if (target.startsWith('#')) continue
  if (!/^https?:\/\//i.test(target)) {
    errors.push(`Relative link in README.md breaks on npmjs.com: ${target}`)
    continue
  }
  const repoMatch = repoUrlRe.exec(target)
  if (repoMatch) {
    const relPath = repoMatch[1].split('#')[0].split('?')[0]
    if (!relPath || !existsSync(resolve(repoRoot, relPath))) {
      errors.push(`Broken GitHub repo link in README.md (path not found): ${target}`)
    }
  }
}

if (errors.length > 0) {
  console.error('README hygiene check failed:')
  for (const err of errors) console.error('  -', err)
  process.exit(1)
}

console.log('README.md hygiene check passed.')
