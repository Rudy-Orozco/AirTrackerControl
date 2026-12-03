import type { Atis } from '../../domain/weather/atis'
import type { Metar } from '../../domain/weather/metar'
import type { CloudField } from '../../rendering/map/clouds'
import type { Radar } from '../../rendering/map/radar'
import type { EchoTops } from '../api/echoTops'
import type { RecordingLayers } from '../desktop'
import type { PlaybackWeather } from '../../state/playbackWeather'
import { unpackClouds, unpackEchoTops, unpackRadar } from './weatherFrames'

type Kind = 'metar' | 'atis' | 'radar' | 'clouds' | 'echotops'
const KINDS: Kind[] = ['metar', 'atis', 'radar', 'clouds', 'echotops']

/** One line of a recording's weather index (electron/recordings.mjs). */
interface Piece {
  t: number
  kind: Kind
  /** METAR and ATIS: the piece itself. */
  data?: unknown
  /** Frames: the file it's in. */
  file?: string
}

type Value = Metar | Atis[] | Radar | CloudField | EchoTops | null

/** Decoded frames kept, the latest used first out. */
const KEEP_FRAMES = 12

/**
 * A recording's weather through time, for playback: at each moment, the
 * newest piece of each kind recorded up to then (before the first, the first:
 * the weather when it started). Frames load as they're reached, the next of
 * each kind ahead of time.
 */
export class WeatherTrack {
  private readonly pieces = new Map<Kind, Piece[]>(KINDS.map((k) => [k, []]))
  /** Which piece of each kind is showing (its index), and its value once loaded. */
  private readonly shown = new Map<Kind, number>()
  private readonly values = new Map<Kind, Value>()
  private readonly frames = new Map<string, Promise<Value>>()
  private readonly layers: RecordingLayers
  private readonly loadFrame: (file: string) => Promise<Uint8Array>
  private readonly onChange: (weather: PlaybackWeather) => void
  private disposed = false

  constructor(index: string, layers: RecordingLayers, loadFrame: (file: string) => Promise<Uint8Array>, onChange: (weather: PlaybackWeather) => void) {
    this.layers = layers
    this.loadFrame = loadFrame
    this.onChange = onChange
    for (const line of index.split('\n')) {
      let piece: Piece
      try {
        piece = JSON.parse(line)
      } catch {
        // The last line may have been cut off mid-write.
        continue
      }
      this.pieces.get(piece.kind)?.push(piece)
    }
    for (const list of this.pieces.values()) list.sort((a, b) => a.t - b.t)
  }

  /** The weather as of `t` (epoch ms): call as playback moves; it changes only when a new piece is reached. */
  update(t: number) {
    if (this.disposed) return
    for (const kind of KINDS) {
      const list = this.pieces.get(kind)!
      if (!list.length) continue
      const i = Math.max(lastAtOrBefore(list, t), 0)
      if (this.shown.get(kind) === i) continue
      this.shown.set(kind, i)
      const piece = list[i]
      if (!piece.file) {
        this.values.set(kind, (piece.data ?? null) as Value)
        this.publish()
      } else {
        this.frame(kind, piece.file).then(
          (value) => {
            // Still the one wanted (playback may have moved on meanwhile).
            if (this.disposed || this.shown.get(kind) !== i) return
            this.values.set(kind, value)
            this.publish()
          },
          (err) => console.warn(`Recorded ${kind} unavailable:`, err),
        )
      }
      const next = list[i + 1]
      if (next?.file) this.frame(kind, next.file).catch(() => {})
    }
  }

  dispose() {
    this.disposed = true
    this.frames.clear()
  }

  private publish() {
    this.onChange({
      layers: this.layers,
      metar: (this.values.get('metar') as Metar | undefined) ?? null,
      atis: (this.values.get('atis') as Atis[] | undefined) ?? [],
      radar: (this.values.get('radar') as Radar | undefined) ?? null,
      clouds: (this.values.get('clouds') as CloudField | undefined) ?? null,
      echoTops: (this.values.get('echotops') as EchoTops | undefined) ?? null,
    })
  }

  private frame(kind: Kind, file: string): Promise<Value> {
    let pending = this.frames.get(file)
    if (pending) {
      // Used again: to the back of the queue out.
      this.frames.delete(file)
      this.frames.set(file, pending)
      return pending
    }
    pending = this.loadFrame(file).then((bytes): Promise<Value> => (kind === 'radar' ? unpackRadar(bytes) : kind === 'clouds' ? unpackClouds(bytes) : unpackEchoTops(bytes)))
    // A failed one's forgotten, so it's tried again next time.
    pending.catch(() => this.frames.delete(file))
    this.frames.set(file, pending)
    while (this.frames.size > KEEP_FRAMES) this.frames.delete(this.frames.keys().next().value!)
    return pending
  }
}

/** The index of the last piece at or before `t`, or -1. */
function lastAtOrBefore(list: Piece[], t: number) {
  let lo = 0
  let hi = list.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (list[mid].t <= t) {
      found = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return found
}
