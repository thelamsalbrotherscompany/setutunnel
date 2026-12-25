import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectOptions } from '../connection/orchestrator'
import { buildManifest } from '../protocol/manifest'
import type { ControlMessage } from '../protocol/messages'
import { SignalingError } from '../signaling/protocol'

/**
 * The controller with a faked handshake, so a test can play the other peer and
 * feed it arbitrary decrypted frames — including ones an honest peer never sends
 * (CLAUDE.md §4.7).
 */

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  downloadBlob: vi.fn(),
  closeConnection: vi.fn(),
  sendControl: vi.fn(),
  sendFile: vi.fn(),
  drained: vi.fn(),
  openStreamSink: vi.fn(),
  canStream: false,
  reconnect: vi.fn(),
  network: (_state: RTCPeerConnectionState) => {},
}))

vi.mock('../connection/orchestrator', () => ({ connect: mocks.connect }))
vi.mock('../transport/webrtc', () => ({
  createWebRtcConnector: (
    _role: string,
    options: { onStateChange: typeof mocks.network },
  ) => {
    mocks.network = options.onStateChange
    return {}
  },
}))
vi.mock('../signaling/client', () => ({
  SignalingClient: class {
    async connect() {}
    close() {}
  },
}))
vi.mock('./config', () => ({ SIGNALING_URL: 'ws://test' }))
vi.mock('./ice', () => ({ loadIceServers: async () => [] }))
vi.mock('./file-sink', async (original) => ({
  ...(await original<typeof import('./file-sink')>()),
  streamToDiskAvailable: () => mocks.canStream,
  streamThreshold: () => 0,
  openStreamSink: mocks.openStreamSink,
}))
vi.mock('./download', () => ({ downloadBlob: mocks.downloadBlob }))

import { TransferController } from './transfer'

const payload = new Uint8Array([1, 2, 3])

/** A link whose channel the test can close, as the other peer hanging up. */
function fakeLink() {
  let hangUp: () => void = () => {}
  const closed = new Promise<void>((resolve) => {
    hangUp = resolve
  })
  const link = {
    sendControl: mocks.sendControl,
    sendFile: mocks.sendFile,
    drained: mocks.drained,
    closed: () => closed,
    whenIdle: async () => {},
    open: true,
  }
  return { link, hangUp }
}

/** A sender whose peer has connected and is looking at the consent screen. */
async function connectedSender() {
  const { link, hangUp } = fakeLink()
  let options: ConnectOptions | undefined
  mocks.connect.mockImplementation(async (received: ConnectOptions) => {
    options = received
    return {
      sas: { number: '1234', emoji: [] },
      link,
      reconnect: mocks.reconnect,
      close: mocks.closeConnection,
    }
  })
  const controller = new TransferController('sender')
  await controller.startSend([new File([payload], 'a.bin')], 'code')
  const reply = (type: 'accept' | 'received' | 'reject') =>
    options?.events?.onReceive?.({
      kind: 'control',
      message: { type, transferId: 'room' },
    })
  return { controller, accept: () => reply('accept'), reply, hangUp }
}

/** A receiver that finished the handshake; `peer` plays the sender. */
async function connectedReceiver() {
  const { link, hangUp } = fakeLink()
  let options: ConnectOptions | undefined
  mocks.connect.mockImplementation(async (received: ConnectOptions) => {
    options = received
    return {
      sas: { number: '1234', emoji: [] },
      link,
      reconnect: mocks.reconnect,
      close: mocks.closeConnection,
    }
  })
  const controller = new TransferController('receiver')
  await controller.startReceive({
    roomId: 'room',
    secret: new Uint8Array(32),
  })
  const { sink, events, onReceiveError } = options as ConnectOptions

  const peer = {
    control(message: ControlMessage) {
      events?.onReceive?.({ kind: 'control', message })
    },
    manifest() {
      peer.control(
        buildManifest('room', [
          { path: 'a.bin', size: payload.length, type: '' },
        ]),
      )
      expect(controller.state.phase).toBe('consent')
    },
    /** One final data frame, routed the way `TransportLink` does. */
    async data(chunk = payload, isFinal = true) {
      try {
        await sink.write(chunk)
        events?.onReceive?.({
          kind: 'data',
          bytesWritten: chunk.length,
          isFinal,
        } as never)
      } catch (error) {
        onReceiveError?.(error)
      }
    },
  }
  const disconnect = () => onReceiveError?.(new Error('dropped'))
  return { controller, peer, disconnect, hangUp }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.sendControl.mockResolvedValue(undefined)
  mocks.sendFile.mockResolvedValue(undefined)
  mocks.drained.mockResolvedValue(undefined)
  mocks.reconnect.mockReset().mockResolvedValue(undefined)
  mocks.canStream = false
})

