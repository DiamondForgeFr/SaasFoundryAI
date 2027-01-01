import { crc32, inflateRawSync } from 'node:zlib'

/**
 * One file of a zip archive, read in memory (#1522). The archive is the artifact of a CI run, written by a job that whoever opened the pull request
 * may have changed: it is data, and this reader treats it as such.
 *
 * - **Nothing is extracted.** No file is created, no name of the archive becomes a path: the one file that is wanted is looked up by its exact name
 *   in the central directory, and its bytes are returned. A name such as `../x` or `/etc/x` is a name that matches or does not.
 * - **Everything is bounded.** The archive, the number of its entries and the size of the file once inflated each have a limit, and the inflation stops at
 *   the limit: an archive that claims a small file and holds a large one (a bomb) is refused, not expanded.
 * - **The file is checked.** Its inflated length and its CRC-32 must be what the central directory says. A short or damaged archive is `corrupt`.
 * - **What is not understood is refused**: an encrypted entry, a method other than stored and deflate, the 64-bit format, an entry named twice (it would
 *   be anyone's guess which one is meant).
 */

export const ZIP_MAX_ENTRIES = 5000

export type ZipRead = { ok: true; data: Buffer } | { ok: false; reason: 'missing' | 'too-large' | 'unsupported' | 'corrupt' }

const EOCD = 0x06054b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50
const EOCD_MIN = 22
/** The comment of an archive is 65535 bytes at most: the end record is within that of the end. */
const EOCD_SEARCH = EOCD_MIN + 0xffff

interface Entry {
  name: string
  flags: number
  method: number
  crc: number
  compressed: number
  size: number
  offset: number
}

/**
 * The file named `name` of the archive, at most `maxBytes` long once inflated. `name` is compared byte for byte with the entry names of the archive.
 */
export function readZipEntry(zip: Buffer, name: string, maxBytes: number): ZipRead {
  const end = findEndRecord(zip)
  if (end === undefined) return { ok: false, reason: 'corrupt' }
  if (end.count === 0xffff || end.size === 0xffffffff || end.offset === 0xffffffff) return { ok: false, reason: 'unsupported' }
  if (end.count > ZIP_MAX_ENTRIES) return { ok: false, reason: 'too-large' }
  if (end.offset + end.size > zip.length) return { ok: false, reason: 'corrupt' }

  const wanted: Entry[] = []
  let at = end.offset
  for (let index = 0; index < end.count; index++) {
    if (at + 46 > end.offset + end.size || zip.readUInt32LE(at) !== CENTRAL) return { ok: false, reason: 'corrupt' }
    const nameLength = zip.readUInt16LE(at + 28)
    const extraLength = zip.readUInt16LE(at + 30)
    const commentLength = zip.readUInt16LE(at + 32)
    const next = at + 46 + nameLength + extraLength + commentLength
    if (next > end.offset + end.size) return { ok: false, reason: 'corrupt' }
    const entry: Entry = {
      name: zip.toString('utf8', at + 46, at + 46 + nameLength),
      flags: zip.readUInt16LE(at + 8),
      method: zip.readUInt16LE(at + 10),
      crc: zip.readUInt32LE(at + 16),
      compressed: zip.readUInt32LE(at + 20),
      size: zip.readUInt32LE(at + 24),
      offset: zip.readUInt32LE(at + 42)
    }
    if (entry.name === name) wanted.push(entry)
    at = next
  }

  if (wanted.length === 0) return { ok: false, reason: 'missing' }
  if (wanted.length > 1) return { ok: false, reason: 'unsupported' }
  const entry = wanted[0]
  if ((entry.flags & 0x1) !== 0 || (entry.flags & 0x40) !== 0) return { ok: false, reason: 'unsupported' }
  if (entry.compressed === 0xffffffff || entry.size === 0xffffffff || entry.offset === 0xffffffff) return { ok: false, reason: 'unsupported' }
  if (entry.size > maxBytes) return { ok: false, reason: 'too-large' }

  if (entry.offset + 30 > zip.length || zip.readUInt32LE(entry.offset) !== LOCAL) return { ok: false, reason: 'corrupt' }
  const start = entry.offset + 30 + zip.readUInt16LE(entry.offset + 26) + zip.readUInt16LE(entry.offset + 28)
  if (start + entry.compressed > zip.length) return { ok: false, reason: 'corrupt' }
  const stored = zip.subarray(start, start + entry.compressed)

  let data: Buffer
  if (entry.method === 0) {
    if (entry.compressed !== entry.size) return { ok: false, reason: 'corrupt' }
    data = Buffer.from(stored)
  } else if (entry.method === 8) {
    try {
      // one byte more than declared: a stream that inflates past what the directory says is refused below, and never expanded further
      data = inflateRawSync(stored, { maxOutputLength: Math.max(1, entry.size + 1) })
    } catch (error) {
      return { ok: false, reason: (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ? 'too-large' : 'corrupt' }
    }
  } else return { ok: false, reason: 'unsupported' }

  if (data.length !== entry.size || crc32(data) !== entry.crc) return { ok: false, reason: 'corrupt' }
  return { ok: true, data }
}

/** The end-of-central-directory record: the last one that is a record and whose comment ends the archive. */
function findEndRecord(zip: Buffer): { count: number; size: number; offset: number } | undefined {
  if (zip.length < EOCD_MIN) return undefined
  const floor = Math.max(0, zip.length - EOCD_SEARCH)
  for (let at = zip.length - EOCD_MIN; at >= floor; at--) {
    if (zip.readUInt32LE(at) !== EOCD) continue
    if (at + EOCD_MIN + zip.readUInt16LE(at + 20) !== zip.length) continue
    // one disk only: an archive in parts is not an artifact of CI
    if (zip.readUInt16LE(at + 4) !== 0 || zip.readUInt16LE(at + 6) !== 0 || zip.readUInt16LE(at + 8) !== zip.readUInt16LE(at + 10)) continue
    return { count: zip.readUInt16LE(at + 10), size: zip.readUInt32LE(at + 12), offset: zip.readUInt32LE(at + 16) }
  }
  return undefined
}
