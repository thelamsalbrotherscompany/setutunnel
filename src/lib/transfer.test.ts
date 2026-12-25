import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectOptions } from '../connection/orchestrator'
import { buildManifest } from '../protocol/manifest'
import type { ControlMessage } from '../protocol/messages'

/**
 * The receiver's consent gate (CLAUDE.md §4.7), driven as a hostile sender
 * would: the handshake is faked so the test can feed the controller arbitrary
 * decrypted frames, including ones an honest sender never emits.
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
}))

vi.mock('../connection/orchestrator', () => ({ connect: mocks.connect }))
vi.mock('../transport/webrtc', () => ({ createWebRtcConnector: () => ({}) }))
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

/** A sender whose peer has connected and is looking at the consent screen. */
async function connectedSender() {
  let options: ConnectOptions | undefined
  mocks.connect.mockImplementation(async (received: ConnectOptions) => {
    options = received
    return {
      sas: { number: '1234', emoji: [] },
      link: {
        sendControl: mocks.sendControl,
        sendFile: mocks.sendFile,
        drained: mocks.drained,
      },
      close: mocks.closeConnection,
    }
  })
  const controller = new TransferController('sender')
  await controller.startSend([new File([payload], 'a.bin')], 'code')
  const accept = () =>
    options?.events?.onReceive?.({
      kind: 'control',
      message: { type: 'accept', transferId: 'room' },
    })
  return { controller, accept }
}

/** A receiver that finished the handshake; `peer` plays the sender. */
async function connectedReceiver() {
  let options: ConnectOptions | undefined
  mocks.connect.mockImplementation(async (received: ConnectOptions) => {
    options = received
    return {
      sas: { number: '1234', emoji: [] },
      link: { sendControl: mocks.sendControl },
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
  return { controller, peer, disconnect }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.sendControl.mockResolvedValue(undefined)
  mocks.sendFile.mockResolvedValue(undefined)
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
  it('reports "complete" only once the buffered tail has left', async () => {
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
    await vi.waitFor(() => expect(controller.state.phase).toBe('complete'))
  })
})
