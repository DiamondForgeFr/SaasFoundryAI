import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { GATE_REASONS, judgeMilestoneGate, renderMilestoneGate, runMilestoneGate, type MilestoneGateJudgement, type MilestoneGateResult } from '../../../lines/gate'
import type { MilestoneRead, MilestoneSource } from '../../../lines/milestones'
import type { OpenTicket, OpenTicketRead, OpenTicketSource } from '../../../lines/open-tickets'
import { linesRepo, milestone, milestoneSource, milestonesRead, type LinesRepo } from '../../helpers/lines-git-fixture'

// #1436 (FR-LINES-005) — the milestone gate: a line is not frozen, nor released, while the milestone of its version holds an open
// ticket. `judgeMilestoneGate` is the pure core, so every way the answer can go is a case below; `runMilestoneGate` reads what it
// decides on (the milestones, then the open tickets, and the lines when the caller named none).

const ticket = (id: string, over: Partial<OpenTicket> = {}): OpenTicket => ({ ticket: id, title: `ticket ${id}`, url: `https://example.test/issues/${id}`, parent: null, ...over })
const tickets = (...list: OpenTicket[]): OpenTicketRead => ({ ok: true, tickets: list })

const TRAIN = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28'))

const judge = (over: Partial<MilestoneGateJudgement> = {}): MilestoneGateResult =>
  judgeMilestoneGate({ action: 'freeze', target: { branch: null, version: '1.6.0' }, milestones: TRAIN, openTickets: tickets(), ...over })

// the characters a terminal acts on, written as code points: the source of this spec holds none of them
const ESC = String.fromCodePoint(0x1b)
const RLO = String.fromCodePoint(0x202e)
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '')

