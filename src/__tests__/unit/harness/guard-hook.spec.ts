import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'

import { CODEX_HOOKS_PATH } from '../../../harness/delegation-hooks'
import { HARNESS_HOOKS, HARNESS_SUPERSEDED_HOOKS, renderHarnessSettings } from '../../../harness/harness-settings'
import {
  CLAUDE_GUARD_COMMAND,
  CLAUDE_GUARD_HOOKS,
  CODEX_GUARD_COMMAND,
  guardCommand,
  guardStanding,
  guardState,
  isHarnessGuardCommand,
  isLegacyGuardCommand,
  resolveGuardCli,
  V1_2_0_GUARD_COMMANDS,
  V1_3_0_GUARD_COMMANDS,
  V1_4_0_GUARD_COMMANDS,
  V1_5_0_GUARD_COMMANDS,
  withCodexGuard
} from '../../../harness/guard-hook'
import { evaluateToolCall, type GuardRule, MAX_COMMAND_BYTES } from '../../../harness/tool-call-guard'
import { lineBranchReaderFor } from '../../../lines/line-branches'
import { spawnSync } from '../../helpers/bounded-child'
import { ALLOWED_PUSHES, LINE_MANIFEST, OWN_BRANCH, REFUSED_PUSHES } from '../../helpers/line-rewrite-pushes'

// #1106 — the PreToolUse hook that refuses an agent's own bypass of a guard: the line the host runs, how it is
// added to a Codex hooks file, and how `sf status` reads its state.

// #1478 — the filter of the hook line is a function that matches a text against the patterns, called on the payload and on a copy of it without
// its quotes and backslashes: `FILTER_FUNCTION` opens it, `FILTER_CALLS` closes it and makes the two calls.
const FILTER_FUNCTION = 'm() { case "$1" in '
const FILTER_CALLS = `) return 0;; esac; return 1; }; [ \${#p} -gt 8000 ] || m "$p" || m "$(printf %s "$p" | LC_ALL=C tr -d '\\047\\042\\134')" || exit 0`

/** The pattern of ANSI-C quoting (`$'`), which the filter learned in #1478: the `$` and the `'` are escaped, the other patterns are single-quoted. */
const ANSI_C_PATTERN = "*\\$\\'*"

/**
 * The patterns of the full test run rule and of the queue limit rule (#1471), which come last in the filter: v1.5.0 and the releases before it had none.
 * `npm` then `test`; `npm` then an alias of `npm test` after a space (`tst`, `it`, `cit`, `sit`); a tab (`\t` in the JSON) alone; `molten` then `run`; `npm`
 * then the alias `t` as a whole word (a space before it, a character that is not of a word after it); `queue` then `limit`.
 */
const FULL_RUN_FILTER = "|*'npm'*'test'*|*'npm'*' tst'*|*'npm'*' it'*|*'npm'*' cit'*|*'npm'*' sit'*|*'\\t'*|*'molten'*'run'*|*'npm'*' t'[!A-Za-z0-9_:.-]*|*'queue'*'limit'*"

/**
 * The pattern of the line rewrite rule (#1473), which comes last in the filter, after the full test run and the queue limit: `git` in any case, then `push`. A file
 * system that does not tell `git` from `GIT` runs both (`GIT push` is a push on a Mac), so the program is matched as the nature label is. v1.5.0 and the releases
 * before it had none.
 */
const LINE_REWRITE_FILTER = "|*[Gg][Ii][Tt]*'push'*"

/** The pairs of the spike decision rule (#1530, #1531, #1588), which come last in the filter: the workflow script, then `decide`, `revive` or `convert`. v1.5.0 and the releases before it had none. */
const SPIKE_DECISION_FILTER = "|*'workflow-cli'*'decide'*|*'workflow-cli'*'revive'*|*'workflow-cli'*'convert'*"

/** The patterns of the Jira project rule (#1581), which come last in the filter: the option, then `workflow` and `use`. v1.5.0 and the releases before it had none. */
const JIRA_PROJECT_FILTER = "|*'create-project'*|*'workflow'*'use'[!A-Za-z0-9_:.-]*"

/** The pair the branch of #1473 first wrote, in lower case only: a line of an unreleased build, which a refresh replaces where it stands. */
const LINE_REWRITE_PAIR_FILTER = "|*'git'*'push'*"

/**
 * The patterns of the routing marker of a ticket creation (#1543) and of the marker of a sync (#1578), right after the bypass variables: v1.5.0 and the releases before it
 * had none.
 */
const ROUTING_MARKER_FILTER = '|*SF_WORKFLOW_ROUTED*|*SF_WORKFLOW_SYNC_MOVE*'

/** A command with the filter the releases up to v1.5.0 had (one `case` on the payload, no ANSI-C pattern, no routing marker), to compare it with the line a release shipped. */
const withTheFilterOfV150 = (command: string): string =>
  command.replace(FILTER_FUNCTION, 'case "$p" in ').replace(FILTER_CALLS, ') ;; *) exit 0;; esac').replace(`|${ANSI_C_PATTERN}`, '').replace(ROUTING_MARKER_FILTER, '')

describe('guardCommand', () => {
  it('is one line for each host, and only the host differs', () => {
    expect(CLAUDE_GUARD_COMMAND).toContain('agents guard --host claude-code')
    expect(CODEX_GUARD_COMMAND).toContain('agents guard --host codex')
    expect(CLAUDE_GUARD_COMMAND.replaceAll('claude-code', '@')).toBe(CODEX_GUARD_COMMAND.replaceAll('codex', '@'))
    expect(guardCommand('codex')).toBe(CODEX_GUARD_COMMAND)
    expect(CLAUDE_GUARD_COMMAND).not.toContain('\n')
  })

  it('leaves before Node starts unless the payload mentions what a refused call needs', () => {
    expect(CLAUDE_GUARD_COMMAND.startsWith(`p=$(cat); ${FILTER_FUNCTION}`)).toBe(true)
    for (const word of ['SF_WORKFLOW_BYPASS_', 'SF_WORKFLOW_ROUTED', 'SF_WORKFLOW_SYNC_MOVE', 'skip-local-ci', 'delegation', 'ready', 'merge', 'addLabels'])
      expect(CLAUDE_GUARD_COMMAND).toContain(`*${word}*`)
    // the nature label is matched whatever its case
    expect(CLAUDE_GUARD_COMMAND).toContain('*[Nn][Aa][Tt][Uu][Rr][Ee]*')
    expect(CLAUDE_GUARD_COMMAND).toContain(`${FILTER_CALLS}; d=`)
  })

  // #1332 — a plain `git checkout <branch>` or `git stash` holds none of the characters above: the filter names them
  it('lets through a payload that mentions a branch switch or a stash, for the primary checkout rule', () => {
    for (const word of ['checkout', 'switch', 'stash']) expect(CLAUDE_GUARD_COMMAND).toContain(`*${word}*`)
  })

  // #1387 — `sf security scan keep` holds none of the words above: the filter names the pairs the dependency scan choice rule needs
  it('lets through a payload that mentions a security scan or a security declare, for the dependency scan choice rule', () => {
    expect(CLAUDE_GUARD_COMMAND).toContain("*'security'*'scan'*")
    expect(CLAUDE_GUARD_COMMAND).toContain("*'security'*'declare'*")
    // a plain `sf security status` stays out: reading the declaration pays for no process
    expect(CLAUDE_GUARD_COMMAND).not.toContain("*'security'*'status'*")
    expect(CLAUDE_GUARD_COMMAND).not.toContain('*security*')
  })

  // #1251 — a line that is not one plain command has to reach the guard: the filter lets through a superset of the
  // characters and interpreter flags it needs, on the raw JSON of the payload, and still stops a plain call
  it('lets through what a line that is not one plain command needs, quoted so that the shell reads it as text', () => {
    for (const literal of [';', '&&', '||', '$(', '`', '<<', '<(', '>(', '\\n', '& ', '&"', '":"(', '","-', 'node -', 'python', ' -', 'sh -', 'eval ', 'deno eval', '| bash', '| python']) {
      expect(CLAUDE_GUARD_COMMAND).toContain(`'${literal}'`)
    }
    // a JSON newline is the two characters `\n`, matched as such
    expect(CLAUDE_GUARD_COMMAND).toContain("*'\\n'*")
    // a pair of pieces is two quoted texts around a `*`
    expect(CLAUDE_GUARD_COMMAND).toContain("*'python'*' -'*")
    // no keyword is matched: the description of a call is prose ("for", "if"), and a loop needs a `;` or a newline anyway
    for (const keyword of ['for', 'while', 'until', 'if', 'case', 'select', 'function']) expect(CLAUDE_GUARD_COMMAND).not.toContain(`*'${keyword}'*`)
  })

  // #1478 — `$'\x6c'ine` is `line` to bash and zsh: neither the payload nor its copy without quotes holds the word, so the filter names `$'` itself
  it('lets through a payload with ANSI-C quoting, whose escapes the shell decodes, with the quote of its pattern escaped', () => {
    expect(CLAUDE_GUARD_COMMAND).toContain(`|${ANSI_C_PATTERN}|`)
    expect(CODEX_GUARD_COMMAND).toContain(`|${ANSI_C_PATTERN}|`)
  })

  it('keeps the filter ahead of everything else: nothing runs before the case, and the case is one alternation', () => {
    const filter = CLAUDE_GUARD_COMMAND.slice(0, CLAUDE_GUARD_COMMAND.indexOf(FILTER_CALLS) + FILTER_CALLS.length)
    expect(filter.startsWith(`p=$(cat); ${FILTER_FUNCTION}`)).toBe(true)
    expect(filter.split('esac')).toHaveLength(2)
    expect(CLAUDE_GUARD_COMMAND.indexOf('node "$d/bin/sf.js"')).toBeGreaterThan(filter.length)
    expect(CLAUDE_GUARD_COMMAND.indexOf('d="${CLAUDE_PROJECT_DIR:-.}"')).toBeGreaterThan(filter.length)
  })

  // #1478 — a shell drops the quotes and the backslashes of a word, a literal pattern does not: the filter matches the payload, then a copy
  // without them, in plain POSIX sh (one `tr` with octal escapes, nothing that only bash or zsh has)
  it('matches the payload, then a copy of it without its quotes and backslashes, with what every POSIX sh has', () => {
    expect(CLAUDE_GUARD_COMMAND).toContain(`m "$p" || m "$(printf %s "$p" | LC_ALL=C tr -d '\\047\\042\\134')" || exit 0;`)
    // the machinery around the patterns: no `${p//x/}`, `[[ ]]`, here-string, `local` or `function`
    const machinery = CLAUDE_GUARD_COMMAND.slice(CLAUDE_GUARD_COMMAND.indexOf(') return 0;; esac'), CLAUDE_GUARD_COMMAND.indexOf(FILTER_CALLS) + FILTER_CALLS.length)
    for (const bashOnly of ['${p//', '${p/', '[[ ', '<<<', 'local ', 'function ']) expect(machinery).not.toContain(bashOnly)
  })

  it('runs the CLI the project resolves, never a bare sf, and always exits 0', () => {
    expect(CLAUDE_GUARD_COMMAND).toContain('"$d/node_modules/.bin/saasfoundryai"')
    expect(CLAUDE_GUARD_COMMAND).toContain('node "$d/bin/sf.js"')
    expect(CLAUDE_GUARD_COMMAND).toContain('[ -f "$d/dist/index.js" ]')
    expect(CLAUDE_GUARD_COMMAND).toContain('command -v saasfoundryai')
    expect(CLAUDE_GUARD_COMMAND).not.toMatch(/(^|[;&|{]\s*)sf\s/)
    expect(CLAUDE_GUARD_COMMAND.endsWith('; exit 0')).toBe(true)
    expect(CLAUDE_GUARD_COMMAND).toContain('2>/dev/null || note "$*" $?; exit 0; }')
  })

  // #1228 — a CLI that has no `agents guard` (an older global install) used to leave the guard open without a word.
  it('notes a CLI that cannot run the command, in the capture error log, stage cli, for its own host', () => {
    expect(CLAUDE_GUARD_COMMAND).toContain('note() { ')
    expect(CLAUDE_GUARD_COMMAND).toContain('"host":"claude-code","event":"PreToolUse","stage":"cli"')
    expect(CODEX_GUARD_COMMAND).toContain('"host":"codex","event":"PreToolUse","stage":"cli"')
    expect(CLAUDE_GUARD_COMMAND).toContain('saasfoundry/capture-errors.jsonl')
    expect(CLAUDE_GUARD_COMMAND).not.toContain('@HOST@')
  })
})

// #1251 — this repository dogfoods the harness it ships: its own hook files carry the line `guard-hook.ts` builds today,
// exactly once. A line from a build that was never released (#1228) is neither the current one nor a v1.2.0 literal, so a
// refresh would keep it and add the new one: the two copies are replaced by hand, and this pins them.
describe("this repository's own guard hooks", () => {
  const ROOT = join(__dirname, '../../../..')
  const guardCommands = async (file: string): Promise<string[]> => {
    const config = JSON.parse(await readFile(join(ROOT, file), 'utf8')) as { hooks?: { PreToolUse?: { hooks: { command: string }[] }[] } }
    return (config.hooks?.PreToolUse ?? []).flatMap((group) => group.hooks.map((hook) => hook.command)).filter((command) => command.includes('agents guard'))
  }

  it('is the line of today for Claude Code, in .claude/settings.json, once', async () => {
    expect(await guardCommands('.claude/settings.json')).toEqual([CLAUDE_GUARD_COMMAND])
  })

  it('is the line of today for Codex, in .codex/hooks.json, once', async () => {
    expect(await guardCommands('.codex/hooks.json')).toEqual([CODEX_GUARD_COMMAND])
  })
})

describe('the guard commands v1.2.0 shipped', () => {
  const V120 = join(__dirname, '../../fixtures/harness/v1.2.0')
  const commands = (config: { hooks: Record<string, { hooks: { command: string }[] }[]> }, event: string) => config.hooks[event].flatMap((group) => group.hooks.map((hook) => hook.command))

  it('are the golden bytes of the tag, and are not today command', async () => {
    const claude = JSON.parse(await readFile(join(V120, 'claude-settings.json'), 'utf8'))
    const codex = JSON.parse(await readFile(join(V120, 'codex-hooks.json'), 'utf8'))
    expect(commands(claude, 'PreToolUse')).toEqual([V1_2_0_GUARD_COMMANDS[0]])
    expect(commands(codex, 'PreToolUse')).toEqual([V1_2_0_GUARD_COMMANDS[1]])
    expect(V1_2_0_GUARD_COMMANDS).not.toContain(CLAUDE_GUARD_COMMAND)
    expect(V1_2_0_GUARD_COMMANDS).not.toContain(CODEX_GUARD_COMMAND)
  })

  it('are legacy commands a merge replaces, and a hand-edited copy or today command is not', () => {
    for (const command of V1_2_0_GUARD_COMMANDS) {
      expect(isLegacyGuardCommand(command)).toBe(true)
      expect(HARNESS_SUPERSEDED_HOOKS.supersedes(command)).toBe(true)
      expect(isLegacyGuardCommand(`${command} # mine`)).toBe(false)
    }
    expect(isLegacyGuardCommand(CLAUDE_GUARD_COMMAND)).toBe(false)
    expect(isLegacyGuardCommand(CODEX_GUARD_COMMAND)).toBe(false)
  })

  it('is replaced in a Claude settings file, never kept next to the new one', () => {
    const rendered = renderHarnessSettings(JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: V1_2_0_GUARD_COMMANDS[0], timeout: 10 }] }] } }))
    if ('error' in rendered) throw new Error(rendered.error)
    expect(commands(JSON.parse(rendered.content), 'PreToolUse')).toEqual([CLAUDE_GUARD_COMMAND])
  })

  it('is replaced in a Codex hooks file, which has to be trusted again', () => {
    const result = withCodexGuard(JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: V1_2_0_GUARD_COMMANDS[1], timeout: 10 }] }] } }))
    if ('error' in result) throw new Error(result.error)
    expect(result.added).toBe(true)
    expect(commands(JSON.parse(result.content), 'PreToolUse')).toEqual([CODEX_GUARD_COMMAND])
  })
})

