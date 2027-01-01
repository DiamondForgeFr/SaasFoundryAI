import { chmodSync, cpSync, mkdirSync, writeFileSync } from 'fs'
import path from 'path'

import { WORKFLOW_SKILL_DIR } from '../../../installers/workflow-skill.installer'
import { runLineCreate } from '../../../lines/create-run'
import { runMilestoneGate, type MilestoneGateResult } from '../../../lines/gate'
import { workflowCliMilestoneSource } from '../../../lines/milestones'
import { readTicketFacts } from '../../../lines/move-facts'
import { workflowCliOpenTicketSource } from '../../../lines/open-tickets'
import { readLines } from '../../../lines/resolve'
import { collectStatusLines } from '../../../status/lines'
import type { SaaSFoundryManifest } from '../../../types'
import { type BoardContract, declaredContract, stubDeclares } from '../../helpers/board-contract'
import { linesRepo, type LinesRepo } from '../../helpers/lines-git-fixture'

// #1619 — a ticket tool that has no milestones and a ticket tool that cannot be read both make `workflow-cli.sh` exit 2, and only the
// first may let a release out. The real workflow CLI runs here, on a stub adapter, so that the sentence the readers look for is the one
// the script prints: a change of its words on one side alone turns this spec red.

const WORKFLOW_TEMPLATE = path.resolve(__dirname, '../../../../scaffolds/skills-templates/workflow')
const TIMEOUT = 20_000

const MILESTONES = [{ id: '15', title: 'v1.6.0', state: 'open', dueOn: '2026-12-31' }]
const TICKETS = [{ ticket: '1450', title: 'Fix the gate', url: null, parent: null }]

/** A stub adapter that holds v1.6.0 and one open ticket, whatever it declares: `capabilities` is the bash that answers the declaration. */
const adapter = (capabilities: string): string => `#!/bin/bash
if [ "\${1:-}" = capabilities ]; then
  ${capabilities}
fi
case "\${1:-} \${2:-}" in
  "milestone list") printf '%s' '${JSON.stringify(MILESTONES)}' ;;
  "milestone open-tickets") printf '%s' '${JSON.stringify(TICKETS)}' ;;
  *) echo "Unknown command" >&2; exit 1 ;;
esac
`
const prints = (text: string): string => `printf '%s\\n' '${text}'; exit 0`
const declares = (contract?: BoardContract): string => stubDeclares(contract)

