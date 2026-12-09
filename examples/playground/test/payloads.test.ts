import { describe, expect, it } from 'vitest'
import { sanitizeFileName, sanitizeName } from '../src/lib/format'
import {
  decodeFileEnvelope,
  encodeFileEnvelope,
  isChatPayload,
  isPresencePayload,
  servedMimeType
} from '../src/lib/payloads'

describe('payloads', () => {
  it('round-trips file envelopes and sanitizes peer-supplied names', () => {
    const env = encodeFileEnvelope(
      { name: '../evil‮/pic.png', type: 'image/png', direct: true },
      new Uint8Array([1, 2, 3, 4])
    )
    const decoded = decodeFileEnvelope(env)
    expect(decoded?.name).toBe('.._evil__pic.png')
    expect(decoded?.type).toBe('image/png')
    expect(decoded?.direct).toBe(true)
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
    expect(isChatPayload({ text: 'hi' })).toBe(true)
    expect(isChatPayload({ text: '' })).toBe(false)
    expect(isChatPayload({ text: 'x'.repeat(4001) })).toBe(false)
    expect(isPresencePayload({ name: 'A', tool: 'brush', color: '#00ff88' })).toBe(true)
    expect(isPresencePayload({ name: 'A', tool: 'laser', color: '#00ff88' })).toBe(false)
    expect(isPresencePayload({ name: 'A', tool: 'brush', color: 'red' })).toBe(false)
    expect(sanitizeName('  Ali   ce  ')).toBe('Ali ce')
  })
})
