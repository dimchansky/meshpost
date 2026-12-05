export interface FetchTurnOptions {
  /** Optional shared Bearer token sent in the `Authorization` header. */
  accessKey?: string
  /** Optional external AbortSignal to cancel the request. */
  signal?: AbortSignal
  /** Request timeout in milliseconds. Pass `0` to disable timeout. @default 5000 */
  timeoutMs?: number
}

const maxTimeoutMs = 2_147_483_647
const defaultTimeoutMs = 5_000
const maxAccessKeyLength = 1024
const maxResponseBytes = 64 * 1024
const maxIceServers = 16
const maxUrlsPerServer = 8
const maxIceUrlLength = 256
const maxCredentialLength = 512
const iceUrlPattern = /^(stuns?|turns?):[^\s]+$/i
const headerControlPattern = /[\r\n\0]/
const decoder = new TextDecoder()

function validateBrokerUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string') {
    throw new TypeError('TURN broker URL must be a string')
  }
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    throw new TypeError('TURN broker URL must not be empty')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new TypeError('TURN broker URL must be a valid https:// URL')
  }
  const isLoopbackHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]')
  if (parsed.protocol !== 'https:' && !isLoopbackHttp) {
    throw new TypeError('TURN broker URL must use https:// (or http://localhost for local testing)')
  }
  if (parsed.username || parsed.password) {
    throw new TypeError('TURN broker URL must not include embedded credentials')
  }
  return parsed.href
}

function validateAccessKey(accessKey: string | undefined): string | null {
  if (accessKey === undefined) return null
  if (typeof accessKey !== 'string') {
    throw new TypeError('TURN access key must be a string')
  }
  if (accessKey.length > maxAccessKeyLength || headerControlPattern.test(accessKey)) {
    throw new TypeError('Invalid TURN access key')
  }
  const trimmed = accessKey.trim()
  return trimmed.length > 0 ? trimmed : null
}

async function readBoundedText(response: Response): Promise<string> {
  const contentLength = response.headers.get('content-length')
  if (contentLength !== null) {
    const declared = Number(contentLength)
    if (Number.isFinite(declared) && declared > maxResponseBytes) {
      void response.body?.cancel().catch(() => {})
      throw new Error('TURN broker response exceeded 64 KiB limit')
    }
  }

  const reader = response.body?.getReader()
  if (!reader) {
    const buf = new Uint8Array(await response.arrayBuffer())
    if (buf.byteLength > maxResponseBytes) {
      throw new Error('TURN broker response exceeded 64 KiB limit')
    }
    return decoder.decode(buf)
  }

  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value || value.byteLength === 0) continue
    total += value.byteLength
    if (total > maxResponseBytes) {
      void reader.cancel().catch(() => {})
      throw new Error('TURN broker response exceeded 64 KiB limit')
    }
    chunks.push(value)
  }

  if (chunks.length === 0) return ''
  if (chunks.length === 1) return decoder.decode(chunks[0]!)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return decoder.decode(merged)
}

function sanitizeIceServers(raw: unknown): RTCIceServer[] {
  if (!Array.isArray(raw)) return []
  const valid: RTCIceServer[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    const rawUrls = Array.isArray(entry.urls) ? entry.urls : [entry.urls]
    const urls: string[] = []
    for (const candidate of rawUrls) {
      if (typeof candidate !== 'string') continue
      const trimmed = candidate.trim()
      if (trimmed.length > 0 && trimmed.length <= maxIceUrlLength && iceUrlPattern.test(trimmed)) {
        urls.push(trimmed)
        if (urls.length >= maxUrlsPerServer) break
      }
    }
    if (urls.length === 0) continue

    const server: RTCIceServer = { urls: urls.length === 1 ? urls[0]! : urls }
    if (
      typeof entry.username === 'string' &&
      entry.username.length > 0 &&
      entry.username.length <= maxCredentialLength
    ) {
      server.username = entry.username
    }
    if (
      typeof entry.credential === 'string' &&
      entry.credential.length > 0 &&
      entry.credential.length <= maxCredentialLength
    ) {
      server.credential = entry.credential
    }
    valid.push(server)
    if (valid.length >= maxIceServers) break
  }
  return valid
}

/**
 * Fetch short-lived TURN credentials from an HTTPS broker (`POST` returning `{ iceServers }`),
 * such as Meshpost's reference Cloudflare Worker (`examples/turn-worker/worker.js`).
 */
export async function fetchTurnCredentials(
  url: string,
  options?: FetchTurnOptions
): Promise<RTCIceServer[]> {
  const validatedUrl = validateBrokerUrl(url)
  const token = validateAccessKey(options?.accessKey)
  const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > maxTimeoutMs) {
    throw new RangeError('Expected a safe integer timeoutMs between 0 and 2147483647')
  }

  const externalSignal = options?.signal
  if (externalSignal?.aborted) {
    throw externalSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  }

  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const onExternalAbort = () => {
    controller.abort(
      externalSignal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
    )
  }

  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new DOMException('TURN credential request timed out', 'TimeoutError'))
    }, timeoutMs)
  }

  const headers: Record<string, string> = {}
  if (token !== null) {
    headers.Authorization = `Bearer ${token}`
  }

  try {
    const response = await fetch(validatedUrl, {
      method: 'POST',
      headers,
      signal: controller.signal,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store'
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      if (response.status === 401) throw new Error('TURN access key rejected (401)')
      if (response.status === 403) throw new Error('TURN broker rejected this origin (403)')
      throw new Error(`TURN broker failed with HTTP ${response.status}`)
    }

    const rawText = await readBoundedText(response)
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      throw new Error('TURN broker returned invalid JSON')
    }

    const servers = sanitizeIceServers(
      parsed && typeof parsed === 'object' ? (parsed as { iceServers?: unknown }).iceServers : null
    )
    if (servers.length === 0) {
      throw new Error('TURN broker returned no valid ICE servers')
    }
    return servers
  } catch (error) {
    if (timedOut) {
      throw new DOMException('TURN credential request timed out', 'TimeoutError')
    }
    if (externalSignal?.aborted) {
      throw externalSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
    }
    throw error
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    externalSignal?.removeEventListener('abort', onExternalAbort)
  }
}
