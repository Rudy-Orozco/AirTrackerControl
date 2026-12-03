import type { RecordingMeta } from '../desktop'
import { advanceSimTo, setSimRate, simNow } from '../../state/simClock'
import { readChunk, type Snapshot } from './format'

/** After a seek, this many polls up to the new time are played in at once, so aircraft are there straight away (the delayed view needs 2 or 3). */
const WARMUP = 3
/**
 * Polls falling due in one frame (a slow frame at high speed): only the last
 * WARMUP are played, the rest skipped. More than this many at once (the window
 * was hidden a while), it seeks instead.
 */
const MAX_DUE = 200

export interface PlayerHooks {
  /** Start the trackers afresh: playback is about to jump, playing on from `at` (epoch ms). */
  reset(at: number): void
  /** Play one poll, at `simTime` on the trackers' clock. */
  deliver(snapshot: Snapshot, simTime: number): void
  /** Something the timebar shows changed (playing, buffering, ended, an error). */
  changed(): void
}

/**
 * Plays a recording back through the trackers. Its time runs on the simClock
 * (simClock.ts), whose rate it sets: the speed, or 0 while paused, loading a
 * chunk, or at the end. Each poll is played when the clock reaches the time it
 * was recorded; chunks load as they're reached, with the next one ahead.
 * Call tick() every frame.
 */
export class Player {
  readonly start: number
  readonly end: number
  speed = 1
  paused = false
  ended = false
  /** At the end, start again from the beginning. */
  loop = false
  error: string | null = null
  private loaded = new Map<number, Snapshot[]>()
  private loading = new Map<number, Promise<Snapshot[]>>()
  /** The next poll to play: position in meta.chunks, and index within that chunk. Null at the end. */
  private cursor: { p: number; i: number } | null = null
  /** Recording time = recAnchor + (simNow() - simAnchor). */
  private recAnchor: number
  private simAnchor = simNow()
  /** Loads or seeks under way: the clock holds still meanwhile. */
  private busy = 0
  /** Bumped by each seek, so an older one still loading gives way. */
  private seeks = 0
  private disposed = false
  readonly meta: RecordingMeta
  private readonly load: (chunkIndex: number) => Promise<string>
  private readonly hooks: PlayerHooks

  constructor(meta: RecordingMeta, load: (chunkIndex: number) => Promise<string>, hooks: PlayerHooks) {
    this.meta = meta
    this.load = load
    this.hooks = hooks
    this.start = meta.chunks[0]?.from ?? meta.startedAt
    this.end = Math.max(this.start, meta.chunks.at(-1)?.to ?? meta.endedAt ?? meta.startedAt)
    this.recAnchor = this.start
  }

  /** The recording time showing now (epoch ms). */
  position(): number {
    return Math.min(Math.max(this.recAnchor + (simNow() - this.simAnchor), this.start), this.end)
  }

  get buffering() {
    return this.busy > 0
  }

  setSpeed(speed: number) {
    this.speed = speed
    this.applyRate()
  }

  setLoop(loop: boolean) {
    this.loop = loop
    // Already stopped at the end: carry on round.
    if (loop && this.ended && !this.paused) void this.seek(this.start)
  }

  setPaused(paused: boolean) {
    // Playing from the end starts again from the beginning.
    if (!paused && this.ended) {
      this.paused = false
      void this.seek(this.start)
      return
    }
    this.paused = paused
    this.applyRate()
    this.hooks.changed()
  }

