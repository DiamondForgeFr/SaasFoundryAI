import { readFile, lstat } from 'fs/promises'
import { join } from 'path'

import { CODEX_HOOKS_PATH, executable, hookStanding, probeHookCli, registers, type HookState, type HookStanding } from './delegation-hooks'
import { hookNoteFunction, hookPathDirs, type HookCli, type HookCliProbeResult } from './hook-cli'
import type { HarnessAgent } from './agent-registry'
import type { GuardHost } from './tool-call-guard'
import type { ClaudeHooksConfig } from '../utils/claude-settings'

/**
 * The `PreToolUse` hook that keeps an agent from getting past a guard on its own (#1106). A guard of the workflow
 * scripts refuses a transition, and the escape hatch it used to print was the agent's way round it: the hook refuses
 * the Bash calls that set a hatch, label a ticket `nature:internal`, or (for a delegated agent) merge, mark a pull
 * request ready or record the delegation consent. What it refuses is decided by `sf agents guard`
 * (`tool-call-guard.ts`); this module is the line the host runs, and how the state of that line is read.
 *
 * The command is a self-contained shell line like the capture hook's, for the same reasons (never a bare `sf`; a
 * hook that errors on every call is worse than none). It
 *
 * 1. reads the payload once and leaves at once, before Node starts, unless it mentions one of the words a refused
 *    call needs, or one of the characters a line that is not one plain command needs (#1251): a plain command, a pipe
 *    and a redirection pay for no process. The filter is a deliberately loose superset, on the raw JSON of the payload
 *    (`*merge*`, not `gh pr merge`; a JSON newline is the two characters `\n`), so that an extra space or a flag in
 *    between cannot slip past it. It matches the raw payload, then a copy with every quote and backslash taken off
 *    (#1478): the shell drops them from a word, so `pol''icy`, `li\ne`, `"line"` and `'ci' 'policy'` are `policy`,
 *    `line` and `ci policy` to the shell and to the guard, and a literal word would never see them. The characters
 *    that only the raw payload holds (`\n`, `&"`, `":"(`) are matched there, and so is `$'` (ANSI-C quoting, which
 *    the shell decodes: `$'\x6c'ine` is `line`). `npm`…`test`, `npm`…`t` (the alias, as a whole word), `molten`…`run` and `queue`…`limit` let a payload
 *    through too (#1471): a full test run outside the queue, and a change of its limit, are refused by the guard, and a command that only looks like
 *    one (`npm run test:unit`) is allowed after the same start. A payload that passes costs one fast Node start, and the guard decides;
 * 2. runs the CLI the **project** resolves: `node_modules/.bin/saasfoundryai`, then this repository's own `bin/sf.js`
 *    when the project is SaaSFoundryAI itself and `dist/` is built, then `saasfoundryai` on the PATH. `bin/sf.js`
 *    runs `agents guard --host <host>` through a dedicated entry that loads only the guard, not the whole CLI;
 * 3. exits 0 whatever happens and lets only the CLI's **stdout** reach the host, where a decision is one JSON object.
 *    With no CLI, or one that has no `agents guard`, the call goes through: the hook fails open, and `sf status`
 *    says so (`guardState`, a `fail` since #1228);
 * 4. when the CLI it reached exits non-zero (an older release with no `agents guard`; a current one always exits 0),
 *    writes a line on stderr and an entry in the capture error log, stage `cli`, instead of exiting silently (#1228).
 */

/**
 * What an escape-hatch rule needs the payload to mention (#1106); the nature label is matched whatever its case. `SF_WORKFLOW_ROUTED` is the routing
 * marker of a ticket creation (#1543): it is no hatch, but the rule that refuses it reads the same places, so a payload that sets it reaches the guard
 * through the same pre-filter, in every quoting the stripped copy of the payload undoes. `SF_WORKFLOW_SYNC_MOVE`, by which a sync tells the adapter that nobody
 * watches its move (#1578), is refused by the same rule.
 */
const ESCAPE_HATCH_PATTERNS = [
  '*SF_WORKFLOW_BYPASS_*',
  '*SF_WORKFLOW_ROUTED*',
  '*SF_WORKFLOW_SYNC_MOVE*',
  '*skip-local-ci*',
  '*[Nn][Aa][Tt][Uu][Rr][Ee]*',
  '*addLabels*',
  '*delegation*',
  '*ready*',
  '*merge*'
]

/**
 * What the shell shape rule needs it to mention (#1251), each as the text between two `*`; a pair is two pieces in
 * that order. They are single-quoted in the line so that the shell reads them as text: a chain (`;`, `&&`, `||`, a
 * newline, which the JSON writes as `\n`), a substitution (`$(`, a backtick, `<(`, `>(`), a heredoc (`<<`), a
 * background `&` (before a blank or the closing quote), a subshell or group at the start of a line, an inline
 * interpreter flag (`node -e`, `python3 -c`, `sh -c`, `eval`, `deno eval`…), a script piped into one (`| bash`),
 * and the flag of a program given as an argument vector (`","-c`). A loop or a conditional needs a `;` or a
 * newline to be valid on one line, so it is already there: no keyword is matched, which matters because the
 * `description` of a call is prose.
 */
const SHELL_SHAPE_PATTERNS: readonly (readonly string[])[] = [
  [';'],
  ['&&'],
  ['||'],
  ['$('],
  ['`'],
  ['<<'],
  ['<('],
  ['>('],
  ['\\n'],
  ['& '],
  ['&"'],
  ['":"('],
  ['","-'],
  ['node -'],
  ['bun -'],
  ['python', ' -'],
  ['ruby -'],
  ['perl -'],
  ['php -'],
  ['lua -'],
  ['osascript'],
  ['Rscript'],
  ['deno eval'],
  ['sh -'],
  ['eval '],
  ['| sh'],
  ['| bash'],
  ['| zsh'],
  ['| python'],
  ['| node'],
  ['| ruby'],
  ['| perl'],
  ['| php']
]

