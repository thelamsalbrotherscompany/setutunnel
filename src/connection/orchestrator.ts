import { sha256 } from '@noble/hashes/sha2.js'
import {
  concatBytes,
  fromBase64,
  toBase64,
  toHex,
  utf8,
  zeroize,
} from '../crypto/bytes'
import {
  decryptEnvelope,
  deriveEnvelopeKey,
  encryptEnvelope,
} from '../crypto/envelope'
import { computeSharedSecret, generateKeyPair } from '../crypto/keypair'
import type { Sas } from '../crypto/sas'
import { deriveSession, type Session } from '../crypto/session'
import { finishSpake2, startSpake2 } from '../crypto/spake2'
import { SignalingError } from '../signaling/protocol'
import { TransportLink, type TransportLinkEvents } from '../transport/link'
import type { ChunkSink } from '../transport/receiver'
import { decodeHandshake, encodeHandshake } from './handshake'
import type {
  PeerConnector,
  SessionDescription,
  SignalingChannel,
} from './types'

/**
 * Ordered queue over the signaling relay: the peer may send several messages in
 * sequence (in short-code mode, the SPAKE2 message *then* the encrypted
 * envelope). `next()` yields them in arrival order, buffering any that arrive
 * before they're awaited.
 */
function relayQueue(signaling: SignalingChannel): Relay {
  const buffered: string[] = []
  const waiters: ((payload: string) => void)[] = []
  signaling.onRelay = (payload) => {
    const waiter = waiters.shift()
    if (waiter) waiter(payload)
    else buffered.push(payload)
  }
  return {
    next(): Promise<string> {
      const ready = buffered.shift()
      if (ready !== undefined) return Promise.resolve(ready)
      return new Promise((resolve) => waiters.push(resolve))
    },
  }
}

/**
 * Rejects if signaling breaks while the handshake still depends on it: the peer
 * leaves (e.g. it failed closed on a mistyped code), the room expires, or the
 * socket drops. Raced against every wait for the peer, which would otherwise
 * never settle. Once the last envelope is in, the peer hanging up is normal (§3)
 * and nothing awaits this any more.
 */
function signalingLoss(signaling: SignalingChannel): Promise<never> {
  const lost = new Promise<never>((_, reject) => {
    signaling.onPeerLeft = () =>
      reject(new Error('the other device left before the connection was made'))
    signaling.onError = (code, message) =>
      reject(new SignalingError(code, message))
    signaling.onClose = () => reject(new Error('signaling: connection lost'))
  })
  lost.catch(() => {}) // may reject when no one is waiting; that's fine
  return lost
}

/**
 * Connection orchestrator (CLAUDE.md §3). Ties the pieces together into one
 * handshake, ending with a ready `TransportLink`:
 *
 *   1. derive the envelope key from S (server never sees it)
 *   2. A creates the room / B joins; A waits for B
 *   3. non-trickle ICE: A offers, B answers; each side wraps its SDP + X25519
 *      pubkey in an encrypted envelope and relays it (opaque to the server)
 *   4. K_dh = X25519(mine, theirs) → `deriveSession` → keys + SAS
 *   5. DataChannel opens → wrap in a `TransportLink`, route incoming frames
 *
 * The pairing secret S authenticates the whole exchange, so a hostile server
 * cannot MITM undetected; the SAS lets humans confirm it (§4.2).
 */

export type ConnectRole = 'A' | 'B'

