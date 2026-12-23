import { deflateRawSync } from 'node:zlib'

import { readZipEntry, ZIP_MAX_ENTRIES } from '../../../security/blocker/zip'
import { makeZip } from '../../helpers/blocker-forge'

// #1522 — the artifact of the run is data written by a job the pull request may have changed: one file is read from it, in memory, bounded and checked.

const LIMIT = 1024 * 1024

describe('the zip reader of the report artifact (#1522)', () => {
  it('reads a deflated file and a stored one, byte for byte', () => {
    const zip = makeZip([
      { name: 'report.md', data: '# Dependency security', method: 8 },
      { name: 'report.json', data: '{"schema":1}', method: 0 }
    ])
    expect(readZipEntry(zip, 'report.json', LIMIT)).toEqual({ ok: true, data: Buffer.from('{"schema":1}') })
    expect(readZipEntry(zip, 'report.md', LIMIT)).toEqual({ ok: true, data: Buffer.from('# Dependency security') })
  })

  it('finds the file by its exact name and by nothing else: a path is a name that matches or does not', () => {
    const zip = makeZip([
      { name: '../report.json', data: 'outside' },
      { name: 'raw/report.json', data: 'raw' }
    ])
    expect(readZipEntry(zip, 'report.json', LIMIT)).toEqual({ ok: false, reason: 'missing' })
    expect(readZipEntry(zip, '../report.json', LIMIT)).toEqual({ ok: true, data: Buffer.from('outside') })
    expect(readZipEntry(zip, 'REPORT.JSON', LIMIT)).toEqual({ ok: false, reason: 'missing' })
  })

  it('refuses a file named twice: nobody can tell which one is meant', () => {
    const zip = makeZip([
      { name: 'report.json', data: 'one' },
      { name: 'report.json', data: 'two' }
    ])
    expect(readZipEntry(zip, 'report.json', LIMIT)).toEqual({ ok: false, reason: 'unsupported' })
  })

  it('refuses a file larger than the limit before inflating it, by what the directory says', () => {
    const zip = makeZip([{ name: 'report.json', data: Buffer.alloc(2048, 0x20) }])
    expect(readZipEntry(zip, 'report.json', 1024)).toEqual({ ok: false, reason: 'too-large' })
  })

  it('does not expand a bomb: a file that inflates past what the directory says is refused', () => {
    // the directory claims 10 bytes; the stream holds 5 MiB of spaces
    const bomb = Buffer.alloc(5 * 1024 * 1024, 0x20)
    const zip = makeZip([{ name: 'report.json', data: bomb, size: 10 }])
    const read = readZipEntry(zip, 'report.json', LIMIT)
    expect(read.ok).toBe(false)
    expect(['too-large', 'corrupt']).toContain(read.ok ? '' : read.reason)
  })

  it('refuses a file whose checksum or length is not what the directory says', () => {
    expect(readZipEntry(makeZip([{ name: 'report.json', data: 'abcdef', crc: 1 }]), 'report.json', LIMIT)).toEqual({ ok: false, reason: 'corrupt' })
    expect(readZipEntry(makeZip([{ name: 'report.json', data: 'abcdef', size: 3, method: 0 }]), 'report.json', LIMIT)).toEqual({ ok: false, reason: 'corrupt' })
  })

  it('refuses what it does not understand: an encrypted entry, another method, a stream that is not deflate', () => {
    expect(readZipEntry(makeZip([{ name: 'report.json', data: 'x', flags: 1 }]), 'report.json', LIMIT)).toEqual({ ok: false, reason: 'unsupported' })
    const garbage = makeZip([{ name: 'report.json', data: 'x', method: 0 }])
    // the same archive with method 12 (bzip2) in both headers
    const other = Buffer.from(garbage)
    other.writeUInt16LE(12, 8)
    const centralAt = other.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    other.writeUInt16LE(12, centralAt + 10)
    expect(readZipEntry(other, 'report.json', LIMIT)).toEqual({ ok: false, reason: 'unsupported' })
    const notDeflate = makeZip([{ name: 'report.json', data: 'x', method: 0 }])
    const at = notDeflate.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    notDeflate.writeUInt16LE(8, at + 10)
    expect(readZipEntry(notDeflate, 'report.json', LIMIT)).toEqual({ ok: false, reason: 'corrupt' })
  })

  it('refuses an archive that is cut, empty or not an archive', () => {
    const zip = makeZip([{ name: 'report.json', data: 'x'.repeat(200) }])
    expect(readZipEntry(zip.subarray(0, zip.length - 10), 'report.json', LIMIT)).toEqual({ ok: false, reason: 'corrupt' })
    expect(readZipEntry(zip.subarray(0, 40), 'report.json', LIMIT)).toEqual({ ok: false, reason: 'corrupt' })
    expect(readZipEntry(Buffer.alloc(0), 'report.json', LIMIT)).toEqual({ ok: false, reason: 'corrupt' })
    expect(readZipEntry(Buffer.from('<html>not a zip</html>'), 'report.json', LIMIT)).toEqual({ ok: false, reason: 'corrupt' })
  })

  it('refuses a directory that points outside the archive', () => {
    const zip = makeZip([{ name: 'report.json', data: 'x' }])
    const end = zip.length - 22
    zip.writeUInt32LE(zip.length + 100, end + 16)
    expect(readZipEntry(zip, 'report.json', LIMIT)).toEqual({ ok: false, reason: 'corrupt' })
  })

  it('refuses the 64-bit format and an archive with more entries than it reads', () => {
    const zip = makeZip([{ name: 'report.json', data: 'x' }])
    const end = zip.length - 22
    const big = Buffer.from(zip)
    big.writeUInt16LE(0xffff, end + 10)
    big.writeUInt16LE(0xffff, end + 8)
    expect(readZipEntry(big, 'report.json', LIMIT)).toEqual({ ok: false, reason: 'unsupported' })
    const many = makeZip(Array.from({ length: ZIP_MAX_ENTRIES + 1 }, (_, index) => ({ name: `f${index}`, data: 'x', method: 0 as const })))
    expect(readZipEntry(many, 'f1', LIMIT)).toEqual({ ok: false, reason: 'too-large' })
    expect(readZipEntry(makeZip(Array.from({ length: ZIP_MAX_ENTRIES }, (_, index) => ({ name: `f${index}`, data: 'x', method: 0 as const }))), 'f1', LIMIT).ok).toBe(true)
  })

  it('inflates a real deflate stream the way an uploader writes it', () => {
    const text = JSON.stringify({ schema: 1, status: 'blocked-policy', findings: Array.from({ length: 200 }, (_, index) => ({ id: `GHSA-${index}` })) })
    expect(deflateRawSync(Buffer.from(text)).length).toBeLessThan(text.length)
    const read = readZipEntry(makeZip([{ name: 'report.json', data: text }]), 'report.json', LIMIT)
    expect(read).toEqual({ ok: true, data: Buffer.from(text) })
  })
})