describe('the guard commands v1.3.0 shipped (#1332)', () => {
  const V130 = join(__dirname, '../../fixtures/harness/v1.3.0')
  const commands = (config: { hooks: Record<string, { hooks: { command: string }[] }[]> }, event: string) =>
    config.hooks[event].flatMap((group) => group.hooks.map((hook) => hook.command)).filter((command) => command.includes('agents guard'))

  it('are the golden bytes of the tag, and are not today command', async () => {
    const claude = JSON.parse(await readFile(join(V130, 'claude-settings.json'), 'utf8'))
    const codex = JSON.parse(await readFile(join(V130, 'codex-hooks.json'), 'utf8'))
    expect(commands(claude, 'PreToolUse')).toEqual([V1_3_0_GUARD_COMMANDS[0]])
    expect(commands(codex, 'PreToolUse')).toEqual([V1_3_0_GUARD_COMMANDS[1]])
    expect(V1_3_0_GUARD_COMMANDS).not.toContain(CLAUDE_GUARD_COMMAND)
    expect(V1_3_0_GUARD_COMMANDS).not.toContain(CODEX_GUARD_COMMAND)
  })

  it('are legacy commands a merge replaces, in a Claude settings file and in a Codex hooks file', () => {
    for (const command of V1_3_0_GUARD_COMMANDS) {
      expect(isLegacyGuardCommand(command)).toBe(true)
      expect(HARNESS_SUPERSEDED_HOOKS.supersedes(command)).toBe(true)
    }
    const rendered = renderHarnessSettings(JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: V1_3_0_GUARD_COMMANDS[0], timeout: 10 }] }] } }))
    if ('error' in rendered) throw new Error(rendered.error)
    expect(commands(JSON.parse(rendered.content), 'PreToolUse')).toEqual([CLAUDE_GUARD_COMMAND])
    const result = withCodexGuard(JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: V1_3_0_GUARD_COMMANDS[1], timeout: 10 }] }] } }))
    if ('error' in result) throw new Error(result.error)
    expect(result.added).toBe(true)
    expect(commands(JSON.parse(result.content), 'PreToolUse')).toEqual([CODEX_GUARD_COMMAND])
  })
})

describe('the guard commands v1.4.0 shipped (#1387)', () => {
  const V140 = join(__dirname, '../../fixtures/harness/v1.4.0')
  const commands = (config: { hooks: Record<string, { hooks: { command: string }[] }[]> }, event: string) =>
    config.hooks[event].flatMap((group) => group.hooks.map((hook) => hook.command)).filter((command) => command.includes('agents guard'))

  it('are the golden bytes of the tag, and are not today command', async () => {
    const claude = JSON.parse(await readFile(join(V140, 'claude-settings.json'), 'utf8'))
    const codex = JSON.parse(await readFile(join(V140, 'codex-hooks.json'), 'utf8'))
    expect(commands(claude, 'PreToolUse')).toEqual([V1_4_0_GUARD_COMMANDS[0]])
    expect(commands(codex, 'PreToolUse')).toEqual([V1_4_0_GUARD_COMMANDS[1]])
    expect(V1_4_0_GUARD_COMMANDS).not.toContain(CLAUDE_GUARD_COMMAND)
    expect(V1_4_0_GUARD_COMMANDS).not.toContain(CODEX_GUARD_COMMAND)
  })

  it('are legacy commands a merge replaces, in a Claude settings file and in a Codex hooks file', () => {
    for (const command of V1_4_0_GUARD_COMMANDS) {
      expect(isLegacyGuardCommand(command)).toBe(true)
      expect(HARNESS_SUPERSEDED_HOOKS.supersedes(command)).toBe(true)
      expect(isLegacyGuardCommand(`${command} # mine`)).toBe(false)
    }
    const rendered = renderHarnessSettings(JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: V1_4_0_GUARD_COMMANDS[0], timeout: 10 }] }] } }))
    if ('error' in rendered) throw new Error(rendered.error)
    expect(commands(JSON.parse(rendered.content), 'PreToolUse')).toEqual([CLAUDE_GUARD_COMMAND])
    const result = withCodexGuard(JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: V1_4_0_GUARD_COMMANDS[1], timeout: 10 }] }] } }))
    if ('error' in result) throw new Error(result.error)
    expect(result.added).toBe(true)
    expect(commands(JSON.parse(result.content), 'PreToolUse')).toEqual([CODEX_GUARD_COMMAND])
  })

  it('differs from today command only by the pairs the filter learned, and by what it matches them against (#1478)', () => {
    const today = withTheFilterOfV150(CLAUDE_GUARD_COMMAND).replace(
      "|*'security'*'scan'*|*'security'*'declare'*|*'workflow'*'line'*|*'ci'*'policy'*|*'ci'*'generate'*|*'ci'*'machine'*" +
        FULL_RUN_FILTER +
        LINE_REWRITE_FILTER +
        SPIKE_DECISION_FILTER +
        JIRA_PROJECT_FILTER,
      ''
    )
    expect(today).toBe(V1_4_0_GUARD_COMMANDS[0])
  })
})