/** What the primary checkout rule needs it to mention (#1332): a branch switch or a stash of the shared checkout. */
const PRIMARY_CHECKOUT_PATTERNS = ['*checkout*', '*switch*', '*stash*']

/**
 * What the dependency scan choice rule needs it to mention (#1387): `sf security scan keep|replace|clear` and `sf security declare --molten …`,
 * each a pair of pieces in that order (the same shape as the shell shape pairs), so that a plain `git status` or `sf security status` still leaves
 * before Node starts.
 */
const SECURITY_CHOICE_PATTERNS: readonly (readonly string[])[] = [
  ['security', 'scan'],
  ['security', 'declare']
]

/**
 * What the line write rule needs it to mention (#1438): `sf workflow line sync` and `sf workflow line create …` (#1437) rewrite or create branches
 * on origin, which a delegated agent never does. One pair, `workflow` then `line`, in that order: the words between them are not matched, so that
 * a `--` or an option in between (`sf workflow -- line sync`), another entry point (`node bin/sf.js …`, `npx saasfoundryai …`) or an extra space
 * cannot slip past the filter. The line commands that only read (`line list`, `line gate`) pay for one Node start, and the guard allows them.
 */
const LINE_WRITE_PATTERNS: readonly (readonly string[])[] = [['workflow', 'line']]

/**
 * What the CI policy rule needs it to mention (#1415): `sf ci policy set …` records where the project's CI runs, which the developer decides.
 * One pair, `ci` then `policy`, in that order: a `--` or an option in between (`sf ci -- policy set`) and another entry point (`node bin/sf.js …`,
 * `npx saasfoundryai …`) cannot slip past the filter. `sf ci placement` and `sf ci resources list` pay for no Node start.
 */
const CI_POLICY_PATTERNS: readonly (readonly string[])[] = [['ci', 'policy']]

/**
 * What the CI definitions rule needs it to mention (#1419): `sf ci generate` writes the GitHub workflow of the project from its placement, which the developer
 * decides. One pair, `ci` then `generate`, in that order, on the same terms as the policy pair. `sf ci placement` and `sf ci queue status` pay for no Node start.
 */
const CI_GENERATE_PATTERNS: readonly (readonly string[])[] = [['ci', 'generate']]

/**
 * What the lent machine rule needs it to mention (#1420): `sf ci machine analyze …` logs in over SSH to a machine the developer lends, and `sf ci machine
 * commit …` records what its owner commits of it. One pair, `ci` then `machine`, in that order, on the same terms as the policy pair: a `--` or an option in
 * between (`sf ci -- machine analyze`) and another entry point cannot slip past the filter. `sf ci placement` and `sf ci resources list` pay for no Node start.
 */
const CI_MACHINE_PATTERNS: readonly (readonly string[])[] = [['ci', 'machine']]

/**
 * What the full test run rule needs it to mention (#1471): `npm test`, `npm run test:pre-push|full|docker*` and `molten ci run`, which a delegated agent runs
 * through `sf ci queue run --`. `npm` then `test` (also `npm --prefix web test`, `npm run test:full` and `npm install-test`), `molten` then `run` (the words
 * between them are not matched, so an option or a `--` in between cannot slip past), and the aliases of `npm test` that hold no `test`: `tst`, `it`, `cit` and
 * `sit`, each after a space, and `t`, which is one letter and so is matched as a whole word (`WORD_END`: a looser `npm` then `t` would let `npm run
 * type-check` and `npm install typescript` through). The words between `npm` and the alias are not matched either: `npm -s t`, `npm -w api t`, `npm  t`.
 * A tab (`\t` in the JSON) lets a payload through on its own: a tab between two words is a space to the shell, the filter cannot tell which word the
 * alias follows once a quote is written inside `npm` (the copy without the backslashes turns `npm\tt` into `npmtt`), and no agent command needs one.
 * The commands that only look like a full run (`npm run test:unit`, `npm install some-test-lib`, `npm run tsc`) pay for one Node start, and the guard allows them.
 */
const FULL_RUN_PATTERNS: readonly (readonly string[])[] = [['npm', 'test'], ['npm', ' tst'], ['npm', ' it'], ['npm', ' cit'], ['npm', ' sit'], ['\\t'], ['molten', 'run']]

/** The character after a word that ends there: a space, a quote, a backslash, a comma or a brace of the JSON, a pipe… anything but a character of a word. */
const WORD_END = '[!A-Za-z0-9_:.-]'

/** `npm` then the one-letter alias `t` of `npm test`, as a whole word, in any call to npm (`npm -s t`, `npm --silent t`, `npm  t`). */
const NPM_T_PATTERN = `*'npm'*' t'${WORD_END}*`

/**
 * What the queue limit rule needs it to mention (#1471): `sf ci queue limit <n|default>` writes the limit of full runs at once, which the developer decides.
 * One pair, `queue` then `limit`, in that order. `sf ci queue run`, `sf ci queue status` and any call with the word `queue` alone pay for no Node start.
 */
const QUEUE_LIMIT_PATTERNS: readonly (readonly string[])[] = [['queue', 'limit']]

