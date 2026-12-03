/**
 * Recordings of the aircraft feed (desktop app only), for playing back later
 * with a timebar. The page sends each poll's aircraft as one line of JSON
 * (src/services/recording/format.ts says what's in it); this keeps them on disk
 * under userData/recordings/<id>/:
 *
 *   meta.json              what the recording is: when, where, how long, its chunks
 *   chunk-0000.ndjson      the chunk being written, one line per poll
 *   chunk-0000.ndjson.gz   a finished chunk, compressed (about 10x smaller)
 *   weather.ndjson         the weather recorded with it, if any (see below)
 *   weather/radar-<t>.bin.gz, clouds-<t>.bin.gz, echotops-<t>.bin.gz
 *                          weather frames, packed and compressed by the page
 *                          (src/services/recording/weatherFrames.ts)
 *
 * Weather is optional, chosen when starting (`layers`): the airport's METAR and
 * ATIS, the radar (with its echo tops), and the clouds. Each piece the page
 * sends is a line of weather.ndjson: small ones (METAR, ATIS) in the line
 * itself, frames as a file the line names.
 *
 * Each chunk holds CHUNK_MS of polls, so playback loads only the part it's
 * showing and a crash loses at most the line being written. A recording has a
 * set length and stops itself at the end, here rather than in the page, so it
 * stops on time even if the page reloads; it can be stopped early. While one
 * runs the computer is kept from sleeping.
 */
import { app, BrowserWindow, powerSaveBlocker, shell } from 'electron'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

/** How much of the recording each chunk file holds. Must match CHUNK_MS in src/services/recording/format.ts. */
export const CHUNK_MS = 10 * 60_000
/** Shortest and longest recording allowed. */
const MIN_DURATION_MS = 60_000
const MAX_DURATION_MS = 7 * 24 * 60 * 60_000
/** How often meta.json is brought up to date while recording (it's also written as each chunk closes). */
const META_EVERY_MS = 60_000
/** Recording ids are made here from the start time; anything else asked for is refused, so a request can't reach outside the folder. */
const ID_PATTERN = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(-\d+)?$/

function rootDir() {
  return path.join(app.getPath('userData'), 'recordings')
}

function dirOf(id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('No such recording')
  return path.join(rootDir(), id)
}

const chunkName = (index) => `chunk-${String(index).padStart(4, '0')}.ndjson`

/** Kinds of weather kept in the line itself, and kept as a frame file of their own. */
const INLINE_WEATHER = new Set(['metar', 'atis'])
const FRAME_WEATHER = new Set(['radar', 'clouds', 'echotops'])
const FRAME_PATTERN = /^(radar|clouds|echotops)-\d+\.bin\.gz$/
const WEATHER_INDEX = 'weather.ndjson'

/** The optional layers, from what the page asked for. */
function layersFrom(layers) {
  return { airportWeather: layers?.airportWeather === true, radar: layers?.radar === true, clouds: layers?.clouds === true }
}

/**
 * The recording running now, or null: its meta (as kept in meta.json), the
 * chunk being written, the timer that ends it, and the sleep blocker's id.
 */
let active = null
/** Writes happen one after another, in the order they were asked for. */
let queue = Promise.resolve()

function enqueue(job) {
  const run = queue.then(job)
  queue = run.catch((err) => console.warn('Recording:', err?.message ?? err))
  return run
}

/** What the page shows: the recording running, if any. */
export function recordingStatus() {
  if (!active) return { active: null }
  const { id, name, startedAt, endsAt, snapshots, bytes, layers } = active.meta
  return { active: { id, name, startedAt, endsAt, snapshots, bytes, layers } }
}

export function isRecording() {
  return active !== null
}

/** When the recording running now ends by itself, or null. */
export function recordingEndsAt() {
  return active?.meta.endsAt ?? null
}

function broadcast() {
  const status = recordingStatus()
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send('recording-status', status)
}

