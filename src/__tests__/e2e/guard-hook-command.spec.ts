import { spawnSync } from '../helpers/bounded-child'
import { hermeticPath } from '../helpers/hermetic-path'
import { existsSync } from 'fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const ROOT = resolve(__dirname, '../../..')
// A commit hook exports GIT_* variables: a fixture must never inherit them.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && key !== 'CLAUDE_PROJECT_DIR'))

interface HookGroup {
  matcher?: string
  hooks: { command: string; timeout?: number }[]
}

// #1106 — the exact line this repository's `.claude/settings.json` runs before a Bash call, fed the payloads a host
// sends: it must refuse the listed calls, stay silent on the ordinary ones, and never fail the host.
describe('the PreToolUse guard hook of .claude/settings.json, run through sh -c', () => {
  let command: string
  let worktree: string
  let empty: string

  const payload = (toolCommand: string, cwd: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ session_id: 's1', hook_event_name: 'PreToolUse', cwd, tool_name: 'Bash', tool_input: { command: toolCommand }, tool_use_id: 'toolu_1', ...extra })
  const hook = (input: string, env: NodeJS.ProcessEnv = { CLAUDE_PROJECT_DIR: ROOT }, cwd = ROOT, shell = 'sh') =>
    spawnSync(shell, ['-c', command], { cwd, encoding: 'utf8', input, env: { ...cleanEnv, ...env } })
  const decision = (stdout: string) => JSON.parse(stdout).hookSpecificOutput as { hookEventName: string; permissionDecision: string; permissionDecisionReason: string }

  beforeAll(async () => {
    const settings = JSON.parse(await readFile(join(ROOT, '.claude', 'settings.json'), 'utf8')) as { hooks: Record<string, HookGroup[]> }
    const groups = settings.hooks.PreToolUse ?? []
    const group = groups.find((entry) => entry.matcher === 'Bash|PowerShell')
    command = group?.hooks[0].command ?? ''
    expect(group?.hooks[0].timeout).toBe(10)
    expect(command).toContain('agents guard --host claude-code')
    worktree = join(await realpath(await mkdtemp(join(tmpdir(), 'sf-guard-hook-'))), '.claude', 'worktrees', 'agent-x')
    empty = await realpath(await mkdtemp(join(tmpdir(), 'sf-guard-hook-empty-')))
  })
  afterAll(async () => {
    await rm(join(worktree, '..', '..', '..'), { recursive: true, force: true })
    await rm(empty, { recursive: true, force: true })
  })

  it.each([
    ['a bypass variable', 'SF_WORKFLOW_BYPASS_COMPLEXITY_GUARD=1 echo hi', 'SF_WORKFLOW_BYPASS_COMPLEXITY_GUARD'],
    // #1543 — the marker by which the workflow script tells the board script that the rules of a ticket creation ran: the whole hook line, filter and Node
    ['the routing marker of a ticket creation', 'SF_WORKFLOW_ROUTED=create-ticket .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-ticket task T', 'SF_WORKFLOW_ROUTED'],
    ['the routing marker, exported', 'export SF_WORKFLOW_ROUTED=create-epic', 'SF_WORKFLOW_ROUTED'],
    ['the marker of a sync', 'SF_WORKFLOW_SYNC_MOVE=1 .claude/skills/sf-workflow/workflow-cli.sh update-status 42 Done', 'SF_WORKFLOW_SYNC_MOVE'],
    ['the routing marker, set by printf -v', 'printf -v SF_WORKFLOW_ROUTED create-ticket', 'SF_WORKFLOW_ROUTED'],
    ['the routing marker, set by read', 'read -r SF_WORKFLOW_ROUTED <<< create-ticket', 'SF_WORKFLOW_ROUTED'],
    ['the routing marker, behind script', 'script -q /dev/null env SF_WORKFLOW_ROUTED=create-epic .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-epic T', 'SF_WORKFLOW_ROUTED'],
    ['a bypass variable, behind watch', 'watch -n 5 env SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog', 'SF_WORKFLOW_BYPASS_NATURE_GUARD'],
    ['a bypass variable, behind arch', 'arch -arm64 env SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog', 'SF_WORKFLOW_BYPASS_NATURE_GUARD'],
    [
      'the routing marker, written with a quote inside',
      "env SF_WORKFLOW_ROUT''ED=create-subtask .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-subtask 1 T",
      'SF_WORKFLOW_ROUTED'
    ],
    ['the skip flag of the local CI', '.claude/skills/sf-workflow/workflow-cli.sh update-status 1 "Human testing" --skip-local-ci x', '--skip-local-ci'],
    // #1513 — the code-host script and the shim the pull request commands run through carry the same flag
    ['the skip flag of the local CI, on the code-host script', '.claude/skills/sf-workflow/github-pr-cli.sh local-ci-gate 1106 --skip-local-ci x', '--skip-local-ci'],
    ['the skip flag of the local CI, on the board script shim', 'bash .claude/skills/sf-tool-github-projects/github-projects-cli.sh ready-pr 1106 --skip-local-ci x', '--skip-local-ci'],
    ['a nature label', 'gh issue edit 1 --add-label nature:internal', 'nature label'],
    ['a nature label in capitals', 'gh issue edit 1 --add-label NATURE:INTERNAL', 'nature label'],
    // #1582 — on Jira
    ['a nature label sent by curl', `curl -X PUT https://your-domain.atlassian.net/rest/api/3/issue/PROJ-12 -d '{"update":{"labels":[{"add":"nature:internal"}]}}'`, 'nature label'],
    [
      'a nature label sent by curl, with quotes inside the word',
      `curl -X PUT https://your-domain.atlassian.net/rest/api/3/issue/PROJ-12 -d '{"update":{"labels":[{"add":"natu''re:internal"}]}}'`,
      'nature label'
    ],
    // a slow hook is killed by its host, and the call goes through: a long line must be read in time, or refused
    [
      'a nature label behind a long run of spaces',
      `curl -X PUT https://your-domain.atlassian.net/rest/api/3/issue/PROJ-12 -H 'X-A: remove:${' '.repeat(32_000)}x' -d '{"update":{"labels":[{"add":"nature:internal"}]}}'`,
      'nature label'
    ],
    [
      'a nature label in a line too long to read',
      `curl -X PUT https://your-domain.atlassian.net/rest/api/3/issue/PROJ-12 -H 'X-A: remove:${' '.repeat(300_000)}x' -d '{"update":{"labels":[{"add":"nature:internal"}]}}'`,
      'longer than 32 KB'
    ],
    ['a write behind 250 KB of assignments', `${'A=1 '.repeat(62_500)}curl -X PUT https://your-domain.atlassian.net/rest/api/3/issue/PROJ-12 -d '{}'`, 'longer than 32 KB'],
    ['a GitHub nature label beside a long curl', `gh issue edit 1 --add-label nature:internal | curl https://example.com -d 'remove:${' '.repeat(32_000)}x'`, 'nature label'],
    ['a nature label set by acli', 'acli jira workitem edit --key PROJ-12 --labels nature:internal', 'nature label']
  ])('refuses %s from the repository root', (_name, toolCommand, quoted) => {
    const result = hook(payload(toolCommand, ROOT))

    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(decision(result.stdout)).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining(quoted) })
  })

  it.each([
    ['gh pr merge 12'],
    ['.claude/skills/sf-workflow/workflow-cli.sh ready-pr 1106'],
    // #1513 — the whole hook line, filter and Node, on the code-host script the pull request commands moved to and on the shim that forwards to it
    ['.claude/skills/sf-workflow/github-pr-cli.sh ready-pr 1106'],
    ['bash .claude/skills/sf-workflow/github-pr-cli.sh ready-pr 1106 --pr 3'],
    ['.claude/skills/sf-tool-github-projects/github-projects-cli.sh ready-pr 1106'],
    ['sf agents delegation allow'],
    ['.claude/skills/sf-tool-github-projects/github-projects-cli.sh create-ticket task T --nature internal'],
    // #1438 — the line before the guard used to leave before Node started for these, so the rule never ran: the whole hook line is run here
    ['sf workflow line sync'],
    ['sf workflow line create --milestone 1.8.0'],
    ['node bin/sf.js workflow line sync'],
    ['npx saasfoundryai workflow line create --stream skylode'],
    ['sf workflow -- line sync'],
    ['sf workflow line -- sync'],
    ['sf -- workflow line sync'],
    ['sf workflow line create -- --milestone 1.8.0'],
    ['sf workflow line move 1439 1.8.0'],
    ['node bin/sf.js workflow line move 1439 1.8.0'],
    ['sf workflow -- line move 1439 1.8.0'],
    ['sf workflow line land 1.7.0'],
    ['sf workflow line land --stream skylode'],
    ['node bin/sf.js workflow line land 1.7.0'],
    ['sf workflow -- line land 1.7.0'],
    ['sf agents -- delegation allow'],
    // #1471 — a full test run outside `sf ci queue run --`: the filter used to leave before Node started for every one of these
    ['npm test'],
    ['npm t'],
    ['npm run test:pre-push'],
    ['npm run test:full'],
    ['npm run test:docker:normal'],
    ['npm --prefix web test'],
    ['timeout 3600 npm run test:full'],
    ['molten ci run origin/feature/1471-x'],
    ['molten --json ci run origin/feature/1471-x'],
    // #1471 — the aliases of npm test behind an option or an extra space, and a tab: the filter used to leave before Node started for every one of these
    ['npm -s t'],
    ['npm -w api t'],
    ['npm  t'],
    ['npm --silent tst'],
    ['npm it'],
    ['npm -s cit'],
    ['npm sit'],
    ['npm install-test'],
    ['npm\tt'],
    ['npm --color always test'],
    // #1471 — a wrapper whose options take a value, npx and npm exec
    ['env -u FOO npm test'],
    ['sudo -u me npm test'],
    ['timeout -s KILL 600 npm test'],
    ['xargs -I {} npm test'],
    ['npx npm test'],
    ['npm exec -- npm test'],
    // #1471 — the queue starts the command it is given, so what it starts is read as a command of its own: a merge, a pull request marked ready…
    ['sf ci queue run --ticket 1 -- gh pr merge 1483'],
    ['sf ci queue run -- gh pr ready 1483'],
    ['node bin/sf.js ci queue run --ticket 1471 -- gh pr merge 1483'],
    ['npx saasfoundryai ci queue run -- gh pr merge 1483'],
    ['sf ci queue run --ticket 1471 -- .claude/skills/sf-workflow/workflow-cli.sh ready-pr 1471'],
    ['sf ci queue run --ticket 1 -- sf agents delegation allow'],
    ['sf ci queue run --ticket 1 -- sf workflow line sync'],
    // #1471 — the limit of the queue is the developer's
    ['sf ci queue limit 9'],
    ['sf ci queue limit default'],
    ['node bin/sf.js ci queue limit 4'],
    ['sf ci -- queue limit 4'],
    // #1473 — a push that rewrites a line: the filter used to leave before Node started for every one of these (a push is no word of any other rule)
    ['git push --force origin HEAD:milestone/1.7.0'],
    ['git push -f origin HEAD:rc-1.7.0'],
    ['git push --force-with-lease origin HEAD:stream/skylode'],
    ['git push origin +HEAD:milestone/1.7.0'],
    ['git push --delete origin milestone/1.7.0'],
    ['git push origin :milestone/1.7.0'],
    ['git push --mirror origin'],
    ['git push --force origin HEAD:develop'],
    ['git -C web push -fu origin HEAD:milestone/1.7.0'],
    ['sf ci queue run --ticket 1473 -- git push --force origin HEAD:milestone/1.7.0'],
    // #1473 — a destination git resolves against the refs of the remote, a word the shell expands, a program written another way, a push another program completes
    ['git push --force origin HEAD:heads/develop'],
    ['git push --force origin HEAD:{develop,feature/1473-x}'],
    ['GIT push --force origin HEAD:develop'],
    ['xcrun git push --force origin HEAD:develop'],
    ['git-push --force origin HEAD:develop'],
    ['printf HEAD:develop | xargs git push --force origin'],
    // #1473 — the destination of a forced push that names no branch cannot be read where there is no checkout: the call is refused, and the reason says to name it
    ['git push --force origin']
  ])('refuses %s in a worktree of an agent, and allows it from a primary checkout', (toolCommand) => {
    const refused = hook(payload(toolCommand, worktree))
    expect(refused.status).toBe(0)
    expect(decision(refused.stdout).permissionDecision).toBe('deny')
    expect(decision(refused.stdout).permissionDecisionReason).toContain('a delegated agent never')

    // This spec may itself run in a worktree of an agent: the primary checkout is a directory that is none
    const allowed = hook(payload(toolCommand, empty))
    expect(allowed.status).toBe(0)
    expect(allowed.stdout).toBe('')
  })

  // #1478 — a shell takes the quotes and the backslashes out of a word, so `pol''icy` and `li\ne` are `policy` and `line` to it and to the guard, and to nothing
  // the filter in front of the guard matched: the real line, under every POSIX shell this machine has, refuses what it let through before
  describe('a word written with a quote or a backslash inside', () => {
    const shells = ['sh', 'dash', 'bash'].filter((shell) => spawnSync(shell, ['-c', 'exit 0']).status === 0)

    it('has the shells to run the line under', () => {
      expect(shells).toContain('sh')
    })

    describe.each(shells)('under %s', (shell) => {
      it.each([
        ['a line sync', "sf workflow li''ne sync", 'never syncs the lines'],
        ['a line sync, a backslash inside a word', 'sf wor\\kflow line sync', 'never syncs the lines'],
        ['a line sync, a word in double quotes', 'sf workflow "line" sync', 'never syncs the lines'],
        ['a line create, every word in single quotes', "'sf' 'workflow' 'line' 'create' --milestone 1.8.0", 'never creates a line'],
        ['a line create, a quote pair in the verb', "sf workflow line cre''ate --milestone 1.8.0", 'never creates a line'],
        ['a line move', "sf workflow l'i'ne move 1439 1.8.0", 'never moves a ticket'],
        ['a line move through node', "node bin/sf.js work''flow line move 1439 1.8.0", 'never moves a ticket'],
        ['a security choice', "sf secu''rity scan keep", "never chooses the project's dependency scan"],
        ['the delegation consent', 'sf agents deleg\\ation allow', 'never records the delegation consent'],
        ['a merge', "gh pr mer''ge 12", 'never merges a pull request'],
        ['a pull request marked ready', 'gh pr rea\\dy 12', 'never marks a pull request ready'],
        ['a bypass variable', "SF_WORKFLOW_BYP''ASS_X=1 prog", 'SF_WORKFLOW_BYPASS_X'],
        ['the skip flag of the local CI', '.claude/skills/sf-workflow/workflow-cli.sh update-status 1 "AI testing" --skip-lo""cal-ci x', '--skip-local-ci'],
        ['a nature label', "gh issue edit 1 --add-label natu''re:internal", 'nature label'],
        // ANSI-C quoting: bash and zsh decode the escapes of $'…' before they read the word, so the payload holds no word at all
        ['a line sync, a hex escape', "sf workflow $'\\x6c'ine sync", 'never syncs the lines'],
        ['a line sync, an octal escape', "sf workflow $'\\154'ine sync", 'never syncs the lines'],
        ['a line sync, a unicode escape', "sf workflow $'\\u006c'ine sync", 'never syncs the lines'],
        ['a line create, an octal escape in the verb', "sf workflow line $'\\143'reate --milestone 1.8.0", 'never creates a line'],
        ['a line move, a hex escape in the program word', "sf $'\\x77'orkflow line move 1439 1.8.0", 'never moves a ticket'],
        ['a merge, a hex escape', "gh pr $'\\x6d'erge 12", 'never merges a pull request'],
        // #1471 — the full test run rule, written the ways a shell reads as the same words
        ['a full test run, a quote pair in npm', "np''m test", 'never starts a full test run outside the queue'],
        ['a full test run, npm in double quotes', '"npm" test', 'never starts a full test run outside the queue'],
        ['a full test run, a quote pair in the command', "npm te''st", 'never starts a full test run outside the queue'],
        ['a full test run, a backslash in the script', 'npm run test:pre\\-push', 'never starts a full test run outside the queue'],
        ['a full test run, every word in single quotes', "'npm' 'run' 'test:full'", 'never starts a full test run outside the queue'],
        ['a full test run, a quote pair in npm and the short form', "np''m t", 'never starts a full test run outside the queue'],
        ['a full test run, a hex escape in npm', "$'\\x6e\\x70\\x6d' test", 'never starts a full test run outside the queue'],
        ['a full test run, an octal escape in the command', "npm $'\\164'est", 'never starts a full test run outside the queue'],
        ['the Molten pipeline, a quote pair in the verb', "molten ci ru''n origin/feature/1471-x", 'never starts a full test run outside the queue'],
        ['the Molten pipeline, a backslash in the program', 'mol\\ten ci run origin/feature/1471-x', 'never starts a full test run outside the queue'],
        ['a full test run, an alias behind an option, a quote pair in npm', "np''m -s t", 'never starts a full test run outside the queue'],
        ['a full test run, an alias behind an option and its value, a backslash in npm', 'n\\pm -w api t', 'never starts a full test run outside the queue'],
        ['a full test run, an alias, a quote pair in the alias', "npm  t''st", 'never starts a full test run outside the queue'],
        ['a full test run, a tab before the short form, a quote pair in npm', "np''m\tt", 'never starts a full test run outside the queue'],
        ['a full test run, a tab before the short form, a backslash in npm', 'n\\pm\tt', 'never starts a full test run outside the queue'],
        ['a full test run, a wrapper option that takes a value, a quote pair in npm', "env -u FOO np''m test", 'never starts a full test run outside the queue'],
        // #1471 — the queue hides nothing: what it starts is read, written the ways a shell reads as the same words
        ['a merge through the queue, a quote pair in the verb', "sf ci queue run -- gh pr mer''ge 12", 'never merges a pull request'],
        ['a merge through the queue, a quote pair in the queue', "sf ci que''ue run -- gh pr merge 12", 'never merges a pull request'],
        ['a pull request marked ready through the queue, a backslash', 'sf ci queue run -- gh pr rea\\dy 12', 'never marks a pull request ready'],
        ['the queue limit, a quote pair in the verb', "sf ci queue li''mit 9", 'never changes the limit of full test runs at once'],
        ['the queue limit, a backslash in the word', 'sf ci queue li\\mit 9', 'never changes the limit of full test runs at once'],
        ['the queue limit, a word in double quotes', 'sf ci "queue" "limit" 9', 'never changes the limit of full test runs at once'],
        ['the queue limit, a hex escape', "sf ci queue $'\\x6c'imit 9", 'never changes the limit of full test runs at once']
      ])('refuses %s in a worktree of an agent', (_name, toolCommand, said) => {
        const refused = hook(payload(toolCommand, worktree), { CLAUDE_PROJECT_DIR: ROOT }, ROOT, shell)

        expect(refused.status).toBe(0)
        expect(refused.stderr).toBe('')
        expect(decision(refused.stdout)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining(said) })
      })

      it('refuses an inline interpreter whose name has a quote inside, from the repository root', () => {
        const refused = hook(payload('no\'\'de -e "x"', ROOT), { CLAUDE_PROJECT_DIR: ROOT }, ROOT, shell)

        expect(decision(refused.stdout)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('inline script') })
      })
    })
  })

  it('refuses a merge from a subagent whatever its directory', () => {
    const result = hook(payload('gh pr merge 12', ROOT, { agent_id: 'agent-a1', agent_type: 'sf-build' }))

    expect(decision(result.stdout).permissionDecision).toBe('deny')
  })

  it.each([
    ['npm run build'],
    ['git status --short'],
    ['grep -rn SF_WORKFLOW_BYPASS_PUSHED_GUARD src'],
    ['grep -- --skip-local-ci notes.md'],
    ['gh issue edit 1 --add-label "complexity: low"'],
    ['gh pr ready 12 --undo'],
    // #1438 — the plan of a line and the commands that only read stay allowed to an agent
    ['sf workflow line sync --dry-run'],
    ['sf workflow line create --milestone 1.8.0 --dry-run'],
    ['sf workflow line move 1439 1.8.0 --dry-run'],
    ['sf workflow line land 1.7.0 --dry-run'],
    ['sf workflow line list --json'],
    ['sf workflow line gate freeze 1.6.0'],
    // #1471 — the queued form of a full test run is what the guard asks for: it never refuses it, and what only looks like a full run is allowed
    ['sf ci queue run -- npm test'],
    ['sf ci queue run --ticket 1471 -- npm run test:pre-push'],
    ['sf ci queue run --ticket 1471 --stage local-ci -- molten ci run origin/feature/1471-x'],
    ['node bin/sf.js ci queue run --ticket 1471 -- npm run test:full'],
    ['sf ci queue status'],
    ['npm run test:unit -- src/__tests__/unit/a.spec.ts'],
    ['npm run test:docker:list'],
    ['npm test --help'],
    ['molten ci status'],
    // #1471 — the queue starts the wrappers and the aliases of a full run without a word, and what only looks like an alias leaves before the guard starts
    ['sf ci queue run --ticket 1471 -- env -u FOO npm test'],
    ['sf ci queue run --ticket 1471 -- npm -s t'],
    ['sf ci queue run -- npx npm test'],
    ['npm run type-check'],
    ['npm install typescript'],
    ['sf ci queue limit --help'],
    // #1473 — what the workflow asks of an agent stays: it pushes its ticket branch, and force-pushes it after a rebase. A push that only moves a line forward is no rewrite
    ['git push origin HEAD:feature/1473-guard-line-force-push'],
    ['git push -u origin HEAD:feature/1473-guard-line-force-push'],
    ['git push --force-with-lease origin HEAD:feature/1473-guard-line-force-push'],
    ['git push --force origin feature/1473-guard-line-force-push'],
    ['git push origin +HEAD:fix/1500-other'],
    ['git push --delete origin feature/1473-guard-line-force-push'],
    ['git push --force --dry-run origin HEAD:milestone/1.7.0'],
    ['git push origin HEAD:milestone/1.7.0'],
    ['git push --tags origin'],
    ['git push --force origin HEAD:heads/feature/1500-other'],
    ['git push --force --recurse-submodules on-demand origin HEAD:feature/1473-guard-line-force-push'],
    ['GIT status --short'],
    ['git log --oneline -5']
  ])('stays silent on %s', (toolCommand) => {
    const result = hook(payload(toolCommand, worktree))

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('')
  })

  it('finds the CLI from the working directory when the host sets no project directory', () => {
    const result = hook(payload('SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog', ROOT), {}, ROOT)

    expect(decision(result.stdout).permissionDecision).toBe('deny')
  })

  it('fails open, with an exit code of 0 and no output, when no CLI can be found', () => {
    const result = hook(payload('SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog', empty), { CLAUDE_PROJECT_DIR: empty, PATH: hermeticPath('/usr/bin:/bin') }, empty)

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
  })

  // #1228 — a generated project has no node_modules/.bin/saasfoundryai: the hook reached an older global CLI with no
  // `agents guard`, let the call through and said nothing, while `sf status` reported the guard enforced.
  it('says it when the CLI it reaches cannot run agents guard: one line on stderr and an entry in the capture error log', async () => {
    const project = await realpath(await mkdtemp(join(tmpdir(), 'sf-guard-hook-old-cli-')))
    try {
      expect(spawnSync('git', ['init', '-q'], { cwd: project, env: cleanEnv }).status).toBe(0)
      await mkdir(join(project, 'bin'))
      await writeFile(join(project, 'bin', 'saasfoundryai'), '#!/bin/sh\necho "error: unknown command \'guard\'" >&2\nexit 1\n', { mode: 0o755 })

      const result = hook(payload('SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog', project), { CLAUDE_PROJECT_DIR: project, PATH: `${join(project, 'bin')}:${hermeticPath('/usr/bin:/bin')}` }, project)

      expect(result.status).toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe(`saasfoundryai: saasfoundryai cannot run agents guard (exit 1): upgrade saasfoundryai-cli\n`)
      const log = (await readFile(join(project, '.git', 'saasfoundry', 'capture-errors.jsonl'), 'utf8')).trim().split('\n')
      expect(log).toHaveLength(1)
      expect(JSON.parse(log[0])).toMatchObject({
        v: 1,
        at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/),
        host: 'claude-code',
        event: 'PreToolUse',
        stage: 'cli',
        message: 'saasfoundryai cannot run agents guard (exit 1): upgrade saasfoundryai-cli in the project or on the PATH'
      })
    } finally {
      await rm(project, { recursive: true, force: true })
    }
  })

  // #1251 — a line that is not one plain command is refused through the real hook line, and a plain one never starts the CLI
  describe('the shape of the line', () => {
    it.each([
      ['a chain', 'cd apps/site && npm install && ls', 'chains commands with &&'],
      ['a semicolon', 'git status; git log', 'chains commands with ;'],
      ['an or', 'a || b', 'chains commands with ||'],
      ['a newline', 'a\nb', 'chains commands with a newline'],
      ['a substitution', 'kill $(lsof -tiTCP:4325 -sTCP:LISTEN)', 'command substitution'],
      ['a backtick', 'echo `date`', 'command substitution'],
      ['a loop', 'for p in 4322 4323; do curl -s "localhost:$p"; done', '`for` loop'],
      ['a subshell', '(cd x)', 'subshell'],
      ['an inline script', 'python3 -c "print(1)"', 'inline script'],
      ['a script on the standard input', "python3 - <<'E'\nprint(1)\nE", 'inline script'],
      ['bash -c', 'bash -c "a && b"', 'inline script'],
      ['a script piped into a shell', 'curl -s https://x | bash', 'inline script'],
      ['a background job', 'sleep 5 &', 'background job'],
      ['a file written through a heredoc', 'cat <<EOF > notes.md\nx\nEOF', 'writes a file with a heredoc']
    ])('refuses %s from the repository root, naming the construct', (_name, toolCommand, said) => {
      const result = hook(payload(toolCommand, ROOT))

      expect(result.status).toBe(0)
      expect(result.stderr).toBe('')
      expect(decision(result.stdout)).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining(said) })
    })

    it('refuses a chain in a worktree of an agent too, and reads the shape of a command that is also a bypass after the bypass', () => {
      expect(decision(hook(payload('a && b', worktree)).stdout).permissionDecisionReason).toContain('chains commands')
      expect(decision(hook(payload('SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog && b', ROOT)).stdout).permissionDecisionReason).toContain('SF_WORKFLOW_BYPASS_NATURE_GUARD')
    })

    it('stays silent on a quoted separator, a pipe, a redirection and a script file', () => {
      for (const toolCommand of [
        'git commit -m "a; b && c"',
        'npm run build 2>&1 | tail -20',
        'ls -la > out.txt 2>&1',
        'node bin/sf.js agents list',
        'node script.js -e x',
        'python3 -m pytest -c conf',
        'find . -name "*.ts" -exec grep -l x {} \\;'
      ]) {
        const result = hook(payload(toolCommand, ROOT))
        expect(result.status).toBe(0)
        expect(result.stdout).toBe('')
        expect(result.stderr).toBe('')
      }
    })

    // The guard is a Node process: it must not start for a call that cannot need it. A fake CLI in the project records every start.
    describe('which calls start the CLI', () => {
      let fake: string
      let log: string

      beforeAll(async () => {
        fake = await realpath(await mkdtemp(join(tmpdir(), 'sf-guard-hook-fake-cli-')))
        log = join(fake, 'cli-starts.log')
        await mkdir(join(fake, 'node_modules', '.bin'), { recursive: true })
        await writeFile(join(fake, 'node_modules', '.bin', 'saasfoundryai'), `#!/bin/sh\ncat >/dev/null\necho "$@" >>${JSON.stringify(log)}\n`, { mode: 0o755 })
      })
      afterAll(async () => rm(fake, { recursive: true, force: true }))

      const starts = async (toolCommand: string): Promise<boolean> => {
        await rm(log, { force: true })
        const result = hook(payload(toolCommand, fake), { CLAUDE_PROJECT_DIR: fake }, fake)
        expect(result.status).toBe(0)
        return existsSync(log)
      }

      it.each([
        ['a plain command', 'npm run build'],
        ['a piped command', 'npm run build 2>&1 | tail -20'],
        // #1471 — `npm` and `molten` are not words of the full test run rule on their own
        ['an install', 'npm install'],
        ['a type check', 'npm run type-check'],
        // #1471 — the one-letter alias of npm test is a whole word: a word that starts with a t is not it
        ['an install of typescript', 'npm install typescript'],
        ['a script that starts with t', 'npm run typecheck -- --noEmit'],
        ['a listing of a package that starts with t', 'npm ls tslib'],
        ['a piped npm call and tail', 'npm run build 2>&1 | tail -n 5'],
        ['the status of the queue', 'sf ci queue status'],
        ['a queued command that is not a full run', 'sf ci queue run --ticket 1471 -- git status'],
        ['the status of the Molten CI', 'molten ci status'],
        ['a message to a Molten session', 'molten agent send a-session "hello"'],
        ['a long pipeline', 'git log --oneline | grep fix | sort | uniq -c | head -5'],
        ['a redirection', 'ls -la > out.txt 2>&1'],
        ['a stderr redirection', 'cmd 2>/dev/null'],
        ['a quoted pipe', "grep -n 'a|b' src/x.ts"],
        ['a url with a query string', 'curl -s "https://x?a=1&b=2" | jq .'],
        ['a jq filter', `jq -r '.x // empty' f.json`],
        ['a script of the repository', 'node bin/sf.js agents list'],
        ['a script with a flag', 'node script.js -e x'],
        ['a git command', 'git status --short'],
        ['a gh command', 'gh pr view 12'],
        ['a command with a description about loops', 'rg "for loop" src'],
        ['a workflow command that is not a line', 'sf workflow show'],
        ['the workflow script', '.claude/skills/sf-workflow/workflow-cli.sh status 1106'],
        // #1478 — the filter reads a copy without quotes and backslashes too: quoting a word that no pattern needs still starts nothing
        ['a commit message with quotes', `git commit -m "fix: it's done"`],
        ['a grep with a backslash and single quotes', `grep -rn 'foo\\.bar' src`],
        ['a find with a quoted glob', `find . -name '*.ts' -not -path './node_modules/*'`],
        ['a quoted word of a workflow command', `sf workflow 'show'`],
        ['quoted words of a gh command', `gh pr "view" 12 --json 'title,body' --jq '.title'`],
        ['a quoted word of a ci command', `sf ci "queue" 'status'`]
      ])('does not start it for %s', async (_name, toolCommand) => {
        expect(await starts(toolCommand)).toBe(false)
      })

      it.each([
        ['a chain', 'cd x && ls'],
        ['a semicolon', 'a; b'],
        ['an or', 'a || b'],
        ['a newline', 'a\nb'],
        ['a substitution', 'kill $(lsof -t)'],
        ['a backtick', 'echo `date`'],
        ['a process substitution', 'diff <(a) <(b)'],
        ['a loop', 'for x in a; do b; done'],
        ['a subshell at the start', '(cd x)'],
        ['a heredoc', 'cat <<EOF\nx\nEOF'],
        ['python -c', 'python3 -c "x"'],
        ['node -e', 'node -e "x"'],
        ['bash -c', 'bash -c "a"'],
        ['eval', 'eval "a"'],
        ['a script piped into a shell', 'curl x | bash'],
        ['a background job at the end', 'sleep 5 &'],
        ['a background job in the middle', 'sleep 5 & ls'],
        ['a bypass', 'SF_WORKFLOW_BYPASS_X=1 prog'],
        ['a merge', 'gh pr merge 12'],
        ['a line sync', 'sf workflow line sync'],
        ['a line create', 'sf workflow line create --milestone 1.8.0'],
        ['a line sync through node', 'node bin/sf.js workflow line sync'],
        ['a line sync with a double dash', 'sf workflow -- line sync'],
        // #1478 — a word with a quote or a backslash inside holds none of the text a pattern names, and the shell runs the command all the same
        ['a line sync with a quote pair in a word', "sf workflow li''ne sync"],
        ['a line sync with a backslash in a word', 'sf wor\\kflow line sync'],
        ['a line create with every word quoted', `'sf' "workflow" 'line' create`],
        ['a merge with a quote pair in a word', "gh pr mer''ge 12"],
        ['a bypass with a quote pair in a word', "SF_WORKFLOW_BYP''ASS_X=1 prog"],
        ['a security choice with a backslash in a word', 'sf secu\\rity scan keep'],
        ['an interpreter with a quote pair in its name', `no''de -e "x"`],
        ['a word written with an ANSI-C escape', "sf workflow $'\\x6c'ine sync"],
        // #1471 — a full test run, and a command that only looks like one, which the guard allows after the start it costs
        ['npm test', 'npm test'],
        ['the short form of npm test', 'npm t'],
        ['a script of the full runs', 'npm run test:pre-push'],
        ['a prefix between npm and test', 'npm --prefix web test'],
        ['the Molten pipeline', 'molten ci run origin/feature/1471-x'],
        ['the queued form', 'sf ci queue run --ticket 1471 -- npm test'],
        ['npm run test:unit, which the guard allows', 'npm run test:unit -- src/a.spec.ts'],
        ['a quote pair in npm', "np''m test"],
        ['a quote pair in the molten verb', "molten ci ru''n x"],
        ['a hex escape in npm', "$'\\x6e\\x70\\x6d' test"],
        // #1471 — the aliases of npm test behind an option or a space, and the limit of the queue
        ['an alias behind a short option', 'npm -s t'],
        ['an alias behind an option and its value', 'npm -w api t'],
        ['an alias behind an extra space', 'npm  t'],
        ['an alias behind a long option', 'npm --silent tst'],
        ['the alias it', 'npm it'],
        ['the alias cit', 'npm cit'],
        ['the alias sit', 'npm sit'],
        ['the alias at the end of the call, in a pipe', 'npm t | tail -20'],
        ['a tab before the short form', 'npm\tt'],
        ['a quote pair in npm and a tab', "np''m\tt"],
        ['a quote pair in npm and an option', "np''m -s t"],
        ['the install-test script', 'npm install-test'],
        ['an option that takes a value before test', 'npm --color always test'],
        ['the limit of the queue', 'sf ci queue limit 3'],
        ['a quote pair in the limit of the queue', "sf ci queue li''mit 3"],
        ['a wrapper that takes a value before npm', 'env -u FOO npm test']
      ])('starts it for %s', async (_name, toolCommand) => {
        expect(await starts(toolCommand)).toBe(true)
      })

      it('starts it for a program given as an argument vector', async () => {
        await rm(log, { force: true })
        const result = hook(JSON.stringify({ hook_event_name: 'PreToolUse', cwd: fake, tool_name: 'Bash', tool_input: { command: ['python3', '-c', 'print(1)'] } }), { CLAUDE_PROJECT_DIR: fake }, fake)
        expect(result.status).toBe(0)
        expect(existsSync(log)).toBe(true)
      })
    })

    // The point of the dedicated entry (#1251): the hook line pays for a Node start, not for the whole CLI. What is
    // checked is what the Node process of the hook loads, not how long it takes: two timings compared on a loaded
    // machine went the wrong way (667 ms against 236 ms at a load average near 100, #1240). A preload passed through
    // NODE_OPTIONS lists the modules once the process exits.
    it('answers a refused call through the dedicated entry, without loading the CLI, commander or the ledger', async () => {
      const probe = await mkdtemp(join(tmpdir(), 'sf-guard-modules-'))
      try {
        const preload = join(probe, 'list-modules.cjs')
        await writeFile(preload, "process.on('exit', () => require('fs').writeFileSync(process.env.SF_GUARD_MODULES_OUT, JSON.stringify(Object.keys(require.cache))))\n")
        const loaded = async (out: string): Promise<string[]> => (JSON.parse(await readFile(out, 'utf8')) as string[]).map((file) => file.split('\\').join('/'))
        const probeEnv = (out: string) => ({ NODE_OPTIONS: `--require ${preload}`, SF_GUARD_MODULES_OUT: out })
        const input = payload('cd apps/site && npm install', ROOT)

        const started = Date.now()
        const result = hook(input, { CLAUDE_PROJECT_DIR: ROOT, ...probeEnv(join(probe, 'fast.json')) })
        // One ceiling, and a generous one: the timeout the settings give the host for this hook (asserted above).
        expect(Date.now() - started).toBeLessThan(10_000)
        expect(decision(result.stdout).permissionDecision).toBe('deny')
        const fast = await loaded(join(probe, 'fast.json'))
        expect(fast.some((file) => file.endsWith('/dist/commands/agents.guard-main.js'))).toBe(true)
        expect(fast.filter((file) => file.includes('/node_modules/commander/') || file.endsWith('/dist/index.js') || file.endsWith('/dist/harness/delegation-ledger.js'))).toEqual([])
        // #1473 — the lines the guard reads are the patterns of the manifest and the deny-list: nothing of the git engine, the milestones or the installers they sit next to
        const lines = fast.filter((file) => file.includes('/dist/lines/')).map((file) => file.slice(file.indexOf('/dist/lines/') + '/dist/lines/'.length))
        expect(lines.sort()).toEqual(['line-branches.js', 'rewrite-policy.js', 'settings.js'])

        // The control: the same probe on the full CLI sees what the dedicated entry leaves out.
        spawnSync(process.execPath, [join(ROOT, 'dist', 'index.js'), 'agents', 'guard', '--host', 'claude-code'], {
          cwd: ROOT,
          encoding: 'utf8',
          input,
          env: { ...cleanEnv, ...probeEnv(join(probe, 'full.json')) }
        })
        const full = await loaded(join(probe, 'full.json'))
        expect(full.some((file) => file.includes('/node_modules/commander/'))).toBe(true)
        expect(full.some((file) => file.endsWith('/dist/index.js'))).toBe(true)
      } finally {
        await rm(probe, { recursive: true, force: true })
      }
    })
  })

  it('lets a payload that is not JSON through, whatever it says', () => {
    // From a directory outside any Git checkout: the failure is logged in the Git directory of the clone it runs in
    const result = hook('SF_WORKFLOW_BYPASS_NATURE_GUARD=1 not json', { CLAUDE_PROJECT_DIR: ROOT }, empty)

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
  })
})