describe('receiver consent gate', () => {
  it('saves the file once the user has accepted', async () => {
    const { controller, peer } = await connectedReceiver()
    peer.manifest()
    controller.accept()
    await vi.waitFor(() => expect(mocks.sendControl).toHaveBeenCalled())
    await peer.data()
    expect(controller.state.phase).toBe('complete')
    expect(mocks.downloadBlob).toHaveBeenCalledOnce()
  })

  it('fails closed on data sent before the user accepts', async () => {
    const { controller, peer } = await connectedReceiver()
    peer.manifest()
    await peer.data()
    expect(mocks.downloadBlob).not.toHaveBeenCalled()
    expect(controller.state.phase).toBe('error')
    expect(mocks.closeConnection).toHaveBeenCalled()
  })

  it('fails closed as soon as a file outgrows its announced size', async () => {
    const { controller, peer } = await connectedReceiver()
    peer.manifest()
    controller.accept()
    await vi.waitFor(() => expect(mocks.sendControl).toHaveBeenCalled())
    // Never marked final: waiting for the end would buffer without limit.
    await peer.data(new Uint8Array(payload.length + 1), false)
    expect(controller.state.phase).toBe('error')
    expect(mocks.closeConnection).toHaveBeenCalled()
  })

  it('discards the disk file if the peer drops while it is being chosen', async () => {
    mocks.canStream = true
    let choose: (sink: unknown) => void = () => {}
    mocks.openStreamSink.mockReturnValue(
      new Promise((resolve) => {
        choose = resolve
      }),
    )
    const sink = { write: vi.fn(), close: vi.fn(), abort: vi.fn() }
    sink.abort.mockResolvedValue(undefined)

    const { controller, peer, disconnect } = await connectedReceiver()
    peer.manifest()
    controller.accept()
    disconnect()
    choose(sink)
    await vi.waitFor(() => expect(sink.abort).toHaveBeenCalled())
    expect(mocks.sendControl).not.toHaveBeenCalled()
  })

  it('fails closed on data sent after the user declines', async () => {
    const { controller, peer } = await connectedReceiver()
    peer.manifest()
    controller.decline()
    await peer.data()
    expect(mocks.downloadBlob).not.toHaveBeenCalled()
    expect(mocks.closeConnection).toHaveBeenCalled()
  })
})

