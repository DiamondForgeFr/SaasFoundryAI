import { spawn } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { stubDeclares } from './board-contract'
import { execFileSync } from './bounded-child'
import { hermeticPath } from './hermetic-path'
import { sandboxGitEnv } from './pushed-git-sandbox'

/**
 * The world number-style.golden.spec.ts runs the workflow, pull request and board scripts in (#1575).
 *
 * A real repository (`develop`, `master`, the ticket branch `feature/42-work`, pushed to a bare origin whose URL reads as GitHub), the scripts of
 * `.claude/skills` as they are, a `gh` double and a board adapter double that log what they are asked. Everything that would differ from one machine to
 * another is fixed: the identity and the dates of the commits (so their ids), the locale, the environment, and the paths, which the transcript replaces.
 * The status documents are stand-ins: what the real ones say is not what the scripts do, and a sentence added to one must not change the recording.
 */
const REPO_ROOT = path.resolve(__dirname, '../../..')
const SKILLS = path.join(REPO_ROOT, '.claude/skills')
const GH_SCRIPT = path.join(__dirname, 'number-style-gh.cjs')

export const REPO = 'FakeOrg/FakeRepo'
export const ISSUES_URL = `https://github.com/${REPO}/issues/`

/** How long a script may run before it is killed. The test that asks for it has more (SCENARIO_LIMIT_MS), so a slow scenario fails as itself. */
export const SCRIPT_LIMIT_MS = 90_000
export const SCENARIO_LIMIT_MS = 2 * SCRIPT_LIMIT_MS

const FIXED_DATE = '2026-01-01T00:00:00Z'
const gitEnv = (): NodeJS.ProcessEnv => ({ ...sandboxGitEnv(), GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE })

export interface FakePr {
  number: number
  state?: 'OPEN' | 'MERGED' | 'CLOSED'
  title?: string
  headRefName: string
  baseRefName?: string
  body?: string
  isDraft?: boolean
  isCrossRepository?: boolean
  headRefOid?: string
  mergedAt?: string
  mergeCommit?: { oid: string }
  closes?: number[]
  /** Closing references to issues of another repository. */
  closesElsewhere?: number[]
}

export interface GhRule {
  on: string
  out?: unknown
  code?: number
  err?: string
}

export interface Scenario {
  name: string
  argv: string[]
  /** The script run: the workflow CLI (default), the pull request CLI or the board CLI. */
  script?: 'workflow' | 'pr' | 'board'
  /** `stub` (default): the adapter double; `real`: the GitHub Projects adapter. */
  board?: 'stub' | 'real'
  statuses?: 'solo' | 'team'
  /** Merged into the top level of the manifest. */
  manifest?: Record<string, unknown>
  /** Merged into `workflow` of the manifest. */
  workflow?: Record<string, unknown>
  prs?: FakePr[]
  rules?: GhRule[]
  /** The environment of the adapter double and of the script. */
  env?: Record<string, string>
  /** Git commands run in the checkout before the script, each as its arguments. */
  git?: string[][]
  /** Files written in the checkout before the script, by relative path. */
  files?: Record<string, string>
  /** The `pull_request` event of `sync-pr-review`. */
  event?: unknown
  /** The body of the project's own CLI (`node_modules/.bin/saasfoundryai`), for the steps that ask it. */
  cli?: string
  stdin?: string
}

const SOLO_STATUSES = ['Backlog', 'In progress', 'AI testing', 'In review', 'Done']
const TEAM_STATUSES = ['Backlog', 'Ready', 'In progress', 'AI testing', 'Human testing', 'In review', 'Done']

const STATUS_DOCS = ['1-backlog', '2-ready', '3-in-progress', '4-ai-testing', '5-human-testing', '6-in-review', '7-done', '2a-ai-drafting', '2b-human-review', '2c-spawning']

