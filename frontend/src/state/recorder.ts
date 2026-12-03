import { useSyncExternalStore } from 'react'
import { desktop, type RecordingStatus } from '../services/desktop'
import { LineWriter } from '../services/recording/format'
import { syncWeatherCapture } from '../services/recording/weatherCapture'
import type { Aircraft } from '../services/api/aircraft'
import type { Route } from '../services/api/routes'

/**
 * Whether the feed is being recorded (desktop app only), shared by the
 * recordings panel, the toolbar's REC button and the feed, which hands each
 * poll to captureSnapshot. The app (electron/recordings.mjs) runs the
 * recording itself, so it carries on through a reload of the page. The
 * weather it was asked to keep is loaded and handed over here too
 * (weatherCapture.ts).
 */
let status: RecordingStatus = { active: null }
let writer: { id: string; lines: LineWriter } | null = null
const listeners = new Set<() => void>()
let watching = false

function watch() {
  if (watching || !desktop) return
  watching = true
  desktop.recording.status().then(set, () => {})
  desktop.recording.onStatus(set)
}

function set(next: RecordingStatus) {
  status = next
  syncWeatherCapture(next.active)
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  watch()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function current() {
  watch()
  return status
}

export function useRecordingStatus(): RecordingStatus {
  return useSyncExternalStore(subscribe, current)
}

/** Recording needs the desktop app (it writes to disk). */
export function canRecord() {
  return desktop !== undefined
}

/** One poll of the live feed, kept if a recording's running. `t`: when it arrived (epoch ms). */
export function captureSnapshot(t: number, aircraft: Aircraft[], routes: Map<string, Route>) {
  const rec = current().active
  if (!rec || !desktop) return
  if (writer?.id !== rec.id) writer = { id: rec.id, lines: new LineWriter(rec.startedAt) }
  desktop.recording.add({ t, line: writer.lines.write(t, aircraft, routes) })
}
