import { DIORAMA, FEED, MOTION } from '../../config/config'
import type { Flight } from './flights'
import { hermite, hermiteSlope, overdueFor, type Handoff, type LatLon } from './tracker'
import type { AirportLayout } from '../../types/airport'
import { TaxiNetwork, TaxiRoute } from './taxiNetwork'

export interface GroundTrack {
  info: Flight
  /**
   * The drawn position curves from `from` to the latest reported position over
   * one fetch, starting at the velocity it was drawn moving at and ending at the
   * one reported there (degrees per ms), so speed and direction never jump.
   */
  from: LatLon
  to: LatLon
  fromVelocity: LatLon
  toVelocity: LatLon
  /** The last reported ground speed (knots) and when, to tell how fast it's speeding up or slowing down. */
  lastSpeed: { gs: number; at: number } | null
  fromHeading: number
  toHeading: number
  segmentStart: number
  segmentMs: number
  firstSeen: number
  lastSeen: number
  /**
   * Height above the field (feet), settling from `fromHeightFt` (descending at
   * `fromHeightRate`, feet per ms) to 0 over the segment: just touched down.
   */
  fromHeightFt: number
  fromHeightRate: number
  /** Whether the current target was predicted ahead (takeoff or landing roll). */
  predicted: boolean
  /** When it last stopped moving, or null while it's moving. */
  stoppedSince: number | null
  parked: boolean

  /** Which way the nose points, as last reported (null if it isn't sent); a pushback moves the other way. */
  nose: number | null
  /**
   * The way along the centerlines from `from` to `to`, when there is one: a
   * taxiing aircraft is moved along it instead of curving straight between
   * reports, so it follows the lines round corners.
   */
  route: TaxiRoute | null
  /** How far (degrees lat/lon) the drawn position sits from the glide between reports, easing onto the centerline it's on. */
  snapOffset: LatLon
  /** When step() last ran for it, so easing keeps time however often it's called. */
  steppedAt: number | null

  /** Updated every frame by step(). */
  pos: LatLon
  /** Degrees per ms. */
  vel: LatLon
  heading: number
  heightFt: number
  /** Feet per ms (negative: descending). */
  heightRate: number
  opacity: number
}

/**
 * Aircraft on the ground at the airport, for the 3D airport view.
 *
 * Taxi routes turn sharply at every intersection, so rather than predict ahead
 * (which cuts corners) each taxiing aircraft curves between its last two
 * reported positions, running one fetch behind. Takeoff and landing rolls are
 * fast and straight, so those are predicted ahead instead, allowing for how
 * fast it's speeding up or slowing down. Either way the curve carries on at
 * the speed it was drawn moving, so nothing lurches at each update. Aircraft that sit still count as parked
 * and stay on screen for hours after they vanish from the feed, because most
 * switch their transponders off at the gate.
 *
 * An aircraft that just landed carries on from where the airborne tracker drew
 * it, still in the air, and settles onto the runway over its first segment.
 *
 * Once the airport's layout is known (setLayout), moving aircraft are kept on
 * the taxiway and runway centerlines, and point the way they're moving along
 * them: nose first, or tail first while pushing back. Taxiing, each new report
 * is reached by the shortest way along the lines (TaxiNetwork.route), so they
 * go round corners the way the aircraft did rather than cutting across.
 */
export class GroundTracker {
  readonly tracks = new Map<string, GroundTrack>()
  private lastIngest: number | null = null
  /** Running average of the time between updates (for how long to keep missing aircraft). */
  private gapMs = FEED.pollMs
  private network: TaxiNetwork | null = null

  /** The airport's layout, for keeping moving aircraft on its taxiway and runway centerlines. */
  setLayout(layout: AirportLayout) {
    this.network = new TaxiNetwork(layout)
  }

  /** Forgets every aircraft, as if just started (see Tracker.reset). */
  reset() {
    this.tracks.clear()
    this.lastIngest = null
    this.gapMs = FEED.pollMs
  }

