import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Command } from 'commander'

import { registerSecurityCommands } from '../../../commands/security'
import { scriptGate, securityUnblockListCommand, securityUnblockVerifyCommand, type SecurityUnblockOptions } from '../../../commands/security-unblock'
import { UNBLOCK_EXIT_CODES, UNBLOCK_OUTCOMES } from '../../../security/blocker/unblock/contract'
import { harnessScanDeclaration } from '../../../security/scan-declaration'
import { REPOSITORY } from '../../helpers/blocker-forge'
import { blockedPull, fixPull, fixture, redRun, type Fixture } from '../../helpers/unblock-run'
import { DEVELOP, FIX_COMMIT, sha, type World } from '../../helpers/unblock-forge'

// #1525 — `sf security unblock list` and `verify`, the commands around the decisions: the versioned answer (JSON) or the same for a person, exit 0 for an answer, 2 when a
// rule or the ticket tool says no, 1 when the command cannot be used or a call failed. No real pull request or ticket is read or written here.

const state = (extra: Partial<World> = {}): World => ({
  pulls: [fixPull(), blockedPull(12), blockedPull(13, { base: 'stream/x' })],
  runs: [{ id: 2000, head: fixPull().head as string, conclusion: 'success' }, redRun(12), redRun(13)],
  ...extra
})

