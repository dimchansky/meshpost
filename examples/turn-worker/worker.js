const encoder = new TextEncoder()
const cfKeyIdPattern = /^[a-zA-Z0-9_-]+$/
const meteredAppPattern = /^[a-z0-9-]+$/i
const coturnUrlPattern = /^(stuns?|turns?):[^\s]+$/i

function parseAllowedOrigins(raw) {
  if (typeof raw !== 'string') return []
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function jsonResponse(body, status, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    }
  })
}

async function sha256Bytes(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value))
  return new Uint8Array(digest)
}

async function constantTimeEqual(a, b) {
  const [hashA, hashB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)])
  return crypto.subtle.timingSafeEqual(hashA, hashB)
}

function clampTtl(raw) {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return 3600
  return Math.max(60, Math.min(86400, Math.round(parsed)))
}

async function fetchCloudflareTurn(env) {
  if (!cfKeyIdPattern.test(env.CF_TURN_KEY_ID)) {
    return { status: 500, error: 'Invalid CF_TURN_KEY_ID configuration' }
  }
  const ttl = clampTtl(env.TURN_TTL_SECONDS)
  const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${env.CF_TURN_KEY_ID}/credentials/generate-ice-servers`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ ttl }),
    signal: AbortSignal.timeout(5000)
  })
  if (!res.ok) {
    console.error('Cloudflare TURN upstream error', { status: res.status })
    return { status: 502, error: 'Upstream TURN provider error' }
  }
  const data = await res.json()
  const iceServers = Array.isArray(data?.iceServers)
    ? data.iceServers
    : data?.iceServers?.urls
      ? [data.iceServers]
      : []
  if (iceServers.length === 0) {
    console.error('Cloudflare TURN returned empty iceServers')
    return { status: 502, error: 'Upstream TURN provider error' }
  }
  return { status: 200, iceServers }
}

async function fetchMeteredTurn(env) {
  if (!meteredAppPattern.test(env.METERED_APP)) {
    return { status: 500, error: 'Invalid METERED_APP configuration' }
  }
  const url = `https://${env.METERED_APP}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(env.METERED_API_KEY)}`
  const res = await fetch(url, {
    method: 'GET',
    signal: AbortSignal.timeout(5000)
  })
  if (!res.ok) {
    console.error('Metered TURN upstream error', { status: res.status })
    return { status: 502, error: 'Upstream TURN provider error' }
  }
  const data = await res.json()
  const iceServers = Array.isArray(data) ? data : []
  if (iceServers.length === 0) {
    console.error('Metered TURN returned empty iceServers')
    return { status: 502, error: 'Upstream TURN provider error' }
  }
  return { status: 200, iceServers }
}

async function generateCoturnCredentials(env) {
  const urls = String(env.COTURN_URLS)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  if (urls.length === 0 || urls.length > 8 || urls.some((url) => !coturnUrlPattern.test(url))) {
    return { status: 500, error: 'Invalid COTURN_URLS configuration' }
  }
  const ttl = clampTtl(env.TURN_TTL_SECONDS)
  const expiry = Math.floor(Date.now() / 1000) + ttl
  const username = `${expiry}:${crypto.randomUUID().slice(0, 8)}`
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(env.COTURN_SECRET),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  )
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(username)))
  let binary = ''
  for (let i = 0; i < sig.length; i++) binary += String.fromCharCode(sig[i])
  const credential = btoa(binary)
  return {
    status: 200,
    iceServers: [{ urls, username, credential }]
  }
}

export default {
  async fetch(request, env) {
    const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS)
    if (allowedOrigins.length === 0) {
      return jsonResponse({ error: 'ALLOWED_ORIGINS is not configured' }, 500, {
        Vary: 'Origin'
      })
    }

    const origin = request.headers.get('Origin')
    if (!origin || !allowedOrigins.includes(origin)) {
      return jsonResponse({ error: 'Origin not allowed' }, 403, { Vary: 'Origin' })
    }

    const corsHeaders = {
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin'
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization',
          'Access-Control-Max-Age': '86400'
        }
      })
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed' }, 405, corsHeaders)
    }

    if (typeof env.ACCESS_KEY !== 'string' || env.ACCESS_KEY.length === 0) {
      return jsonResponse({ error: 'ACCESS_KEY is not configured' }, 500, corsHeaders)
    }

    const authHeader = request.headers.get('Authorization') || ''
    const match = /^Bearer\s+(.+)$/i.exec(authHeader)
    const token = match ? match[1].trim() : ''
    if (!token || !(await constantTimeEqual(token, env.ACCESS_KEY))) {
      return jsonResponse({ error: 'Invalid access key' }, 401, {
        ...corsHeaders,
        'WWW-Authenticate': 'Bearer'
      })
    }

    try {
      let result
      if (env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN) {
        result = await fetchCloudflareTurn(env)
      } else if (env.METERED_APP && env.METERED_API_KEY) {
        result = await fetchMeteredTurn(env)
      } else if (env.COTURN_URLS && env.COTURN_SECRET) {
        result = await generateCoturnCredentials(env)
      } else {
        return jsonResponse({ error: 'TURN provider is not configured' }, 500, corsHeaders)
      }

      if (result.status !== 200) {
        return jsonResponse({ error: result.error }, result.status, corsHeaders)
      }
      return jsonResponse({ iceServers: result.iceServers }, 200, corsHeaders)
    } catch (error) {
      console.error('TURN provider fetch failed', {
        name: error instanceof Error ? error.name : 'UnknownError'
      })
      return jsonResponse({ error: 'Upstream TURN provider error' }, 502, corsHeaders)
    }
  }
}
