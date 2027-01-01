import Ajv from 'ajv'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'

import { spawnSync } from '../helpers/bounded-child'
import { linesRepo, milestone, type LinesRepo } from '../helpers/lines-git-fixture'
import { workflowConfigFromPreset } from '../../prompts/workflow.prompts'
import { writeManifest } from '../../utils'
import type { MilestoneGateResult } from '../../lines/gate'
import type { Milestone } from '../../lines/milestones'
import type { OpenTicket } from '../../lines/open-tickets'

const CLI_ROOT = resolve(__dirname, '../../..')
/** U+202E, which reorders the text after it, and ESC, which starts a terminal sequence: written as code points, so that the source holds none. */
const RLO = String.fromCodePoint(0x202e)
const ESC = String.fromCodePoint(0x1b)
const validate = new Ajv({ allErrors: true, strict: false }).compile(JSON.parse(readFileSync(join(CLI_ROOT, 'schemas/line-gate.schema.json'), 'utf8')))

// #1436 (FR-LINES-005) — `sf workflow line gate` through the compiled CLI, on a real repository with a real origin: the milestones and
// their open tickets from the workflow CLI of the project (a script here, as the adapter of a ticket tool is outside the repository),
// the lines from the branches, and the exit codes a guard reads: 0 pass, 2 refused, 1 unknown or misuse.