/**
 * What the line rewrite rule needs it to mention (#1473): a `git push` that rewrites or deletes a line on origin. One pair, `git` in any case, then `push`, in
 * that order, and nothing about the options: the forms the rule refuses (`--force`, `-f` among bundled flags, `--force-with-lease` with or without a value,
 * `+refspec`, `--mirror`, `--delete`, `-d`, `:branch`, `--all`, `--prune`) have no word in common that a push which only moves a branch forward lacks, and
 * a filter that named some of them would let the rest through unread. The words between the pair are not matched either: `git -C <dir> push`,
 * `git -c k=v push`, `/usr/bin/git push`, `git-push`, `xcrun git push`, `xargs git push` and an option before the verb all reach the guard. `git` is matched in
 * any case, as the nature label is (`[Gg][Ii][Tt]`): a file system that does not tell `GIT` from `git` runs `GIT push`. `push` is a verb, and git spells it in
 * lower case only.
 *
 * The filter reads the whole payload, not the command, so it cannot tell a push from a call that only mentions the two words: `git log --grep push`, a
 * description, a commit message. Each of them, and every push, rewriting or not, pays for one Node start, and the guard allows the ones that only move a
 * branch forward or that are no push. `git status`, `git log`, `git commit` and the rest of git leave before Node starts.
 */
const GIT_PUSH_PATTERN = "*[Gg][Ii][Tt]*'push'*"

/**
 * What the spike decision rule needs it to mention (#1530, #1531, #1588): `workflow-cli.sh decide …`, `workflow-cli.sh spike revive …` or
 * `workflow-cli.sh spike convert …`, the script then the word, in that order. The other commands of the script pay for no Node start through it, and one
 * whose text holds the word pays for one, and the guard allows it.
 */
const SPIKE_DECISION_PATTERNS: readonly (readonly string[])[] = [
  ['workflow-cli', 'decide'],
  ['workflow-cli', 'revive'],
  ['workflow-cli', 'convert']
]

/**
 * What the Jira project rule needs it to mention (#1581): `--create-project`, and `workflow` then `use`, in that order, for a `sf workflow use` that a line runs on
 * a pseudo-terminal. `use` is a whole word (`WORD_END`), since every payload holds `tool_use_id`. What makes the terminal is not named: the guard knows the programs. A plain `sf workflow use` pays for one Node start, and is allowed.
 */
const JIRA_PROJECT_PATTERNS = ["*'create-project'*", `*'workflow'*'use'${WORD_END}*`]

const pairPattern = (pieces: readonly string[]): string => `*${pieces.map((piece) => `'${piece}'`).join('*')}*`

/**
 * ANSI-C quoting (#1478): bash and zsh read `$'\x6c'ine`, `$'\154'ine` and `$'\u006c'ine` as `line`, but the payload holds `\x6c`, and a copy without its
 * quotes holds `$x6cine`: no word either pattern could match. Any payload with `$'` reaches the guard, which decodes the string before it reads the
 * words. The `'` of the text is escaped, since the other patterns are single-quoted.
 */
const ANSI_C_QUOTING_PATTERN = "*\\$\\'*"

const GUARD_PATTERNS = [
  ...ESCAPE_HATCH_PATTERNS,
  ...PRIMARY_CHECKOUT_PATTERNS,
  ...SHELL_SHAPE_PATTERNS.map(pairPattern),
  ANSI_C_QUOTING_PATTERN,
  ...SECURITY_CHOICE_PATTERNS.map(pairPattern),
  ...LINE_WRITE_PATTERNS.map(pairPattern),
  ...CI_POLICY_PATTERNS.map(pairPattern),
  ...CI_GENERATE_PATTERNS.map(pairPattern),
  ...CI_MACHINE_PATTERNS.map(pairPattern),
  ...FULL_RUN_PATTERNS.map(pairPattern),
  NPM_T_PATTERN,
  ...QUEUE_LIMIT_PATTERNS.map(pairPattern),
  GIT_PUSH_PATTERN,
  ...SPIKE_DECISION_PATTERNS.map(pairPattern),
  ...JIRA_PROJECT_PATTERNS
].join('|')

/**
 * The payload with its quotes and backslashes taken off (#1478), as `tr` octal escapes in single quotes so that no quoting layer reads them: `'`
 * (047), `"` (042) and `\` (134). A shell takes them out of a word too, so what is left is the text the guard reads. `LC_ALL=C` makes `tr` read
 * bytes: a payload that is not valid in the locale's encoding would otherwise stop it. The raw payload is matched first, so a call that already
 * matches pays for no `tr`.
 */
const STRIPPED_PAYLOAD = `"$(printf %s "$p" | LC_ALL=C tr -d '\\047\\042\\134')"`

/**
 * A payload longer than this many characters goes to the guard without the filter (#1581). A pattern of two pieces (`*'workflow'*'use'*`) takes a shell a time
 * that grows with the square of the text: 250 KB of `use_workflow_` took over 40 s, and past the timeout of the hook the call goes through unchecked. The guard
 * reads a long line in a time that follows its length, and such a call is rare enough to pay for one Node start.
 */
const FILTERED_CHARACTERS = 8000

const GUARD_SCRIPT = [
  'p=$(cat)',
  `m() { case "$1" in ${GUARD_PATTERNS}) return 0;; esac; return 1; }`,
  `[ \${#p} -gt ${FILTERED_CHARACTERS} ] || m "$p" || m ${STRIPPED_PAYLOAD} || exit 0`,
  'd="${CLAUDE_PROJECT_DIR:-.}"',
  hookNoteFunction('agents guard', 'PreToolUse'),
  'run() { printf %s "$p" | "$@" agents guard --host @HOST@ 2>/dev/null || note "$*" $?; exit 0; }',
  '[ -x "$d/node_modules/.bin/saasfoundryai" ] && run "$d/node_modules/.bin/saasfoundryai"',
  '[ -f "$d/bin/sf.js" ] && grep -q \'"name": "saasfoundryai-cli"\' "$d/package.json" 2>/dev/null && [ -f "$d/dist/index.js" ] && run node "$d/bin/sf.js"',
  'command -v saasfoundryai >/dev/null 2>&1 && run saasfoundryai',
  'exit 0'
].join('; ')

