import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { AIRPORT, CENTER, FEED } from '../../../config/config'
import { formatLocalDate, formatLocalTime } from '../../../domain/board/localTime'
import { useNow } from '../../../hooks/useNow'
import { desktop, type RecordingLayers, type RecordingMeta } from '../../../services/desktop'
import { CLOUD_COVER_AVAILABLE } from '../../../services/api/goes'
import { RADAR_AVAILABLE } from '../../../rendering/map/radar'
import { localStore } from '../../../services/storage'
import { openRecording, usePlaybackView } from '../../../state/playback'
import { useRecordingStatus } from '../../../state/recorder'
import { formatBytes, formatClock, formatSpan } from '../../../utils/duration'
import './RecordingPanel.css'

/** Lengths offered for a new recording, in minutes. */
const PRESETS = [30, 60, 180, 360, 720, 1440]
/** Longest allowed (electron/recordings.mjs agrees). */
const MAX_MINUTES = 7 * 24 * 60

/** The weather a recording can keep besides the traffic, as offered when starting one. */
const LAYER_OPTIONS: { key: keyof RecordingLayers; label: string; hint: string; available: boolean; unavailable: string }[] = [
  {
    key: 'airportWeather',
    label: 'Airport weather',
    hint: 'The METAR and ATIS strips, and the wind. Tiny.',
    available: true,
    unavailable: '',
  },
  {
    key: 'radar',
    label: 'Radar',
    hint: 'Rain, snow and hail, every 4 minutes (and the 3D rain). Under 1 MB a clear day, up to ~50 MB a stormy one.',
    available: RADAR_AVAILABLE,
    unavailable: 'No radar here (US only)',
  },
  {
    key: 'clouds',
    label: 'Clouds',
    hint: 'The satellite’s clouds, every 10 minutes. Up to ~20 MB a day.',
    available: CLOUD_COVER_AVAILABLE,
    unavailable: 'No satellite clouds here',
  },
]
const LAYERS_KEY = 'recording:layers'
const LAYER_NAMES: Record<keyof RecordingLayers, string> = { airportWeather: 'METAR/ATIS', radar: 'Radar', clouds: 'Clouds' }

/** The weather layers last chosen, so the next recording starts with the same. */
function loadLayers(): RecordingLayers {
  const saved = localStore.getJson(LAYERS_KEY) as Partial<RecordingLayers> | null
  return { airportWeather: saved?.airportWeather === true, radar: saved?.radar === true, clouds: saved?.clouds === true }
}

/** "Radar, Clouds", what a recording keeps besides the traffic. */
function describeLayers(layers: RecordingLayers | undefined) {
  const kept = (Object.keys(LAYER_NAMES) as (keyof RecordingLayers)[]).filter((k) => layers?.[k])
  return kept.map((k) => LAYER_NAMES[k]).join(', ')
}

const STATE_LABELS: Record<RecordingMeta['state'], string> = {
  recording: 'Recording…',
  complete: 'Complete',
  stopped: 'Stopped early',
  interrupted: 'Interrupted',
}

/**
 * Recording the feed for playback (desktop app only): start one for a set
 * length (required), see it run and stop it early, and play back, show or
 * delete the ones kept. Opened by the toolbar's record button.
 */
