import { useSyncExternalStore } from 'react'
import type { Atis } from '../domain/weather/atis'
import type { Metar } from '../domain/weather/metar'
import type { EchoTops } from '../services/api/echoTops'
import type { RecordingLayers } from '../services/desktop'
import { localStore } from '../services/storage'
import type { CloudField } from '../rendering/map/clouds'
import type { Radar } from '../rendering/map/radar'

/**
 * The weather a recording shows as it plays back, in place of the live
 * weather: what it recorded, as of the time it's got to. What it didn't
 * record, or what's been switched off for playback (setPlaybackLayer), is
 * null (or empty), so the maps and strips leave it out rather than showing
 * today's. Null when live. Set by playback.ts; read by the map layers
 * (mapLayers.ts), the METAR and ATIS hooks, and the maps' cloud and rain
 * switches. Imports nothing that loads, so all of those can read it.
 */
export interface PlaybackWeather {
  /** What's shown: what the recording kept, less what's switched off. */
  layers: RecordingLayers
  radar: Radar | null
  echoTops: EchoTops | null
  clouds: CloudField | null
  metar: Metar | null
  atis: Atis[]
}

export type PlaybackLayer = keyof RecordingLayers

/** What's switched off in playback, remembered between recordings. */
const OFF_KEY = 'playback:layers-off'

/** The recording's weather as set, and as shown (less what's off). */
let recorded: PlaybackWeather | null = null
let weather: PlaybackWeather | null = null
let off: Readonly<Record<PlaybackLayer, boolean>> = readOff()
const listeners = new Set<() => void>()

function readOff(): Record<PlaybackLayer, boolean> {
  const saved = localStore.getJson(OFF_KEY) as Partial<Record<PlaybackLayer, unknown>> | null
  return { airportWeather: saved?.airportWeather === true, radar: saved?.radar === true, clouds: saved?.clouds === true }
}

function apply() {
  const r = recorded
  weather = r && {
    layers: { airportWeather: r.layers.airportWeather && !off.airportWeather, radar: r.layers.radar && !off.radar, clouds: r.layers.clouds && !off.clouds },
    radar: off.radar ? null : r.radar,
    echoTops: off.radar ? null : r.echoTops,
    clouds: off.clouds ? null : r.clouds,
    metar: off.airportWeather ? null : r.metar,
    atis: off.airportWeather ? [] : r.atis,
  }
  for (const listener of listeners) listener()
}

/** The weather shown as playback goes (null when live). */
export function playbackWeather() {
  return weather
}

export function setPlaybackWeather(next: PlaybackWeather | null) {
  recorded = next
  apply()
}

/** Shows or hides a recorded layer during playback. */
export function setPlaybackLayer(layer: PlaybackLayer, on: boolean) {
  if (off[layer] === !on) return
  off = { ...off, [layer]: !on }
  localStore.setJson(OFF_KEY, off)
  apply()
}

export function subscribePlaybackWeather(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function usePlaybackWeather() {
  return useSyncExternalStore(subscribePlaybackWeather, playbackWeather)
}

/** What the playing recording kept (null when live). */
export function useRecordedLayers() {
  return useSyncExternalStore(subscribePlaybackWeather, () => recorded?.layers ?? null)
}

/** What's switched off in playback. */
export function usePlaybackLayersOff() {
  return useSyncExternalStore(subscribePlaybackWeather, () => off)
}

/**
 * Whether a map shows its clouds, or the 3D map its rain: per its setting when
 * live; while a recording plays, whether the recording kept them (the clouds;
 * the radar, for the rain) and they're not switched off, whatever the setting.
 */
export function weatherShown(layer: 'clouds' | 'rain', setting: boolean) {
  if (!weather) return setting
  return layer === 'clouds' ? weather.layers.clouds : weather.layers.radar
}
