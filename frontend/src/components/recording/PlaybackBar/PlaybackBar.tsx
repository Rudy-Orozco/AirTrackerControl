import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { formatLocalDate, formatLocalTime } from '../../../domain/board/localTime'
import {
  closePlayback,
  playbackPosition,
  seekPlayback,
  setPlaybackLoop,
  setPlaybackPaused,
  setPlaybackSpeed,
  skipPlayback,
  SPEEDS,
  usePlaybackView,
  type PlaybackView,
} from '../../../state/playback'
import { setPlaybackLayer, usePlaybackLayersOff, useRecordedLayers, type PlaybackLayer } from '../../../state/playbackWeather'
import { localStore } from '../../../services/storage'
import { formatClock } from '../../../utils/duration'
import './PlaybackBar.css'

/** How far the skip buttons (and the arrow keys) move, in recorded time, at 1x; more at higher speeds. */
const SKIP_MS = 30_000
/** While dragging, the map follows at most this often (each seek starts the trackers afresh). */
const DRAG_SEEK_MS = 120
/** The mouse wheel moves this share of the recording per notch (at least a minute)... */
const WHEEL_SHARE = 1 / 200
/** ...and seeks once it's been still this long. */
const WHEEL_SETTLE_MS = 250
const HIDDEN_KEY = 'playback:hidden'

/**
 * The timebar while a recording plays back, over the map just clear of the
 * board: play/pause, skip back and on, the speed, looping, a track to drag
 * (or scroll the mouse wheel over) through the recording, where it's got to,
 * hiding it down to a small pill, and back to live. Gaps where nothing was
 * recorded show darker on the track. Keys: Space play/pause, ←/→ skip,
 * [/] slower/faster, Home/End to the start or end, H hide/show.
 */
export function PlaybackBar({ board }: { board: RefObject<HTMLElement | null> }) {
  const view = usePlaybackView()
  const place = useClearOf(board, view !== null)
  const [hidden, setHidden] = useState(() => localStore.getText(HIDDEN_KEY) === '1')
  const hide = (h: boolean) => {
    setHidden(h)
    localStore.setText(HIDDEN_KEY, h ? '1' : '0')
  }
  usePlaybackKeys(view, () => hide(!hidden))
  if (!view) return null
  return hidden ? <Pill view={view} place={place} onShow={() => hide(false)} /> : <Bar view={view} place={place} onHide={() => hide(true)} />
}

