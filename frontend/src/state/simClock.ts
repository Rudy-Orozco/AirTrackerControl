/**
 * The clock the aircraft move by (the trackers' `now`, in ms). Live, it runs
 * with performance.now(); playing a recording back, it runs at the playback
 * speed, stands still while paused, and jumps ahead when seeking, so the same
 * trackers and maps show either. It never goes back, which the trackers rely
 * on: playback rewinds by starting them afresh, not by turning this back.
 */
let rate = 1
/** simNow() = base + (performance.now() - realBase) * rate, at least `last`. */
let base = performance.now()
let realBase = base
let last = base

export function simNow(): number {
  const now = base + (performance.now() - realBase) * rate
  if (now > last) last = now
  return last
}

/** How fast it runs: 1 live, the playback speed, or 0 to hold still. */
export function setSimRate(r: number) {
  if (r === rate) return
  const now = simNow()
  base = now
  realBase = performance.now()
  rate = r
}

export function simRate() {
  return rate
}

/** Jumps ahead to `to`, if it's ahead (seeking forward through a recording). */
export function advanceSimTo(to: number) {
  const now = simNow()
  if (to <= now) return
  base += to - now
  last = to
}
