import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { SrsUsageError } from '../../../srs/bin/args'
import { runTicketGate } from '../../../srs/bin/ticket-gate'
import { parseSrsExempt, recordedSrsExempt, srsTicketGateOf, srsTicketGateSummary } from '../../../srs/ticket-gate'
import { evaluatePreconditions } from '../../../status/preconditions'
import type { StatusReport } from '../../../status/collect'

// #1380 — which tickets the board CLI creates without an SRS page is a project setting with a default
describe('SRS ticket gate setting', () => {
  it('exempts bug and internal-task when the manifest records nothing', () => {
    expect(srsTicketGateOf({ tools: { srs: { enabled: true, backend: 'notion' } } })).toEqual({ exempt: ['bug', 'internal-task'], source: 'default' })
    expect(srsTicketGateOf(undefined)).toEqual({ exempt: ['bug', 'internal-task'], source: 'default' })
  })

  it('reads a recorded list, an empty one included, and ignores one it cannot read', () => {
    expect(srsTicketGateOf({ tools: { srs: { ticketGate: { exempt: [] } } } })).toEqual({ exempt: [], source: 'manifest' })
    expect(recordedSrsExempt({ tools: { srs: { ticketGate: { exempt: ['task', 'bug'] } } } })).toEqual(['task', 'bug'])
    expect(recordedSrsExempt({ tools: { srs: { ticketGate: { exempt: ['story'] } } } })).toBeUndefined()
    expect(recordedSrsExempt({ tools: { srs: { ticketGate: { exempt: 'bug' } } } })).toBeUndefined()
  })

  it('parses the kinds the developer names, in a stable order, and refuses a story or an epic', () => {
    expect(parseSrsExempt(['task', 'bug'])).toEqual(['bug', 'task'])
    expect(parseSrsExempt(['none'])).toEqual([])
    expect(() => parseSrsExempt([])).toThrow('sf srs ticket-gate exempt')
    expect(() => parseSrsExempt(['story'])).toThrow("unknown kind 'story'")
    expect(() => parseSrsExempt(['bug', 'none'])).toThrow("unknown kind 'none'")
  })

  it('says the effective rule in one line', () => {
    expect(srsTicketGateSummary({ exempt: ['bug', 'internal-task'], source: 'default' })).toBe('ticket gate exempts bug, internal-task (default; sf srs ticket-gate)')
    expect(srsTicketGateSummary({ exempt: [], source: 'manifest' })).toBe('ticket gate exempts nothing (recorded; sf srs ticket-gate)')
  })

  it('is shown by sf status next to the SRS backend', () => {
    const report: StatusReport = {
      projectRoot: '/tmp/demo',
      manifestPath: '/tmp/demo/.saasfoundry.json',
      git: { available: false },
      tools: [],
      checkedNetwork: false,
      installedSkills: [],
      manifest: {
        version: '1.0.0',
        generatedAt: '2026-12-03T00:00:00Z',
        structure: 'cli',
        projectName: 'x',
        tools: { srs: { enabled: true, backend: 'notion', rootPage: { id: 'a', url: 'b', name: 'Root' }, ticketGate: { exempt: ['bug'] } } }
      }
    }
    expect(evaluatePreconditions(report).find((p) => p.name === 'srs')?.details).toBe('notion → Root; ticket gate exempts bug (recorded; sf srs ticket-gate)')
  })
})

describe('sf srs ticket-gate', () => {
  let dir: string
  let out: string[]
  let err: string[]

  const manifest = (srs?: object) =>
    writeFileSync(join(dir, '.saasfoundry.json'), JSON.stringify({ version: '1.4.0', projectName: 'demo', structure: 'cli', ...(srs ? { tools: { srs } } : {}) }, null, 2) + '\n')
  const read = () => JSON.parse(readFileSync(join(dir, '.saasfoundry.json'), 'utf8')) as { tools?: { srs?: { ticketGate?: { exempt?: string[] }; backend?: string } } }
  const gate = (argv: string[]) => runTicketGate(argv, { stdout: (chunk) => out.push(chunk), stderr: (chunk) => err.push(chunk), cwd: dir })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sf-srs-ticket-gate-'))
    out = []
    err = []
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('prints the default without writing anything', async () => {
    manifest({ enabled: true, backend: 'notion' })

    expect(await gate([])).toBe(0)

    expect(out.join('')).toContain('SRS ticket gate: bug, internal-task pass without an SRS page (the default')
    expect(read().tools?.srs?.ticketGate).toBeUndefined()
  })

  // #1455 — the developer reads how an agent creates each kind, and that a drafting ticket is no kind of the list
  it('says how a task becomes internal, and that a drafting ticket passes whatever the list says', async () => {
    manifest({ enabled: true, backend: 'notion', ticketGate: { exempt: [] } })

    expect(await gate([])).toBe(0)

    expect(out.join('')).toContain('an internal task is a task created with --internal')
    expect(out.join('')).toContain('A ticket that drafts the SRS (--drafting new|update) passes whatever this list says')
  })

  it('records the kinds the developer names, keeping the rest of the SRS block', async () => {
    manifest({ enabled: true, backend: 'notion' })

    expect(await gate(['exempt', 'bug'])).toBe(0)

    expect(read().tools?.srs).toEqual({ enabled: true, backend: 'notion', ticketGate: { exempt: ['bug'] } })
    expect(out.join('')).toContain('Recorded: ticket gate exempts bug (recorded; sf srs ticket-gate)')

    out = []
    expect(await gate(['exempt', 'bug', '--json'])).toBe(0)
    expect(JSON.parse(out.join(''))).toEqual({ ticketGateVersion: 1, applies: true, exempt: ['bug'], source: 'manifest', changed: false })
  })

  it('records none as an empty list', async () => {
    manifest({ enabled: true, backend: 'notion' })

    expect(await gate(['exempt', 'none'])).toBe(0)

    expect(read().tools?.srs?.ticketGate).toEqual({ exempt: [] })
  })

  it('refuses a story, and an unknown action, as bad input', async () => {
    manifest({ enabled: true, backend: 'notion' })

    await expect(gate(['exempt', 'story'])).rejects.toThrow(SrsUsageError)
    await expect(gate(['allow'])).rejects.toThrow(SrsUsageError)
    expect(read().tools?.srs?.ticketGate).toBeUndefined()
  })

  it('has no gate to set on a project without an SRS backend (exit 3)', async () => {
    manifest()

    expect(await gate(['exempt', 'bug'])).toBe(3)
    expect(err.join('')).toContain('no SRS backend')

    expect(await gate(['status'])).toBe(0)
    expect(out.join('')).toContain('rule 8 does not apply')
  })
})
