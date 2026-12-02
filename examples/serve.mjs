// Development-only static file server. No WebSocket, room directory or signaling endpoint.
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'

const file = new URL('../dist/playground.html', import.meta.url)
const server = createServer(async (req, res) => {
  if (req.url !== '/' || !['HEAD', 'GET'].includes(req.method)) {
    res.writeHead(404).end()
    return
  }
  try {
    const bytes = await readFile(file)
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(req.method === 'HEAD' ? undefined : bytes)
  } catch {
    res.writeHead(500).end('Run npm run demo first.')
  }
})
const port = Number(process.env.PORT ?? 4173)
server.listen(port, '127.0.0.1', () => {
  console.log('Meshpost playground: http://127.0.0.1:' + server.address().port)
})
