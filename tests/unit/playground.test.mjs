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
