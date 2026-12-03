import { useSyncExternalStore } from 'react'
import { AIRPORT } from '../config/config'
import { FeedPipeline } from '../domain/tracking/pipeline'
import { procedureMatcher } from '../domain/procedures/matcher'
import type { GroundTracker } from '../domain/tracking/groundTracker'
import type { Tracker } from '../domain/tracking/tracker'
import type { Feed } from '../hooks/useAircraftFeed'
import { desktop, type RecordingMeta } from '../services/desktop'
import { Player } from '../services/recording/player'
import { WeatherTrack } from '../services/recording/weatherTrack'
import { scanMovements, type Movement } from '../services/recording/movements'
import { localStore } from '../services/storage'
import { setPlaybackWeather } from './playbackWeather'
import { setSimRate } from './simClock'

/**
 * Playing a recording back (see Player): which one, how fast, where it's got
 * to, and the board and stats it's showing in place of the live feed's. The
 * maps show it through the same trackers as live; switching either way starts
 * them afresh. The live feed keeps polling meanwhile (and recording, if a
 * recording's running), so the board and stats are current on the way back.
 * The weather it recorded shows in place of the live weather; what it didn't
 * is left out (playbackWeather.ts).
 */

/** Playback speeds offered, times real time. */
export const SPEEDS = [1, 2, 5, 10, 30, 60, 120, 300, 600] as const
const SPEED_KEY = 'playback:speed'
const LOOP_KEY = 'playback:loop'
const NO_LAYERS = { airportWeather: false, radar: false, clouds: false }
/** The board and stats are handed to the page at most this often (each poll still updates them). */
const FEED_EVERY_MS = 250

export interface PlaybackView {
  meta: RecordingMeta
  /** For another airport than the one showing (it plays, but over the wrong map). */
  otherAirport: boolean
  speed: number
  paused: boolean
  ended: boolean
  /** Starts again from the beginning at the end. */
  loop: boolean
  /** Loading the part it's reached. */
  buffering: boolean
  error: string | null
  /** The recording's start and end (epoch ms). */
  start: number
  end: number
  /** The board and stats as of the last poll played, or null before the first. */
  feed: Feed | null
}

let trackers: { tracker: Tracker; ground: GroundTracker } | null = null
let player: Player | null = null
let pipeline: FeedPipeline | null = null
let weather: WeatherTrack | null = null
let view: PlaybackView | null = null
let frame = 0
let latestFeed: Feed | null = null
let feedTimer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<() => void>()

/** The recording's landings and takeoffs, oldest first, for the boards' logs; `done` once it's all been read. */
export interface PlaybackMovements {
  list: Movement[]
  done: boolean
}
const NO_MOVEMENTS: PlaybackMovements = { list: [], done: false }
let movements = NO_MOVEMENTS
let movementScan: AbortController | null = null
const movementListeners = new Set<() => void>()

function setMovements(next: PlaybackMovements) {
  movements = next
  for (const listener of movementListeners) listener()
}

function subscribeMovements(listener: () => void) {
  movementListeners.add(listener)
  return () => {
    movementListeners.delete(listener)
  }
}

export function usePlaybackMovements() {
  return useSyncExternalStore(subscribeMovements, () => movements)
}

/** The dashboard's trackers, which playback drives while a recording plays. */
export function bindPlaybackTrackers(tracker: Tracker, ground: GroundTracker) {
  trackers = { tracker, ground }
  return () => {
    if (trackers?.tracker === tracker) {
      closePlayback()
      trackers = null
    }
  }
}

