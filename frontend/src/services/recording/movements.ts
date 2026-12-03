import { FlightBoard } from '../../domain/board/flightBoard'
import { FlightClassifier, type Flight } from '../../domain/tracking/flights'
import type { RecordingMeta } from '../desktop'
import { readChunk } from './format'

/** A landing or takeoff in a recording. */
export interface Movement {
  kind: 'arrival' | 'departure'
  /** When the board spotted it (epoch ms). */
  at: number
  hex: string
  flight: string
  /** Where it came from (arrival) or is headed (departure); empty if unknown. */
  city: string
  iata: string
  aircraftType: string | null
}

/**
 * Every landing and takeoff in a recording, found by running its polls
 * through a board of its own (the same one live and playback use), so the
 * log is whole whatever part of it is playing. Goes a chunk at a time,
 * giving the page a breath between, and hands over what it's found so far
 * after each. Stops early if `signal` aborts.
 */
export async function scanMovements(
  meta: RecordingMeta,
  loadChunk: (index: number) => Promise<string>,
  onProgress: (found: Movement[], done: boolean) => void,
  signal: AbortSignal,
): Promise<void> {
  const found: Movement[] = []
  const add = (kind: Movement['kind'], at: number, f: Flight) =>
    found.push({ kind, at, hex: f.hex, flight: f.callsign, city: f.counterpart?.city ?? '', iata: f.counterpart?.iata ?? '', aircraftType: f.aircraftType })
  const classifier = new FlightClassifier()
  const board = new FlightBoard({ landed: (at, f) => add('arrival', at, f), tookOff: (at, f) => add('departure', at, f) })
  for (const chunk of meta.chunks) {
    if (signal.aborted) return
    let text: string
    try {
      text = await loadChunk(chunk.index)
    } catch (err) {
      console.warn(`Recording chunk ${chunk.index} unreadable; its landings and takeoffs are left out:`, err)
      continue
    }
    if (signal.aborted) return
    for (const snapshot of readChunk(text)) board.update(classifier.classify(snapshot.aircraft, snapshot.routes), snapshot.t)
    onProgress(found.slice(), false)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  if (!signal.aborted) onProgress(found.slice(), true)
}
