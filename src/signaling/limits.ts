import type { ClientMessage } from './protocol'

/**
 * Abuse limits shared by both signaling runtimes (CLAUDE.md §5). The relay is
 * open to anyone, so without these one bot could reserve every short code, burn
 * through people's pairings by guessing, drain the TURN quota, or simply hold
 * sockets open. No CAPTCHA and no third party: just per-client budgets that a
 * person never notices.
 *
 * Client addresses live in memory only, as rate-limit keys, and are forgotten
 * once a client goes quiet; they are never logged or stored (§4.5). A large
 * botnet still gets through per-address limits — that needs the host's own DDoS
 * protection in front.
 */

interface Budget {
  /** How many may be used at once. */
  burst: number
  /** How fast the budget comes back. */
  perMinute: number
}

export const LIMITS = {
  /** New sockets. A reconnecting device needs at most ~15 in two minutes. */
  sockets: { burst: 60, perMinute: 30 },
  /** `create`/`join` — each join could be a guess at someone's short code. */
  rooms: { burst: 30, perMinute: 12 },
  /** TURN credentials: relayed bandwidth is the one thing that costs money. */
  turn: { burst: 20, perMinute: 6 },
  /** Open sockets per client, generous for an office behind one address. */
  socketsPerClient: 30,
  socketsTotal: 5000,
  /** A handshake takes about three messages. */
  messagesPerSocket: 64,
  /** Close a socket that never enters a room… */
  idleMs: 30_000,
  /** …and any that outlives the 10-minute room TTL (§3). */
  lifetimeMs: 15 * 60_000,
} as const

/** Token bucket per key. Full buckets carry no information, so they're dropped. */
class RateLimiter {
  private readonly buckets = new Map<string, { left: number; at: number }>()
  private readonly budget: Budget
  private readonly now: () => number

  constructor(budget: Budget, now: () => number) {
    this.budget = budget
    this.now = now
  }

  private refilled(bucket: { left: number; at: number }): number {
    const gained = ((this.now() - bucket.at) / 60_000) * this.budget.perMinute
    return Math.min(this.budget.burst, bucket.left + gained)
  }

  take(key: string): boolean {
    const bucket = this.buckets.get(key)
    const left = bucket ? this.refilled(bucket) : this.budget.burst
    const allowed = left >= 1
    this.buckets.set(key, { left: allowed ? left - 1 : left, at: this.now() })
    return allowed
  }

  prune(): void {
    for (const [key, bucket] of this.buckets) {
      if (this.refilled(bucket) >= this.budget.burst) this.buckets.delete(key)
    }
  }
}

/** One admitted socket. */
export interface SocketGuard {
  /** Call for every incoming message (null ⇒ malformed). False ⇒ hang up. */
  allow(message: ClientMessage | null): boolean
  /** Call once when the socket closes. */
  closed(): void
}

export class AbuseGuard {
  private readonly now: () => number
  private readonly sockets: RateLimiter
  private readonly rooms: RateLimiter
  private readonly turn: RateLimiter
  private readonly perClient = new Map<string, number>()
  private readonly live = new Set<{
    openedAt: number
    entered: boolean
    hangUp: () => void
  }>()

  constructor(now: () => number = () => Date.now()) {
    this.now = now
    this.sockets = new RateLimiter(LIMITS.sockets, now)
    this.rooms = new RateLimiter(LIMITS.rooms, now)
    this.turn = new RateLimiter(LIMITS.turn, now)
  }

  /**
   * Admit a socket, or null to refuse it. `client` is from `clientKey`; null
   * (can't tell clients apart) skips the per-client limits, not the global ones.
   */
  admit(client: string | null, hangUp: () => void): SocketGuard | null {
    if (this.live.size >= LIMITS.socketsTotal) return null
    if (client !== null) {
      const open = this.perClient.get(client) ?? 0
      if (open >= LIMITS.socketsPerClient) return null
      if (!this.sockets.take(client)) return null
      this.perClient.set(client, open + 1)
    }
    const socket = { openedAt: this.now(), entered: false, hangUp }
    this.live.add(socket)
    let messages = 0

    return {
      allow: (message) => {
        messages += 1
        if (messages > LIMITS.messagesPerSocket) return false
        if (message?.type !== 'create' && message?.type !== 'join') return true
        socket.entered = true
        return client === null || this.rooms.take(client)
      },
      closed: () => {
        if (!this.live.delete(socket) || client === null) return
        const open = (this.perClient.get(client) ?? 1) - 1
        if (open > 0) this.perClient.set(client, open)
        else this.perClient.delete(client)
      },
    }
  }

  allowTurn(client: string | null): boolean {
    return client === null || this.turn.take(client)
  }

  /** Hang up on idle and overstaying sockets; forget quiet clients. */
  sweep(): void {
    for (const socket of this.live) {
      const age = this.now() - socket.openedAt
      const idle = !socket.entered && age > LIMITS.idleMs
      if (idle || age > LIMITS.lifetimeMs) socket.hangUp()
    }
    for (const limiter of [this.sockets, this.rooms, this.turn]) limiter.prune()
  }
}

const PRIVATE_V4 =
  /^(127[.]|10[.]|192[.]168[.]|169[.]254[.]|172[.](1[6-9]|2[0-9]|3[01])[.])/

/**
 * The key to limit a client by, or null if its address says nothing about who it
 * is. A loopback/private address is a reverse proxy, Docker's gateway or local
 * development — treating all of its users as one client would lock everyone out.
 */
export function clientKey(address: string | null | undefined): string | null {
  const ip =
    address
      ?.trim()
      .toLowerCase()
      .replace(/^::ffff:/, '') ?? ''
  if (ip === '') return null
  if (!ip.includes(':')) return PRIVATE_V4.test(ip) ? null : ip
  if (ip === '::1' || /^f[cde]/.test(ip)) return null
  // One IPv6 customer typically holds a whole /64, so limit by that.
  const [head = '', tail] = ip.split('::')
  const left = head.split(':').filter(Boolean)
  const right = tail?.split(':').filter(Boolean) ?? []
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length
  const groups = [
    ...left,
    ...Array<string>(Math.max(0, zeros)).fill('0'),
    ...right,
  ]
  return groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ''))
    .join(':')
}

/**
 * The client address as reported by our own reverse proxy: the *last* entry of
 * X-Forwarded-For. Earlier entries are whatever the client claimed.
 */
export function forwardedAddress(header: string | null): string | null {
  return header?.split(',').at(-1)?.trim() || null
}