export function RecordingPanel({ onClose }: { onClose: () => void }) {
  const status = useRecordingStatus()
  const playback = usePlaybackView()
  const [recordings, setRecordings] = useState<RecordingMeta[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(() => {
    desktop?.recording.list().then(setRecordings, (err) => setError(String(err?.message ?? err)))
  }, [])
  // Again whenever a recording starts or stops.
  const activeId = status.active?.id ?? null
  useEffect(refresh, [refresh, activeId])

  if (!desktop) {
    return (
      <Frame onClose={onClose}>
        <p className="settings-note-line">Recording needs the desktop app: it saves to disk.</p>
      </Frame>
    )
  }

  return (
    <Frame onClose={onClose}>
      {status.active ? <Running active={status.active} onError={setError} /> : <NewRecording onError={setError} />}
      {error && <p className="recording-error">{error}</p>}
      <section className="settings-group">
        <header className="settings-group-header">
          <h3>Saved recordings</h3>
          <div className="settings-group-actions">
            <button type="button" className="settings-link" title="Open the recordings folder" onClick={() => desktop!.recording.reveal()}>
              Show folder
            </button>
          </div>
        </header>
        {recordings === null ? (
          <p className="settings-note-line">Loading…</p>
        ) : recordings.length === 0 ? (
          <p className="settings-note-line">None yet.</p>
        ) : (
          <ul className="recording-list">
            {recordings.map((r) => (
              <RecordingItem
                key={r.id}
                meta={r}
                running={r.id === activeId}
                playing={playback?.meta.id === r.id}
                onPlay={() => {
                  setError(null)
                  openRecording(r).catch((err) => setError(String(err?.message ?? err)))
                  onClose()
                }}
                onDelete={() => {
                  if (!window.confirm(`Delete the recording from ${describeStart(r)}? This can't be undone.`)) return
                  desktop!.recording.remove(r.id).then(refresh, (err) => setError(String(err?.message ?? err)))
                }}
              />
            ))}
          </ul>
        )}
      </section>
    </Frame>
  )
}

function Frame({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  return (
    <aside className="settings-panel recording-panel" aria-label="Recordings">
      <header className="settings-header">
        <h2>Recordings</h2>
        <button type="button" className="settings-close" aria-label="Close recordings" onClick={onClose}>
          ×
        </button>
      </header>
      <div className="settings-body">{children}</div>
    </aside>
  )
}

/** Choosing a length (required) and a name, and starting. */
function NewRecording({ onError }: { onError: (error: string | null) => void }) {
  const [preset, setPreset] = useState<number | 'custom' | null>(null)
  const [hours, setHours] = useState('')
  const [minutes, setMinutes] = useState('')
  const [name, setName] = useState('')
  const [layers, setLayers] = useState(loadLayers)
  const [starting, setStarting] = useState(false)

  const toggleLayer = (key: keyof RecordingLayers) => {
    const next = { ...layers, [key]: !layers[key] }
    setLayers(next)
    localStore.setJson(LAYERS_KEY, next)
  }

  const custom = (Number(hours) || 0) * 60 + (Number(minutes) || 0)
  const total = preset === 'custom' ? custom : preset
  const valid = total !== null && Number.isFinite(total) && total >= 1 && total <= MAX_MINUTES

  const start = () => {
    if (!valid || !desktop) return
    setStarting(true)
    onError(null)
    // Only what's available here.
    const kept = Object.fromEntries(LAYER_OPTIONS.map((o) => [o.key, o.available && layers[o.key]])) as unknown as RecordingLayers
    desktop.recording
      .start({ durationMs: total * 60_000, name: name.trim() || undefined, airport: AIRPORT, center: CENTER, pollMs: FEED.pollMs, layers: kept })
      .catch((err) => onError(String(err?.message ?? err)))
      .finally(() => setStarting(false))
  }

  return (
    <section className="settings-group">
      <header className="settings-group-header">
        <h3>New recording</h3>
      </header>
      <p className="settings-note-line">
        Keeps every aircraft update while the app runs, then stops by itself. The computer is kept awake meanwhile. Traffic is roughly
        5–25 MB a day.
      </p>
      <div className="recording-label">How long (required)</div>
      <div className="recording-presets" role="radiogroup" aria-label="Recording length">
        {PRESETS.map((m) => (
          <button key={m} type="button" role="radio" aria-checked={preset === m} className={`recording-chip${preset === m ? ' is-on' : ''}`} onClick={() => setPreset(m)}>
            {m < 60 ? `${m} min` : `${m / 60} h`}
          </button>
        ))}
        <button
          type="button"
          role="radio"
          aria-checked={preset === 'custom'}
          className={`recording-chip${preset === 'custom' ? ' is-on' : ''}`}
          onClick={() => setPreset('custom')}
        >
          Custom
        </button>
      </div>
      {preset === 'custom' && (
        <div className="recording-custom">
          <label>
            <input type="number" min={0} max={168} inputMode="numeric" value={hours} onChange={(e) => setHours(e.target.value)} placeholder="0" />
            h
          </label>
          <label>
            <input type="number" min={0} max={59} inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value)} placeholder="0" />
            min
          </label>
          {!valid && <small>1 minute to 7 days</small>}
        </div>
      )}
      <div className="recording-label">Also record (optional)</div>
      <div className="recording-layers">
        {LAYER_OPTIONS.map((o) => (
          <label key={o.key} className={`recording-layer${o.available ? '' : ' is-off'}`}>
            <input type="checkbox" checked={o.available && layers[o.key]} disabled={!o.available} onChange={() => toggleLayer(o.key)} />
            <span>
              {o.label}
              <small>{o.available ? o.hint : o.unavailable}</small>
            </span>
          </label>
        ))}
      </div>
      <label className="recording-name">
        <span className="recording-label">Name (optional)</span>
        <input type="text" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Thanksgiving rush" />
      </label>
      <div className="settings-actions">
        <button type="button" className="settings-action is-record" disabled={!valid || starting} onClick={start}>
          <span className="recording-dot" /> {starting ? 'Starting…' : valid ? `Record for ${formatSpan(total * 60_000)}` : 'Choose how long'}
        </button>
      </div>
    </section>
  )
}

