import { execFile } from 'child_process'
import { chmodSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { initPushedRepo, sandboxGitEnv } from '../../helpers/pushed-git-sandbox'

const execFileP = promisify(execFile)

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const CLI = path.resolve(REPO_ROOT, '.claude/skills/sf-workflow/workflow-cli.sh')
// The ticket key grammar, which the CLI loads from the folder next to itself (#1575)
const CLI_LIB = path.join(path.dirname(CLI), 'lib')
const BASH = '/bin/bash'

// Builds a sandbox project where:
//   - .saasfoundry.json selects the github-projects backend
//   - .claude/skills/sf-tool-github-projects/github-projects-cli.sh is a fake
//     shim controlled by env vars (FAKE_LABELS, FAKE_BOARD_STATUS) so the test
//     can script any label/status combination without touching the real CLI
//   - .claude/skills/sf-srs/scripts/srs-cli.sh records each invocation into a
//     log so the test can assert dispatch happened with the right args
async function buildSandbox(): Promise<{
  dir: string
  env: NodeJS.ProcessEnv
  cli: string
  srsShim: string
  srsLogPath: string
  toolLogPath: string
  cleanup: () => Promise<void>
}> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-srs-'))
  const toolDir = path.join(dir, '.claude/skills/sf-tool-github-projects')
  const srsDir = path.join(dir, '.claude/skills/sf-srs/scripts')
  const srsLogPath = path.join(dir, 'srs-calls.log')
  const toolLogPath = path.join(dir, 'tool-calls.log')
  await mkdir(toolDir, { recursive: true })
  await mkdir(srsDir, { recursive: true })

  await writeFile(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({
      workflow: {
        tool: 'github-projects',
        projectUrl: 'https://github.com/orgs/FakeOrg/projects/42',
        workingBranch: 'develop'
      }
    })
  )

  // Fake github-projects CLI. `get-labels` emits $FAKE_LABELS (newline-
  // separated) verbatim, or exits 1 when $FAKE_LABELS_ERROR=1 (simulates
  // offline / auth failure so we can assert the SRS guard fails open on
  // non-zero exit from the label-fetch path). `status` emits
  // "Status: $FAKE_BOARD_STATUS". `update-status` echoes the canonical
  // success line the real CLI prints. Every invocation is appended to
  // $toolLogPath for assertions.
  const toolShim = `#!/bin/bash
printf '%s\\n' "$*" >> '${toolLogPath}'
case "$1" in
  get-labels)
    if [ "\${FAKE_LABELS_ERROR:-}" = "1" ]; then
      echo "fake-tool-cli: simulated get-labels failure" >&2
      exit 1
    fi
    if [ -n "\${FAKE_LABELS:-}" ]; then
      printf '%s\\n' "\${FAKE_LABELS}"
    fi
    ;;
  list-incomplete-children)
    printf '%s' '[]'
    ;;
  inspect-srs-tickets)
    printf '%s' '[]'
    ;;
  link-subtask)
    echo "linked"
    ;;
  unlink-subtask)
    echo "unlinked"
    ;;
  status)
    echo "Status: \${FAKE_BOARD_STATUS:-In progress}"
    ;;
  update-status)
    echo "✓ Ticket #$2 → $3"
    ;;
  *)
    echo "fake-tool-cli: unhandled $*" >&2
    exit 0
    ;;
esac
`
  const toolPath = path.join(toolDir, 'github-projects-cli.sh')
  writeFileSync(toolPath, toolShim)
  chmodSync(toolPath, 0o755)

  // Fake SRS CLI — logs the action + ticket, returns 0 so the workflow CLI
  // proceeds to its own post-dispatch output.
  const srsShim = `#!/bin/bash
printf '%s\\n' "$*" >> '${srsLogPath}'
echo "srs-cli: $*"
`
  const srsPath = path.join(srsDir, 'srs-cli.sh')
  writeFileSync(srsPath, srsShim)
  chmodSync(srsPath, 0o755)

  // The CLI runs from inside the sandbox: it also looks for the SRS wrapper next to itself,
  // which must not be this repository's real one.
  const cli = path.join(dir, '.claude/skills/sf-workflow/workflow-cli.sh')
  await mkdir(path.dirname(cli), { recursive: true })
  writeFileSync(cli, readFileSync(CLI))
  chmodSync(cli, 0o755)
  cpSync(CLI_LIB, path.join(path.dirname(cli), 'lib'), { recursive: true })

  // A ticket reaches AI testing with its work pushed (#1104): the sandbox is a checkout on the ticket branch, clean and on origin
  const repo = initPushedRepo(dir)
  // The move also looks for the ticket's pull request: a gh that knows of none (#1556)
  const binDir = path.join(dir, 'bin')
  await mkdir(binDir)
  writeFileSync(path.join(binDir, 'gh'), `#!/bin/bash\necho '[]'\n`)
  chmodSync(path.join(binDir, 'gh'), 0o755)
  const env: NodeJS.ProcessEnv = {
    ...sandboxGitEnv(),
    PWD: dir,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`
  }

  return {
    dir,
    env,
    cli,
    srsShim,
    srsLogPath,
    toolLogPath,
    cleanup: async () => {
      repo.cleanup()
      await rm(dir, { recursive: true, force: true })
    }
  }
}

async function runCli(
  args: string[],
  sandbox: { dir: string; env: NodeJS.ProcessEnv; cli: string },
  envOverrides: NodeJS.ProcessEnv = {},
  cli: string = sandbox.cli
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileP(BASH, [cli, ...args], {
      cwd: sandbox.dir,
      env: { ...sandbox.env, ...envOverrides }
    })
    return { stdout, stderr, code: 0 }
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number }
    return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: typeof e.code === 'number' ? e.code : 1 }
  }
}

function readLog(logPath: string): string[] {
  try {
    return readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

describe('sf-workflow CLI — SRS drafting lifecycle', () => {
  let sandbox: Awaited<ReturnType<typeof buildSandbox>>

  beforeEach(async () => {
    sandbox = await buildSandbox()
  })

  afterEach(async () => {
    await sandbox.cleanup()
  })

  describe('update-status guard', () => {
    it('blocks "AI testing" when ticket carries srs:drafting', async () => {
      const res = await runCli(['update-status', '42', 'AI testing'], sandbox, { FAKE_LABELS: 'srs:drafting\nbug' })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain("'srs:drafting'")
      expect(res.stderr).toContain('transition-drafting')
      // update-status must NOT be routed to the tool CLI when the guard trips
      const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
      expect(toolCalls).toEqual([])
    })

    it('blocks "Human testing" when ticket carries srs:update', async () => {
      const res = await runCli(['update-status', '42', 'Human testing'], sandbox, { FAKE_LABELS: 'srs:update' })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain("'srs:update'")
    })

    it('blocks "In review" when ticket carries srs:new', async () => {
      const res = await runCli(['update-status', '42', 'In review'], sandbox, { FAKE_LABELS: 'srs:new' })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain("'srs:new'")
    })

    it('allows "AI testing" when the ticket has no srs:* label', async () => {
      const res = await runCli(['update-status', '42', 'AI testing'], sandbox, { FAKE_LABELS: 'bug\ncomplexity: low' })
      expect(res.code).toBe(0)
      const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
      expect(toolCalls).toHaveLength(1)
    })

    it('allows "In progress" even when srs:drafting is set (drafting lifecycle entry)', async () => {
      const res = await runCli(['update-status', '42', 'In progress'], sandbox, { FAKE_LABELS: 'srs:drafting\ncomplexity: low' })
      expect(res.code).toBe(0)
    })

    it('allows "Done" even when srs:drafting is set (drafting lifecycle exit)', async () => {
      const res = await runCli(['update-status', '42', 'Done'], sandbox, { FAKE_LABELS: 'srs:drafting\ncomplexity: low' })
      expect(res.code).toBe(0)
    })

    it('bypasses the guard when SF_WORKFLOW_BYPASS_SRS_GUARD=1', async () => {
      const res = await runCli(['update-status', '42', 'AI testing'], sandbox, {
        FAKE_LABELS: 'srs:drafting\ncomplexity: low',
        SF_WORKFLOW_BYPASS_SRS_GUARD: '1'
      })
      expect(res.code).toBe(0)
      const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
      expect(toolCalls).toHaveLength(1)
    })

    it('is case-insensitive on the target status', async () => {
      const res = await runCli(['update-status', '42', 'ai testing'], sandbox, { FAKE_LABELS: 'srs:drafting' })
      expect(res.code).toBe(2)
    })

    it('trims leading/trailing whitespace on the target status', async () => {
      // Copy-paste from boards often sneaks in padding — the guard must still trip.
      const res = await runCli(['update-status', '42', '  AI testing  '], sandbox, { FAKE_LABELS: 'srs:drafting' })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain("'srs:drafting'")
    })

    it('fails open when the tool CLI errors on get-labels (offline / auth issue)', async () => {
      // Honoured contract: a broken label-fetch must not block normal teams. The
      // guard passes through and the update-status dispatch succeeds.
      const res = await runCli(['update-status', '42', 'AI testing'], sandbox, {
        FAKE_LABELS_ERROR: '1'
      })
      expect(res.code).toBe(0)
      const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
      expect(toolCalls).toHaveLength(1)
    })
  })

  describe('transition-drafting', () => {
    it('routes provider-neutral SRS inspection and orphan linking to the configured board tool', async () => {
      const inspected = await runCli(['inspect-srs-tickets', '42', '--fr', 'FR-AUTH-001=https://example.test/fr1'], sandbox)
      const linked = await runCli(['link-subtask', '42', '99'], sandbox)
      expect(inspected.code).toBe(0)
      expect(linked.code).toBe(0)
      expect(readLog(sandbox.toolLogPath)).toEqual(expect.arrayContaining(['inspect-srs-tickets 42 --fr FR-AUTH-001=https://example.test/fr1', 'link-subtask 42 99']))
    })

    // #1037 — detaching a duplicate from its Epic goes through the workflow CLI like linking one does
    it('routes unlink-subtask to the configured board tool', async () => {
      const unlinked = await runCli(['unlink-subtask', '42', '99'], sandbox)
      expect(unlinked.code).toBe(0)
      expect(unlinked.stdout).toContain('unlinked')
      expect(readLog(sandbox.toolLogPath)).toEqual(expect.arrayContaining(['unlink-subtask 42 99']))
    })

    it('rejects a ticket with no srs:* label', async () => {
      const res = await runCli(['transition-drafting', '42', 'ai-draft'], sandbox, { FAKE_LABELS: 'bug' })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('no srs:* label')
    })

    // #1445 — the first label listed must not decide which lifecycle a ticket follows
    it('rejects a ticket that carries several srs:* labels, whichever the label list starts with', async () => {
      for (const labels of ['srs:drafting\nsrs:update', 'srs:update\nbug\nsrs:drafting', 'srs:new\nsrs:new-ish\nsrs:update']) {
        const res = await runCli(['transition-drafting', '42', 'spawning', '--epic', 'https://example.test/feature'], sandbox, { FAKE_LABELS: labels, FAKE_BOARD_STATUS: 'In progress' })

        expect(res.code).toBe(2)
        expect(res.stderr).toMatch(/several srs:\* labels \(srs:[a-z]+,srs:[a-z]+\)/)
        expect(res.stderr).toContain('Keep one of them')
      }
      expect(readLog(sandbox.srsLogPath)).toEqual([])
    })

    it('runs for a ticket that carries one srs:* label among others', async () => {
      const res = await runCli(['transition-drafting', '42', 'spawning', '--epic', 'https://example.test/feature', '--dry-run'], sandbox, {
        FAKE_LABELS: 'bug\nsrs:update\nui',
        FAKE_BOARD_STATUS: 'In progress'
      })

      expect(res.code).toBe(0)
      expect(readLog(sandbox.srsLogPath)).toEqual(['spawn --drafting-ticket 42 --amendment --epic https://example.test/feature --dry-run'])
    })

    it('rejects an unknown phase', async () => {
      const res = await runCli(['transition-drafting', '42', 'wibble'], sandbox, { FAKE_LABELS: 'srs:drafting' })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain("Unknown phase 'wibble'")
    })

    // #849 — `ai-draft` ran `srs-cli.sh draft --ticket <N>`, which no drafter accepts: the phase
    // failed in every project. The agent drafts the spec; the phase writes it.
    describe('ai-draft', () => {
      const drafting = { FAKE_LABELS: 'srs:drafting', FAKE_BOARD_STATUS: 'In progress' }

      it('prints the drafting procedure and dispatches nothing without an option', async () => {
        const res = await runCli(['transition-drafting', '42', 'ai-draft'], sandbox, drafting)

        expect(res.code).toBe(0)
        expect(res.stdout).toContain('DraftCandidate[]')
        expect(res.stdout).toContain('validate --spec <file>')
        expect(res.stdout).toContain('transition-drafting 42 ai-draft --spec <file>')
        expect(readLog(sandbox.srsLogPath)).toEqual([])
      })

      it('writes a drafted spec with --spec', async () => {
        writeFileSync(path.join(sandbox.dir, 'spec.json'), '[]')

        const res = await runCli(['transition-drafting', '42', 'ai-draft', '--spec', 'spec.json', '--no-clear-pending'], sandbox, drafting)

        expect(res.code).toBe(0)
        expect(readLog(sandbox.srsLogPath)).toEqual(['write --spec spec.json --no-clear-pending'])
      })

      it('forwards --from to a drafter', async () => {
        const res = await runCli(['transition-drafting', '42', 'ai-draft', '--from', 'codebase', '--path', 'src'], sandbox, drafting)

        expect(res.code).toBe(0)
        expect(readLog(sandbox.srsLogPath)).toEqual(['draft --from codebase --path src'])
      })

      it.each([
        [['--spec', 'absent.json'], 'Spec file not found'],
        [['--spec'], '--spec requires a path'],
        [['--ticket', '42'], 'No drafter takes a ticket'],
        [['--whatever'], 'ai-draft takes --spec <file>']
      ])('refuses %j before dispatching', async (options, message) => {
        const res = await runCli(['transition-drafting', '42', 'ai-draft', ...options], sandbox, drafting)

        expect(res.code).toBe(2)
        expect(res.stderr).toContain(message)
        expect(readLog(sandbox.srsLogPath)).toEqual([])
      })

      it('finds the wrapper next to its own skill in a project that only carries .agents/', async () => {
        await rm(path.join(sandbox.dir, '.claude/skills/sf-srs'), { recursive: true })
        const agentsCli = path.join(sandbox.dir, '.agents/skills/sf-workflow/workflow-cli.sh')
        const agentsSrs = path.join(sandbox.dir, '.agents/skills/sf-srs/scripts/srs-cli.sh')
        await mkdir(path.dirname(agentsCli), { recursive: true })
        await mkdir(path.dirname(agentsSrs), { recursive: true })
        writeFileSync(agentsCli, readFileSync(CLI))
        chmodSync(agentsCli, 0o755)
        cpSync(CLI_LIB, path.join(path.dirname(agentsCli), 'lib'), { recursive: true })
        writeFileSync(agentsSrs, sandbox.srsShim)
        chmodSync(agentsSrs, 0o755)
        writeFileSync(path.join(sandbox.dir, 'spec.json'), '[]')

        const res = await runCli(['transition-drafting', '42', 'ai-draft', '--spec', 'spec.json'], sandbox, drafting, agentsCli)

        expect(res.code).toBe(0)
        expect(readLog(sandbox.srsLogPath)).toEqual(['write --spec spec.json'])
      })
    })

    it('spawning forwards the explicit evidence-first target', async () => {
      const res = await runCli(
        [
          'transition-drafting',
          '42',
          'spawning',
          '--epic',
          'https://example.test/feature',
          '--version',
          'v1 — MVP',
          '--milestone',
          'v1.0.0',
          '--complexity',
          'low',
          '--reconciliation-plan',
          '/tmp/reconcile.json',
          '--dry-run'
        ],
        sandbox,
        {
          FAKE_LABELS: 'srs:drafting',
          FAKE_BOARD_STATUS: 'In progress'
        }
      )
      expect(res.code).toBe(0)
      const srsCalls = readLog(sandbox.srsLogPath)
      // #855 — the drafting ticket is referenced, never the Stories' parent: they hung under
      // a Task that `done` closes right away. Spawn creates or adopts the version Epic.
      // #901 — the default complexity reaches spawn too
      expect(srsCalls).toEqual([
        'spawn --drafting-ticket 42 --epic https://example.test/feature --version v1 — MVP --milestone v1.0.0 --complexity low --reconciliation-plan /tmp/reconcile.json --dry-run'
      ])
    })

    it('blocks spawning before dispatch when the target or evidence plan is missing', async () => {
      const res = await runCli(['transition-drafting', '42', 'spawning', '--epic', 'https://example.test/feature'], sandbox, {
        FAKE_LABELS: 'srs:drafting',
        FAKE_BOARD_STATUS: 'In progress'
      })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('requires --epic and --reconciliation-plan')
      expect(readLog(sandbox.srsLogPath)).toEqual([])
    })

    it('forwards --ticket naming an existing version Epic', async () => {
      const res = await runCli(['transition-drafting', '42', 'spawning', '--epic', 'https://example.test/feature', '--reconciliation-plan', '/tmp/reconcile.json', '--ticket', '99'], sandbox, {
        FAKE_LABELS: 'srs:drafting',
        FAKE_BOARD_STATUS: 'In progress'
      })
      expect(res.code).toBe(0)
      expect(readLog(sandbox.srsLogPath)).toEqual(['spawn --drafting-ticket 42 --epic https://example.test/feature --reconciliation-plan /tmp/reconcile.json --ticket 99'])
    })

    it('refuses the drafting ticket itself as the delivery parent', async () => {
      const res = await runCli(['transition-drafting', '42', 'spawning', '--epic', 'https://example.test/feature', '--reconciliation-plan', '/tmp/reconcile.json', '--ticket', '42'], sandbox, {
        FAKE_LABELS: 'srs:drafting',
        FAKE_BOARD_STATUS: 'In progress'
      })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('#42 is the drafting ticket, not a delivery parent')
      expect(readLog(sandbox.srsLogPath)).toEqual([])
    })

    // #1445 — an srs:update ticket amends FRs that already have a Story: one amendment Story, no plan
    describe('spawning an srs:update ticket', () => {
      const ENV = { FAKE_LABELS: 'srs:update', FAKE_BOARD_STATUS: 'In progress' }

      it('dispatches to the amendment spawn with no reconciliation plan', async () => {
        const res = await runCli(['transition-drafting', '42', 'spawning', '--epic', 'https://example.test/feature', '--version', 'v1 — MVP', '--milestone', 'v1.6.0', '--dry-run'], sandbox, ENV)

        expect(res.code).toBe(0)
        expect(readLog(sandbox.srsLogPath)).toEqual(['spawn --drafting-ticket 42 --amendment --epic https://example.test/feature --version v1 — MVP --milestone v1.6.0 --dry-run'])
      })

      it('forwards --fr and --ticket, an open Epic to hang the Story under', async () => {
        const res = await runCli(['transition-drafting', '42', 'spawning', '--epic', 'https://example.test/feature', '--fr', 'FR-AEX-014,FR-AEX-015', '--ticket', '99'], sandbox, ENV)

        expect(res.code).toBe(0)
        expect(readLog(sandbox.srsLogPath)).toEqual(['spawn --drafting-ticket 42 --amendment --epic https://example.test/feature --fr FR-AEX-014,FR-AEX-015 --ticket 99'])
      })

      it('refuses a reconciliation plan before dispatch: an amendment reconciles nothing', async () => {
        const res = await runCli(['transition-drafting', '42', 'spawning', '--epic', 'https://example.test/feature', '--reconciliation-plan', '/tmp/reconcile.json'], sandbox, ENV)

        expect(res.code).toBe(2)
        expect(res.stderr).toContain('#42 is an srs:update ticket')
        expect(res.stderr).toContain('takes no --reconciliation-plan')
        expect(readLog(sandbox.srsLogPath)).toEqual([])
      })

      it('requires the feature, and names how to give it', async () => {
        const res = await runCli(['transition-drafting', '42', 'spawning', '--version', 'v1 — MVP'], sandbox, ENV)

        expect(res.code).toBe(2)
        expect(res.stderr).toContain('Spawning requires --epic')
        expect(res.stderr).toContain('[--fr <FR-A,FR-B>]')
        expect(readLog(sandbox.srsLogPath)).toEqual([])
      })

      it('refuses --bypass-reason before dispatch: the Story is always created as spawned-from-srs', async () => {
        const res = await runCli(['transition-drafting', '42', 'spawning', '--epic', 'https://example.test/feature', '--bypass-reason', 'because'], sandbox, ENV)

        expect(res.code).toBe(2)
        expect(res.stderr).toContain('#42 is an srs:update ticket')
        expect(res.stderr).toContain('takes no --bypass-reason')
        expect(readLog(sandbox.srsLogPath)).toEqual([])
      })

      it('keeps --bypass-reason for the other drafting tickets', async () => {
        const res = await runCli(
          ['transition-drafting', '42', 'spawning', '--epic', 'https://example.test/feature', '--reconciliation-plan', '/tmp/reconcile.json', '--bypass-reason', 'because'],
          sandbox,
          { ...ENV, FAKE_LABELS: 'srs:new' }
        )

        expect(res.code).toBe(0)
        expect(readLog(sandbox.srsLogPath)[0]).toContain('--bypass-reason because')
      })

      it('refuses the drafting ticket itself as the Epic to hang the Story under', async () => {
        const res = await runCli(['transition-drafting', '42', 'spawning', '--epic', 'https://example.test/feature', '--ticket', '42'], sandbox, ENV)

        expect(res.code).toBe(2)
        expect(res.stderr).toContain('#42 is the drafting ticket, not a delivery parent')
        expect(readLog(sandbox.srsLogPath)).toEqual([])
      })

      it('leaves srs:new and srs:drafting as they were: --fr is refused and the plan stays required', async () => {
        for (const label of ['srs:new', 'srs:drafting']) {
          const withFr = await runCli(
            ['transition-drafting', '42', 'spawning', '--epic', 'https://example.test/feature', '--reconciliation-plan', '/tmp/reconcile.json', '--fr', 'FR-AEX-014'],
            sandbox,
            {
              ...ENV,
              FAKE_LABELS: label
            }
          )
          const noPlan = await runCli(['transition-drafting', '42', 'spawning', '--epic', 'https://example.test/feature'], sandbox, { ...ENV, FAKE_LABELS: label })

          expect(withFr.code).toBe(2)
          expect(withFr.stderr).toContain(`--fr names the FRs an srs:update ticket amended: #42 carries ${label}`)
          expect(noPlan.code).toBe(2)
          expect(noPlan.stderr).toContain('requires --epic and --reconciliation-plan')
        }
        expect(readLog(sandbox.srsLogPath)).toEqual([])
      })
    })

    it('human-review is human-only (no srs-cli dispatch)', async () => {
      const res = await runCli(['transition-drafting', '42', 'human-review'], sandbox, {
        FAKE_LABELS: 'srs:drafting',
        FAKE_BOARD_STATUS: 'In progress'
      })
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('Human review phase')
      const srsCalls = readLog(sandbox.srsLogPath)
      expect(srsCalls).toEqual([])
    })

    it('done routes update-status Done with the guard bypassed', async () => {
      const res = await runCli(['transition-drafting', '42', 'done'], sandbox, {
        FAKE_LABELS: 'srs:drafting',
        FAKE_BOARD_STATUS: 'In progress'
      })
      expect(res.code).toBe(0)
      const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
      expect(toolCalls).toEqual(['update-status 42 Done'])
    })

    it('rejects ai-draft when board status is not "In progress"', async () => {
      const res = await runCli(['transition-drafting', '42', 'ai-draft'], sandbox, {
        FAKE_LABELS: 'srs:drafting',
        FAKE_BOARD_STATUS: 'Backlog'
      })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain("must be in 'In progress'")
    })

    it('accepts done when board is already Done (idempotent re-run)', async () => {
      const res = await runCli(['transition-drafting', '42', 'done'], sandbox, {
        FAKE_LABELS: 'srs:drafting',
        FAKE_BOARD_STATUS: 'Done'
      })
      expect(res.code).toBe(0)
    })

    it('rejects done when board is not In progress / Done (e.g. Backlog)', async () => {
      // Previously accepted — now rejected so operator mistakes (wrong phase,
      // forgot to move to In progress) surface loudly instead of short-circuiting
      // the drafting arc.
      const res = await runCli(['transition-drafting', '42', 'done'], sandbox, {
        FAKE_LABELS: 'srs:drafting',
        FAKE_BOARD_STATUS: 'Backlog'
      })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain("must be in 'In progress'")
    })

    it('reports a friendly error when srs-cli.sh is missing', async () => {
      // Simulate an install gap by removing the fake srs-cli shim — the
      // workflow CLI should refuse to dispatch instead of crashing with
      // "No such file or directory".
      chmodSync(path.join(sandbox.dir, '.claude/skills/sf-srs/scripts/srs-cli.sh'), 0o644)
      writeFileSync(path.join(sandbox.dir, 'spec.json'), '[]')
      const res = await runCli(['transition-drafting', '42', 'ai-draft', '--spec', 'spec.json'], sandbox, {
        FAKE_LABELS: 'srs:drafting',
        FAKE_BOARD_STATUS: 'In progress'
      })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('srs-cli.sh')
      expect(res.stderr).toContain('executable')
    })
  })
})
