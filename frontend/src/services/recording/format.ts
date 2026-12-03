import type { Aircraft } from '../api/aircraft'
import type { Airport, Route } from '../api/routes'

/**
 * How a recording keeps each poll: one line of JSON,
 *
 *   {"t":1764770700000,"a":[[...aircraft...],...],"r":{"AAL1514":[["DFW","Dallas",32.9,-97.0],...]}}
 *
 * `t` is when the poll arrived (epoch ms); each aircraft is an array in
 * FIELDS order (shorter than named fields, ~70 bytes); `r` gives the routes of
 * flights whose route this chunk hasn't given yet. A chunk (CHUNK_MS of polls,
 * one file) gives every route it needs, so it can be read on its own.
 */

/** How much of a recording each chunk holds. Must match CHUNK_MS in electron/recordings.mjs. */
export const CHUNK_MS = 10 * 60_000

/** One poll, read back. `routes` holds every route its chunk gives, by callsign. */
export interface Snapshot {
  t: number
  aircraft: Aircraft[]
  routes: Map<string, Route>
}

type PackedAircraft = [
  hex: string,
  callsign: string,
  lat: number,
  lon: number,
  track: number | null,
  trueHeading: number | null,
  groundSpeed: number | null,
  altitude: number | null,
  verticalRate: number | null,
  onGround: 0 | 1,
  aircraftType: string | null,
  positionAge: number,
  emitterCategory: string | null,
  isVehicle: 0 | 1,
]

type PackedAirport = [iata: string, city: string, lat: number | null, lon: number | null]

interface PackedLine {
  t: number
  a: PackedAircraft[]
  r?: Record<string, PackedAirport[]>
}

const round = (n: number | null, digits: number) => (n === null ? null : Number(n.toFixed(digits)))

function packAircraft(a: Aircraft): PackedAircraft {
  return [
    a.hex,
    a.callsign,
    // 5 decimals is about a meter.
    round(a.lat, 5)!,
    round(a.lon, 5)!,
    round(a.track, 1),
    round(a.trueHeading, 1),
    round(a.groundSpeed, 1),
    a.altitude,
    a.verticalRate,
    a.onGround ? 1 : 0,
    a.aircraftType,
    round(a.positionAge, 1)!,
    a.emitterCategory,
    a.isVehicle ? 1 : 0,
  ]
}

function unpackAircraft(p: PackedAircraft): Aircraft {
  return {
    hex: p[0],
    callsign: p[1],
    lat: p[2],
    lon: p[3],
    track: p[4],
    trueHeading: p[5],
    groundSpeed: p[6],
    altitude: p[7],
    verticalRate: p[8],
    onGround: p[9] === 1,
    aircraftType: p[10],
    positionAge: p[11],
    emitterCategory: p[12],
    isVehicle: p[13] === 1,
  }
}

const packRoute = (r: Route): PackedAirport[] => r.airports.map((a) => [a.iata, a.city, a.lat, a.lon])
const unpackRoute = (p: PackedAirport[]): Route => ({ airports: p.map(([iata, city, lat, lon]): Airport => ({ iata, city, lat, lon })) })

/**
 * Packs polls into lines, giving each route once per chunk. `startedAt` is
 * the recording's start, which fixes where chunks begin.
 */
export class LineWriter {
  private chunk = -1
  /** Routes this chunk has given, by callsign (the route object, to notice a changed one). */
  private given = new Map<string, Route>()
  private readonly startedAt: number

  constructor(startedAt: number) {
    this.startedAt = startedAt
  }

  write(t: number, aircraft: Aircraft[], routes: Map<string, Route>): string {
    const chunk = Math.floor((t - this.startedAt) / CHUNK_MS)
    if (chunk !== this.chunk) {
      this.chunk = chunk
      this.given.clear()
    }
    const line: PackedLine = { t: Math.round(t), a: aircraft.map(packAircraft) }
    for (const a of aircraft) {
      const route = routes.get(a.callsign)
      if (!route || this.given.get(a.callsign) === route) continue
      this.given.set(a.callsign, route)
      ;(line.r ??= {})[a.callsign] = packRoute(route)
    }
    return JSON.stringify(line)
  }
}

/** A chunk's lines back into polls, oldest first. Lines that don't read (a crash mid-write) are skipped. */
export function readChunk(text: string): Snapshot[] {
  const routes = new Map<string, Route>()
  const snapshots: Snapshot[] = []
  for (const raw of text.split('\n')) {
    if (!raw) continue
    let line: PackedLine
    try {
      line = JSON.parse(raw)
    } catch {
      continue
    }
    if (typeof line?.t !== 'number' || !Array.isArray(line.a)) continue
    if (line.r) for (const [callsign, r] of Object.entries(line.r)) routes.set(callsign, unpackRoute(r))
    snapshots.push({ t: line.t, aircraft: line.a.map(unpackAircraft), routes })
  }
  // Every poll in a chunk shares its routes: seeking into the middle still finds them.
  return snapshots.sort((a, b) => a.t - b.t)
}