const ADAPTER = `#!/bin/bash
${stubDeclares()}printf 'tool %s\\n' "$*" >> "$SF_CALLS"
key=$(printf '%s' "\${2:-}" | tr -c 'A-Za-z0-9_' '_')
# The value of <name>_<ticket>, else of <name>
of() { local own="$1_$key"; printf '%s' "\${!own:-\${!1:-}}"; }
case "$1" in
  status) jq -cn --arg s "$(of STATUS)" '{status: $s, title: "Delivery", state: "OPEN"}' ;;
  get-labels) [ -z "\${LABEL_FAIL:-}" ] || exit "$LABEL_FAIL"; of LABELS; echo ;;
  get-issue-type) t=$(of TYPE); jq -cn --arg n "\${t:-sf-story}" '{name: $n}' ;;
  get-parent) [ -n "$(of PARENT)" ] || exit 1; of PARENT; echo ;;
  list-incomplete-children) c=$(of CHILDREN); echo "\${c:-[]}" ;;
  update-status) echo "✓ Ticket #$2 → $3" ;;
  milestone)
    if [ "$2" = of ]; then key=$(printf '%s' "$3" | tr -c 'A-Za-z0-9_' '_'); of MILESTONE; echo; else echo "milestone $*"; fi ;;
  get-ui-validation) of UI_RECORD; echo ;;
  # No brace inside a \${…:-default}: bash 3.2 and 5 do not read it alike
  get-ticket)
    t=$(of TICKET_JSON)
    # As a real adapter does: the text of the ticket, or its JSON when asked for it
    if [ -z "$t" ] && [ "\${3:-}" != --json ]; then printf 'Title: Delivery of the thing\\nState: OPEN\\n\\nDescription:\\nBody\\n'; exit 0; fi
    [ -n "$t" ] || t=$(jq -cn --arg n "$2" '{number: (if $n | test("^[1-9][0-9]*$") then ($n | tonumber) else $n end), title: "Delivery", state: "OPEN", boardStatus: "In progress", labels: []}')
    echo "$t" ;;
  comment) if [ "$3" = - ]; then sed 's/^/  | /' >> "$SF_CALLS"; fi; echo "✓ Comment recorded on #$2" ;;
  *) echo "ok: $*" ;;
esac
`

export class NumberStyleWorld {
  private readonly template = mkdtempSync(path.join(tmpdir(), 'sf-number-style-'))
  private readonly copies: string[] = []
  private readonly shas = new Map<string, string>()

  constructor() {
    const repo = path.join(this.template, 'repo')
    const origin = path.join(this.template, 'origin.git')
    mkdirSync(repo)
    const git = (...args: string[]): void => {
      execFileSync('git', args, { cwd: repo, env: gitEnv(), stdio: 'ignore' })
    }
    execFileSync('git', ['init', '--bare', '-b', 'develop', origin], { env: gitEnv(), stdio: 'ignore' })
    git('init', '-b', 'develop')
    writeFileSync(path.join(repo, '.git/info/exclude'), ['.claude/', '.saasfoundry.json', 'node_modules/', 'event.json', ''].join('\n'))
    writeFileSync(path.join(repo, 'README.md'), 'sandbox\n')
    git('add', 'README.md')
    git('commit', '-m', 'chore: start')
    git('remote', 'add', 'origin', origin)
    git('branch', 'master')
    git('push', 'origin', 'develop', 'master')
    git('checkout', '-b', 'feature/42-work')
    writeFileSync(path.join(repo, 'work.txt'), 'work\n')
    git('add', 'work.txt')
    git('commit', '-m', 'feat(#42): work')
    git('push', '-u', 'origin', 'feature/42-work')
    this.installSkills(repo)
  }

  private installSkills(repo: string): void {
    for (const skill of ['sf-workflow', 'sf-tool-github-projects']) {
      const source = path.join(SKILLS, skill)
      const target = path.join(repo, '.claude/skills', skill)
      mkdirSync(target, { recursive: true })
      // Every script of the skill, whatever a later change adds beside them
      for (const name of readdirSync(source)) if (name.endsWith('.sh')) cpSync(path.join(source, name), path.join(target, name))
      for (const name of ['complexity', 'lib', 'scripts']) if (existsSync(path.join(source, name))) cpSync(path.join(source, name), path.join(target, name), { recursive: true })
    }
    const workflow = path.join(repo, '.claude/skills/sf-workflow')
    mkdirSync(path.join(workflow, 'statuses'))
    for (const doc of STATUS_DOCS) {
      const slug = doc.replace(/^[0-9a-c]+-/, '')
      writeFileSync(path.join(workflow, 'statuses', `${doc}.md`), `---\nbanner_ai: do ${slug}\nbanner_human: wait ${slug}\n---\n# ${slug}\n`)
    }
    writeFileSync(path.join(workflow, 'SKILL.md'), '# Workflow (stand-in)\n')
    writeFileSync(path.join(workflow, 'escape-hatches.md'), '# Escape hatches (stand-in)\n')
  }

