import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..', '..')
const read = (rel) => readFileSync(resolve(repoRoot, rel), 'utf8')

describe('release & specification hygiene', () => {
  it('keeps package.json and package-lock.json versions strictly aligned', () => {
    const pkg = JSON.parse(read('package.json'))
    const lock = JSON.parse(read('package-lock.json'))
    assert.equal(typeof pkg.version, 'string')
    assert.equal(lock.version, pkg.version)
    assert.equal(lock.packages?.['']?.version, pkg.version)
  })

  it('keeps docs/behavior.md auth frame size aligned with src/peer-link.ts', () => {
    const peerLink = read('src/peer-link.ts')
    const match = peerLink.match(/const maxAuthFrameBytes\s*=\s*(\d+)/)
    assert.ok(match, 'maxAuthFrameBytes constant must exist in src/peer-link.ts')
    const limit = match[1]
    const behavior = read('docs/behavior.md')
    assert.match(
      behavior,
      new RegExp(
        `\\|\\s*\`auth\`\\s*/\\s*\`hello\`\\s*/\\s*\`F5\`\\s*caps\\s*\\|\\s*\`${limit}\`\\s*B`
      ),
      `docs/behavior.md limits table must match maxAuthFrameBytes=${limit}`
    )
    assert.match(
      behavior,
      new RegExp(`max \`${limit}\` bytes`),
      `docs/behavior.md wire protocol section must match maxAuthFrameBytes=${limit}`
    )
  })

  it('keeps examples/minimal-chat.html free of hardcoded demo-password and query-string secrets', () => {
    const html = read('examples/minimal-chat.html')
    assert.equal(
      html.includes('demo-password'),
      false,
      'minimal-chat.html must not contain demo-password'
    )
    assert.match(html, /generateRoomSecret/, 'minimal-chat.html should use generateRoomSecret()')
    assert.match(
      html,
      /queryParams\.has\('pass'\)|queryParams\.has\('secret'\)/,
      'minimal-chat.html must explicitly reject ?pass= / ?secret= query params'
    )
  })

  it('keeps examples/ws-worker/README.md prefix aligned with src/ws.ts', () => {
    const wsSrc = read('src/ws.ts')
    assert.match(wsSrc, /'p2_'/, 'src/ws.ts should use p2_ prefix for privateTopic')
    const wsReadme = read('examples/ws-worker/README.md')
    assert.match(wsReadme, /'p2_'/, 'examples/ws-worker/README.md must document p2_ prefix')
    assert.equal(wsReadme.includes("'p_' + privateId"), false)
  })
})