describe('the guard commands v1.5.0 shipped (#1438)', () => {
  const V150 = join(__dirname, '../../fixtures/harness/v1.5.0')
  const commands = (config: { hooks: Record<string, { hooks: { command: string }[] }[]> }, event: string) =>
    config.hooks[event].flatMap((group) => group.hooks.map((hook) => hook.command)).filter((command) => command.includes('agents guard'))

  it('are the golden bytes of the tag, and are not today command', async () => {
    const claude = JSON.parse(await readFile(join(V150, 'claude-settings.json'), 'utf8'))
    const codex = JSON.parse(await readFile(join(V150, 'codex-hooks.json'), 'utf8'))
    expect(commands(claude, 'PreToolUse')).toEqual([V1_5_0_GUARD_COMMANDS[0]])
    expect(commands(codex, 'PreToolUse')).toEqual([V1_5_0_GUARD_COMMANDS[1]])
    expect(V1_5_0_GUARD_COMMANDS).not.toContain(CLAUDE_GUARD_COMMAND)
    expect(V1_5_0_GUARD_COMMANDS).not.toContain(CODEX_GUARD_COMMAND)
  })

  it('are legacy commands a merge replaces, in a Claude settings file and in a Codex hooks file', () => {
    for (const command of V1_5_0_GUARD_COMMANDS) {
      expect(isLegacyGuardCommand(command)).toBe(true)
      expect(HARNESS_SUPERSEDED_HOOKS.supersedes(command)).toBe(true)
      expect(isLegacyGuardCommand(`${command} # mine`)).toBe(false)
    }
    const rendered = renderHarnessSettings(JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: V1_5_0_GUARD_COMMANDS[0], timeout: 10 }] }] } }))
    if ('error' in rendered) throw new Error(rendered.error)
    expect(commands(JSON.parse(rendered.content), 'PreToolUse')).toEqual([CLAUDE_GUARD_COMMAND])
    const result = withCodexGuard(JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: V1_5_0_GUARD_COMMANDS[1], timeout: 10 }] }] } }))
    if ('error' in result) throw new Error(result.error)
    expect(result.added).toBe(true)
    expect(commands(JSON.parse(result.content), 'PreToolUse')).toEqual([CODEX_GUARD_COMMAND])
  })

  it('differs from today command only by the pairs the filter learned, and by what it matches the pairs against (#1478)', () => {
    const today = withTheFilterOfV150(CLAUDE_GUARD_COMMAND).replace(
      "|*'workflow'*'line'*|*'ci'*'policy'*|*'ci'*'generate'*|*'ci'*'machine'*" + FULL_RUN_FILTER + LINE_REWRITE_FILTER + SPIKE_DECISION_FILTER + JIRA_PROJECT_FILTER,
      ''
    )
    expect(today).toBe(V1_5_0_GUARD_COMMANDS[0])
  })
})