describe('sf security unblock, the commands (#1525)', () => {
  let root: string
  let originalCwd: string
  let logSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance
  let stdoutSpy: jest.SpyInstance
  let stdout: string

  const manifest = (extra: object = { security: { scan: harnessScanDeclaration() }, workflow: { tool: 'github-projects' } }) =>
    writeFile(join(root, '.saasfoundry.json'), `${JSON.stringify({ version: '1.5.0', projectName: 'acme', structure: 'cli', generatedAt: '2026-12-07T00:00:00Z', ...extra }, null, 2)}\n`)
  const output = () => logSpy.mock.calls.flat().join('\n')

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'sf-security-unblock-')))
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

  const depsOf = (made: Fixture) => ({ gh: made.deps.gh, repository: async () => REPOSITORY, board: made.board, gate: made.deps.gate, sleep: made.deps.sleep })
  const list = async (options: SecurityUnblockOptions, made = fixture(state())) => {
    await securityUnblockListCommand(options, depsOf(made))
    return made
  }

  it('prints the merge message and the answer as versioned JSON, exit 0', async () => {
    await manifest()
    await list({ ticket: '41', fix: '20', json: true })
    expect(JSON.parse(stdout)).toMatchObject({ securityUnblockVersion: 1, step: 'list', outcome: 'ready', message: 'merge #20, it unblocks #12.', unblocks: [12] })
    expect(Object.keys(JSON.parse(stdout))).toEqual([
      'securityUnblockVersion',
      'step',
      'ticket',
      'fix',
      'dryRun',
      'outcome',
      'reason',
      'message',
      'base',
      'head',
      'fixCommit',
      'unblocks',
      'pullRequests',
      'record',
      'warnings'
    ])
    expect(stdout.endsWith('\n')).toBe(true)
    expect(process.exitCode).toBe(0)
    expect(logSpy).not.toHaveBeenCalled()
  })

  it('prints the same for a person, the other base apart', async () => {
    await manifest()
    await list({ ticket: '41', fix: '20' })
    expect(output()).toContain('merge #20, it unblocks #12.')
    expect(output()).toContain('#13 other-base: Not unblocked by this merge')
    expect(stdout).toBe('')
  })

  it('records after the merge, and says so', async () => {
    await manifest()
    const world = state({
      pulls: [fixPull({ merged: true, mergeCommit: FIX_COMMIT }), blockedPull(12)],
      runs: [redRun(12, { id: 1201, conclusion: 'success' })],
      history: { [sha('2')]: [FIX_COMMIT], [DEVELOP]: [] }
    })
    const made = fixture(world)
    await securityUnblockVerifyCommand({ ticket: '41', fix: '20' }, depsOf(made))
    expect(output()).toContain('#12 green run 1201')
    expect(output()).toContain('The record was written into #41.')
    expect(made.ticket.body).toContain('| #12 | green | `222222222222` | 1201 | - |')
    expect(process.exitCode).toBe(0)
  })

  describe('on a project whose tickets are keys (#1579)', () => {
    const keyed = () => manifest({ security: { scan: harnessScanDeclaration() }, workflow: { tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' } } })
    const FIX_OF_KEY = { headRef: 'fix/PROJ-41-patch', body: 'Resolves PROJ-41' }

    it('takes the key, gives it back as text, and shows it as it is', async () => {
      await keyed()
      const made = await list({ ticket: 'PROJ-41', fix: '20', json: true }, fixture(state({ pulls: [fixPull(FIX_OF_KEY), blockedPull(12)] }), { board: { projectKey: 'PROJ' } }))
      expect(JSON.parse(stdout)).toMatchObject({ securityUnblockVersion: 1, ticket: 'PROJ-41', fix: 20, outcome: 'ready', message: 'merge #20, it unblocks #12.' })
      expect(made.gated).toEqual([['PROJ-41', 20]])
    })

    it('records in the ticket after the merge', async () => {
      await keyed()
      const world = state({
        pulls: [fixPull({ ...FIX_OF_KEY, merged: true, mergeCommit: FIX_COMMIT }), blockedPull(12)],
        runs: [redRun(12, { id: 1201, conclusion: 'success' })],
        history: { [sha('2')]: [FIX_COMMIT], [DEVELOP]: [] }
      })
      const made = fixture(world, { board: { projectKey: 'PROJ' } })
      await securityUnblockVerifyCommand({ ticket: 'PROJ-41', fix: '20' }, depsOf(made))
      expect(output()).toContain('The record was written into PROJ-41.')
      expect(made.ticket.body).toContain('| #12 | green | `222222222222` | 1201 | - |')
    })

    it.each([
      ['cannot be written without destroying what a person put there', { locked: 'PROJ-41' }, 'refused', 'ticket-locked'],
      ['holds as much as the tool takes', { maxHeld: 10 }, 'refused', 'record-too-large'],
      ['may have been written or not', { editCut: 'unsaved' as const }, 'failed', 'ticket-write-failed']
    ])('says why the record is not known to be in a ticket that %s', async (_what, board, outcome, reason) => {
      await keyed()
      const world = state({
        pulls: [fixPull({ ...FIX_OF_KEY, merged: true, mergeCommit: FIX_COMMIT }), blockedPull(12)],
        runs: [redRun(12, { id: 1201, conclusion: 'success' })],
        history: { [sha('2')]: [FIX_COMMIT], [DEVELOP]: [] }
      })
      await securityUnblockVerifyCommand({ ticket: 'PROJ-41', fix: '20', json: true }, depsOf(fixture(world, { board: { projectKey: 'PROJ', ...board } })))
      expect(JSON.parse(stdout)).toMatchObject({ outcome, reason, record: null })
    })

    it('does not take a fix that closes the pull request of the same number', async () => {
      await keyed()
      await list(
        { ticket: 'PROJ-41', fix: '20', json: true },
        fixture(state({ pulls: [fixPull({ headRef: 'fix/41-patch', body: 'Resolves #41' }), blockedPull(12)] }), { board: { projectKey: 'PROJ' } })
      )
      expect(JSON.parse(stdout)).toMatchObject({ outcome: 'refused', reason: 'not-the-fix' })
    })

    it.each(['41', '#41', 'proj-41', 'OTHER-41', 'PROJ-041'])('refuses %s as its ticket, and asks nothing', async (ticket) => {
      await keyed()
      const made = await list({ ticket, fix: '20', json: true })
      expect(JSON.parse(stdout)).toEqual({ securityUnblockVersion: 1, error: expect.stringContaining('for example --ticket PROJ-123') })
      expect([process.exitCode, made.board.calls, made.forge.calls]).toEqual([1, [], []])
    })
  })

  it('exits 2 when a rule says no, and 1 when a call failed', async () => {
    await manifest()
    await list({ ticket: '41', fix: '20', json: true }, fixture(state(), { body: 'No block here.' }))
    expect(JSON.parse(stdout)).toMatchObject({ outcome: 'refused', reason: 'not-a-blocker-ticket' })
    expect(process.exitCode).toBe(2)
    stdout = ''
    await list({ ticket: '41', fix: '20', json: true }, fixture(state({ fail: { 'pulls/20': 'rate-limited' } })))
    expect(JSON.parse(stdout)).toMatchObject({ outcome: 'failed', reason: 'rate-limited' })
    expect(process.exitCode).toBe(1)
  })

  it('has one exit code per outcome, and every outcome has one', () => {
    expect(Object.keys(UNBLOCK_EXIT_CODES).sort()).toEqual([...UNBLOCK_OUTCOMES].sort())
    expect(UNBLOCK_EXIT_CODES).toMatchObject({ ready: 0, 'not-ready': 0, merged: 0, evaluated: 0, 'not-merged': 0, refused: 2, unsupported: 2, failed: 1 })
  })

  it.each([
    ['no ticket', { fix: '20' }, '--ticket takes the number'],
    ['a ticket that is no number', { ticket: '41a', fix: '20' }, '--ticket takes the number'],
    ['no fix', { ticket: '41' }, '--fix takes the number'],
    ['a fix that is no number', { ticket: '41', fix: '-1' }, '--fix takes the number']
  ])('refuses %s with exit 1, and asks nothing', async (_label, options, error) => {
    await manifest()
    const made = await list({ ...options, json: true })
    expect(JSON.parse(stdout)).toEqual({ securityUnblockVersion: 1, error: expect.stringContaining(error) })
    expect(process.exitCode).toBe(1)
    expect(made.forge.calls).toEqual([])
    expect(made.board.calls).toEqual([])
  })

  it('refuses a folder with no manifest, on the error stream for a person', async () => {
    await list({ ticket: '41', fix: '20' })
    expect(errorSpy.mock.calls.flat().join('\n')).toContain('.saasfoundry.json')
    expect(process.exitCode).toBe(1)
  })

  it('is two commands of sf security, the ticket and the fix required', () => {
    const program = new Command()
    registerSecurityCommands(program.command('security'))
    const unblock = program.commands[0].commands.find((command) => command.name() === 'unblock')
    const options = (name: string) => unblock?.commands.find((command) => command.name() === name)?.options.map((option) => [option.long, option.mandatory])
    expect(options('list')).toEqual([
      ['--ticket', true],
      ['--fix', true],
      ['--json', false]
    ])
    expect(options('verify')).toEqual([
      ['--ticket', true],
      ['--fix', true],
      ['--json', false],
      ['--dry-run', false]
    ])
  })

  describe('the gate of ready-pr, run on its own', () => {
    const install = (script: string) => {
      const directory = join(root, '.claude/skills/sf-workflow')
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, 'workflow-cli.sh'), script)
    }

    it('asks local-ci-gate about the fix pull request, with no escape hatch of the shell', async () => {
      install('printf "%s\\n" "$*" "${SF_WORKFLOW_BYPASS_LOCAL_CI_GUARD:-none}" > seen\n')
      expect(await scriptGate(root, { ...process.env, SF_WORKFLOW_BYPASS_LOCAL_CI_GUARD: '1' })(41, 20)).toBe('green')
      expect(await readFile(join(root, 'seen'), 'utf8')).toBe('local-ci-gate 41 --pr 20\nnone\n')
    })

    it.each([
      [1, 'red'],
      [2, 'unavailable'],
      [127, 'unavailable']
    ])('reads exit %i as %s', async (code, expected) => {
      install(`exit ${code}\n`)
      expect(await scriptGate(root)(41, 20)).toBe(expected)
    })

    it('is unavailable without the workflow script', async () => {
      expect(await scriptGate(root)(41, 20)).toBe('unavailable')
    })
  })
})
