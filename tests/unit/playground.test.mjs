import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  cursorCodec,
  decodeFileEnvelope,
  decodeStrokeSnapshot,
  drawCodec,
  drawOp,
  encodeFileEnvelope,
  encodeStrokeSnapshot,
  maxSnapshotBytes,
  sanitizeFileName,
  strokeMode
} from '../../examples/playground/codec.js'
import { createCanvasDocument } from '../../examples/playground/canvas-model.js'
import {
  decodeInvite,
  encodeInvite,
  generatePassword,
  loadSession,
  normalizeRoomConfig,
  validateRelayUrl,
  validateRoomName
} from '../../examples/playground/session.js'
import { pickSignaling } from '../../examples/playground/relay.js'
import { summarizeTransports } from '../../examples/playground/peers.js'

describe('playground/codec: binary codecs, snapshot bounds, and sanitization', () => {
  it('round-trips drawCodec ops, clamps out-of-range coordinates, and rejects malformed frames', () => {
    const chunkBytes = drawCodec.encode({
      kind: 'chunk',
      stroke: { id: 7, order: 42, mode: strokeMode.eraser, widthIdx: 2, hex: '#dc2626' },
      segments: [
        [-0.5, 1.5, 0.25, 0.75],
        [NaN, Infinity, 0, 1]
      ]
    })
    const decoded = drawCodec.decode(chunkBytes)
    assert.equal(decoded.kind, 'chunk')
    assert.equal(decoded.stroke.id, 7)
    assert.equal(decoded.stroke.order, 42)
    assert.equal(decoded.stroke.mode, strokeMode.eraser)
    assert.equal(decoded.stroke.widthIdx, 2)
    assert.equal(decoded.stroke.hex, '#dc2626')
    assert.equal(decoded.segments[0][0], 0)
    assert.equal(decoded.segments[0][1], 1)
    assert.equal(decoded.segments[1][0], 0)
    assert.equal(decoded.segments[1][1], 0)

    assert.deepEqual(drawCodec.decode(drawCodec.encode({ kind: 'undo', id: 99 })), {
      kind: 'undo',
      id: 99
    })
    assert.deepEqual(drawCodec.decode(drawCodec.encode({ kind: 'clearMine' })), {
      kind: 'clearMine'
    })
    assert.deepEqual(drawCodec.decode(drawCodec.encode({ kind: 'clearAll' })), {
      kind: 'clearAll'
    })

    // Rejects snapshot opcode on live draw channel, truncated chunks, and trailing bytes
    assert.throws(() => drawCodec.decode(new Uint8Array([drawOp.snapshot, 0, 0])))
    assert.throws(() => drawCodec.decode(new Uint8Array([drawOp.clearAll, 0])))
    assert.throws(() => drawCodec.decode(new Uint8Array([drawOp.strokeChunk, 1, 2, 3])))
    assert.throws(() => drawCodec.decode(new Uint8Array([drawOp.undoStroke, 1, 2])))
  })

  it('enforces decodeStrokeSnapshot size, stroke/segment caps, and duplicate stroke.id rejection', () => {
    const valid = encodeStrokeSnapshot([
      {
        id: 1,
        order: 1,
        mode: strokeMode.brush,
        widthIdx: 1,
        hex: '#0f6b64',
        segments: [[0.1, 0.2, 0.3, 0.4]]
      },
      {
        id: 2,
        order: 2,
        mode: strokeMode.eraser,
        widthIdx: 0,
        hex: '#ffffff',
        segments: [[0.5, 0.5, 0.6, 0.6]]
      }
    ])
    const parsed = decodeStrokeSnapshot(valid)
    assert.equal(parsed.length, 2)
    assert.equal(parsed[0].id, 1)
    assert.equal(parsed[1].id, 2)

    // Duplicate stroke IDs in one snapshot are rejected to avoid ghost strokes on undo
    const dupBytes = encodeStrokeSnapshot([
      { id: 5, order: 1, mode: 0, widthIdx: 1, hex: '#112233', segments: [[0, 0, 1, 1]] },
      { id: 5, order: 2, mode: 0, widthIdx: 1, hex: '#112233', segments: [[0, 1, 1, 0]] }
    ])
    assert.equal(decodeStrokeSnapshot(dupBytes), null)

    // Enforces maxStrokes and maxSegments during decode without allocating past cap
    assert.equal(decodeStrokeSnapshot(valid, { maxStrokes: 1 }), null)
    assert.equal(decodeStrokeSnapshot(valid, { maxSegments: 1 }), null)

    // Rejects snapshots exceeding maxSnapshotBytes
    const oversized = new Uint8Array(maxSnapshotBytes + 1)
    oversized[0] = drawOp.snapshot
    assert.equal(decodeStrokeSnapshot(oversized), null)
  })

  it('round-trips cursorCodec and file envelopes with filename sanitization', () => {
    const cur = cursorCodec.decode(cursorCodec.encode({ x: 0.5, y: 2.0 }))
    assert.ok(Math.abs(cur.x - 0.5) < 0.001)
    assert.equal(cur.y, 1)

    const env = encodeFileEnvelope(
      { name: '../evil\u202e/pic.png', type: 'image/png', direct: true },
      new Uint8Array([1, 2, 3, 4])
    )
    const decoded = decodeFileEnvelope(env)
    assert.equal(decoded.name, '.._evil__pic.png')
    assert.equal(decoded.type, 'image/png')
    assert.equal(decoded.direct, true)
    assert.deepEqual([...decoded.data], [1, 2, 3, 4])
    assert.equal(sanitizeFileName('   '), 'file')
  })
})