// #1438 — the filter of the hook line leaves before Node starts unless the payload mentions what a refused call needs. A rule whose words it did not
// list never ran: `sf workflow line sync` was refused by the guard and let through by the line in front of it. This runs the real filter, in a real
// shell, on the payload of every call the guard refuses, so that a rule added without the words it needs fails here and not in a developer's session.
describe('the filter of the hook line lets through every call the guard refuses (#1438)', () => {
  const PRIMARY = '/work/project'
  const WORKTREE = `${PRIMARY}/.claude/worktrees/agent-a1`

  /** The calls each rule refuses, in the forms an agent writes them: a rule with no sample here is a type error, so a new rule brings its own. */
  const REFUSED: Record<Exclude<GuardRule, 'command-too-long'>, string[]> = {
    'bypass-variable': [
      'SF_WORKFLOW_BYPASS_COMPLEXITY_GUARD=1 echo hi',
      'SF_WORKFLOW_BYPASS_PR_MERGED_GUARD=1 SF_WORKFLOW_BYPASS_REASON="hotfix" git status',
      // #1543 — the wrappers a hatch hides behind, and the builtins that set a variable without writing NAME=value
      'script -q /dev/null env SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog',
      'watch -n 5 env SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog',
      'arch -arm64 env SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog',
      'printf -v SF_WORKFLOW_BYPASS_PUSHED_GUARD 1',
      'read -r SF_WORKFLOW_BYPASS_PUSHED_GUARD <<< 1'
    ],
    // #1543 — the marker by which workflow-cli.sh tells the board script that the rules of ticket creation ran: set by hand, it is the same call without them
    'routing-marker': [
      'SF_WORKFLOW_ROUTED=create-ticket .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-ticket task "T"',
      'SF_WORKFLOW_ROUTED=create-subtask bash .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-subtask 1543 "T"',
      'export SF_WORKFLOW_ROUTED=create-epic',
      'env SF_WORKFLOW_ROUTED=create-epic .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-epic "T"',
      'SF_WORKFLOW_ROUTED+=create-ticket .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-ticket task "T"',
      "bash -c 'SF_WORKFLOW_ROUTED=create-ticket .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-ticket task T'",
      'script -q /dev/null env SF_WORKFLOW_ROUTED=create-epic .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-epic "T"',
      'watch -n 5 env SF_WORKFLOW_ROUTED=create-epic .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-epic "T"',
      'arch -arm64 env SF_WORKFLOW_ROUTED=create-epic .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-epic "T"',
      'printf -v SF_WORKFLOW_ROUTED create-ticket',
      'read SF_WORKFLOW_ROUTED <<< create-ticket',
      // #1578 — the same marker for a move, and the one of a sync
      'SF_WORKFLOW_ROUTED=update-status .claude/skills/sf-tool-jira/jira-cli.sh update-status PROJ-12 Done',
      'SF_WORKFLOW_SYNC_MOVE=1 .claude/skills/sf-workflow/workflow-cli.sh update-status 42 Done',
      'export SF_WORKFLOW_SYNC_MOVE=1',
      'read -r SF_WORKFLOW_SYNC_MOVE <<< 0'
    ],
    'skip-local-ci': [
      '.claude/skills/sf-workflow/workflow-cli.sh update-status 42 "Human testing" --skip-local-ci x',
      // #1513 — the pull request commands run through the code-host script, and through the shims the board script keeps
      '.claude/skills/sf-workflow/github-pr-cli.sh local-ci-gate 42 --skip-local-ci x',
      'bash .claude/skills/sf-workflow/github-pr-cli.sh create-pr 42 --skip-local-ci=x',
      '.claude/skills/sf-tool-github-projects/github-projects-cli.sh local-ci-gate 42 --skip-local-ci x'
    ],
    'nature-label': [
      'gh issue edit 1106 --add-label nature:internal',
      'gh issue edit 1106 --add-label NATURE:INTERNAL',
      // #1582 — on Jira; the `curl` form is in the e2e spec, since a backslash inside its quoted body is one the shell keeps
      'acli jira workitem edit --key PROJ-12 --labels nature:internal'
    ],
    'delegation-consent': ['sf agents delegation allow', 'sf agents -- delegation decline', 'npx saasfoundryai agents delegation clear'],
    'security-choice': ['sf security scan keep', 'sf security -- scan replace', 'node bin/sf.js security declare --molten replace'],
    'ci-policy': [
      'sf ci policy set fixed github --yes',
      'sf ci -- policy set fixed local',
      'sf ci policy -- set fixed github',
      'npx saasfoundryai ci policy set fixed github --yes',
      'node bin/sf.js ci policy set fixed github --yes'
    ],
    'ci-generate': ['sf ci generate', 'sf ci generate --json', 'sf ci -- generate', 'npx saasfoundryai ci generate', 'node bin/sf.js ci generate'],
    'ci-machine-analyze': [
      'sf ci machine analyze mac-mini --ssh builder --yes',
      'sf ci -- machine analyze mac-mini --yes',
      'sf ci machine -- analyze mac-mini --yes',
      'npx saasfoundryai ci machine analyze mac-mini --yes',
      'node bin/sf.js ci machine analyze mac-mini --yes'
    ],
    'ci-machine-commit': [
      'sf ci machine commit mac-mini --from-analysis --yes',
      'sf ci -- machine commit mac-mini --yes',
      'sf ci machine -- commit mac-mini --yes',
      'npx saasfoundryai ci machine commit mac-mini --yes',
      'node bin/sf.js ci machine commit mac-mini --yes'
    ],
    'ci-machine-join': [
      'sf ci machine join mac-mini --as runner --yes',
      'sf ci -- machine join mac-mini --as runner --yes',
      'sf ci machine -- join mac-mini --as runner --yes',
      'npx saasfoundryai ci machine join mac-mini --as executor --yes',
      'node bin/sf.js ci machine join mac-mini --as runner --yes'
    ],
    'ci-machine-verify': [
      'sf ci machine verify build-box --ssh builder --yes',
      'sf ci -- machine verify build-box --yes',
      'sf ci machine -- verify build-box --yes',
      'npx saasfoundryai ci machine verify build-box --yes',
      'node bin/sf.js ci machine verify build-box --yes'
    ],
    'ci-machine-remove': [
      'sf ci machine remove build-box --move nightly=local --yes',
      'sf ci -- machine remove build-box --yes',
      'sf ci machine -- remove build-box --yes',
      'npx saasfoundryai ci machine remove build-box --yes',
      'node bin/sf.js ci machine remove build-box --yes'
    ],
    'queue-limit': ['sf ci queue limit 9', 'sf ci -- queue limit default', 'sf ci queue -- limit 4', 'npx saasfoundryai ci queue limit 4', 'node bin/sf.js ci queue limit 4'],
    'full-test-run': [
      'npm test',
      'npm t',
      'npm tst',
      'npm test -- --coverage',
      'npm --prefix web test',
      'npm run test:pre-push',
      'npm run test:full',
      'npm run test:docker:normal',
      'npm run-script test',
      'timeout 3600 npm run test:full',
      'molten ci run origin/feature/1471-x',
      'molten --json ci run origin/feature/1471-x',
      'molten ci -- run origin/feature/1471-x',
      // the aliases of npm test, behind an option or an extra space, and the wrappers whose options take a value
      'npm -s t',
      'npm -w api t',
      'npm  t',
      'npm --silent tst',
      'npm it',
      'npm -s cit',
      'npm sit',
      'npm install-test',
      'npm --color always test',
      'npm\tt',
      'env -u FOO npm test',
      'sudo -u me npm test',
      'timeout -s KILL 600 npm test',
      'xargs -I {} npm test',
      'npx npm test',
      'npm exec -- npm test'
    ],
    'ready-pr': [
      '.claude/skills/sf-workflow/workflow-cli.sh ready-pr 1106',
      'gh pr ready 12',
      // #1513 — the workflow script, the code-host script it routes to, and the shim of the board script that forwards to it: each is a way to mark a pull request ready
      '.claude/skills/sf-workflow/github-pr-cli.sh ready-pr 1106',
      'bash .claude/skills/sf-workflow/github-pr-cli.sh ready-pr 1106 --pr 3',
      '.claude/skills/sf-tool-github-projects/github-projects-cli.sh ready-pr 1106'
    ],
    merge: ['gh pr merge 12 --squash', 'gh api -X PUT repos/o/r/pulls/12/merge'],
    'nature-at-creation': ['.claude/skills/sf-tool-github-projects/github-projects-cli.sh create-ticket task "T" --nature internal'],
    'spike-decision': [
      '.claude/skills/sf-workflow/workflow-cli.sh decide 12 drop --reason "No" --from 2-abc',
      'bash .agents/skills/sf-workflow/workflow-cli.sh decide 12 go --finish',
      '.claude/skills/sf-workflow/workflow-cli.sh "de"cide 12 park --finish',
      '.claude/skills/sf-workflow/workflow-cli.sh spike revive 12 --reason "Yes" --from 3-abc'
    ],
    'jira-project-creation': [
      'sf workflow use solo --create-project --project-key PROJ',
      'node bin/sf.js workflow -- use solo --create-project',
      'script -q /dev/null node bin/sf.js workflow use solo',
      'unbuffer npx saasfoundryai workflow use solo'
    ],
    'spike-conversion': [
      '.claude/skills/sf-workflow/workflow-cli.sh spike convert 12 --reason "Nothing to build"',
      '.claude/skills/sf-workflow/workflow-cli.sh spike "con"vert 12 --reason-file r.md',
      'bash .agents/skills/sf-workflow/workflow-cli.sh spike convert PROJ-12 --reason-file r.md'
    ],
    'line-create': [
      'sf workflow line create --milestone 1.8.0',
      'sf workflow -- line create --milestone 1.8.0',
      'sf workflow line create -- --milestone 1.8.0',
      'npx saasfoundryai workflow line create --stream skylode',
      'node bin/sf.js workflow line create --freeze',
      './node_modules/.bin/saasfoundryai workflow line create --freeze --ticket 1437'
    ],
    'line-sync': [
      'sf workflow line sync',
      'sf workflow line sync --timeout 30',
      'sf workflow -- line sync',
      'sf workflow line -- sync',
      'sf -- workflow line sync',
      'npx saasfoundryai workflow line sync',
      'node bin/sf.js workflow line sync',
      './node_modules/.bin/saasfoundryai workflow line sync'
    ],
    'line-move': [
      'sf workflow line move 1439 1.8.0',
      'sf workflow line move 1439 v1.8.0 --timeout 30',
      'sf workflow -- line move 1439 1.8.0',
      'sf workflow line -- move 1439 1.8.0',
      'npx saasfoundryai workflow line move 1439 1.8.0',
      'node bin/sf.js workflow line move 1439 1.8.0',
      './node_modules/.bin/saasfoundryai workflow line move 1439 1.8.0'
    ],
    'line-land': [
      'sf workflow line land 1.7.0',
      'sf workflow line land --stream skylode',
      'sf workflow -- line land 1.7.0',
      'sf workflow line -- land 1.7.0',
      'npx saasfoundryai workflow line land 1.7.0',
      'node bin/sf.js workflow line land 1.7.0',
      './node_modules/.bin/saasfoundryai workflow line land 1.7.0'
    ],
    'line-rewrite': [
      'git push --force origin HEAD:milestone/1.7.0',
      'git push -f origin HEAD:milestone/1.7.0',
      'git push --force-with-lease origin HEAD:milestone/1.7.0',
      'git push origin +HEAD:milestone/1.7.0',
      'git push --delete origin milestone/1.7.0',
      'git push origin :milestone/1.7.0',
      'git push --mirror origin',
      'git -C web push --force origin HEAD:rc-1.7.0',
      // the program in another case, behind another program, and what a push is given by words the line does not write
      'GIT push --force origin HEAD:develop',
      'xcrun git push --force origin HEAD:develop',
      'git-push --force origin HEAD:develop',
      'printf HEAD:develop | xargs git push --force origin',
      'git push --force origin HEAD:heads/develop',
      'git push --force origin HEAD:{develop,feature/1473-x}',
      'git push --force origin HEAD:`printf develop`'
    ],
    'primary-checkout': ['git checkout feature/x', 'git switch feature/x', 'git stash'],
    'shell-substitution': ['kill $(lsof -tiTCP:4325 -sTCP:LISTEN)', 'echo `date`'],
    'shell-compound': ['for p in 4322 4323; do curl -s "localhost:$p"; done', '(cd x; ls)'],
    'shell-chain': ['cd apps/site && npm install', 'a; b', 'a || b'],
    'shell-background': ['sleep 5 &'],
    'shell-inline-script': ['node -e "console.log(1)"', 'python3 -c "print(1)"', 'bash -c "a"'],
    'shell-heredoc-write': ['cat <<EOF > notes.md\nx\nEOF']
  }

  const filter = CLAUDE_GUARD_COMMAND.slice(0, CLAUDE_GUARD_COMMAND.indexOf(FILTER_CALLS) + FILTER_CALLS.length)
  const payload = (command: string): string =>
    JSON.stringify({ session_id: 's1', hook_event_name: 'PreToolUse', cwd: WORKTREE, agent_id: 'agent-a1', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'toolu_1' })

  /** Whether the line goes on to start the guard: the shell ran the whole filter and did not leave at its `exit 0`. */
  const reachesTheGuard = (command: string): boolean => {
    const run = spawnSync('sh', ['-c', `${filter}; echo reached`], { encoding: 'utf8', input: payload(command) })
    expect(run.status).toBe(0)
    return run.stdout === 'reached\n'
  }

  const guard = (command: string) =>
    evaluateToolCall({
      host: 'claude-code',
      toolName: 'Bash',
      command,
      cwd: WORKTREE,
      agentId: 'agent-a1',
      workingBranch: 'develop',
      checkoutOf: () => 'primary',
      lineBranchOf: lineBranchReaderFor(LINE_MANIFEST),
      currentBranchOf: () => OWN_BRANCH
    })

  it('has its sample refused by the guard, so that the table cannot say a call is refused when it is not', () => {
    for (const [rule, commands] of Object.entries(REFUSED) as [GuardRule, string[]][]) {
      for (const command of commands) expect({ command, rule: guard(command)?.rule }).toEqual({ command, rule })
    }
  })

  it.each(Object.entries(REFUSED).flatMap(([rule, commands]) => commands.map((command): [string, string] => [rule, command])))('reaches the guard for %s: %s', (_rule, command) => {
    expect(reachesTheGuard(command)).toBe(true)
  })

  // A sample of 32 KB has no place in the table, whose commands are the names of its tests
  it('reaches the guard for a command longer than 32 KB, whatever it holds (#1582)', () => {
    const long = `echo ${'x'.repeat(MAX_COMMAND_BYTES)}`
    expect(reachesTheGuard(long)).toBe(true)
    expect(guard(long)?.rule).toBe('command-too-long')
  })

  // A payload that leaves is not worth a Node start: the filter stays a filter, and the pair it learned is not a word of every call
  it.each([
    'npm run build',
    'git status --short',
    'sf workflow show',
    'sf workflow list',
    '.claude/skills/sf-workflow/workflow-cli.sh status 1106',
    '.claude/skills/sf-workflow/workflow-cli.sh spike show 1530',
    '.claude/skills/sf-workflow/workflow-cli.sh spike search invoices',
    // #1513 — the commands of the code-host script that mark nothing ready and skip nothing are not worth a Node start either
    '.claude/skills/sf-workflow/github-pr-cli.sh help',
    '.claude/skills/sf-workflow/github-pr-cli.sh create-pr 1513 --draft',
    '.claude/skills/sf-workflow/github-pr-cli.sh local-ci-gate 1513',
    'sf status --agent-friendly --no-network',
    'git log --oneline -5'
  ])('leaves before the guard starts for %s', (command) => {
    expect(reachesTheGuard(command)).toBe(false)
  })

  it('lets the read-only line commands through to the guard, which allows them', () => {
    for (const command of [
      'sf workflow line list',
      'sf workflow line gate freeze 1.6.0',
      'sf workflow line sync --dry-run',
      'sf workflow line move 1439 1.8.0 --dry-run',
      'sf workflow line land 1.7.0 --dry-run'
    ]) {
      expect(reachesTheGuard(command)).toBe(true)
      expect(guard(command)).toBeUndefined()
    }
  })

  it('names the pair of words of the line rules, in that order', () => {
    expect(CLAUDE_GUARD_COMMAND).toContain("*'workflow'*'line'*")
    expect(CODEX_GUARD_COMMAND).toContain("*'workflow'*'line'*")
  })

  // #1415 — `sf ci policy set` writes the placement of the CI, which the developer decides. The commands that only read it leave before Node starts.
  it('names the pair of words of the CI policy rule, in that order, and leaves for the commands that only read the placement', () => {
    expect(CLAUDE_GUARD_COMMAND).toContain("*'ci'*'policy'*")
    expect(CODEX_GUARD_COMMAND).toContain("*'ci'*'policy'*")
    for (const command of ['sf ci placement', 'sf ci placement --json', 'sf ci resources list', 'sf ci queue status']) expect(reachesTheGuard(command)).toBe(false)
  })

  // #1419 — `sf ci generate` writes the GitHub workflow from that placement, on the same terms
  it('names the pair of words of the CI definitions rule, in that order, and leaves for the commands that only read', () => {
    expect(CLAUDE_GUARD_COMMAND).toContain("*'ci'*'generate'*")
    expect(CODEX_GUARD_COMMAND).toContain("*'ci'*'generate'*")
    expect(reachesTheGuard('sf ci generate')).toBe(true)
    expect(reachesTheGuard('sf ci generate --dry-run')).toBe(true)
    for (const command of ['sf ci placement', 'sf ci resources list', 'sf ci queue status', 'sf generate types']) expect(reachesTheGuard(command)).toBe(false)
  })

  // #1420 — `sf ci machine analyze` logs in to a lent machine and `sf ci machine commit` records what its owner commits, on the same terms
  it('names the pair of words of the lent machine rule, in that order, and leaves for the commands that only read', () => {
    expect(CLAUDE_GUARD_COMMAND).toContain("*'ci'*'machine'*")
    expect(CODEX_GUARD_COMMAND).toContain("*'ci'*'machine'*")
    for (const command of ['sf ci machine analyze mac-mini --dry-run', 'sf ci machine commit mac-mini --dry-run', 'sf ci machine --help']) expect(reachesTheGuard(command)).toBe(true)
    for (const command of ['sf ci placement', 'sf ci resources list', 'sf ci queue status', 'sf ci report', 'sf ci events', 'sf ci events --since 2026-12-01 --json'])
      expect(reachesTheGuard(command)).toBe(false)
    // #1423: the filter is a glob on the words of the line, so the option `--machine` of `sf ci events` is a word of the rule: that call reaches the guard (a Node start),
    // which allows it (tool-call-guard.ci-machine.spec.ts). Nothing is refused, and nothing is let through by the filter that the guard would refuse.
    expect(reachesTheGuard('sf ci events --machine mac-mini')).toBe(true)
  })

  it('lets a dry run of the lent machine commands through to the guard, which allows it to an agent', () => {
    for (const command of ['sf ci machine analyze mac-mini --dry-run', 'sf ci machine commit mac-mini --from-analysis --dry-run']) {
      expect(reachesTheGuard(command)).toBe(true)
      expect(guard(command)).toBeUndefined()
    }
  })

  // #1420 with #1473 — one hook line carries both rules: the filter lets through the force push of a line and the real runs of the machine commands, and the guard
  // refuses each of them to a delegated agent under its own rule. A rule added beside the other must not shadow it, in the filter or in the guard.
  it('lets the force push of a line and the real runs of the machine commands through to the guard, which refuses each under its own rule', () => {
    const refused: Array<[string, GuardRule]> = [
      ['git push --force origin HEAD:milestone/1.7.0', 'line-rewrite'],
      ['git push --force-with-lease origin HEAD:develop', 'line-rewrite'],
      ['git push origin --delete milestone/1.7.0', 'line-rewrite'],
      ['sf ci machine analyze mac-mini --ssh builder --yes', 'ci-machine-analyze'],
      ['sf ci machine commit mac-mini --platform linux --yes', 'ci-machine-commit'],
      ['node bin/sf.js ci machine analyze mac-mini --yes', 'ci-machine-analyze'],
      ['sf ci machine verify build-box --ssh builder --yes', 'ci-machine-verify'],
      ['sf ci machine remove build-box --move nightly=local --yes', 'ci-machine-remove']
    ]
    for (const [command, rule] of refused) expect({ command, reached: reachesTheGuard(command), rule: guard(command)?.rule }).toEqual({ command, reached: true, rule })
  })

  it('still lets a push that only moves the own branch forward, and the dry runs of both rules, through the guard to an agent', () => {
    for (const command of [
      `git push --force-with-lease origin HEAD:${OWN_BRANCH}`,
      'git push --dry-run --force origin HEAD:milestone/1.7.0',
      'sf ci machine analyze mac-mini --dry-run',
      'sf ci machine commit mac-mini --dry-run',
      'sf ci machine verify build-box --dry-run',
      'sf ci machine remove build-box --dry-run'
    ]) {
      expect({ command, reached: reachesTheGuard(command), rule: guard(command)?.rule }).toEqual({ command, reached: true, rule: undefined })
    }
  })

  it('lets a dry run of the CI policy through to the guard, which allows it to an agent', () => {
    expect(reachesTheGuard('sf ci policy set fixed github --dry-run')).toBe(true)
    expect(guard('sf ci policy set fixed github --dry-run')).toBeUndefined()
  })

  // #1471 — a delegated agent runs a full test run through `sf ci queue run --`, and the guard refuses it bare: the filter has to name the words of
  // `npm test`, `npm run test:*`, `npm t` and `molten ci run`, or the rule never runs
  describe('the full test run rule (#1471)', () => {
    it('names the words of the commands it refuses, in that order, and the aliases of npm test', () => {
      for (const command of [CLAUDE_GUARD_COMMAND, CODEX_GUARD_COMMAND]) {
        expect(command).toContain("*'npm'*'test'*")
        expect(command).toContain("*'molten'*'run'*")
        // the aliases of npm test: after any option or space, a word that starts with the alias, and `t`, which is one letter, as a whole word
        for (const alias of ['tst', 'it', 'cit', 'sit']) expect(command).toContain(`*'npm'*' ${alias}'*`)
        expect(command).toContain("*'npm'*' t'[!A-Za-z0-9_:.-]*")
        // a tab, which the shell reads as a space, on its own: the copy without the backslashes turns a JSON tab into the letter t
        expect(command).toContain("|*'\\t'*|")
      }
      // `molten` alone and `npm` alone are not words of the rule: `molten agent send`, `npm install` and `npm run build` leave before Node starts
      expect(CLAUDE_GUARD_COMMAND).not.toContain('*npm*')
      expect(CLAUDE_GUARD_COMMAND).not.toContain('*molten*')
      // the one-letter alias is never matched as a prefix: `npm run type-check` and `npm install typescript` have a word that starts with `t`
      expect(CLAUDE_GUARD_COMMAND).not.toContain("*'npm'*' t'*")
      expect(CLAUDE_GUARD_COMMAND).not.toContain("*'npm t'*")
    })

    it('names the words of the queue limit rule, in that order', () => {
      for (const command of [CLAUDE_GUARD_COMMAND, CODEX_GUARD_COMMAND]) expect(command).toContain("*'queue'*'limit'*")
      expect(CLAUDE_GUARD_COMMAND).not.toContain('*queue*')
    })

    it.each([
      ['npm test'],
      ['npm t'],
      ['npm tst'],
      ['npm  test'],
      ['npm --prefix web test'],
      ['npm -w api run test:full'],
      ['npm run test:pre-push'],
      ['npm run-script test'],
      ['timeout 3600 npm test'],
      ['molten ci run origin/feature/1471-x'],
      ['molten --json ci run origin/feature/1471-x'],
      ['sf ci queue run --ticket 1471 -- npm test'],
      ['sf ci queue run --ticket 1471 --stage local-ci -- molten ci run origin/feature/1471-x'],
      ['sf ci queue limit 2']
    ])('lets %s through to the guard', (command) => {
      expect(reachesTheGuard(command)).toBe(true)
    })

    // The one-letter alias of npm test is matched as a whole word, behind whatever stands between npm and it: an option, an option and its value, an extra
    // space, a tab, a quote, a pipe or the end of the call
    it.each([
      ['npm -s t'],
      ['npm -w api t'],
      ['npm  t'],
      ['npm   t'],
      ['npm --silent t'],
      ['npm --silent tst'],
      ['npm -s it'],
      ['npm --loglevel silent cit'],
      ['npm sit --if-present'],
      ['npm\tt'],
      ['npm -s\tt'],
      ['npm t | tail -20'],
      ['npm t|tail -20'],
      ['npm t>out.log'],
      ['npm t --'],
      ["npm 't'"],
      ['npm "t"'],
      ["npm -s 't' -- --coverage"],
      ['npm t\nnpm run lint'],
      ['npm --color always test'],
      ['npm exec -- npm test'],
      ['npx npm test']
    ])('lets the alias call %j through to the guard, which refuses it', (command) => {
      expect(reachesTheGuard(command)).toBe(true)
      expect({ command, rule: guard(command)?.rule }).toEqual({ command, rule: 'full-test-run' })
    })

    it('has the guard allow the queued form, and the commands that only look like a full run, after the Node start they cost', () => {
      for (const command of [
        'sf ci queue run --ticket 1471 -- npm test',
        'sf ci queue run --ticket 1471 --stage local-ci -- molten ci run origin/feature/1471-x',
        'npm run test:unit -- src/a.spec.ts',
        'npm run test:staged',
        'npm run test:docker:list',
        'npm install jest-test-utils',
        'npm test --help'
      ]) {
        expect({ command, reached: reachesTheGuard(command) }).toEqual({ command, reached: true })
        expect({ command, rule: guard(command)?.rule }).toEqual({ command, rule: undefined })
      }
    })

    it.each([
      ['npm run build'],
      ['npm run lint'],
      ['npm run type-check'],
      ['npm run format:check'],
      ['npm install'],
      ['npm ci'],
      ['npm view typescript version'],
      ['npx jest src/__tests__/unit/a.spec.ts'],
      ['molten ci status'],
      ['molten agent send a-session "hello"'],
      ['sf ci queue status'],
      ['sf ci queue run --ticket 1471 -- git status']
    ])('leaves before the guard starts for %s', (command) => {
      expect(reachesTheGuard(command)).toBe(false)
    })

    // The one-letter alias is a whole word: a looser pattern (`npm` then ` t`) would let every `npm run type-check` and `npm install typescript` through
    it.each([['npm run type-check'], ['npm install typescript'], ['npm run typecheck -- --noEmit'], ['npm ls tslib'], ['npm run build 2>&1 | tail -n 5'], ['npm view tsc version']])(
      'leaves before the guard starts for %s, which holds a word that starts with t',
      (command) => {
        expect(reachesTheGuard(command)).toBe(false)
      }
    )
  })

  // #1473 — a delegated agent's `git push` that rewrites a line is refused by the guard, in every form git has to write it. The filter names the pair `git` then
  // `push`, so each of them reaches the guard: the table of commands is the one the guard is tested on (`tool-call-guard.line-rewrite.spec.ts`).
  describe('the line rewrite rule (#1473)', () => {
    it('names the pair of words of a push, in that order, in the line of each host: git in any case, then push', () => {
      for (const command of [CLAUDE_GUARD_COMMAND, CODEX_GUARD_COMMAND]) {
        expect(command).toContain("*[Gg][Ii][Tt]*'push'*")
        // it comes after the full test run and the queue limit, before the spike decision (#1530)
        expect(command).toContain(`${FULL_RUN_FILTER}${LINE_REWRITE_FILTER}${SPIKE_DECISION_FILTER}${JIRA_PROJECT_FILTER}${FILTER_CALLS}`)
      }
      // `git` alone and `push` alone are not words of the rule: `git status`, `git log` and `npm run push-docs` leave before Node starts
      expect(CLAUDE_GUARD_COMMAND).not.toContain('*git*')
      expect(CLAUDE_GUARD_COMMAND).not.toContain('*push*')
      // the pair of the lower-case program only is the line of the build before it, not today's
      expect(CLAUDE_GUARD_COMMAND).not.toContain(LINE_REWRITE_PAIR_FILTER)
    })

    // a Mac and a Windows machine find `git` under any case, so `GIT push` is a push that runs: the program is matched in any case, the verb as git spells it
    it.each([['GIT push --force origin HEAD:milestone/1.7.0'], ['Git push --force origin HEAD:milestone/1.7.0'], ['gIt push --force origin HEAD:milestone/1.7.0'], ['/usr/bin/GIT push -f origin x']])(
      'lets %s through to the guard',
      (command) => {
        expect(reachesTheGuard(command)).toBe(true)
      }
    )

    it('lets through the program of a push that is not written git: the dashed name and the program behind xcrun', () => {
      for (const command of ['git-push --force origin HEAD:milestone/1.7.0', '/usr/lib/git-core/git-push -f origin x', 'xcrun git push -f origin x', 'printf x | xargs git push origin']) {
        expect({ command, reached: reachesTheGuard(command) }).toEqual({ command, reached: true })
      }
    })

    // The filter reads the whole payload, not the command: a call that mentions both words anywhere (`git log --grep push`, a description) starts Node once, and the guard allows it
    it('lets through a call that only mentions the two words, which the guard allows after one Node start', () => {
      for (const command of ['git log --grep push', 'git log --oneline -5 --grep="git push"', 'git branch --list "push-*"']) {
        expect({ command, reached: reachesTheGuard(command), rule: guard(command)?.rule }).toEqual({ command, reached: true, rule: undefined })
      }
    })

    it('does not let through the program in any case when nothing pushes', () => {
      for (const command of ['GIT status', 'GITHUB_TOKEN=x gh pr view 12', 'ls .github/workflows', 'echo digit'])
        expect({ command, reached: reachesTheGuard(command) }).toEqual({ command, reached: false })
    })

    it.each(REFUSED_PUSHES)('lets %s through to the guard, which refuses it', (_name, command) => {
      expect({ command, reached: reachesTheGuard(command) }).toEqual({ command, reached: true })
      expect({ command, rule: guard(command)?.rule }).toEqual({ command, rule: 'line-rewrite' })
    })

    it.each(ALLOWED_PUSHES.filter(([, command]) => /\bpush\b/.test(command)))('lets %s through to the guard, which allows it after the Node start it costs', (_name, command) => {
      expect({ command, reached: reachesTheGuard(command) }).toEqual({ command, reached: true })
      expect({ command, rule: guard(command)?.rule }).toEqual({ command, rule: undefined })
    })

    it('lets a push through as the payload carries it, in every form a shell reads as the same words', () => {
      for (const command of [
        'git  push --force origin HEAD:milestone/1.7.0',
        'git\tpush --force origin HEAD:milestone/1.7.0',
        'git -C web -c core.pager=cat push --force origin HEAD:milestone/1.7.0'
      ]) {
        expect({ command, reached: reachesTheGuard(command) }).toEqual({ command, reached: true })
      }
    })

    // Every other git command leaves before Node starts: the pair is what makes a push cost a start, and nothing else of git
    it.each([
      ['git status --short'],
      ['git log --oneline -5'],
      ['git diff origin/develop'],
      ['git fetch origin'],
      ['git commit -m "wip"'],
      ['git pull --force origin x'],
      ['git rebase origin/develop'],
      ['git worktree list']
    ])('leaves before the guard starts for %s', (command) => {
      expect(reachesTheGuard(command)).toBe(false)
    })
  })

  // #1478 — a shell takes the quotes and the backslashes out of a word: `pol''icy`, `li\ne`, `"line"` and `'ci' 'policy'` run what `policy`, `line` and
  // `ci policy` run, and a literal pattern sees none of them. The filter matches the payload, then a copy of it without them, on every pattern.
  describe('a word written with a quote or a backslash inside (#1478)', () => {
    /** The patterns of the filter, read from the line itself and split on the `|` outside single quotes (`*'||'*` is one of them). */
    const patterns = (): string[] => {
      const found: string[] = []
      let current = ''
      let quoted = false
      const body = CLAUDE_GUARD_COMMAND.slice(CLAUDE_GUARD_COMMAND.indexOf(FILTER_FUNCTION) + FILTER_FUNCTION.length, CLAUDE_GUARD_COMMAND.indexOf(FILTER_CALLS))
      for (let i = 0; i < body.length; i++) {
        const char = body[i]
        // an escaped character (`\$`, `\'` of the ANSI-C pattern) is text: it opens no quote and ends no pattern
        if (char === '\\') {
          current += char + (body[i + 1] ?? '')
          i++
          continue
        }
        if (char === "'") quoted = !quoted
        if (char === '|' && !quoted) {
          found.push(current)
          current = ''
        } else {
          current += char
        }
      }
      return [...found, current]
    }
    /** The texts a pattern needs, in that order: `*'ci'*'policy'*` needs `ci` then `policy`, `*merge*` needs `merge`, the nature pattern needs `nature` in any case, `*\$\'*` needs `$'`. */
    const piecesOf = (glob: string): string[] => {
      // a quoted text, or a word written as classes of both cases (`[Gg][Ii][Tt]`, which the nature label and the program of `git push` use), in the order they stand
      const found = [...glob.matchAll(/'([^']*)'|((?:\[[A-Za-z][A-Za-z]\])+)/g)].map((match) => match[1] ?? match[2].replace(/\[(.)(.)\]/g, (_all, letter: string) => letter.toLowerCase()))
      return found.length > 0 ? found : [glob.slice(1, -1).replace(/\\(.)/g, '$1')]
    }
    /** A piece with a word of two letters or more can be written with a quote inside; `;`, `&&`, `$(` and the JSON newline (`\n`) cannot. */
    const hasAWord = (piece: string): boolean => /[A-Za-z]{2,}/.test(piece)
    const inside = (piece: string, mark: string): string => `${piece.slice(0, Math.floor(piece.length / 2))}${mark}${piece.slice(Math.floor(piece.length / 2))}`
    const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

    /** The ways to write a word, as a shell reads them all the same. The two first leave a literal pattern nothing to match on the raw payload. */
    const TRICKS: Record<string, (text: string) => string> = {
      "an empty pair of quotes inside the word (pol''icy)": (text) => inside(text, "''"),
      'a backslash inside the word (li\\ne)': (text) => inside(text, '\\'),
      'the word in double quotes ("line")': (text) => `"${text}"`,
      "each word in single quotes ('ci' 'policy')": (text) => `'${text}'`
    }

    /** One pattern alone, so that another pattern cannot be the one that lets the call through: the filter of the line, with this pattern as its only one. */
    const alone = (glob: string): string => `p=$(cat); ${FILTER_FUNCTION}${glob}${FILTER_CALLS}; echo reached`
    const aloneOnTheRawPayload = (glob: string): string => `p=$(cat); ${FILTER_FUNCTION}${glob}) return 0;; esac; return 1; }; m "$p" && echo reached; exit 0`
    const reaches = (script: string, command: string): boolean => {
      const run = spawnSync('sh', ['-c', script], { encoding: 'utf8', input: payload(command) })
      expect(run.status).toBe(0)
      return run.stdout === 'reached\n'
    }
    /** What a call that needs the pattern looks like, the filler words holding none of it. */
    const callFor = (glob: string, write: (text: string) => string): string => {
      const pieces = piecesOf(glob).map((piece) => (hasAWord(piece) ? write(piece) : piece))
      return `run ${pieces.join(' with ')} now`
    }
    /** The patterns on the JSON of the payload itself, not on the text of a command (`&"` before the closing quote, `":"(`, `","-`): other specs write those. */
    const inTheJson = (glob: string): boolean => glob.includes('"')
    const wordPatterns = (): string[] => patterns().filter((glob) => !inTheJson(glob))

    // #1581 — past the 10 s timeout of the hook, the call goes through unchecked by every rule
    describe('a text that repeats what a pattern looks for', () => {
      const shells = ['sh', 'bash', 'dash'].filter((shell) => spawnSync(shell, ['-c', 'exit 0']).status === 0)
      const texts = [...new Set(['use_workflow_', 'use', ...patterns().flatMap((glob) => piecesOf(glob))])]
      const run = (shell: string, text: string, size: number) => {
        const input = payload(`ls ${text.repeat(Math.ceil(size / text.length))}`)
        const start = Date.now()
        const { status, stdout } = spawnSync(shell, ['-c', `${filter}; echo reached`], { encoding: 'utf8', input })
        return { status, reached: stdout === 'reached\n', ms: Date.now() - start }
      }

      // The first size is the longest text the patterns are matched against
      it.each(shells.flatMap((shell) => [7500, 250_000].map((size): [string, number] => [shell, size])))('is filtered in under 2 s: %s, %i characters', (shell, size) => {
        for (const text of texts) {
          const { status, reached, ms } = run(shell, text, size)
          expect({ text, status, slow: ms >= 2000 }).toEqual({ text, status: 0, slow: false })
          if (size > 8000) expect({ text, reached }).toEqual({ text, reached: true })
        }
      })

      it('is then read by the guard in under 5 s', () => {
        for (const text of texts) {
          const start = Date.now()
          guard(`ls ${text.repeat(Math.floor(32_000 / text.length))}`)
          expect({ text, slow: Date.now() - start >= 5000 }).toEqual({ text, slow: false })
        }
      })
    })

    it('reads the patterns of the line, the same as the line holds them', () => {
      expect(patterns().length).toBeGreaterThan(40)
      expect(patterns()).toContain("*'workflow'*'line'*")
      expect(patterns()).toContain("*'\\n'*")
      expect(patterns()).toContain('*[Nn][Aa][Tt][Uu][Rr][Ee]*')
      expect(patterns().map(piecesOf)).toContainEqual(['workflow', 'line'])
      expect(patterns().map(piecesOf)).toContainEqual(['nature'])
      // the ANSI-C pattern holds a `'`, escaped: it is one pattern, and the ones around it are read whole
      expect(patterns()).toContain(ANSI_C_PATTERN)
      expect(patterns().map(piecesOf)).toContainEqual(["$'"])
    })

    it('has fillers that match no pattern, so that a call reaches the guard for the pattern it is written for', () => {
      expect(reachesTheGuard('run with now')).toBe(false)
    })

    // One spec per pattern, so that a pattern added to the line is checked without a line added here
    it.each(wordPatterns().map((glob): [string] => [glob]))('lets %s through as written, and with a quote or a backslash inside its words', (glob) => {
      const asWritten = (text: string): string => text
      expect({ trick: 'as written', reached: reaches(alone(glob), callFor(glob, asWritten)) }).toEqual({ trick: 'as written', reached: true })
      if (!piecesOf(glob).some(hasAWord)) return
      for (const [trick, write] of Object.entries(TRICKS)) expect({ trick, reached: reaches(alone(glob), callFor(glob, write)) }).toEqual({ trick, reached: true })
    })

    // Without the copy, the payload alone is what the line matched before: the first two tricks hide a word from a literal pattern, which is the defect
    it.each(
      wordPatterns()
        .filter((glob) => piecesOf(glob).some(hasAWord))
        .map((glob): [string] => [glob])
    )('is not matched by %s on the raw payload when a word has a quote or a backslash inside', (glob) => {
      for (const trick of Object.keys(TRICKS).slice(0, 2)) expect({ trick, reached: reaches(aloneOnTheRawPayload(glob), callFor(glob, TRICKS[trick])) }).toEqual({ trick, reached: false })
    })

    /** The words a call of this rule is found by: each is written with the trick inside, once, wherever it first stands in the sample. */
    const written = (command: string, trick: (text: string) => string): string =>
      [
        ...new Set(
          patterns()
            .flatMap(piecesOf)
            .flatMap((piece) => piece.match(/[A-Za-z][A-Za-z0-9_-]+/g) ?? [])
        )
      ].reduce((text, word) => text.replace(new RegExp(escaped(word), 'i'), (found) => trick(found)), command)

    // The words of each sample are written the way a shell reads as the same word: the guard then refuses the same rule, and the line lets it through
    it.each(Object.entries(REFUSED).flatMap(([rule, commands]) => commands.map((command): [string, string] => [rule, command])))(
      '%s: reaches the guard, which still refuses %s, with quotes or a backslash inside its words',
      (rule, command) => {
        for (const [trick, write] of Object.entries(TRICKS)) {
          const quoted = written(command, write)
          expect({ trick, quoted, reached: reachesTheGuard(quoted), rule: guard(quoted)?.rule }).toEqual({ trick, quoted, reached: true, rule })
        }
      }
    )

    // ANSI-C quoting: bash and zsh decode the escapes of `$'…'` before they read the word, so the payload holds no word (`\x6c`), and its copy without
    // quotes holds `$x6cine`. One spec per escape form: the filter names `$'`, and the guard decodes the string and refuses the same rule.
    it.each([
      ['hex', "sf workflow $'\\x6c'ine sync", 'line-sync'],
      ['octal', "sf workflow $'\\154'ine sync", 'line-sync'],
      ['unicode', "sf workflow $'\\u006c'ine sync", 'line-sync'],
      ['a long unicode escape', "sf workflow $'\\U0000006c'ine sync", 'line-sync'],
      ['hex, a whole word', "sf workflow $'\\x6c\\x69\\x6e\\x65' sync", 'line-sync'],
      ['hex, the verb', "sf workflow line $'\\x63'reate --milestone 1.8.0", 'line-create'],
      ['octal, the program word', "sf $'\\167'orkflow line move 1439 1.8.0", 'line-move'],
      ['octal, a merge', "gh pr $'\\155'erge 12", 'merge'],
      ['hex, a bypass variable', "SF_WORKFLOW_BYPASS_$'\\x58'=1 prog", 'bypass-variable'],
      ['hex, the routing marker', "SF_WORKFLOW_ROUTE$'\\x44'=create-ticket .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-ticket task T", 'routing-marker'],
      ['octal, the routing marker', "env SF_WORKFLOW_$'\\122'OUTED=create-epic .claude/skills/sf-tool-github-projects/github-projects-cli.sh create-epic T", 'routing-marker'],
      ['octal, npm', "$'\\156\\160\\155' test", 'full-test-run'],
      ['hex, the command of npm', "npm $'\\x74'est", 'full-test-run'],
      ['octal, the script of npm run', "npm run $'\\164'est:pre-push", 'full-test-run'],
      ['hex, the molten verb', "molten ci $'\\x72'un origin/feature/1471-x", 'full-test-run']
    ])('reaches the guard, which refuses it, when the word is written with an ANSI-C escape: %s', (_form, command, rule) => {
      expect(reachesTheGuard(command)).toBe(true)
      expect(guard(command)?.rule).toBe(rule)
    })

    it("needs the pattern of `$'` for that: neither the payload nor its copy without quotes holds the word", () => {
      for (const command of ["sf workflow $'\\x6c'ine sync", "sf workflow $'\\154'ine sync", "sf workflow $'\\u006c'ine sync"]) {
        expect({ command, reached: reaches(alone("*'workflow'*'line'*"), command) }).toEqual({ command, reached: false })
        expect({ command, reached: reaches(alone(ANSI_C_PATTERN), command) }).toEqual({ command, reached: true })
      }
    })

    it('still leaves before the guard starts for a call that has quotes and backslashes and none of the words', () => {
      for (const command of [
        `git commit -m "fix: it's done"`,
        `grep -rn 'foo\\.bar' src`,
        `echo "a \\"quoted\\" word"`,
        `find . -name '*.ts' -not -path './node_modules/*'`,
        `sed -i '' 's/a/b/' notes.md`,
        `jq -r '.[] | .name' f.json`,
        `npm run lint -- --fix 'src/**/*.ts'`,
        `npm run build -- --mode "a title"`,
        `sf workflow 'show'`,
        `sf ci 'queue' "status"`
      ]) {
        expect({ command, reached: reachesTheGuard(command) }).toEqual({ command, reached: false })
      }
    })
  })
})

