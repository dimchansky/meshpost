import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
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
      timeout: 5_000,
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
        ['r', 'ws://127.0.0.1:1/ws', '--password-file', secretMarker],
        {},
        /Unable to read room secret from --password-file/i
      ],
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
    assert.equal(gen.signal, null, 'CLI subprocess must not hang/timeout')
    assert.match(gen.stderr, /Warning: printing generated room secret to stdout/i)
    assert.match(gen.stdout, /Generated 128-bit room secret.*: [A-Za-z0-9_-]{22}/)
    // Without werift installed in repo root, exits cleanly with a clear Missing peer dependency message
    assert.equal(gen.status, 1)
    assert.match(gen.stderr, /Missing peer dependency "werift"/i)
  })

  it('rejects werift@0.22.2, prerelease werift@0.29.3-alpha.1, and unreadable metadata in protected mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'meshpost-bot-ver-'))
    try {
      const botCopy = join(dir, 'headless-bot.mjs')
      copyFileSync(botPath, botCopy)
      mkdirSync(join(dir, 'node_modules', '@dimchansky'), { recursive: true })
      symlinkSync(repoRoot, join(dir, 'node_modules', '@dimchansky', 'meshpost'), 'dir')

      const runWithFakeWerift = (pkgContent) => {
        const wDir = join(dir, 'node_modules', 'werift')
        rmSync(wDir, { recursive: true, force: true })
        mkdirSync(join(wDir, 'lib'), { recursive: true })
        writeFileSync(join(wDir, 'lib', 'index.mjs'), 'export class RTCPeerConnection {}\n', 'utf8')
        if (pkgContent !== null) {
          writeFileSync(join(wDir, 'package.json'), pkgContent, 'utf8')
        }
        return spawnSync(
          process.execPath,
          [botCopy, 'r', 'ws://127.0.0.1:1/ws', '--password-stdin'],
          {
            cwd: dir,
            encoding: 'utf8',
            input: 'AbCdEfGhIjKlMnOpQrStUA',
            timeout: 5_000,
            env: { ...process.env, MESHPOST_ROOM_SECRET: undefined }
          }
        )
      }

      // 1. Vulnerable 0.22.2 (even with strict exports hiding ./package.json!) -> refused with version error
      const resOld = runWithFakeWerift(
        JSON.stringify({ name: 'werift', version: '0.22.2', exports: { '.': './lib/index.mjs' } })
      )
      assert.equal(resOld.status, 1)
      assert.match(resOld.stderr, /Refusing protected room with werift@0\.22\.2/)

      // 2. Prerelease 0.29.3-alpha.1 -> strictly < 0.29.3, refused fail-closed!
      const resPre = runWithFakeWerift(
        JSON.stringify({
          name: 'werift',
          version: '0.29.3-alpha.1',
          exports: { '.': './lib/index.mjs' }
        })
      )
      assert.equal(resPre.status, 1)
      assert.match(resPre.stderr, /Refusing protected room with werift@0\.29\.3-alpha\.1/)

      // 3. Corrupt/unreadable package.json metadata -> distinct error (NOT "Missing peer dependency")
      const resBadMeta = runWithFakeWerift(
        JSON.stringify({ name: 'werift', exports: { '.': './lib/index.mjs' } })
      )
      assert.equal(resBadMeta.status, 1)
      assert.match(resBadMeta.stderr, /Unable to read installed "werift" version metadata/)
      assert.doesNotMatch(resBadMeta.stderr, /Missing peer dependency/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
