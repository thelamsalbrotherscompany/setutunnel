import { useEffect } from 'react'
import { holdWakeLock } from '../lib/wake-lock'

/** Keep the screen on for as long as `active` is true. */
export function useWakeLock(active: boolean): void {
  useEffect(() => (active ? holdWakeLock() : undefined), [active])
}
