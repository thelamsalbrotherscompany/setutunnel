/**
 * Headless end-to-end smoke test for the signaling server (no browser needed).
 * Starts the server in-process on a random port and drives two real WebSocket
 * clients through create → join → relay (both ways) → room-full → peer-left,
 * asserting the observable protocol. Run: `bun signaling/smoke.ts`.
 */
import { startSignalingServer } from './server'

const server = startSignalingServer(0)
const url = `ws://localhost:${server.port}`

type Json = Record<string, unknown>

function client() {
  const ws = new WebSocket(url)
  const queue: Json[] = []
  const waiters: Array<(v: Json) => void> = []
  ws.addEventListener('message', (event) => {
    const text =
      typeof event.data === 'string' ? event.data : String(event.data)
    const msg = JSON.parse(text) as Json
    const waiter = waiters.shift()
    if (waiter) waiter(msg)
    else queue.push(msg)
  })
  const opened = new Promise<void>((resolve) =>
    ws.addEventListener('open', () => resolve()),
  )
  return {
    opened,
    next(): Promise<Json> {
      const queued = queue.shift()
      if (queued) return Promise.resolve(queued)
      return new Promise((resolve) => waiters.push(resolve))
    },
    send(obj: unknown) {
      ws.send(JSON.stringify(obj))
    },
    close() {
      ws.close()
    },
  }
}

function assert(cond: boolean, message: string) {
  if (!cond) {
    console.error(`SMOKE FAIL: ${message}`)
    server.stop(true)
    process.exit(1)
  }
}

const a = client()
await a.opened
a.send({ type: 'create', roomId: 'room-1' })
assert((await a.next()).type === 'created', 'A receives created')

const b = client()
await b.opened
b.send({ type: 'join', roomId: 'room-1' })
assert((await b.next()).type === 'joined', 'B receives joined')
assert((await a.next()).type === 'peer-joined', 'A receives peer-joined')

a.send({ type: 'relay', payload: 'envelope-from-A' })
const toB = await b.next()
assert(
  toB.type === 'relay' && toB.payload === 'envelope-from-A',
  'B receives A envelope verbatim',
)

b.send({ type: 'relay', payload: 'envelope-from-B' })
const toA = await a.next()
assert(
  toA.type === 'relay' && toA.payload === 'envelope-from-B',
  'A receives B envelope verbatim',
)

const c = client()
await c.opened
c.send({ type: 'join', roomId: 'room-1' })
assert((await c.next()).type === 'error', 'third peer is rejected (1-to-1)')
c.close()

b.close()
assert((await a.next()).type === 'peer-left', 'A is told the peer left')

// With an allowlist set, a foreign origin must not get a socket (or TURN creds).
process.env.ALLOWED_ORIGINS = 'https://app.example'
function opens(origin: string): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { origin } })
    ws.addEventListener('open', () => {
      ws.close()
      resolve(true)
    })
    ws.addEventListener('error', () => resolve(false))
  })
}
assert(await opens('https://app.example'), 'allowed origin connects')
assert(!(await opens('https://evil.example')), 'foreign origin is refused')
const turn = await fetch(`http://localhost:${server.port}/turn`, {
  headers: { origin: 'https://evil.example' },
})
assert(turn.status === 403, 'foreign origin is refused TURN credentials')

// Bots: behind a trusted proxy, one address runs out and another is unaffected.
delete process.env.ALLOWED_ORIGINS
process.env.TRUST_PROXY = '1'
async function guess(ip: string, times: number): Promise<number> {
  let answered = 0
  while (answered < times) {
    const ws = new WebSocket(url, { headers: { 'x-forwarded-for': ip } })
    const last = await new Promise<string>((resolve) => {
      const join = () => ws.send(JSON.stringify({ type: 'join', roomId: 'x' }))
      ws.addEventListener('open', join)
      ws.addEventListener('close', () => resolve('closed'))
      ws.addEventListener('message', ({ data }) => {
        const { code } = JSON.parse(String(data)) as { code: string }
        if (code === 'rate-limited') return resolve(code)
        if (++answered >= times) return resolve('done')
        join()
      })
    })
    ws.close()
    if (last !== 'done') break
  }
  return answered
}
assert((await guess('203.0.113.7', 500)) === 30, 'a guessing bot is cut off')
assert((await guess('198.51.100.9', 5)) === 5, 'other people are unaffected')

console.log(
  'SMOKE OK — signaling create/join/relay/room-full/peer-left/origins/limits',
)
server.stop(true)
process.exit(0)
