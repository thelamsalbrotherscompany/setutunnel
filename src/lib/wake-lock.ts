/**
 * Keep the screen on while a tunnel is live (CLAUDE.md §2). A phone that sleeps
 * suspends the page, which drops the connection. Best effort: where the API is
 * missing or refused (e.g. low battery) the transfer simply runs without it.
 */

/** Hold a screen wake lock until the returned function is called. */
export function holdWakeLock(): () => void {
  // Undefined on older browsers and on insecure (plain http) origins.
  const api = navigator.wakeLock as WakeLock | undefined
  if (!api) return () => {}

  let lock: WakeLockSentinel | null = null
  let requesting = false
  let stopped = false

  const acquire = async () => {
    if (lock || requesting || stopped) return
    if (document.visibilityState !== 'visible') return // would be refused
    requesting = true
    try {
      const next = await api.request('screen')
      if (stopped) {
        void next.release()
        return
      }
      lock = next
      next.addEventListener('release', () => {
        lock = null
      })
    } catch {
      // Refused for now; one of the listeners below will try again.
    } finally {
      requesting = false
    }
  }

  // Browsers drop the lock whenever the page is hidden, so take it again on
  // return. A tap is the other chance: some only grant it after one.
  const retry = () => void acquire()
  document.addEventListener('visibilitychange', retry)
  document.addEventListener('click', retry)
  retry()

  return () => {
    stopped = true
    document.removeEventListener('visibilitychange', retry)
    document.removeEventListener('click', retry)
    void lock?.release()
    lock = null
  }
}
