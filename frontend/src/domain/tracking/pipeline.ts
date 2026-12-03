import type { Aircraft } from '../../services/api/aircraft'
import type { Route } from '../../services/api/routes'
import { STATS } from '../../config/config'
import { FlightBoard, type BoardState } from '../board/flightBoard'
import { identifying, procedureMatcher } from '../procedures/matcher'
import { AirportStats, type AirportStatsState } from './airportStats'
import { FlightClassifier, type Flight } from './flights'
import type { GroundTracker } from './groundTracker'
import type { Tracker } from './tracker'

/** For the procedure matcher while it's off (it doesn't look). */
const NO_RUNWAYS = { landing: [], departing: [] }

export interface PipelineUpdate {
  flights: Flight[]
  board: BoardState
  stats: AirportStatsState
  /** Airborne aircraft in range. */
  count: number
}

/**
 * What each poll of aircraft goes through, live or played back from a
 * recording: classified as arrivals, departures or other traffic, then handed
 * to the trackers (the maps), the procedure matcher, the board and the stats.
 * Each keeps its own memory of the flights, so live and playback each have one.
 */
export class FeedPipeline {
  private readonly classifier = new FlightClassifier()
  private readonly stats: AirportStats
  private readonly board: FlightBoard
  private readonly tracker: Tracker
  private readonly ground: GroundTracker

  constructor(tracker: Tracker, ground: GroundTracker, statsOptions?: ConstructorParameters<typeof AirportStats>[0]) {
    this.tracker = tracker
    this.ground = ground
    this.stats = new AirportStats(statsOptions)
    this.board = new FlightBoard(this.stats)
  }

  /**
   * One poll: `simTime` on the trackers' clock (simClock.ts), `wallTime` the
   * time it's of (epoch ms). With `moveTracks` off, the maps are left alone
   * (live polls while a recording plays), but the board and stats keep up.
   */
  process(aircraft: Aircraft[], routes: Map<string, Route>, simTime: number, wallTime: number, moveTracks = true): PipelineUpdate {
    const flights = this.classifier.classify(aircraft, routes)
    if (moveTracks) this.moveTracks(flights, simTime, wallTime)
    return {
      flights,
      board: this.board.update(flights, wallTime),
      stats: this.stats.update(flights, wallTime),
      count: flights.filter((f) => !f.onGround).length,
    }
  }

  /** Hands classified flights to the trackers and the procedure matcher. */
  moveTracks(flights: Flight[], simTime: number, wallTime: number) {
    // Each hands aircraft over to the other at takeoff and touchdown, so they carry on from where they were drawn.
    // Lifting off carries on from where the ground view draws it now (not last frame).
    this.ground.step(simTime)
    this.tracker.ingest(flights, simTime, (hex) => this.ground.handoff(hex))
    this.ground.ingest(flights, simTime, (hex) => this.tracker.handoff(hex))
    procedureMatcher.update(flights, identifying() ? this.tracker.runwaysInUse(wallTime, STATS.runwayHoldMs) : NO_RUNWAYS)
  }

  dispose() {
    this.stats.dispose()
  }
}
