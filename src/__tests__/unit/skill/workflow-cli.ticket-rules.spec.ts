import { execFile } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { BOARD_SCRIPT, creationGhShim, installCreationScripts, RULES_SCRIPT, WORKFLOW_SCRIPT } from '../../helpers/creation-scripts'

const BASH = '/bin/bash'
const REPO_ROOT = path.resolve(__dirname, '../../../..')

/**
 * #1543 — the rules of ticket creation (rule 8, what a ticket cannot be, the milestone of a child) are the workflow's: `workflow-cli.sh` applies them
 * (ticket-rules.sh) before it routes `create-ticket | create-subtask | create-epic` to the board adapter, which writes the board and refuses a creation
 * that did not come through the workflow script. This spec pins the three contracts between the two: what the adapter alone does, what the workflow
 * script does when it cannot read what it applies, and what any adapter, a stub with no rules of its own included, is handed.
 *
 * Every `gh` is a shim that logs its calls: no real ticket is created, edited or commented.
 */

const SRS = { enabled: true, backend: 'notion' }

interface Box {
  dir: string
  env: NodeJS.ProcessEnv
  ghLog: string
  workflow: string
  rules: string
  board: string
}

const boxes: string[] = []

/** A project laid out with the three real files, and a `gh` that logs. `manifest` replaces the whole of `.saasfoundry.json` (a string is written as it is). */
function project({ manifest, rules = true }: { manifest?: object | string; rules?: boolean } = {}): Box {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-ticket-rules-'))
  boxes.push(dir)
  const { workflow, rules: rulesPath, board } = installCreationScripts(dir, { rules })
  const bin = path.join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const ghLog = path.join(dir, 'gh-calls.log')
  writeFileSync(path.join(bin, 'gh'), creationGhShim(ghLog))
  chmodSync(path.join(bin, 'gh'), 0o755)
  const content = manifest ?? { workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop' }, tools: { srs: SRS } }
  writeFileSync(path.join(dir, '.saasfoundry.json'), typeof content === 'string' ? content : JSON.stringify(content))
  // A stale marker or decision in the environment of whoever runs the script must reach nothing
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SF_CACHE_DIR: path.join(dir, 'cache'), PWD: dir, NO_COLOR: '1' }
  return { dir, env, ghLog, workflow, rules: rulesPath, board }
}

const run = (box: Box, script: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ stdout: string; stderr: string; code: number }> =>
  new Promise((resolve) => {
    execFile(BASH, [script, ...args], { cwd: box.dir, env: { ...box.env, ...extraEnv } }, (error, stdout, stderr) => {
      resolve({ stdout, stderr, code: error ? Number(error.code) || 1 : 0 })
    })
  })