export interface ConnectOptions {
  role: ConnectRole
  roomId: string
  /**
   * Pairing secret S from the link hash fragment (Link/QR mode). Provide this
   * OR `pakeCode` (short-code mode) — exactly one.
   */
  pairingSecret?: Uint8Array
  /**
   * Short-code (SPAKE2) mode: the shared human code. S is derived from it via a
   * PAKE round before the envelope exchange, so no guessable value hits the wire
   * (§4.3). Provide this OR `pairingSecret`.
   */
  pakeCode?: string
  signaling: SignalingChannel
  connector: PeerConnector
  /**
   * Role A: the server has reserved the room. Only now is it safe to show the
   * link/code — earlier, the room may turn out to be taken, or not exist yet
   * when the other person opens it.
   */
  onRoomCreated?: () => void
  /** Where this peer's incoming file bytes are written. */
  sink: ChunkSink
  chunkSize?: number
  events?: TransportLinkEvents
  /** Called if an incoming frame fails to decrypt/validate (fail closed). */
  onReceiveError?: (error: unknown) => void
}

export interface Connection {
  session: Session
  sas: Sas
  link: TransportLink
  /**
   * Make one attempt at repairing a dropped network path, over a fresh signaling
   * socket. Only the path changes: the session keys, nonce counters and channel
   * all carry on, so whatever was in flight still arrives, once and in order.
   */
  reconnect(signaling: SignalingChannel): Promise<void>
  close(): void
}

/**
 * S from the short code (SPAKE2, one relayed round) or the link fragment.
 * `ephemeral` marks a connect-owned secret (the SPAKE2 output) that connect must
 * zeroize after use — vs the caller-provided `pairingSecret`, which we must NOT
 * mutate (the caller owns its lifetime, and the tests share one buffer).
 */
async function derivePairingSecret(
  options: ConnectOptions,
  role: ConnectRole,
  relay: Relay,
  signaling: SignalingChannel,
): Promise<{ secret: Uint8Array; ephemeral: boolean }> {
  if (options.pakeCode !== undefined) {
    const { state, message } = startSpake2(role, options.pakeCode)
    signaling.sendRelay(toBase64(message)) // public PAKE commitment, sent first
    const secret = finishSpake2(state, fromBase64(await relay.next()))
    return { secret, ephemeral: true }
  }
  if (options.pairingSecret) {
    return { secret: options.pairingSecret, ephemeral: false }
  }
  throw new Error('connect: provide either pairingSecret or pakeCode')
}

export async function connect(options: ConnectOptions): Promise<Connection> {
  try {
    return await handshake(options)
  } catch (error) {
    options.connector.close() // the caller never got a Connection to close
    throw error
  }
}

interface Relay {
  next(): Promise<string>
}

/** Meet the peer in a room: A creates it and waits; B joins. */
async function meet(
  role: ConnectRole,
  roomId: string,
  signaling: SignalingChannel,
  onRoomCreated?: () => void,
): Promise<Relay> {
  const lost = signalingLoss(signaling)
  const queue = relayQueue(signaling) // installs signaling.onRelay
  if (role === 'A') {
    let deliverJoined: () => void = () => {}
    const peerJoined = new Promise<void>((resolve) => {
      deliverJoined = resolve
    })
    signaling.onPeerJoined = () => deliverJoined()
    await signaling.create(roomId)
    onRoomCreated?.()
    await Promise.race([peerJoined, lost])
  } else {
    await signaling.join(roomId)
  }
  return { next: () => Promise.race([queue.next(), lost]) }
}

interface ExchangeOptions {
  role: ConnectRole
  roomId: string
  signaling: SignalingChannel
  relay: Relay
  connector: PeerConnector
  envelopeKey: CryptoKey
  /** This peer's ephemeral X25519 public key. */
  publicKey: Uint8Array
  /** Set on a reconnect: the peer must be the one we already have a session with. */
  expectedPeerKey?: Uint8Array
}

/**
 * Swap SDPs + X25519 pubkeys in encrypted envelopes (non-trickle ICE: exactly
 * one each way). Returns the peer's public key.
 */
