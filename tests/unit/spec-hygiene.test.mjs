import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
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
import { classifyRfc8122ProbeOutcome } from '../../scripts/test-werift.mjs'
import { maxAuthFrameBytes, privateRoomKeyPrefix } from '../../dist/limits.js'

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

  it('keeps the published library free of runtime dependencies', () => {
    // Playground and test tooling live in devDependencies only; the npm package ships zero deps.
    const pkg = JSON.parse(read('package.json'))
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      assert.equal(pkg[field], undefined, `package.json must not declare ${field}`)
    }
    const lock = JSON.parse(read('package-lock.json'))
    assert.equal(lock.packages?.['']?.dependencies, undefined)
  })

  it('keeps docs/behavior.md auth frame size aligned with the implementation', () => {
    const limit = String(maxAuthFrameBytes)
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

  it('keeps examples/ws-worker/README.md prefix aligned with the implementation', () => {
    const wsReadme = read('examples/ws-worker/README.md')
    assert.ok(
      wsReadme.includes(`'${privateRoomKeyPrefix}'`),
      `examples/ws-worker/README.md must document the ${privateRoomKeyPrefix} prefix`
    )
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

  it('enforces exact werift@0.29.3 in protected mode (rejecting older, newer, prereleases, and unreadable metadata) and disables identity in --open mode for unverified stacks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'meshpost-bot-ver-'))
    try {
      const botCopy = join(dir, 'headless-bot.mjs')
      copyFileSync(botPath, botCopy)
      mkdirSync(join(dir, 'node_modules', '@dimchansky'), { recursive: true })
      symlinkSync(repoRoot, join(dir, 'node_modules', '@dimchansky', 'meshpost'), 'dir')

      const installFakeWerift = (pkgContent) => {
        const wDir = join(dir, 'node_modules', 'werift')
        rmSync(wDir, { recursive: true, force: true })
        mkdirSync(join(wDir, 'lib'), { recursive: true })
        writeFileSync(
          join(wDir, 'lib', 'index.mjs'),
          'export class RTCPeerConnection { close() {} }\n',
          'utf8'
        )
        if (pkgContent !== null) {
          writeFileSync(join(wDir, 'package.json'), pkgContent, 'utf8')
        }
      }

      const runProtectedWithFakeWerift = (pkgContent) => {
        installFakeWerift(pkgContent)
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

      // 1. Vulnerable 0.22.2 (with strict exports hiding ./package.json) -> refused
      const resOld = runProtectedWithFakeWerift(
        JSON.stringify({ name: 'werift', version: '0.22.2', exports: { '.': './lib/index.mjs' } })
      )
      assert.equal(resOld.status, 1)
      assert.match(resOld.stderr, /Refusing protected room with unverified werift@0\.22\.2/)
      assert.match(resOld.stderr, /npm install --save-exact werift@0\.29\.3/)

      // 2. Prerelease 0.29.3-alpha.1 -> strictly < 0.29.3, refused fail-closed
      const resPre = runProtectedWithFakeWerift(
        JSON.stringify({
          name: 'werift',
          version: '0.29.3-alpha.1',
          exports: { '.': './lib/index.mjs' }
        })
      )
      assert.equal(resPre.status, 1)
      assert.match(
        resPre.stderr,
        /Refusing protected room with unverified werift@0\.29\.3-alpha\.1/
      )

      // 3. Unverified newer stable 0.29.4 -> refused by default in protected mode
      const resNewer = runProtectedWithFakeWerift(
        JSON.stringify({ name: 'werift', version: '0.29.4', exports: { '.': './lib/index.mjs' } })
      )
      assert.equal(resNewer.status, 1)
      assert.match(resNewer.stderr, /Refusing protected room with unverified werift@0\.29\.4/)
      assert.match(resNewer.stderr, /WERIFT_VERSION=0\.29\.4/)

      // 4. Unverified newer prerelease 0.29.4-rc.1 -> refused by default in protected mode
      const resNewerPre = runProtectedWithFakeWerift(
        JSON.stringify({
          name: 'werift',
          version: '0.29.4-rc.1',
          exports: { '.': './lib/index.mjs' }
        })
      )
      assert.equal(resNewerPre.status, 1)
      assert.match(
        resNewerPre.stderr,
        /Refusing protected room with unverified werift@0\.29\.4-rc\.1/
      )
      assert.match(resNewerPre.stderr, /WERIFT_VERSION=0\.29\.4-rc\.1/)

      // 4b. Non-literal variants (0.29.3+custom build metadata & 00.29.3 leading zero) -> refused
      for (const nonLiteral of ['0.29.3+custom', '00.29.3']) {
        const resNonLit = runProtectedWithFakeWerift(
          JSON.stringify({
            name: 'werift',
            version: nonLiteral,
            exports: { '.': './lib/index.mjs' }
          })
        )
        assert.equal(resNonLit.status, 1, `Expected ${nonLiteral} to be refused in protected mode`)
        assert.match(
          resNonLit.stderr,
          new RegExp(
            `Refusing protected room with unverified werift@${nonLiteral.replace(/[.+]/g, '\\$&')}`
          )
        )
      }

      // 5. Corrupt/unreadable package.json metadata -> distinct error (NOT "Missing peer dependency")
      const resBadMeta = runProtectedWithFakeWerift(
        JSON.stringify({ name: 'werift', exports: { '.': './lib/index.mjs' } })
      )
      assert.equal(resBadMeta.status, 1)
      assert.match(resBadMeta.stderr, /Unable to read installed "werift" version metadata/)
      assert.doesNotMatch(resBadMeta.stderr, /Missing peer dependency/)

      // 6. --open mode with unverified werift (0.22.2, 0.29.4, 0.29.4-rc.1): allowed for open interop,
      //    but MUST disable DTLS-bound PeerIdentity and never claim a Verified ID.
      const runOpenWithFakeWerift = (ver) => {
        installFakeWerift(
          JSON.stringify({ name: 'werift', version: ver, exports: { '.': './lib/index.mjs' } })
        )
        return new Promise((resolveRun, rejectRun) => {
          const child = spawn(
            process.execPath,
            [botCopy, 'open-check', 'ws://127.0.0.1:1/ws', '--open'],
            {
              cwd: dir,
              env: { ...process.env, MESHPOST_ROOM_SECRET: undefined },
              stdio: ['ignore', 'pipe', 'pipe']
            }
          )
          let stdout = ''
          let stderr = ''
          let termSent = false
          const timer = setTimeout(() => {
            child.kill('SIGKILL')
            rejectRun(
              new Error(`Timed out waiting for --open startup (${ver}):\n${stdout}\n${stderr}`)
            )
          }, 5_000)
          const checkReady = () => {
            if (!termSent && stdout.includes('joining "open-check"')) {
              termSent = true
              clearTimeout(timer)
              child.kill('SIGTERM')
            }
          }
          child.stdout.on('data', (c) => {
            stdout += c.toString('utf8')
            checkReady()
          })
          child.stderr.on('data', (c) => {
            stderr += c.toString('utf8')
          })
          child.once('exit', (code) => {
            clearTimeout(timer)
            resolveRun({ code, stdout, stderr })
          })
        })
      }

      for (const ver of ['0.22.2', '0.29.4', '0.29.4-rc.1', '0.29.3+custom', '00.29.3']) {
        const out = await runOpenWithFakeWerift(ver)
        assert.equal(
          out.code,
          0,
          `--open with werift@${ver} should exit cleanly on SIGTERM (stdout=${out.stdout}, stderr=${out.stderr})`
        )
        assert.match(out.stderr, /disabling DTLS-bound PeerIdentity in --open mode/)
        assert.match(out.stdout, /identity disabled — unverified werift/)
        assert.doesNotMatch(out.stdout, /\buserId\b/)
      }

      // 7. --open mode with verified 0.29.3 enables DTLS-bound PeerIdentity cleanly (no unverified notice)
      const outVerifiedOpen = await runOpenWithFakeWerift('0.29.3')
      assert.equal(outVerifiedOpen.code, 0, outVerifiedOpen.stderr)
      assert.doesNotMatch(outVerifiedOpen.stderr, /disabling DTLS-bound PeerIdentity/)
      assert.match(outVerifiedOpen.stdout, /userId [A-Za-z0-9_-]{12}…/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('scripts/test-werift.mjs strict RFC 8122 verdict classifier', () => {
  const baseNeg = {
    name: 'tamper-offer (answer=active)',
    isNegative: true,
    iceConnected: true,
    actualRoles: ['server', 'client'],
    expectedRoles: ['server', 'client'],
    expectedVerifier: 'pc2',
    dc1Open: false,
    dc2Open: false,
    msgOk: false,
    dtlsFailed: true
  }

  it('requires exact errorDetail === "fingerprint-failure" on the expected verifying peer', () => {
    const pass = classifyRfc8122ProbeOutcome({
      ...baseNeg,
      dtlsErrors: [
        { side: 'pc2', detail: 'fingerprint-failure', message: 'certificate fingerprint mismatch' },
        { side: 'pc1', detail: 'dtls-failure', message: 'bad_certificate alert' }
      ]
    })
    assert.equal(pass.verdict, 'PASS')

    // Generic error whose free-form message happens to mention "fingerprint" MUST be INCONCLUSIVE
    const genericMsg = classifyRfc8122ProbeOutcome({
      ...baseNeg,
      dtlsErrors: [
        { side: 'pc2', detail: 'dtls-failure', message: 'generic error mentioning fingerprint' }
      ]
    })
    assert.equal(genericMsg.verdict, 'INCONCLUSIVE')
    assert.match(genericMsg.reason, /no structured errorDetail === "fingerprint-failure"/)

    const nullDetailMsg = classifyRfc8122ProbeOutcome({
      ...baseNeg,
      dtlsErrors: [{ side: 'pc2', detail: null, message: 'Fingerprint error text only' }]
    })
    assert.equal(nullDetailMsg.verdict, 'INCONCLUSIVE')

    // Exact code observed on the WRONG side (pc1 instead of expected pc2) MUST be INCONCLUSIVE
    const wrongSide = classifyRfc8122ProbeOutcome({
      ...baseNeg,
      dtlsErrors: [{ side: 'pc1', detail: 'fingerprint-failure', message: 'wrong side' }]
    })
    assert.equal(wrongSide.verdict, 'INCONCLUSIVE')
    assert.match(wrongSide.reason, /unexpected peer instead of pc2/)

    // Missing DTLS error event completely MUST be INCONCLUSIVE (even if dtlsFailed is true)
    const missingEvent = classifyRfc8122ProbeOutcome({
      ...baseNeg,
      dtlsErrors: []
    })
    assert.equal(missingEvent.verdict, 'INCONCLUSIVE')
    assert.match(missingEvent.reason, /missing DTLS error event/)

    // Open DataChannel on tampered SDP MUST be FAIL
    const fail = classifyRfc8122ProbeOutcome({
      ...baseNeg,
      dc1Open: true,
      dtlsFailed: false,
      dtlsErrors: []
    })
    assert.equal(fail.verdict, 'FAIL')

    // Positive control verifies ICE, roles, channels, and ping message
    const ctrlPass = classifyRfc8122ProbeOutcome({
      name: 'control (answer=active)',
      isNegative: false,
      iceConnected: true,
      actualRoles: ['server', 'client'],
      expectedRoles: ['server', 'client'],
      expectedVerifier: null,
      dc1Open: true,
      dc2Open: true,
      msgOk: true,
      dtlsFailed: false,
      dtlsErrors: []
    })
    assert.equal(ctrlPass.verdict, 'PASS')

    const ctrlWrongRole = classifyRfc8122ProbeOutcome({
      name: 'control (answer=active)',
      isNegative: false,
      iceConnected: true,
      actualRoles: ['client', 'server'],
      expectedRoles: ['server', 'client'],
      expectedVerifier: null,
      dc1Open: true,
      dc2Open: true,
      msgOk: true,
      dtlsFailed: false,
      dtlsErrors: []
    })
    assert.equal(ctrlWrongRole.verdict, 'INCONCLUSIVE')
  })
})

describe('limit invariants', () => {
  it('the remote stream-tag cap exceeds the stream cap (tag eviction always finds a victim)', async () => {
    const { maxRemoteStreamTags } = await import('../../dist/remote-streams.js')
    const { maxStreamsPerPeer } = await import('../../dist/limits.js')
    assert.ok(maxStreamsPerPeer < maxRemoteStreamTags)
  })
})