/** The command a host hook runs to check a tool call. */
export const guardCommand = (host: GuardHost): string => GUARD_SCRIPT.replace(/@HOST@/g, host)

export const CLAUDE_GUARD_COMMAND = guardCommand('claude-code')
export const CODEX_GUARD_COMMAND = guardCommand('codex')

/**
 * The guard commands v1.2.0 shipped (#1228), as written then: they exited silently when the CLI they reached had no
 * `agents guard`. Literals on purpose, never built from `GUARD_SCRIPT` (a merge only adds a command whose exact
 * string is missing, so without these a project updated from v1.2.0 would run both guard hooks). The golden spec
 * pastes both from the v1.2.0 tag.
 */
export const V1_2_0_GUARD_COMMANDS: readonly string[] = [
  'p=$(cat); case "$p" in *SF_WORKFLOW_BYPASS_*|*skip-local-ci*|*[Nn][Aa][Tt][Uu][Rr][Ee]*|*addLabels*|*delegation*|*ready*|*merge*) ;; *) exit 0;; esac; d="${CLAUDE_PROJECT_DIR:-.}"; run() { printf %s "$p" | "$@" agents guard --host claude-code 2>/dev/null; exit 0; }; [ -x "$d/node_modules/.bin/saasfoundryai" ] && run "$d/node_modules/.bin/saasfoundryai"; [ -f "$d/bin/sf.js" ] && grep -q \'"name": "saasfoundryai-cli"\' "$d/package.json" 2>/dev/null && [ -f "$d/dist/index.js" ] && run node "$d/bin/sf.js"; command -v saasfoundryai >/dev/null 2>&1 && run saasfoundryai; exit 0',
  'p=$(cat); case "$p" in *SF_WORKFLOW_BYPASS_*|*skip-local-ci*|*[Nn][Aa][Tt][Uu][Rr][Ee]*|*addLabels*|*delegation*|*ready*|*merge*) ;; *) exit 0;; esac; d="${CLAUDE_PROJECT_DIR:-.}"; run() { printf %s "$p" | "$@" agents guard --host codex 2>/dev/null; exit 0; }; [ -x "$d/node_modules/.bin/saasfoundryai" ] && run "$d/node_modules/.bin/saasfoundryai"; [ -f "$d/bin/sf.js" ] && grep -q \'"name": "saasfoundryai-cli"\' "$d/package.json" 2>/dev/null && [ -f "$d/dist/index.js" ] && run node "$d/bin/sf.js"; command -v saasfoundryai >/dev/null 2>&1 && run saasfoundryai; exit 0'
]

/**
 * The guard commands v1.3.0 shipped, as written then: their filter did not let a `git checkout`, `git switch` or
 * `git stash` through to the primary checkout rule (#1332). Literals for the same reason as `V1_2_0_GUARD_COMMANDS`;
 * the golden spec reads them from `src/__tests__/fixtures/harness/v1.3.0`, copied from the v1.3.0 tag.
 */
export const V1_3_0_GUARD_COMMANDS: readonly string[] = [
  'p=$(cat); case "$p" in *SF_WORKFLOW_BYPASS_*|*skip-local-ci*|*[Nn][Aa][Tt][Uu][Rr][Ee]*|*addLabels*|*delegation*|*ready*|*merge*|*\';\'*|*\'&&\'*|*\'||\'*|*\'$(\'*|*\'`\'*|*\'<<\'*|*\'<(\'*|*\'>(\'*|*\'\\n\'*|*\'& \'*|*\'&"\'*|*\'":"(\'*|*\'","-\'*|*\'node -\'*|*\'bun -\'*|*\'python\'*\' -\'*|*\'ruby -\'*|*\'perl -\'*|*\'php -\'*|*\'lua -\'*|*\'osascript\'*|*\'Rscript\'*|*\'deno eval\'*|*\'sh -\'*|*\'eval \'*|*\'| sh\'*|*\'| bash\'*|*\'| zsh\'*|*\'| python\'*|*\'| node\'*|*\'| ruby\'*|*\'| perl\'*|*\'| php\'*) ;; *) exit 0;; esac; d="${CLAUDE_PROJECT_DIR:-.}"; note() { echo "saasfoundryai: $1 cannot run agents guard (exit $2): upgrade saasfoundryai-cli" >&2; g=$(git -C "$d" rev-parse --git-common-dir 2>/dev/null) || return 0; case "$g" in /*) ;; *) g="$d/$g";; esac; f="$g/saasfoundry/capture-errors.jsonl"; mkdir -p "$g/saasfoundry" 2>/dev/null || return 0; [ -f "$f" ] && [ "$(wc -c <"$f")" -gt 65536 ] && return 0; printf \'{"v":1,"at":"%s","host":"claude-code","event":"PreToolUse","stage":"cli","message":"%s cannot run agents guard (exit %s): upgrade saasfoundryai-cli in the project or on the PATH"}\\n\' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$(printf %s "$1" | tr -d \'"\\\\\')" "$2" >>"$f" 2>/dev/null; return 0; }; run() { printf %s "$p" | "$@" agents guard --host claude-code 2>/dev/null || note "$*" $?; exit 0; }; [ -x "$d/node_modules/.bin/saasfoundryai" ] && run "$d/node_modules/.bin/saasfoundryai"; [ -f "$d/bin/sf.js" ] && grep -q \'"name": "saasfoundryai-cli"\' "$d/package.json" 2>/dev/null && [ -f "$d/dist/index.js" ] && run node "$d/bin/sf.js"; command -v saasfoundryai >/dev/null 2>&1 && run saasfoundryai; exit 0',
  'p=$(cat); case "$p" in *SF_WORKFLOW_BYPASS_*|*skip-local-ci*|*[Nn][Aa][Tt][Uu][Rr][Ee]*|*addLabels*|*delegation*|*ready*|*merge*|*\';\'*|*\'&&\'*|*\'||\'*|*\'$(\'*|*\'`\'*|*\'<<\'*|*\'<(\'*|*\'>(\'*|*\'\\n\'*|*\'& \'*|*\'&"\'*|*\'":"(\'*|*\'","-\'*|*\'node -\'*|*\'bun -\'*|*\'python\'*\' -\'*|*\'ruby -\'*|*\'perl -\'*|*\'php -\'*|*\'lua -\'*|*\'osascript\'*|*\'Rscript\'*|*\'deno eval\'*|*\'sh -\'*|*\'eval \'*|*\'| sh\'*|*\'| bash\'*|*\'| zsh\'*|*\'| python\'*|*\'| node\'*|*\'| ruby\'*|*\'| perl\'*|*\'| php\'*) ;; *) exit 0;; esac; d="${CLAUDE_PROJECT_DIR:-.}"; note() { echo "saasfoundryai: $1 cannot run agents guard (exit $2): upgrade saasfoundryai-cli" >&2; g=$(git -C "$d" rev-parse --git-common-dir 2>/dev/null) || return 0; case "$g" in /*) ;; *) g="$d/$g";; esac; f="$g/saasfoundry/capture-errors.jsonl"; mkdir -p "$g/saasfoundry" 2>/dev/null || return 0; [ -f "$f" ] && [ "$(wc -c <"$f")" -gt 65536 ] && return 0; printf \'{"v":1,"at":"%s","host":"codex","event":"PreToolUse","stage":"cli","message":"%s cannot run agents guard (exit %s): upgrade saasfoundryai-cli in the project or on the PATH"}\\n\' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$(printf %s "$1" | tr -d \'"\\\\\')" "$2" >>"$f" 2>/dev/null; return 0; }; run() { printf %s "$p" | "$@" agents guard --host codex 2>/dev/null || note "$*" $?; exit 0; }; [ -x "$d/node_modules/.bin/saasfoundryai" ] && run "$d/node_modules/.bin/saasfoundryai"; [ -f "$d/bin/sf.js" ] && grep -q \'"name": "saasfoundryai-cli"\' "$d/package.json" 2>/dev/null && [ -f "$d/dist/index.js" ] && run node "$d/bin/sf.js"; command -v saasfoundryai >/dev/null 2>&1 && run saasfoundryai; exit 0'
]

