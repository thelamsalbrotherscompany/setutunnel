import { describe, expect, it } from 'vitest'
import { fromHex, utf8, utf8Decode } from '../crypto/bytes'
import type { DataChannelLike } from '../transport/channel'
import { MemorySink, MemorySource } from '../transport/memory'
import { connect } from './orchestrator'
import type {
  DuplexChannel,
  PeerConnector,
  SessionDescription,
  SignalingChannel,
} from './types'

const S = fromHex(
  '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
)

/**
 * Two cross-wired signaling channels that model the real server: A creates,
 * B joins (which notifies A), and each side's relays reach the other.
 */
function makeSignalingPair(): { a: SignalingChannel; b: SignalingChannel } {
  let markCreated: () => void = () => {}
  const created = new Promise<void>((resolve) => {
    markCreated = resolve
  })
  const a: SignalingChannel = {
    async create() {
      markCreated()
    },
    async join() {
      throw new Error('A is the creator')
    },
    sendRelay(payload) {
      queueMicrotask(() => b.onRelay?.(payload))
    },
  }
  const b: SignalingChannel = {
    async create() {
      throw new Error('B is the joiner')
    },
    async join() {
      await created
      queueMicrotask(() => a.onPeerJoined?.())
    },
    sendRelay(payload) {
      queueMicrotask(() => a.onRelay?.(payload))
    },
  }
  return { a, b }
}

/** A pair of DataChannels wired to each other (delivery is synchronous so the
 *  test can await `whenIdle` deterministically). */
