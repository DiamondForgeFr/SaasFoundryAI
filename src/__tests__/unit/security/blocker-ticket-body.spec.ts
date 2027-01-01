import { advisoriesOf, BLOCK_BEGIN, BLOCK_END, holdsAddition, markerLine, MARKER_NEEDLE, MAX_ADVISORIES, mergeBody, parseBody, rowOf, validAdvisoryId } from '../../../security/blocker/ticket/body'
import type { TicketAdvisory } from '../../../security/blocker/ticket/contract'

// #1523 — the body of the ticket of a shared blocker: what is written, what is read back, and what an untrusted report can and cannot put in it.

const advisory = (id: string, extra: Partial<TicketAdvisory> = {}): TicketAdvisory => ({
  id,
  package: 'lodash',
  version: '4.17.20',
  fixedVersion: '4.17.21',
  surface: 'shipped-runtime',
  location: 'web',
  ...extra
})

const fresh = (advisories: TicketAdvisory[], pullRequests = [12], earlier: number[] = []): string => {
  const merged = mergeBody(null, { advisories, pullRequests, earlier })
  if (!merged.ok) throw new Error('not ok')
  return merged.body
}

describe('the body of the ticket of a shared blocker (#1523)', () => {
  describe('what a new ticket holds (AC-1)', () => {
    it('lists each advisory in a table of its package, version, fixed version, surface and location, and writes one marker line per advisory id', () => {
      const body = fresh([advisory('GHSA-aaaa-bbbb-cccc'), advisory('GHSA-dddd-eeee-ffff', { package: 'minimist', version: null, fixedVersion: null, location: 'api' })])
      expect(body).toContain('| Advisory | Package or module | Version | Fixed version | Surface | Location |')
      expect(body).toContain('| `GHSA-aaaa-bbbb-cccc` | `lodash` | `4.17.20` | `4.17.21` | `shipped-runtime` | `web` |')
      expect(body).toContain('| `GHSA-dddd-eeee-ffff` | `minimist` | - | - | `shipped-runtime` | `api` |')
      expect(body.split('\n').filter((line) => line === markerLine('GHSA-aaaa-bbbb-cccc'))).toHaveLength(1)
      expect(body.split('\n').filter((line) => line === markerLine('GHSA-dddd-eeee-ffff'))).toHaveLength(1)
      expect(body.split('\n').filter((line) => line.startsWith('<!-- sf-security-advisory:'))).toHaveLength(2)
      expect(body).toContain('### Blocked pull requests')
      expect(body).toContain('- #12')
      expect(body.startsWith(BLOCK_BEGIN)).toBe(true)
      expect(body.trimEnd().endsWith(BLOCK_END)).toBe(true)
    })

    it('has the text the search looks for in every marker line, and in nothing else it writes', () => {
      const body = fresh([advisory('GHSA-aaaa-bbbb-cccc')])
      const lines = body.split('\n').filter((line) => line.includes(MARKER_NEEDLE))
      expect(lines).toEqual([markerLine('GHSA-aaaa-bbbb-cccc')])
    })

    it('links the earlier closed tickets, and says nothing of them when there are none', () => {
      expect(fresh([advisory('GHSA-aaaa-bbbb-cccc')])).not.toContain('### Earlier tickets')
      const linked = fresh([advisory('GHSA-aaaa-bbbb-cccc')], [12], [7, 3])
      expect(linked).toContain('### Earlier tickets')
      expect(linked).toContain('- #7 (closed)')
      expect(linked).toContain('- #3 (closed)')
    })

    it('reads back what it wrote', () => {
      const parsed = parseBody(fresh([advisory('GHSA-aaaa-bbbb-cccc'), advisory('GO-2026-1234', { location: 'api' })], [12, 15], [7]))
      expect(parsed.advisories).toEqual(['GHSA-aaaa-bbbb-cccc', 'GO-2026-1234'])
      expect(parsed.rows.map((row) => row.id)).toEqual(['GHSA-aaaa-bbbb-cccc', 'GO-2026-1234'])
      expect(parsed.pullRequests).toEqual([12, 15])
      expect(parsed.earlier).toEqual([7])
      expect(parsed.block).not.toBeNull()
    })
  })

  describe('an advisory is matched by its id, exactly', () => {
    it('does not take GHSA-1 for GHSA-12, in either direction', () => {
      const body = fresh([advisory('GHSA-12')])
      expect(advisoriesOf(body)).toEqual(['GHSA-12'])
      expect(advisoriesOf(body)).not.toContain('GHSA-1')
      const merged = mergeBody(body, { advisories: [advisory('GHSA-1')], pullRequests: [12], earlier: [] })
      expect(merged.ok && merged.changed).toBe(true)
      expect(merged.ok && merged.added.advisories).toEqual(['GHSA-1'])
      expect(merged.ok && advisoriesOf(merged.body)).toEqual(['GHSA-12', 'GHSA-1'])
    })

    it('counts only a line that is exactly a marker line: no prefix, no suffix, no indentation, no quote', () => {
      const lines = [
        '<!-- sf-security-advisory: GHSA-ok-1 -->',
        ' <!-- sf-security-advisory: GHSA-indented -->',
        '> <!-- sf-security-advisory: GHSA-quoted -->',
        'text <!-- sf-security-advisory: GHSA-prefix -->',
        '<!-- sf-security-advisory: GHSA-suffix --> text',
        '<!-- sf-security-advisory: GHSA two words -->',
        '<!--sf-security-advisory: GHSA-nospace-->',
        '<!-- sf-security-advisory:  GHSA-two-spaces -->'
      ]
      // a marker line counts inside one generated block only (B4): the same lines, wrapped in one, are read, and bare they are text
      expect(advisoriesOf(lines.join('\n'))).toEqual([])
      expect(advisoriesOf([BLOCK_BEGIN, ...lines, BLOCK_END].join('\n'))).toEqual(['GHSA-ok-1'])
    })

    it('reads a body written with Windows line ends', () => {
      expect(advisoriesOf(`${BLOCK_BEGIN}\r\n<!-- sf-security-advisory: GHSA-crlf -->\r\ntext\r\n${BLOCK_END}\r\n`)).toEqual(['GHSA-crlf'])
    })

    it('accepts the ids of the advisories of npm and Go, and refuses what could leave a comment, a code span or a table', () => {
      for (const id of ['GHSA-aaaa-bbbb-cccc', 'CVE-2026-0001', 'GO-2026-1234', 'ghsa_1.2:3', 'a'.repeat(64)]) expect(validAdvisoryId(id)).toBe(true)
      for (const id of ['', '-x', 'a b', 'a--b', 'x-->', 'a\n', 'GHSA-1 -->', 'a`b', 'a|b', '@maintainer', 'a/b', '<b>', 'a'.repeat(65), 'é']) expect(validAdvisoryId(id)).toBe(false)
    })
  })

  describe('a ticket that exists is added to, never rewritten (AC-2)', () => {
    it('adds the advisories it lacks and the pull request, and keeps what was there', () => {
      const body = fresh([advisory('GHSA-aaaa-bbbb-cccc')], [12])
      const merged = mergeBody(body, { advisories: [advisory('GHSA-aaaa-bbbb-cccc'), advisory('GHSA-dddd-eeee-ffff', { package: 'minimist' })], pullRequests: [15], earlier: [] })
      expect(merged.ok && merged.changed).toBe(true)
      if (!merged.ok) throw new Error('not ok')
      expect(merged.added).toEqual({ advisories: ['GHSA-dddd-eeee-ffff'], pullRequests: [15], earlier: [] })
      const parsed = parseBody(merged.body)
      expect(parsed.advisories).toEqual(['GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff'])
      expect(parsed.pullRequests).toEqual([12, 15])
      expect(merged.body).toContain('| `GHSA-dddd-eeee-ffff` | `minimist` |')
    })

    it('writes nothing when there is nothing to add: the body is the body, byte for byte, and the pull request is already listed', () => {
      const body = `${fresh([advisory('GHSA-aaaa-bbbb-cccc')], [12])}\nA note a person wrote.\n`
      const merged = mergeBody(body, { advisories: [advisory('GHSA-aaaa-bbbb-cccc')], pullRequests: [12], earlier: [] })
      expect(merged).toEqual({ ok: true, body, changed: false, added: { advisories: [], pullRequests: [], earlier: [] } })
      expect(holdsAddition(body, { advisories: [advisory('GHSA-aaaa-bbbb-cccc')], pullRequests: [12], earlier: [] })).toBe(true)
    })

    it('is idempotent: what a merge writes, a second merge of the same addition leaves alone', () => {
      const addition = { advisories: [advisory('GHSA-aaaa-bbbb-cccc'), advisory('GO-2026-1234')], pullRequests: [12], earlier: [4] }
      const first = mergeBody('Some text a person wrote.\n', addition)
      if (!first.ok) throw new Error('not ok')
      const second = mergeBody(first.body, addition)
      expect(second.ok && second.changed).toBe(false)
      expect(second.ok && second.body).toBe(first.body)
    })

    it('keeps the text a person wrote before and after the generated block, byte for byte', () => {
      const before = 'Context from the developer.\n\nDo not close before the next release.\n\n'
      const after = '\n\n## Notes\n\n- a `code span` and a | pipe\n'
      const body = `${before}${fresh([advisory('GHSA-aaaa-bbbb-cccc')], [12])}${after}`
      const merged = mergeBody(body, { advisories: [advisory('GHSA-dddd-eeee-ffff')], pullRequests: [15], earlier: [] })
      if (!merged.ok) throw new Error('not ok')
      expect(merged.body.startsWith(before)).toBe(true)
      expect(merged.body.endsWith(after)).toBe(true)
      expect(advisoriesOf(merged.body)).toEqual(['GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff'])
    })

    it('adds a row when the same advisory shows up in another location, and none when it is the same row', () => {
      const body = fresh([advisory('GHSA-aaaa-bbbb-cccc', { location: 'web' })])
      const other = mergeBody(body, { advisories: [advisory('GHSA-aaaa-bbbb-cccc', { location: 'api' })], pullRequests: [12], earlier: [] })
      if (!other.ok) throw new Error('not ok')
      expect(other.changed).toBe(true)
      expect(parseBody(other.body).rows.map((row) => row.text)).toEqual([rowOf(advisory('GHSA-aaaa-bbbb-cccc', { location: 'web' })), rowOf(advisory('GHSA-aaaa-bbbb-cccc', { location: 'api' }))])
      expect(advisoriesOf(other.body)).toEqual(['GHSA-aaaa-bbbb-cccc'])
    })

    it('puts a fresh block after a body whose block a person damaged, keeps all of the damaged text, and lists only what the new block holds', () => {
      const damaged = `Intro\n\n${BLOCK_BEGIN}\n## Shared dependency blocker\n<!-- sf-security-advisory: GHSA-kept -->\nthe end marker is gone\n`
      const merged = mergeBody(damaged, { advisories: [advisory('GHSA-new')], pullRequests: [12], earlier: [] })
      if (!merged.ok) throw new Error('not ok')
      expect(merged.body.startsWith(damaged.trimEnd())).toBe(true)
      // the marker line the damaged block still holds is outside any valid block: it is text, not a listing (B4), and the ticket is not taken for the one that lists it
      expect(advisoriesOf(merged.body)).toEqual(['GHSA-new'])
      expect(merged.body.trimEnd().endsWith(BLOCK_END)).toBe(true)
    })

    it('gives a row whose marker line a person removed its marker back', () => {
      const body = fresh([advisory('GHSA-aaaa-bbbb-cccc')]).replace(`${markerLine('GHSA-aaaa-bbbb-cccc')}\n`, '')
      expect(advisoriesOf(body)).toEqual([])
      const merged = mergeBody(body, { advisories: [advisory('GHSA-aaaa-bbbb-cccc')], pullRequests: [12], earlier: [] })
      if (!merged.ok) throw new Error('not ok')
      expect(merged.changed).toBe(true)
      expect(advisoriesOf(merged.body)).toEqual(['GHSA-aaaa-bbbb-cccc'])
      expect(merged.body.split('\n').filter((line) => line.startsWith('| `GHSA-aaaa-bbbb-cccc`'))).toHaveLength(1)
    })
  })

  describe('what an untrusted report cannot put in a ticket', () => {
    const hostile = (): TicketAdvisory =>
      advisory('GHSA-real-1', {
        package: 'x`; [click](http://evil.example) @maintainer #1 <!-- sf-security-advisory: GHSA-forged --> | y',
        version: '1.0.0\n<!-- sf-security-advisory: GHSA-forged2 -->\n',
        fixedVersion: '</td>\r\n- #999',
        surface: '| a | b |',
        location: '\u001b[2J..\\'
      })

    it('writes a package, a version and a location inside a code span, with nothing in it that could close the span or the table', () => {
      const body = fresh([hostile()])
      const row = parseBody(body).rows[0].text
      const cells = row.slice(2, -2).split(' | ')
      expect(cells).toHaveLength(6)
      for (const cell of cells.slice(1)) expect(cell).toMatch(/^`[^`|\n<>]*`$/)
      expect(row).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/)
    })

    it('forges no marker line: the ids of a body are the ids of the advisories, whatever the other fields hold', () => {
      const body = fresh([hostile()])
      expect(advisoriesOf(body)).toEqual(['GHSA-real-1'])
      expect(body.split('\n').filter((line) => line.startsWith('<!--') && line.includes(MARKER_NEEDLE))).toEqual([markerLine('GHSA-real-1')])
      expect(body).not.toContain('GHSA-forged -->')
      expect(body).not.toContain('GHSA-forged2 -->')
    })

    it('writes no HTML comment but the markers of the block and of the advisories', () => {
      const body = fresh([hostile()])
      const comments = body.match(/<!--/g) ?? []
      expect(comments).toHaveLength(3)
    })

    it('forges no pull request of the list and no earlier ticket', () => {
      const parsed = parseBody(fresh([hostile()], [12]))
      expect(parsed.pullRequests).toEqual([12])
      expect(parsed.earlier).toEqual([])
    })

    it('puts the text of a field on one line, whatever it holds', () => {
      const body = fresh([hostile()])
      expect(body.split('\n').filter((line) => line.startsWith('| `GHSA-real-1`'))).toHaveLength(1)
    })
  })

  describe('a ticket holds a bounded number of advisories', () => {
    it('refuses more advisories than a ticket body can hold, and says so with a reason', () => {
      const many = Array.from({ length: MAX_ADVISORIES + 1 }, (_, index) => advisory(`GHSA-${index}`))
      expect(mergeBody(null, { advisories: many, pullRequests: [12], earlier: [] })).toEqual({ ok: false, reason: 'too-many-advisories' })
    })

    it('holds as many as the limit allows, in a body GitHub accepts (65536 characters at most)', () => {
      const many = Array.from({ length: MAX_ADVISORIES }, (_, index) => advisory(`GHSA-xxxx-yyyy-${index}`, { package: `@scope/package-${index}`, location: 'packages/service' }))
      const merged = mergeBody(null, { advisories: many, pullRequests: [12], earlier: [] })
      expect(merged.ok).toBe(true)
      if (merged.ok) expect(merged.body.length).toBeLessThan(65_536)
    })

    it('refuses a body that would be larger than GitHub accepts, whatever the number of advisories', () => {
      const many = Array.from({ length: MAX_ADVISORIES }, (_, index) =>
        advisory(`GHSA-${'x'.repeat(50)}-${index}`, { package: 'p'.repeat(100), version: 'v'.repeat(100), fixedVersion: 'f'.repeat(100), location: 'l'.repeat(100) })
      )
      expect(mergeBody(null, { advisories: many, pullRequests: [12], earlier: [] })).toEqual({ ok: false, reason: 'too-large' })
    })
  })
})