/**
 * The guard commands v1.4.0 shipped, as written then: their filter did not let `sf security scan …` or `sf security declare …` through to the
 * dependency scan choice rule (#1387). Literals for the same reason as `V1_2_0_GUARD_COMMANDS`; the golden spec reads them from
 * `src/__tests__/fixtures/harness/v1.4.0`, copied from the v1.4.0 tag.
 */
export const V1_4_0_GUARD_COMMANDS: readonly string[] = [
  'p=$(cat); case "$p" in *SF_WORKFLOW_BYPASS_*|*skip-local-ci*|*[Nn][Aa][Tt][Uu][Rr][Ee]*|*addLabels*|*delegation*|*ready*|*merge*|*checkout*|*switch*|*stash*|*\';\'*|*\'&&\'*|*\'||\'*|*\'$(\'*|*\'`\'*|*\'<<\'*|*\'<(\'*|*\'>(\'*|*\'\\n\'*|*\'& \'*|*\'&"\'*|*\'":"(\'*|*\'","-\'*|*\'node -\'*|*\'bun -\'*|*\'python\'*\' -\'*|*\'ruby -\'*|*\'perl -\'*|*\'php -\'*|*\'lua -\'*|*\'osascript\'*|*\'Rscript\'*|*\'deno eval\'*|*\'sh -\'*|*\'eval \'*|*\'| sh\'*|*\'| bash\'*|*\'| zsh\'*|*\'| python\'*|*\'| node\'*|*\'| ruby\'*|*\'| perl\'*|*\'| php\'*) ;; *) exit 0;; esac; d="${CLAUDE_PROJECT_DIR:-.}"; note() { echo "saasfoundryai: $1 cannot run agents guard (exit $2): upgrade saasfoundryai-cli" >&2; g=$(git -C "$d" rev-parse --git-common-dir 2>/dev/null) || return 0; case "$g" in /*) ;; *) g="$d/$g";; esac; f="$g/saasfoundry/capture-errors.jsonl"; mkdir -p "$g/saasfoundry" 2>/dev/null || return 0; [ -f "$f" ] && [ "$(wc -c <"$f")" -gt 65536 ] && return 0; printf \'{"v":1,"at":"%s","host":"claude-code","event":"PreToolUse","stage":"cli","message":"%s cannot run agents guard (exit %s): upgrade saasfoundryai-cli in the project or on the PATH"}\\n\' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$(printf %s "$1" | tr -d \'"\\\\\')" "$2" >>"$f" 2>/dev/null; return 0; }; run() { printf %s "$p" | "$@" agents guard --host claude-code 2>/dev/null || note "$*" $?; exit 0; }; [ -x "$d/node_modules/.bin/saasfoundryai" ] && run "$d/node_modules/.bin/saasfoundryai"; [ -f "$d/bin/sf.js" ] && grep -q \'"name": "saasfoundryai-cli"\' "$d/package.json" 2>/dev/null && [ -f "$d/dist/index.js" ] && run node "$d/bin/sf.js"; command -v saasfoundryai >/dev/null 2>&1 && run saasfoundryai; exit 0',
  'p=$(cat); case "$p" in *SF_WORKFLOW_BYPASS_*|*skip-local-ci*|*[Nn][Aa][Tt][Uu][Rr][Ee]*|*addLabels*|*delegation*|*ready*|*merge*|*checkout*|*switch*|*stash*|*\';\'*|*\'&&\'*|*\'||\'*|*\'$(\'*|*\'`\'*|*\'<<\'*|*\'<(\'*|*\'>(\'*|*\'\\n\'*|*\'& \'*|*\'&"\'*|*\'":"(\'*|*\'","-\'*|*\'node -\'*|*\'bun -\'*|*\'python\'*\' -\'*|*\'ruby -\'*|*\'perl -\'*|*\'php -\'*|*\'lua -\'*|*\'osascript\'*|*\'Rscript\'*|*\'deno eval\'*|*\'sh -\'*|*\'eval \'*|*\'| sh\'*|*\'| bash\'*|*\'| zsh\'*|*\'| python\'*|*\'| node\'*|*\'| ruby\'*|*\'| perl\'*|*\'| php\'*) ;; *) exit 0;; esac; d="${CLAUDE_PROJECT_DIR:-.}"; note() { echo "saasfoundryai: $1 cannot run agents guard (exit $2): upgrade saasfoundryai-cli" >&2; g=$(git -C "$d" rev-parse --git-common-dir 2>/dev/null) || return 0; case "$g" in /*) ;; *) g="$d/$g";; esac; f="$g/saasfoundry/capture-errors.jsonl"; mkdir -p "$g/saasfoundry" 2>/dev/null || return 0; [ -f "$f" ] && [ "$(wc -c <"$f")" -gt 65536 ] && return 0; printf \'{"v":1,"at":"%s","host":"codex","event":"PreToolUse","stage":"cli","message":"%s cannot run agents guard (exit %s): upgrade saasfoundryai-cli in the project or on the PATH"}\\n\' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$(printf %s "$1" | tr -d \'"\\\\\')" "$2" >>"$f" 2>/dev/null; return 0; }; run() { printf %s "$p" | "$@" agents guard --host codex 2>/dev/null || note "$*" $?; exit 0; }; [ -x "$d/node_modules/.bin/saasfoundryai" ] && run "$d/node_modules/.bin/saasfoundryai"; [ -f "$d/bin/sf.js" ] && grep -q \'"name": "saasfoundryai-cli"\' "$d/package.json" 2>/dev/null && [ -f "$d/dist/index.js" ] && run node "$d/bin/sf.js"; command -v saasfoundryai >/dev/null 2>&1 && run saasfoundryai; exit 0'
]

