import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { Command } from 'commander'

import { registerSecurityCommands } from '../../../commands/security'
import { securityTicketCommand, type SecurityTicketDeps, type SecurityTicketOptions } from '../../../commands/security-ticket'
import { advisoriesOf } from '../../../security/blocker/ticket/body'
import { TICKET_EXIT_CODES, TICKET_OUTCOMES } from '../../../security/blocker/ticket/contract'
import type { GhApi } from '../../../security/blocker/forge'
import { blockerClaimFault, readSharedBlockers } from '../../../harness/shared-blockers'
import { harnessScanDeclaration } from '../../../security/scan-declaration'
import { blockedReport, finding, MERGE_BASE, REPOSITORY, scenario } from '../../helpers/blocker-forge'
import { memoryBoard, type MemoryBoard } from '../../helpers/memory-ticket-board'

// #1523 — `sf security ticket`: the command around the decisions. It classifies the check in this process, files a shared blocker once, prints the versioned answer (JSON) or
// the same answer for a person, and exits 0 for an answer, 2 when a rule or the ticket tool says no, 1 when the command cannot be used or a call failed. No real ticket is
// read, created, edited or closed here: the ticket tool is in memory, and the one spec that runs the project's scripts runs them in a folder of its own.

const CHECK = 'Dependency security / Dependency security'

