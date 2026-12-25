import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { holdWakeLock } from './wake-lock'

class FakeSentinel extends EventTarget {
  released = false
  async release() {
    this.released = true
    this.dispatchEvent(new Event('release'))
  }
}

let page: EventTarget & { visibilityState: string }
let granted: FakeSentinel[]
const request = vi.fn()
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const held = () => granted.filter((lock) => !lock.released).length

function show(visibilityState: 'visible' | 'hidden') {
  page.visibilityState = visibilityState
  page.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  granted = []
  request.mockReset().mockImplementation(async () => {
    const lock = new FakeSentinel()
    granted.push(lock)
    return lock
  })
  page = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  vi.stubGlobal('document', page)
  vi.stubGlobal('navigator', { wakeLock: { request } })
})
afterEach(() => vi.unstubAllGlobals())

describe('holdWakeLock', () => {
  it('holds one lock until released', async () => {
    const release = holdWakeLock()
    page.dispatchEvent(new Event('click')) // while the request is in flight
    await settle()
    page.dispatchEvent(new Event('click')) // while already held
    await settle()
    expect(request).toHaveBeenCalledOnce()
    expect(held()).toBe(1)
    release()
    expect(held()).toBe(0)
  })

  it('takes the lock again when the user comes back to the page', async () => {
    const release = holdWakeLock()
    await settle()
    show('hidden')
    await granted[0]?.release() // what the browser does on hide
    await settle()
    expect(request).toHaveBeenCalledOnce() // never asks while hidden
    show('visible')
    await settle()
    expect(held()).toBe(1)
    release()
  })

  it('tries again on a tap after being refused', async () => {
    request.mockRejectedValueOnce(new Error('NotAllowedError'))
    const release = holdWakeLock()
    await settle()
    expect(held()).toBe(0)
    page.dispatchEvent(new Event('click'))
    await settle()
    expect(held()).toBe(1)
    release()
  })

  it('does not leak a lock granted after the release', async () => {
    const release = holdWakeLock()
    release()
    await settle()
    expect(granted).toHaveLength(1)
    expect(held()).toBe(0)
    show('visible')
    await settle()
    expect(request).toHaveBeenCalledOnce()
  })

  it('does nothing where the API is missing', () => {
    vi.stubGlobal('navigator', {})
    expect(() => holdWakeLock()()).not.toThrow()
  })
})