/**
 * The guard commands v1.5.0 shipped, as written then: their filter did not let `sf workflow line sync` or `sf workflow line create …` through to
 * the line write rule (#1438), so the guard never ran for them. Literals for the same reason as `V1_2_0_GUARD_COMMANDS`; the golden spec reads
 * them from `src/__tests__/fixtures/harness/v1.5.0`, copied from the v1.5.0 tag.
 */
export const V1_5_0_GUARD_COMMANDS: readonly string[] = [
  'p=$(cat); case "$p" in *SF_WORKFLOW_BYPASS_*|*skip-local-ci*|*[Nn][Aa][Tt][Uu][Rr][Ee]*|*addLabels*|*delegation*|*ready*|*merge*|*checkout*|*switch*|*stash*|*\';\'*|*\'&&\'*|*\'||\'*|*\'$(\'*|*\'`\'*|*\'<<\'*|*\'<(\'*|*\'>(\'*|*\'\\n\'*|*\'& \'*|*\'&"\'*|*\'":"(\'*|*\'","-\'*|*\'node -\'*|*\'bun -\'*|*\'python\'*\' -\'*|*\'ruby -\'*|*\'perl -\'*|*\'php -\'*|*\'lua -\'*|*\'osascript\'*|*\'Rscript\'*|*\'deno eval\'*|*\'sh -\'*|*\'eval \'*|*\'| sh\'*|*\'| bash\'*|*\'| zsh\'*|*\'| python\'*|*\'| node\'*|*\'| ruby\'*|*\'| perl\'*|*\'| php\'*|*\'security\'*\'scan\'*|*\'security\'*\'declare\'*) ;; *) exit 0;; esac; d="${CLAUDE_PROJECT_DIR:-.}"; note() { echo "saasfoundryai: $1 cannot run agents guard (exit $2): upgrade saasfoundryai-cli" >&2; g=$(git -C "$d" rev-parse --git-common-dir 2>/dev/null) || return 0; case "$g" in /*) ;; *) g="$d/$g";; esac; f="$g/saasfoundry/capture-errors.jsonl"; mkdir -p "$g/saasfoundry" 2>/dev/null || return 0; [ -f "$f" ] && [ "$(wc -c <"$f")" -gt 65536 ] && return 0; printf \'{"v":1,"at":"%s","host":"claude-code","event":"PreToolUse","stage":"cli","message":"%s cannot run agents guard (exit %s): upgrade saasfoundryai-cli in the project or on the PATH"}\\n\' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$(printf %s "$1" | tr -d \'"\\\\\')" "$2" >>"$f" 2>/dev/null; return 0; }; run() { printf %s "$p" | "$@" agents guard --host claude-code 2>/dev/null || note "$*" $?; exit 0; }; [ -x "$d/node_modules/.bin/saasfoundryai" ] && run "$d/node_modules/.bin/saasfoundryai"; [ -f "$d/bin/sf.js" ] && grep -q \'"name": "saasfoundryai-cli"\' "$d/package.json" 2>/dev/null && [ -f "$d/dist/index.js" ] && run node "$d/bin/sf.js"; command -v saasfoundryai >/dev/null 2>&1 && run saasfoundryai; exit 0',
  'p=$(cat); case "$p" in *SF_WORKFLOW_BYPASS_*|*skip-local-ci*|*[Nn][Aa][Tt][Uu][Rr][Ee]*|*addLabels*|*delegation*|*ready*|*merge*|*checkout*|*switch*|*stash*|*\';\'*|*\'&&\'*|*\'||\'*|*\'$(\'*|*\'`\'*|*\'<<\'*|*\'<(\'*|*\'>(\'*|*\'\\n\'*|*\'& \'*|*\'&"\'*|*\'":"(\'*|*\'","-\'*|*\'node -\'*|*\'bun -\'*|*\'python\'*\' -\'*|*\'ruby -\'*|*\'perl -\'*|*\'php -\'*|*\'lua -\'*|*\'osascript\'*|*\'Rscript\'*|*\'deno eval\'*|*\'sh -\'*|*\'eval \'*|*\'| sh\'*|*\'| bash\'*|*\'| zsh\'*|*\'| python\'*|*\'| node\'*|*\'| ruby\'*|*\'| perl\'*|*\'| php\'*|*\'security\'*\'scan\'*|*\'security\'*\'declare\'*) ;; *) exit 0;; esac; d="${CLAUDE_PROJECT_DIR:-.}"; note() { echo "saasfoundryai: $1 cannot run agents guard (exit $2): upgrade saasfoundryai-cli" >&2; g=$(git -C "$d" rev-parse --git-common-dir 2>/dev/null) || return 0; case "$g" in /*) ;; *) g="$d/$g";; esac; f="$g/saasfoundry/capture-errors.jsonl"; mkdir -p "$g/saasfoundry" 2>/dev/null || return 0; [ -f "$f" ] && [ "$(wc -c <"$f")" -gt 65536 ] && return 0; printf \'{"v":1,"at":"%s","host":"codex","event":"PreToolUse","stage":"cli","message":"%s cannot run agents guard (exit %s): upgrade saasfoundryai-cli in the project or on the PATH"}\\n\' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$(printf %s "$1" | tr -d \'"\\\\\')" "$2" >>"$f" 2>/dev/null; return 0; }; run() { printf %s "$p" | "$@" agents guard --host codex 2>/dev/null || note "$*" $?; exit 0; }; [ -x "$d/node_modules/.bin/saasfoundryai" ] && run "$d/node_modules/.bin/saasfoundryai"; [ -f "$d/bin/sf.js" ] && grep -q \'"name": "saasfoundryai-cli"\' "$d/package.json" 2>/dev/null && [ -f "$d/dist/index.js" ] && run node "$d/bin/sf.js"; command -v saasfoundryai >/dev/null 2>&1 && run saasfoundryai; exit 0'
]