  /** `handoff` gives where a just-landed aircraft was drawn in the air. */
  ingest(flights: Flight[], now: number, handoff: (hex: string) => Handoff | null = () => null) {
    // Bring every aircraft up to now first, so each new curve starts where it's drawn now.
    this.step(now)
    const segmentMs = this.lastIngest === null ? 0 : Math.min(now - this.lastIngest, FEED.pollMs * 2)
    if (this.lastIngest !== null) this.gapMs += (now - this.lastIngest - this.gapMs) * GAP_SMOOTHING
    this.lastIngest = now

    for (const f of flights) {
      const existing = this.tracks.get(f.hex)
      if (f.isVehicle) continue
      if (!f.onGround || f.distanceNm > DIORAMA.radiusNm) {
        // Took off or left the airport: the main map takes over.
        if (existing) this.tracks.delete(f.hex)
        continue
      }

      // Fast means a takeoff or landing roll: runways are straight, so predict ahead
      // like the airborne tracker does, and the two line up at liftoff and touchdown.
      // Easing from predicting a whole fetch ahead (runway speed) down to none
      // (taxi speed) keeps a slowing plane from lurching back as it turns off.
      // The delayed view never predicts ahead, so liftoff hands over a position behind the first airborne report.
      const gs = f.groundSpeed ?? 0
      const lead = MOTION.delayed ? 0 : clamp((gs - TAXI_SPEED_KT) / (RUNWAY_SPEED_KT - TAXI_SPEED_KT), 0, 1)
      const predicted = lead > 0 && f.track !== null
      // Speeding up (takeoff) or slowing down (landing), from the last two speeds reported;
      // just touched down, with only one, braking as landings usually do.
      const landing = existing ? null : handoff(f.hex)
      const reportedAt = now - f.positionAge * 1000
      const last = existing?.lastSpeed
      const accel =
        last && reportedAt - last.at > 2000
          ? clamp((gs - last.gs) / (reportedAt - last.at), -MAX_ACCEL, MAX_ACCEL)
          : landing && predicted
            ? -LANDING_DECEL
            : 0
      const aheadMs = f.positionAge * 1000 + lead * (segmentMs || FEED.pollMs)
      // A takeoff roll stops speeding up much once it rotates, around here.
      const topKt = Math.max(gs, ROTATE_KT)
      const reported = predicted ? ahead(f, aheadMs, accel, topKt) : { lat: f.lat, lon: f.lon }
      const stopped = gs < DIORAMA.parkedSpeedKt
      // How it'll be moving there: at the speed it'll have reached, predicting ahead.
      const toVelocity = stopped || f.track === null ? ZERO : velocityOf(predicted ? clamp(gs + accel * aheadMs, 0, topKt) : gs, f.track, f.lat)
      if (!existing) {
        const heading = f.trueHeading ?? f.track ?? landing?.heading ?? 0
        this.tracks.set(f.hex, {
          info: f,
          from: landing?.pos ?? reported,
          to: reported,
          fromVelocity: landing?.velocity ?? toVelocity,
          toVelocity,
          lastSpeed: { gs, at: reportedAt },
          fromHeading: landing?.heading ?? heading,
          toHeading: heading,
          segmentStart: now,
          // A landing glides down to its first ground report; anything else just appears there.
          segmentMs: landing ? segmentMs || FEED.pollMs : 0,
          fromHeightFt: landing?.heightFt ?? 0,
          fromHeightRate: landing?.climbRate ?? 0,
          predicted,
          // Already on screen in the air, so no fade-in.
          firstSeen: landing ? now - MOTION.fadeInMs : now,
          lastSeen: now,
          // Already sitting still when first seen: most likely parked.
          stoppedSince: stopped && !landing ? now - DIORAMA.parkedAfterMs : null,
          parked: stopped && !landing,
          nose: f.trueHeading,
          route: null,
          snapOffset: { lat: 0, lon: 0 },
          steppedAt: null,
          pos: landing?.pos ?? reported,
          vel: landing?.velocity ?? toVelocity,
          heading: landing?.heading ?? heading,
          heightFt: landing?.heightFt ?? 0,
          heightRate: landing?.climbRate ?? 0,
          opacity: 0,
        })
        continue
      }

      existing.info = f
      existing.lastSeen = now
      // Taxiing, a fetch with no newer position than last time (ground reports often come less
      // often than fetches): carry on along the glide to it rather than arriving and sitting there.
      const lastAt = existing.lastSpeed?.at ?? null
      if (!predicted && !existing.predicted && lastAt !== null && reportedAt - lastAt < SAME_REPORT_MS) {
        existing.stoppedSince = stopped ? (existing.stoppedSince ?? now) : null
        existing.parked = existing.stoppedSince !== null && now - existing.stoppedSince >= DIORAMA.parkedAfterMs
        continue
      }
      // Taxiing, it takes as long to get there as the aircraft took between its two reports, so it
      // arrives about when the next one does; a predicted roll aims a fetch ahead instead.
      const glideMs =
        !predicted && lastAt !== null && segmentMs > 0 ? clamp(reportedAt - lastAt, segmentMs * 0.5, FEED.pollMs * 3) : segmentMs
      // Carries on from exactly where (and how fast) it's drawn: that's already on the
      // centerline, so the easing onto it starts over.
      existing.from = existing.pos
      existing.fromVelocity = existing.vel
      existing.snapOffset = { lat: 0, lon: 0 }
      existing.lastSpeed = { gs, at: reportedAt }
      // Don't go backwards after a predicted-ahead target overshot: carry on more slowly
      // until the reports catch up. (Only then: pushbacks really do move backwards.)
      const overshot = existing.predicted && isBehind(existing.pos, reported, existing.heading)
      const slowed = { lat: toVelocity.lat * OVERSHOT_SPEED, lon: toVelocity.lon * OVERSHOT_SPEED }
      const span = segmentMs || FEED.pollMs
      existing.to = overshot ? { lat: existing.pos.lat + slowed.lat * span, lon: existing.pos.lon + slowed.lon * span } : reported
      existing.toVelocity = overshot ? slowed : toVelocity
      existing.predicted = predicted
      existing.fromHeading = existing.heading
      // Stopped aircraft often report no track (or a meaningless one); keep the last heading,
      // unless they say which way the nose points.
      existing.nose = f.trueHeading
      existing.toHeading = f.trueHeading ?? (stopped || f.track === null ? existing.heading : f.track)
      existing.segmentStart = now
      existing.segmentMs = glideMs
      existing.fromHeightFt = existing.heightFt
      existing.fromHeightRate = existing.heightRate
      existing.stoppedSince = stopped ? (existing.stoppedSince ?? now) : null
      existing.parked = existing.stoppedSince !== null && now - existing.stoppedSince >= DIORAMA.parkedAfterMs

      // Taxiing (not a predicted roll): the way along the lines to the new report, ending on its line.
      existing.route = null
      if (this.network && MOTION.taxiwaySnap && MOTION.taxiwayRoutes && !predicted && !overshot && glideMs > 0 && metersBetween(existing.from, existing.to) > MIN_MOVE_M) {
        const lat = existing.from.lat
        const fromMotion = metersPerMs(existing.vel, lat) > MIN_SPEED ? bearingOf(existing.vel, lat) : null
        // A track reported at a crawl is mostly noise.
        const toMotion = gs >= ROUTE_TRACK_KT && f.track !== null ? f.track : null
        // No further than it could have gone at the speeds it was moving and reported (with room for GPS error).
        const travel = ((metersPerMs(existing.vel, lat) + gs * MS_PER_KT) / 2) * glideMs
        const maxLength = Math.max(travel * ROUTE_SPEED_SLACK, metersBetween(existing.from, existing.to) * 1.3) + ROUTE_SLACK_M
        const path = this.network.route(existing.from, fromMotion, existing.to, toMotion, maxLength)
        const route = path && new TaxiRoute([existing.from, ...path])
        if (route && route.length > MIN_MOVE_M) {
          existing.route = route
          existing.to = path[path.length - 1]
        }
      }
    }
  }

