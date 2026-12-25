# Deploying SetuTunnel

SetuTunnel is **peer-to-peer + zero-knowledge**: the file bytes flow *directly
between the two devices* and never touch your infrastructure. So hosting is
deliberately **light and vendor-neutral**. There are two pieces, the app and the
signaling relay. Host each on whatever you like, or both together (Recipe B):

| Piece | What it is | Host it on… |
|---|---|---|
| **The app (PWA)** | Static files (HTML/JS/CSS + service worker) | **Any static host** — Netlify, Vercel, GitHub Pages, S3/CloudFront, nginx/Caddy, Cloudflare Pages… |
| **Signaling** | A featherweight WebSocket relay that only *introduces* peers (a few KB per pairing, then the socket drops — §3) | **Any WebSocket host** — the Bun server (Docker) on any box, or the Cloudflare Worker, or any Node/Deno host |
| **STUN** (NAT discovery) | Helps peers find each other | Public STUN (the default), or your own |
| **TURN** (NAT relay fallback) | Relays *ciphertext* for symmetric-NAT peers | **Bring-your-own** — self-hosted coturn, or any provider (metered.ca, Twilio, Cloudflare Calls…). Off by default. |

Nothing in the app is tied to a vendor: the client talks to **any** signaling URL
(`VITE_SIGNALING_URL`) and **any** STUN/TURN (`VITE_ICE_SERVERS`, see
[TURN](#turn--nat-relay-bring-your-own)). Two reference recipes follow —
**self-host (Docker, runs anywhere)** and **Cloudflare (managed, ~$0)** — plus how
to wire STUN/TURN. Pick either, and mix freely (e.g. Netlify for the app + your
own Bun relay).

---

## The one rule that ties it together

The app reads its signaling URL from the **build-time** env var
`VITE_SIGNALING_URL` (see [src/lib/config.ts](src/lib/config.ts)); Vite inlines it
at build. **Stand up signaling first, grab its `wss://…` URL, then build the
frontend with `VITE_SIGNALING_URL` set to it.** Without it, the app looks for the
relay at `/ws` on its own https address. That's exactly where Recipe B puts it, so
that recipe needs no variable.

TLS matters: an `https://` app can only reach a `wss://` (TLS) signaling URL — a
plain `ws://` is blocked as mixed content. Managed hosts give you TLS for free;
self-hosters put a reverse proxy (Caddy/nginx) or platform TLS in front.

---

## Recipe A — Self-host, runs anywhere (Docker)

No vendor account needed. The signaling server is one lean process with **zero
runtime dependencies** — it runs the pure `RoomManager` directly on Bun.

```bash
docker compose up -d               # starts the relay on :8787 (see docker-compose.yml)
# …or without Docker:
PORT=8787 bun signaling/server.ts
```

Put TLS in front so browsers reach it at `wss://your-domain` (Caddy makes this a
one-liner: `your-domain { reverse_proxy localhost:8787 }` gets automatic HTTPS).
**Behind any reverse proxy, also set `TRUST_PROXY=1`** on the relay. Its bot limits
work per visitor address, and without this every visitor looks like the proxy, so
only the global caps apply. Don't set it if the relay is directly on the internet:
clients could then fake their address. See "Bots and abuse" below.

Health check: `GET /health` → `ok`. This runs on any VPS, Fly.io, Railway, Render,
a home server, or a Raspberry Pi.

Then build and host the static app anywhere:

```bash
# bash:        VITE_SIGNALING_URL="wss://your-signaling-domain" bun run build
# PowerShell:  $env:VITE_SIGNALING_URL="wss://your-signaling-domain"; bun run build
# → serve dist/ on any static host (see "Static hosting notes" below)
```

---

## Recipe B — Cloudflare (managed, scales to zero, ~$0)

One Worker serves both the app and the signaling relay (`/ws`), configured by
[wrangler.toml](wrangler.toml). It fits the **free plan**: static files are free and
unlimited, and only pairing uses the daily Worker allowance. No build variables are
needed, because the app finds the relay on its own address.

**From Git (deploys on every push to `main`):** dashboard → *Workers & Pages →
Create application* → pick the repo, then:

| Setting | Value |
|---|---|
| Project name | `setutunnel` (must match `name` in `wrangler.toml`) |
| Build command | `bun run build` |
| Deploy command | `bunx wrangler deploy` |
| Preview builds | off |

**From your computer:** `bunx wrangler login`, then `bun run deploy`.

Then, in the Worker's **Settings**:

1. **Domains & Routes → Add → Custom Domain:** your domain. Check that
   `https://your-domain.example/health` says `ok`.
2. **Variables and Secrets → Add**, type **Secret**: `ALLOWED_ORIGINS` =
   `https://your-domain.example` (no trailing slash; separate several with commas),
   so third parties can't use your relay. Use a secret, not plain text: a deploy
   removes plain-text variables that aren't in `wrangler.toml`.

**Only the relay on Cloudflare,** with the app hosted elsewhere:
`bun run signaling:cf:deploy`, then build the app with `VITE_SIGNALING_URL` set to
the `wss://…workers.dev` address it prints. Local dev: `bun run signaling:cf:dev`
(workerd on :8788).

---

## Bots and abuse

The app is static files, so bots reading it cost next to nothing. The relay has
built-in per-visitor limits ([src/signaling/limits.ts](src/signaling/limits.ts)) on
sockets, room attempts (which is how someone would guess short codes) and TURN
credentials. There is no CAPTCHA and nothing goes to a third party; addresses are
held in memory only. For a public deployment, also:

- Set `ALLOWED_ORIGINS`, so other websites can't use your relay.
- Self-hosting behind a proxy: set `TRUST_PROXY=1` (above).
- Using TURN: set a bandwidth quota in coturn (`user-quota`, `total-quota`,
  `max-bps`) or with your provider. It's the only part that costs real money.
- Large botnets need network-level protection in front, such as Cloudflare or your
  host's DDoS filtering. Per-visitor limits can't stop thousands of addresses.

---

## TURN — NAT relay (bring-your-own)

Most connections succeed with STUN (direct P2P). Peers behind **symmetric NATs**
(some corporate/mobile networks) can't, and need a **TURN** relay. TURN forwards
only **ciphertext** — it cannot read the transfer (§4.1/§5) — but it uses
bandwidth, so it's **off by default** and always **bring-your-own**: you never pay
for anyone else's relay, and there's no vendor lock-in.

There are two ways to give the app TURN credentials. **For a public deployment,
use the ephemeral endpoint** (recommended) — static credentials baked into a
static build are world-readable, which lets strangers use your relay.

### Recommended — ephemeral credentials (§5)

The signaling server mints a **short-lived** credential per session; the relay
secret never leaves the server. It's the coturn "TURN REST API" scheme
([src/signaling/turn.ts](src/signaling/turn.ts)) and works with self-hosted coturn
and any provider that supports it.

1. **On the signaling server**, set (these stay server-side, never shipped):
   - `TURN_URLS` = `turn:turn.your-domain:3478,turns:turn.your-domain:5349`
   - `TURN_SECRET` = the same string as coturn's `static-auth-secret`
   - `TURN_TTL` (optional) = credential lifetime in seconds (default 24h)

   Self-host (Bun/Docker): set them in the `signaling` service env (see
   `docker-compose.yml`). Cloudflare Worker: `TURN_URLS`/`TURN_TTL` as `[vars]`,
   and the secret via `bunx wrangler secret put TURN_SECRET`.
   Verify: `curl https://your-signaling-host/turn` → JSON with `username`/`credential`.

2. **On the app** (build-time), point it at that endpoint:
   - `VITE_TURN_ENDPOINT` = `https://your-signaling-host/turn`

   The client fetches a fresh credential before each connection and **fails soft**
   to STUN-only if the endpoint is down — a TURN outage never blocks pairing.

### Simple — static credentials (private instances)

Fine for a private/self-hosted instance. Set at build time (in your host's
build-env, or a gitignored `.env.production.local` — Vite loads `VITE_*`):

```bash
# A STUN list + one TURN server
VITE_STUN_URLS="stun:stun.l.google.com:19302"
VITE_TURN_URLS="turn:turn.your-domain:3478,turns:turn.your-domain:5349"
VITE_TURN_USERNAME="…"
VITE_TURN_CREDENTIAL="…"

# …or full control (multiple servers, any provider shape):
VITE_ICE_SERVERS='[{"urls":"stun:stun.l.google.com:19302"},{"urls":["turn:turn.your-domain:3478"],"username":"…","credential":"…"}]'
```

### Where to get a TURN server (all vendor-neutral)

- **Self-host coturn** — your own, independent of any provider:
  `docker compose --profile turn up -d` (edit
  [infra/coturn/turnserver.conf](infra/coturn/turnserver.conf) first — realm,
  `external-ip`, and a strong `static-auth-secret` that matches `TURN_SECRET`
  above — and open UDP 3478 + the relay port range on your firewall).
- **A managed provider** — metered.ca, Twilio, Cloudflare Calls, etc. Use their
  credentials via the static env, or their REST endpoint via `VITE_TURN_ENDPOINT`.

---

## Static hosting notes (any host)

The app is a single-page PWA and its pairing links are **path routes**
(`/r/<roomId>#<secret>`), so every deep link must fall back to `index.html`:

- **Cloudflare:** already handled, by `wrangler.toml` (Workers) or by default (Pages).
- **Netlify:** a `public/_redirects` file containing `/* /index.html 200`. Don't commit
  it if you also deploy to Cloudflare Workers, where it would catch every file.
- **Vercel:** a `vercel.json` with a catch-all rewrite to `/index.html`.
- **nginx:** `try_files $uri /index.html;`
- **Caddy:** `try_files {path} /index.html`
- **GitHub Pages:** copy `dist/index.html` to `dist/404.html` after building.

Serve over **HTTPS** — required for the service worker, camera/QR, and `wss://`.

---

## Why this stays cheap and portable

- **No file ever touches a server** — the transfer is direct P2P, E2E-encrypted.
- **Signaling carries only tiny introductions**, and the socket drops the moment
  the P2P link is up (§3) — minimal CPU/bandwidth wherever it runs.
- **The app is static** — free/cheap on any host, cache-friendly, offline-capable.
- **No vendor lock-in** — signaling and STUN/TURN are all URLs/config; swap them
  without touching code.
