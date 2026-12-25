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
vi.mock('./download', () => ({ downloadBlob: mocks.downloadBlob }))

import { TransferController } from './transfer'

const payload = new Uint8Array([1, 2, 3])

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
    async data(chunk = payload) {
      try {
        await sink.write(chunk)
        events?.onReceive?.({
          kind: 'data',
          bytesWritten: chunk.length,
          isFinal: true,
        } as never)
      } catch (error) {
        onReceiveError?.(error)
      }
    },
  }
  return { controller, peer }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.sendControl.mockResolvedValue(undefined)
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
