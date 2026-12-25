import { createSocket, type Socket } from 'node:dgram'
import { readFileSync } from 'node:fs'
import { type Browser, expect, type Page, test } from '@playwright/test'

/**
 * A network the test can unplug. Browser offline modes don't touch WebRTC, so
 * every ICE candidate is rewritten to go through these UDP forwarders, and
 * `cut` makes them swallow everything — what a phone losing Wi-Fi looks like.
 */
class Network {
  cut = false
  bytes = 0
  /** Unplug by itself once this many bytes have passed. */
  cutAfter = Number.POSITIVE_INFINITY
  private readonly sockets: Socket[] = []

  private async open(ip: string): Promise<Socket> {
    const socket = createSocket('udp4')
    this.sockets.push(socket)
    socket.on('error', () => {}) // e.g. the browser already closed that port
    await new Promise<void>((resolve) => socket.bind(0, ip, resolve))
    return socket
  }

  private pass(size: number): boolean {
    this.bytes += size
    if (this.bytes > this.cutAfter) this.cut = true
    return !this.cut
  }

  /** A port that forwards to ip:port, with replies finding their way back. */
  async forward(ip: string, port: number): Promise<number> {
    const front = await this.open(ip)
    const backs = new Map<number, Promise<Socket>>()
    front.on('message', async (data, from) => {
      if (!this.pass(data.length)) return
      let back = backs.get(from.port)
      if (!back) {
        back = this.open(ip).then((socket) => {
          socket.on('message', (reply) => {
            if (this.pass(reply.length)) {
              front.send(reply, from.port, from.address)
            }
          })
          return socket
        })
        backs.set(from.port, back)
      }
      ;(await back).send(data, port, ip)
    })
    return front.address().port
  }

  async attach(page: Page): Promise<void> {
    await page.exposeFunction('setuForward', (ip: string, port: number) =>
      this.forward(ip, port),
    )
    await page.addInitScript(() => {
      const { setuForward } = window as unknown as {
        setuForward: (ip: string, port: number) => Promise<number>
      }
      const proto = RTCPeerConnection.prototype
      const original = proto.setRemoteDescription as (
        this: RTCPeerConnection,
        description: RTCSessionDescriptionInit,
      ) => Promise<void>
      proto.setRemoteDescription = async function (
        this: RTCPeerConnection,
        description: RTCSessionDescriptionInit,
      ) {
        const lines: string[] = []
        for (const line of (description.sdp ?? '').split('\r\n')) {
          if (!line.startsWith('a=candidate:')) {
            lines.push(line)
            continue
          }
          const field = line.split(' ')
          const ip = field[4] ?? ''
          const direct =
            field[2]?.toLowerCase() === 'udp' && field[7] === 'host'
          if (!direct || ip.includes(':') || ip.endsWith('.local')) continue
          field[5] = String(await setuForward(ip, Number(field[5])))
          lines.push(field.join(' '))
        }
        return original.call(this, {
          type: description.type,
          sdp: lines.join('\r\n'),
        })
      }
    })
  }

  close(): void {
    for (const socket of this.sockets) socket.close()
  }
}

async function pair(browser: Browser, network: Network, payload: Buffer) {
  const contexts = [await browser.newContext(), await browser.newContext()]
  const [sender, receiver] = await Promise.all(contexts.map((c) => c.newPage()))
  if (!sender || !receiver) throw new Error('missing page')
  await network.attach(sender)
  await network.attach(receiver)

  await sender.goto('/')
  await sender.getByTestId('file-input').setInputFiles({
    name: 'big.bin',
    mimeType: 'application/octet-stream',
    buffer: payload,
  })
  await sender.getByTestId('send-files').click()
  const link = await sender
    .getByTestId('pairing-link')
    .textContent({ timeout: 15_000 })
  if (!link) throw new Error('no pairing link appeared')
  await receiver.goto(link)
  await expect(receiver.getByTestId('accept')).toBeVisible({ timeout: 20_000 })
  const close = async () => {
    await Promise.all(contexts.map((c) => c.close()))
    network.close()
  }
  return { sender, receiver, close }
}

test('a transfer survives losing the network halfway', async ({ browser }) => {
  test.setTimeout(150_000)
  const payload = Buffer.alloc(12 * 1024 * 1024)
  for (let i = 0; i < payload.length; i++)
    payload[i] = (i * 31 + (i >> 12)) & 255
  const network = new Network()
  const { sender, receiver, close } = await pair(browser, network, payload)

  network.cutAfter = network.bytes + 2 * 1024 * 1024
  const downloading = receiver.waitForEvent('download', { timeout: 120_000 })
  await receiver.getByTestId('accept').click()

  // Both notice by themselves, and neither loses its place.
  for (const page of [sender, receiver]) {
    await expect(page.getByTestId('reconnecting')).toBeVisible({
      timeout: 40_000,
    })
    await expect(page.getByTestId('phase')).toHaveText('transferring')
  }
  expect(network.cut).toBe(true)

  network.cutAfter = Number.POSITIVE_INFINITY
  network.cut = false
  await expect(sender.getByText('Delivered!')).toBeVisible({ timeout: 60_000 })
  const saved = readFileSync(await (await downloading).path())
  expect(Buffer.compare(saved, payload)).toBe(0)
  await close()
})

test('a peer that leaves on purpose is reported at once', async ({
  browser,
}) => {
  const network = new Network()
  const { sender, receiver, close } = await pair(
    browser,
    network,
    Buffer.from('hello'),
  )
  await receiver.goto('about:blank')
  await expect(sender.getByTestId('phase')).toHaveText('error', {
    timeout: 5000,
  })
  await close()
})