class PairedChannel implements DuplexChannel {
  readyState: DataChannelLike['readyState'] = 'open'
  bufferedAmount = 0
  bufferedAmountLowThreshold = 0
  peer: PairedChannel | null = null
  handler: ((frame: Uint8Array) => void) | null = null
  send(frame: Uint8Array): void {
    this.peer?.handler?.(frame.slice())
  }
  onMessage(handler: (frame: Uint8Array) => void): void {
    this.handler = handler
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

function makeConnectorPair(): {
  a: PeerConnector
  b: PeerConnector
  restarts: boolean[]
} {
  const chA = new PairedChannel()
  const chB = new PairedChannel()
  chA.peer = chB
  chB.peer = chA
  const offer: SessionDescription = { type: 'offer', sdp: 'A-offer' }
  const answer: SessionDescription = { type: 'answer', sdp: 'B-answer' }
  const restarts: boolean[] = []
  const a: PeerConnector = {
    async offer(restart = false) {
      restarts.push(restart)
      return offer
    },
    async connected() {},
    async answer() {
      throw new Error('A is the offerer')
    },
    async accept() {},
    async channel() {
      return chA
    },
    close() {},
  }
  const b: PeerConnector = {
    async connected() {},
    async offer() {
      throw new Error('B is the answerer')
    },
    async answer() {
      return answer
    },
    async accept() {
      throw new Error('B does not accept')
    },
    async channel() {
      return chB
    },
    close() {},
  }
  return { a, b, restarts }
}

describe('connect() — full handshake over fakes with real crypto', () => {
  it('both peers derive the same SAS and transfer files both ways', async () => {
    const { a: sigA, b: sigB } = makeSignalingPair()
    const { a: connA, b: connB } = makeConnectorPair()
    const sinkA = new MemorySink()
    const sinkB = new MemorySink()
    const roomId = 'room-1'

    const [peerA, peerB] = await Promise.all([
      connect({
        role: 'A',
        roomId,
        pairingSecret: S,
        signaling: sigA,
        connector: connA,
        sink: sinkA,
      }),
      connect({
        role: 'B',
        roomId,
        pairingSecret: S,
        signaling: sigB,
        connector: connB,
        sink: sinkB,
      }),
    ])

    // The SAS matches on both ends — the MITM check (§4.3).
    expect(peerA.sas.number).toBe(peerB.sas.number)
    expect(peerA.sas.emoji).toEqual(peerB.sas.emoji)

    // A → B.
    await peerA.link.sendFile(new MemorySource(utf8('file from A')))
    await peerB.link.whenIdle()
    expect(utf8Decode(sinkB.bytes())).toBe('file from A')

    // B → A, on the same connection.
    await peerB.link.sendFile(new MemorySource(utf8('file from B')))
    await peerA.link.whenIdle()
    expect(utf8Decode(sinkA.bytes())).toBe('file from B')
  })

  it('short-code (SPAKE2) mode: the same code derives the same SAS and transfers', async () => {
    const { a: sigA, b: sigB } = makeSignalingPair()
    const { a: connA, b: connB } = makeConnectorPair()
    const sinkA = new MemorySink()
    const sinkB = new MemorySink()
    const roomId = 'room-code'
    const code = '7-otter-anvil'

    const [peerA, peerB] = await Promise.all([
      connect({
        role: 'A',
        roomId,
        pakeCode: code,
        signaling: sigA,
        connector: connA,
        sink: sinkA,
      }),
      connect({
        role: 'B',
        roomId,
        pakeCode: code,
        signaling: sigB,
        connector: connB,
        sink: sinkB,
      }),
    ])

    expect(peerA.sas.number).toBe(peerB.sas.number)
    expect(peerA.sas.emoji).toEqual(peerB.sas.emoji)

    await peerA.link.sendFile(new MemorySource(utf8('hi from A')))
    await peerB.link.whenIdle()
    expect(utf8Decode(sinkB.bytes())).toBe('hi from A')
  })

  it('short-code mode rejects a mismatched code (fails closed at the envelope)', async () => {
    const { a: sigA, b: sigB } = makeSignalingPair()
    const { a: connA, b: connB } = makeConnectorPair()
    const attempt = Promise.all([
      connect({
        role: 'A',
        roomId: 'room-code',
        pakeCode: 'right-code',
        signaling: sigA,
        connector: connA,
        sink: new MemorySink(),
      }),
      connect({
        role: 'B',
        roomId: 'room-code',
        pakeCode: 'wrong-code',
        signaling: sigB,
        connector: connB,
        sink: new MemorySink(),
      }),
    ])
    await expect(attempt).rejects.toThrow()
  })

  it('rejects when the two peers use different pairing secrets', async () => {
    const { a: sigA, b: sigB } = makeSignalingPair()
    const { a: connA, b: connB } = makeConnectorPair()
    const wrong = fromHex('ff'.repeat(32))

    // B cannot decrypt A's envelope (wrong S), so the handshake fails. Both are
    // driven concurrently; Promise.all rejects as soon as B throws. (A is left
    // awaiting an answer that never comes — a real handshake would time out;
    // here we only assert the mismatch is caught.)
    const attempt = Promise.all([
      connect({
        role: 'A',
        roomId: 'room-1',
        pairingSecret: S,
        signaling: sigA,
        connector: connA,
        sink: new MemorySink(),
      }),
      connect({
        role: 'B',
        roomId: 'room-1',
        pairingSecret: wrong,
        signaling: sigB,
        connector: connB,
        sink: new MemorySink(),
      }),
    ])
    await expect(attempt).rejects.toThrow()
  })

  it('announces the room only once the server has reserved it', async () => {
    const { a: signaling } = makeSignalingPair()
    const { a: connector } = makeConnectorPair()
    let reserve: () => void = () => {}
    signaling.create = () =>
      new Promise((resolve) => {
        reserve = resolve
      })
    let announced = false
    const attempt = connect({
      role: 'A',
      roomId: 'room-1',
      pairingSecret: S,
      signaling,
      connector,
      sink: new MemorySink(),
      onRoomCreated: () => {
        announced = true
      },
    })
    await Promise.resolve()
    expect(announced).toBe(false)
    reserve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(announced).toBe(true)
    signaling.onClose?.()
    await expect(attempt).rejects.toThrow()
  })

  describe('reconnect', () => {
    async function connectedPair() {
      const signaling = makeSignalingPair()
      const connectors = makeConnectorPair()
      const sink = new MemorySink()
      const base = { roomId: 'room-1', pairingSecret: S }
      const [a, b] = await Promise.all([
        connect({
          ...base,
          role: 'A',
          signaling: signaling.a,
          connector: connectors.a,
          sink: new MemorySink(),
        }),
        connect({
          ...base,
          role: 'B',
          signaling: signaling.b,
          connector: connectors.b,
          sink,
        }),
      ])
      return { a, b, sink, restarts: connectors.restarts }
    }
    /** A signaling pair that records which room each side asked for. */
    function recordRooms() {
      const pair = makeSignalingPair()
      const rooms: string[] = []
      const { create } = pair.a
      const { join } = pair.b
      pair.a.create = (room) => {
        rooms.push(room)
        return create(room)
      }
      pair.b.join = (room) => {
        rooms.push(room)
        return join(room)
      }
      return { ...pair, rooms }
    }

    it('meets in a private room and carries the same session on', async () => {
      const { a, b, sink, restarts } = await connectedPair()
      await a.link.sendFile(new MemorySource(utf8('before ')))
      const signaling = recordRooms()
      await Promise.all([a.reconnect(signaling.a), b.reconnect(signaling.b)])
      await a.link.sendFile(new MemorySource(utf8('after')))
      await b.link.whenIdle()

      expect(utf8Decode(sink.bytes())).toBe('before after')
      expect(restarts).toEqual([false, true])
      const [roomA, roomB] = signaling.rooms
      expect(roomA).toBe(roomB)
      expect(roomA).not.toBe('room-1') // a nameplate may be someone else's now
    })

    it('uses a different room for every session', async () => {
      const seen = new Set<string>()
      for (let i = 0; i < 2; i++) {
        const { a, b } = await connectedPair()
        const signaling = recordRooms()
        await Promise.all([a.reconnect(signaling.a), b.reconnect(signaling.b)])
        for (const room of signaling.rooms) seen.add(room)
      }
      expect(seen.size).toBe(2)
    })

    it('refuses a peer from another session, even one that knows S', async () => {
      const ours = await connectedPair()
      const theirs = await connectedPair()
      const signaling = makeSignalingPair()
      const attempt = Promise.all([
        ours.a.reconnect(signaling.a),
        theirs.b.reconnect(signaling.b),
      ])
      await expect(attempt).rejects.toThrow()
    })
  })

  describe('signaling lost mid-handshake', () => {
    function startSender(pakeCode?: string) {
      const { a: signaling } = makeSignalingPair()
      const { a: connector } = makeConnectorPair()
      const attempt = connect({
        role: 'A',
        roomId: 'room-1',
        ...(pakeCode ? { pakeCode } : { pairingSecret: S }),
        signaling,
        connector,
        sink: new MemorySink(),
      })
      return { signaling, attempt }
    }

    it('rejects when the room expires before anyone joins', async () => {
      const { signaling, attempt } = startSender()
      signaling.onError?.('room-not-found', 'room expired')
      await expect(attempt).rejects.toThrow(/room expired/)
    })

    it('rejects when the signaling socket drops while waiting', async () => {
      const { signaling, attempt } = startSender()
      signaling.onClose?.()
      await expect(attempt).rejects.toThrow(/signaling/)
    })

    // What the sender sees when the receiver mistyped the code: B fails closed
    // on the envelope and hangs up instead of answering.
    it.each([undefined, '7-otter-anvil'])(
      'rejects when the peer leaves without answering (code: %s)',
      async (pakeCode) => {
        const { signaling, attempt } = startSender(pakeCode)
        signaling.onPeerJoined?.()
        signaling.onPeerLeft?.()
        await expect(attempt).rejects.toThrow(/other device/)
      },
    )
  })
})
