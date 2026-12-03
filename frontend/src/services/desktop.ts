/**
 * What the desktop app (Electron) adds to the page through electron/preload.cjs.
 * Undefined in a normal browser.
 */
export interface DesktopBridge {
  /** +1 zooms in a step, -1 out, 0 back to 100%. Resolves to the new zoom factor. */
  zoom(direction: number): Promise<number>
  zoomFactor(): Promise<number>
  /** Calls back with the zoom factor whenever it changes; returns a function to stop. */
  onZoom(callback: (factor: number) => void): () => void
  /** Shuts the app down. */
  quit(): Promise<void>
  /** Where updating has got to. */
  updateStatus(): Promise<UpdateStatus>
  /** Looks for a new release now (it downloads by itself, then counts down to installing); resolves to the status after. */
  checkForUpdates(): Promise<UpdateStatus>
  /** Installs a downloaded update now (the app restarts). */
  installUpdate(): Promise<UpdateStatus>
  /** Puts off a downloaded update's countdown, while there are deferrals left; resolves to the status after. */
  deferUpdate(): Promise<UpdateStatus>
  /** Calls back with the status whenever it changes; returns a function to stop. */
  onUpdateStatus(callback: (status: UpdateStatus) => void): () => void
  /** Recordings of the aircraft feed (electron/recordings.mjs). */
  recording: RecordingBridge
}

/** Recording the feed to disk, and reading recordings back for playback. */
export interface RecordingBridge {
  status(): Promise<RecordingStatus>
  /** Calls back whenever a recording starts, stops or gets another poll; returns a function to stop. */
  onStatus(callback: (status: RecordingStatus) => void): () => void
  /** Starts recording for `durationMs` (required, 1 minute to 7 days); it stops by itself at the end. */
  start(options: {
    durationMs: number
    name?: string
    airport: string
    center: { lat: number; lon: number }
    pollMs: number
    layers: RecordingLayers
  }): Promise<RecordingStatus>
  /** Stops the recording early, keeping what it got. */
  stop(): Promise<RecordingStatus>
  /** One poll to keep: when it arrived (epoch ms) and its line (src/services/recording/format.ts). Ignored when not recording. */
  add(snapshot: { t: number; line: string }): void
  /** A piece of weather to keep (when its layer is being recorded): small ones as JSON text, frames packed (weatherFrames.ts). */
  addWeather(piece: { t: number; kind: 'metar' | 'atis'; data: string } | { t: number; kind: 'radar' | 'clouds' | 'echotops'; bytes: Uint8Array }): void
  /** A recording's weather index, one piece per line ('' if it has none). */
  weatherIndex(id: string): Promise<string>
  /** One weather frame of a recording, as it was packed. */
  weatherFrame(id: string, file: string): Promise<Uint8Array>
  /** Every recording kept, newest first. */
  list(): Promise<RecordingMeta[]>
  /** One chunk of a recording, one poll per line. */
  chunk(id: string, index: number): Promise<string>
  remove(id: string): Promise<void>
  /** Opens the recording's folder (or, with no id, the recordings folder) in the file manager. */
  reveal(id?: string): Promise<void>
}

export interface RecordingStatus {
  /** The recording running, or null. */
  active: {
    id: string
    name: string | null
    startedAt: number
    /** When it stops by itself (epoch ms). */
    endsAt: number
    /** Polls kept so far, and their size on disk. */
    snapshots: number
    bytes: number
    layers: RecordingLayers
  } | null
}

/** The optional weather a recording keeps along with the traffic. */
export interface RecordingLayers {
  /** The airport's METAR and ATIS. */
  airportWeather: boolean
  /** The radar, with its echo tops (for the 3D map's rain). */
  radar: boolean
  /** The satellite's clouds. */
  clouds: boolean
}

/** A recording, as kept in its meta.json. */
export interface RecordingMeta {
  version: number
  id: string
  name: string | null
  airport: string
  center: { lat: number; lon: number } | null
  pollMs: number | null
  startedAt: number
  /** When it was set to stop by itself. */
  endsAt: number
  /** When it did stop, or null while it runs. */
  endedAt: number | null
  /** complete: ran its full length; stopped: stopped early; interrupted: the app closed unexpectedly. */
  state: 'recording' | 'complete' | 'stopped' | 'interrupted'
  snapshots: number
  bytes: number
  /** Each CHUNK_MS stretch: its index (from the start), first and last poll times, and how many polls. */
  chunks: { index: number; from: number; to: number; count: number; bytes?: number }[]
  /** The weather it keeps (missing in recordings made before weather could be). */
  layers?: RecordingLayers
  /** Per kind of weather kept: how many pieces, and their size on disk. */
  weather?: Partial<Record<'metar' | 'atis' | 'radar' | 'clouds' | 'echotops', { count: number; bytes: number }>>
}

/** Where the desktop app's updating has got to (electron/main.mjs). */
export interface UpdateStatus {
  /** unavailable: not the installed copy (development, the zip or a local build), so it doesn't update itself. */
  state: 'unavailable' | 'idle' | 'checking' | 'latest' | 'downloading' | 'ready' | 'deferred' | 'installing' | 'error'
  /** The version running. */
  version: string
  /** The app file running, to tell an installed copy from another. */
  exe?: string
  /** Where the installed copy is, when this isn't it (Windows). */
  installedAt?: string | null
  /** The version being downloaded or installed. */
  next?: string
  percent?: number
  /** ready: when it installs (epoch ms) unless put off. */
  installAt?: number
  /** deferred: when the countdown starts again (epoch ms). */
  promptAt?: number
  /** ready and deferred: how many more times it can be put off. */
  defersLeft?: number
  message?: string
}

export const desktop: DesktopBridge | undefined = (window as Window & { desktop?: DesktopBridge }).desktop