/** The recording running: how far it's got, and stopping it early. */
function Running({ active, onError }: { active: NonNullable<ReturnType<typeof useRecordingStatus>['active']>; onError: (error: string | null) => void }) {
  const now = useNow()
  const [stopping, setStopping] = useState(false)
  const length = active.endsAt - active.startedAt
  const elapsed = Math.min(now - active.startedAt, length)
  const progress = length > 0 ? elapsed / length : 0

  const stop = () => {
    if (!window.confirm('Stop recording now? What has been recorded so far is kept.')) return
    setStopping(true)
    onError(null)
    desktop!.recording
      .stop()
      .catch((err) => onError(String(err?.message ?? err)))
      .finally(() => setStopping(false))
  }

  return (
    <section className="settings-group recording-running">
      <header className="settings-group-header">
        <h3>
          <span className="recording-dot is-live" /> Recording{active.name ? ` · ${active.name}` : ''}
        </h3>
      </header>
      <div className="recording-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}>
        <i style={{ transform: `scaleX(${progress})` }} />
      </div>
      <p className="recording-times">
        <span>{formatClock(elapsed)}</span>
        <span>{formatClock(active.endsAt - now)} left</span>
      </p>
      <p className="settings-note-line">
        Started {formatLocalTime(active.startedAt)} · stops by itself at {formatLocalTime(active.endsAt)}
        {active.endsAt - active.startedAt > 20 * 3600_000 ? ` ${formatLocalDate(active.endsAt)}` : ''} · {active.snapshots} updates ·{' '}
        {formatBytes(active.bytes)}
      </p>
      <p className="settings-note-line">Traffic{describeLayers(active.layers) ? `, with ${describeLayers(active.layers)}` : ' only'}</p>
      <div className="settings-actions">
        <button type="button" className="settings-action is-stop" disabled={stopping} onClick={stop}>
          <span className="recording-square" /> {stopping ? 'Stopping…' : 'Stop recording'}
        </button>
      </div>
    </section>
  )
}

function RecordingItem({
  meta,
  running,
  playing,
  onPlay,
  onDelete,
}: {
  meta: RecordingMeta
  running: boolean
  playing: boolean
  onPlay: () => void
  onDelete: () => void
}) {
  const end = meta.endedAt ?? meta.endsAt
  const otherAirport = meta.airport !== '' && meta.airport !== AIRPORT
  const empty = meta.snapshots === 0
  return (
    <li className={`recording-item${playing ? ' is-playing' : ''}`}>
      <div className="recording-item-text">
        <b>{meta.name ?? describeStart(meta)}</b>
        <small>
          {meta.name ? `${describeStart(meta)} · ` : ''}
          {formatSpan(end - meta.startedAt)} · {formatBytes(meta.bytes)}
          {describeLayers(meta.layers) && ` · ${describeLayers(meta.layers)}`}
          {meta.state !== 'complete' && ` · ${STATE_LABELS[meta.state]}`}
          {otherAirport && ` · ${meta.airport}`}
        </small>
      </div>
      <div className="recording-item-actions">
        <button
          type="button"
          className="settings-action"
          disabled={running || empty}
          title={running ? 'Still recording: stop it first, or wait till it ends' : empty ? 'Nothing was recorded' : otherAirport ? `Recorded at ${meta.airport}: it plays over this airport's map` : 'Play it back'}
          onClick={onPlay}
        >
          {playing ? 'Playing' : 'Play'}
        </button>
        <button type="button" className="settings-link is-danger" disabled={running} title="Delete it" onClick={onDelete}>
          Delete
        </button>
      </div>
    </li>
  )
}

/** "Thu 3 Dec, 2:05 PM" (the airport's local time). */
function describeStart(meta: RecordingMeta) {
  return `${formatLocalDate(meta.startedAt)}, ${formatLocalTime(meta.startedAt)}`
}
