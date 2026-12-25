import { describe, expect, it, vi } from 'vitest'
import { AbuseGuard, clientKey, forwardedAddress, LIMITS } from './limits'

const BOT = '203.0.113.7'
const noop = () => {}
const create = { type: 'create', roomId: 'r' } as const
const join = { type: 'join', roomId: 'r' } as const

function clocked() {
  const clock = { ms: 0 }
  return { clock, guard: new AbuseGuard(() => clock.ms) }
}

describe('AbuseGuard', () => {
  it('caps how many sockets one client holds, without affecting others', () => {
    const { guard } = clocked()
    const open = Array.from({ length: LIMITS.socketsPerClient }, () =>
      guard.admit(BOT, noop),
    )
    expect(open.every(Boolean)).toBe(true)
    expect(guard.admit(BOT, noop)).toBeNull()
    expect(guard.admit('198.51.100.1', noop)).not.toBeNull()
    open[0]?.closed()
    open[0]?.closed() // reported twice must not free two places
    expect(guard.admit(BOT, noop)).not.toBeNull()
    expect(guard.admit(BOT, noop)).toBeNull()
  })

  it('caps how fast one client opens sockets, then recovers', () => {
    const { clock, guard } = clocked()
    const churn = () => {
      const socket = guard.admit(BOT, noop)
      socket?.closed()
      return socket !== null
    }
    for (let i = 0; i < LIMITS.sockets.burst; i++) expect(churn()).toBe(true)
    expect(churn()).toBe(false)
    clock.ms += 60_000
    for (let i = 0; i < LIMITS.sockets.perMinute; i++)
      expect(churn()).toBe(true)
    expect(churn()).toBe(false)
  })

  it('caps room attempts across sockets, so codes cannot be guessed fast', () => {
    const { guard } = clocked()
    let attempts = 0
    for (let i = 0; i < 3; i++) {
      const socket = guard.admit(BOT, noop)
      while (attempts < 1000 && socket?.allow(attempts % 2 ? join : create)) {
        attempts++
      }
    }
    expect(attempts).toBe(LIMITS.rooms.burst)
  })

  it('hangs up on a socket that floods, even with nonsense', () => {
    const { guard } = clocked()
    const socket = guard.admit(null, noop)
    for (let i = 0; i < LIMITS.messagesPerSocket; i++) {
      expect(socket?.allow(null)).toBe(true)
    }
    expect(socket?.allow(null)).toBe(false)
  })

  it('sweeps idle and overstaying sockets, but not a waiting sender', () => {
    const { clock, guard } = clocked()
    const idle = vi.fn()
    const waiting = vi.fn()
    guard.admit(BOT, idle)
    guard.admit(BOT, waiting)?.allow(create)
    clock.ms = 10 * 60_000 // the full room TTL
    guard.sweep()
    expect(idle).toHaveBeenCalled()
    expect(waiting).not.toHaveBeenCalled()
    clock.ms = LIMITS.lifetimeMs + 1
    guard.sweep()
    expect(waiting).toHaveBeenCalled()
  })

  it('caps TURN credentials per client', () => {
    const { guard } = clocked()
    for (let i = 0; i < LIMITS.turn.burst; i++) guard.allowTurn(BOT)
    expect(guard.allowTurn(BOT)).toBe(false)
    expect(guard.allowTurn('198.51.100.1')).toBe(true)
  })

  it('leaves clients it cannot tell apart to the global cap alone', () => {
    const { guard } = clocked()
    for (let i = 0; i < LIMITS.socketsTotal; i++) guard.admit(null, noop)
    expect(guard.admit(null, noop)).toBeNull()
  })

  it('gives a reconnecting device room to spare', () => {
    // Two devices behind one address retrying for the whole two minutes.
    const { clock, guard } = clocked()
    for (let pause = 2000; clock.ms < 120_000; clock.ms += pause) {
      for (let device = 0; device < 2; device++) {
        const socket = guard.admit(BOT, noop)
        expect(socket?.allow(join)).toBe(true)
        socket?.closed()
      }
      pause = Math.min(pause * 1.5, 10_000)
    }
  })
})

describe('clientKey', () => {
  it('uses the address, treating mapped IPv4 as IPv4', () => {
    expect(clientKey(BOT)).toBe(BOT)
    expect(clientKey(`::ffff:${BOT}`)).toBe(BOT)
  })

  it('groups IPv6 by /64, however it is written', () => {
    const key = clientKey('2001:db8:1:2:aaaa::1')
    expect(key).toBe('2001:db8:1:2')
    expect(clientKey('2001:0db8:0001:0002:ffff:0:0:9')).toBe(key)
    expect(clientKey('2001:db8::1')).toBe('2001:db8:0:0')
  })

  it.each([
    '127.0.0.1',
    '::1',
    '10.1.2.3',
    '172.17.0.1',
    '192.168.1.5',
    'fe80::1',
    'fd00::1',
    '',
    null,
  ])('cannot tell clients apart by %s', (address) => {
    expect(clientKey(address)).toBeNull()
  })

  it('does not mistake public addresses for private ones', () => {
    for (const ip of ['172.15.0.1', '172.32.0.1', '100.1.1.1', '11.0.0.1']) {
      expect(clientKey(ip)).toBe(ip)
    }
  })
})

describe('forwardedAddress', () => {
  it('trusts only the entry our own proxy appended', () => {
    expect(forwardedAddress(`1.1.1.1, 2.2.2.2, ${BOT}`)).toBe(BOT)
    expect(forwardedAddress(null)).toBeNull()
  })
})