describe('decline', () => {
  it('delivers the reject before closing the connection', async () => {
    vi.useFakeTimers()
    try {
      const { controller, peer } = await connectedReceiver()
      peer.manifest()
      controller.decline()
      expect(controller.state.phase).toBe('declined')
      expect(mocks.sendControl).toHaveBeenCalledWith({
        type: 'reject',
        transferId: 'room',
      })
      expect(mocks.closeConnection).not.toHaveBeenCalled()
      await vi.runAllTimersAsync()
      expect(mocks.closeConnection).toHaveBeenCalled()
      expect(controller.state.phase).toBe('declined')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('sender completion', () => {
  it('keeps "transferring" until the buffered tail has left', async () => {
    let drain: () => void = () => {}
    mocks.drained.mockReturnValue(
      new Promise<void>((resolve) => {
        drain = resolve
      }),
    )
    const { controller, accept } = await connectedSender()
    accept()
    await vi.waitFor(() => expect(mocks.sendFile).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(controller.state.phase).toBe('transferring')
    drain()
    await vi.waitFor(() => expect(controller.state.phase).toBe('confirming'))
  })

  it('is confirmed, and hangs up, once the receiver says it saved', async () => {
    const { controller, accept, reply } = await connectedSender()
    accept()
    await vi.waitFor(() => expect(controller.state.phase).toBe('confirming'))
    expect(mocks.closeConnection).not.toHaveBeenCalled()
    reply('received')
    await vi.waitFor(() => expect(controller.state.phase).toBe('complete'))
    expect(controller.state.confirmed).toBe(true)
    expect(mocks.closeConnection).toHaveBeenCalled()
  })

  it('does not claim delivery if the receiver hangs up without saying so', async () => {
    const { controller, accept, hangUp } = await connectedSender()
    accept()
    await vi.waitFor(() => expect(controller.state.phase).toBe('confirming'))
    hangUp()
    await vi.waitFor(() => expect(controller.state.phase).toBe('complete'))
    expect(controller.state.confirmed).toBe(false)
  })
})

describe('receiver confirmation', () => {
  const received = { type: 'received', transferId: 'room' }

  it('confirms only after the file is flushed to disk', async () => {
    mocks.canStream = true
    let flush: () => void = () => {}
    const sink = {
      write: vi.fn().mockResolvedValue(undefined),
      close: () =>
        new Promise<void>((resolve) => {
          flush = resolve
        }),
      abort: vi.fn().mockResolvedValue(undefined),
    }
    mocks.openStreamSink.mockResolvedValue(sink)
    const { controller, peer } = await connectedReceiver()
    peer.manifest()
    controller.accept()
    await vi.waitFor(() => expect(mocks.sendControl).toHaveBeenCalled())
    await peer.data()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mocks.sendControl).not.toHaveBeenCalledWith(received)
    flush()
    await vi.waitFor(() =>
      expect(mocks.sendControl).toHaveBeenCalledWith(received),
    )
    expect(controller.state.phase).toBe('complete')
  })

  it('never confirms a file that arrived short', async () => {
    const { controller, peer } = await connectedReceiver()
    peer.manifest()
    controller.accept()
    await vi.waitFor(() => expect(mocks.sendControl).toHaveBeenCalled())
    await peer.data(new Uint8Array(payload.length - 1))
    expect(controller.state.phase).toBe('error')
    expect(mocks.sendControl).not.toHaveBeenCalledWith(received)
  })

  it('refuses extra data after completion without undoing it', async () => {
    const { controller, peer } = await connectedReceiver()
    peer.manifest()
    controller.accept()
    await vi.waitFor(() => expect(mocks.sendControl).toHaveBeenCalled())
    await peer.data()
    await peer.data()
    expect(controller.state.phase).toBe('complete')
    expect(mocks.downloadBlob).toHaveBeenCalledOnce()
    expect(mocks.closeConnection).toHaveBeenCalled()
  })
})

describe('short-code clashes', () => {
  const taken = new SignalingError('room-exists', 'room already exists')
  const file = new File([payload], 'a.bin')

  it('draws a new code when one is taken, showing only the reserved one', async () => {
    const tried: (string | undefined)[] = []
    mocks.connect.mockImplementation((options: ConnectOptions) => {
      tried.push(options.pakeCode)
      if (tried.length < 3) return Promise.reject(taken)
      options.onRoomCreated?.()
      return new Promise(() => {})
    })
    const controller = new TransferController('sender')
    const shown = new Set<string>()
    controller.subscribe(({ code }) => {
      if (code) shown.add(code)
    })
    void controller.startSend([file], 'code')
    await vi.waitFor(() => expect(controller.state.phase).toBe('waiting'))
    expect(tried).toHaveLength(3)
    expect([...shown]).toEqual([controller.state.code])
    expect(controller.state.code).toContain(tried[2])
  })

  it('gives up with advice when every code is taken', async () => {
    mocks.connect.mockRejectedValue(taken)
    const controller = new TransferController('sender')
    await controller.startSend([file], 'code')
    expect(controller.state.phase).toBe('error')
    expect(controller.state.error).toMatch(/busy/)
    expect(mocks.connect.mock.calls).toHaveLength(10)
    expect(controller.state.code).toBeNull()
  })

  it('does not retry other failures', async () => {
    mocks.connect.mockRejectedValue(new Error('offline'))
    const controller = new TransferController('sender')
    await controller.startSend([file], 'code')
    expect(controller.state.error).toBe('offline')
    expect(mocks.connect).toHaveBeenCalledOnce()
  })
})

describe('network drops', () => {
  it('repairs the connection without disturbing the phase', async () => {
    const { controller, peer } = await connectedReceiver()
    peer.manifest()
    let repaired: () => void = () => {}
    mocks.reconnect.mockReturnValue(
      new Promise<void>((resolve) => {
        repaired = resolve
      }),
    )
    mocks.network('disconnected')
    mocks.network('failed') // the same drop, reported again
    expect(controller.state.reconnecting).toBe(true)
    expect(controller.state.phase).toBe('consent')
    await vi.waitFor(() => expect(mocks.reconnect).toHaveBeenCalled())
    repaired()
    await vi.waitFor(() => expect(controller.state.reconnecting).toBe(false))
    expect(mocks.reconnect).toHaveBeenCalledOnce()
    expect(controller.state.phase).toBe('consent')
  })

  it('stands down if the network comes back by itself', async () => {
    const { controller } = await connectedReceiver()
    mocks.reconnect.mockReturnValue(new Promise(() => {}))
    mocks.network('disconnected')
    mocks.network('connected')
    expect(controller.state.reconnecting).toBe(false)
  })

  it('retries, then gives up after two minutes', async () => {
    vi.useFakeTimers()
    try {
      const { controller, peer } = await connectedReceiver()
      peer.manifest()
      mocks.reconnect.mockRejectedValue(new Error('room-not-found'))
      mocks.network('failed')
      await vi.advanceTimersByTimeAsync(110_000)
      expect(controller.state.phase).toBe('consent')
      expect(mocks.reconnect.mock.calls.length).toBeGreaterThan(10)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(controller.state.phase).toBe('error')
      expect(controller.state.reconnecting).toBe(false)
      expect(mocks.closeConnection).toHaveBeenCalled()

      const attempts = mocks.reconnect.mock.calls.length
      await vi.advanceTimersByTimeAsync(60_000)
      expect(mocks.reconnect.mock.calls.length).toBe(attempts)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not wait for a peer that hung up on purpose', async () => {
    const { controller, peer, hangUp } = await connectedReceiver()
    peer.manifest()
    hangUp()
    await vi.waitFor(() => expect(controller.state.phase).toBe('error'))
    expect(mocks.reconnect).not.toHaveBeenCalled()
  })

  it('finishes saving a complete file even if the sender leaves', async () => {
    mocks.canStream = true
    let flush: () => void = () => {}
    const sink = {
      write: vi.fn().mockResolvedValue(undefined),
      close: () =>
        new Promise<void>((resolve) => {
          flush = resolve
        }),
      abort: vi.fn().mockResolvedValue(undefined),
    }
    mocks.openStreamSink.mockResolvedValue(sink)
    const { controller, peer, hangUp } = await connectedReceiver()
    peer.manifest()
    controller.accept()
    await vi.waitFor(() => expect(mocks.sendControl).toHaveBeenCalled())
    await peer.data()
    hangUp()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sink.abort).not.toHaveBeenCalled()
    flush()
    await vi.waitFor(() => expect(controller.state.phase).toBe('complete'))
  })
})
