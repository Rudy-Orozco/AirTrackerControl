import { AIRPORT_PRESET, ATIS, METAR } from '../../config/config'
import { watchClouds, type CloudField } from '../../rendering/map/clouds'
import { loadRadar, MAP_BOUNDS, RADAR_AVAILABLE } from '../../rendering/map/radar'
import { setRecordingLayers } from '../../state/recordingLayers'
import { fetchAtis } from '../api/atis'
import { fetchEchoTops } from '../api/echoTops'
import { fetchMetar } from '../api/metar'
import { desktop, type RecordingStatus } from '../desktop'
import { packClouds, packEchoTops, packRadar } from './weatherFrames'

/** A new radar scan comes every 2 minutes; one every 4 is kept (at 60x playback that's a frame every 4 seconds). */
const RADAR_EVERY_MS = 4 * 60_000
/** Retry a failed load after this long. */
const RETRY_MS = 60_000

let running: { id: string; stop: () => void } | null = null

/**
 * Keeps the weather the recording running asked for (see RecordingLayers):
 * loads it on its own schedule, whatever the maps are showing, and hands each
 * new piece to the app, skipping repeats. Called whenever the recording
 * status changes; starts, switches or stops to match.
 */
export function syncWeatherCapture(active: RecordingStatus['active']) {
  if (running && running.id === active?.id) return
  running?.stop()
  running = null
  setRecordingLayers(active?.layers ?? null)
  if (!active || !desktop) return
  const { layers } = active
  const stops: (() => void)[] = []
  if (layers.airportWeather) stops.push(captureAirportWeather())
  if (layers.radar && RADAR_AVAILABLE) stops.push(captureRadar())
  if (layers.clouds) stops.push(captureClouds())
  running = { id: active.id, stop: () => stops.forEach((s) => s()) }
}

/** Runs `load` now and every `everyMs` (sooner after a failure), until stopped. */
function every(everyMs: number, name: string, load: (signal: AbortSignal) => Promise<void>) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout>
  const run = async () => {
    let delay = everyMs
    try {
      await load(controller.signal)
    } catch (err) {
      if (controller.signal.aborted) return
      console.warn(`Recording ${name}:`, err)
      delay = Math.min(everyMs, RETRY_MS)
    }
    timer = setTimeout(run, delay)
  }
  run()
  return () => {
    controller.abort()
    clearTimeout(timer)
  }
}

/** The airport's METAR and ATIS, each time they change. */
function captureAirportWeather() {
  let lastMetar = ''
  let lastAtis = ''
  const stopMetar = every(METAR.refreshMs, 'METAR', async (signal) => {
    const metar = await fetchMetar(AIRPORT_PRESET.icao, signal)
    const data = JSON.stringify(metar)
    if (!metar || data === lastMetar) return
    lastMetar = data
    desktop!.recording.addWeather({ t: Date.now(), kind: 'metar', data })
  })
  const stopAtis = every(ATIS.refreshMs, 'ATIS', async (signal) => {
    const data = JSON.stringify(await fetchAtis(AIRPORT_PRESET.icao, signal))
    if (data === lastAtis) return
    lastAtis = data
    desktop!.recording.addWeather({ t: Date.now(), kind: 'atis', data })
  })
  return () => {
    stopMetar()
    stopAtis()
  }
}

/** The radar, and the echo tops the 3D map's rain stands up from, each new scan. */
function captureRadar() {
  let lastRadar: number | null = null
  let lastTops: number | null = null
  return every(RADAR_EVERY_MS, 'radar', async (signal) => {
    const radar = await loadRadar(signal)
    const time = radar.validTime?.getTime() ?? Date.now()
    if (time !== lastRadar) {
      lastRadar = time
      desktop!.recording.addWeather({ t: Date.now(), kind: 'radar', bytes: await packRadar(radar) })
    }
    // Optional: the radar's kept without them.
    const tops = await fetchEchoTops(MAP_BOUNDS, signal).catch((err) => {
      if (signal.aborted) throw err
      console.warn('Recording echo tops:', err)
      return null
    })
    if (tops && tops.time.getTime() !== lastTops) {
      lastTops = tops.time.getTime()
      desktop!.recording.addWeather({ t: Date.now(), kind: 'echotops', bytes: await packEchoTops(tops) })
    }
  })
}

/** The clouds, each time the satellite or the cloud bases the airports report change. */
function captureClouds() {
  let last = ''
  let stopped = false
  const stop = watchClouds((field: CloudField | null) => {
    if (!field || stopped) return
    const key = `${field.satelliteTime?.getTime() ?? ''} ${JSON.stringify(field.layers)}`
    // Nothing worth keeping until the satellite's in, unless there's no satellite here at all.
    if (key === last || (!field.satelliteTime && field.bands.every((b) => b === null) && field.layers.every((l) => l.length === 0))) return
    last = key
    packClouds(field).then(
      (bytes) => !stopped && desktop!.recording.addWeather({ t: Date.now(), kind: 'clouds', bytes }),
      (err) => console.warn('Recording clouds:', err),
    )
  })
  return () => {
    stopped = true
    stop()
  }
}