export function subscribePlayback(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function notify() {
  if (view && player) {
    view = {
      ...view,
      speed: player.speed,
      paused: player.paused,
      ended: player.ended,
      loop: player.loop,
      buffering: player.buffering,
      error: player.error,
      feed: latestFeed,
    }
  }
  for (const listener of listeners) listener()
}

export function playbackView() {
  return view
}

export function usePlaybackView() {
  return useSyncExternalStore(subscribePlayback, playbackView)
}

/** A recording is open in place of the live feed. */
export function playbackActive() {
  return view !== null
}

/** Where playback has got to (epoch ms), or null when live. */
export function playbackPosition(): number | null {
  return player ? player.position() : null
}

/**
 * The time the app's showing (epoch ms): now when live, or the recording's
 * time when playing one back. For the board's clock and the stats.
 */
export function wallNow(): number {
  return player ? player.position() : Date.now()
}

/** How many times faster than real time things are happening: 1 live. */
export function timeScale(): number {
  return player && !player.paused ? player.speed : 1
}

function startAfresh(at: number) {
  if (!trackers) return
  trackers.tracker.reset()
  trackers.ground.reset()
  procedureMatcher.reset()
  pipeline?.dispose()
  pipeline = new FeedPipeline(trackers.tracker, trackers.ground, { start: at, persist: false })
}

/** Opens a recording in place of the live feed, from its start. */
export async function openRecording(meta: RecordingMeta) {
  if (!trackers || !desktop) return
  closePlayback()
  const recording = desktop.recording
  const savedSpeed = Number(localStore.getText(SPEED_KEY))
  const p = new Player(meta, (index) => recording.chunk(meta.id, index), {
    reset: startAfresh,
    deliver(snapshot, simTime) {
      if (!pipeline || player !== p) return
      const update = pipeline.process(snapshot.aircraft, snapshot.routes, simTime, snapshot.t)
      latestFeed = {
        status: {
          count: update.count,
          // Null: the "feed lost" flag only looks at the live feed.
          updatedAt: null,
          error: null,
          nextPoll: null,
          fetching: false,
          source: 'recording',
          latencyMs: null,
          avgLatencyMs: null,
          history: [],
        },
        board: update.board,
        stats: update.stats,
        boot: { steps: [], done: true, error: null },
      }
      feedTimer ??= setTimeout(() => {
        feedTimer = null
        notify()
      }, FEED_EVERY_MS)
    },
    changed: notify,
  })
  p.speed = (SPEEDS as readonly number[]).includes(savedSpeed) ? savedSpeed : 10
  p.loop = localStore.getText(LOOP_KEY) === '1'
  player = p
  latestFeed = null
  // The live weather goes at once; the recorded weather shows as it loads.
  const layers = meta.layers ?? NO_LAYERS
  setPlaybackWeather({ layers, radar: null, echoTops: null, clouds: null, metar: null, atis: [] })
  if (Object.values(layers).some(Boolean)) {
    recording
      .weatherIndex(meta.id)
      .then((index) => {
        if (player !== p) return
        weather = new WeatherTrack(index, layers, (file) => recording.weatherFrame(meta.id, file), (w) => player === p && setPlaybackWeather(w))
        weather.update(p.position())
      })
      .catch((err) => console.warn('Recorded weather unavailable:', err))
  }
  // The whole recording's landings and takeoffs, read in the background.
  const scan = new AbortController()
  movementScan = scan
  setMovements(NO_MOVEMENTS)
  scanMovements(meta, (index) => recording.chunk(meta.id, index), (list, done) => setMovements({ list, done }), scan.signal).catch((err) =>
    console.warn('Recording landings and takeoffs unavailable:', err),
  )
  view = {
    meta,
    otherAirport: meta.airport !== '' && meta.airport !== AIRPORT,
    speed: p.speed,
    paused: false,
    ended: false,
    loop: p.loop,
    buffering: true,
    error: null,
    start: p.start,
    end: p.end,
    feed: null,
  }
  notify()
  const loop = () => {
    if (player) {
      player.tick()
      weather?.update(player.position())
    }
    frame = requestAnimationFrame(loop)
  }
  frame = requestAnimationFrame(loop)
  await p.seek(p.start)
}

/** Back to the live feed. */
export function closePlayback() {
  if (!view) return
  cancelAnimationFrame(frame)
  if (feedTimer) clearTimeout(feedTimer)
  feedTimer = null
  player?.dispose()
  player = null
  weather?.dispose()
  weather = null
  movementScan?.abort()
  movementScan = null
  setMovements(NO_MOVEMENTS)
  setPlaybackWeather(null)
  pipeline?.dispose()
  pipeline = null
  latestFeed = null
  view = null
  setSimRate(1)
  if (trackers) {
    trackers.tracker.reset()
    trackers.ground.reset()
    procedureMatcher.reset()
  }
  notify()
}

export function setPlaybackSpeed(speed: number) {
  if (!player) return
  player.setSpeed(speed)
  localStore.setText(SPEED_KEY, String(speed))
  notify()
}

/** Whether it starts again from the beginning at the end. */
export function setPlaybackLoop(loop: boolean) {
  if (!player) return
  player.setLoop(loop)
  localStore.setText(LOOP_KEY, loop ? '1' : '0')
  notify()
}

export function setPlaybackPaused(paused: boolean) {
  player?.setPaused(paused)
}

export function seekPlayback(t: number) {
  void player?.seek(t)
}

/** Moves playback by `ms` (negative for back). */
export function skipPlayback(ms: number) {
  if (player) void player.seek(player.position() + ms)
}
