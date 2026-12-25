import type { ConnectRole } from '../connection/orchestrator'
import type {
  DuplexChannel,
  PeerConnector,
  SessionDescription,
} from '../connection/types'
import { asBufferSource } from '../crypto/bytes'

/**
 * WebRTC binding (CLAUDE.md §5, §6D): implements the `PeerConnector` /
 * `DuplexChannel` abstractions over a real `RTCPeerConnection` / `RTCDataChannel`.
 * This is the only browser-only piece of the transport — everything above it is
 * unit-tested against fakes; this is verified by the Playwright E2E.
 *
 * Non-trickle ICE: `offer`/`answer` wait for ICE gathering to complete so the
 * returned SDP already carries every candidate, which keeps the signaling
 * exchange to a single encrypted envelope each way (see the orchestrator).
 */

const DATA_CHANNEL_LABEL = 'setu'
/** How long one ICE restart may take to connect before it counts as failed. */
const RECONNECT_TIMEOUT_MS = 15_000

/** Public STUN by default; override for self-hosted STUN/TURN (short-lived creds). */
export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
]

export interface WebRtcConnectorOptions {
  iceServers?: RTCIceServer[]
  /**
   * Every connection-state change. 'disconnected' / 'failed' mean the *network*
   * dropped; a peer that hangs up closes the DataChannel instead, at once.
   */
  onStateChange?: (state: RTCPeerConnectionState) => void
}

function wrapChannel(dc: RTCDataChannel): DuplexChannel {
  dc.binaryType = 'arraybuffer'

  // Buffer any frames that arrive before a handler is attached, then flush.
  // (In practice the peer only sends after both handshakes finish, but a real
  // channel could deliver early — never drop a frame.)
  let handler: ((frame: Uint8Array) => void) | null = null
  const pending: Uint8Array[] = []
  dc.addEventListener('message', (event) => {
    const frame = toBytes(event.data)
    if (!frame) return
    if (handler) handler(frame)
    else pending.push(frame)
  })

  return {
    get readyState() {
      return dc.readyState
    },
    get bufferedAmount() {
      return dc.bufferedAmount
    },
    get bufferedAmountLowThreshold() {
      return dc.bufferedAmountLowThreshold
    },
    set bufferedAmountLowThreshold(value: number) {
      dc.bufferedAmountLowThreshold = value
    },
    send(data: Uint8Array) {
      dc.send(asBufferSource(data))
    },
    addEventListener(type, listener) {
      dc.addEventListener(type, listener)
    },
    removeEventListener(type, listener) {
      dc.removeEventListener(type, listener)
    },
    onMessage(next: (frame: Uint8Array) => void) {
      handler = next
      for (const frame of pending.splice(0)) next(frame)
    },
  }
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  return null // strings are not part of our wire protocol
}

function waitForOpen(dc: RTCDataChannel): Promise<DuplexChannel> {
  const channel = wrapChannel(dc)
  if (dc.readyState === 'open') return Promise.resolve(channel)
  return new Promise((resolve, reject) => {
    dc.addEventListener('open', () => resolve(channel))
    dc.addEventListener('error', () =>
      reject(new Error('webrtc: data channel error')),
    )
  })
}

/**
 * Resolves when the *next* ICE gathering finishes; call before
 * `setLocalDescription`. Don't check `iceGatheringState` instead: right after an
 * ICE restart it still reads 'complete' from last time, and the SDP would go out
 * with no candidates in it.
 */
function nextIceGathering(pc: RTCPeerConnection): Promise<void> {
  return new Promise((resolve) => {
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate) return // null marks the end
      pc.removeEventListener('icecandidate', onCandidate)
      resolve()
    }
    pc.addEventListener('icecandidate', onCandidate)
  })
}

function localSdp(pc: RTCPeerConnection): string {
  const sdp = pc.localDescription?.sdp
  if (!sdp) throw new Error('webrtc: missing local description')
  return sdp
}

export function createWebRtcConnector(
  role: ConnectRole,
  options: WebRtcConnectorOptions = {},
): PeerConnector {
  const pc = new RTCPeerConnection({
    iceServers: options.iceServers ?? DEFAULT_ICE_SERVERS,
  })

  pc.addEventListener('connectionstatechange', () =>
    options.onStateChange?.(pc.connectionState),
  )

  const channel: Promise<DuplexChannel> =
    role === 'A'
      ? waitForOpen(pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true }))
      : new Promise((resolve) => {
          pc.addEventListener('datachannel', (event) => {
            resolve(waitForOpen(event.channel))
          })
        })

  return {
    async offer(restart = false) {
      const gathered = nextIceGathering(pc)
      await pc.setLocalDescription(
        await pc.createOffer({ iceRestart: restart }),
      )
      await gathered
      return { type: 'offer', sdp: localSdp(pc) }
    },
    async answer(remote: SessionDescription) {
      await pc.setRemoteDescription({ type: 'offer', sdp: remote.sdp })
      const gathered = nextIceGathering(pc)
      await pc.setLocalDescription(await pc.createAnswer())
      await gathered
      return { type: 'answer', sdp: localSdp(pc) }
    },
    async accept(remote: SessionDescription) {
      await pc.setRemoteDescription({ type: 'answer', sdp: remote.sdp })
    },
    channel() {
      return channel
    },
    connected() {
      if (pc.connectionState === 'connected') return Promise.resolve()
      return new Promise((resolve, reject) => {
        const settle = (finish: () => void) => {
          clearTimeout(timer)
          pc.removeEventListener('connectionstatechange', check)
          finish()
        }
        const check = () => {
          if (pc.connectionState === 'connected') settle(resolve)
          else if (pc.connectionState === 'failed') {
            settle(() => reject(new Error('webrtc: could not reconnect')))
          }
        }
        const timer = setTimeout(
          () => settle(() => reject(new Error('webrtc: reconnect timed out'))),
          RECONNECT_TIMEOUT_MS,
        )
        pc.addEventListener('connectionstatechange', check)
      })
    },
    close() {
      pc.close()
    },
  }
}