describe('playground/canvas-model: Lamport ordering, caps, undo/redo, and snapshot merge races', () => {
  it('maintains deterministic Lamport ordering, incremental append plan, and undo/redo', () => {
    const doc = createCanvasDocument()
    const s1 = doc.beginStroke('peer-b', { mode: 0, widthIdx: 1, hex: '#dc2626' })
    const p1 = doc.applyLocalSegments('peer-b', s1, [[0, 0, 0.2, 0.2]])
    assert.equal(p1.kind, 'append')

    // Remote stroke with equal order but lexicographically smaller peerId forces full redraw (z-order behind)
    const pRemote = doc.applyRemoteOp('peer-a', {
      kind: 'chunk',
      stroke: { id: 1, order: s1.order, mode: 0, widthIdx: 1, hex: '#2563eb' },
      segments: [[0.1, 0.1, 0.3, 0.3]]
    })
    assert.equal(pRemote.kind, 'redraw')
    assert.deepEqual(
      pRemote.strokes.map((s) => s.peerId),
      ['peer-a', 'peer-b']
    )

    // Undo and redo restore local stroke cleanly
    const undone = doc.undoLocal('peer-b')
    assert.equal(undone.strokeId, s1.id)
    assert.equal(doc.getCounts('peer-b').hasMine, false)
    assert.equal(doc.getCounts('peer-b').hasRedo, true)

    const redone = doc.redoLocal('peer-b')
    assert.equal(redone.stroke.id, s1.id)
    assert.equal(doc.getCounts('peer-b').hasMine, true)

    // Clear mine pushes all cleared strokes as an undoable redo batch
    const s2 = doc.beginStroke('peer-b', { mode: 0, widthIdx: 2, hex: '#16a34a' })
    doc.applyLocalSegments('peer-b', s2, [[0.4, 0.4, 0.5, 0.5]])
    assert.equal(doc.clearMineLocal('peer-b'), true)
    assert.equal(doc.getCounts('peer-b').hasMine, false)
    assert.equal(doc.getCounts('peer-b').hasRedo, true)
    const restoredBatch = doc.redoLocal('peer-b')
    assert.equal(restoredBatch.strokes.length, 2)
    assert.deepEqual(
      restoredBatch.strokes.map((s) => s.id),
      [s1.id, s2.id]
    )
    assert.equal(doc.getCounts('peer-b').hasMine, true)
  })

  it('merges async snapshots without losing live strokes, mid-stroke tails, or resurrecting undone/cleared ink', () => {
    const doc = createCanvasDocument()
    doc.markPeerActive('peer-a')

    // Before async snapshot arrives, peer-a draws tail of stroke 1, draws stroke 3, and undoes stroke 2
    doc.applyRemoteOp('peer-a', {
      kind: 'chunk',
      stroke: { id: 1, order: 1, mode: 0, widthIdx: 1, hex: '#0f6b64' },
      segments: [[0.2, 0.2, 0.3, 0.3]]
    })
    doc.applyRemoteOp('peer-a', { kind: 'undo', id: 2 })
    doc.applyRemoteOp('peer-a', {
      kind: 'chunk',
      stroke: { id: 3, order: 3, mode: 0, widthIdx: 1, hex: '#dc2626' },
      segments: [[0.5, 0.5, 0.6, 0.6]]
    })

    // Now the older snapshot [stroke 1 head, stroke 2] finishes arriving over draw-snap
    const res = doc.applyRemoteSnapshot('peer-a', [
      { id: 1, order: 1, mode: 0, widthIdx: 1, hex: '#0f6b64', segments: [[0, 0, 0.2, 0.2]] },
      { id: 2, order: 2, mode: 0, widthIdx: 1, hex: '#16a34a', segments: [[0.4, 0.4, 0.5, 0.5]] }
    ])
    assert.equal(res.kind, 'redraw')
    // Stroke 2 stayed deleted; stroke 1 merged head + tail; stroke 3 survived!
    assert.deepEqual(
      res.strokes.map((s) => s.id),
      [1, 3]
    )
    assert.equal(res.strokes[0].segments.length, 2)

    // If clearAll runs before a second peer's stale snapshot arrives, stale snapshot is ignored
    doc.markPeerActive('peer-c')
    const cleared = doc.applyRemoteOp('peer-a', { kind: 'clearAll' }, ['peer-a', 'peer-c'])
    assert.equal(cleared.clearedAll, true)
    const staleRes = doc.applyRemoteSnapshot('peer-c', [
      { id: 10, order: 1, mode: 0, widthIdx: 1, hex: '#0f6b64', segments: [[0, 0, 1, 1]] }
    ])
    assert.equal(staleRes.kind, 'noop')
    assert.equal(doc.getCounts('self').hasAny, false)
  })

  it('evicts oldest departed peers first when global trackedPeers cap is exceeded', () => {
    const doc = createCanvasDocument({ trackedPeers: 2 })
    doc.markPeerActive('active-peer')
    doc.applyRemoteOp('departed-1', {
      kind: 'chunk',
      stroke: { id: 1, order: 1, mode: 0, widthIdx: 1, hex: '#0f6b64' },
      segments: [[0, 0, 0.1, 0.1]]
    })
    doc.applyRemoteOp('active-peer', {
      kind: 'chunk',
      stroke: { id: 1, order: 2, mode: 0, widthIdx: 1, hex: '#dc2626' },
      segments: [[0.1, 0.1, 0.2, 0.2]]
    })
    doc.applyRemoteOp('new-peer', {
      kind: 'chunk',
      stroke: { id: 1, order: 3, mode: 0, widthIdx: 1, hex: '#2563eb' },
      segments: [[0.2, 0.2, 0.3, 0.3]]
    })
    const remainingPeers = doc.getOrderedStrokes().map((s) => s.peerId)
    assert.deepEqual(remainingPeers, ['active-peer', 'new-peer'])
  })
})

