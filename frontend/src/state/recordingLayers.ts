import type { RecordingLayers } from '../services/desktop'

/**
 * Which weather the recording running is keeping (none when not recording).
 * Set by recorder.ts; read by the loaders (clouds.ts), which keep loading a
 * layer that's being recorded even while no map shows it. Imports nothing
 * that loads, so the loaders can read it without a cycle.
 */
let layers: RecordingLayers | null = null

export function setRecordingLayers(next: RecordingLayers | null) {
  layers = next
}

export function recordingWants(layer: keyof RecordingLayers): boolean {
  return layers?.[layer] === true
}