/**
 * The frame every guard line the harness has written shares (#1486), from v1.2.0 to today: it reads the payload first, its `run` function pipes it to
 * `agents guard --host <host>`, and it ends on the PATH fallback. Only the filter between them changes from one build to the next. Literals on purpose,
 * never taken from `GUARD_SCRIPT`: a line an earlier build wrote keeps the frame it was written with, so a change of the frame here would stop the
 * merge from recognising it. The spec checks that today's commands have this frame too, so a ticket that changes the frame learns it there.
 */
const GUARD_LINE_HEAD = 'p=$(cat); '
const GUARD_LINE_RUN = (host: GuardHost): string => `run() { printf %s "$p" | "$@" agents guard --host ${host} 2>/dev/null`
const GUARD_LINE_TAIL = '; command -v saasfoundryai >/dev/null 2>&1 && run saasfoundryai; exit 0'
const GUARD_HOSTS: readonly GuardHost[] = ['claude-code', 'codex']

/**
 * A guard command the harness wrote, whatever filter it carries (#1486): one a release shipped, or one an unreleased build of the working branch
 * wrote before this build changed the line. A merge used to know only the released strings, so a ticket that changed the line on a branch whose
 * base already carried an unreleased one left two guard groups. A command with another frame (a hook the project wrote, or the harness line with
 * something added after it) is the project's own.
 */
export const isHarnessGuardCommand = (command: unknown): boolean =>
  typeof command === 'string' && command.startsWith(GUARD_LINE_HEAD) && command.endsWith(GUARD_LINE_TAIL) && GUARD_HOSTS.some((host) => command.includes(GUARD_LINE_RUN(host)))

/**
 * A guard command an earlier release or build wrote and a refresh replaces: a released string, or any harness-written guard line that is not
 * today's. A hand-edited copy is the project's own and is left.
 */
export const isLegacyGuardCommand = (command: unknown): boolean =>
  typeof command === 'string' &&
  command !== CLAUDE_GUARD_COMMAND &&
  command !== CODEX_GUARD_COMMAND &&
  (V1_2_0_GUARD_COMMANDS.includes(command) ||
    V1_3_0_GUARD_COMMANDS.includes(command) ||
    V1_4_0_GUARD_COMMANDS.includes(command) ||
    V1_5_0_GUARD_COMMANDS.includes(command) ||
    isHarnessGuardCommand(command))

/** The line only checks a command: a host that waits longer than this has a problem the guard cannot fix. */
const GUARD_TIMEOUT_SECONDS = 10

/** Claude Code runs `PreToolUse` for the Bash tool, and for PowerShell where Bash is not the shell. */
export const CLAUDE_GUARD_MATCHER = 'Bash|PowerShell'
/** Codex names its shell tools `Bash`. */
export const CODEX_GUARD_MATCHER = 'Bash'

export const CLAUDE_GUARD_HOOKS: ClaudeHooksConfig = {
  PreToolUse: [{ matcher: CLAUDE_GUARD_MATCHER, hooks: [{ type: 'command', command: CLAUDE_GUARD_COMMAND, timeout: GUARD_TIMEOUT_SECONDS }] }]
}