describe('playground/session & relay: RoomConfig invariants, invites, and transport routing', () => {
  it('generates 128-bit (22-char base64url) random passwords and enforces fail-closed crypto', () => {
    const p1 = generatePassword()
    const p2 = generatePassword()
    assert.match(p1, /^[A-Za-z0-9_-]{22}$/)
    assert.match(p2, /^[A-Za-z0-9_-]{22}$/)
    assert.notEqual(p1, p2)
    assert.equal(Buffer.from(p1, 'base64url').byteLength, 16)

    assert.throws(
      () =>
        pickSignaling({
          useManual: false,
          password: 'secret-password',
          env: {
            origin: 'http://192.168.1.5:4173',
            protocol: 'http:',
            hostname: '192.168.1.5',
            href: 'http://192.168.1.5:4173/',
            canEncrypt: false
          }
        }),
      /secure context/i
    )
    assert.throws(
      () =>
        pickSignaling({
          useManual: true,
          password: 'secret-password',
          onManualOutgoing() {},
          env: {
            origin: 'file://',
            protocol: 'file:',
            hostname: '',
            href: 'file:///playground.html',
            canEncrypt: false
          }
        }),
      /secure context/i
    )
  })

  it('normalizes RoomConfig, enforces strict room/URL bounds, and round-trips #c= & legacy invites', () => {
    assert.throws(() => validateRoomName('bad room!'), Error)
    assert.equal(validateRoomName('alpha_1-ok'), 'alpha_1-ok')
    assert.equal(normalizeRoomConfig({ room: 'bad space' }), null)
    assert.equal(normalizeRoomConfig({ room: 'ok', relay: 'x'.repeat(257) }), null)

    // Manual mode strips privateTopic, publicTransport, wsUrl, turnUrl, turnKey
    const manualCfg = normalizeRoomConfig({
      room: 'offline-1',
      pass: 'secret',
      privateTopic: true,
      publicTransport: 'nostr',
      mode: 'manual',
      wsUrl: 'wss://relay.example/ws',
      turnUrl: 'https://turn.example',
      turnKey: 'k'
    })
    assert.equal(manualCfg.mode, 'manual')
    assert.equal(manualCfg.privateTopic, false)
    assert.equal(manualCfg.publicTransport, 'auto')
    assert.equal(manualCfg.wsUrl, '')
    assert.equal(manualCfg.turnUrl, '')
    assert.equal(manualCfg.turnKey, '')

    // Round-trip compact #c= invite
    const hash = encodeInvite({
      room: 'room-42',
      pass: 'pw123',
      privateTopic: true,
      publicTransport: 'nostr',
      wsUrl: 'wss://ws.example/ws',
      turnUrl: 'https://turn.example/cred',
      turnKey: 'tok'
    })
    const decoded = decodeInvite(new URLSearchParams(hash))
    assert.equal(decoded.room, 'room-42')
    assert.equal(decoded.hasRoom, true)
    assert.equal(decoded.hasPass, true)
    assert.equal(decoded.privateTopic, true)
    assert.equal(decoded.publicTransport, 'nostr')
    assert.equal(decoded.wsUrl, 'wss://ws.example/ws')
    assert.equal(decoded.hasTurn, true)
    assert.equal(decoded.turnKey, 'tok')

    // Legacy #relay= rejects >256 chars cleanly instead of keeping oversized string
    const legacyLong = decodeInvite(
      new URLSearchParams({ room: 'r1', relay: 'wss://a.example/' + 'x'.repeat(300) })
    )
    assert.equal(legacyLong.relay, undefined)

    // Malformed or contradictory #c= / legacy invites & RoomConfig fail closed (never degrade to open room)
    assert.equal(decodeInvite(new URLSearchParams('c=!!!bad!!!')), null)
    const encC = (obj) =>
      new URLSearchParams('c=' + Buffer.from(JSON.stringify(obj)).toString('base64url'))
    assert.equal(decodeInvite(encC({ r: 'room-1', p: null })), null)
    assert.equal(decodeInvite(encC({ r: 'room-1', p: '' })), null)
    assert.equal(decodeInvite(encC({ r: 'room-1', p: '   ' })), null)
    assert.equal(decodeInvite(encC({ r: 'room-1', pt: 1 })), null)
    assert.equal(decodeInvite(encC({ r: 'room-1', p: 'sec', pt: 1, m: 'manual' })), null)
    assert.equal(decodeInvite(new URLSearchParams({ room: 'room-1', pass: '' })), null)
    assert.equal(decodeInvite(new URLSearchParams({ room: 'room-1', pass: '   ' })), null)
    assert.equal(normalizeRoomConfig({ room: 'room-1', pass: null }), null)
    assert.equal(normalizeRoomConfig({ room: 'room-1', pass: '   ' }), null)
    assert.equal(normalizeRoomConfig({ room: 'room-1', privateTopic: true }), null)
    assert.equal(normalizeRoomConfig({ room: 'room-1', pass: '', privateTopic: true }), null)

    // Corrupted saved session in sessionStorage clears itself and returns null (never opens unprotected room)
    const prevSS = globalThis.sessionStorage
    const ssMap = new Map()
    globalThis.sessionStorage = {
      getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null),
      setItem: (k, v) => ssMap.set(k, v),
      removeItem: (k) => ssMap.delete(k)
    }
    try {
      for (const bad of [
        JSON.stringify({ room: 'saved-1', pass: null }),
        JSON.stringify({ room: 'saved-1', pass: '   ' }),
        JSON.stringify({ room: 'saved-1', privateTopic: true }),
        '{not-json'
      ]) {
        ssMap.set('meshpost-session', bad)
        assert.equal(loadSession(), null)
        assert.equal(ssMap.has('meshpost-session'), false)
      }
    } finally {
      if (prevSS === undefined) delete globalThis.sessionStorage
      else globalThis.sessionStorage = prevSS
    }

    // validateRelayUrl allows wss:// and ws://localhost only, rejects credentials/fragments
    assert.equal(validateRelayUrl('wss://relay.example/ws'), 'wss://relay.example/ws')
    assert.equal(validateRelayUrl('ws://localhost:8080/ws'), 'ws://localhost:8080/ws')
    assert.throws(() => validateRelayUrl('ws://evil.example/ws'), Error)
    assert.throws(() => validateRelayUrl('wss://u:p@relay.example/ws'), Error)
    assert.throws(() => validateRelayUrl('wss://relay.example/ws#frag'), Error)
  })

  it('pickSignaling routes manual, custom wsUrl (observing tabs), relayUrl, and localhost fallback safely', () => {
    const manualRes = pickSignaling({
      useManual: true,
      onManualOutgoing() {}
    })
    assert.ok(manualRes.manual)
    assert.equal(manualRes.effectivePrivateTopic, false)

    // Custom wsUrl validates protocol and attaches tabs observer cleanly
    assert.throws(
      () =>
        pickSignaling({
          useManual: false,
          wsUrl: 'ws://remote.example/ws',
          env: {
            origin: 'https://app.example',
            protocol: 'https:',
            hostname: 'app.example',
            href: 'https://app.example/',
            canEncrypt: true
          }
        }),
      Error
    )
    const wsRes = pickSignaling({
      useManual: false,
      wsUrl: 'wss://relay.example/ws',
      password: 'pw',
      privateTopic: true,
      onTransportChange() {},
      env: {
        origin: 'https://app.example',
        protocol: 'https:',
        hostname: 'app.example',
        href: 'https://app.example/',
        canEncrypt: true
      }
    })
    assert.equal(wsRes.effectivePrivateTopic, true)
    assert.equal(typeof wsRes.signaling, 'function')

    // Localhost autoSignaling degrades safely when BroadcastChannel throws SecurityError
    const prevBC = globalThis.BroadcastChannel
    globalThis.BroadcastChannel = class {
      constructor() {
        throw new Error('SecurityError')
      }
    }
    try {
      const localRes = pickSignaling({
        useManual: false,
        publicTransport: 'auto',
        env: {
          origin: 'http://localhost:8080',
          protocol: 'http:',
          hostname: 'localhost',
          href: 'http://localhost:8080/',
          canEncrypt: true
        }
      })
      assert.equal(typeof localRes.signaling, 'function')
    } finally {
      globalThis.BroadcastChannel = prevBC
    }
  })
})