  /** Moves playback to `t` (epoch ms): the trackers start afresh, with the few polls before it played in. */
  async seek(t: number) {
    const seek = ++this.seeks
    this.busy++
    this.applyRate()
    this.hooks.changed()
    try {
      t = Math.min(Math.max(t, this.start), this.end)
      const chunks = this.meta.chunks
      if (!chunks.length) {
        this.cursor = null
        return
      }
      // The last chunk starting at or before t.
      let p = 0
      while (p + 1 < chunks.length && chunks[p + 1].from <= t) p++
      const snapshots = await this.get(p)
      if (seek !== this.seeks || this.disposed) return
      let k = -1
      while (k + 1 < snapshots.length && snapshots[k + 1].t <= t) k++

      // The polls just before t, oldest first, reaching back into the chunk before if need be.
      const warm: Snapshot[] = []
      let [cp, ci] = [p, k]
      while (warm.length < WARMUP) {
        if (ci < 0) {
          if (cp === 0) break
          const prev = await this.get(--cp)
          if (seek !== this.seeks || this.disposed) return
          ci = prev.length - 1
          continue
        }
        warm.unshift(this.loaded.get(cp)![ci--])
      }

      this.recAnchor = warm[0]?.t ?? t
      this.hooks.reset(this.recAnchor)
      this.ended = false
      this.simAnchor = simNow()
      for (const s of warm) {
        const at = this.simTimeOf(s.t)
        advanceSimTo(at)
        this.hooks.deliver(s, at)
      }
      advanceSimTo(this.simTimeOf(t))
      this.cursor = { p, i: k + 1 }
      this.error = null
    } catch (err) {
      if (seek === this.seeks) this.error = err instanceof Error ? err.message : String(err)
    } finally {
      this.busy--
      this.applyRate()
      this.hooks.changed()
    }
  }

  /** Plays the polls the clock has reached. Call every frame. */
  tick() {
    if (this.busy > 0 || this.disposed || this.error) return
    const now = this.recAnchor + (simNow() - this.simAnchor)
    const due: Snapshot[] = []
    while (this.cursor) {
      const { p, i } = this.cursor
      const chunk = this.loaded.get(p)
      if (!chunk) {
        // Not loaded yet: hold the clock till it is.
        this.wait(p)
        break
      }
      if (i >= chunk.length) {
        this.cursor = p + 1 < this.meta.chunks.length ? { p: p + 1, i: 0 } : null
        continue
      }
      const s = chunk[i]
      if (s.t > now) break
      due.push(s)
      this.cursor.i++
      if (due.length > MAX_DUE) {
        void this.seek(now)
        return
      }
    }
    for (const s of due.slice(-WARMUP)) this.hooks.deliver(s, this.simTimeOf(s.t))

    if (this.cursor) {
      // The next chunk ahead, so it's ready when reached; and only the ones near drop out of memory.
      const p = this.cursor.p
      if (p + 1 < this.meta.chunks.length) void this.get(p + 1).catch(() => {})
      for (const q of this.loaded.keys()) if (q < p - 1 || q > p + 1) this.loaded.delete(q)
    }
    if (now >= this.end && this.loop && this.meta.chunks.length) {
      void this.seek(this.start)
      return
    }
    if (now >= this.end && !this.ended) {
      this.ended = true
      this.applyRate()
      this.hooks.changed()
    }
  }

  dispose() {
    this.disposed = true
    this.seeks++
  }

  private simTimeOf(t: number) {
    return this.simAnchor + (t - this.recAnchor)
  }

  private applyRate() {
    if (this.disposed) return
    setSimRate(this.paused || this.ended || this.busy > 0 ? 0 : this.speed)
  }

  /** Holds the clock while chunk `p` loads. */
  private wait(p: number) {
    if (this.loading.has(p) && this.busy > 0) return
    this.busy++
    this.applyRate()
    this.hooks.changed()
    this.get(p)
      .catch((err) => {
        this.error = err instanceof Error ? err.message : String(err)
      })
      .finally(() => {
        this.busy--
        this.applyRate()
        this.hooks.changed()
      })
  }

  /** Chunk `p` (its position in meta.chunks), loading it if need be. */
  private get(p: number): Promise<Snapshot[]> {
    const done = this.loaded.get(p)
    if (done) return Promise.resolve(done)
    let pending = this.loading.get(p)
    if (!pending) {
      pending = this.load(this.meta.chunks[p].index)
        .then((text) => {
          const snapshots = readChunk(text)
          if (!this.disposed) this.loaded.set(p, snapshots)
          return snapshots
        })
        .finally(() => this.loading.delete(p))
      this.loading.set(p, pending)
    }
    return pending
  }
}
