import type { CloudField } from '../../rendering/map/clouds'
import type { Radar } from '../../rendering/map/radar'
import type { EchoTops } from '../api/echoTops'

/**
 * Weather frames for recordings: the radar, the clouds and the echo tops as
 * the maps use them, packed small. Each is a JSON header and a few typed
 * arrays, gzipped:
 *
 *   [header length: u32][header JSON][array][array]...
 *
 * Kept at half the size the maps work at (512 radar pixels, 256 cloud pixels
 * across the map), still finer than the radar's 1 km and the satellite's 2 km
 * cells, and about a quarter the size. Cloud opacity is kept to 1/255, heights
 * to 10 ft.
 */

type Section = Uint8Array | Uint16Array

/** How each array's laid out after the header. */
interface SectionInfo {
  name: string
  type: 'u8' | 'u16'
  length: number
}

/** Radar kept this many pixels across. */
const RADAR_PX = 512
/** Clouds kept at this fraction of the field's size. */
const CLOUD_SCALE = 2

async function pack(header: Record<string, unknown>, sections: Record<string, Section>): Promise<Uint8Array> {
  const infos: SectionInfo[] = Object.entries(sections).map(([name, a]) => ({ name, type: a instanceof Uint16Array ? 'u16' : 'u8', length: a.length }))
  const head = new TextEncoder().encode(JSON.stringify({ ...header, sections: infos }))
  const size = 4 + head.length + Object.values(sections).reduce((sum, a) => sum + a.byteLength, 0)
  const out = new Uint8Array(size)
  new DataView(out.buffer).setUint32(0, head.length, true)
  out.set(head, 4)
  let offset = 4 + head.length
  for (const a of Object.values(sections)) {
    out.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), offset)
    offset += a.byteLength
  }
  return gzip(out)
}

async function unpack(packed: Uint8Array): Promise<{ header: Record<string, unknown>; sections: Record<string, Section> }> {
  const bytes = await gunzip(packed)
  const headLength = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true)
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headLength)))
  const sections: Record<string, Section> = {}
  let offset = 4 + headLength
  for (const s of header.sections as SectionInfo[]) {
    const byteLength = s.length * (s.type === 'u16' ? 2 : 1)
    // Copied out, so each array starts on its own boundary.
    const copy = bytes.slice(offset, offset + byteLength)
    sections[s.name] = s.type === 'u16' ? new Uint16Array(copy.buffer) : copy
    offset += byteLength
  }
  return { header, sections }
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

// ---- Radar --------------------------------------------------------------------------------

export async function packRadar(radar: Radar): Promise<Uint8Array> {
  const n = RADAR_PX
  const k = radar.size / n
  // The picture, scaled down and kept as a PNG (mostly see-through, so it's small).
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = n
  canvas.getContext('2d')!.drawImage(radar.image, 0, 0, n, n)
  const png = new Uint8Array(await (await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG failed'))), 'image/png'))).arrayBuffer())
  // What's falling and how hard: per kept pixel, the heaviest of the pixels it covers.
  const kind = new Uint8Array(n * n)
  const intensity = new Uint8Array(n * n)
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      let best = -1
      for (let dy = 0; dy < k; dy++) {
        for (let dx = 0; dx < k; dx++) {
          const p = (Math.floor(row * k) + dy) * radar.size + Math.floor(col * k) + dx
          if (radar.kind[p] && radar.intensity[p] >= best) {
            best = radar.intensity[p]
            kind[row * n + col] = radar.kind[p]
          }
        }
      }
      intensity[row * n + col] = Math.max(best, 0)
    }
  }
  return pack({ bounds: radar.bounds, validTime: radar.validTime?.getTime() ?? null, size: n }, { png, kind, intensity })
}

