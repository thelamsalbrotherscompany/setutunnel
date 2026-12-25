/**
 * Self-hostable signaling server (CLAUDE.md §5) on Bun's native WebSockets — no
 * `ws` dependency. It runs the shared `RoomManager` from `src/signaling/`, so it
 * speaks the exact same wire protocol as the browser client and the primary
 * Cloudflare Worker will. Zero-knowledge by construction: it only routes control
 * and relays opaque encrypted envelopes; it never sees plaintext, key, or file.
 *
 * Run: `bun signaling/server.ts` (PORT env, default 8787). This file is a Bun
 * runtime entry — it is intentionally outside `src/` (the browser build) and is
 * verified by `signaling/smoke.ts` rather than the Vite/tsc pipeline.
 */
import {
  AbuseGuard,
  clientKey,
  forwardedAddress,
  type SocketGuard,
} from '../src/signaling/limits'
import {
  corsHeaders,
  originAllowed,
  originBlocked,
} from '../src/signaling/origin'
import {
  MAX_RELAY_PAYLOAD,
  parseClientMessage,
  RATE_LIMITED,
  type ServerMessage,
} from '../src/signaling/protocol'
import { RoomManager, type SignalingPeer } from '../src/signaling/rooms'
import { buildTurnPayload } from '../src/signaling/turn'

interface WsData {
  peer: SignalingPeer
  guard: SocketGuard
  hangUp: () => void // bound to this socket in `open`
}

const tooMany = (headers: Record<string, string> = {}) =>
  new Response('too many requests', { status: 429, headers })

export function startSignalingServer(port = 8787) {
  const manager = new RoomManager()
  const abuse = new AbuseGuard()
  let nextId = 1

  const server = Bun.serve<WsData>({
    port,
    async fetch(req, srv) {
      const url = new URL(req.url)
      const origin = req.headers.get('origin')
      const allowed = process.env.ALLOWED_ORIGINS
      // Behind a reverse proxy every request comes from the proxy, so the real
      // address must come from its header. Only trust that when told to: without
      // a proxy, clients could write anything there.
      const client = clientKey(
        process.env.TRUST_PROXY === '1'
          ? forwardedAddress(req.headers.get('x-forwarded-for'))
          : srv.requestIP(req)?.address,
      )
      if (url.pathname === '/health') {
        return new Response('ok', { headers: { 'content-type': 'text/plain' } })
      }
      // Ephemeral TURN credentials (§5) — enabled only when TURN_URLS +
      // TURN_SECRET are set. The secret stays server-side; the client gets a
      // short-lived credential. See src/signaling/turn.ts.
      if (url.pathname === '/turn') {
        if (originBlocked(origin, allowed)) {
          return new Response('origin not allowed', { status: 403 })
        }
        const cors = corsHeaders(origin, allowed)
        if (!abuse.allowTurn(client)) return tooMany(cors)
        const payload = await buildTurnPayload(
          {
            urls: process.env.TURN_URLS,
            secret: process.env.TURN_SECRET,
            ttlSeconds: process.env.TURN_TTL
              ? Number(process.env.TURN_TTL)
              : undefined,
          },
          Date.now() / 1000,
        )
        if (!payload) {
          return new Response('turn not configured', {
            status: 404,
            headers: cors,
          })
        }
        return Response.json(payload, { headers: cors })
      }
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return new Response(
          'setutunnel signaling — websocket upgrade required',
          { status: 426 },
        )
      }
      if (!originAllowed(origin, allowed)) {
        return new Response('origin not allowed', { status: 403 })
      }
      const guard = abuse.admit(client, () => data.hangUp())
      if (!guard) return tooMany()
      const data: WsData = {
        peer: { id: `p${nextId++}`, send: () => {} }, // bound in `open`
        guard,
        hangUp: () => {},
      }
      if (srv.upgrade(req, { data })) return undefined
      guard.closed()
      return new Response('websocket upgrade failed', { status: 400 })
    },
    websocket: {
      // Refuse oversized frames before they are buffered and parsed.
      maxPayloadLength: 2 * MAX_RELAY_PAYLOAD,
      // Seconds without a pong. A device that lost its network can't say goodbye,
      // and its room must be free again when it comes back to reconnect (§3).
      idleTimeout: 30,
      open(ws) {
        ws.data.peer.send = (message: ServerMessage) => {
          ws.send(JSON.stringify(message))
        }
        ws.data.hangUp = () => ws.close()
      },
      message(ws, raw) {
        const text = typeof raw === 'string' ? raw : raw.toString()
        const parsed = parseClientMessage(text)
        if (!ws.data.guard.allow(parsed)) {
          ws.data.peer.send(RATE_LIMITED)
          ws.close()
          return
        }
        if (!parsed) {
          ws.data.peer.send({
            type: 'error',
            code: 'bad-message',
            message: 'invalid signaling message',
          })
          return
        }
        manager.handle(ws.data.peer, parsed)
      },
      close(ws) {
        ws.data.guard.closed()
        manager.disconnect(ws.data.peer.id)
      },
    },
  })

  setInterval(() => {
    manager.gc()
    abuse.sweep()
  }, 60_000)
  return server
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 8787)
  const server = startSignalingServer(port)
  console.log(`setutunnel signaling listening on :${server.port}`)
}