describe('judgeMilestoneGate', () => {
  describe('a project with no milestone to wait for passes, as it did before the gate', () => {
    it('AC-4: passes when the ticket tool has no milestones (the CLI refuses with exit 2)', () => {
      const result = judge({ milestones: { ok: false, reason: 'unsupported', detail: "The 'jira' adapter does not implement milestones yet." }, openTickets: undefined })

      expect(result).toMatchObject({ verdict: 'pass', reason: 'no-milestones', openTickets: [], waysOut: [], remediation: null, milestone: null })
      expect(result.detail).toContain("The 'jira' adapter does not implement milestones yet.")
    })

    it('AC-4: passes when no open milestone is titled for the version', () => {
      const result = judge({ target: { branch: null, version: '1.9.0' }, openTickets: undefined })

      expect(result).toMatchObject({ verdict: 'pass', reason: 'no-milestone', milestone: null })
      expect(result.detail).toContain('version 1.9.0')
    })

    it('AC-4: passes for a version whose only milestone is closed', () => {
      const result = judge({ milestones: milestonesRead(milestone('v1.6.0', '2026-12-31', 'closed')), openTickets: undefined })

      expect(result).toMatchObject({ verdict: 'pass', reason: 'no-milestone' })
    })

    it('passes when the working branch has no active milestone to freeze', () => {
      const result = judge({ target: { branch: null, version: null }, openTickets: undefined })

      expect(result).toMatchObject({ verdict: 'pass', reason: 'no-milestone' })
      expect(result.detail).toContain('no active milestone')
    })

    it('does not look at the tickets of a milestone that is not the version', () => {
      expect(judge({ milestones: milestonesRead(milestone('v1.7.0', '2027-01-31')), openTickets: tickets(ticket('1')) })).toMatchObject({ verdict: 'pass', reason: 'no-milestone' })
    })
  })

  describe('a milestone that holds no open ticket', () => {
    it('AC-2: passes, with the milestone it looked at', () => {
      const result = judge({ openTickets: tickets() })

      expect(result).toMatchObject({ verdict: 'pass', reason: 'milestone-clear', milestone: { title: 'v1.6.0', version: '1.6.0' }, openTickets: [], excluded: [], waysOut: [], remediation: null })
      expect(result.detail).toBe('The milestone "v1.6.0" has no open ticket.')
    })

    it('finds the milestone of a version whatever the title spells: a leading v, or none', () => {
      expect(judge({ milestones: milestonesRead(milestone('1.6.0', '2026-12-31')) })).toMatchObject({ reason: 'milestone-clear', milestone: { title: '1.6.0', version: '1.6.0' } })
      expect(judge({ milestones: milestonesRead(milestone('V1.6.0', '2026-12-31')) })).toMatchObject({ reason: 'milestone-clear', milestone: { title: 'V1.6.0', version: '1.6.0' } })
    })
  })

  describe('a milestone with open tickets refuses', () => {
    it('AC-1: lists both tickets, and the three ways out', () => {
      const result = judge({ openTickets: tickets(ticket('1450'), ticket('1451')) })

      expect(result.verdict).toBe('refused')
      expect(result.reason).toBe('open-tickets')
      expect(result.openTickets.map((entry) => entry.ticket)).toEqual(['1450', '1451'])
      expect(result.waysOut.map((way) => way.kind)).toEqual(['move', 'cancel', 'finish'])
      expect(result.detail).toBe('The milestone "v1.6.0" still has 2 open tickets.')
      expect(result.remediation).toContain('Move, cancel or finish each of them')
      expect(result.remediation).toContain('sf workflow line gate freeze 1.6.0')
    })

    it('says "it" for a single ticket', () => {
      const result = judge({ openTickets: tickets(ticket('1450')) })

      expect(result.detail).toBe('The milestone "v1.6.0" still has 1 open ticket.')
      expect(result.remediation).toContain('Move, cancel or finish it,')
    })

    it('names the next milestone in the release order in the move instruction', () => {
      const [move] = judge({ openTickets: tickets(ticket('1450')) }).waysOut

      expect(move.instruction).toBe('Move it to the next milestone, v1.7.0: workflow-cli.sh milestone assign <ticket> v1.7.0')
    })

    it('reads the release order from the due dates, not from the titles', () => {
      // v1.7.0 is due after v1.8.0: v1.8.0 is the next one
      const milestones = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-03-01'), milestone('v1.8.0', '2027-02-01'))

      expect(judge({ milestones, openTickets: tickets(ticket('1')) }).waysOut[0].instruction).toContain('v1.8.0')
    })

    it('names no next milestone when none comes after: another milestone, then', () => {
      const [move] = judge({ milestones: milestonesRead(milestone('v1.6.0', '2026-12-31')), openTickets: tickets(ticket('1')) }).waysOut

      expect(move.instruction).toBe('Move it to another milestone: workflow-cli.sh milestone assign <ticket> <another milestone>')
    })

    it('skips a milestone that comes before, a closed one, a stream one and a version with two open milestones', () => {
      const milestones = milestonesRead(
        milestone('v1.5.0', '2026-11-27'),
        milestone('v1.6.0', '2026-12-31'),
        milestone('v1.6.5', '2027-01-05', 'closed'),
        milestone('Skylode 1', '2027-01-10'),
        milestone('v1.7.0', '2027-01-15'),
        milestone('1.7.0', '2027-01-16'),
        milestone('v1.8.0', '2027-02-28')
      )

      const [move] = judge({ milestones, streamMilestones: ['Skylode 1'], openTickets: tickets(ticket('1')) }).waysOut

      expect(move.instruction).toContain('v1.8.0')
    })

    it('puts a milestone with no due date after the dated ones', () => {
      const milestones = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0'), milestone('v1.9.0', '2027-06-30'))

      expect(judge({ milestones, openTickets: tickets(ticket('1')) }).waysOut[0].instruction).toContain('v1.9.0')
    })

    it('moves a ticket only to a milestone that names a version: a title with anything else in it is not offered', () => {
      const milestones = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone(`v1.7.0; rm -rf ~${ESC}[31m`, '2027-01-31'), milestone('v1.8.0', '2027-02-28'))

      const [move] = judge({ milestones, openTickets: tickets(ticket('1')) }).waysOut

      expect(move.instruction).toBe('Move it to the next milestone, v1.8.0: workflow-cli.sh milestone assign <ticket> v1.8.0')
    })

    it('quotes, in the command that asks again, a branch the shell would split, and drops what a terminal would act on', () => {
      const result = judge({ action: 'release', target: { branch: `it's-rc${ESC}[31m`, version: '1.6.0' }, releaseTicket: '1436', openTickets: tickets(ticket('1450')) })

      expect(result.remediation).toContain(`sf workflow line gate release 'it'\\''s-rc?[31m' --ticket 1436`)
      expect(result.remediation).not.toContain(ESC)
    })

    it('says how to cancel and how to finish', () => {
      const [, cancel, finish] = judge({ openTickets: tickets(ticket('1')) }).waysOut

      expect(cancel.instruction).toContain('close it as not planned')
      expect(finish.instruction).toContain('until it is Done')
    })

    it('asks the gate again with what it was asked: a branch and the release ticket for a release', () => {
      const result = judge({ action: 'release', target: { branch: 'rc-1.6.0', version: '1.6.0' }, releaseTicket: '1436', openTickets: tickets(ticket('1450')) })

      expect(result.remediation).toContain('sf workflow line gate release rc-1.6.0 --ticket 1436')
    })
  })

  describe('the release ticket does not hold its own line back', () => {
    it('AC-3: leaves out the release ticket, and counts only the fix ticket of the milestone', () => {
      const result = judge({
        action: 'release',
        target: { branch: 'rc-1.6.0', version: '1.6.0' },
        releaseTicket: '1436',
        openTickets: tickets(ticket('1436'), ticket('1470'))
      })

      expect(result.verdict).toBe('refused')
      expect(result.openTickets.map((entry) => entry.ticket)).toEqual(['1470'])
      expect(result.excluded).toEqual(['1436'])
    })

    it('leaves out the Epic that holds the release ticket too: it stays open until the release ticket is Done', () => {
      const result = judge({
        releaseTicket: '1436',
        openTickets: tickets(ticket('1436', { parent: '1431' }), ticket('1431', { parent: '1400' }), ticket('1400'), ticket('1470'))
      })

      expect(result.openTickets.map((entry) => entry.ticket)).toEqual(['1470'])
      expect(result.excluded).toEqual(['1436', '1431', '1400'])
    })

    it('passes when nothing else is open, and says what was left out', () => {
      const result = judge({ releaseTicket: '1436', openTickets: tickets(ticket('1436', { parent: '1431' }), ticket('1431')) })

      expect(result).toMatchObject({ verdict: 'pass', reason: 'milestone-clear', openTickets: [], excluded: ['1436', '1431'] })
      expect(result.detail).toContain('besides the release ticket and what holds it')
    })

    it('keeps an Epic that is not an ancestor of the release ticket: it is open work', () => {
      const result = judge({ releaseTicket: '1436', openTickets: tickets(ticket('1436', { parent: '1431' }), ticket('1431'), ticket('1300')) })

      expect(result.openTickets.map((entry) => entry.ticket)).toEqual(['1300'])
    })

    it('stops at an ancestor that is not in the milestone: only what the list holds is left out', () => {
      const result = judge({ releaseTicket: '1436', openTickets: tickets(ticket('1436', { parent: '1431' }), ticket('1470')) })

      expect(result.excluded).toEqual(['1436'])
      expect(result.openTickets.map((entry) => entry.ticket)).toEqual(['1470'])
    })

    it('leaves out nothing when the release ticket is not in the milestone', () => {
      const result = judge({ releaseTicket: '1436', openTickets: tickets(ticket('1470', { parent: '1436' })) })

      expect(result.excluded).toEqual([])
      expect(result.openTickets.map((entry) => entry.ticket)).toEqual(['1470'])
    })

    it('does not walk a parent cycle forever', () => {
      const result = judge({ releaseTicket: '1', openTickets: tickets(ticket('1', { parent: '2' }), ticket('2', { parent: '1' }), ticket('3')) })

      expect(result.excluded).toEqual(['1', '2'])
      expect(result.openTickets.map((entry) => entry.ticket)).toEqual(['3'])
    })

    it('excludes nothing when there is no release ticket (a freeze)', () => {
      expect(judge({ openTickets: tickets(ticket('1436')) }).openTickets.map((entry) => entry.ticket)).toEqual(['1436'])
    })
  })

  describe('two milestones for one version', () => {
    it('refuses: it cannot be told which one ships', () => {
      const milestones = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('1.6.0', '2027-01-15'))

      const result = judge({ milestones, openTickets: undefined })

      expect(result).toMatchObject({ verdict: 'refused', reason: 'milestone-duplicate', milestone: null, openTickets: [], waysOut: [] })
      expect(result.detail).toContain('2 open milestones, "v1.6.0", "1.6.0"')
      expect(result.remediation).toContain('Keep one open milestone per version')
    })

    it('counts only the open ones: a closed duplicate stands for nothing', () => {
      const milestones = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('1.6.0', '2026-10-01', 'closed'))

      expect(judge({ milestones })).toMatchObject({ verdict: 'pass', reason: 'milestone-clear' })
    })
  })

  describe('what cannot be read refuses, for a project that has milestones', () => {
    it('is unknown when the milestones could not be read, with the remediation of the source', () => {
      const result = judge({ milestones: { ok: false, reason: 'failed', detail: 'HTTP 403: rate limit exceeded', remediation: 'Give the ticket tool more time.' }, openTickets: undefined })

      expect(result).toMatchObject({ verdict: 'unknown', reason: 'milestones-unreadable', remediation: 'Give the ticket tool more time.' })
      expect(result.detail).toContain('HTTP 403: rate limit exceeded')
    })

    it('is unknown when the milestones were not asked for, and says to run it with the network', () => {
      const result = judge({ milestones: { ok: false, reason: 'offline', detail: '--no-network was given' }, openTickets: undefined })

      expect(result).toMatchObject({ verdict: 'unknown', reason: 'milestones-unreadable' })
      expect(result.remediation).toContain('with the network')
    })

    it('is unknown, not a pass, for a skill older than this CLI: the tool has milestones, this project cannot read them yet', () => {
      const old: MilestoneRead = {
        ok: false,
        reason: 'unsupported',
        detail: 'does not know "milestone list --json"',
        remediation: 'Run `sf update` to bring the skills of the project up to date, then run the command again.'
      }

      const result = judge({ milestones: old, openTickets: undefined })

      expect(result).toMatchObject({ verdict: 'unknown', reason: 'milestones-unreadable' })
      expect(result.remediation).toContain('sf update')
    })

    it('is unknown when the open tickets could not be read, with the milestone it was about', () => {
      const read: OpenTicketRead = { ok: false, reason: 'failed', detail: "GitHub's issue index has not caught up" }

      const result = judge({ openTickets: read })

      expect(result).toMatchObject({ verdict: 'unknown', reason: 'open-tickets-unreadable', milestone: { title: 'v1.6.0', version: '1.6.0' }, openTickets: [] })
      expect(result.detail).toContain("GitHub's issue index has not caught up")
      expect(result.detail).toContain('not knowing refuses')
    })

    it('is unknown, with `sf update`, for a workflow CLI that does not know `open-tickets`', () => {
      const read: OpenTicketRead = {
        ok: false,
        reason: 'unsupported',
        detail: 'Unknown milestone subcommand: open-tickets',
        remediation: 'Run `sf update` to bring the skills of the project up to date, then run the command again.'
      }

      expect(judge({ openTickets: read }).remediation).toContain('sf update')
    })

    it('is unknown when the open tickets were not read at all, never a pass', () => {
      expect(judge({ openTickets: undefined })).toMatchObject({ verdict: 'unknown', reason: 'open-tickets-unreadable' })
    })
  })

  it('gives every reason one verdict, and the result carries both', () => {
    for (const verdict of Object.values(GATE_REASONS)) expect(['pass', 'refused', 'unknown']).toContain(verdict)
    expect(judge({ openTickets: tickets() })).toMatchObject({ schemaVersion: 1, action: 'freeze', target: { branch: null, version: '1.6.0' } })
  })
})