const TRAIN: Milestone[] = [milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28')]
const ticket = (id: string, over: Partial<OpenTicket> = {}): OpenTicket => ({ ticket: id, title: `ticket ${id}`, url: `https://example.test/issues/${id}`, parent: null, ...over })

describe('sf workflow line gate through the compiled CLI', () => {
  let fixture: LinesRepo

  beforeEach(async () => {
    fixture = linesRepo()
    const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
    await writeManifest(fixture.dir, { version: '1.6.0', generatedAt: new Date().toISOString(), structure: 'cli', projectName: 'external', workflow })
  })
  afterEach(() => fixture.cleanup())

  /**
   * The workflow CLI of the project: answers `milestone list --state open|closed --json` with the milestones of that state and
   * `milestone open-tickets <title> --json` with the tickets of that title (`tickets`), and writes down every call. `script` runs
   * first, before the answer: a failure, or a call that does not end.
   */
  const withForge = (milestones: Milestone[], tickets: Record<string, OpenTicket[]> = {}, script = ''): void => {
    const dir = join(fixture.dir, '.claude/skills/sf-workflow')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'open.json'), JSON.stringify(milestones.filter((entry) => entry.state === 'open')))
    writeFileSync(join(dir, 'closed.json'), JSON.stringify(milestones.filter((entry) => entry.state === 'closed')))
    for (const [title, list] of Object.entries(tickets)) writeFileSync(join(dir, `tickets-${title}.json`), JSON.stringify(list))
    writeFileSync(
      join(dir, 'workflow-cli.sh'),
      `#!/usr/bin/env bash
echo "$*" >> "$(dirname "$0")/asked.log"
${script}
case "$1 $2" in
  "milestone list")
    case "$*" in
      "milestone list --state open --json") cat "$(dirname "$0")/open.json" ;;
      "milestone list --state closed --json") cat "$(dirname "$0")/closed.json" ;;
      *) exit 9 ;;
    esac ;;
  "milestone open-tickets")
    [ "$4" = "--json" ] || exit 9
    [ -f "$(dirname "$0")/tickets-$3.json" ] || { echo "No milestone named \\"$3\\"." >&2; exit 1; }
    cat "$(dirname "$0")/tickets-$3.json" ;;
  *) exit 9 ;;
esac
`
    )
    chmodSync(join(dir, 'workflow-cli.sh'), 0o755)
  }
  const asked = (): string[] => {
    try {
      return readFileSync(join(fixture.dir, '.claude/skills/sf-workflow/asked.log'), 'utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }

  /**
   * The environment of the compiled CLI: no colour, whatever the runner sets. The local CI sets FORCE_COLOR, which chalk honours
   * (escape codes inside the text the specs read) and beside which Node warns on stderr when NO_COLOR is set too.
   */
  const cliEnv = (): NodeJS.ProcessEnv => ({ ...fixture.env, SF_SKILL_NO_WARN: '1', FORCE_COLOR: '0', NO_COLOR: undefined })

  const sf = (...args: string[]) =>
    spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'workflow', 'line', ...args], {
      cwd: fixture.dir,
      encoding: 'utf8',
      env: cliEnv()
    })
  const gate = (...args: string[]) => sf('gate', ...args)
  const json = (stdout: string): MilestoneGateResult => JSON.parse(stdout) as MilestoneGateResult
  const checked = (stdout: string): MilestoneGateResult => {
    const result = json(stdout)
    if (!validate(result)) throw new Error(JSON.stringify(validate.errors, null, 2))
    return result
  }

  describe('freeze', () => {
    it('AC-1: is refused, exit 2, while 1.6.0 has two open tickets: lists both and the three ways out', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1450', { title: 'Fix the gate' }), ticket('1451', { title: 'Document it' })] })

      const run = gate('freeze', '1.6.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toBe('')
      expect(run.stdout).toContain('Milestone gate (freeze 1.6.0)')
      expect(run.stdout).toContain('REFUSED  The milestone "v1.6.0" still has 2 open tickets.')
      expect(run.stdout).toContain('#1450  Fix the gate  https://example.test/issues/1450')
      expect(run.stdout).toContain('#1451  Document it')
      expect(run.stdout).toContain('move    Move it to the next milestone, v1.7.0: sf workflow line move <ticket> v1.7.0')
      expect(run.stdout).toContain('cancel  Cancel it in the ticket tool (on GitHub, close it as not planned)')
      expect(run.stdout).toContain('finish  Finish it: deliver it through the workflow until it is Done.')
      expect(run.stdout).toContain('sf workflow line gate freeze 1.6.0')
    })

    it('AC-1: says the same as JSON, which validates against the schema', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1450'), ticket('1451')] })

      const run = gate('freeze', '1.6.0', '--json')
      const result = checked(run.stdout)

      expect(run.status).toBe(2)
      expect(Object.keys(result)).toEqual(['schemaVersion', 'action', 'target', 'verdict', 'reason', 'milestone', 'openTickets', 'excluded', 'waysOut', 'detail', 'remediation'])
      expect(result).toMatchObject({
        schemaVersion: 1,
        action: 'freeze',
        target: { branch: null, version: '1.6.0' },
        verdict: 'refused',
        reason: 'open-tickets',
        milestone: { title: 'v1.6.0', version: '1.6.0' }
      })
      expect(result.openTickets.map((entry) => entry.ticket)).toEqual(['1450', '1451'])
      expect(result.waysOut.map((way) => way.kind)).toEqual(['move', 'cancel', 'finish'])
    })

    it('AC-1: with no version, gates the active milestone of the working branch', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1450'), ticket('1451')] })

      const run = gate('freeze', '--json')
      const result = checked(run.stdout)

      expect(run.status).toBe(2)
      expect(result.target).toEqual({ branch: null, version: '1.6.0' })
      expect(result.openTickets).toHaveLength(2)
    })

    it('AC-1: with no version and a release line open, the active milestone is the next one', () => {
      fixture.pushed('rc-1.6.0')
      withForge(TRAIN, { 'v1.6.0': [], 'v1.7.0': [ticket('1500')] })

      const run = gate('freeze', '--json')

      expect(run.status).toBe(2)
      expect(checked(run.stdout).target.version).toBe('1.7.0')
    })

    it('AC-2: passes, exit 0, once the adapter lists no open ticket (they were moved, cancelled or closed)', () => {
      withForge(TRAIN, { 'v1.6.0': [] })

      const run = gate('freeze', '1.6.0')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('PASS  The milestone "v1.6.0" has no open ticket.')
      expect(checked(gate('freeze', '1.6.0', '--json').stdout)).toMatchObject({ verdict: 'pass', reason: 'milestone-clear' })
    })

    it('takes a version with a leading v', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1450')] })

      expect(gate('freeze', 'v1.6.0').status).toBe(2)
    })

    it('asks the ticket tool for the milestones once, then for the tickets of the one milestone', () => {
      withForge(TRAIN, { 'v1.6.0': [] })

      gate('freeze')

      expect(asked()).toEqual(['milestone list --state open --json', 'milestone open-tickets v1.6.0 --json'])
    })
  })

  describe('release', () => {
    it('AC-3: is refused while a fix ticket of 1.6.0 is open, and does not count the release ticket nor its Epic', () => {
      fixture.pushed('rc-1.6.0')
      withForge(TRAIN, { 'v1.6.0': [ticket('1436', { parent: '1431' }), ticket('1431'), ticket('1470', { title: 'Fix a regression' })] })

      const run = gate('release', 'rc-1.6.0', '--ticket', '1436', '--json')
      const result = checked(run.stdout)

      expect(run.status).toBe(2)
      expect(result).toMatchObject({ action: 'release', target: { branch: 'rc-1.6.0', version: '1.6.0' }, verdict: 'refused', reason: 'open-tickets', excluded: ['1436', '1431'] })
      expect(result.openTickets.map((entry) => entry.ticket)).toEqual(['1470'])
      expect(result.remediation).toContain('sf workflow line gate release rc-1.6.0 --ticket 1436')
    })

    it('says what it did not count, for a person', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1436'), ticket('1470')] })

      const run = gate('release', 'rc-1.6.0', '--ticket', '1436')

      expect(run.status).toBe(2)
      expect(run.stdout).toContain('Milestone gate (release rc-1.6.0)')
      expect(run.stdout).toContain('Not counted: #1436 (the release ticket and what holds it).')
    })

    it('passes when only the release ticket and its Epic are left', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1436', { parent: '1431' }), ticket('1431')] })

      const run = gate('release', 'rc-1.6.0', '--ticket', '1436', '--json')

      expect(run.status).toBe(0)
      expect(checked(run.stdout)).toMatchObject({ verdict: 'pass', reason: 'milestone-clear', excluded: ['1436', '1431'] })
    })

    it('with no branch, takes the release line', () => {
      fixture.pushed('rc-1.6.0')
      withForge(TRAIN, { 'v1.6.0': [ticket('1470')] })

      const run = gate('release', '--json')

      expect(run.status).toBe(2)
      expect(checked(run.stdout).target).toEqual({ branch: 'rc-1.6.0', version: '1.6.0' })
    })

    it('counts the tickets of the milestone when the release ticket is not in it', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1470')] })

      expect(gate('release', 'rc-1.6.0', '--ticket', '1436').status).toBe(2)
    })
  })

  describe('AC-4: a project that has no milestone to wait for cuts a release as before', () => {
    it('passes when the ticket tool has no milestones: the CLI refuses with exit 2', () => {
      withForge(TRAIN, {}, `echo "The 'jira' adapter does not implement milestones yet." >&2\nexit 2`)

      const run = gate('freeze', '1.6.0', '--json')

      expect(run.status).toBe(0)
      expect(checked(run.stdout)).toMatchObject({ verdict: 'pass', reason: 'no-milestones' })
      expect(asked()).toEqual(['milestone list --state open --json'])
    })

    it('passes with no version either, and reads no line', () => {
      withForge(TRAIN, {}, `echo "The 'jira' adapter does not implement milestones yet." >&2\nexit 2`)

      expect(checked(gate('release', '--json').stdout)).toMatchObject({ verdict: 'pass', reason: 'no-milestones', target: { branch: null, version: null } })
    })

    it('passes when the project has no workflow skill', () => {
      const run = gate('freeze', '1.6.0', '--json')

      expect(run.status).toBe(0)
      expect(checked(run.stdout)).toMatchObject({ verdict: 'pass', reason: 'no-milestones' })
    })

    it('passes, and asks for no ticket, when no open milestone is titled for the version', () => {
      withForge(TRAIN, { 'v2.0.0': [ticket('1')] })

      const run = gate('freeze', '2.0.0', '--json')

      expect(run.status).toBe(0)
      expect(checked(run.stdout)).toMatchObject({ verdict: 'pass', reason: 'no-milestone' })
      expect(asked()).toEqual(['milestone list --state open --json'])
    })

    it('passes when the milestone of the release shipped: it is closed', () => {
      withForge([milestone('v1.6.0', '2026-12-31', 'closed'), milestone('v1.7.0', '2027-01-31')], { 'v1.6.0': [ticket('1')] })

      expect(gate('release', 'rc-1.6.0').status).toBe(0)
    })

    it('passes when the working branch has no active milestone to freeze', () => {
      withForge([])

      const run = gate('freeze', '--json')

      expect(run.status).toBe(0)
      expect(checked(run.stdout)).toMatchObject({ verdict: 'pass', reason: 'no-milestone', target: { version: null } })
    })
  })

  describe('a gate that cannot tell refuses: exit 1, with the verdict still printed', () => {
    it('when the milestones cannot be read', () => {
      withForge(TRAIN, {}, `echo "HTTP 403: rate limit exceeded" >&2\nexit 1`)

      const run = gate('freeze', '1.6.0', '--json')

      expect(run.status).toBe(1)
      expect(checked(run.stdout)).toMatchObject({ verdict: 'unknown', reason: 'milestones-unreadable' })
      expect(json(run.stdout).detail).toContain('HTTP 403: rate limit exceeded')
    })

    it('when the ticket tool cannot be read: exit 2 of the workflow CLI, and not the refusal of a tool without milestones (#1619)', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1450')] }, `echo "✗ The 'github-projects' adapter declares a contract this workflow-cli.sh cannot read: it printed no JSON object." >&2\nexit 2`)

      const run = gate('release', 'rc-1.6.0', '--json')

      expect(run.status).toBe(1)
      expect(checked(run.stdout)).toMatchObject({ verdict: 'unknown', reason: 'milestones-unreadable' })
      expect(json(run.stdout).detail).toContain('cannot read: it printed no JSON object')
      expect(json(run.stdout).remediation).toContain('sf status')
    })

    it('when the open tickets cannot be read (a lagging index, a failed call)', () => {
      withForge(TRAIN, { 'v1.6.0': [] }, `[ "$1 $2" = "milestone open-tickets" ] && { echo "GitHub's issue index has not caught up with \\"v1.6.0\\"; run it again in a moment." >&2; exit 1; }`)

      const run = gate('freeze', '1.6.0', '--json')
      const result = checked(run.stdout)

      expect(run.status).toBe(1)
      expect(result).toMatchObject({ verdict: 'unknown', reason: 'open-tickets-unreadable', milestone: { title: 'v1.6.0' } })
      expect(result.detail).toContain('has not caught up')
    })

    it('when the project skills predate `milestone open-tickets`, and says to run `sf update`', () => {
      withForge(TRAIN, { 'v1.6.0': [] }, `[ "$1 $2" = "milestone open-tickets" ] && { echo "Unknown milestone subcommand: open-tickets" >&2; exit 1; }`)

      const run = gate('freeze', '1.6.0', '--json')

      expect(run.status).toBe(1)
      expect(checked(run.stdout)).toMatchObject({ verdict: 'unknown', reason: 'open-tickets-unreadable' })
      expect(json(run.stdout).remediation).toContain('sf update')
    })

    it('when a call does not answer within --timeout, after that many seconds', () => {
      withForge(TRAIN, {}, 'exec sleep 60')

      const started = Date.now()
      const run = gate('freeze', '1.6.0', '--json', '--timeout', '1')

      expect(Date.now() - started).toBeLessThan(30_000)
      expect(run.status).toBe(1)
      expect(checked(run.stdout)).toMatchObject({ verdict: 'unknown', reason: 'milestones-unreadable' })
      expect(json(run.stdout).detail).toContain('the call did not answer within 1 s')
      expect(json(run.stdout).remediation).toContain('--timeout <seconds>')
    })

    it('when the answer is not the contract of the adapter, never as "nothing is open"', () => {
      withForge(TRAIN, { 'v1.6.0': [] })
      writeFileSync(join(fixture.dir, '.claude/skills/sf-workflow/tickets-v1.6.0.json'), '#1450\tFix the gate\n')

      const run = gate('freeze', '1.6.0', '--json')

      expect(run.status).toBe(1)
      expect(checked(run.stdout)).toMatchObject({ verdict: 'unknown', reason: 'open-tickets-unreadable' })
    })
  })

  it('is refused, exit 2, for a version with two open milestones: it cannot be told which one ships', () => {
    withForge([milestone('v1.6.0', '2026-12-31'), milestone('1.6.0', '2027-01-15')], { 'v1.6.0': [] })

    const run = gate('freeze', '1.6.0', '--json')

    expect(run.status).toBe(2)
    expect(checked(run.stdout)).toMatchObject({ verdict: 'refused', reason: 'milestone-duplicate', milestone: null })
    expect(asked()).toEqual(['milestone list --state open --json'])
  })

  describe('for a person', () => {
    it('prints a ticket title, a URL and a branch without the characters a terminal acts on', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1450', { title: `red ${ESC}[31m${RLO}alert`, url: `https://example.test/${ESC}[2J` })] })

      const run = gate('freeze', '1.6.0')

      expect(run.status).toBe(2)
      expect(run.stdout).toContain('red ?[31m?alert')
      expect(run.stdout).not.toContain(ESC)
      expect(run.stdout).not.toContain(RLO)
      // the JSON is for a machine: the title is the one of the forge
      expect(json(gate('freeze', '1.6.0', '--json').stdout).openTickets[0].title).toBe(`red ${ESC}[31m${RLO}alert`)
    })

    it('prints a Jira key as it is', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('ABC-12')] })

      const run = gate('freeze', '1.6.0')

      expect(run.stdout).toContain('ABC-12  ticket ABC-12')
      expect(run.stdout).not.toContain('#ABC-12')
    })
  })

  describe('what is not a gate', () => {
    it.each([
      [['freeze', 'next'], '"next" is not a version'],
      [['release', 'feature/1436-gate'], 'does not follow the release branch pattern'],
      [['release', 'rc-next'], '"next" is not one'],
      [['release'], 'No release line is open'],
      [['freeze', '1.6.0', '--ticket', '$(id)'], '--ticket takes the identifier of the release ticket'],
      [['freeze', '1.6.0', '--ticket'], '--ticket takes the identifier of the release ticket'],
      [['thaw'], 'Unknown action for `sf workflow line gate`: thaw'],
      [[], 'Name what to gate: freeze or release.'],
      [['freeze', '--no-network'], 'Unknown option for `sf workflow line gate`: --no-network'],
      [['freeze', '1.6.0', '1.7.0'], 'Unexpected argument for `sf workflow line gate`: 1.7.0'],
      [['freeze', '--timeout', '0'], '--timeout takes a whole number of seconds from 1 to 600'],
      [['freeze', `--${RLO}yaml`], 'Unknown option for `sf workflow line gate`: --?yaml']
    ])('refuses %j with exit 1 and nothing on stdout', (args, message) => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1450')] })

      const run = gate(...args)

      expect(run.status).toBe(1)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain(message)
      expect(run.stderr).not.toContain(RLO)
    })

    it('asks the ticket tool nothing for a misuse that is known before it is asked', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1450')] })

      gate('freeze', 'next')

      expect(asked()).toEqual([])
    })

    it('prints its usage with the usage of `list`, for `line` and `line help`', () => {
      for (const args of [[], ['help']]) {
        const run = sf(...args)
        expect(run.status).toBe(0)
        expect(run.stdout).toContain('Usage: sf workflow line list')
        expect(run.stdout).toContain('Usage: sf workflow line gate <freeze|release> [<version|branch>] [--ticket <id>] [--json] [--timeout <s>]')
      }
    })

    it('is listed in `sf workflow help`', () => {
      const run = spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'workflow', 'help'], { cwd: fixture.dir, encoding: 'utf8', env: cliEnv() })

      expect(run.stdout).toContain('line gate <freeze|release>')
    })

    it('changes nothing: no branch, no ticket, no manifest', () => {
      fixture.pushed('rc-1.6.0')
      withForge(TRAIN, { 'v1.6.0': [ticket('1450')] })
      const before = fixture.repo.git(['for-each-ref', '--format=%(refname) %(objectname)'])
      const manifest = readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8')

      gate('release', '--ticket', '1436')
      gate('freeze')

      expect(fixture.repo.git(['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(before)
      expect(readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8')).toBe(manifest)
      expect(asked().every((call) => call.startsWith('milestone list') || call.startsWith('milestone open-tickets'))).toBe(true)
    })
  })
})