async function exchangeEnvelopes(
  options: ExchangeOptions,
): Promise<Uint8Array> {
  const { role, roomId, connector, envelopeKey, expectedPeerKey } = options

  const send = async (description: SessionDescription) => {
    const mine = encodeHandshake({ description, publicKey: options.publicKey })
    options.signaling.sendRelay(
      toBase64(await encryptEnvelope(envelopeKey, role, roomId, mine)),
    )
  }
  const receive = async (type: SessionDescription['type']) => {
    const theirs = decodeHandshake(
      await decryptEnvelope(
        envelopeKey,
        role,
        roomId,
        fromBase64(await options.relay.next()),
      ),
    )
    if (theirs.description.type !== type) {
      throw new Error(`connect: expected an ${type} from the peer`)
    }
    if (expectedPeerKey && toHex(theirs.publicKey) !== toHex(expectedPeerKey)) {
      throw new Error('connect: a different peer tried to reconnect')
    }
    return theirs
  }

  if (role === 'A') {
    await send(await connector.offer(expectedPeerKey !== undefined))
    const theirs = await receive('answer')
    await connector.accept(theirs.description)
    return theirs.publicKey
  }
  const theirs = await receive('offer')
  await send(await connector.answer(theirs.description))
  return theirs.publicKey
}

/**
 * Where two peers meet again after a drop. Both ephemeral public keys only ever
 * crossed the server encrypted, so nobody else can work this id out — unlike a
 * short code's nameplate, which someone else may be using by then.
 */
function reconnectRoomId(keyA: Uint8Array, keyB: Uint8Array): string {
  return toHex(sha256(concatBytes(utf8('setu/reconnect/v1'), keyA, keyB)))
}

async function handshake(options: ConnectOptions): Promise<Connection> {
  const { role, roomId, signaling, connector } = options

  // 1. Establish the room (A creates + waits for B; B joins).
  const relay = await meet(role, roomId, signaling, options.onRoomCreated)

  // 2. Derive the pairing secret S — from the code via SPAKE2 (short-code mode),
  //    or straight from the link fragment (Link/QR mode). The SPAKE2 message is
  //    public, so it's relayed in the clear; a wrong code yields a different S
  //    and fails closed at the envelope below (§4.3).
  const { secret: pairingSecret, ephemeral } = await derivePairingSecret(
    options,
    role,
    relay,
    signaling,
  )
  const envelopeKey = await deriveEnvelopeKey(pairingSecret, roomId)
  const myKeys = generateKeyPair()

  // 3. Encrypted envelope exchange.
  const peerPublicKey = await exchangeEnvelopes({
    role,
    roomId,
    signaling,
    relay,
    connector,
    envelopeKey,
    publicKey: myKeys.publicKey,
  })

  const sharedSecret = computeSharedSecret(myKeys.secretKey, peerPublicKey)
  const session = await deriveSession({
    pairingSecret,
    sharedSecret,
    roomId,
    role,
  })
  // Short-code S lives only here (never surfaces to the controller), so wipe it
  // now that the session keys are derived (§4.6). A caller-provided pairingSecret
  // is left untouched — its owner (the controller, or a test) manages it.
  if (ephemeral) zeroize(pairingSecret)

  const channel = await connector.channel()
  const link = new TransportLink({
    channel,
    session,
    transferId: utf8(roomId),
    sink: options.sink,
    chunkSize: options.chunkSize,
    events: options.events,
  })
  channel.onMessage((frame) => {
    link.handleIncoming(frame).catch((error) => options.onReceiveError?.(error))
  })

  return {
    session,
    sas: session.sas,
    link,
    async reconnect(signaling) {
      const room =
        role === 'A'
          ? reconnectRoomId(myKeys.publicKey, peerPublicKey)
          : reconnectRoomId(peerPublicKey, myKeys.publicKey)
      await exchangeEnvelopes({
        role,
        roomId: room,
        signaling,
        relay: await meet(role, room, signaling),
        connector,
        envelopeKey,
        publicKey: myKeys.publicKey,
        expectedPeerKey: peerPublicKey,
      })
      await connector.connected()
    },
    close: () => connector.close(),
  }
}