  /** Advance every track to `now`. Call once per animation frame. */
  step(now: number) {
    for (const [hex, t] of this.tracks) {
      const keepFor = t.parked ? DIORAMA.keepParkedMs : DIORAMA.staleMs
      const overdue = overdueFor(now, t.lastSeen, this.lastIngest, this.gapMs, keepFor)
      if (overdue > MOTION.fadeOutMs) {
        this.tracks.delete(hex)
        continue
      }

      const elapsed = now - t.segmentStart
      const u = t.segmentMs > 0 ? Math.min(elapsed / t.segmentMs, 1) : 1
      // Never so fast at either end that the curve runs past its report and comes back (braking
      // to a stop just short of where it's drawn, say): it'd turn round to come back.
      const [v0, v1] = noOvershoot(t.from, t.fromVelocity, t.to, t.toVelocity, t.segmentMs)
      let glide: LatLon
      if (u < 1 && t.route) {
        // Along the route, easing from the speed it was moving at to the one reported (never so
        // fast at either end that it'd run past the end and come back).
        const length = t.route.length
        const most = (MAX_OVERSHOOT * length) / t.segmentMs
        const s0 = Math.min(metersPerMs(t.fromVelocity, t.from.lat), most)
        const s1 = Math.min(metersPerMs(t.toVelocity, t.to.lat), most)
        const along = t.route.pointAt(hermite(0, s0, length, s1, t.segmentMs, u))
        const speed = Math.max(hermiteSlope(0, s0, length, s1, t.segmentMs, u), 0)
        glide = along.pos
        const rad = (along.bearing * Math.PI) / 180
        t.vel = {
          lat: (speed * Math.cos(rad)) / M_PER_DEG_LAT,
          lon: (speed * Math.sin(rad)) / (M_PER_DEG_LAT * Math.cos((glide.lat * Math.PI) / 180)),
        }
      } else if (u < 1) {
        glide = {
          lat: hermite(t.from.lat, v0.lat, t.to.lat, v1.lat, t.segmentMs, u),
          lon: hermite(t.from.lon, v0.lon, t.to.lon, v1.lon, t.segmentMs, u),
        }
        t.vel = {
          lat: hermiteSlope(t.from.lat, v0.lat, t.to.lat, v1.lat, t.segmentMs, u),
          lon: hermiteSlope(t.from.lon, v0.lon, t.to.lon, v1.lon, t.segmentMs, u),
        }
      } else {
        // The next report is late: roll on at the speed it arrived with, easing to a stop.
        const over = Math.max(elapsed - t.segmentMs, 0)
        const carried = COAST_MS * (1 - Math.exp(-over / COAST_MS))
        glide = { lat: t.to.lat + v1.lat * carried, lon: t.to.lon + v1.lon * carried }
        const left = Math.exp(-over / COAST_MS)
        t.vel = { lat: v1.lat * left, lon: v1.lon * left }
      }
      let heading = t.fromHeading + (((t.toHeading - t.fromHeading + 540) % 360) - 180) * u
      // Settling onto the runway: carrying on at the rate it was descending, easing to a gentle touchdown.
      if (t.fromHeightFt > 0 && u < 1) {
        const [r0, r1] = settleRates(t.fromHeightFt, t.fromHeightRate, t.segmentMs)
        t.heightFt = Math.max(hermite(t.fromHeightFt, r0, 0, r1, t.segmentMs, u), 0)
        t.heightRate = hermiteSlope(t.fromHeightFt, r0, 0, r1, t.segmentMs, u)
      } else {
        t.heightFt = 0
        t.heightRate = 0
      }

      // Moving: onto the centerline it's on (if any), facing along it the way it's going.
      let offset = { lat: 0, lon: 0 }
      const moved = metersBetween(t.from, t.to)
      const speed = metersPerMs(t.vel, glide.lat)
      if (!t.parked && t.stoppedSince === null && (moved > MIN_MOVE_M || speed > MIN_SPEED)) {
        // Which way it's going: its drawn velocity, or the way between reports when barely moving.
        const motion = speed > MIN_SPEED ? bearingOf(t.vel, glide.lat) : bearing(t.from, t.to)
        // Moving away from where the nose points: a pushback. Without a reported nose, only at
        // pushback speed, so a tight turn between reports can't leave it facing backwards;
        // or coming to a stop (its next report has it stopped), when any drift back is
        // just the reports settling, never a turn.
        const slow = (t.info.groundSpeed ?? 0) < PUSHBACK_MAX_KT
        const stopping = t.toVelocity.lat === 0 && t.toVelocity.lon === 0
        const reversing = (t.nose !== null || slow || stopping) && angleBetween(motion, t.nose ?? t.heading) > 120
        let along = motion
        const snapped = MOTION.taxiwaySnap ? this.network?.snap(glide, motion) : null
        if (snapped) {
          offset = { lat: snapped.pos.lat - glide.lat, lon: snapped.pos.lon - glide.lon }
          along = angleBetween(snapped.bearing, motion) <= 90 ? snapped.bearing : snapped.bearing + 180
        }
        heading = reversing ? along + 180 : along
      }
      // Eased, so stepping on or off a line (or onto another) never jumps.
      const dt = t.steppedAt === null ? Infinity : Math.max(now - t.steppedAt, 0)
      t.steppedAt = now
      const kPos = 1 - Math.exp(-dt / SNAP_EASE_MS)
      const kTurn = 1 - Math.exp(-dt / TURN_EASE_MS)
      t.snapOffset = {
        lat: t.snapOffset.lat + (offset.lat - t.snapOffset.lat) * kPos,
        lon: t.snapOffset.lon + (offset.lon - t.snapOffset.lon) * kPos,
      }
      t.pos = { lat: glide.lat + t.snapOffset.lat, lon: glide.lon + t.snapOffset.lon }
      t.heading = (((t.heading + ((((heading - t.heading) % 360) + 540) % 360 - 180) * kTurn) % 360) + 360) % 360

      const fadeIn = Math.min((now - t.firstSeen) / MOTION.fadeInMs, 1)
      const fadeOut = 1 - Math.min(Math.max(overdue / MOTION.fadeOutMs, 0), 1)
      t.opacity = Math.min(fadeIn, fadeOut)
    }
  }