describe('the Claude Code hook', () => {
  it('is a PreToolUse group on the Bash and PowerShell tools with a 10 second timeout, part of the harness hooks', () => {
    expect(CLAUDE_GUARD_HOOKS).toEqual({ PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: CLAUDE_GUARD_COMMAND, timeout: 10 }] }] })
    expect(HARNESS_HOOKS.PreToolUse).toEqual(CLAUDE_GUARD_HOOKS.PreToolUse)
  })
})

describe('withCodexGuard', () => {
  const parse = (text: string) => JSON.parse(text) as { hooks: Record<string, { matcher?: string; hooks: { command: string; timeout?: number }[] }[]>; [key: string]: unknown }
  const added = (text: string) => {
    const result = withCodexGuard(text)
    if ('error' in result) throw new Error(result.error)
    return result
  }

  it('adds a PreToolUse group on the Bash tool to a file with no hooks', () => {
    const result = added('{}')
    expect(result.added).toBe(true)
    expect(parse(result.content).hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: CODEX_GUARD_COMMAND, timeout: 10 }] }])
    expect(result.content.endsWith('\n')).toBe(true)
  })

  it('keeps the other hooks, the other keys and the own PreToolUse hooks of the project', () => {
    const own = {
      model: 'gpt',
      hooks: { SubagentStop: [{ hooks: [{ type: 'command', command: './a.sh' }] }], PreToolUse: [{ matcher: 'apply_patch', hooks: [{ type: 'command', command: './b.sh' }] }] }
    }

    const result = parse(added(JSON.stringify(own)).content)

    expect(result.model).toBe('gpt')
    expect(result.hooks.SubagentStop).toEqual(own.hooks.SubagentStop)
    expect(result.hooks.PreToolUse[0]).toEqual(own.hooks.PreToolUse[0])
    expect(result.hooks.PreToolUse.map((group) => group.hooks[0].command)).toEqual(['./b.sh', CODEX_GUARD_COMMAND])
  })

  it('is idempotent: a file that has the hook is returned as it is', () => {
    const once = added('{"hooks":{}}')
    const twice = added(once.content)
    expect(twice.added).toBe(false)
    expect(twice.content).toBe(once.content)
  })

  it('reports a file it cannot read as a hooks object, and does not rewrite it', () => {
    expect(withCodexGuard('not json')).toEqual({ error: `${CODEX_HOOKS_PATH} is not valid JSON` })
    expect(withCodexGuard('[]')).toEqual({ error: `${CODEX_HOOKS_PATH} is not a hooks object` })
    expect(withCodexGuard('{"hooks":[]}')).toEqual({ error: `${CODEX_HOOKS_PATH} is not a hooks object` })
  })
})