describe('sf security ticket, the command (#1523)', () => {
  let root: string
  let originalCwd: string
  let logSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance
  let stdoutSpy: jest.SpyInstance
  let stdout: string

  const manifest = (extra: object = {}) =>
    writeFile(join(root, '.saasfoundry.json'), `${JSON.stringify({ version: '1.5.0', projectName: 'acme', structure: 'cli', generatedAt: '2026-12-07T00:00:00Z', ...extra }, null, 2)}\n`)
  const scanned = () => manifest({ security: { scan: harnessScanDeclaration() }, workflow: { tool: 'github-projects' } })
  const output = () => logSpy.mock.calls.flat().join('\n')

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'sf-security-ticket-')))
    originalCwd = process.cwd()
    process.chdir(root)
    process.exitCode = undefined
    stdout = ''
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
      stdout += chunk
      return true
    }) as never)
  })
  afterEach(async () => {
    process.exitCode = undefined
    logSpy.mockRestore()
    errorSpy.mockRestore()
    stdoutSpy.mockRestore()
    process.chdir(originalCwd)
    await rm(root, { recursive: true, force: true })
  })

  const run = async (options: SecurityTicketOptions, extra: { forge?: ReturnType<typeof scenario>; board?: MemoryBoard; deps?: SecurityTicketDeps } = {}) => {
    const forge = extra.forge ?? scenario()
    const board = extra.board ?? memoryBoard()
    let time = Date.parse('2026-12-23T12:00:00Z')
    await securityTicketCommand(options, {
      gh: forge.gh,
      repository: async () => REPOSITORY,
      board,
      milestone: async () => 'v1.6.0',
      sleep: async (ms) => {
        time += ms
      },
      now: () => time,
      ...extra.deps
    })
    return { forge, board }
  }

  describe('the answer (AC-7)', () => {
    it('creates the ticket of a shared blocker and prints its number and that it was created, as versioned JSON, exit 0', async () => {
      await scanned()
      const { board } = await run({ pr: '12', check: CHECK, json: true })
      const answer = JSON.parse(stdout)
      expect(answer).toMatchObject({
        securityTicketVersion: 1,
        pullRequest: 12,
        outcome: 'created',
        ticket: 1,
        milestone: 'v1.6.0',
        verdict: 'shared',
        dryRun: false,
        added: { advisories: ['GHSA-aaaa-bbbb-cccc'], pullRequest: true }
      })
      expect(stdout.endsWith('\n')).toBe(true)
      expect(process.exitCode).toBe(0)
      expect(logSpy).not.toHaveBeenCalled()
      expect(board.creations).toHaveLength(1)
      expect(advisoriesOf(board.creations[0].body)).toEqual(['GHSA-aaaa-bbbb-cccc'])
    })

    it('says it reused the ticket the second time, and creates no other', async () => {
      await scanned()
      const board = memoryBoard()
      await run({ pr: '12', check: CHECK, json: true }, { board })
      stdout = ''
      await run({ pr: '12', check: CHECK, json: true }, { board })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'reused', ticket: 1, added: { advisories: [], pullRequest: false } })
      expect(board.creations).toHaveLength(1)
      expect(process.exitCode).toBe(0)
    })

    it('says the ticket, and whether it was created or reused, for a person', async () => {
      await scanned()
      await run({ pr: '12', check: CHECK })
      expect(output()).toContain('Check "Dependency security / Dependency security" of pull request #12: created the ticket of the shared blocker')
      expect(output()).toContain('ticket: #1, milestone v1.6.0')
      expect(output()).toContain('added: advisories GHSA-aaaa-bbbb-cccc; pull request #12')
      expect(output()).toContain('GHSA-aaaa-bbbb-cccc  lodash@4.17.20 (.; fixed in 4.17.21; shipped-runtime)')
      expect(stdout).toBe('')
    })

    describe('on a project whose tickets are keys (#1579)', () => {
      const keyed = (ticketKey: object = { style: 'key', projectKey: 'PROJ' }) => manifest({ security: { scan: harnessScanDeclaration() }, workflow: { tool: 'jira', ticketKey } })

      it('gives the key as text, in the same version of the answer, and shows it as it is', async () => {
        await keyed()
        const board = memoryBoard({ projectKey: 'PROJ' })
        await run({ pr: '12', check: CHECK, json: true }, { board, deps: { milestone: async () => null } })
        expect(JSON.parse(stdout)).toMatchObject({ securityTicketVersion: 1, pullRequest: 12, outcome: 'created', ticket: 'PROJ-1', milestone: null })
        await run({ pr: '12', check: CHECK }, { board })
        expect(output()).toContain('  ticket: PROJ-1\n')
        expect(output()).toContain('PROJ-1 already tracks this blocker and lists pull request #12')
      })

      it('refuses a style it cannot read, and asks nothing: a key read as a number names a pull request', async () => {
        await keyed({ style: 'key' })
        const { board, forge } = await run({ pr: '12', check: CHECK, json: true })
        expect(JSON.parse(stdout)).toEqual({ securityTicketVersion: 1, error: expect.stringContaining('workflow.ticketKey') })
        expect([process.exitCode, board.calls, forge.calls]).toEqual([1, [], []])
      })
    })

    it('keeps the keys of the answer in the order of the contract', async () => {
      await scanned()
      await run({ pr: '12', check: CHECK, json: true })
      expect(Object.keys(JSON.parse(stdout))).toEqual([
        'securityTicketVersion',
        'pullRequest',
        'check',
        'dryRun',
        'outcome',
        'reason',
        'message',
        'verdict',
        'ticket',
        'ticketStatus',
        'fixUnderWay',
        'milestone',
        'added',
        'linked',
        'duplicate',
        'others',
        'ignored',
        'advisories',
        'missing',
        'warnings'
      ])
    })

    it('says, as JSON and for a person, whether the fix of the ticket it reused is under way (#1524, AC-2)', async () => {
      await manifest({
        security: { scan: harnessScanDeclaration() },
        workflow: { tool: 'github-projects', statuses: [{ name: 'Backlog' }, { name: 'In progress' }, { name: 'AI testing' }, { name: 'Done' }] }
      })
      const board = memoryBoard()
      await run({ pr: '12', check: CHECK, json: true }, { board })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'created', ticketStatus: 'Backlog', fixUnderWay: false })
      const ticket = board.tickets.get(1)
      if (ticket === undefined) throw new Error('no ticket')
      ticket.column = 'AI testing'
      stdout = ''
      await run({ pr: '12', check: CHECK, json: true }, { board })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'reused', ticket: 1, ticketStatus: 'AI testing', fixUnderWay: true })
      await run({ pr: '12', check: CHECK }, { board })
      expect(output()).toContain('board: AI testing, a fix is under way: start no other one')
    })

    // #1524: what the capture of a delegation believes a `blocker=<n>` claim against
    it('leaves in the clone the blocker it filed, the pull request, its verdict and the tickets the pull request delivers', async () => {
      await scanned()
      const ledgerDir = join(root, 'ledger')
      const deps = { ledgerDir: async () => ledgerDir }
      const forge = scenario({ headRef: 'feature/1035-thing', prBody: 'Resolves #1036' })
      await run({ pr: '12', check: CHECK, json: true }, { forge, deps })
      await run({ pr: '12', check: CHECK, json: true }, { forge, deps })
      expect(await readSharedBlockers(ledgerDir)).toEqual([
        { v: 1, ticket: 1, pullRequest: 12, verdict: 'shared', delivers: [1035, 1036], at: '2026-12-23T12:00:00.000Z' },
        { v: 1, ticket: 1, pullRequest: 12, verdict: 'shared', delivers: [1035, 1036], at: '2026-12-23T12:00:00.000Z' }
      ])
    })

    // A run that finds something else than `shared` takes back what an earlier one wrote, or the stale line excuses the delegate's own failure
    const filedThenAsked = async (later: NonNullable<Parameters<typeof scenario>[0]>, extra: { board?: MemoryBoard; check?: string; dryRun?: boolean } = {}) => {
      await scanned()
      const ledgerDir = join(root, 'ledger')
      const deps = { ledgerDir: async () => ledgerDir }
      const board = memoryBoard()
      const headRef = 'feature/1035-thing'
      await run({ pr: '12', check: CHECK, json: true }, { forge: scenario({ headRef }), board, deps })
      await run({ pr: '12', check: extra.check ?? CHECK, json: true, dryRun: extra.dryRun }, { forge: scenario({ headRef, ...later }), board: extra.board ?? board, deps })
      return readSharedBlockers(ledgerDir)
    }

    it.each([
      ['the advisories are now the pull request own', { files: ['package-lock.json'] }, 'own', 'own-advisories'],
      ['the check is no longer failing', { conclusion: 'success' }, 'not-blocked', 'no-longer-blocked'],
      ['its report blocks on no advisory any more', { report: blockedReport([], (report) => Object.assign(report, { status: 'reported-only', exitCode: 0 })) }, 'not-blocked', 'no-longer-blocked'],
      // the pull request changed what is checked: the excuse can no longer be verified
      ['the pull request changes the scan', { files: ['.github/workflows/dependency-security.yml'] }, 'unverifiable', 'no-longer-verifiable'],
      [
        'the pull request changes the declaration of the scan',
        { files: ['.saasfoundry.json'], contents: { [`${MERGE_BASE}:.saasfoundry.json`]: JSON.stringify({ security: { scan: { ...harnessScanDeclaration(), checks: ['Another / check'] } } }) } },
        'unverifiable',
        'no-longer-verifiable'
      ]
    ])('takes back what it wrote when %s', async (_what, later, verdict, fault) => {
      const records = await filedThenAsked(later)
      expect(records.map((record) => record.verdict)).toEqual(['shared', verdict])
      // a verdict other than `shared` is said of the pull request, whatever tickets were filed for it
      expect(records[1]).toMatchObject({ ticket: null, pullRequest: 12 })
      expect(blockerClaimFault(records, { blocker: 1, ticket: 1035, since: null })).toBe(fault)
    })

    it('takes it back when the check passed beside a run that was cancelled', async () => {
      const extraChecks = [{ name: 'Dependency security', status: 'completed', conclusion: 'success', details_url: 'https://github.com/acme/app/actions/runs/555/job/778' }]
      expect((await filedThenAsked({ conclusion: 'cancelled', extraChecks })).map((record) => record.verdict)).toEqual(['shared', 'not-blocked'])
    })

    // the time of a line is the one its reading started at, so that a slow run does not pass for the latest word
    it('dates a line at the start of the classification', async () => {
      await scanned()
      const ledgerDir = join(root, 'ledger')
      const forge = scenario({ headRef: 'feature/1035-thing' })
      let time = Date.parse('2026-12-23T12:00:00Z')
      const gh: GhApi = async (args) => {
        time += 60_000
        return forge.gh(args)
      }
      // the ticket tool is waited for by this clock too, or a wait for a deadline would never end
      const sleep = async (ms: number): Promise<void> => {
        time += ms
      }
      await run({ pr: '12', check: CHECK, json: true }, { forge: { ...forge, gh }, deps: { ledgerDir: async () => ledgerDir, now: () => time, sleep } })
      expect((await readSharedBlockers(ledgerDir)).map((record) => record.at)).toEqual(['2026-12-23T12:00:00.000Z'])
    })

    it('keeps the word of the later run when an older one, still reading, writes last', async () => {
      await scanned()
      const ledgerDir = join(root, 'ledger')
      const board = memoryBoard()
      let time = Date.parse('2026-12-23T12:00:00Z')
      const sleep = async (ms: number): Promise<void> => {
        time += ms
      }
      const deps = { ledgerDir: async () => ledgerDir, now: () => time, sleep }
      const older = scenario({ headRef: 'feature/1035-thing' })
      let reached = (): void => undefined
      let release = (): void => undefined
      const reading = new Promise<void>((resolve) => (reached = resolve))
      const held = new Promise<void>((resolve) => (release = resolve))
      const gh: GhApi = async (args) => {
        reached()
        await held
        return older.gh(args)
      }
      const first = run({ pr: '12', check: CHECK, json: true }, { forge: { ...older, gh }, board, deps })
      await reading
      time += 60_000
      // nothing is written for the pull request yet: the later run still has to leave its word
      await run({ pr: '12', check: CHECK, json: true }, { forge: scenario({ headRef: 'feature/1035-thing', files: ['package-lock.json'] }), board, deps })
      release()
      await first
      const records = await readSharedBlockers(ledgerDir)
      expect(records.map((record) => record.verdict)).toEqual(['own', 'shared'])
      expect(blockerClaimFault(records, { blocker: 1, ticket: 1035, since: null })).toBe('own-advisories')
    })

    it('takes it back for a split verdict it could not file', async () => {
      const report = blockedReport([finding({ id: 'GHSA-web', location: 'web' }), finding({ id: 'GHSA-api', location: 'api' })])
      const board = memoryBoard({ capabilities: { ok: false, reason: 'no-contract', missing: ['find-tickets'] } })
      const records = await filedThenAsked({ report, files: ['web/package-lock.json'] }, { board })
      expect(records.map((record) => record.verdict)).toEqual(['shared', 'split'])
    })

    // a run that could not tell says nothing of the blocker
    it.each([
      ['a check that is not the declared scan', {}, { check: 'Lint' }],
      ['a dry run', { files: ['package-lock.json'] }, { dryRun: true }],
      ['a rate limit', { fail: { 'pulls/12': 'rate-limited' as const } }, {}],
      ['no network', { fail: { 'pulls/12': 'no-network' as const } }, {}],
      ['a check still running', { status: 'in_progress', conclusion: null }, {}],
      ['a run that left no report', { artifacts: [] }, {}],
      // none of these says the check passed
      ['a check that was cancelled', { conclusion: 'cancelled' }, {}],
      ['a check that was skipped', { conclusion: 'skipped' }, {}],
      ['a neutral check', { conclusion: 'neutral' }, {}],
      ['a stale check', { conclusion: 'stale' }, {}],
      ['a check that waits for an action', { conclusion: 'action_required' }, {}]
    ])('keeps what stands on %s', async (_what, later, extra) => {
      expect((await filedThenAsked(later, extra)).map((record) => record.verdict)).toEqual(['shared'])
    })

    it.each([
      ['a dry run', { dryRun: true }, {}],
      ['a check that is no shared blocker', { check: 'Lint' }, {}],
      ['a ticket tool that cannot file it', {}, { board: () => memoryBoard({ capabilities: { ok: false, reason: 'no-contract', missing: ['find-tickets'] } }) }]
    ])('leaves no blocker for %s', async (_what, options, extra: { board?: () => MemoryBoard }) => {
      await scanned()
      const ledgerDir = join(root, 'ledger')
      await run({ pr: '12', check: CHECK, json: true, ...options }, { board: extra.board?.(), deps: { ledgerDir: async () => ledgerDir } })
      expect(await readSharedBlockers(ledgerDir)).toEqual([])
    })

    it('still answers, and warns, when the blocker cannot be written down', async () => {
      await scanned()
      const file = join(root, 'not-a-folder')
      await writeFile(file, '')
      await run({ pr: '12', check: CHECK, json: true }, { deps: { ledgerDir: async () => join(file, 'saasfoundry') } })
      const answer = JSON.parse(stdout)
      expect(answer).toMatchObject({ outcome: 'created', ticket: 1 })
      expect(answer.warnings.join(' ')).toContain('could not be written down in this clone')
      expect(process.exitCode).toBe(0)
    })

    it('prints no character a terminal acts on, whatever the check was called', async () => {
      await scanned()
      await run({ pr: '12', check: 'Evil\u001b]0;x\u0007\u001b[2J\u202e' })
      expect(output()).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e]/)
      expect(output()).toContain('Evil?')
    })
  })

  describe('it classifies the check itself, and files only a shared blocker', () => {
    it('asks nothing of the ticket tool for a check that is not the declared scan, and exits 0', async () => {
      await scanned()
      const { board } = await run({ pr: '12', check: 'Lint', json: true })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'not-shared', reason: 'check-not-declared', verdict: 'not-scan', ticket: null })
      expect(board.calls).toEqual([])
      expect(process.exitCode).toBe(0)
    })

    it("asks nothing of the ticket tool for the pull request's own defect", async () => {
      await scanned()
      const { board } = await run({ pr: '12', check: CHECK, json: true }, { forge: scenario({ files: ['package-lock.json'] }) })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'not-shared', verdict: 'own', reason: 'own' })
      expect(board.calls).toEqual([])
    })

    it('asks nothing of the ticket tool for a scan it could not classify, and says to go on as for an ordinary red check', async () => {
      await scanned()
      const { board } = await run({ pr: '12', check: CHECK, json: true }, { forge: scenario({ artifacts: [] }) })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'not-shared', verdict: 'not-classified', reason: 'no-report' })
      expect(JSON.parse(stdout).message).toContain('ordinary red check')
      expect(board.calls).toEqual([])
    })

    it('files the shared advisories of a split verdict, and not the pull request own', async () => {
      await scanned()
      const report = blockedReport([finding({ id: 'GHSA-web', location: 'web' }), finding({ id: 'GHSA-api', location: 'api' })])
      const { board } = await run({ pr: '12', check: CHECK, json: true }, { forge: scenario({ report, files: ['web/package-lock.json'] }) })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'created', verdict: 'split' })
      expect(advisoriesOf(board.creations[0].body)).toEqual(['GHSA-api'])
    })

    it('says nothing is filed, and writes nothing, in a project that declares no scan', async () => {
      await manifest({ workflow: { tool: 'github-projects' } })
      const { board, forge } = await run({ pr: '12', check: CHECK, json: true })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'not-shared', reason: 'no-scan-declared' })
      expect(board.calls).toEqual([])
      expect(forge.calls).toEqual([])
    })
  })

  describe('--dry-run', () => {
    it('says what it would do and writes nothing', async () => {
      await scanned()
      const { board } = await run({ pr: '12', check: CHECK, json: true, dryRun: true })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'would-create', dryRun: true, ticket: null, milestone: 'v1.6.0' })
      expect(board.creations).toEqual([])
      expect(process.exitCode).toBe(0)
    })

    it('says, for a person, that it would create, and does not say it did', async () => {
      await scanned()
      await run({ pr: '12', check: CHECK, dryRun: true })
      expect(output()).toContain('would create the ticket of the shared blocker')
      expect(output()).toContain('would add: advisories GHSA-aaaa-bbbb-cccc; pull request #12')
      expect(output()).not.toContain('created the ticket')
    })
  })

  describe('the exit code says whether it could', () => {
    it('exits 2, creates nothing and lists the advisories when the ticket tool lacks the capability (AC-6)', async () => {
      await scanned()
      const board = memoryBoard({ capabilities: { ok: false, reason: 'missing-capability', missing: ['find-tickets', 'close-duplicate'] } })
      await run({ pr: '12', check: CHECK, json: true }, { board })
      expect(JSON.parse(stdout)).toMatchObject({
        outcome: 'unsupported',
        reason: 'missing-capability',
        missing: ['find-tickets', 'close-duplicate'],
        advisories: [{ id: 'GHSA-aaaa-bbbb-cccc', package: 'lodash', version: '4.17.20', fixedVersion: '4.17.21' }],
        ticket: null
      })
      expect(process.exitCode).toBe(2)
      expect(board.creations).toEqual([])
    })

    it('says which commands the tool lacks, for a person', async () => {
      await scanned()
      const board = memoryBoard({ capabilities: { ok: false, reason: 'missing-capability', missing: ['find-tickets'] } })
      await run({ pr: '12', check: CHECK }, { board })
      expect(output()).toContain('the ticket tool cannot file it: nothing was created (missing-capability)')
      expect(output()).toContain('the ticket tool lacks: find-tickets')
      expect(output()).toContain('GHSA-aaaa-bbbb-cccc')
      expect(process.exitCode).toBe(2)
    })

    it('exits 2 when the search did not reach the end of the list', async () => {
      await scanned()
      await run({ pr: '12', check: CHECK, json: true }, { board: memoryBoard({ incomplete: true }) })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'refused', reason: 'search-incomplete' })
      expect(process.exitCode).toBe(2)
    })

    it('exits 1 when a call to the ticket tool failed', async () => {
      await scanned()
      await run({ pr: '12', check: CHECK, json: true }, { board: memoryBoard({ fail: { find: true } }) })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'failed', reason: 'search-failed' })
      expect(process.exitCode).toBe(1)
    })

    it('has one exit code per outcome, and every outcome has one', () => {
      expect(Object.keys(TICKET_EXIT_CODES).sort()).toEqual([...TICKET_OUTCOMES].sort())
      expect(TICKET_EXIT_CODES).toMatchObject({ created: 0, reused: 0, 'would-create': 0, 'would-reuse': 0, 'not-shared': 0, unsupported: 2, refused: 2, failed: 1 })
    })
  })

  describe('a command that cannot be used exits 1, and asks nothing', () => {
    it.each(['', 'abc', '0', '-1', '1.5', '12 13', '9999999999', '1e3', '0x10'])('refuses --pr %j', async (pr) => {
      await scanned()
      const { board, forge } = await run({ pr, check: CHECK, json: true })
      expect(JSON.parse(stdout).error).toContain('--pr takes the number of a pull request')
      expect(process.exitCode).toBe(1)
      expect(board.calls).toEqual([])
      expect(forge.calls).toEqual([])
    })

    it('says which version of the answer it belongs to when --json fails', async () => {
      await scanned()
      await run({ pr: 'abc', check: CHECK, json: true })
      expect(JSON.parse(stdout)).toEqual({ securityTicketVersion: 1, error: expect.stringContaining('--pr takes the number of a pull request') })
      expect(process.exitCode).toBe(1)
    })

    it.each([
      ['a blank check', { pr: '12', check: '  ', json: true }],
      ['a check of more than 500 characters', { pr: '12', check: 'x'.repeat(501), json: true }],
      ['no check', { pr: '12', json: true }],
      ['no pull request', { check: CHECK, json: true }]
    ])('refuses %s', async (_label, options) => {
      await scanned()
      const { board } = await run(options)
      expect(JSON.parse(stdout)).toEqual({ securityTicketVersion: 1, error: expect.any(String) })
      expect(process.exitCode).toBe(1)
      expect(board.calls).toEqual([])
    })

    it('says so, for a person, on the error stream', async () => {
      await scanned()
      await run({ pr: 'abc', check: CHECK })
      expect(errorSpy.mock.calls.flat().join('\n')).toContain('--pr takes the number of a pull request')
      expect(process.exitCode).toBe(1)
    })

    it('refuses a folder with no manifest', async () => {
      const { board } = await run({ pr: '12', check: CHECK, json: true })
      expect(JSON.parse(stdout).error).toContain('.saasfoundry.json')
      expect(process.exitCode).toBe(1)
      expect(board.calls).toEqual([])
    })
  })

  describe('the ticket tool of the project, when the command is given none (AC-6)', () => {
    const install = (tool: string, template: string) => {
      const target = join(root, '.claude', 'skills', `sf-tool-${tool}`, `${tool}-cli.sh`)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(resolve(__dirname, '../../../..', 'scaffolds/skills-templates/tools', template), target)
    }

    it.each(['linear', 'notion'])('creates nothing with %s, whose adapter declares no contract, lists the advisories and says why', async (tool) => {
      await manifest({ security: { scan: harnessScanDeclaration() }, workflow: { tool } })
      install(tool, `${tool}/${tool}-cli.sh`)
      const forge = scenario()
      await securityTicketCommand({ pr: '12', check: CHECK, json: true }, { gh: forge.gh, repository: async () => REPOSITORY })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'unsupported', reason: 'no-contract', ticket: null, advisories: [{ id: 'GHSA-aaaa-bbbb-cccc' }] })
      expect(JSON.parse(stdout).missing).toEqual(expect.arrayContaining(['find-tickets', 'close-duplicate']))
      expect(process.exitCode).toBe(2)
    })

    it('creates nothing in a project that has no ticket tool', async () => {
      await manifest({ security: { scan: harnessScanDeclaration() }, workflow: { tool: 'none' } })
      const forge = scenario()
      await securityTicketCommand({ pr: '12', check: CHECK, json: true }, { gh: forge.gh, repository: async () => REPOSITORY })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'unsupported', reason: 'no-ticket-tool' })
      expect(process.exitCode).toBe(2)
    })

    it('says the adapter is not installed when the project has none, without running anything', async () => {
      await scanned()
      const forge = scenario()
      await securityTicketCommand({ pr: '12', check: CHECK, json: true }, { gh: forge.gh, repository: async () => REPOSITORY })
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'unsupported', reason: 'adapter-not-installed' })
      expect(process.exitCode).toBe(2)
    })
  })

  describe('it is a command of sf security', () => {
    const security = () => {
      const program = new Command()
      const group = program.command('security')
      registerSecurityCommands(group)
      return group.commands.find((command) => command.name() === 'ticket')
    }

    it('takes the pull request and the check, both required, and --dry-run and --json', () => {
      const ticket = security()
      expect(ticket).toBeDefined()
      const options = ticket?.options.map((option) => [option.long, option.required, option.mandatory]) ?? []
      expect(options).toEqual([
        ['--pr', true, true],
        ['--check', true, true],
        ['--dry-run', false, false],
        ['--json', false, false]
      ])
    })

    it('says in its description what it writes, and what the exit codes mean', () => {
      const description = security()?.description() ?? ''
      expect(description).toContain('Writes tickets')
      expect(description).toContain('exits 0')
      expect(description).toContain('2')
    })
  })

  it('names the manifest it reads, and never a path of this machine, in what it prints', async () => {
    await scanned()
    await run({ pr: '12', check: CHECK, json: true })
    expect(stdout).not.toContain(root)
    expect(stdout).not.toMatch(/https?:\/\//)
    expect(readFileSync(join(root, '.saasfoundry.json'), 'utf8')).toContain('security')
  })
})