  /** Where a departing aircraft was drawn on the ground, for the airborne tracker to lift off from. */
  handoff(hex: string): Handoff | null {
    const t = this.tracks.get(hex)
    return t ? { pos: t.pos, velocity: t.vel, heading: t.heading, heightFt: t.heightFt, climbRate: t.heightRate } : null
  }
}

/** Reports this close together (ms) are the same report fetched again (allowing for fetch latency). */
const SAME_REPORT_MS = 1500
/** Below this ground speed (knots) the reported track is too noisy to say which way a route should arrive. */
const ROUTE_TRACK_KT = 4
/** A route can be this many times as long as the distance the speeds say it covered, plus this many meters, before it's taken to be wrong. */
const ROUTE_SPEED_SLACK = 1.5
const ROUTE_SLACK_M = 30
/** Tugs push back slower than this (knots); anything faster going "backwards" is really a tight turn. */
const PUSHBACK_MAX_KT = 8
/** Moving less than this between reports (meters) counts as standing still, for which way it faces. */
const MIN_MOVE_M = 1.5
/** How quickly (ms) the drawn position eases onto a centerline, and the nose round to its new direction. */
const SNAP_EASE_MS = 400
const TURN_EASE_MS = 450

function metersBetween(a: LatLon, b: LatLon) {
  const north = (b.lat - a.lat) * M_PER_DEG_LAT
  const east = (b.lon - a.lon) * M_PER_DEG_LAT * Math.cos((a.lat * Math.PI) / 180)
  return Math.hypot(north, east)
}

