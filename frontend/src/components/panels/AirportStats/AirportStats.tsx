import { useEffect, useState, type CSSProperties } from 'react'
import { MAP, MAP3D, PROCEDURES, STATS } from '../../../config/config'
import { procedureMatcher } from '../../../domain/procedures/matcher'
import { procedureColor } from '../../../rendering/map/procedureLayer'
import { proceduresState } from '../../../domain/procedures/procedures'
import { RESET_STATS_EVENT, type AirportStatsState } from '../../../domain/tracking/airportStats'
import type { Tracker } from '../../../domain/tracking/tracker'
import './AirportStats.css'
import { wallNow } from '../../../state/playback'

/**
 * What's going on at the airport, in a few quiet lines under its logo:
 * landing and takeoff rates (per STATS.rateUnit, averaged over STATS.rateWindowMs),
 * aircraft airborne, inbound and waiting to leave, the runways in use, how long
 * this session has run with its landings and takeoffs, and any go-arounds or
 * rejected takeoffs in the last hour.
 */
export function AirportStats({
  stats: fed,
  tracker,
  airborne,
}: {
  stats: AirportStatsState | null
  tracker: Tracker
  /** Aircraft in the air in range. */
  airborne: number
}) {
  const now = useNow()
  const stats = useSinceReset(fed)
  // The runways in use change between updates, as aircraft line up and land.
  const runways = tracker.runwaysInUse(now, STATS.runwayHoldMs)
  // The busiest procedures right now.
  const procedures = PROCEDURES.enabled && proceduresState().data ? procedureMatcher.inUse().slice(0, STATS_PROCEDURES) : []
  if (!stats) return null

  const elapsed = now - stats.since
  const rateWindow = Math.min(STATS.rateWindowMs, elapsed)
  /** How many in the averaging window (null while it's too soon to say). */
  const counted = (times: number[]) => (rateWindow < MIN_RATE_WINDOW_MS ? null : times.filter((t) => t >= now - rateWindow).length)
  const rate = (times: number[], kind: 'arr' | 'dep') => {
    const count = counted(times)
    const unit = STATS.rateUnit
    if (unit === 'interval') {
      const label = kind === 'arr' ? 'ldg' : 'dep'
      return [count ? formatInterval(rateWindow / count) : '–', `1 ${label} /`] as const
    }
    const value = count === null ? '–' : unit === 'minute' ? (count / (rateWindow / 60_000)).toFixed(1) : String(Math.round(count / (rateWindow / 3_600_000)))
    return [value, unit === 'minute' ? `${kind === 'arr' ? 'ldg' : 'dep'}/min` : `${kind}/hr`] as const
  }
  // Until there's enough to go on, a countdown in the rates' place.
  const collecting = rateWindow < MIN_RATE_WINDOW_MS
  const [arrRate, arrUnit] = rate(stats.landings, 'arr')
  const [depRate, depUnit] = rate(stats.takeoffs, 'dep')
  const { traffic } = MAP.view === '3d' ? MAP3D : MAP
  // Only worth a mention once there's been one (in the last hour).
  const events = [
    stats.goArounds.length > 0 && `${stats.goArounds.length} go-around${stats.goArounds.length > 1 ? 's' : ''}`,
    stats.aborts.length > 0 && `${stats.aborts.length} rejected takeoff${stats.aborts.length > 1 ? 's' : ''}`,
  ].filter(Boolean)

  return (
    <section
      className="airport-stats"
      aria-label="Airport stats"
      style={{ '--arrival': traffic.arrival.color, '--departure': traffic.departure.color } as CSSProperties}
    >
      <dl>
        <dt>Rate</dt>
        {collecting ? (
          <dd>collecting · {formatInterval(MIN_RATE_WINDOW_MS - rateWindow)}</dd>
        ) : STATS.rateUnit === 'interval' ? (
          <dd>
            {arrUnit} <b className="is-arrival">{arrRate}</b> · {depUnit} <b className="is-departure">{depRate}</b>
          </dd>
        ) : (
          <dd>
            <b className="is-arrival">{arrRate}</b> {arrUnit} · <b className="is-departure">{depRate}</b> {depUnit}
          </dd>
        )}

        <dt>Traffic</dt>
        <dd>
          <b>{airborne}</b> air · <b>{stats.inbound}</b> in · <b>{stats.waiting}</b> wait
        </dd>

        {(runways.landing.length > 0 || runways.departing.length > 0) && (
          <>
            <dt>Rwy</dt>
            <dd>
              {runways.landing.length > 0 && <b className="is-arrival">{runways.landing.join(' ')}</b>}
              {runways.landing.length > 0 && runways.departing.length > 0 && ' '}
              {runways.departing.length > 0 && <b className="is-departure">{runways.departing.join(' ')}</b>}
            </dd>
          </>
        )}

        {procedures.length > 0 && (
          <>
            <dt>Via</dt>
            <dd>
              {procedures.map(({ procedure, kind, count }, i) => (
                <span key={procedure.name}>
                  {i > 0 && ' '}
                  <b style={{ color: procedureColor(kind) }}>{procedure.name}</b> {count}
                </span>
              ))}
            </dd>
          </>
        )}

        <dt className="is-session">Session</dt>
        <dd className="is-session">
          <b>{formatDuration(now - stats.sessionStart)}</b> · <b className="is-arrival">{stats.totalLandings}</b> ldg ·{' '}
          <b className="is-departure">{stats.totalTakeoffs}</b> dep
        </dd>
      </dl>
      {events.length > 0 && <p className="is-notable">{events.join(' · ')}</p>}
    </section>
  )
}

/** "58s", "2m 10s". */
function formatInterval(ms: number) {
  const seconds = Math.round(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`
}

/** "12m", "1h 05m". */
function formatDuration(ms: number) {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
}

/** How many of the busiest procedures to list. */
const STATS_PROCEDURES = 4

/** Rates need this much counting before they mean anything. */
const MIN_RATE_WINDOW_MS = 5 * 60_000

/**
 * The stats as fed, but straight after a reset (until the next update brings
 * the reset ones) as if counting started then.
 */
function useSinceReset(stats: AirportStatsState | null): AirportStatsState | null {
  const [resetAt, setResetAt] = useState<number | null>(null)
  useEffect(() => {
    const onReset = () => setResetAt(Date.now())
    window.addEventListener(RESET_STATS_EVENT, onReset)
    return () => window.removeEventListener(RESET_STATS_EVENT, onReset)
  }, [])
  if (!stats || resetAt === null || stats.since >= resetAt) return stats
  const after = (times: number[]) => times.filter((t) => t >= resetAt)
  return {
    ...stats,
    since: resetAt,
    sessionStart: resetAt,
    totalLandings: after(stats.landings).length,
    totalTakeoffs: after(stats.takeoffs).length,
    landings: after(stats.landings),
    takeoffs: after(stats.takeoffs),
    goArounds: after(stats.goArounds),
    aborts: after(stats.aborts),
  }
}

/**
 * The time now, ticking every few seconds so the rates and runways stay current
 * between updates: the recording's time while one plays back.
 */
function useNow() {
  const [now, setNow] = useState(wallNow)
  useEffect(() => {
    const id = setInterval(() => setNow(wallNow()), 2000)
    return () => clearInterval(id)
  }, [])
  return now
}