describe('a ticket tool that cannot be read is never one without milestones (#1619)', () => {
  let fixture: LinesRepo
  let manifest: SaaSFoundryManifest

  beforeEach(() => {
    fixture = linesRepo()
    fixture.pushed('rc-1.6.0')
  })
  afterEach(() => fixture.cleanup())

  const skill = (...parts: string[]): string => path.join(fixture.dir, WORKFLOW_SKILL_DIR, ...parts)
  const writeScript = (file: string, body: string): void => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, body)
    chmodSync(file, 0o755)
  }
  const selectTool = (tool: string): void => {
    const workflow = { tool, projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop', releaseBranch: 'main' }
    writeFileSync(path.join(fixture.dir, '.saasfoundry.json'), JSON.stringify({ workflow }))
    manifest = { workflow } as unknown as SaaSFoundryManifest
  }
  /** A project on `tool` with the workflow skill this CLI ships, and `body` for its adapter (none when absent). */
  const project = (tool: string, body?: string): void => {
    selectTool(tool)
    cpSync(WORKFLOW_TEMPLATE, skill(), { recursive: true })
    if (body !== undefined) writeScript(path.join(fixture.dir, `.claude/skills/sf-tool-${tool}/${tool}-cli.sh`), body)
  }
  /** A project whose workflow CLI is `body`: what an installed skill of another release says. */
  const projectWithCli = (body: string): void => {
    selectTool('notion')
    writeScript(skill('workflow-cli.sh'), `#!/usr/bin/env bash\n${body}\n`)
  }
  /** Nothing of the machine: no adapter installed in the home directory answers for the one of the project. */
  const env = (): NodeJS.ProcessEnv => ({ ...fixture.env, HOME: fixture.dir })

  const gate = async (action: 'freeze' | 'release', target?: string): Promise<MilestoneGateResult> => {
    const run = await runMilestoneGate({ projectRoot: fixture.dir, manifest, action, target, env: env(), timeoutMs: TIMEOUT })
    if (!run.ok) throw new Error(run.error)
    return run.result
  }
  const milestones = () => workflowCliMilestoneSource(fixture.dir, { env: env(), timeoutMs: TIMEOUT }).list('open')
  const openTickets = () => workflowCliOpenTicketSource(fixture.dir, { env: env(), timeoutMs: TIMEOUT }).openTickets('v1.6.0')

  it('refuses the release of v1.6.0 when the tool is read: it holds an open ticket', async () => {
    project('github-projects', adapter(declares()))

    expect(await gate('release', 'rc-1.6.0')).toMatchObject({ verdict: 'refused', reason: 'open-tickets' })
  })

  describe('AC-1, AC-4: every other exit 2 is a failed read', () => {
    const UNREADABLE: Array<[string, () => void, string]> = [
      ['the declaration is not JSON', () => project('github-projects', adapter(prints('Traceback: it broke'))), 'declares a contract this workflow-cli.sh cannot read'],
      ['the declaration is a JSON array', () => project('github-projects', adapter(prints('["milestone"]'))), 'declares a contract this workflow-cli.sh cannot read'],
      ['the declaration is cut short', () => project('github-projects', adapter(prints('{"contract": 1, "commands": ['))), 'declares a contract this workflow-cli.sh cannot read'],
      ['the declaration is of another contract', () => project('github-projects', adapter(declares(declaredContract({ keep: ['milestone'], contract: 99 })))), 'declares contract 99'],
      ['the adapter of another tool declares nothing', () => project('notion', adapter('echo "Unknown command" >&2; exit 1')), "The 'notion' adapter declares no contract"],
      [
        'the adapter has milestones and refuses to list them',
        () => project('jira', adapter(declares()).replace('"milestone list") ', '"milestone list") echo "✗ The mapping of this project does not hold." >&2; exit 2; ')),
        'The mapping of this project does not hold'
      ],
      [
        'the workflow CLI is damaged (bash exits 2 for a syntax error)',
        () => {
          project('github-projects', adapter(declares()))
          writeScript(skill('workflow-cli.sh'), '#!/bin/bash\ncase "$1" in\n  milestone) echo "[]"\n')
        },
        'syntax error'
      ]
    ]

    it.each(UNREADABLE)('the gate cannot tell when %s, named or not, and says why and what to do', async (_name, arrange, why) => {
      arrange()

      for (const result of [await gate('release', 'rc-1.6.0'), await gate('freeze', '1.6.0'), await gate('release')]) {
        expect(result).toMatchObject({ verdict: 'unknown', reason: 'milestones-unreadable' })
        expect(result.detail).toContain(why)
        expect(result.remediation).toMatch(/sf status.*sf update/)
      }
    })

    it.each(UNREADABLE)('the lines and the status report say the read failed when %s', async (_name, arrange, why) => {
      arrange()

      const lines = await readLines({ projectRoot: fixture.dir, manifest, env: env(), milestoneTimeoutMs: TIMEOUT })
      const status = await collectStatusLines(fixture.dir, manifest, {
        network: true,
        env: env(),
        timeoutMs: TIMEOUT,
        pullRequestSource: { listOpen: async () => ({ ok: true, pullRequests: [] }) }
      })

      if (!lines.ok) throw new Error(lines.error)
      if (status === undefined || 'error' in status) throw new Error('the status report has no lines')
      for (const report of [lines.report, status]) {
        expect(report.sources.milestones).toBe('failed')
        const issue = report.issues.find((entry) => entry.code === 'milestones-unavailable')
        expect(issue).toMatchObject({ reason: 'failed', message: expect.stringContaining(why), remediation: expect.stringContaining('sf status') })
      }
    })

    it.each(UNREADABLE)('`line create --freeze` cuts nothing when %s', async (_name, arrange) => {
      arrange()
      // no release line in the way: the freeze gets as far as its gate
      fixture.repo.git(['push', 'origin', '--delete', 'rc-1.6.0'])
      fixture.repo.git(['branch', '-D', 'rc-1.6.0'])
      const said: string[] = []
      const gh = jest.fn()

      const code = await runLineCreate(
        { projectRoot: fixture.dir, manifest, request: { kind: 'freeze', version: '1.6.0' }, dryRun: false, timeoutMs: TIMEOUT },
        { env: env(), out: (text) => said.push(text), err: (text) => said.push(text), gh }
      )

      expect(code).toBe(1)
      expect(said.join('\n')).toContain('could not be read')
      expect(fixture.repo.git(['ls-remote', '--heads', 'origin', 'rc-1.6.0'])).toBe('')
      expect(gh).not.toHaveBeenCalled()
    })

    it('the open tickets and the facts of a ticket say the read failed when the declaration is not JSON', async () => {
      project('github-projects', adapter(prints('Traceback: it broke')))

      const failed = { ok: false, reason: 'failed', detail: expect.stringContaining('cannot read'), remediation: expect.stringContaining('sf status') }
      expect(await openTickets()).toEqual(failed)
      expect(await readTicketFacts(fixture.dir, '42', { env: env(), timeoutMs: TIMEOUT })).toEqual(failed)
    })
  })

  describe('AC-2: a ticket tool that really has no milestones keeps its answer', () => {
    it.each([
      ['declares none', () => project('jira', adapter(declares(declaredContract({ keep: ['ticket'] })))), 'jira'],
      ['is `none`', () => project('none'), 'none']
    ])('the gate passes when the tool %s', async (_name, arrange, tool) => {
      arrange()

      const none = { ok: false, reason: 'unsupported', detail: `The '${tool}' adapter does not implement milestones yet.` }
      expect(await milestones()).toEqual(none)
      expect(await openTickets()).toEqual(none)
      for (const result of [await gate('release', 'rc-1.6.0'), await gate('freeze', '1.6.0'), await gate('release')]) expect(result).toMatchObject({ verdict: 'pass', reason: 'no-milestones' })
    })

    it('the facts of a ticket say that the tool has none', async () => {
      project('jira', adapter(declares(declaredContract({ keep: ['ticket'] }))))

      expect(await readTicketFacts(fixture.dir, '42', { env: env(), timeoutMs: TIMEOUT })).toEqual({
        ok: false,
        reason: 'unsupported',
        detail: "The 'jira' adapter does not read tickets and milestones for ticket-facts yet."
      })
    })
  })

  describe('AC-3: a project whose installed skills are older keeps its answer', () => {
    // every form a released workflow-cli.sh gave the refusal, as it prints it into a pipe
    const SENTENCE = "The 'notion' adapter does not implement milestones yet."
    const DEFINED = 'echo "Milestones are defined in the workflow layer and projected per tool." >&2'
    const SUPPORTED = 'echo "Supported today: github-projects." >&2'
    const OLDER: Array<[string, string]> = [
      ['1.0.0 to 1.4.0, coloured even in a pipe', `echo -e "\\033[0;31m${SENTENCE}\\033[0m" >&2\n${DEFINED}\n${SUPPORTED}\nexit 2`],
      ['1.5.0, coloured on a terminal only', `echo -e "${SENTENCE}" >&2\n${DEFINED}\n${SUPPORTED}\nexit 2`],
      ['after 1.5.0, from the declaration of the adapter', `echo -e "${SENTENCE}" >&2\necho "Its capabilities do not declare 'milestone'. Nothing was sent to it." >&2\n${DEFINED}\nexit 2`],
      ['any of them, after a warning of bash', `echo "bash: warning: setlocale: LC_ALL: cannot change locale (en_US.UTF-8)" >&2\necho "${SENTENCE}" >&2\nexit 2`]
    ]

    it.each(OLDER)('the gate passes with the words of %s', async (_name, body) => {
      projectWithCli(body)

      expect(await milestones()).toEqual({ ok: false, reason: 'unsupported', detail: SENTENCE })
      expect(await openTickets()).toEqual({ ok: false, reason: 'unsupported', detail: SENTENCE })
      expect(await gate('release', 'rc-1.6.0')).toMatchObject({ verdict: 'pass', reason: 'no-milestones' })
    })

    it.each([
      ['the exit code of a broken call', `echo "${SENTENCE}" >&2\nexit 1`],
      ['the refusal of another capability', `echo "The 'notion' adapter does not implement labels yet." >&2\nexit 2`],
      ['the sentence quoted in another one', `echo "Cannot tell whether: ${SENTENCE}" >&2\nexit 2`],
      ['the sentence on stdout', `echo "${SENTENCE}"\nexit 2`],
      ['nothing', 'exit 2']
    ])('the gate cannot tell with %s', async (_name, body) => {
      projectWithCli(body)

      expect(await milestones()).toMatchObject({ ok: false, reason: 'failed' })
      expect(await openTickets()).toMatchObject({ ok: false, reason: 'failed' })
      expect(await gate('release', 'rc-1.6.0')).toMatchObject({ verdict: 'unknown', reason: 'milestones-unreadable' })
    })
  })
})