// #1486 — a ticket that changed the guard line on a branch whose base already carried an unreleased one got a second guard group from the refresh:
// the merge knew only the released strings. Any line with the frame the harness writes is its own, whatever filter it carries, and is replaced where
// it stood; a hook the project wrote stays.
describe('a guard line an unreleased build wrote (#1486)', () => {
  /** The line of the working branch before the queue limit rule (#1471) was added to the filter: no release wrote it. */
  const unreleased = (command: string): string => command.replace("|*'queue'*'limit'*", '')
  const OLD_CLAUDE = unreleased(CLAUDE_GUARD_COMMAND)
  const OLD_CODEX = unreleased(CODEX_GUARD_COMMAND)
  const RELEASED = [...V1_2_0_GUARD_COMMANDS, ...V1_3_0_GUARD_COMMANDS, ...V1_4_0_GUARD_COMMANDS, ...V1_5_0_GUARD_COMMANDS]
  const USER_GROUP = { matcher: 'Bash', hooks: [{ type: 'command', command: './scripts/my-guard.sh' }] }
  const group = (matcher: string, command: string) => ({ matcher, hooks: [{ type: 'command', command, timeout: 10 }] })
  type Config = { hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]> }
  const claude = (config: object): { config: Config; changed: boolean; content: string } => {
    const rendered = renderHarnessSettings(JSON.stringify(config))
    if ('error' in rendered) throw new Error(rendered.error)
    return { config: JSON.parse(rendered.content) as Config, changed: rendered.changed, content: rendered.content }
  }
  const codex = (config: object | string) => {
    const result = withCodexGuard(typeof config === 'string' ? config : JSON.stringify(config))
    if ('error' in result) throw new Error(result.error)
    return { ...result, config: JSON.parse(result.content) as Config }
  }

  it('is not a released line, and not today line', () => {
    expect(OLD_CLAUDE).not.toBe(CLAUDE_GUARD_COMMAND)
    expect(RELEASED).not.toContain(OLD_CLAUDE)
    expect(RELEASED).not.toContain(OLD_CODEX)
  })

  it('is a harness guard line, as every released line and today line are: the frame has not changed', () => {
    for (const command of [CLAUDE_GUARD_COMMAND, CODEX_GUARD_COMMAND, OLD_CLAUDE, OLD_CODEX, ...RELEASED]) expect(isHarnessGuardCommand(command)).toBe(true)
  })

  it('is a legacy line a merge replaces, and today line is not', () => {
    for (const command of [OLD_CLAUDE, OLD_CODEX]) {
      expect(isLegacyGuardCommand(command)).toBe(true)
      expect(HARNESS_SUPERSEDED_HOOKS.supersedes(command)).toBe(true)
    }
    expect(isLegacyGuardCommand(CLAUDE_GUARD_COMMAND)).toBe(false)
    expect(isLegacyGuardCommand(CODEX_GUARD_COMMAND)).toBe(false)
  })

  it('leaves a hook the project wrote: another command, a wrapper of agents guard, or the harness line with something added', () => {
    for (const command of [
      './scripts/my-guard.sh',
      'saasfoundryai agents guard --host claude-code',
      `p=$(cat); printf %s "$p" | saasfoundryai agents guard --host claude-code; exit 0`,
      `${OLD_CLAUDE} # mine`,
      `${CLAUDE_GUARD_COMMAND}; echo checked`,
      `echo first; ${OLD_CLAUDE}`
    ]) {
      expect({ command, harness: isHarnessGuardCommand(command), legacy: isLegacyGuardCommand(command) }).toEqual({ command, harness: false, legacy: false })
    }
    expect(isLegacyGuardCommand(undefined)).toBe(false)
  })

  it('leaves one guard group in a Claude settings file, where the old one stood, and keeps the project group', () => {
    const before = { hooks: { PreToolUse: [USER_GROUP, group('Bash|PowerShell', OLD_CLAUDE), { matcher: 'Edit', hooks: [{ type: 'command', command: './lint.sh' }] }] } }

    const { config, changed, content } = claude(before)

    expect(changed).toBe(true)
    expect(config.hooks.PreToolUse).toEqual([USER_GROUP, ...CLAUDE_GUARD_HOOKS.PreToolUse, before.hooks.PreToolUse[2]])
    // A second render writes nothing.
    expect(claude(JSON.parse(content)).changed).toBe(false)
  })

  it('replaces the line in a group the project shares with it, and the project hook keeps its group', () => {
    const shared = {
      matcher: 'Bash|PowerShell',
      hooks: [
        { type: 'command', command: './mine.sh' },
        { type: 'command', command: OLD_CLAUDE, timeout: 10 }
      ]
    }

    const { config } = claude({ hooks: { PreToolUse: [shared, USER_GROUP] } })

    expect(config.hooks.PreToolUse).toEqual([{ matcher: 'Bash|PowerShell', hooks: [shared.hooks[0]] }, ...CLAUDE_GUARD_HOOKS.PreToolUse, USER_GROUP])
  })

  it('leaves one guard group when the file already holds today line next to the old one', () => {
    const { config } = claude({ hooks: { PreToolUse: [group('Bash|PowerShell', OLD_CLAUDE), USER_GROUP, ...CLAUDE_GUARD_HOOKS.PreToolUse] } })

    expect(config.hooks.PreToolUse).toEqual([USER_GROUP, ...CLAUDE_GUARD_HOOKS.PreToolUse])
  })

  it('leaves one guard group in a Codex hooks file, where the old one stood, and asks for the trust again once', () => {
    const before = { hooks: { PreToolUse: [group('Bash', OLD_CODEX), USER_GROUP] } }

    const once = codex(before)

    expect(once.added).toBe(true)
    expect(once.config.hooks.PreToolUse).toEqual([group('Bash', CODEX_GUARD_COMMAND), USER_GROUP])
    const twice = codex(once.content)
    expect(twice.added).toBe(false)
    expect(twice.content).toBe(once.content)
  })

  it('leaves one guard group in a Codex file that holds today line next to the old one', () => {
    const result = codex({ hooks: { PreToolUse: [USER_GROUP, group('Bash', CODEX_GUARD_COMMAND), group('Bash', OLD_CODEX)] } })

    expect(result.added).toBe(true)
    expect(result.config.hooks.PreToolUse).toEqual([USER_GROUP, group('Bash', CODEX_GUARD_COMMAND)])
  })

  it('reads as an outdated hook in the status, not a missing one', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sf-guard-unreleased-'))
    try {
      await mkdir(join(root, '.claude'), { recursive: true })
      await writeFile(join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [group('Bash|PowerShell', OLD_CLAUDE)] } }))
      expect(await guardState(root, 'claude-code', async () => true)).toBe('outdated')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // #1473 — the filter learned the pair of `git push`: the line a project has from the build before it is today line without the pair, and a refresh replaces it
  // where it stood. A second group beside it would run the guard twice on every call, and the old one would stay in the project for good.
  describe('the line before the pair of git push (#1473)', () => {
    const before = (command: string): string => command.replace(LINE_REWRITE_FILTER, '')
    const BEFORE_CLAUDE = before(CLAUDE_GUARD_COMMAND)
    const BEFORE_CODEX = before(CODEX_GUARD_COMMAND)

    it('is today line without the pair, which no release wrote and today line is not', () => {
      expect(CLAUDE_GUARD_COMMAND).toContain(LINE_REWRITE_FILTER)
      expect(CODEX_GUARD_COMMAND).toContain(LINE_REWRITE_FILTER)
      expect(BEFORE_CLAUDE).not.toBe(CLAUDE_GUARD_COMMAND)
      expect(BEFORE_CLAUDE).not.toContain("'git'")
      expect(RELEASED).not.toContain(BEFORE_CLAUDE)
      expect(RELEASED).not.toContain(BEFORE_CODEX)
      expect(isHarnessGuardCommand(BEFORE_CLAUDE)).toBe(true)
      expect(isHarnessGuardCommand(BEFORE_CODEX)).toBe(true)
      expect(isLegacyGuardCommand(BEFORE_CLAUDE)).toBe(true)
      expect(isLegacyGuardCommand(BEFORE_CODEX)).toBe(true)
      expect(HARNESS_SUPERSEDED_HOOKS.supersedes(BEFORE_CLAUDE)).toBe(true)
      expect(HARNESS_SUPERSEDED_HOOKS.supersedes(BEFORE_CODEX)).toBe(true)
    })

    it('is replaced in a Claude settings file where it stood, with no second guard group, and keeps the project group', () => {
      const project = { matcher: 'Edit', hooks: [{ type: 'command', command: './lint.sh' }] }
      const { config, changed, content } = claude({ hooks: { PreToolUse: [USER_GROUP, group('Bash|PowerShell', BEFORE_CLAUDE), project] } })

      expect(changed).toBe(true)
      expect(config.hooks.PreToolUse).toEqual([USER_GROUP, ...CLAUDE_GUARD_HOOKS.PreToolUse, project])
      const commands = config.hooks.PreToolUse.flatMap((entry) => entry.hooks.map((hook) => hook.command))
      expect(commands.filter((command) => command.includes('agents guard'))).toEqual([CLAUDE_GUARD_COMMAND])
      // a second render writes nothing
      expect(claude(JSON.parse(content)).changed).toBe(false)
    })

    it('is replaced in a Codex hooks file where it stood, with no second guard group', () => {
      const once = codex({ hooks: { PreToolUse: [group('Bash', BEFORE_CODEX), USER_GROUP] } })

      expect(once.added).toBe(true)
      expect(once.config.hooks.PreToolUse).toEqual([group('Bash', CODEX_GUARD_COMMAND), USER_GROUP])
      expect(codex(once.content).content).toBe(once.content)
    })

    it('leaves one guard group when the file already holds today line next to it', () => {
      expect(claude({ hooks: { PreToolUse: [group('Bash|PowerShell', BEFORE_CLAUDE), ...CLAUDE_GUARD_HOOKS.PreToolUse] } }).config.hooks.PreToolUse).toEqual(CLAUDE_GUARD_HOOKS.PreToolUse)
      expect(codex({ hooks: { PreToolUse: [group('Bash', CODEX_GUARD_COMMAND), group('Bash', BEFORE_CODEX)] } }).config.hooks.PreToolUse).toEqual([group('Bash', CODEX_GUARD_COMMAND)])
    })

    // the first build of the branch matched `git` in lower case only: a project that took it has that line, and a refresh replaces it where it stands
    describe('the line with the pair in lower case only', () => {
      const lowerCase = (command: string): string => command.replace(LINE_REWRITE_FILTER, LINE_REWRITE_PAIR_FILTER)
      const LOWER_CLAUDE = lowerCase(CLAUDE_GUARD_COMMAND)
      const LOWER_CODEX = lowerCase(CODEX_GUARD_COMMAND)

      it('is a guard line of the harness that no release wrote and today line is not', () => {
        expect(LOWER_CLAUDE).not.toBe(CLAUDE_GUARD_COMMAND)
        expect(LOWER_CLAUDE).toContain(LINE_REWRITE_PAIR_FILTER)
        expect(RELEASED).not.toContain(LOWER_CLAUDE)
        expect(isHarnessGuardCommand(LOWER_CLAUDE)).toBe(true)
        expect(isLegacyGuardCommand(LOWER_CLAUDE)).toBe(true)
        expect(isLegacyGuardCommand(LOWER_CODEX)).toBe(true)
        expect(HARNESS_SUPERSEDED_HOOKS.supersedes(LOWER_CLAUDE)).toBe(true)
        expect(HARNESS_SUPERSEDED_HOOKS.supersedes(LOWER_CODEX)).toBe(true)
      })

      it('is replaced where it stood, with no second guard group', () => {
        const project = { matcher: 'Edit', hooks: [{ type: 'command', command: './lint.sh' }] }
        const { config, changed, content } = claude({ hooks: { PreToolUse: [USER_GROUP, group('Bash|PowerShell', LOWER_CLAUDE), project] } })

        expect(changed).toBe(true)
        expect(config.hooks.PreToolUse).toEqual([USER_GROUP, ...CLAUDE_GUARD_HOOKS.PreToolUse, project])
        expect(claude(JSON.parse(content)).changed).toBe(false)
        const once = codex({ hooks: { PreToolUse: [group('Bash', LOWER_CODEX), USER_GROUP] } })
        expect(once.config.hooks.PreToolUse).toEqual([group('Bash', CODEX_GUARD_COMMAND), USER_GROUP])
      })
    })

    it('leaves one guard group when the file holds the line before the queue limit and the one before this pair, in either order', () => {
      const older = unreleased(BEFORE_CLAUDE)
      expect(claude({ hooks: { PreToolUse: [group('Bash|PowerShell', older), group('Bash|PowerShell', BEFORE_CLAUDE)] } }).config.hooks.PreToolUse).toEqual(CLAUDE_GUARD_HOOKS.PreToolUse)
      expect(claude({ hooks: { PreToolUse: [group('Bash|PowerShell', BEFORE_CLAUDE), group('Bash|PowerShell', older)] } }).config.hooks.PreToolUse).toEqual(CLAUDE_GUARD_HOOKS.PreToolUse)
    })

    it('reads as an outdated hook in the status, not a missing one', async () => {
      const root = await mkdtemp(join(tmpdir(), 'sf-guard-before-line-rewrite-'))
      try {
        await mkdir(join(root, '.claude'), { recursive: true })
        await writeFile(join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [group('Bash|PowerShell', BEFORE_CLAUDE)] } }))
        expect(await guardState(root, 'claude-code', async () => true)).toBe('outdated')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })
  })
})