const calls = (log: string): string[] => {
  try {
    return readFileSync(log, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}
/** Whether anything was written on the board: an issue, a board item, a comment, a link. */
const wroteTheBoard = (log: string): boolean => calls(log).some((call) => /^(issue create|issue comment|issue edit|project item-add|project item-edit)/.test(call) || call.includes('addSubIssue'))

afterAll(async () => {
  await Promise.all(boxes.map((dir) => rm(dir, { recursive: true, force: true })))
})

const CREATIONS: [string, string[]][] = [
  ['create-ticket', ['create-ticket', 'task', 'Bootstrap the repository', '--bypass-srs', 'meta']],
  ['create-subtask', ['create-subtask', '42', 'Wire the export', '--type', 'task', '--bypass-srs', 'meta']],
  ['create-epic', ['create-epic', 'Exports - v1', '--bypass-srs', 'meta']]
]

describe('the board adapter alone: a creation that did not come through workflow-cli.sh is refused (#1543)', () => {
  it.each(CREATIONS)('refuses %s, names the workflow command to run, and creates nothing', async (command, args) => {
    const box = project()

    const result = await run(box, box.board, args)

    expect(result.code).toBe(2)
    expect(result.stderr).toContain(`✗ ${command} is not run on the board script`)
    expect(result.stderr).toContain('Nothing was created.')
    expect(result.stderr).toContain(`Run: ${WORKFLOW_SCRIPT} ${command}`)
    expect(result.stderr).toContain('predates this routing')
    expect(result.stdout).toBe('')
    expect(wroteTheBoard(box.ghLog)).toBe(false)
  })

  it('writes the command the way a shell reads it back, each word of it quoted as it needs', async () => {
    const box = project()

    const result = await run(box, box.board, ['create-ticket', 'task', 'Export the list', '--bypass-srs', "it's agreed"])

    expect(result.code).toBe(2)
    expect(result.stderr).toContain(`Run: ${WORKFLOW_SCRIPT} create-ticket task Export\\ the\\ list --bypass-srs it\\'s\\ agreed`)
  })

  it('refuses a creation that did not say what it routed, and one that routed another command, in every one of the three commands', async () => {
    const box = project()

    for (const [command, args] of CREATIONS) {
      for (const marker of ['', 'create-ticket create-subtask', 'something-else', ...CREATIONS.map(([name]) => name).filter((name) => name !== command)]) {
        const result = await run(box, box.board, args, { SF_WORKFLOW_ROUTED: marker })
        expect({ command, marker, code: result.code }).toEqual({ command, marker, code: 2 })
      }
    }
    expect(wroteTheBoard(box.ghLog)).toBe(false)
  })

  it('names the copy of the workflow script that sits next to it, so that the Codex layout is told its own path', async () => {
    const box = project()
    const agents = path.join(box.dir, '.agents/skills')
    mkdirSync(path.join(agents, 'sf-workflow'), { recursive: true })
    mkdirSync(path.join(agents, 'sf-tool-github-projects'), { recursive: true })
    for (const [from, to] of [
      [WORKFLOW_SCRIPT, 'sf-workflow/workflow-cli.sh'],
      ['.claude/skills/sf-workflow/escape-hatches.md', 'sf-workflow/escape-hatches.md'],
      [BOARD_SCRIPT, 'sf-tool-github-projects/github-projects-cli.sh']
    ]) {
      copyFileSync(path.join(REPO_ROOT, from), path.join(agents, to))
    }

    const result = await run(box, path.join(agents, 'sf-tool-github-projects/github-projects-cli.sh'), ['create-epic', 'Exports - v1'])

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('Run: .agents/skills/sf-workflow/workflow-cli.sh create-epic Exports\\ -\\ v1')
  })

  // The marker is a convenience for the caller who mistook the adapter for the entry point, not a security boundary: the guard hook refuses an agent that
  // sets it (tool-call-guard.spec.ts, R10). What a script this repository ships can promise is what is written here: it takes the marker at its word.
  it('takes the marker at its word: it is no boundary, and says so', async () => {
    const box = project({ manifest: { workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42' } } })

    const result = await run(box, box.board, ['create-epic', 'Exports - v1'], { SF_WORKFLOW_ROUTED: 'create-epic' })

    expect(result.code).toBe(0)
    expect(calls(box.ghLog).some((call) => call.startsWith('issue create'))).toBe(true)
    expect(readFileSync(path.join(REPO_ROOT, '.claude/skills/sf-workflow/ticket-rules.sh'), 'utf8')).toContain('not a security boundary')
    expect(readFileSync(path.join(REPO_ROOT, '.claude/skills/sf-workflow/workflow-cli.sh'), 'utf8')).toContain('not a security boundary')
  })

  it('refuses before it reads a single argument, and before it asks the board anything', async () => {
    const box = project()

    const result = await run(box, box.board, ['create-ticket'])

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('Run: .claude/skills/sf-workflow/workflow-cli.sh create-ticket')
    expect(calls(box.ghLog)).toEqual([])
  })

  // A project that holds the board skill alone has no workflow-cli.sh: naming `.claude/skills/sf-workflow/workflow-cli.sh` would send the caller to a file
  // that does not exist. The refusal says what to install, and the command that does it.
  it.each(CREATIONS)('says that the workflow skill is to be installed, and by which command, when this tool skill stands alone: %s', async (command, args) => {
    const box = project()
    rmSync(path.join(box.dir, '.claude/skills/sf-workflow'), { recursive: true, force: true })

    const result = await run(box, box.board, args)

    expect(result.code).toBe(2)
    expect(result.stderr).toContain(`✗ ${command} is not run on the board script`)
    expect(result.stderr).toContain('The workflow skill is not installed next to this tool skill')
    expect(result.stderr).toContain('Install it with `sf update`')
    expect(result.stderr).toContain(`workflow-cli.sh ${command}`)
    expect(result.stderr).not.toContain('Run: ')
    expect(result.stderr).not.toContain('.claude/skills/sf-workflow/workflow-cli.sh')
    expect(wroteTheBoard(box.ghLog)).toBe(false)
  })

  it('says the same of the Codex layout, whose own workflow folder is missing', async () => {
    const box = project()
    const agents = path.join(box.dir, '.agents/skills/sf-tool-github-projects')
    mkdirSync(agents, { recursive: true })
    copyFileSync(path.join(REPO_ROOT, BOARD_SCRIPT), path.join(agents, 'github-projects-cli.sh'))

    const result = await run(box, path.join(agents, 'github-projects-cli.sh'), ['create-epic', 'Exports - v1'])

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('The workflow skill is not installed next to this tool skill')
    expect(result.stderr).not.toContain('Run: ')
  })
})

describe('workflow-cli.sh applies the rules, whatever it is called from and whatever the environment says (#1543)', () => {
  it('does not take a marker, an exempt kind or a milestone from the environment of its caller for a decision', async () => {
    const box = project()

    const result = await run(box, box.workflow, ['create-ticket', 'story', 'Export the list as CSV'], {
      SF_WORKFLOW_ROUTED: 'create-ticket',
      SF_TICKET_SRS_EXEMPT: 'story',
      SF_TICKET_MILESTONE: 'v9'
    })

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('Rule 8: this project has SRS enabled (tools.srs.backend=notion)')
    expect(wroteTheBoard(box.ghLog)).toBe(false)
  })

  it.each([
    ['create-ticket', ['create-ticket', 'story', 'Export the list as CSV']],
    ['create-subtask', ['create-subtask', '42', 'Export the list as CSV']],
    ['create-epic', ['create-epic', 'Exports - v1']]
  ])('refuses %s with rule 8, exit 2, when the project is on SRS', async (_command, args) => {
    const box = project()

    const result = await run(box, box.workflow, args, { SF_WORKFLOW_ROUTED: args[0] })

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('✗ Rule 8: this project has SRS enabled (tools.srs.backend=notion).')
    expect(result.stderr).toContain('stop and ask the developer')
    expect(wroteTheBoard(box.ghLog)).toBe(false)
  })

  // The refusal names the files next to the copy that runs: .claude/skills for Claude Code, .agents/skills for Codex and Kimi
  describe('names the skill files next to the copy that runs', () => {
    const SIBLINGS: [string, string[], string][] = [
      ['create-ticket', ['create-ticket', 'story', 'Export the list as CSV'], 'sf-workflow/SKILL.md → Critical rule 8.'],
      ['create-epic', ['create-epic', 'Exports - v1'], 'sf-workflow/SKILL.md → Critical rule 8.'],
      ['create-subtask', ['create-subtask', '42', 'Export the list as CSV'], 'sf-srs/scripts/srs-cli.sh spawn --ticket <parent> --epic <page-url>']
    ]

    it.each(SIBLINGS)('%s, from the Claude Code copy', async (_command, args, tail) => {
      const box = project()

      const result = await run(box, box.workflow, args)

      expect(result.code).toBe(2)
      expect(result.stderr).toContain(`.claude/skills/${tail}`)
      expect(result.stderr).not.toContain('.agents/skills/sf-')
    })

    it.each(SIBLINGS)('%s, from the Codex and Kimi copy', async (_command, args, tail) => {
      const box = project()
      const agents = path.join(box.dir, '.agents/skills/sf-workflow')
      mkdirSync(path.join(agents, 'lib'), { recursive: true })
      for (const file of ['workflow-cli.sh', 'ticket-rules.sh', 'lib/ticket-key.sh', 'escape-hatches.md']) {
        copyFileSync(path.join(REPO_ROOT, '.claude/skills/sf-workflow', file), path.join(agents, file))
      }

      const result = await run(box, path.join(agents, 'workflow-cli.sh'), args)

      expect(result.code).toBe(2)
      expect(result.stderr).toContain(`.agents/skills/${tail}`)
      expect(result.stderr).not.toContain(`.claude/skills/${tail}`)
      expect(wroteTheBoard(box.ghLog)).toBe(false)
    })
  })

  // --bypass-srs=<reason> is the same hatch as --bypass-srs <reason> in the three commands: the rules and the board script read both forms alike
  describe.each([
    ['create-ticket', ['create-ticket', 'task', 'Bootstrap the repository']],
    ['create-subtask', ['create-subtask', '42', 'Wire the export', '--type', 'task']],
    ['create-epic', ['create-epic', 'Exports - v1']]
  ])('%s reads --bypass-srs=<reason> as --bypass-srs <reason>', (_command, base) => {
    it.each<[string, (words: string[]) => string[]]>([
      ['with a space', (words) => [...words, '--bypass-srs', 'meta-srs-tooling']],
      ['with an equals sign', (words) => [...words, '--bypass-srs=meta-srs-tooling']],
      ['with an equals sign right after the command', (words) => [words[0], '--bypass-srs=meta-srs-tooling', ...words.slice(1)]]
    ])('creates the ticket and records the reason, %s', async (_form, withFlag) => {
      const box = project()
      const args = withFlag(base)

      const result = await run(box, box.workflow, args)

      expect({ args, code: result.code, stderr: result.stderr }).toEqual({ args, code: 0, stderr: expect.not.stringContaining('Rule 8') })
      expect(result.stdout).toContain('(bypassing rule 8 — reason: meta-srs-tooling)')
      expect(calls(box.ghLog).some((call) => call.startsWith('issue create'))).toBe(true)
      expect(calls(box.ghLog).some((call) => call.startsWith('issue comment') && call.includes('Reason: meta-srs-tooling'))).toBe(true)
      // the body of an epic and the title of a ticket are not the flag
      expect(
        calls(box.ghLog)
          .filter((call) => call.startsWith('issue create'))
          .join('\n')
      ).not.toContain('--bypass-srs')
    })

    it('refuses an empty reason after the equals sign with exit 1, and creates nothing', async () => {
      const box = project()

      const result = await run(box, box.workflow, [...base, '--bypass-srs='])

      expect(result.code).toBe(1)
      expect(result.stderr).toContain('--bypass-srs= requires a reason')
      expect(wroteTheBoard(box.ghLog)).toBe(false)
    })

    it('still refuses without it, with rule 8', async () => {
      const box = project()

      const result = await run(box, box.workflow, base)

      expect(result.code).toBe(2)
      expect(result.stderr).toContain('Rule 8')
      expect(wroteTheBoard(box.ghLog)).toBe(false)
    })
  })
})

describe('workflow-cli.sh never creates a ticket whose rules it could not read (#1543)', () => {
  const missingOrBroken: [string, (box: Box) => void, string][] = [
    ['are not next to it', (box) => rmSync(box.rules), 'the rules of ticket creation (ticket-rules.sh) are not next to this script'],
    ['do not parse', (box) => writeFileSync(box.rules, 'if then fi (\n'), 'cannot be loaded'],
    ['load but define no rule', (box) => writeFileSync(box.rules, '# an empty copy\nTICKET_SRS_BACKEND=""\n'), 'cannot be loaded'],
    ['are a copy that exits while loading', (box) => writeFileSync(box.rules, 'exit 0\n'), 'cannot be loaded']
  ]

  describe.each(missingOrBroken)('when the rules %s', (_name, damage, message) => {
    it.each(CREATIONS)('refuses %s with exit 2, says what to run, and creates nothing', async (_command, args) => {
      const box = project()
      damage(box)

      const result = await run(box, box.workflow, args)

      expect(result.code).toBe(2)
      expect(result.stderr).toContain(message)
      expect(result.stderr).toContain('A guard that cannot be read is never skipped, so nothing was created.')
      expect(result.stderr).toContain('sf update')
      expect(wroteTheBoard(box.ghLog)).toBe(false)
    })
  })

  it('refuses a creation when .saasfoundry.json cannot be read where the gate reads it, where it used to let it through', async () => {
    // `tools.srs` is a string: the manifest is JSON and the workflow section is fine, the gate cannot read its backend
    const box = project({ manifest: { workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42' }, tools: { srs: 'notion' } } })

    for (const [, args] of CREATIONS) {
      const result = await run(box, box.workflow, args)
      expect({ args, code: result.code }).toEqual({ args, code: 2 })
      expect(result.stderr).toContain('The ticket rules could not read .saasfoundry.json (tools.srs.backend is not readable)')
      expect(result.stderr).toContain('A guard that cannot read is never skipped, so nothing was created.')
    }
    expect(wroteTheBoard(box.ghLog)).toBe(false)
  })

  it('exempts nothing when the list of exempt kinds cannot be read: a bug is refused as a story is', async () => {
    const box = project({ manifest: { workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42' }, tools: { srs: { ...SRS, ticketGate: { exempt: 'bug' } } } } })

    const result = await run(box, box.workflow, ['create-ticket', 'issue', 'Login fails on Safari'])

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('Rule 8: this project has SRS enabled (tools.srs.backend=notion)')
    expect(result.stderr).toContain('This is a bug.')
    expect(wroteTheBoard(box.ghLog)).toBe(false)
  })

  it('refuses a project with no ticket tool, as it did, naming it', async () => {
    const box = project({ manifest: { workflow: { tool: 'none' } } })

    for (const [command, args] of CREATIONS) {
      const result = await run(box, box.workflow, args)
      expect({ command, code: result.code }).toEqual({ command, code: 2 })
      expect(result.stderr).toContain('No ticket tool is configured (workflow.tool: none)')
    }
    expect(calls(box.ghLog)).toEqual([])
  })

  it('refuses a project whose tool has no adapter installed, as it did', async () => {
    const box = project({ manifest: { workflow: { tool: 'nowhere' } } })

    const result = await run(box, box.workflow, ['create-epic', 'Exports - v1'])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain("Tool skill for 'nowhere' not found")
  })
})

/**
 * A board adapter with no rule of its own: it declares the three creation commands and the milestone capability, and logs what it is handed. Whatever
 * it is, the rules are still applied in front of it, because they are the workflow's.
 */
function installStubAdapter(box: Box, declares: { creations?: string[]; milestone?: boolean } = {}): string {
  const dir = path.join(box.dir, '.claude/skills/sf-tool-stub')
  mkdirSync(dir, { recursive: true })
  const stubLog = path.join(dir, 'stub.log')
  const creations = declares.creations ?? ['create-ticket', 'create-subtask', 'create-epic']
  const optional: Record<string, string[]> = { create: creations }
  if (declares.milestone !== false) optional.milestone = ['milestone']
  const script = `#!/bin/bash
LOG='${stubLog}'
case "$1" in
  capabilities) echo '${JSON.stringify({ contract: 1, commands: ['status', 'update-status', 'get-labels', 'get-issue-type', 'get-parent', 'list-incomplete-children'], optional })}' ;;
  milestone) printf '%s\\n' "$*" >> "$LOG"; echo "v1.6.0" ;;
  create-ticket | create-subtask | create-epic)
    printf '%s ROUTED=%s EXEMPT=%s MILESTONE=%s\\n' "$*" "\${SF_WORKFLOW_ROUTED:-}" "\${SF_TICKET_SRS_EXEMPT:-}" "\${SF_TICKET_MILESTONE:-}" >> "$LOG"
    echo "https://github.com/o/r/issues/7" ;;
  *) echo "Unknown command: $1" >&2; exit 1 ;;
esac
`
  writeFileSync(path.join(dir, 'stub-cli.sh'), script)
  chmodSync(path.join(dir, 'stub-cli.sh'), 0o755)
  return stubLog
}

const STUB_MANIFEST = (srs: object | undefined) => ({ workflow: { tool: 'stub' }, ...(srs ? { tools: { srs } } : {}) })

describe('an adapter with no rules of its own is still refused by rule 8 (#1543)', () => {
  it.each([
    ['create-ticket', ['create-ticket', 'story', 'Export the list as CSV']],
    ['create-ticket', ['create-ticket', 'task', 'Add a settings page']],
    ['create-subtask', ['create-subtask', '42', 'Export the list as CSV']],
    ['create-epic', ['create-epic', 'Exports - v1']]
  ])('never sends %j to the stub: %s', async (_command, args) => {
    const box = project({ manifest: STUB_MANIFEST(SRS) })
    const stubLog = installStubAdapter(box)

    const result = await run(box, box.workflow, args)

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('Rule 8: this project has SRS enabled (tools.srs.backend=notion)')
    expect(calls(stubLog).some((call) => call.startsWith('create-'))).toBe(false)
  })

  it('hands the stub the exempt kind a bug passes as, and the marker of the command', async () => {
    const box = project({ manifest: STUB_MANIFEST(SRS) })
    const stubLog = installStubAdapter(box)

    const result = await run(box, box.workflow, ['create-ticket', 'issue', 'Login fails on Safari'])

    expect(result.code).toBe(0)
    expect(calls(stubLog)).toEqual(['create-ticket issue Login fails on Safari ROUTED=create-ticket EXEMPT=bug MILESTONE='])
  })

  it('hands the stub the exempt kind of an internal task, and the milestone its parent is on', async () => {
    const box = project({ manifest: STUB_MANIFEST(SRS) })
    const stubLog = installStubAdapter(box)

    const result = await run(box, box.workflow, ['create-subtask', '42', 'Bump the harness', '--type', 'task', '--internal'])

    expect(result.code).toBe(0)
    expect(calls(stubLog)).toEqual(['milestone of 42', 'create-subtask 42 Bump the harness --type task --internal ROUTED=create-subtask EXEMPT=internal-task MILESTONE=v1.6.0'])
  })

  // `#42` names the same ticket as `42`: the milestone is asked of 42, once, and only a single leading hash goes. A key of another tool is never assumed numeric.
  it.each([
    ['#42', '42'],
    ['42', '42'],
    ['PROJ-7', 'PROJ-7'],
    ['#PROJ-7', 'PROJ-7'],
    ['##42', '#42']
  ])('asks the milestone of a parent written %s as %s, and hands the adapter the arguments as they were written', async (parent, asked) => {
    const box = project({ manifest: STUB_MANIFEST(undefined) })
    const stubLog = installStubAdapter(box)

    const result = await run(box, box.workflow, ['create-subtask', parent, 'Wire the export'])

    expect(result.code).toBe(0)
    expect(calls(stubLog)).toEqual([`milestone of ${asked}`, `create-subtask ${parent} Wire the export ROUTED=create-subtask EXEMPT= MILESTONE=v1.6.0`])
  })

  it('asks nothing about the parent when the child names its milestone, and hands none over', async () => {
    const box = project({ manifest: STUB_MANIFEST(undefined) })
    const stubLog = installStubAdapter(box)

    const result = await run(box, box.workflow, ['create-subtask', '42', 'Wire the export', '--milestone', 'v2'])

    expect(result.code).toBe(0)
    expect(calls(stubLog)).toEqual(['create-subtask 42 Wire the export --milestone v2 ROUTED=create-subtask EXEMPT= MILESTONE='])
  })

  it('asks nothing about the parent of an adapter that does not declare the milestone capability, and the child is still created', async () => {
    const box = project({ manifest: STUB_MANIFEST(undefined) })
    const stubLog = installStubAdapter(box, { milestone: false })

    const result = await run(box, box.workflow, ['create-subtask', '42', 'Wire the export'])

    expect(result.code).toBe(0)
    expect(calls(stubLog)).toEqual(['create-subtask 42 Wire the export ROUTED=create-subtask EXEMPT= MILESTONE='])
  })

  it('passes the arguments to the adapter as they were given, quoting and hatch included, and never rewrites them', async () => {
    const box = project({ manifest: STUB_MANIFEST(SRS) })
    const stubLog = installStubAdapter(box)

    const result = await run(box, box.workflow, ['create-epic', 'Exports - v1', '--bypass-srs', 'a reason with spaces'])

    expect(result.code).toBe(0)
    expect(calls(stubLog)).toEqual(['create-epic Exports - v1 --bypass-srs a reason with spaces ROUTED=create-epic EXEMPT= MILESTONE='])
  })

  it('refuses a creation the adapter does not declare, alone, and sends nothing', async () => {
    const box = project({ manifest: STUB_MANIFEST(undefined) })
    const stubLog = installStubAdapter(box, { creations: ['create-ticket'] })

    const epic = await run(box, box.workflow, ['create-epic', 'Exports - v1'])
    expect(epic.code).toBe(2)
    expect(epic.stderr).toContain("The 'stub' adapter does not implement create-epic")
    expect(epic.stderr).toContain('Nothing was sent to it.')

    const ticket = await run(box, box.workflow, ['create-ticket', 'task', 'Add a settings page'])
    expect(ticket.code).toBe(0)
    expect(calls(stubLog)).toEqual(['create-ticket task Add a settings page ROUTED=create-ticket EXEMPT= MILESTONE='])
  })

  it('refuses what a ticket cannot be before the adapter is asked anything, with exit 1', async () => {
    const box = project({ manifest: STUB_MANIFEST(undefined) })
    const stubLog = installStubAdapter(box)

    for (const args of [
      ['create-ticket', 'epic', 'An epic'],
      ['create-ticket', 'task', 'T', '--nature', 'bundled-pr'],
      ['create-ticket', 'story', 'T', '--internal'],
      ['create-ticket', 'task', 'T', '--drafting', 'new', '--internal'],
      ['create-subtask', '42', 'T', '--type', 'bogus']
    ]) {
      const result = await run(box, box.workflow, args)
      expect({ args, code: result.code }).toEqual({ args, code: 1 })
    }
    expect(calls(stubLog)).toEqual([])
  })

  it('refuses an adapter whose contract it cannot read, whole and before any rule, as for every other command', async () => {
    const box = project({ manifest: STUB_MANIFEST(SRS) })
    const dir = path.join(box.dir, '.claude/skills/sf-tool-stub')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'stub-cli.sh'), '#!/bin/bash\necho \'{"contract":99,"commands":[]}\'\n')
    chmodSync(path.join(dir, 'stub-cli.sh'), 0o755)

    const result = await run(box, box.workflow, ['create-ticket', 'issue', 'Login fails on Safari'])

    expect(result.code).toBe(2)
    expect(result.stderr).toContain("The 'stub' adapter declares contract 99")
    expect(result.stderr).toContain('Nothing was sent to the adapter.')
  })
})

describe('the three copies of the creation scripts are one (#1543)', () => {
  const COPIES = [
    ['.claude/skills/sf-workflow/ticket-rules.sh', '.agents/skills/sf-workflow/ticket-rules.sh', 'scaffolds/skills-templates/workflow/ticket-rules.sh'],
    ['.claude/skills/sf-workflow/workflow-cli.sh', '.agents/skills/sf-workflow/workflow-cli.sh', 'scaffolds/skills-templates/workflow/workflow-cli.sh'],
    [
      '.claude/skills/sf-tool-github-projects/github-projects-cli.sh',
      '.agents/skills/sf-tool-github-projects/github-projects-cli.sh',
      'scaffolds/skills-templates/tools/github-projects/github-projects-cli.sh'
    ]
  ]

  it.each(COPIES)('%s is byte for byte the Codex copy and the template', (claude, agents, template) => {
    const own = readFileSync(path.join(REPO_ROOT, claude), 'utf8')
    expect(readFileSync(path.join(REPO_ROOT, agents), 'utf8')).toBe(own)
    expect(readFileSync(path.join(REPO_ROOT, template), 'utf8')).toBe(own)
  })

  it('lists the rules next to the workflow script of the project, wherever the skill is deposited', () => {
    expect(RULES_SCRIPT).toBe('.claude/skills/sf-workflow/ticket-rules.sh')
  })
})