function Bar({ view, place, onHide }: { view: PlaybackView; place: CSSProperties; onHide: () => void }) {
  const position = usePosition()
  const { start, end, speed, paused, ended, buffering, error, meta, loop } = view
  const span = Math.max(end - start, 1)
  const { trackRef, dragging, target, hover, onPointerDown, onPointerMove, onPointerUp, onPointerLeave } = useScrub(view, position)
  const shown = target ?? position ?? start
  const skip = skipFor(speed)
  const stopped = paused || ended
  // Where something was recorded, as stretches of the track (a gap over a few polls shows).
  const covered = coverage(view)
  const at = (t: number) => `${((Math.min(Math.max(t, start), end) - start) / span) * 100}%`

  return (
    <div className="playback-bar" style={place} role="region" aria-label="Recording playback">
      <div className="playback-top">
        <span className="playback-badge">
          <span className="playback-badge-dot" /> Playback
        </span>
        <span className="playback-title" title={meta.name ?? undefined}>
          {meta.name ?? `Recorded ${formatLocalDate(meta.startedAt)}`}
          {view.otherAirport && <em> · recorded at {meta.airport}</em>}
        </span>
        <span className="playback-status">{error ? <span className="is-error">{error}</span> : buffering ? 'Loading…' : ended ? 'End' : null}</span>
        <LayerToggles />
        <button type="button" className="playback-text-button" title="Hide the timebar (H)" onClick={onHide}>
          Hide
        </button>
        <button type="button" className="playback-text-button is-live" title="Back to the live feed" onClick={closePlayback}>
          Back to live
        </button>
      </div>

      <div
        ref={trackRef}
        className={`playback-track${dragging ? ' is-dragging' : ''}`}
        role="slider"
        tabIndex={0}
        aria-label="Position in the recording"
        aria-valuemin={start}
        aria-valuemax={end}
        aria-valuenow={Math.round(shown)}
        aria-valuetext={formatLocalTime(shown, { seconds: true })}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={onPointerLeave}
      >
        <div className="playback-rail" aria-hidden>
          {covered.map(([a, b]) => (
            <i key={a} style={{ left: at(a), width: `max(2px, calc(${at(b)} - ${at(a)}))` }} />
          ))}
          <b style={{ width: at(shown) }} />
        </div>
        <span className="playback-thumb" style={{ left: at(shown) }} aria-hidden />
        {hover !== null && (
          <span className="playback-hover" style={{ left: at(hover) }} aria-hidden>
            {formatLocalTime(hover, { seconds: true })}
          </span>
        )}
      </div>

      <div className="playback-controls">
        <button type="button" className="playback-button" aria-label={`Back ${formatClock(skip)}`} title={`Back ${formatClock(skip)} (←)`} onClick={() => skipPlayback(-skip)}>
          <SkipIcon back />
        </button>
        <button
          type="button"
          className="playback-button is-main"
          aria-label={stopped ? 'Play' : 'Pause'}
          title={`${ended ? 'Play again' : stopped ? 'Play' : 'Pause'} (Space)`}
          onClick={() => setPlaybackPaused(!stopped)}
        >
          {stopped ? <PlayIcon /> : <PauseIcon />}
        </button>
        <button type="button" className="playback-button" aria-label={`On ${formatClock(skip)}`} title={`On ${formatClock(skip)} (→)`} onClick={() => skipPlayback(skip)}>
          <SkipIcon />
        </button>
        <button
          type="button"
          className={`playback-button is-loop${loop ? ' is-on' : ''}`}
          aria-label="Loop"
          aria-pressed={loop}
          title={loop ? 'Looping: starts again at the end' : 'Loop: start again at the end'}
          onClick={() => setPlaybackLoop(!loop)}
        >
          <LoopIcon />
        </button>

        <span className="playback-time">
          <b>{formatLocalTime(shown, { seconds: true })}</b>
          <small>
            {formatLocalDate(shown)} · {formatClock(shown - start)} / {formatClock(span)}
          </small>
        </span>

        <SpeedPicker speed={speed} />
      </div>
    </div>
  )
}

/**
 * The speed: a button showing it, opening the speeds to pick from above it.
 * Not a native <select>: the bar re-renders ten times a second, and React
 * re-selects a controlled select's option each time, which resets its open
 * list under the pointer. Memoized, so it only re-renders when the speed does.
 */