describe('renderMilestoneGate', () => {
  it('prints the tickets, the three ways out and the way to ask again', () => {
    const text = plain(renderMilestoneGate(judge({ openTickets: tickets(ticket('1450', { title: 'Fix the gate' }), ticket('1451', { title: 'Document it', url: null })) })))

    expect(text).toContain('Milestone gate (freeze 1.6.0)')
    expect(text).toContain('REFUSED  The milestone "v1.6.0" still has 2 open tickets.')
    expect(text).toContain('  #1450  Fix the gate  https://example.test/issues/1450')
    expect(text).toContain('  #1451  Document it\n')
    expect(text).toContain('For each ticket, one of:')
    expect(text).toContain('  move    Move it to the next milestone, v1.7.0: workflow-cli.sh milestone assign <ticket> v1.7.0')
    expect(text).toContain('  cancel  Cancel it in the ticket tool')
    expect(text).toContain('  finish  Finish it: deliver it through the workflow until it is Done.')
    expect(text).toContain('→ Move, cancel or finish each of them, then run the gate again: sf workflow line gate freeze 1.6.0')
  })

  it('says what was not counted', () => {
    const text = plain(renderMilestoneGate(judge({ action: 'release', target: { branch: 'rc-1.6.0', version: '1.6.0' }, releaseTicket: '1436', openTickets: tickets(ticket('1436'), ticket('1470')) })))

    expect(text).toContain('Milestone gate (release rc-1.6.0)')
    expect(text).toContain('Not counted: #1436 (the release ticket and what holds it).')
    expect(text).not.toContain('#1436  ticket 1436')
  })

  it('prints a Jira key as it is, without a #', () => {
    const text = plain(renderMilestoneGate(judge({ openTickets: tickets(ticket('ABC-12')) })))

    expect(text).toContain('  ABC-12  ticket ABC-12')
    expect(text).not.toContain('#ABC-12')
  })

  it('prints a pass and an unknown on one line each, with the remediation of the unknown', () => {
    expect(plain(renderMilestoneGate(judge()))).toContain('PASS  The milestone "v1.6.0" has no open ticket.')
    const unknown = plain(renderMilestoneGate(judge({ openTickets: { ok: false, reason: 'failed', detail: 'boom' } })))
    expect(unknown).toContain('UNKNOWN  The open tickets of the milestone "v1.6.0" could not be read (boom)')
    expect(unknown).toContain('→ Fix the call to the ticket tool')
  })

  it('prints the title of a ticket, a URL and a milestone without the characters a terminal acts on', () => {
    const evil = `${ESC}[2J${RLO}bad`
    // the colour of the verdict (chalk writes it whenever the runner forces colour, as the local CI does) is not the text under test
    const text = plain(
      renderMilestoneGate(judge({ milestones: milestonesRead(milestone(`v1.6.0`, '2026-12-31')), openTickets: tickets(ticket('1450', { title: evil, url: `https://example.test/${evil}` })) }))
    )

    expect(text).not.toContain(ESC)
    expect(text).not.toContain(RLO)
    expect(text).toContain('?[2J?bad')
  })
})

