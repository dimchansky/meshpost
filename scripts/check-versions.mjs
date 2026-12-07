// Verifies package.json and package-lock.json versions stay strictly in sync.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'))
const lock = JSON.parse(readFileSync(resolve(repoRoot, 'package-lock.json'), 'utf8'))

if (typeof pkg.version !== 'string' || !pkg.version) {
  console.error('Missing version in package.json')
  process.exit(1)
}
if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) {
  console.error(
    `Version mismatch: package.json=${pkg.version}, package-lock.json=${lock.version}, packages[""]=${lock.packages?.['']?.version}`
  )
  process.exit(1)
}

console.log(`Version consistency check passed (${pkg.version}).`)
