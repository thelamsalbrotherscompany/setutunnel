// Signaling server URL; override with VITE_SIGNALING_URL. By default an https
// page uses /ws on its own host (the all-in-one Cloudflare deploy, or a reverse
// proxy), and an http page uses the local relay (`bun run dev:signaling`).
const envUrl = import.meta.env.VITE_SIGNALING_URL as string | undefined
const { protocol, host, hostname } = window.location

export const SIGNALING_URL =
  envUrl ||
  (protocol === 'https:'
    ? `wss://${host}/ws`
    : `ws://${hostname || 'localhost'}:8787`)