interface HookGroup {
  matcher?: string
  hooks?: { type?: string; command?: string; timeout?: number }[]
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * The Codex hooks file with the guard hook added to what the project already has there: other hooks and keys are
 * kept, the command an earlier release or build wrote is replaced where it stood (#1228, #1486), a repeated render changes nothing. `added` is set
 * when the hook was not there, or was replaced: Codex runs a project hook only once it is trusted, and trust follows
 * the hook's text, so the developer has to review it (`CODEX_GUARD_TRUST_NOTICE`). A file that is not a hooks
 * object is reported, not rewritten.
 */
export function withCodexGuard(content: string): { content: string; added: boolean } | { error: string } {
  let config: unknown
  try {
    config = JSON.parse(content)
  } catch {
    return { error: `${CODEX_HOOKS_PATH} is not valid JSON` }
  }
  if (!object(config) || (config.hooks !== undefined && !object(config.hooks))) return { error: `${CODEX_HOOKS_PATH} is not a hooks object` }
  const legacy = registers(config, 'PreToolUse', isLegacyGuardCommand)
  if (!legacy && registers(config, 'PreToolUse', (command) => command === CODEX_GUARD_COMMAND)) return { content, added: false }
  const hooks = object(config.hooks) ? { ...config.hooks } : {}
  // The replaced line's group keeps its place (#1486): the new group goes where the first one that held an earlier guard line stood.
  const groups: HookGroup[] = []
  let replacedAt: number | undefined
  for (const group of Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as HookGroup[]) : []) {
    if (!Array.isArray(group?.hooks)) {
      groups.push(group)
      continue
    }
    const kept = group.hooks.filter((hook) => !isLegacyGuardCommand(hook?.command))
    if (kept.length < group.hooks.length) replacedAt ??= groups.length + (kept.length > 0 ? 1 : 0)
    if (kept.length > 0) groups.push({ ...group, hooks: kept })
  }
  if (!groups.some((group) => group?.hooks?.some((hook) => hook?.command === CODEX_GUARD_COMMAND)))
    groups.splice(replacedAt ?? groups.length, 0, { matcher: CODEX_GUARD_MATCHER, hooks: [{ type: 'command', command: CODEX_GUARD_COMMAND, timeout: GUARD_TIMEOUT_SECONDS }] })
  hooks.PreToolUse = groups
  return { content: `${JSON.stringify({ ...config, hooks }, null, 2)}\n`, added: true }
}

/** What a developer is told when Codex has to trust a new guard hook. */
export const CODEX_GUARD_TRUST_NOTICE = `${CODEX_HOOKS_PATH}: the PreToolUse guard hook was added or replaced. Codex skips a project hook until it is trusted: review and trust it with /hooks, or the guard does not run.`

/**
 * `enforced`: the hook is declared and the project's CLI can run it. `declared`: Codex runs it only once its
 * `.codex/` layer and the hook are trusted, which nothing here can see. `declared-not-runnable`: the hook is there
 * but no CLI with `agents guard` resolves, so every call passes unchecked. `declared-outdated-cli`: the CLI the hook
 * reaches has the command but is older than the version that last updated the project (#1228). `outdated`: the
 * hook an earlier release wrote (a refresh replaces it). `missing`: no hook. `not-enforced`: the host has no guard
 * hook at all.
 */
export type GuardState = HookState

export type GuardCli = HookCli

/**
 * The CLI the guard hook would run for a project: the same order as the hook's own line. The PATH entries a package
 * runner added for this process (`npx`, `npm run`) are skipped: the hook's shell does not have them (#1228).
 */
export async function resolveGuardCli(root: string, pathEnv: string | undefined = process.env.PATH): Promise<GuardCli | undefined> {
  const installed = join(root, 'node_modules', '.bin', 'saasfoundryai')
  if (await executable(installed)) return { command: installed, args: [] }
  try {
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { name?: unknown }
    if (manifest.name === 'saasfoundryai-cli' && (await lstat(join(root, 'bin', 'sf.js'))).isFile() && (await lstat(join(root, 'dist', 'index.js'))).isFile()) {
      return { command: process.execPath, args: [join(root, 'bin', 'sf.js')] }
    }
  } catch {
    // Not this repository, or not built.
  }
  for (const dir of hookPathDirs(pathEnv)) {
    const candidate = join(dir, 'saasfoundryai')
    if (await executable(candidate)) return { command: candidate, args: [] }
  }
  return undefined
}

/**
 * Whether the resolved CLI knows `agents guard` (an older release does not), which CLI it is and its version.
 * Injectable, so a spec needs no process; a bare boolean answers only the first question.
 */
export type GuardProbe = (root: string) => Promise<boolean | HookCliProbeResult>

export const defaultGuardProbe = async (root: string): Promise<HookCliProbeResult> => probeHookCli(root, await resolveGuardCli(root), ['agents', 'guard'])

/**
 * Whether the hook that checks a host's tool calls is declared and could run, and the CLI it reaches. Declared is
 * not the same as running (a host may not trust the file yet): this reads the file and asks the CLI the hook
 * resolves whether it has the command, it does not run the host. `requiredVersion` (the version that last updated
 * the project) turns an older CLI into `declared-outdated-cli`.
 */
export async function guardStanding(root: string, agent: HarnessAgent, probe: GuardProbe = defaultGuardProbe, requiredVersion?: string): Promise<HookStanding<GuardState>> {
  return hookStanding(root, agent, { event: 'guardEvent', command: guardCommand, isLegacy: isLegacyGuardCommand }, probe, requiredVersion)
}

/** The state alone (`guardStanding`). */
export async function guardState(root: string, agent: HarnessAgent, probe: GuardProbe = defaultGuardProbe, requiredVersion?: string): Promise<GuardState> {
  return (await guardStanding(root, agent, probe, requiredVersion)).state
}
