# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

Use **Bun**, never npm/pnpm (`bun.lock` is the lockfile).

- `bun install` — install dependencies.
- `bun run dev` — Vite dev server (`:5173`). A live transfer also needs **`bun run dev:signaling`** (the Bun relay on `:8787`, health at `/health`) in a second terminal.
- `bun run build` — `tsc -b` **then** `vite build` (emits `dist/` incl. Workbox `sw.js` + `manifest.webmanifest`).
- `bun run typecheck` — strict `tsc --noEmit` over **four separate projects**: the app (`tsconfig.app.json`), the Bun server (`signaling/tsconfig.json`, `@types/bun`), the Worker (`signaling/cloudflare/tsconfig.json`, `@cloudflare/workers-types`), and `e2e/`. They're split so Bun and Workers globals never collide — don't merge them. (`scripts/` is outside every tsconfig.)
- `bun run test:run` — Vitest, single pass. (`bun run test` is watch mode and never exits — don't use it non-interactively.)
  - One file: `bun run test:run src/crypto/aead.test.ts`. One test: add `-t "<name>"`.
- `bun run test:e2e` — Playwright (Chromium only, `workers: 1`). Needs Chromium once: `bunx playwright install chromium`. Auto-starts Vite (`:5173`) + Bun signaling (`:8787`) but **reuses** anything already listening on those ports — a stale dev server gets tested instead of your code.
  - One spec / test: `bun run test:e2e e2e/ui.spec.ts -g "short code"`.
- `bun run test:e2e:prod` — the same specs (plus `csp.spec.ts`) against the **production build** on `:4173`: minified, with the CSP and Workbox. Run it after touching the build, the CSP, or a service worker. Builds to `node_modules/.tmp/`, never `dist/`.
- `bun run lint` — Oxlint (`.oxlintrc.json`; plugins `react`/`typescript`/`oxc`; type-aware rules off).
- `bun run format` — Biome `check --write` = format **and** import/export sorting. Biome's linter is disabled; Oxlint is the linter. `format:check` verifies without writing.
- `bun run signaling:smoke` / `bun run signaling:client-smoke` — headless Bun checks of the relay server and of the real `SignalingClient` against it.
- `bun run signaling:cf:dev` — the Cloudflare Worker signaling in local `workerd` (`:8788`). Needs **Node on `PATH`** (`bun run` then uses it): Wrangler's dev proxy can't run under Bun and answers every request with a 503. `bun run deploy` ships the app **and** relay as one Worker (root `wrangler.toml`, also what a Git-connected Cloudflare build runs); `signaling:cf:deploy` ships only the relay. Full recipes in [DEPLOY.md](DEPLOY.md).
- `bun scripts/gen-crypto-vectors.ts` — prints the locked crypto known-answer vectors; paste them into the matching `*.test.ts` **only** after an intentional crypto change (§9). `bun scripts/gen-pwa-icons.ts` rasterizes `public/pwa-icon.svg` → PWA/apple icons.

**CI** (`.github/workflows/ci.yml`): `bun audit` (high+) `→ typecheck → lint → format:check → test:run → build`. The E2E job is disabled (`if: false`), so run `bun run test:e2e` locally for anything touching WebRTC, the UI flow, or the file sinks.

## Before you change anything

- **The app is functional end to end** — both pairing modes, multi-file/folder → zip, text snippets, streaming disk-write on every browser, installable PWA, both signaling hosts, ephemeral TURN. **§0 is the ground truth** for what exists; §2/§5/§6/§7 describe the *target* product and include things not built yet (see §0 "Not built yet").
- **Security is not optional.** Read §4 before touching crypto, the key schedule, signaling, or transport framing. No secret (`S`, a `CryptoKey`, or plaintext) may ever reach the server; **fail closed** on any crypto/verification error; a crypto change needs a PR threat-model note *and* golden vectors (§9).
- **React 19 + Compiler auto-memoizes** — don't hand-write `useMemo`/`useCallback`/`memo` for performance unless profiling proves a need.
- `README.md` links to §4 and §9 of this file — keep the section numbering stable.

The rest of this file is the working spec. When reality and this doc disagree, fix one of them in the same change.

---

# SetuTunnel — Web App (`setutunnel-web`)

> **Two devices. One private tunnel. Zero trace.**

This is the **PWA client** for **SetuTunnel** (सेतु — "bridge"): an open-source, local-first, serverless-first app for high-speed, **End-to-End Encrypted (E2EE)** file sharing directly between two devices. A tiny stateless signaling service only *introduces* the peers; every real byte flows **directly, peer-to-peer** over an encrypted WebRTC DataChannel and is destroyed the instant the transfer completes. No accounts, no cloud uploads, no files at rest on any server.

---

## 0. Current state — what actually exists

The git root is `setutunnel-web/`: a **single Vite app** with `signaling/`, `e2e/`, `infra/`, and `scripts/` alongside `src/` (not yet the §8 monorepo).

### Tooling (versions: see `package.json` — bumped often)
Bun · Vite 8 (Rolldown) · React 19 · TypeScript 7 (`strict`) · Tailwind v4 · `motion` · Vitest · Playwright + `@axe-core/playwright` · Oxlint · Biome · Wrangler. Non-obvious wiring:
- **React Compiler** runs via `@rolldown/plugin-babel` + `reactCompilerPreset` in `vite.config.ts`.
- **Tailwind v4** via `@tailwindcss/vite` — no PostCSS or tailwind config. Semantic shadcn-style tokens (`background`/`foreground`/`card`/`muted`/`primary`/`border`/`ring`… + `--radius`) and class-based dark mode (`@custom-variant`) live in `src/index.css`. Theme follows the OS until the user toggles (`index.html` pre-paint script + `useTheme`).
- **Crypto deps:** `@noble/curves` (X25519; ristretto255 for SPAKE2) + `@noble/hashes` (streaming SHA-256), both **v2**: ESM-only, so subpath imports need the `.js` suffix (`@noble/hashes/sha2.js`, `@noble/curves/ed25519.js`). Web Crypto does AES-GCM / HKDF / HMAC / one-shot SHA-256.
- Other runtime deps: `fflate` (zip), `qrcode` (QR *generation* only).
- **Vitest runs in a plain `node` environment**, `src/**/*.test.ts` only — no DOM/jsdom. Web Crypto comes from Node's global `crypto`.
- **`vite-plugin-pwa`** (Workbox `generateSW`, `autoUpdate`) has `devOptions.enabled: false` — the app service worker never runs in dev or E2E.

### Architecture

Layers, top to bottom; each depends only on those below it:

```
UI          src/App.tsx — routes by URL: pairing link in path/hash ⇒ receiver, else sender
            src/components/*, src/hooks/useTransfer (useSyncExternalStore over the controller)
Controller  src/lib/transfer.ts — TransferController, the single wiring point for both roles:
            SignalingClient + WebRTC connector + connect() + TransportLink + file sinks
Handshake   src/connection/ — connect(): [SPAKE2 round, code mode] → encrypted envelope exchange
            (SDP + X25519 pubkey) → deriveSession → TransportLink
Data plane  src/transport/ — frame (AES-GCM framing) · sender · receiver · link (full-duplex)
            · backpressure · webrtc (the real RTCPeerConnection/RTCDataChannel binding)
Protocol    src/protocol/ — wire messages · manifest validation + §4.7 safety · pairing · shortcode
Crypto      src/crypto/ — Module A: X25519, HKDF schedule, AEAD, SAS, SPAKE2, envelope, hash
Signaling   src/signaling/ — protocol (parseClientMessage) · rooms (RoomManager) · turn · client (browser)
```

- **Pure vs browser-only.** `crypto`, `protocol`, `connection`, `transport` (except `webrtc.ts`), and `signaling/{protocol,rooms,turn,origin,limits}` are IO- and DOM-free; they depend on abstractions (`PeerConnector`, `SignalingChannel`, `DataChannelLike`), which is what lets Vitest cover the whole handshake + transfer headlessly with fakes and real crypto (`orchestrator.test.ts`, `loopback.test.ts`, `link.test.ts`). `transport/webrtc.ts`, `signaling/client.ts`, `lib/sw-download.ts`, and the FSA path of `lib/file-sink.ts` are browser-only and verified **only** by Playwright.
- **One relay core, two runtimes.** `signaling/server.ts` (`Bun.serve`) and `signaling/cloudflare/worker.ts` (Worker + `SignalingRoom` Durable Object, SQLite-backed for the free plan) both import `src/signaling/{protocol,rooms,turn,origin,limits}` — keep those files free of DOM, Bun, and Workers APIs. The Worker uses a **single coordinator DO** (`idFromName('global')`) because the roomId travels inside the `create`/`join` message, not the URL; per-room sharding would need roomId-in-URL routing. The relay routes opaque blobs only (zero-knowledge).
- **Receive output ladder (§6E)** in `lib/file-sink.ts` (`streamToDiskAvailable`, `openStreamSink`): tier 1 File System Access (`FsaFileSink`) → tier 2 service-worker stream (`public/dl/sw.js`, its own `/dl/` scope, independent of Workbox; warmed up in `main.tsx` on non-FSA browsers) → tier 4 in-RAM Blob. Streaming applies above `resolveStreamThreshold` (default 256 MiB). One file → direct download; 2+ files or a folder → one zip (`ZipStreamWriter` when streaming — sink-agnostic, fflate store mode; `zipSync` in RAM otherwise). Text snippets are a `text/plain` file with manifest `kind: 'text'`, shown inline instead of downloaded.
- **E2E layout.** `e2e/reconnect.spec.ts` routes WebRTC through UDP forwarders it can cut. `e2e/transfer.spec.ts` drives `e2e/harness.html` (raw DataChannel, served by Vite under `/e2e/`, excluded from Workbox's `navigateFallback`). `ui.spec.ts` drives the real UI across two browser contexts and byte-verifies downloads. `a11y.spec.ts` runs axe: zero serious/critical WCAG 2.x A/AA violations, `color-contrast` enforced. Chromium launches with `--disable-features=WebRtcHideLocalIpsWithMdns` so two local contexts connect without STUN.

### Invariants & gotchas (each one was a real bug — don't regress)

- **Nonce safety:** each direction has a *single* nonce authority — one `Sender` allocates `seq` (= the GCM nonce counter) **atomically before any await**, so overlapping sends can't reuse a `(key, nonce)`. Never construct a second `Sender` on the same direction.
- **Transport framing composes over Module A without changing it:** every DataChannel message (control + data) is AES-GCM framed, and transport passes `transferId ‖ version ‖ frameType` as the primitive's `transferId`, so the golden-vector'd AAD is untouched.
- **`TransportLink` serializes incoming frames** (`whenIdle()`): a live DataChannel can fire `message` mid-decrypt, and the `Receiver` requires strictly monotonic `seq` (gap ⇒ fail closed).
- **Multi-file is delimited by counting `isFinal` frames** (no wire-format change). The `Receiver` resets its per-file hasher after each `isFinal` — otherwise `@noble/hashes` throws "digest() already called" on file 2.
- **The sender must NOT close its `RTCPeerConnection` when `sendFile` resolves** — that only means frames are *buffered*, not delivered; closing drops the in-flight tail. It closes once the receiver confirms, or is gone.
- **Reconnecting repairs the path, not the session** (`Connection.reconnect`): an ICE restart, signaled in a room derived from both ephemeral public keys. The DataChannel, session keys, nonce counters and queued bytes all carry on, so there is no ACK window and nothing is re-sent by us. `phase` never changes; `snapshot.reconnecting` is the only sign. After 2 minutes the controller gives up.
- **Drop vs. goodbye:** 'disconnected'/'failed' is a network drop ⇒ reconnect; the DataChannel *closing* means the peer hung up ⇒ fail at once. Browsers report a hang-up with `connectionState` still 'connected', so don't infer it from that.
- **Never read `iceGatheringState` to see if an offer/answer is ready** — after an ICE restart it still says 'complete' from last time and the SDP has no candidates. Use `nextIceGathering`.
- **Relay abuse limits** live in `src/signaling/limits.ts`, shared by both runtimes and keyed by client address in memory only. Loopback/private addresses are exempt (a proxy or local dev can't be told apart), so the Bun relay **behind a proxy needs `TRUST_PROXY=1`** or only the global caps apply. Anything that opens more sockets per user must still fit the budgets — reconnecting has a test for it.
- **"Delivered!" means saved, not sent.** After `link.drained()` the sender sits in `confirming` until the receiver's `received` message, which goes out only once the sink is closed (`finishReceive`). If the channel closes first, the sender ends `complete` with `confirmed: false` ("Sent, but not confirmed") — never an error, because the file may well have been saved.
- **Show a link/code only from `onRoomCreated`.** Before the server reserves the room, a short code may be taken (900 nameplates): `openRoom` retries `room-exists` with a fresh code (adding a digit every third miss, so a bot can't exhaust them), which must never change on screen while someone reads it out.
- **The sender is untrusted:** the receiver re-runs `validateManifest` (caps + `sanitizePath`, fail-closed) on the incoming manifest, checks each file's byte count against it, and rejects a duplicate/late `manifest` (only valid while `connecting`).
- **Streaming sinks are opened inside the Accept user gesture** (`beginAccept`) — `showSaveFilePicker` requires one. Zip entry boundaries (`advanceStreamedZip`: synchronous `endFile`→`startFile`) depend on the serialized receiver. Any failure `abort()`s the sink so no partial output is left.
- **Consent is enforced in the controller, not just the UI (§4.7):** any data frame arriving before our `accept` goes out (or after a decline) fails closed (`assertConsent`). Without it a modified sender could stream right after its manifest and have the file saved unprompted.
- **Byte counts are enforced as chunks arrive** (`consumeChunk`), not just at `isFinal` — a hostile sender may never send one and would fill RAM or disk.
- **`confirming` starts only after `link.drained()`:** `sendFile` resolves with up to 8 MiB still buffered.
- **After any await in `beginAccept`, re-check the phase:** the peer can drop while the save picker is open, and teardown never sees a sink that opens later.
- **`sanitizePath` strips bidi/zero-width characters** (they disguise `.exe` as `.pdf`) but must keep ZWJ/ZWNJ, which Indic scripts and emoji need.
- **The CSP is injected at build time** (`scripts/csp-plugin.ts`): inline scripts in `index.html` are hashed automatically, but a new external origin, inline `<style>` or `eval` breaks **only in production** — run `test:e2e:prod`. `connect-src` narrows to `VITE_SIGNALING_URL` / `VITE_TURN_ENDPOINT` when they're set.
- **The receiver's last message flushes before closing** (`sendLastThenClose`): `close()` drops in-flight frames, so `reject`/`received` is sent, given a moment, *then* we tear down — otherwise the sender sits on "consent" until ICE gives up.
- **Every handshake wait races signaling loss** (`signalingLoss` in `orchestrator.ts`): peer left (e.g. a mistyped code), room expired, socket dropped. Never await the peer bare — the sender would hang on "waiting" forever.
- **One room per signaling peer:** `RoomManager` rejects a second `create`/`join`; otherwise the earlier room is orphaned, and permanently if the peer had joined it itself.
- **Screen wake lock** (`lib/wake-lock.ts`, held by `Stage` from pairing until the outcome): browsers silently drop it whenever the page is hidden, so it's re-requested on return, and on a tap after a refusal. Needs HTTPS or localhost; elsewhere it's a no-op.
- **Double-accept guard:** idempotent `accept()` + the sender's `sending` flag + disabled consent buttons, so a duplicate accept can't start interleaved send loops.
- **Teardown** (`useTeardownOnUnload`) runs `controller.dispose()` on `pagehide`/`beforeunload` — deliberately **not** on React unmount, so a StrictMode remount can't kill a live transfer. `dispose()` is idempotent: closes the peer connection, aborts streamed output, zeroizes `S`, drops plaintext buffers.
- **`connect()` takes its own copy of `S`** (so teardown's zeroize can't corrupt an in-flight handshake) and zeroizes the SPAKE2-derived `S` after `deriveSession`.
- **SPAKE2's M/N come from `ristretto255_hasher.deriveToCurve`** (RFC 9496 element derivation over 64 uniform bytes = noble v1's `RistrettoPoint.hashToCurve`). noble v2's `hashToCurve` is the RFC 9380 DST construction and yields *different* points — swapping it in breaks interop with every deployed peer. The golden vector in `spake2.test.ts` catches it.
- **Short code** `<nameplate>-<word>-<word>` (e.g. `742-otter-anvil`): nameplate → opaque roomId, words → SPAKE2 password. The password must **never** feed the roomId, or it becomes offline-guessable (unit-tested invariant).
- **The signaling socket closes as soon as P2P is up** (§3). It uses `wss://` on https pages (`lib/config.ts`). It is reopened only to reconnect.
- **`sendWithBackpressure` rejects a parked drain-wait if the channel closes/errors**, so a stuck send unwinds instead of hanging.
- `webkitdirectory` (folder picker) is set via a ref — it isn't in the React types.

### Configuration

Client — `VITE_*` vars are **inlined at build time** (rebuild after changing; see [DEPLOY.md](DEPLOY.md)):

| Var | Purpose |
|---|---|
| `VITE_SIGNALING_URL` | Signaling WS URL. Default: `wss://<page host>/ws` on https (the all-in-one Worker), `ws://<page host>:8787` on http (the local Bun relay). |
| `VITE_ICE_SERVERS` | Full ICE JSON. Otherwise `VITE_STUN_URLS` / `VITE_TURN_URLS` + `VITE_TURN_USERNAME` / `VITE_TURN_CREDENTIAL` (`lib/ice.ts`). Default: public STUN only. |
| `VITE_TURN_ENDPOINT` | Fetch a fresh ephemeral TURN credential from a signaling server's `/turn` before each connection; fails soft to STUN-only. |
| `VITE_STREAM_THRESHOLD_BYTES` | Stream-to-disk threshold (runtime override: `localStorage['setu:streamThreshold']`). |
| `VITE_GITHUB_URL` | Repo link in the help dialog. |

Signaling servers (both runtimes): `ALLOWED_ORIGINS` (optional origin allowlist for sockets **and** `/turn`, shared by both runtimes in `src/signaling/origin.ts`); `TURN_URLS` + `TURN_SECRET` (+ optional `TURN_TTL`) enable `GET /turn`, which mints coturn REST-API credentials (`src/signaling/turn.ts`) and 404s when unconfigured; `PORT` (Bun only, default 8787); `TRUST_PROXY=1` (Bun only) reads the client address from the last `X-Forwarded-For` entry. Self-host: `signaling/Dockerfile` + root `docker-compose.yml` (`--profile turn` adds coturn from `infra/coturn/turnserver.conf`). The Worker has two configs sharing one `worker.ts`: root `wrangler.toml` (app + relay; only `run_worker_first` paths reach the Worker, so a new server route must be added there) and `signaling/cloudflare/wrangler.toml` (relay only). **Don't add a catch-all `public/_redirects`:** Workers applies it before static files.

### Not built yet (the spec below describes these — don't assume they exist)

- **Resuming after a closed tab or a reload** — a dropped *network* is repaired (see invariants), but once a page is gone its keys are too, by design.
- **Whole-file SHA-256 in `EOF`** — `EofMessage` is defined in `protocol/messages.ts` (and used by `loopback.test.ts`), but the app neither sends nor verifies it. Per-chunk GCM + monotonic `seq` + the manifest byte-count check cover integrity today.
- §6E tier 3 (OPFS staging), Web Share Target, i18n (UI copy is inline in components), local history, a settings screen, the opt-in malware-hash lookup.
- **Web Workers** for crypto/IO — everything currently runs on the main thread.
- QR **scanning** (`qr-scanner`), Zustand, and the shadcn/ui + Radix packages. The UI is shadcn-*style* (tokens in `index.css`, primitives in `src/components/ui.tsx`), not those packages.
- Oxlint type-aware rules (`oxlint-tsgolint`, `"typeAware": true`).

---

## 1. Product Principles

Tie-breakers, top-down, when a decision is ambiguous:

1. **Zero-knowledge by construction.** The server must be *mathematically unable* to read file contents, filenames, or the key — not merely "trusted not to."
2. **Local-first & ephemeral.** Nothing persisted server-side. Data lives only in the two peers' RAM/disk during transfer.
3. **Serverless-first.** Signaling scales to zero and costs ~nothing idle.
4. **It must actually connect.** NAT traversal, TURN relay fallback, and reconnection are first-class, not afterthoughts.
5. **Effortless UX.** Sharing = show a QR or read a 3-word code. Security is the default and mostly invisible.
6. **Cross-platform honesty.** Detect capabilities; degrade gracefully. Never dead-end Safari/Firefox because an API is Chromium-only.
7. **Auditable & open.** Small, readable crypto surface; documented threat model; no hand-rolled primitives.

---

## 2. Feature Set

**Core (MVP):** direct P2P transfer with AES-256-GCM E2EE · two pairing modes (**Link/QR** with the key in the URL hash; **short-code** via PAKE) · streaming multi-GB files with flat memory · backpressure-aware transport · live progress/speed/ETA · graceful + ungraceful teardown.

**Robustness:** STUN + **TURN fallback** (relay stays E2EE) · resumable transfers (chunk-level ACK) · multi-file/folder · per-chunk GCM tags + whole-file hash.

**UX / PWA:** installable + offline shell · QR generate/scan · Web Share Target · drag-drop/picker/paste · text/clipboard sharing · **incoming-transfer consent** (manifest + SAS before any disk write) · **risky-file warning + second confirm** (§4.7) · **optional malware-hash check** (opt-in, off by default) · **SAS verification UI** · Screen Wake Lock during transfers · dark mode · full i18n · WCAG 2.1 AA · optional local-only history (IndexedDB).

> **Scope note — strictly 1-to-1.** A single sender ↔ single receiver tunnel. **No** group/broadcast/fan-out. Sharing with several people = **a new tunnel per person**, each with fresh ephemeral keys and its own SAS. Deliberate simplicity *and* security choice: no shared group key, no relay topology, no cross-recipient metadata.

---

## 3. Architecture & Lifecycle

```
[Device A · Sender]        [Signaling · stateless edge]        [Device B · Receiver]
       |  1. Create room ------------>|  (server: hashed roomId,         |
       |                              |   opaque relay of blobs only)    |
       |                              |<----------- 2. Join room --------|
       |  3. Exchange ENCRYPTED signaling envelopes (SDP, ICE, ECDH pubkeys)
       |<============================ via server relay ==================>|
       |     server sees only ciphertext + roomId; cannot MITM undetected |
       |  4. Derive session keys (ECDH → HKDF); compute + show SAS        |
       |  5. WebRTC "connected" ⇒ DROP SIGNALING SOCKET immediately      |
       |X====== signaling disconnected; room GC'd server-side ==========X|
       |  6. Encrypted manifest (names/sizes) ─→  receiver consents ⇐──── |
       |  7. Stream AES-256-GCM chunks (backpressure-gated) ===========> |
       |     ACK / resume window <====================================== |
       |  8. "EOF" + whole-file hash ─→  receiver validates count+hash ─→ |
       |X- 9. close() channels + peer conns; null all buffers/keys ----X |
```

- **Signaling teardown:** the moment `connectionState === "connected"` **and** the DataChannel is open, close the signaling socket. Rooms are transient in-memory objects, GC'd on disconnect or TTL (default 10 min unclaimed).
- **Reconnection:** on a mid-transfer drop, briefly re-open signaling for an **ICE restart** and resume from the last acknowledged chunk. Re-signaling reuses the already-derived session keys — no re-verification. *(Built as an ICE restart that keeps the channel, so no chunk ACKs are needed — §0.)*

---

## 4. Security Model & Cryptography

> The most important section. Do not weaken it for convenience. Any change here needs a threat-model note (§9).

### 4.1 Threat model
**Defended:** malicious/compromised **signaling server** (read data, steal keys, MITM the handshake); malicious **TURN relay**; passive eavesdroppers; **replay / reorder / truncation** of chunks.
**Out of scope (explicit):** a **compromised endpoint** (malware/keylogger on a peer — E2EE can't save an owned device); **traffic-analysis metadata** (that a transfer happened, rough size, IPs). We minimize metadata; we don't claim anonymity.

### 4.2 Why app-layer E2EE on top of WebRTC DTLS?
DataChannels are DTLS-encrypted hop-to-hop, but **DTLS fingerprints are exchanged via the signaling server**, so a hostile server could swap them and MITM. Our key agreement is **authenticated by a secret the server never sees**, and the **SAS** lets humans detect any MITM. Security holds even if signaling **and** TURN are fully hostile.

### 4.3 Key agreement
Let `S` be the pairing secret:
- **Link/QR mode:** `S` = 256 bits CSPRNG, in the URL **hash fragment** (`…/r/<roomId>#<S>`). Parsed via `location.hash`; **never** sent to the server.
- **Short-code mode:** a short code drives a **SPAKE2** exchange → strong shared `S`, no guessable secret on the wire. **Implemented** in `src/crypto/spake2.ts` over **ristretto255** (a prime-order group, no cofactor pitfalls) from the audited `@noble/curves`; `M`/`N` are our own **nothing-up-my-sleeve** points (hash-to-group of fixed labels — SetuTunnel is a closed system, so they needn't match any RFC, only be dlog-unknown). `startSpake2(role, code)` → public message; `finishSpake2(state, peerMsg)` → 32-byte `S = SHA-256(transcript(M,N,pA,pB,K,w))`. `S` then feeds the *same* schedule below. The orchestrator (`connect({ pakeCode })`) runs one relayed SPAKE2 round (messages are public) before the envelope exchange.

> **Threat-model note (§9) — SPAKE2 change.** *What it changes:* adds a PAKE so a low-entropy code yields a strong `S` without a guessable value on the wire. *Why it's still safe:* (1) SPAKE2 gives an active attacker **at most one online password guess per run** — a wrong guess yields a different `S`, which fails to decrypt the HMAC-authenticated envelope (fail closed), and the **out-of-band SAS** catches a MITM (§4.2). No offline dictionary attack: the rendezvous room id is derived from a *separate non-secret* nameplate, **not** from the code's password words, so the visible room id leaks nothing about the password. (2) No hand-rolled primitives — only `@noble` curve/hash ops composed per SPAKE2; `M`/`N` are dlog-unknown by construction; the peer point is validated and the identity/degenerate cases are rejected (fail closed, §4.7). (3) Golden known-answer vector + agreement/divergence/malformed-input tests (`spake2.test.ts`) and a headless two-peer handshake test (`orchestrator.test.ts`). *Downstream unchanged:* `S` drives the exact same envelope + `deriveSession` + SAS as Link/QR mode.

Both peers also generate **ephemeral X25519** keypairs, exchanged inside the encrypted envelope:
```
K_dh   = X25519(myPriv, theirPub)                 # ephemeral ⇒ forward secrecy
master = HKDF-Extract(salt = roomId, IKM = S ‖ K_dh)
K_AtoB = HKDF-Expand(master, "setu/a→b", 32)      # direction-separated keys
K_BtoA = HKDF-Expand(master, "setu/b→a", 32)
SAS    = HKDF-Expand(master, "setu/sas", 4) → emoji/number string
```
Signaling envelopes (SDP/ICE/pubkeys) are **encrypted + HMAC-authenticated** with a sub-key of `S` — the server can't tamper undetected. **SAS** shows on both devices; short-code users compare it out-of-band, QR/link users can auto-trust it (S never left the owner).

### 4.4 Bulk encryption
- **AES-256-GCM** per chunk. Default chunk **64 KiB** (tunable 16–256 KiB by measured throughput).
- **Nonce discipline:** 96-bit nonce = `direction_id (4B) ‖ chunk_counter (8B, monotonic)`. Never reuse a `(key, nonce)` pair. New session ⇒ new keys ⇒ fresh nonce space.
- **AAD** binds position: `transferId ‖ chunkIndex ‖ isFinalFlag` — reorder/replay/truncation fail the auth check.
- **Metadata encrypted too:** filenames/sizes/MIME in an encrypted **manifest** message, never cleartext.
- **Whole-file integrity:** receiver streams SHA-256 (or BLAKE3) over decrypted plaintext, compares to the hash in the authenticated `EOF`. *(The `EOF` hash check isn't wired into the app yet — §0.)*

### 4.5 What the server can / cannot see
| Data | Server visibility |
|---|---|
| File contents, names, sizes, types | ❌ Never |
| Encryption key / pairing secret `S` | ❌ Never (hash fragment / PAKE) |
| Room ID | ⚠️ Hashed/opaque, to route peers |
| SDP / ICE / peer public keys | ⚠️ Relayed, but encrypted + HMAC-authenticated |
| Peer IP addresses | ⚠️ Unavoidable at the network layer; minimized, never stored |

### 4.6 Crypto rules of engagement
- **Web Crypto (`crypto.subtle`) only** for AES-GCM, HKDF, ECDH, SHA-256. No hand-rolled primitives.
- For X25519/SPAKE2 gaps, use a **single audited library** (`@noble/curves`, `@noble/hashes`). Pin versions; document every crypto dep.
- Keys are **non-extractable** `CryptoKey`s wherever the API allows.
- **Zeroize** key material and plaintext buffers on teardown; drop references for GC.
- **Fail closed.** Any crypto/verification error aborts the transfer and surfaces it — never fall back to unencrypted/unverified data.

### 4.7 Content safety & trust boundary

> **Channel-safe ≠ content-safe.** Crypto guarantees the file arrives *un-tampered from the peer you paired with* — not that it's *benign*. A virus can be perfectly encrypted and perfectly delivered. And because we're zero-knowledge, **the server can never scan content** — server-side AV is off the table *by design*. Safety lives at the endpoints, layered:

1. **Consent gate (mandatory).** Nothing hits disk until the receiver accepts, after seeing the **manifest** (name/size/type) and **SAS** (who's on the other end).
2. **Dangerous-type detection + double confirm.** Executables/scripts and disguised/double extensions (`.exe .scr .bat .cmd .js .vbs`, `invoice.pdf.exe`) and MIME-vs-extension mismatches → prominent **red warning** + a **second, deliberate confirmation**. Ordinary docs/images accept in one action.
3. **Never auto-open / auto-execute.** The app only *saves*; it never runs or renders received files.
4. **Delegate scanning to the OS.** Files land in Downloads where Windows Defender / Gatekeeper / mobile AV scan on write/open. Our job is to *not bypass it*.
5. **Optional hash reputation — opt-in, OFF by default.** SHA-256 lookup against a known-malware list; discloses that a *hash* (never the file) leaves the device. Off unless enabled.
6. **Social trust is the outer layer.** SAS confirms *who*, not their *intent*. UI copy: "only accept files you're actually expecting."

**Protect the app from a malicious peer too** — treat every incoming byte as hostile:
- **Sanitize filenames**; block path traversal (`../`) and, in folder mode, **zip-slip**.
- **Sandbox all previews** — never render incoming SVG/HTML inline (XSS); preview images/text in a CSP-locked isolated context only.
- **Validate the manifest**, enforce **size/count caps**, **fail closed** on malformed chunks.

---

## 5. Technical Stack

**Toolchain — Bun for package/runtime, the Vite (VoidZero) family for dev tooling.** Bun installs/runs (`bun install`, `bun run <script>`) and is the runtime for the self-host signaling server (`Bun.serve`). **Prefer the Vite/VoidZero-family tool whenever a choice exists:** Vite (build, Rolldown-based), **Vitest** (test), **Oxlint** (lint), **Oxc `oxfmt`** (format, as it stabilizes; **Biome** as the interim formatter + import sorter, its linter disabled so Oxlint stays the linter). Cloudflare signaling deploys via **Wrangler** (Workers run on V8 isolates, not Bun).

**Frontend (installed):** Vite 8 · React 19 (+ React Compiler) · Tailwind v4 · `motion` · TypeScript 7 · `vite-plugin-pwa` (Workbox) · `@noble/curves` + `@noble/hashes` · `fflate` · `qrcode`.
**Frontend (planned, not installed):** `Zustand` · `shadcn/ui` + Radix (a11y) · `qr-scanner`.

**Signaling — vendor-neutral, two equal options** (the client talks to *any* WS host via `VITE_SIGNALING_URL`, so this is never locked to a provider): **self-host `Bun.serve`** (native WebSocket, no `ws` dep — one lean process; `signaling/Dockerfile` + root `docker-compose.yml` run it anywhere), or **Cloudflare Workers + Durable Objects** (serverless, scales to zero, ~$0). Both run the *same shared `RoomManager`* and the *same wire protocol*. Deploy recipes for both in [DEPLOY.md](DEPLOY.md).

**TURN / NAT — bring-your-own, vendor-neutral:** STUN for discovery; **TURN** relay fallback that stays E2EE (relay sees only ciphertext). ICE servers are fully configurable (§0 Configuration), so a hoster points at self-hosted **coturn** (`infra/coturn/`, `docker compose --profile turn`) or any provider (metered.ca / Twilio / Cloudflare Calls). Off by default (STUN-only). Credentials are **short-lived tokens** minted per request by `GET /turn` (coturn `use-auth-secret` / TURN REST API); no long-lived relay secret is ever shipped to the browser.

**Browser APIs:** WebRTC (`RTCPeerConnection`, `RTCDataChannel`) · Web Crypto (`crypto.subtle`) · File System Access (`showSaveFilePicker` → `FileSystemWritableFileStream`) with **capability-detected fallbacks** (§6, Module E) · Web Share Target · Screen Wake Lock · OPFS.

---

## 6. Core Modules

- **A — Cryptography.** §4 in code: pairing-secret parsing, PAKE, ECDH, HKDF schedule, SAS, per-chunk AES-GCM with nonce+AAD discipline, manifest encryption, streaming hash. Small testable API (`deriveSession`, `encryptChunk`, `decryptChunk`, `computeSAS`) with **golden test vectors**. Pure, framework-agnostic.
- **B — Connection & protocol lifecycle.** Open signaling → relay encrypted envelopes → tear down signaling on connect → stream → graceful `EOF`+hash validate/ACK → ungraceful teardown on `beforeunload`/`pagehide`/`connectionstatechange`. Transitions are the typed `phase` in `lib/transfer.ts`.
- **C — Sender (streaming read).** `File.slice(offset, offset+chunkSize)` → encrypt → transport with backpressure. Sliding **unacked window** for resume. Never load the whole file.
- **D — Transport & reliability.** Honor `bufferedAmount` / `bufferedAmountLowThreshold` (this is what saves multi-GB transfers). Ordered/reliable channel; optional **parallel channels** for throughput; **ACK/resume window** + **ICE restart**.
- **E — Receiver (streaming write, cross-browser).** Capability-detected, never dead-end: (1) **File System Access API** (Chromium desktop) → stream to disk; (2) **service-worker streamed download** (Firefox/Safari, StreamSaver-style); (3) **OPFS staging** then export; (4) **in-memory Blob** (small files, capped, warned).
- **F — UX / PWA shell.** Pairing (QR + short code) · transfer dashboard (progress/speed/ETA) · consent + SAS with **risky-type warning + second-confirm** · history · settings (theme, language, chunk size, TURN, **malware-hash opt-in — off by default**) · install prompt · Web Share Target handler.

Target: heavy crypto/IO runs **off the main thread** in **Web Workers** so the UI stays at 60fps (not done yet — §0).

---

## 7. Non-Functional Requirements

- **Performance:** saturate bandwidth; sender memory flat regardless of file size; 60fps during transfer.
- **Browser matrix** (document per feature + fallback): WebRTC DataChannel ✅ all · Web Crypto ✅ all · File System Access ✅ Chromium desktop / ❌ FF+Safari→SW fallback · Web Share Target ✅ Chromium (installed)/⚠️ others · Wake Lock ✅ Chromium, Safari 16.4+.
- **Accessibility:** WCAG 2.1 AA — keyboard, screen-reader labels, contrast, reduced-motion (respect `prefers-reduced-motion` in `motion`; `MotionConfig reducedMotion="user"` is set).
- **i18n:** all copy externalized; RTL-ready.
- **Privacy:** no analytics by default; if ever added — self-hosted, anonymous, opt-in.
- **Security posture:** strict CSP, Trusted Types, SRI, no inline secrets; `bun audit` gate in CI. *(CSP and the audit gate are in place; Trusted Types and SRI aren't yet.)*

---

## 8. Structure

**Now:** a standalone Vite app (see §0). **Target:** a **Bun-workspace monorepo** — promote this app to `apps/web`, add `apps/signaling` (Worker+DO) and pure packages `packages/{crypto,protocol,transport}` (dependency-free where possible, portable, heavily tested), plus `infra/` (TURN) and `e2e/` (Playwright). The pure/browser-only split in §0 is what makes that extraction mechanical — keep `crypto`/`protocol`/`transport`/`connection` free of React/DOM.

---

## 9. Engineering Conventions

- **Language:** TypeScript everywhere, `strict: true`. No `any` in crypto/protocol code.
- **Toolchain preference:** when several tools do the same job, pick the **Vite/VoidZero-family** one (Vite, Vitest, Oxlint/Oxc, Rolldown). **Bun** stays the package manager + runtime.
- **React 19 + Compiler:** the compiler auto-memoizes — **don't** litter `useMemo`/`useCallback`/`memo` for performance; add them only when profiling proves a need. Keep components pure; follow rules of hooks (Oxlint enforces).
- **Styling:** Tailwind v4 utilities with the semantic tokens in `src/index.css`; mobile-first; dark mode; honor reduced-motion.
- **Testing:** **Vitest** for units — crypto **golden vectors are mandatory** and must pass in CI; **Playwright** for real cross-browser P2P E2E. A crypto change without added/updated vectors is incomplete. Browser-only code (§0) needs a Playwright test, since Vitest has no DOM.
- **Lint/format:** **Oxlint** is primary (`bun run lint`); enable **type-aware rules** (`oxlint-tsgolint`, `"typeAware": true`) for production. Format with **`oxfmt`** as it stabilizes; **Biome** is the interim formatter (`bun run format`) with **its linter disabled** so it never competes with Oxlint. Never Prettier. Fall back to ESLint only for type-aware rules Oxlint lacks.
- **Commits:** Conventional Commits (`feat:`, `fix:`, `sec:`, `docs:`…).
- **Security review:** any change to crypto or the key schedule needs a PR note: what changed and why it's still safe.
- **No secret reaches the server.** Reject any change that could send `S`, a `CryptoKey`, or plaintext to signaling.
- **Fail closed.** On any crypto/verification error, abort and surface — never downgrade to unencrypted/unverified.

---

## 10. Roadmap

- **v0 (MVP):** Link/QR pairing · single-file streaming · AES-256-GCM + ECDH/HKDF · backpressure · STUN · graceful teardown · installable PWA. — **done**
- **v1:** Short-code + PAKE + SAS · TURN fallback · resumable transfers · multi-file/folder · cross-browser receiver fallbacks · Web Share Target · i18n + a11y pass. — **done except** Web Share Target, i18n (a11y has automated axe coverage).
- **v2:** parallel channels for throughput · text/clipboard sharing · local history · self-host bundle (signaling + TURN) · third-party security audit. — text sharing and the self-host bundle are **done**.

**Next:** `EOF` whole-file hash verification · Web Share Target · i18n · §6E tier 3 (OPFS) · Web Workers for crypto/IO · Oxlint type-aware rules.

---

## 11. Non-Goals

- **No group / broadcast / multi-recipient sharing.** Strictly 1-to-1 per tunnel; several people = a fresh tunnel each. No shared group keys, no relay swarm, no fan-out.
- **No cloud storage / "send later."** Both peers online simultaneously — a tunnel, not a mailbox.
- **No server-side files, accounts, or logs of content.**
- **No anonymity claims.** Metadata minimized, but a network sees IPs; use Tor/VPN if that's your threat model.
- **No DRM / "delete after read"** on the recipient's own copy — once decrypted, the file is theirs.
- **Not an antivirus.** We gate consent, warn on risky types, and never auto-execute (§4.7), but we can't server-scan encrypted content by design.