export async function unpackRadar(packed: Uint8Array): Promise<Radar> {
  const { header, sections } = await unpack(packed)
  const n = header.size as number
  const bitmap = await createImageBitmap(new Blob([sections.png as BlobPart], { type: 'image/png' }))
  const image = document.createElement('canvas')
  image.width = image.height = n
  image.getContext('2d')!.drawImage(bitmap, 0, 0)
  bitmap.close()
  return {
    image,
    bounds: header.bounds as Radar['bounds'],
    validTime: typeof header.validTime === 'number' ? new Date(header.validTime) : null,
    size: n,
    kind: sections.kind as Uint8Array,
    intensity: sections.intensity as Uint8Array,
  }
}

// ---- Clouds -------------------------------------------------------------------------------

export async function packClouds(field: CloudField): Promise<Uint8Array> {
  const n = Math.floor(field.size / CLOUD_SCALE)
  const sections: Record<string, Section> = {}
  field.bands.forEach((band, b) => {
    if (!band) return
    const out = new Uint8Array(n * n)
    for (let i = 0; i < n * n; i++) out[i] = Math.round(average(band, field.size, i, n) * 255)
    sections[`band${b}`] = out
  })
  if (field.topsFt) {
    // 0 where there's none; otherwise tens of feet, plus one.
    const tops = new Uint16Array(n * n)
    for (let i = 0; i < n * n; i++) {
      const v = average(field.topsFt, field.size, i, n)
      tops[i] = Number.isNaN(v) ? 0 : Math.min(Math.max(Math.round(v / 10) + 1, 1), 65535)
    }
    sections.tops = tops
  }
  const header = { radiusNm: field.radiusNm, size: n, bands: field.bands.length, layers: field.layers, satelliteTime: field.satelliteTime?.getTime() ?? null }
  return pack(header, sections)
}

export async function unpackClouds(packed: Uint8Array): Promise<CloudField> {
  const { header, sections } = await unpack(packed)
  const n = header.size as number
  const bands = Array.from({ length: header.bands as number }, (_, b) => {
    const kept = sections[`band${b}`]
    if (!kept) return null
    const alpha = new Float32Array(n * n)
    for (let i = 0; i < alpha.length; i++) alpha[i] = kept[i] / 255
    return alpha
  })
  const kept = sections.tops
  const topsFt = kept ? Float32Array.from(kept, (v) => (v === 0 ? NaN : (v - 1) * 10)) : null
  return {
    radiusNm: header.radiusNm as number,
    size: n,
    bands,
    layers: header.layers as CloudField['layers'],
    topsFt,
    satelliteTime: typeof header.satelliteTime === 'number' ? new Date(header.satelliteTime) : null,
  }
}

/** The mean of the pixels of `values` (`size` across) that kept pixel `i` (`n` across) covers, leaving out NaNs (NaN if all are). */
function average(values: Float32Array, size: number, i: number, n: number) {
  const k = size / n
  const row = Math.floor(i / n) * k
  const col = (i % n) * k
  let sum = 0
  let count = 0
  for (let dy = 0; dy < k; dy++) {
    for (let dx = 0; dx < k; dx++) {
      const v = values[(row + dy) * size + col + dx]
      if (Number.isNaN(v)) continue
      sum += v
      count++
    }
  }
  return count ? sum / count : NaN
}

// ---- Echo tops ----------------------------------------------------------------------------

export async function packEchoTops(tops: EchoTops): Promise<Uint8Array> {
  const kept = new Uint16Array(tops.topsFt.length)
  for (let i = 0; i < kept.length; i++) {
    const v = tops.topsFt[i]
    kept[i] = Number.isNaN(v) ? 0 : Math.min(Math.max(Math.round(v / 10) + 1, 1), 65535)
  }
  const { north, west, step, nx, ny } = tops
  return pack({ north, west, step, nx, ny, time: tops.time.getTime() }, { tops: kept })
}

export async function unpackEchoTops(packed: Uint8Array): Promise<EchoTops> {
  const { header, sections } = await unpack(packed)
  return {
    north: header.north as number,
    west: header.west as number,
    step: header.step as number,
    nx: header.nx as number,
    ny: header.ny as number,
    topsFt: Float32Array.from(sections.tops, (v) => (v === 0 ? NaN : (v - 1) * 10)),
    time: new Date(header.time as number),
  }
}
