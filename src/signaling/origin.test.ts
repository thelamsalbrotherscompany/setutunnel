import { describe, expect, it } from 'vitest'
import { corsHeaders, originAllowed, originBlocked } from './origin'

const APP = 'https://app.example'
const LIST = `${APP}, https://other.example`

describe('origin allowlist', () => {
  it('allows everyone when no list is configured', () => {
    expect(originAllowed('https://evil.example', undefined)).toBe(true)
    expect(originAllowed(null, undefined)).toBe(true)
    expect(corsHeaders(APP, undefined)).toEqual({
      'access-control-allow-origin': '*',
    })
  })

  it('admits only listed origins, matched exactly', () => {
    expect(originAllowed(APP, LIST)).toBe(true)
    expect(originAllowed('https://other.example', LIST)).toBe(true)
    expect(originAllowed('https://app.example.evil.com', LIST)).toBe(false)
    expect(originAllowed(null, LIST)).toBe(false)
  })

  it('never grants the "null" origin, which any sandboxed iframe can claim', () => {
    expect(corsHeaders('null', LIST)).not.toHaveProperty(
      'access-control-allow-origin',
    )
    expect(originBlocked('null', LIST)).toBe(true)
  })

  it('lets a same-origin GET through: browsers omit Origin on those', () => {
    expect(originBlocked(null, LIST)).toBe(false)
    expect(originBlocked('https://evil.example', LIST)).toBe(true)
  })
})