/** Degrees from north, from `a` toward `b`. */
function bearing(a: LatLon, b: LatLon) {
  const north = b.lat - a.lat
  const east = (b.lon - a.lon) * Math.cos((a.lat * Math.PI) / 180)
  return (Math.atan2(east, north) * 180) / Math.PI
}

/** The angle between two directions (0 to 180 degrees). */
function angleBetween(a: number, b: number) {
  return Math.abs((((a - b) % 360) + 540) % 360 - 180)
}

/** How much each new gap between updates moves the running average (0 to 1). */
const GAP_SMOOTHING = 0.3
/** Ground speed (knots) of a takeoff or landing roll, predicted a whole fetch ahead... */
const RUNWAY_SPEED_KT = 40
/** ...down to taxiing, which runs a fetch behind instead. */
const TAXI_SPEED_KT = 15
const M_PER_DEG_LAT = 111_320
const MS_PER_KT = 0.514444 / 1000

/** Fastest speeding up or slowing down believed (knots per ms): about an airliner's braking. */
const MAX_ACCEL = 6 / 1000
/** How a just-landed aircraft is assumed to brake (knots per ms) until its reports show how it really is. */
const LANDING_DECEL = 3 / 1000
/** Ahead of its reports (a predicted roll that overshot), it carries on at this fraction of their speed until they catch up. */
const OVERSHOT_SPEED = 0.6
/** Moving slower than this (meters per ms, about 1 kt) counts as stopped, for which way it faces. */
const MIN_SPEED = 0.0005
/** A late report: how long (ms) the aircraft takes to coast to a stop. */
const COAST_MS = 1500
const ZERO: LatLon = { lat: 0, lon: 0 }