const SpeedPicker = memo(function SpeedPicker({ speed }: { speed: number }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onPointer = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      setOpen(false)
    }
    window.addEventListener('pointerdown', onPointer)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onPointer)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])
  return (
    <div className="playback-speed" ref={ref}>
      <span>Speed</span>
      <button
        type="button"
        className={`playback-speed-button${open ? ' is-open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        title="Playback speed ([ slower, ] faster)"
        onClick={() => setOpen((o) => !o)}
      >
        {speed}×
      </button>
      {open && (
        <ul className="playback-speed-list" role="listbox" aria-label="Playback speed">
          {SPEEDS.map((s) => (
            <li key={s} role="option" aria-selected={s === speed}>
              <button
                type="button"
                className={s === speed ? 'is-on' : ''}
                onClick={() => {
                  setPlaybackSpeed(s)
                  setOpen(false)
                }}
              >
                {s}×
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
})

const LAYER_TOGGLES: { layer: PlaybackLayer; label: string; title: string }[] = [
  { layer: 'radar', label: 'Radar', title: 'the recorded radar (and the 3D map’s rain)' },
  { layer: 'clouds', label: 'Clouds', title: 'the recorded clouds' },
  { layer: 'airportWeather', label: 'METAR/ATIS', title: 'the recorded METAR and ATIS' },
]

/**
 * Switches for the weather the recording kept (only those it kept), to show
 * or hide each while it plays. Remembered for the next playback.
 */
function LayerToggles() {
  const recorded = useRecordedLayers()
  const off = usePlaybackLayersOff()
  const kept = LAYER_TOGGLES.filter((t) => recorded?.[t.layer])
  if (!kept.length) return null
  return (
    <span className="playback-layers" role="group" aria-label="Recorded weather shown">
      {kept.map(({ layer, label, title }) => {
        const on = !off[layer]
        return (
          <button
            key={layer}
            type="button"
            className={`playback-layer${on ? ' is-on' : ''}`}
            aria-pressed={on}
            title={`${on ? 'Hide' : 'Show'} ${title}`}
            onClick={() => setPlaybackLayer(layer, !on)}
          >
            {label}
          </button>
        )
      })}
    </span>
  )
}

/** The timebar hidden: a small pill with play/pause, the time and the speed, to bring it back. */
function Pill({ view, place, onShow }: { view: PlaybackView; place: CSSProperties; onShow: () => void }) {
  const position = usePosition() ?? view.start
  const stopped = view.paused || view.ended
  const progress = (position - view.start) / Math.max(view.end - view.start, 1)
  return (
    <div className="playback-pill" style={{ left: place.left, bottom: place.bottom }} role="region" aria-label="Recording playback (hidden)">
      <button type="button" className="playback-pill-play" aria-label={stopped ? 'Play' : 'Pause'} title="Play/pause (Space)" onClick={() => setPlaybackPaused(!stopped)}>
        {stopped ? <PlayIcon /> : <PauseIcon />}
      </button>
      <button type="button" className="playback-pill-show" title="Show the timebar (H)" onClick={onShow}>
        <span className="playback-badge-dot" />
        <b>{formatLocalTime(position, { seconds: true })}</b>
        <span>
          {view.speed}×{view.loop ? ' · loop' : ''}
        </span>
        <i style={{ transform: `scaleX(${progress})` }} />
      </button>
    </div>
  )
}

/**
 * Dragging and scrolling along the track. The pointer's captured, so a drag
 * keeps going wherever it's let go; the map follows as it goes. Afterwards the
 * thumb stays where it was let go until playback has got there (loading can
 * take a moment), rather than jumping back.
 */
function useScrub(view: PlaybackView, position: number | null) {
  const trackRef = useRef<HTMLDivElement>(null)
  const [dragging, setDragging] = useState(false)
  /** Where it's been dragged or scrolled to: shown in place of the position until playback's there. */
  const [target, setTarget] = useState<number | null>(null)
  const [hover, setHover] = useState<number | null>(null)
  const lastSeek = useRef(0)
  /** The target, for the wheel listener (set up once). */
  const targetRef = useRef<number | null>(null)
  const wheelTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const { start, end } = view

  const timeAt = (clientX: number) => {
    const rect = trackRef.current!.getBoundingClientRect()
    return start + Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1) * (end - start)
  }

  const seek = (t: number) => {
    lastSeek.current = performance.now()
    setTarget(t)
    seekPlayback(t)
  }

  // Let go of the target once playback has caught up with it.
  useEffect(() => {
    if (target === null || dragging || view.buffering || position === null) return
    if (Math.abs(position - target) < Math.max(5_000, view.speed * 500)) setTarget(null)
  }, [target, dragging, view.buffering, view.speed, position])

  // The wheel: a native listener, so the page doesn't scroll or the map zoom underneath.
  useEffect(() => {
    const track = trackRef.current
    if (!track) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const notch = Math.max((end - start) * WHEEL_SHARE, 60_000)
      const delta = e.deltaY || e.deltaX
      const from = targetRef.current ?? playbackPosition() ?? start
      const next = Math.min(Math.max(from + Math.sign(delta) * notch * Math.min(Math.abs(delta) / 100, 3), start), end)
      targetRef.current = next
      setTarget(next)
      if (wheelTimer.current) clearTimeout(wheelTimer.current)
      wheelTimer.current = setTimeout(() => seek(next), WHEEL_SETTLE_MS)
    }
    track.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      track.removeEventListener('wheel', onWheel)
      if (wheelTimer.current) clearTimeout(wheelTimer.current)
    }
    // seek only reads refs and stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [start, end])
  useEffect(() => {
    targetRef.current = target
  }, [target])

  return {
    trackRef,
    dragging,
    target,
    hover,
    onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return
      e.currentTarget.setPointerCapture(e.pointerId)
      setDragging(true)
      seek(timeAt(e.clientX))
    },
    onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => {
      const t = timeAt(e.clientX)
      setHover(t)
      if (!dragging) return
      setTarget(t)
      // The map follows the drag, a few times a second.
      if (performance.now() - lastSeek.current > DRAG_SEEK_MS) seek(t)
    },
    onPointerUp: (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!dragging) return
      setDragging(false)
      seek(timeAt(e.clientX))
    },
    onPointerLeave: () => {
      if (!dragging) setHover(null)
    },
  }
}

/** Space play/pause, ←/→ skip, [/] speed, Home/End, H hide: unless typing, or on a focused button. */
function usePlaybackKeys(view: PlaybackView | null, toggleHidden: () => void) {
  const latest = useRef({ view, toggleHidden })
  useEffect(() => {
    latest.current = { view, toggleHidden }
  })
  const active = view !== null
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      if (target.closest('input, textarea, select, button, [contenteditable]') || e.ctrlKey || e.metaKey || e.altKey) return
      const { view, toggleHidden } = latest.current
      if (!view) return
      const skip = skipFor(view.speed)
      const i = SPEEDS.indexOf(view.speed as (typeof SPEEDS)[number])
      if (e.key === ' ') setPlaybackPaused(!(view.paused || view.ended))
      else if (e.key === 'ArrowLeft') skipPlayback(-skip)
      else if (e.key === 'ArrowRight') skipPlayback(skip)
      else if (e.key === 'Home') seekPlayback(view.start)
      else if (e.key === 'End') seekPlayback(view.end)
      else if (e.key === '[' && i > 0) setPlaybackSpeed(SPEEDS[i - 1])
      else if (e.key === ']' && i >= 0 && i < SPEEDS.length - 1) setPlaybackSpeed(SPEEDS[i + 1])
      else if (e.key === 'h' || e.key === 'H') toggleHidden()
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active])
}

function skipFor(speed: number) {
  return Math.max(SKIP_MS, SKIP_MS * speed)
}

/** Where playback has got to, read ten times a second while the bar shows. */
function usePosition() {
  const [position, setPosition] = useState(playbackPosition)
  useEffect(() => {
    const id = setInterval(() => setPosition(playbackPosition()), 100)
    return () => clearInterval(id)
  }, [])
  return position
}

/** The recorded stretches of the recording: each chunk's span, joined where they meet, split at gaps. */
function coverage(view: PlaybackView): [number, number][] {
  const gap = Math.max((view.meta.pollMs ?? 11_000) * 4, 60_000)
  const out: [number, number][] = []
  for (const c of view.meta.chunks) {
    const last = out.at(-1)
    if (last && c.from - last[1] <= gap) last[1] = Math.max(last[1], c.to)
    else out.push([c.from, c.to])
  }
  return out
}

/**
 * Places the bar over the map, clear of the board: above it when it runs along
 * the bottom (portrait), beside it when it's on the right (landscape).
 */
function useClearOf(board: RefObject<HTMLElement | null>, active: boolean): CSSProperties {
  const [place, setPlace] = useState<CSSProperties>({ left: 16, right: 16, bottom: 16 })
  useLayoutEffect(() => {
    if (!active) return
    const update = () => {
      const el = board.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      if (rect.left > 0) setPlace({ left: 16, right: window.innerWidth - rect.left + 16, bottom: 16 })
      else setPlace({ left: 16, right: 16, bottom: window.innerHeight - rect.top + 8 })
    }
    update()
    const observer = new ResizeObserver(update)
    if (board.current) observer.observe(board.current)
    window.addEventListener('resize', update)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [board, active])
  return place
}

function PlayIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden>
      <path d="M8 5.5v13l10.5-6.5z" fill="currentColor" />
    </svg>
  )
}

function PauseIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden>
      <rect x="6.5" y="5.5" width="4" height="13" rx="1" fill="currentColor" />
      <rect x="13.5" y="5.5" width="4" height="13" rx="1" fill="currentColor" />
    </svg>
  )
}

function SkipIcon({ back = false }: { back?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden style={back ? { transform: 'scaleX(-1)' } : undefined}>
      <path d="M4 6v12l8-6zM12 6v12l8-6z" fill="currentColor" />
    </svg>
  )
}

function LoopIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M17 2l3 3-3 3" />
      <path d="M4 11V9a4 4 0 0 1 4-4h12" />
      <path d="M7 22l-3-3 3-3" />
      <path d="M20 13v2a4 4 0 0 1-4 4H4" />
    </svg>
  )
}
