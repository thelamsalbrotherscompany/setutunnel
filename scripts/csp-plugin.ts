import { createHash } from 'node:crypto'
import type { Plugin } from 'vite'

/**
 * Adds a strict Content-Security-Policy to the built index.html (CLAUDE.md §7).
 * The link-mode secret sits in this page's URL, so injected script must neither
 * run nor phone home. It is a <meta> tag, not a header, so that it holds on any
 * static host. Build only: Vite's dev server relies on inline scripts.
 */

const CHARSET = '<meta charset="UTF-8" />'

/** Origin of a configured absolute URL; null when unset or same-origin. */
function originOf(url: string | undefined): string | null {
  if (!url) return null
  const self = 'http://self.invalid'
  const { origin } = new URL(url, self)
  return origin === self ? null : origin
}

function inlineScriptHashes(html: string): string[] {
  // Browsers normalize newlines before hashing; a CRLF checkout must match.
  const normalized = html.replaceAll('\r\n', '\n')
  return [...normalized.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, body]) =>
      `'sha256-${createHash('sha256').update(body).digest('base64')}'`,
  )
}

export function buildCsp(html: string, env: Record<string, string>): string {
  const connect = [
    // Without a configured relay the app derives one from the page's host.
    originOf(env.VITE_SIGNALING_URL) ?? 'ws: wss:',
    originOf(env.VITE_TURN_ENDPOINT),
  ].filter((source) => source !== null)

  return [
    "default-src 'none'",
    ["script-src 'self'", ...inlineScriptHashes(html)].join(' '),
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    ["connect-src 'self'", ...connect].join(' '),
    "worker-src 'self'",
    "frame-src 'self'", // the /dl/ streamed-download iframe (§6E, tier 2)
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')
}

export function csp(env: Record<string, string>): Plugin {
  return {
    name: 'setu-csp',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        if (!html.includes(CHARSET)) {
          throw new Error('csp: no charset tag to anchor the policy to')
        }
        const policy = buildCsp(html, env)
        return html.replace(
          CHARSET,
          () =>
            `${CHARSET}\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`,
        )
      },
    },
  }
}
