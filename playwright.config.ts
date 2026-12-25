import { defineConfig } from '@playwright/test'

/**
 * Playwright E2E (CLAUDE.md §9): the only way to honestly verify the browser-
 * only pieces (WebRTC binding + real DataChannel transfer). Starts the Vite dev
 * server and the Bun signaling server, then drives two Chromium pages through a
 * real encrypted transfer. The mDNS flag exposes loopback ICE candidates so two
 * contexts on the same machine can connect without external STUN.
 *
 * `E2E_PROD=1` (`bun run test:e2e:prod`) tests the real build instead: minified,
 * with the CSP and the Workbox service worker, neither of which exists in dev.
 */
const prod = process.env.E2E_PROD === '1'
const appPort = prod ? 4173 : 5173

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  // The raw-channel harness page is dev-only; the CSP is build-only.
  testIgnore: prod ? '**/transfer.spec.ts' : '**/csp.spec.ts',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${appPort}`,
  },
  projects: [
    {
      name: 'chromium',
      use: {
        browserName: 'chromium',
        launchOptions: {
          args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
        },
      },
    },
  ],
  webServer: [
    {
      command: prod
        ? `bunx vite preview --outDir node_modules/.tmp/e2e-dist --port ${appPort} --strictPort`
        : `bunx vite --port ${appPort} --strictPort`,
      url: `http://localhost:${appPort}`,
      reuseExistingServer: true,
      timeout: 60_000,
    },
    {
      command: 'bun signaling/server.ts',
      url: 'http://localhost:8787/health',
      reuseExistingServer: true,
      timeout: 30_000,
    },
  ],
})