describe('playground/peers: summarizeTransports badge reduction & URL sanitization', () => {
  it('orders online transports, handles degraded states, and strips query tokens from tooltips', () => {
    assert.equal(summarizeTransports(new Map()), null)

    const wsAndTabs = new Map([
      ['tabs', { transport: 'tabs', state: 'online' }],
      [
        'ws:wss://relay.example/ws?token=super-secret',
        { transport: 'ws', url: 'wss://relay.example/ws?token=super-secret', state: 'online' }
      ],
      ['nostr', { transport: 'nostr', state: 'online' }]
    ])
    const res = summarizeTransports(wsAndTabs)
    assert.equal(res.text, 'WS · Nostr · Tabs')
    assert.equal(res.degraded, false)
    assert.ok(res.title.includes('WS (relay.example/ws): online'))
    assert.ok(!res.title.includes('super-secret'))

    const tabsConnecting = new Map([
      ['tabs', { transport: 'tabs', state: 'online' }],
      ['ws', { transport: 'ws', state: 'connecting' }]
    ])
    assert.deepEqual(summarizeTransports(tabsConnecting), {
      text: 'Tabs · Connecting…',
      title: 'WS: connecting\nTabs: online',
      degraded: true
    })

    const tabsOnly = new Map([
      ['tabs', { transport: 'tabs', state: 'online' }],
      ['ws', { transport: 'ws', state: 'offline', reason: 'timeout' }]
    ])
    assert.equal(summarizeTransports(tabsOnly).text, 'Tabs only')
    assert.equal(summarizeTransports(tabsOnly).degraded, true)

    const offline = new Map([['ws', { transport: 'ws', state: 'offline' }]])
    assert.equal(summarizeTransports(offline).text, 'Signaling offline')
    assert.equal(summarizeTransports(offline).degraded, true)
  })
})
