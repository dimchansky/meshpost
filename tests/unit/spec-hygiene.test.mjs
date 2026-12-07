import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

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

describe('examples/headless-bot.mjs CLI validation', () => {
  const botPath = resolve(repoRoot, 'examples/headless-bot.mjs')
  const runBot = (args, { input, env } = {}) => {
    const cleanEnv = { ...process.env }
    delete cleanEnv.MESHPOST_ROOM_SECRET
    return spawnSync(process.execPath, [botPath, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      input,
      env: { ...cleanEnv, ...env }
    })
  }

  it('prints help cleanly, refuses conflicting/invalid CLI args without echoing secrets, and checks --generate-secret CLI output', () => {
    const help = runBot(['--help'])
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /--password-stdin/)

    const secretMarker = 'SECRET_MARKER_9f8e7d6c5b4a'
    const cases = [
      [[], {}, /Refusing to join an open room implicitly/i],
      [['r', 'ws://127.0.0.1:1/ws', '--open', '--password-stdin'], {}, /Conflicting/i],
      [['r', 'ws://127.0.0.1:1/ws', '--open', '--password-file', '/tmp/x'], {}, /Conflicting/i],
      [['r', 'ws://127.0.0.1:1/ws', '--open', '--generate-secret'], {}, /Conflicting/i],
      [
        ['r', 'ws://127.0.0.1:1/ws', '--password-stdin', '--password-file', '/tmp/x'],
        {},
        /Conflicting/i
      ],
      [
        ['r', 'ws://127.0.0.1:1/ws', '--open'],
        { env: { MESHPOST_ROOM_SECRET: secretMarker } },
        /Conflicting/i
      ],
      [['r', 'ws://127.0.0.1:1/ws', '--password-file'], {}, /Missing path value/i],
      [['r', 'ws://127.0.0.1:1/ws', '--password-file', '--open'], {}, /Missing path value/i],
      [['r', 'ws://127.0.0.1:1/ws', `--${secretMarker}`], {}, /Unknown CLI option/i],
      [['r', 'ws://127.0.0.1:1/ws', secretMarker, '--open'], {}, /Unexpected extra positional/i],
      [['r', 'ws://127.0.0.1:1/ws', secretMarker], {}, /Unexpected extra positional/i],
      [
        ['r', 'ws://127.0.0.1:1/ws', '--password-stdin'],
        { input: '   \n' },
        /Empty or whitespace-only/i
      ],
      [
        ['r', 'ws://127.0.0.1:1/ws'],
        { env: { MESHPOST_ROOM_SECRET: '   ' } },
        /empty or whitespace-only/i
      ]
    ]

    for (const [args, opts, expected] of cases) {
      const res = runBot(args, opts)
      assert.equal(res.status, 1, `Expected exit 1 for ${JSON.stringify(args)}, got ${res.status}`)
      assert.match(
        res.stderr,
        expected,
        `stderr mismatch for ${JSON.stringify(args)}: ${res.stderr}`
      )
      assert.equal(
        res.stdout.includes(secretMarker) || res.stderr.includes(secretMarker),
        false,
        `CLI error output must NEVER echo secret marker for ${JSON.stringify(args)}`
      )
    }

    // Empty secret file must fail closed
    const dir = mkdtempSync(join(tmpdir(), 'meshpost-bot-cli-'))
    try {
      const emptyFile = join(dir, 'empty.secret')
      writeFileSync(emptyFile, '   \n', 'utf8')
      const res = runBot(['r', 'ws://127.0.0.1:1/ws', '--password-file', emptyFile])
      assert.equal(res.status, 1)
      assert.match(res.stderr, /Empty or whitespace-only/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }

    // CLI-only check: --generate-secret prints a 128-bit secret and logs a stdout-logging warning
    // (full bot runtime interop with werift is verified by scripts/test-werift.mjs).
    const gen = runBot(['r', 'ws://127.0.0.1:1/ws', '--generate-secret'])
    assert.match(gen.stderr, /Warning: printing generated room secret to stdout/i)
    assert.match(gen.stdout, /Generated 128-bit room secret.*: [A-Za-z0-9_-]{22}/)
  })
})
