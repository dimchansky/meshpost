import { describe, expect, it } from 'vitest'
import { sanitizeFileName, sanitizeName } from '../src/lib/format'
import {
  decodeFileEnvelope,
  encodeFileEnvelope,
  decodeHistoryBundle,
  encodeHistoryBundle,
  isChatPayload,
  isDeletePayload,
  isPresencePayload,
  servedMimeType
} from '../src/lib/payloads'

describe('payloads', () => {
  it('round-trips file envelopes and sanitizes peer-supplied names', () => {
    const env = encodeFileEnvelope(
      {
        name: '../evil‮/pic.png',
        type: 'image/png',
        direct: true,
        id: 'abcdefghijklmnop',
        lc: 7,
        history: true
      },
      new Uint8Array([1, 2, 3, 4])
    )
    const decoded = decodeFileEnvelope(env)
    expect(decoded?.name).toBe('.._evil__pic.png')
    expect(decoded?.type).toBe('image/png')
    expect(decoded?.direct).toBe(true)
    expect([decoded?.id, decoded?.lc, decoded?.history]).toEqual(['abcdefghijklmnop', 7, true])
    // a file without a valid id or Lamport time is dropped
    const bad = encodeFileEnvelope(
      { name: 'a', type: 'b', direct: false, id: 'short', lc: -1, history: false },
      new Uint8Array([1])
    )
    expect(decodeFileEnvelope(bad)).toBeNull()
    expect([...(decoded?.data ?? [])]).toEqual([1, 2, 3, 4])
    expect(sanitizeFileName('   ')).toBe('file')
    expect(decodeFileEnvelope(new Uint8Array([0]))).toBeNull()
    expect(decodeFileEnvelope(new Uint8Array([0, 9, 1]))).toBeNull()
  })

  it('serves only safe image types for preview', () => {
    expect(servedMimeType('image/png')).toBe('image/png')
    expect(servedMimeType('image/svg+xml')).toBe('application/octet-stream')
    expect(servedMimeType('text/html')).toBe('application/octet-stream')
  })

  it('validates chat and presence payloads', () => {
    const id = 'abcdefghijklmnop'
    expect(isChatPayload({ text: 'hi', id, lc: 0 })).toBe(true)
    expect(isChatPayload({ text: '', id, lc: 0 })).toBe(false)
    expect(isChatPayload({ text: 'x'.repeat(4001), id, lc: 0 })).toBe(false)
    expect(isChatPayload({ text: 'hi' })).toBe(false)
    expect(isChatPayload({ text: 'hi', id: 'a/b', lc: 0 })).toBe(false)
    expect(isChatPayload({ text: 'hi', id, lc: 1.5 })).toBe(false)
    expect(isChatPayload({ text: 'hi', id, lc: 2 ** 60 })).toBe(false)
    expect(isPresencePayload({ name: 'A', tool: 'brush', color: '#00ff88' })).toBe(true)
    expect(isPresencePayload({ name: 'A', tool: 'laser', color: '#00ff88' })).toBe(false)
    expect(isPresencePayload({ name: 'A', tool: 'brush', color: 'red' })).toBe(false)
    expect(sanitizeName('  Ali   ce  ')).toBe('Ali ce')
  })

  it('validates deletes and history bundles', () => {
    const id = 'abcdefghijklmnop'
    expect(isDeletePayload({ ids: [id] })).toBe(true)
    expect(isDeletePayload({ upTo: 9 })).toBe(true)
    expect(isDeletePayload({ ids: [] })).toBe(false)
    expect(isDeletePayload({ ids: ['bad id'] })).toBe(false)
    expect(isDeletePayload({ ids: [id], upTo: 1 })).toBe(false) // one kind per message
    expect(isDeletePayload({ upTo: -1 })).toBe(false)
    const bundle = { now: 3, items: [{ text: 'a', id, lc: 2 }], deleted: [id], upTo: 1 }
    expect(decodeHistoryBundle(encodeHistoryBundle(bundle))).toEqual(bundle)
    const bad = new TextEncoder().encode(JSON.stringify({ ...bundle, deleted: ['x'] }))
    expect(decodeHistoryBundle(bad)).toBeNull()
  })
})