describe('runMilestoneGate', () => {
  let fixture: LinesRepo
  beforeEach(() => {
    fixture = linesRepo()
  })
  afterEach(() => fixture.cleanup())

  const MANIFEST = { version: '1.6.0', structure: 'cli', projectName: 'p', workflow: { tool: 'github-projects', workingBranch: 'develop', branchNaming: { release: 'rc-{version}' } } }

  /** An open-ticket source that answers `read` for any milestone, and records the titles it was asked about. */
  const ticketSource = (read: OpenTicketRead): OpenTicketSource & { asked: string[] } => {
    const asked: string[] = []
    return {
      asked,
      openTickets: async (title) => {
        asked.push(title)
        return read
      }
    }
  }

  const run = async (over: Partial<Parameters<typeof runMilestoneGate>[0]> & { tickets?: OpenTicketRead; milestones?: MilestoneRead } = {}) => {
    const source = milestoneSource(over.milestones ?? TRAIN)
    const forge = ticketSource(over.tickets ?? { ok: true, tickets: [] })
    const ran = await runMilestoneGate({
      projectRoot: fixture.dir,
      manifest: MANIFEST,
      action: 'freeze',
      milestoneSource: source,
      openTicketSource: forge,
      env: fixture.env,
      ...over
    })
    // `tickets` is what the forge was asked about, by title
    return { run: ran, source, tickets: forge }
  }
  const resultOf = async (over: Parameters<typeof run>[0] = {}): Promise<MilestoneGateResult> => {
    const { run: ran } = await run(over)
    if (!ran.ok) throw new Error(ran.error)
    return ran.result
  }

  describe('freeze', () => {
    it('AC-1: refuses the freeze of 1.6.0 while two tickets are open, and asked the milestones once and the tickets of v1.6.0', async () => {
      const { run: ran, source, tickets } = await run({ target: '1.6.0', tickets: { ok: true, tickets: [ticket('1450'), ticket('1451')] } })

      expect(ran.ok && ran.result).toMatchObject({ verdict: 'refused', reason: 'open-tickets', target: { branch: null, version: '1.6.0' } })
      expect(ran.ok && ran.result.openTickets).toHaveLength(2)
      expect(source.asked).toEqual(['open'])
      expect(tickets.asked).toEqual(['v1.6.0'])
    })

    it('takes a version with a leading v as the same version', async () => {
      expect(await resultOf({ target: 'v1.6.0', tickets: { ok: true, tickets: [ticket('1')] } })).toMatchObject({ verdict: 'refused', target: { version: '1.6.0' } })
    })

    it('AC-2: passes once the adapter lists no ticket', async () => {
      expect(await resultOf({ target: '1.6.0', tickets: { ok: true, tickets: [] } })).toMatchObject({ verdict: 'pass', reason: 'milestone-clear' })
    })

    it('without a target takes the active milestone of the working branch, from the one read of the milestones', async () => {
      const { run: ran, source, tickets } = await run({ tickets: { ok: true, tickets: [ticket('1450')] } })

      expect(ran.ok && ran.result).toMatchObject({ verdict: 'refused', reason: 'open-tickets', target: { branch: null, version: '1.6.0' }, milestone: { title: 'v1.6.0' } })
      expect(source.asked).toEqual(['open'])
      expect(tickets.asked).toEqual(['v1.6.0'])
    })

    it('without a target and with a release line open, the working branch is the next milestone: 1.7.0', async () => {
      fixture.pushed('rc-1.6.0')

      expect(await resultOf({ tickets: { ok: true, tickets: [ticket('1')] } })).toMatchObject({ target: { version: '1.7.0' }, milestone: { title: 'v1.7.0' } })
    })

    it('passes when the working branch has no active milestone', async () => {
      const { run: ran, tickets } = await run({ milestones: milestonesRead() })

      expect(ran.ok && ran.result).toMatchObject({ verdict: 'pass', reason: 'no-milestone', target: { version: null } })
      expect(tickets.asked).toEqual([])
    })

    it('is misuse for a target that is no version', async () => {
      const { run: ran, source } = await run({ target: 'next' })

      expect(ran).toEqual({ ok: false, error: expect.stringContaining('"next" is not a version') })
      expect(source.asked).toEqual([])
    })
  })

  describe('release', () => {
    it('AC-3: refuses the release of rc-1.6.0 for a fix ticket of 1.6.0, and leaves out the release ticket and its Epic', async () => {
      const { run: ran, tickets } = await run({
        action: 'release',
        target: 'rc-1.6.0',
        releaseTicket: '1436',
        tickets: { ok: true, tickets: [ticket('1436', { parent: '1431' }), ticket('1431'), ticket('1470')] }
      })

      expect(ran.ok && ran.result).toMatchObject({ verdict: 'refused', reason: 'open-tickets', target: { branch: 'rc-1.6.0', version: '1.6.0' }, excluded: ['1436', '1431'] })
      expect(ran.ok && ran.result.openTickets.map((entry) => entry.ticket)).toEqual(['1470'])
      expect(tickets.asked).toEqual(['v1.6.0'])
    })

    it('without a target takes the release line, and its branch', async () => {
      fixture.pushed('rc-1.6.0')

      expect(await resultOf({ action: 'release', tickets: { ok: true, tickets: [ticket('1470')] } })).toMatchObject({ verdict: 'refused', target: { branch: 'rc-1.6.0', version: '1.6.0' } })
    })

    it('reads the release pattern of the manifest', async () => {
      const manifest = { ...MANIFEST, workflow: { ...MANIFEST.workflow, branchNaming: { release: 'release/v{version}' } } }

      expect(await resultOf({ action: 'release', target: 'release/v1.6.0', manifest, tickets: { ok: true, tickets: [ticket('1')] } })).toMatchObject({
        target: { branch: 'release/v1.6.0', version: '1.6.0' }
      })
      const { run: ran } = await run({ action: 'release', target: 'rc-1.6.0', manifest })
      expect(ran).toEqual({ ok: false, error: expect.stringContaining('workflow.branchNaming.release: release/v{version}') })
    })

    it('is misuse for a branch that does not follow the release pattern, or names no version', async () => {
      expect((await run({ action: 'release', target: 'feature/1436-gate' })).run).toEqual({ ok: false, error: expect.stringContaining('does not follow the release branch pattern') })
      expect((await run({ action: 'release', target: 'rc-next' })).run).toEqual({ ok: false, error: expect.stringContaining('"next" is not one') })
    })

    it('is misuse with no target when no release line is open, and names the pattern', async () => {
      expect((await run({ action: 'release' })).run).toEqual({ ok: false, error: expect.stringContaining('name its branch (sf workflow line gate release rc-<version>)') })
    })

    it('is misuse with no target when two release branches are open: neither is a line', async () => {
      fixture.pushed('rc-1.6.0', 'rc-1.7.0')

      expect((await run({ action: 'release' })).run).toEqual({ ok: false, error: expect.stringContaining('No release line is open') })
    })
  })

  describe('what the tool does not offer, or does not say', () => {
    it('AC-4: passes without asking for the tickets when the ticket tool has no milestones', async () => {
      const milestones: MilestoneRead = { ok: false, reason: 'unsupported', detail: "The 'jira' adapter does not implement milestones yet." }
      const { run: ran, tickets } = await run({ target: '1.6.0', milestones })

      expect(ran.ok && ran.result).toMatchObject({ verdict: 'pass', reason: 'no-milestones' })
      expect(tickets.asked).toEqual([])
    })

    it('AC-4: passes with no target either, and never reads the lines', async () => {
      const milestones: MilestoneRead = { ok: false, reason: 'unsupported', detail: 'no workflow skill in this project' }

      expect(await resultOf({ milestones })).toMatchObject({ verdict: 'pass', reason: 'no-milestones', target: { branch: null, version: null } })
    })

    it('AC-4: passes for a version that has no open milestone, and asks for no ticket', async () => {
      const { run: ran, tickets } = await run({ target: '2.0.0' })

      expect(ran.ok && ran.result).toMatchObject({ verdict: 'pass', reason: 'no-milestone' })
      expect(tickets.asked).toEqual([])
    })

    it('is refused, not passed, for a version with two open milestones, and asks for no ticket', async () => {
      const { run: ran, tickets } = await run({ target: '1.6.0', milestones: milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('1.6.0', '2027-01-15')) })

      expect(ran.ok && ran.result).toMatchObject({ verdict: 'refused', reason: 'milestone-duplicate' })
      expect(tickets.asked).toEqual([])
    })

    it('is unknown when the milestones cannot be read', async () => {
      const milestones: MilestoneRead = { ok: false, reason: 'failed', detail: 'HTTP 403: rate limit exceeded' }

      expect(await resultOf({ target: '1.6.0', milestones })).toMatchObject({ verdict: 'unknown', reason: 'milestones-unreadable' })
    })

    it('is unknown when a source throws, never an unhandled error', async () => {
      const throwing: MilestoneSource = {
        list: async () => {
          throw new Error('socket hang up')
        }
      }

      const result = await resultOf({ target: '1.6.0', milestoneSource: throwing })

      expect(result).toMatchObject({ verdict: 'unknown', reason: 'milestones-unreadable' })
      expect(result.detail).toContain('socket hang up')
    })

    it('is unknown when the tickets cannot be read, and when the open-ticket source throws', async () => {
      expect(await resultOf({ target: '1.6.0', tickets: { ok: false, reason: 'failed', detail: 'HTTP 502' } })).toMatchObject({ verdict: 'unknown', reason: 'open-tickets-unreadable' })
      const throwing: OpenTicketSource = {
        openTickets: async () => {
          throw new Error('socket hang up')
        }
      }
      expect(await resultOf({ target: '1.6.0', openTicketSource: throwing })).toMatchObject({ verdict: 'unknown', reason: 'open-tickets-unreadable' })
    })

    it('is unknown when the lines cannot be read to find the default target: outside a git repository', async () => {
      const elsewhere = mkdtempSync(path.join(tmpdir(), 'sf-gate-no-git-'))
      try {
        const result = await resultOf({ projectRoot: elsewhere })

        expect(result).toMatchObject({ verdict: 'unknown', reason: 'lines-unreadable' })
        expect(result.detail).toContain('The lines could not be read')
        expect(result.detail).toContain('is not inside a git working tree')
      } finally {
        rmSync(elsewhere, { recursive: true, force: true })
      }
    })

    it('does not need git when the caller names the target', async () => {
      expect(await resultOf({ projectRoot: '/Users/me/not-a-repository', target: '1.6.0' })).toMatchObject({ verdict: 'pass', reason: 'milestone-clear' })
    })
  })

  describe('--ticket', () => {
    it.each(['', '1; rm -rf ~', '$(x)', ' 1', '-1'])('is misuse for %j', async (releaseTicket) => {
      expect((await run({ target: '1.6.0', releaseTicket })).run).toEqual({ ok: false, error: expect.stringContaining('--ticket takes the identifier of the release ticket') })
    })

    it.each(['1436', 'ABC-12'])('takes %s', async (releaseTicket) => {
      expect((await run({ target: '1.6.0', releaseTicket })).run.ok).toBe(true)
    })
  })

  it('reads the milestones of the streams out of the order a ticket moves to', async () => {
    const manifest = { ...MANIFEST, workflow: { ...MANIFEST.workflow, lines: { streams: [{ name: 'skylode', label: 'Skylode', milestones: ['v1.7.0'] }] } } }

    const result = await resultOf({ target: '1.6.0', manifest, tickets: { ok: true, tickets: [ticket('1')] } })

    expect(result.waysOut[0].instruction).toContain('v1.8.0')
  })
})
