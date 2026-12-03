import { useSyncExternalStore } from 'react'
import type { Atis } from '../domain/weather/atis'
import type { Metar } from '../domain/weather/metar'
import type { EchoTops } from '../services/api/echoTops'
import type { RecordingLayers } from '../services/desktop'
import type { CloudField } from '../rendering/map/clouds'
import type { Radar } from '../rendering/map/radar'

/**
 * The weather a recording shows as it plays back, in place of the live
 * weather: what it recorded, as of the time it's got to. What it didn't
 * record is null (or empty), so the maps and strips leave it out rather than
 * showing today's. Null when live. Set by playback.ts; read by the map layers
 * (mapLayers.ts), the METAR and ATIS hooks, and the maps' cloud and rain
 * switches. Imports nothing that loads, so all of those can read it.
 */
export interface PlaybackWeather {
  /** What the recording kept. */
  layers: RecordingLayers
  radar: Radar | null
  echoTops: EchoTops | null
  clouds: CloudField | null
  metar: Metar | null
  atis: Atis[]
}

let weather: PlaybackWeather | null = null
const listeners = new Set<() => void>()

export function playbackWeather() {
  return weather
}

export function setPlaybackWeather(next: PlaybackWeather | null) {
  weather = next
  for (const listener of listeners) listener()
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

/**
 * Whether a map shows its clouds, or the 3D map its rain: per its setting when
 * live; while a recording plays, whether the recording kept them (the clouds;
 * the radar, for the rain), whatever the setting.
 */
export function weatherShown(layer: 'clouds' | 'rain', setting: boolean) {
  if (!weather) return setting
  return layer === 'clouds' ? weather.layers.clouds : weather.layers.radar
}