describe('guardState', () => {
  let root: string
  const yes = async () => true
  const no = async () => false
  const claudeSettings = (config: object) => writeFile(join(root, '.claude', 'settings.json'), JSON.stringify(config))
  const codexHooks = (config: object) => writeFile(join(root, CODEX_HOOKS_PATH), JSON.stringify(config))
  const withGuard = (command: string) => ({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command }] }] } })

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-guard-state-'))
    await mkdir(join(root, '.claude'), { recursive: true })
    await mkdir(join(root, '.codex'), { recursive: true })
  })
  afterEach(async () => rm(root, { recursive: true, force: true }))

  it('is enforced for Claude Code when the hook is declared and the project CLI has the command', async () => {
    await claudeSettings(withGuard(CLAUDE_GUARD_COMMAND))
    expect(await guardState(root, 'claude-code', yes)).toBe('enforced')
  })

  it('is declared-not-runnable when no CLI can run it', async () => {
    await claudeSettings(withGuard(CLAUDE_GUARD_COMMAND))
    expect(await guardState(root, 'claude-code', no)).toBe('declared-not-runnable')
  })

  it('is missing without the hook: no file, another hook, or the hook of the other host', async () => {
    expect(await guardState(root, 'claude-code', yes)).toBe('missing')
    await claudeSettings(withGuard('./mine.sh'))
    expect(await guardState(root, 'claude-code', yes)).toBe('missing')
    await claudeSettings(withGuard(CODEX_GUARD_COMMAND))
    expect(await guardState(root, 'claude-code', yes)).toBe('missing')
  })

  it('is declared for Codex, which runs a project hook only once it is trusted, and never enforced', async () => {
    await codexHooks(withGuard(CODEX_GUARD_COMMAND))
    expect(await guardState(root, 'codex', yes)).toBe('declared')
    expect(await guardState(root, 'codex', no)).toBe('declared-not-runnable')
    await codexHooks({ hooks: {} })
    expect(await guardState(root, 'codex', yes)).toBe('missing')
  })

  it('is not-enforced for an agent that has no guard hook', async () => {
    expect(await guardState(root, 'cursor' as never, yes)).toBe('not-enforced')
  })

  // #1228 — the CLI the hook reaches is named, and one older than the project is not taken for a working guard.
  describe('with the CLI the hook reaches', () => {
    const old = async () => ({ runnable: true, cli: '/usr/local/bin/saasfoundryai', version: '1.2.0' })
    const ancient = async () => ({ runnable: false, cli: '/usr/local/bin/saasfoundryai', version: '1.0.1' })

    it('is declared-outdated-cli when the CLI has the command but is older than the version that last updated the project', async () => {
      await claudeSettings(withGuard(CLAUDE_GUARD_COMMAND))
      expect(await guardStanding(root, 'claude-code', old, '1.2.1')).toEqual({ state: 'declared-outdated-cli', cli: '/usr/local/bin/saasfoundryai', cliVersion: '1.2.0' })
      expect(await guardState(root, 'claude-code', old, '1.2.0')).toBe('enforced')
      expect(await guardState(root, 'claude-code', old)).toBe('enforced')
    })

    it('is declared-not-runnable, with the CLI it reaches, when that CLI has no agents guard', async () => {
      await claudeSettings(withGuard(CLAUDE_GUARD_COMMAND))
      expect(await guardStanding(root, 'claude-code', ancient, '1.2.1')).toEqual({ state: 'declared-not-runnable', cli: '/usr/local/bin/saasfoundryai', cliVersion: '1.0.1' })
    })

    it('is outdated for the v1.2.0 hook, unless the CLI it reaches cannot run it', async () => {
      await claudeSettings(withGuard(V1_2_0_GUARD_COMMANDS[0]))
      expect(await guardState(root, 'claude-code', yes)).toBe('outdated')
      expect(await guardState(root, 'claude-code', ancient)).toBe('declared-not-runnable')
    })
  })
})

describe('resolveGuardCli', () => {
  let root: string
  let bin: string
  let npx: string
  const script = async (dir: string) => {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'saasfoundryai'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-guard-cli-'))
    bin = join(root, 'global-bin')
    npx = join(root, '.npm', '_npx', 'abc123', 'node_modules', '.bin')
    await script(bin)
    await script(npx)
  })
  afterEach(async () => rm(root, { recursive: true, force: true }))

  // `npx saasfoundryai-cli@1.2.0 status` puts its own copy first on the PATH: the hook's shell does not have it.
  it('skips the PATH entries a package runner added for its own process, and finds the one the hook would run', async () => {
    const project = join(root, 'project')
    await mkdir(project)
    expect(await resolveGuardCli(project, [npx, bin].join(delimiter))).toEqual({ command: join(bin, 'saasfoundryai'), args: [] })
    expect(await resolveGuardCli(project, npx)).toBeUndefined()
  })

  it('prefers the project dependency to the PATH, as the hook does', async () => {
    const project = join(root, 'project')
    await script(join(project, 'node_modules', '.bin'))
    expect(await resolveGuardCli(project, bin)).toEqual({ command: join(project, 'node_modules', '.bin', 'saasfoundryai'), args: [] })
  })
})