  /** The id of a commit of the template: the same on every machine. */
  sha(ref: string): string {
    const known = this.shas.get(ref)
    if (known !== undefined) return known
    const id = execFileSync('git', ['rev-parse', '--verify', '-q', ref], { cwd: path.join(this.template, 'repo'), env: gitEnv(), encoding: 'utf8' }).trim()
    this.shas.set(ref, id)
    return id
  }

  cleanup(): void {
    for (const dir of [this.template, ...this.copies]) rmSync(dir, { recursive: true, force: true })
  }

  /** Runs a scenario in a copy of the template and returns what it printed and asked, as one text. */
  async run(scenario: Scenario): Promise<string> {
    const root = mkdtempSync(path.join(tmpdir(), 'sf-number-style-run-'))
    this.copies.push(root)
    cpSync(this.template, root, { recursive: true })
    const repo = path.join(root, 'repo')
    const env = gitEnv()
    const git = (args: string[]): string => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    // git reads and writes the bare repository; the scripts read the configured URL, which names GitHub
    const url = `https://github.com/${REPO}.git`
    const config = path.join(repo, '.git/config')
    writeFileSync(config, `${readFileSync(config, 'utf8').replace(/url = .*origin\.git/, `url = ${url}`)}[url "${path.join(root, 'origin.git')}"]\n\tinsteadOf = ${url}\n`)

    for (const [name, content] of Object.entries(scenario.files ?? {})) {
      mkdirSync(path.dirname(path.join(repo, name)), { recursive: true })
      writeFileSync(path.join(repo, name), content)
    }
    writeFileSync(
      path.join(repo, '.saasfoundry.json'),
      JSON.stringify({
        ...scenario.manifest,
        workflow: {
          tool: 'github-projects',
          projectUrl: 'https://github.com/orgs/FakeOrg/projects/42',
          workingBranch: 'develop',
          prTargetBranch: 'develop',
          releaseBranch: 'master',
          branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' },
          statuses: (scenario.statuses === 'team' ? TEAM_STATUSES : SOLO_STATUSES).map((name) => ({ name })),
          ...scenario.workflow
        }
      })
    )
    for (const args of scenario.git ?? []) git(args)

    const bin = path.join(root, 'bin')
    mkdirSync(bin)
    writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${GH_SCRIPT}" "$@"\n`)
    chmodSync(path.join(bin, 'gh'), 0o755)
    const board = path.join(repo, '.claude/skills/sf-tool-github-projects/github-projects-cli.sh')
    if ((scenario.board ?? 'stub') === 'stub' && scenario.script !== 'board') writeFileSync(board, ADAPTER)
    chmodSync(board, 0o755)
    if (scenario.cli !== undefined) {
      mkdirSync(path.join(repo, 'node_modules/.bin'), { recursive: true })
      writeFileSync(path.join(repo, 'node_modules/.bin/saasfoundryai'), `#!/bin/bash\nprintf 'cli %s\\n' "$*" >> "$SF_CALLS"\n${scenario.cli}\n`)
      chmodSync(path.join(repo, 'node_modules/.bin/saasfoundryai'), 0o755)
    }

    // A scenario that runs no git command leaves the refs of the template, whose ids are asked once
    const resolve = (ref: string): string => (scenario.git === undefined ? this.sha(ref) : git(['rev-parse', '--verify', '-q', ref]))
    // A pull request is at the head of its branch on origin, unless the scenario says otherwise
    const tipOf = (branch: string): string => {
      try {
        return resolve(`origin/${branch}`)
      } catch {
        return resolve('HEAD')
      }
    }
    const prs = (scenario.prs ?? []).map((pr) => ({
      state: 'OPEN',
      title: '[#42] Delivery',
      baseRefName: 'develop',
      body: 'Resolves #42',
      isDraft: false,
      isCrossRepository: false,
      headRefOid: tipOf(pr.headRefName),
      mergedAt: null,
      mergeCommit: null,
      url: `https://github.com/${REPO}/pull/${pr.number}`,
      headRepository: { name: 'FakeRepo' },
      headRepositoryOwner: { login: 'FakeOrg' },
      baseRefOid: this.sha('develop'),
      ...pr,
      closingIssuesReferences: [
        ...(pr.closes ?? []).map((number) => ({ number, url: `${ISSUES_URL}${number}` })),
        ...(pr.closesElsewhere ?? []).map((number) => ({ number, url: `https://github.com/OtherOrg/OtherRepo/issues/${number}` }))
      ]
    }))
    writeFileSync(path.join(root, 'gh.json'), JSON.stringify({ prs, rules: scenario.rules ?? [] }))
    if (scenario.event !== undefined) writeFileSync(path.join(repo, 'event.json'), JSON.stringify(scenario.event))

    const calls = path.join(root, 'calls.log')
    const script = {
      workflow: '.claude/skills/sf-workflow/workflow-cli.sh',
      pr: '.claude/skills/sf-workflow/github-pr-cli.sh',
      board: '.claude/skills/sf-tool-github-projects/github-projects-cli.sh'
    }[scenario.script ?? 'workflow']
    // An environment built from nothing: a variable of the CI that runs the spec (GITHUB_REPOSITORY, a bypass, a token) never reaches a script
    const childEnv: NodeJS.ProcessEnv = {
      PATH: `${bin}${path.delimiter}${hermeticPath()}`,
      HOME: root,
      TMPDIR: root,
      LC_ALL: 'C',
      TZ: 'UTC',
      NO_COLOR: '1',
      SF_SKILL_NO_WARN: '1',
      SF_CACHE_DIR: path.join(root, 'cache'),
      SF_CALLS: calls,
      SF_GH_STATE: path.join(root, 'gh.json'),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_AUTHOR_DATE: FIXED_DATE,
      GIT_COMMITTER_DATE: FIXED_DATE,
      STATUS: 'In progress',
      LABELS: 'complexity: low',
      ...(scenario.event === undefined ? {} : { GITHUB_REPOSITORY: REPO, GITHUB_EVENT_PATH: path.join(repo, 'event.json') }),
      ...scenario.env
    }

    const result = await new Promise<{ code: number | string; stdout: string; stderr: string }>((resolve, reject) => {
      // The fourth pipe is inherited by whatever the script leaves in the background (the status event of the ledger): `close` waits for it too, so
      // the log of calls is complete when it is read
      const child = spawn('/bin/bash', [script, ...scenario.argv], { cwd: repo, env: childEnv, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], timeout: SCRIPT_LIMIT_MS, killSignal: 'SIGKILL' })
      const out: Buffer[] = []
      const err: Buffer[] = []
      child.stdout?.on('data', (chunk: Buffer) => out.push(chunk))
      child.stderr?.on('data', (chunk: Buffer) => err.push(chunk))
      child.on('error', reject)
      child.on('close', (code, signal) => resolve({ code: code ?? signal ?? 'killed', stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }))
      // A script that reads nothing may be gone before its input is written
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(scenario.stdin ?? '')
    })

    const real = realpathSync(root)
    const normalize = (text: string): string =>
      text
        .split(real)
        .join('<sandbox>')
        .split(root)
        .join('<sandbox>')
        // mktemp names, and the wording bash and jq put around their own errors, differ by platform and version
        .replace(/[^\s@='"]*\/tmp\.[A-Za-z0-9]{6,}/g, '<tmp>')
        .replace(/: line \d+: /g, ': line <n>: ')
        .replace(/^jq: error \(at [^)]*\)/gm, 'jq: error (at <input>)')
    const block = (label: string, text: string): string => (text === '' ? '' : `[${label}]\n${normalize(text).replace(/\n$/, '')}\n`)
    return [
      `$ ${scenario.script ?? 'workflow'}-cli ${scenario.argv.map((arg) => (/^[\w./:#-]+$/.test(arg) ? arg : JSON.stringify(arg))).join(' ')}\n`,
      `exit ${result.code}\n`,
      block('stdout', result.stdout),
      block('stderr', result.stderr),
      block('calls', existsSync(calls) ? readFileSync(calls, 'utf8') : '')
    ].join('')
  }
}
