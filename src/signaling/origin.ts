/**
 * Origin allowlist shared by both signaling runtimes (`ALLOWED_ORIGINS`,
 * comma-separated; unset ⇒ open to everyone). It stops *other websites* from
 * using a relay or its TURN credentials through their visitors' browsers. It is
 * not authentication: a non-browser client can send any Origin it likes.
 */

/** For WebSocket upgrades, where browsers always send an Origin. */
export function originAllowed(
  origin: string | null,
  allowed?: string,
): boolean {
  if (!allowed) return true
  if (!origin) return false
  return allowed.split(',').some((entry) => entry.trim() === origin)
}

/** For plain GETs: browsers omit Origin on same-origin ones, so allow that. */
export function originBlocked(
  origin: string | null,
  allowed?: string,
): boolean {
  return origin !== null && !originAllowed(origin, allowed)
}

/**
 * CORS headers for `GET /turn`. A disallowed origin gets no header at all —
 * never the literal `null`, which every sandboxed iframe can claim.
 */
export function corsHeaders(
  origin: string | null,
  allowed?: string,
): Record<string, string> {
  if (!allowed) return { 'access-control-allow-origin': '*' }
  if (origin && originAllowed(origin, allowed)) {
    return { 'access-control-allow-origin': origin, vary: 'Origin' }
  }
  return {}
}