/** A velocity (degrees per ms) from a speed (knots) and track (degrees from north) at latitude `lat`. */
function velocityOf(knots: number, track: number, lat: number): LatLon {
  const perMs = knots * MS_PER_KT
  const rad = (track * Math.PI) / 180
  return { lat: (perMs * Math.cos(rad)) / M_PER_DEG_LAT, lon: (perMs * Math.sin(rad)) / (M_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180)) }
}

function metersPerMs(v: LatLon, lat: number) {
  return Math.hypot(v.lat * M_PER_DEG_LAT, v.lon * M_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180))
}

/** Degrees from north of a velocity. */
function bearingOf(v: LatLon, lat: number) {
  return (Math.atan2(v.lon * Math.cos((lat * Math.PI) / 180), v.lat) * 180) / Math.PI
}

/** About where airliners rotate (knots): a takeoff roll isn't predicted to speed up past it. */
const ROTATE_KT = 160

/**
 * Where `f` will be `ms` after its report, carrying on straight at its ground
 * speed, changing by `accel` (knots per ms) until it'd stop, or reach `topKt`.
 */
function ahead(f: Flight, ms: number, accel = 0, topKt = Infinity): LatLon {
  const gs = f.groundSpeed ?? 0
  // How long the speed keeps changing (until it stops or tops out), then carries on.
  const changing = accel < 0 ? Math.min(ms, gs / -accel) : accel > 0 ? Math.min(ms, Math.max(topKt - gs, 0) / accel) : 0
  const after = accel < 0 ? 0 : ms - changing
  const meters = (gs * changing + 0.5 * accel * changing * changing + (gs + accel * changing) * after) * MS_PER_KT
  const rad = ((f.track ?? 0) * Math.PI) / 180
  return {
    lat: f.lat + (meters * Math.cos(rad)) / M_PER_DEG_LAT,
    lon: f.lon + (meters * Math.sin(rad)) / (M_PER_DEG_LAT * Math.cos((f.lat * Math.PI) / 180)),
  }
}

/**
 * The velocities (degrees per ms) a curve from `from` to `to` over `ms` starts
 * and ends at, slowed where they're so fast along the way between them (more
 * than three times the average) that the curve would run past `to` and come
 * back, or back past `from` (as hermite() would); stopped if the two are the same point.
 */
function noOvershoot(from: LatLon, v0: LatLon, to: LatLon, v1: LatLon, ms: number): [LatLon, LatLon] {
  if (ms <= 0) return [v0, v1]
  const cos = Math.cos((from.lat * Math.PI) / 180)
  const [north, east] = [to.lat - from.lat, (to.lon - from.lon) * cos]
  const distance2 = north * north + east * east
  if (distance2 === 0) return [ZERO, ZERO]
  const limit = (v: LatLon) => {
    // How fast it's going along the way, as a multiple of the average.
    const ratio = ((v.lat * north + v.lon * cos * east) / distance2) * ms
    return ratio > MAX_OVERSHOOT ? { lat: (v.lat * MAX_OVERSHOOT) / ratio, lon: (v.lon * MAX_OVERSHOOT) / ratio } : v
  }
  return [limit(v0), limit(v1)]
}

/** The fastest (as a multiple of the average speed between reports) a curve can start or end without overshooting. */
const MAX_OVERSHOOT = 3

/**
 * The descent rates (feet per ms, negative) settling from `heightFt` onto the
 * runway over `ms` starts and ends at: the rate it was descending (`rate`),
 * and a gentle touchdown (TOUCHDOWN_SINK_FPM), each limited so the curve never
 * climbs or dips below the runway on the way (see noOvershoot).
 */
function settleRates(heightFt: number, rate: number, ms: number): [number, number] {
  const most = (MAX_OVERSHOOT * heightFt) / ms
  return [-clamp(-rate, 0, most), -Math.min(TOUCHDOWN_SINK_FPM / 60_000, most)]
}

/** How fast (feet per minute) a landing settles onto the runway at touchdown. */
const TOUCHDOWN_SINK_FPM = 150

/** Whether `target` lies behind a plane at `pos` pointing along `heading`. */
function isBehind(pos: LatLon, target: LatLon, heading: number) {
  const north = target.lat - pos.lat
  const east = (target.lon - pos.lon) * Math.cos((pos.lat * Math.PI) / 180)
  const rad = (heading * Math.PI) / 180
  return north * Math.cos(rad) + east * Math.sin(rad) < 0
}

function clamp(v: number, min: number, max: number) {
  return Math.min(Math.max(v, min), max)
}