/** A folder name from the time, e.g. 2026-12-03_14-05-00 (with -2, -3... if taken). */
function newId(at) {
  const d = new Date(at)
  const pad = (n) => String(n).padStart(2, '0')
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`
  let id = base
  for (let n = 2; existsSync(path.join(rootDir(), id)); n++) id = `${base}-${n}`
  return id
}

/**
 * Starts recording for `durationMs` (required). `airport`, `center` and
 * `pollMs` are kept with it, so playback can tell it's for the airport showing;
 * `layers` says which weather to keep too (airportWeather, radar, clouds).
 */
export async function startRecording({ durationMs, name, airport, center, pollMs, layers }) {
  if (active) throw new Error('Already recording')
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs)) throw new Error('A recording needs a length')
  if (durationMs < MIN_DURATION_MS || durationMs > MAX_DURATION_MS) throw new Error('A recording can be 1 minute to 7 days long')
  const startedAt = Date.now()
  await mkdir(rootDir(), { recursive: true })
  const id = newId(startedAt)
  const dir = path.join(rootDir(), id)
  await mkdir(dir)
  const meta = {
    version: 1,
    id,
    name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : null,
    airport: String(airport ?? ''),
    center: center && typeof center.lat === 'number' && typeof center.lon === 'number' ? { lat: center.lat, lon: center.lon } : null,
    pollMs: typeof pollMs === 'number' ? pollMs : null,
    startedAt,
    endsAt: startedAt + durationMs,
    endedAt: null,
    state: 'recording',
    snapshots: 0,
    bytes: 0,
    chunks: [],
    layers: layersFrom(layers),
    /** Per kind of weather: how many pieces, and their size on disk. */
    weather: {},
  }
  await writeMeta(dir, meta)
  active = {
    meta,
    dir,
    chunk: null,
    closed: false,
    metaWrittenAt: startedAt,
    timer: setTimeout(() => stopRecording('complete'), durationMs),
    blocker: powerSaveBlocker.start('prevent-app-suspension'),
  }
  console.log(`Recording ${id} for ${Math.round(durationMs / 60_000)} min`)
  broadcast()
  return recordingStatus()
}

/** One poll from the page: `t` when it arrived (epoch ms), `line` its JSON. Ignored when not recording. */
export function addSnapshot(snapshot) {
  const rec = active
  if (!rec || !snapshot || typeof snapshot.t !== 'number' || typeof snapshot.line !== 'string') return
  const { t, line } = snapshot
  if (t < rec.meta.startedAt || t > rec.meta.endsAt) return
  const index = Math.floor((t - rec.meta.startedAt) / CHUNK_MS)
  enqueue(async () => {
    // Polls sent before it stopped are still kept: the stop is queued after them.
    if (rec.closed) return
    if (rec.chunk && rec.chunk.index !== index) await closeChunk(rec)
    if (!rec.chunk) {
      rec.chunk = { index, from: t, to: t, count: 0 }
      rec.meta.chunks.push(rec.chunk)
    }
    const text = line + '\n'
    await appendFile(path.join(rec.dir, chunkName(index)), text)
    rec.chunk.to = t
    rec.chunk.count++
    rec.meta.snapshots++
    rec.meta.bytes += Buffer.byteLength(text)
    if (Date.now() - rec.metaWrittenAt > META_EVERY_MS) {
      rec.metaWrittenAt = Date.now()
      await writeMeta(rec.dir, rec.meta)
    }
  }).then(broadcast, () => {})
}

/** Compresses the chunk being written, and notes it in meta.json. */
async function closeChunk(rec) {
  const chunk = rec.chunk
  rec.chunk = null
  if (!chunk) return
  const bytes = await compressChunk(rec.dir, chunk.index)
  // Counted at its compressed size from here on.
  chunk.bytes = bytes ?? undefined
  if (bytes !== null) rec.meta.bytes = totalBytes(rec.meta)
  rec.metaWrittenAt = Date.now()
  await writeMeta(rec.dir, rec.meta)
}

/** Everything on disk: the chunks (finished ones at their compressed size) and the weather. */
function totalBytes(meta) {
  const chunks = meta.chunks.reduce((sum, c) => sum + (c.bytes ?? 0), 0)
  const weather = Object.values(meta.weather ?? {}).reduce((sum, w) => sum + (w.bytes ?? 0), 0)
  return chunks + weather
}

/**
 * A piece of weather from the page: `t` when it was taken (epoch ms), `kind`,
 * and either `data` (JSON text: metar, atis) or `bytes` (a packed frame:
 * radar, clouds, echotops). Ignored when not recording, or not recording that layer.
 */
export function addWeather(piece) {
  const rec = active
  if (!rec || !piece || typeof piece.t !== 'number' || typeof piece.kind !== 'string') return
  const { t, kind } = piece
  if (t < rec.meta.startedAt - 60_000 || t > rec.meta.endsAt) return
  const { layers } = rec.meta
  const wanted = kind === 'metar' || kind === 'atis' ? layers.airportWeather : kind === 'clouds' ? layers.clouds : layers.radar
  if (!wanted) return
  let line
  let frame = null
  if (INLINE_WEATHER.has(kind) && typeof piece.data === 'string') {
    // Checked as JSON, so a bad piece can't break the index.
    try {
      line = JSON.stringify({ t, kind, data: JSON.parse(piece.data) })
    } catch {
      return
    }
  } else if (FRAME_WEATHER.has(kind) && piece.bytes instanceof Uint8Array) {
    frame = { file: `${kind}-${Math.round(t)}.bin.gz`, bytes: piece.bytes }
    line = JSON.stringify({ t, kind, file: frame.file, size: frame.bytes.length })
  } else return
  enqueue(async () => {
    if (rec.closed) return
    let size = 0
    if (frame) {
      await mkdir(path.join(rec.dir, 'weather'), { recursive: true })
      await writeFile(path.join(rec.dir, 'weather', frame.file), frame.bytes)
      size += frame.bytes.length
    }
    const text = line + '\n'
    await appendFile(path.join(rec.dir, WEATHER_INDEX), text)
    size += Buffer.byteLength(text)
    const w = (rec.meta.weather[kind] ??= { count: 0, bytes: 0 })
    w.count++
    w.bytes += size
    rec.meta.bytes += size
  }).then(broadcast, () => {})
}

/** A recording's weather index as text, one piece per line ('' if it has none). */
export async function readWeatherIndex(id) {
  try {
    return await readFile(path.join(dirOf(id), WEATHER_INDEX), 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') return ''
    throw err
  }
}

/** One weather frame of a recording, as the page packed it. */
export async function readWeatherFrame(id, file) {
  if (typeof file !== 'string' || !FRAME_PATTERN.test(file)) throw new Error('No such frame')
  return new Uint8Array(await readFile(path.join(dirOf(id), 'weather', file)))
}

/** chunk-N.ndjson to chunk-N.ndjson.gz; resolves to the compressed size, or null if there was nothing to compress. */
async function compressChunk(dir, index) {
  const raw = path.join(dir, chunkName(index))
  let text
  try {
    text = await readFile(raw)
  } catch {
    return null
  }
  const packed = await gzipAsync(text, { level: 9 })
  await writeFile(raw + '.gz', packed)
  await unlink(raw)
  return packed.length
}

/**
 * Stops the recording running: 'complete' when its time is up, 'stopped' when
 * stopped early (or the app's closing).
 */
export function stopRecording(reason = 'stopped') {
  const rec = active
  if (!rec) return Promise.resolve(recordingStatus())
  clearTimeout(rec.timer)
  if (powerSaveBlocker.isStarted(rec.blocker)) powerSaveBlocker.stop(rec.blocker)
  active = null
  return enqueue(async () => {
    rec.closed = true
    await closeChunk(rec)
    rec.meta.state = reason
    rec.meta.endedAt = Math.min(Date.now(), rec.meta.endsAt)
    await writeMeta(rec.dir, rec.meta)
    console.log(`Recording ${rec.meta.id} ${reason}: ${rec.meta.snapshots} polls`)
  })
    .catch(() => {})
    .then(() => {
      broadcast()
      return recordingStatus()
    })
}

async function writeMeta(dir, meta) {
  // Written aside and moved into place, so a crash never leaves it half written.
  const file = path.join(dir, 'meta.json')
  await writeFile(file + '.tmp', JSON.stringify(meta, null, 1))
  await rename(file + '.tmp', file)
}

async function readMeta(dir) {
  for (const name of ['meta.json', 'meta.json.tmp']) {
    try {
      return JSON.parse(await readFile(path.join(dir, name), 'utf8'))
    } catch {
      // Try the other.
    }
  }
  return null
}

/**
 * A recording left 'recording' that isn't running (the app crashed or was
 * killed): compress what it got, take its chunks and end from the files, and
 * mark it 'interrupted'.
 */
async function repair(dir, meta) {
  const files = await readdir(dir)
  const chunks = []
  let snapshots = 0
  for (const file of files) {
    const m = /^chunk-(\d+)\.ndjson(\.gz)?$/.exec(file)
    if (!m || (m[2] && files.includes(file.slice(0, -3)))) continue
    const index = Number(m[1])
    if (!m[2]) await compressChunk(dir, index)
    const text = await readChunkText(dir, index).catch(() => '')
    // Only whole lines: the last may have been cut off mid-write.
    const times = text
      .split('\n')
      .map((l) => {
        try {
          return JSON.parse(l).t
        } catch {
          return NaN
        }
      })
      .filter(Number.isFinite)
    if (!times.length) continue
    const bytes = (await stat(path.join(dir, chunkName(index) + '.gz')).catch(() => null))?.size
    chunks.push({ index, from: times[0], to: times[times.length - 1], count: times.length, bytes })
    snapshots += times.length
  }
  chunks.sort((a, b) => a.index - b.index)
  meta.chunks = chunks
  meta.snapshots = snapshots
  meta.weather = await weatherTotals(dir)
  meta.bytes = totalBytes(meta)
  meta.state = 'interrupted'
  meta.endedAt = chunks.length ? chunks[chunks.length - 1].to : meta.startedAt
  await writeMeta(dir, meta)
  return meta
}

/** Per kind, how many pieces of weather a recording's index lists and their size (for one left unfinished). */
async function weatherTotals(dir) {
  const totals = {}
  const text = await readFile(path.join(dir, WEATHER_INDEX), 'utf8').catch(() => '')
  for (const l of text.split('\n')) {
    let piece
    try {
      piece = JSON.parse(l)
    } catch {
      continue
    }
    const w = (totals[piece.kind] ??= { count: 0, bytes: 0 })
    w.count++
    w.bytes += Buffer.byteLength(l) + 1 + (piece.size ?? 0)
  }
  return totals
}

/** Every recording kept, newest first, mending any left unfinished by a crash. */
export async function listRecordings() {
  let ids
  try {
    ids = (await readdir(rootDir())).filter((id) => ID_PATTERN.test(id))
  } catch {
    return []
  }
  const list = []
  for (const id of ids) {
    const dir = path.join(rootDir(), id)
    let meta = await readMeta(dir)
    if (!meta) continue
    if (active?.meta.id === id) meta = active.meta
    else if (meta.state === 'recording') meta = await enqueue(() => repair(dir, meta)).catch(() => meta)
    list.push(meta)
  }
  return list.sort((a, b) => b.startedAt - a.startedAt)
}

async function readChunkText(dir, index) {
  const raw = path.join(dir, chunkName(index))
  // The plain file wins: if both are there, compressing it didn't finish.
  if (existsSync(raw)) return readFile(raw, 'utf8')
  return (await gunzipAsync(await readFile(raw + '.gz'))).toString('utf8')
}

/** One chunk of a recording as text, one poll per line. */
export async function readRecordingChunk(id, index) {
  if (!Number.isInteger(index) || index < 0) throw new Error('No such chunk')
  return readChunkText(dirOf(id), index)
}

export async function deleteRecording(id) {
  if (active?.meta.id === id) throw new Error('Stop the recording first')
  await rm(dirOf(id), { recursive: true, force: true })
}

/** Opens the recording's folder (or the recordings folder) in the file manager. */
export async function revealRecording(id) {
  const dir = id ? dirOf(id) : rootDir()
  await mkdir(dir, { recursive: true })
  await shell.openPath(dir)
}
