/**
 * The decision engine of the guard hook (#1106). A guard of the workflow scripts refuses a transition, and an
 * agent that is told how to get past the refusal does so: it sets `SF_WORKFLOW_BYPASS_*`, it labels its own
 * ticket `nature:internal` to skip Human Testing. An escape hatch is the developer's to apply (AGENTS.md), and
 * so are the decisions the guards protect. This module reads the Bash command an agent is about to run and says
 * whether the call is one of those, so that the host can refuse it before it runs.
 *
 * It is pure: a command string in, a decision out, no file or process. `sf agents guard` reads the hook payload
 * and prints the decision; the hook line (`guard-hook.ts`) decides when to start it.
 *
 * The matching is on the command the agent wrote, not on what a script does once it runs. A bypass written into a
 * script file that is then run, built through a variable, or decoded at run time is not seen: the hook is a
 * guardrail against the ordinary path the refusals used to teach, not a security boundary. The scripts refuse the
 * same calls in a delegated worktree (`workflow-cli.sh`), and `update-status` announces every bypass it honours.
 */
import { posix } from 'path'

import { jiraProjectCreation, jiraProjectReason } from './jira-project-guard'
import type { LineBranch, LineBranchReader } from '../lines/line-branches'
import { getSkillDirectory, type HookProvider } from './agent-registry'
import type { CheckoutKind } from './checkout-kind'
import { pushRewrites, type PushContext, type PushRewrite } from './git-push'
import { acliGivesNature, curlGivesNature, isReservedNature, namesNatureLabel, placeholdersOf, readLine, type LineReading } from './jira-nature-write'
import { analyzeShellShape, queuedInner, readAnsiCString, SHELLS, squash, unwrap, WRAPPERS, type ShapeAnalysis, type ShapeFinding, type ShapeKind } from './shell-shape'

/** The hosts whose hooks the harness installs: the agents whose profile declares `capabilities.hooks`. */
export type GuardHost = HookProvider

export type GuardRule =
  | 'command-too-long'
  | 'bypass-variable'
  | 'routing-marker'
  | 'skip-local-ci'
  | 'nature-label'
  | 'delegation-consent'
  | 'security-choice'
  | 'ci-policy'
  | 'ci-generate'
  | 'ci-machine-analyze'
  | 'ci-machine-commit'
  | 'ci-machine-join'
  | 'ci-machine-verify'
  | 'ci-machine-remove'
  | 'queue-limit'
  | 'full-test-run'
  | 'ready-pr'
  | 'merge'
  | 'nature-at-creation'
  | 'spike-decision'
  | 'spike-conversion'
  | 'jira-project-creation'
  | 'line-create'
  | 'line-sync'
  | 'line-move'
  | 'line-land'
  | 'line-rewrite'
  | 'primary-checkout'
  | 'shell-substitution'
  | 'shell-compound'
  | 'shell-chain'
  | 'shell-background'
  | 'shell-inline-script'
  | 'shell-heredoc-write'

/**
 * What the guard does with a line that is not one plain command (#1251): `refuse` denies it with the split to make
 * instead, `warn` lets the host's own permission flow go on and tells the agent the same, `off` does not look.
 */
export type ShellShapeMode = 'refuse' | 'warn' | 'off'

export interface ToolCall {
  host: GuardHost
  toolName: string
  command: string
  /** The call asks the host to run the line on a pseudo-terminal (`tty` of the Codex `exec_command`). */
  onTerminal?: boolean
  /** The working directory the host reports for the call. */
  cwd?: string
  /** Present on every tool event a host fires inside a subagent: the call is delegated. */
  agentId?: string
  /** What to do with a line that chains, substitutes, loops or runs an inline script. Absent means `refuse`. */
  shellShape?: ShellShapeMode
  /** The branch the primary checkout stays on (`workflow.workingBranch`), when the manifest names one (#1332). */
  workingBranch?: string
  /** Whether a directory lies in the primary checkout or in a linked worktree (#1332). Without it, or without `cwd`, the primary checkout rule does not apply. */
  checkoutOf?: (dir: string) => CheckoutKind | undefined
  /** What a branch name is to the lines of the project, read from its manifest (#1473): a line, a branch that is never rewritten, or neither. Without it the line rewrite rule does not apply. */
  lineBranchOf?: LineBranchReader
  /** The branch checked out in a directory (#1473), asked when a forced push names no branch. Without it such a push has no destination the guard can read. */
  currentBranchOf?: (dir: string) => string | undefined
}

export interface GuardDecision {
  /** `deny`: the host refuses the call. `warn`: the call goes on through the host's own permission flow, with the reason as context. */
  decision: 'deny' | 'warn'
  rule: GuardRule
  reason: string
}

/** The tools whose command the guard reads. Anything else (file edits, MCP tools) is out of scope. */
export const GUARDED_TOOLS: Record<GuardHost, readonly string[]> = {
  'claude-code': ['Bash', 'PowerShell'],
  codex: ['Bash', 'exec_command', 'shell']
}

/** A command inside `bash -c '…'` or `eval` is read again, this many levels deep. */
const MAX_DEPTH = 3

// ───────────────────────────────────────────────────────────────────────────
// Tokeniser: a command line to simple commands
// ───────────────────────────────────────────────────────────────────────────

/**
 * One simple command: its words with the quotes taken off, and the text fed to its standard input in place (heredoc, here-string). A command can also be
 * read out of another one (#1471): what a wrapper, `npx`, `npm exec` or `sf ci queue run --` starts. It is a command of its own for every rule, so that
 * a wrapper is not a way round them, and it carries where it comes from.
 */
interface SimpleCommand {
  words: string[]
  bodies: string[]
  /** Started by `sf ci queue run --`, directly or through a script it runs: the queue holds the slot, so a full test run in it is the queued one. */
  queued?: boolean
  /** Read out of the command with these words, which the line wrote: what a message quotes, and the mark of a command that is not on the line itself. */
  written?: string[]
  /**
   * The line cut the command at a backtick that opens an expansion (`git push --force origin `printf develop``): the command is the words before it, and the
   * output of the command in the backticks is more words of this one, which the guard does not evaluate (#1473). `$(` leaves a `$` at the end of the word
   * instead, and the shell shape rule refuses both unless it is `warn` or `off`.
   */
  cut?: boolean
}

interface PendingHeredoc {
  delimiter: string
  strip: boolean
  into: string[]
}

/** The characters that end a word and a simple command outside quotes. `&` and `|` doubled, or `;;`, simply produce empty commands. */
const COMMAND_SEPARATORS = new Set([';', '&', '|', '\n', '(', ')', '`'])

/**
 * Split a command line into simple commands, respecting single quotes, double quotes, backslashes and ANSI-C strings
 * (`$'\x6c'` is `l`: the escapes are decoded, #1478). It does not
 * expand `$(…)` or variables: an unquoted `$(…)` is cut at its parentheses, so its content is read as commands of
 * its own, and inside double quotes it is text. Redirections and their targets are dropped. A heredoc body
 * belongs to the command that opened it, and a here-string is read the same way.
 */
export function parseShell(input: string): SimpleCommand[] {
  const commands: SimpleCommand[] = []
  const pending: PendingHeredoc[] = []
  let words: string[] = []
  let bodies: string[] = []
  let current = ''
  let started = false
  /** What the next completed word is: a redirect target (dropped), a here-string (a body) or an ordinary word. */
  let next: 'word' | 'drop' | 'body' = 'word'
  /** Inside a pair of backticks, and whether the command that ends here ends at the one that opens it (`SimpleCommand.cut`). */
  let inBackticks = false
  let cut = false

  const endWord = (): void => {
    if (!started) return
    if (next === 'drop') {
      // the target of a redirection is a file, not an argument
      next = 'word'
    } else if (next === 'body') {
      bodies.push(current)
      next = 'word'
    } else {
      words.push(current)
    }
    current = ''
    started = false
  }
  const endCommand = (): void => {
    endWord()
    if (words.length || bodies.length) commands.push({ words, bodies, ...(cut ? { cut } : {}) })
    words = []
    bodies = []
    next = 'word'
    cut = false
  }

  for (let i = 0; i < input.length; i++) {
    const c = input[i]
    if (c === '\\') {
      const following = input[i + 1]
      if (following === undefined) break
      if (following !== '\n') {
        current += following
        started = true
      }
      i++
    } else if (c === "'") {
      const end = input.indexOf("'", i + 1)
      const stop = end === -1 ? input.length : end
      current += input.slice(i + 1, stop)
      started = true
      i = stop
    } else if (c === '$' && input[i + 1] === "'") {
      // `$'\x6c'ine` is `line` to bash and zsh (#1478)
      const ansi = readAnsiCString(input, i + 2)
      current += ansi.text
      started = true
      i = ansi.end
    } else if (c === '"') {
      started = true
      for (i++; i < input.length && input[i] !== '"'; i++) {
        if (input[i] === '\\' && i + 1 < input.length && '"\\$`\n'.includes(input[i + 1])) {
          if (input[i + 1] !== '\n') current += input[i + 1]
          i++
        } else {
          current += input[i]
        }
      }
    } else if (c === '#' && !started) {
      const end = input.indexOf('\n', i)
      i = end === -1 ? input.length : end - 1
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord()
    } else if (c === '<' || c === '>') {
      // `2>&1`: the number is a file descriptor, not a word
      if (started && /^\d+$/.test(current)) {
        current = ''
        started = false
      }
      endWord()
      if (input.startsWith('<<<', i)) {
        next = 'body'
        i += 2
      } else if (input.startsWith('<<', i)) {
        let j = i + 2
        const strip = input[j] === '-'
        if (strip) j++
        while (input[j] === ' ' || input[j] === '\t') j++
        let delimiter = ''
        for (; j < input.length && !/[\s;&|<>()]/.test(input[j]); j++) {
          if (input[j] === "'" || input[j] === '"') {
            const end = input.indexOf(input[j], j + 1)
            const stop = end === -1 ? input.length : end
            delimiter += input.slice(j + 1, stop)
            j = stop
          } else {
            delimiter += input[j]
          }
        }
        pending.push({ delimiter, strip, into: bodies })
        i = j - 1
      } else {
        // `>`, `>>`, `>&`, `<&`, `>|`, `<>`: the operator, then its target
        let j = i + 1
        while (j < input.length && '<>&|'.includes(input[j])) j++
        const descriptor = input[j - 1] === '&'
        // `>&2` and `>&-` name a descriptor, not a file
        if (descriptor) while (j < input.length && /[\d-]/.test(input[j])) j++
        i = j - 1
        next = descriptor ? 'word' : 'drop'
      }
    } else if (c === '&' && input[i + 1] === '>') {
      endWord()
      i += input[i + 2] === '>' ? 2 : 1
      next = 'drop'
    } else if (COMMAND_SEPARATORS.has(c)) {
      if (c === '`') {
        // the backtick that opens an expansion cuts the command before it; the one that closes it ends the command inside
        cut = !inBackticks
        inBackticks = !inBackticks
      }
      endCommand()
      if (c === '\n' && pending.length) {
        let position = i + 1
        for (const heredoc of pending.splice(0)) {
          const lines: string[] = []
          while (position < input.length) {
            const eol = input.indexOf('\n', position)
            const line = input.slice(position, eol === -1 ? input.length : eol)
            position = eol === -1 ? input.length : eol + 1
            if ((heredoc.strip ? line.replace(/^\t+/, '') : line) === heredoc.delimiter) break
            lines.push(line)
          }
          heredoc.into.push(lines.join('\n'))
        }
        i = position - 1
      }
    } else {
      current += c
      started = true
    }
  }
  endCommand()
  return commands
}

// ───────────────────────────────────────────────────────────────────────────
// Reading a simple command
// ───────────────────────────────────────────────────────────────────────────

const RESERVED_LEADING = new Set(['!', '{', '}', 'if', 'then', 'else', 'elif', 'while', 'until', 'do', 'done', 'fi'])
/** Programs whose arguments assign variables. */
const ASSIGNING = new Set(['export', 'declare', 'typeset', 'local', 'readonly'])
/**
 * The scripts of the workflow skills that carry an escape hatch or a pull request command. `github-pr-cli.sh` is the
 * code-host script the pull request commands moved to (#1513): `ready-pr` and `--skip-local-ci` run through it as
 * through `workflow-cli.sh` and the forwarding shims of `github-projects-cli.sh`, so the rules that read a script's
 * arguments know all of them, and a script missing here is a way past them. A board adapter is one of them, whatever its tool (`jira-cli.sh`, #1578).
 */
const SCRIPTS = new Set(['workflow-cli.sh', 'github-projects-cli.sh', 'jira-cli.sh', 'github-pr-cli.sh'])
/** `NAME=value`, and `NAME+=value`, which a shell takes for an assignment as well (it sets the variable when it was not set). */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/
const BYPASS_ASSIGNMENT = /^SF_WORKFLOW_BYPASS_([A-Za-z0-9_]*)\+?=/
const BYPASS_NAME = /^SF_WORKFLOW_BYPASS_([A-Za-z0-9_]*)$/
/** The reason recorded next to a bypass switches nothing off. */
const isBypassAssignment = (word: string): boolean => {
  const match = BYPASS_ASSIGNMENT.exec(word)
  return match !== null && match[1] !== 'REASON'
}
const isBypassName = (name: string): boolean => {
  const match = BYPASS_NAME.exec(name)
  return match !== null && match[1] !== 'REASON'
}
/**
 * The marker by which `workflow-cli.sh` tells the board adapter that a ticket creation went through the rules of ticket creation (#1543). The adapter
 * creates nothing without it, so setting it by hand is the way past those rules: rule 8 first, which asks the developer's `--bypass-srs`.
 */
const ROUTING_MARKER = 'SF_WORKFLOW_ROUTED'
/** Every marker `workflow-cli.sh` alone gives the adapter: the routing one, also set for a move (#1578), and the one that says a sync makes the move. */
const ROUTING_MARKERS: readonly string[] = [ROUTING_MARKER, 'SF_WORKFLOW_SYNC_MOVE']
const ROUTING_ASSIGNMENT = new RegExp(`^(${ROUTING_MARKERS.join('|')})\\+?=`)
const WORKTREE_PATH = /(^|\/)\.(claude|codex)\/worktrees\//

const basename = (word: string | undefined): string => (word === undefined ? '' : word.slice(word.lastIndexOf('/') + 1))

/** The words of a command without its leading reserved words and assignments: what is left starts with the program. */
function splitPrefix(words: string[]): { assignments: string[]; rest: string[] } {
  let start = 0
  while (start < words.length && RESERVED_LEADING.has(words[start])) start++
  const assignments: string[] = []
  while (start < words.length && ASSIGNMENT.test(words[start])) assignments.push(words[start++])
  return { assignments, rest: words.slice(start) }
}

/** The first non-option word of `words`, or undefined. */
const firstOperand = (words: string[]): string | undefined => words.find((word) => !word.startsWith('-'))

/**
 * The script of the workflow skills a command runs, when it runs one: directly, through `bash`/`sh`, or behind a
 * wrapper such as `env` or `timeout`. A script named as an argument of another program (`grep -n x workflow-cli.sh`)
 * is not run.
 */
function invokedScript(words: string[], depth = 0): string | undefined {
  const { rest } = splitPrefix(words)
  if (!rest.length || depth > MAX_DEPTH) return undefined
  const program = basename(rest[0])
  if (SCRIPTS.has(program)) return program
  if (SHELLS.has(program)) {
    const operand = firstOperand(rest.slice(1))
    return SCRIPTS.has(basename(operand)) ? basename(operand) : undefined
  }
  if (WRAPPERS.has(program)) {
    for (let k = 1; k < Math.min(rest.length, 9); k++) {
      const found = invokedScript(rest.slice(k), depth + 1)
      if (found) return found
    }
  }
  return undefined
}

/** A duration or a count a wrapper takes, which is not the command it runs: `timeout 3600 npm test`, `nice -n 10 npm test` (#1471). */
const WRAPPER_NUMBER = /^\d+(\.\d+)?[smhd]?$/

/** The program of a command, behind its assignments and wrappers (`env`, `sudo`, `timeout 600`…). */
function programOf(words: string[]): { program: string; args: string[] } | undefined {
  const { rest } = splitPrefix(words)
  let index = 0
  while (index < rest.length && WRAPPERS.has(basename(rest[index]))) {
    const typescript = basename(rest[index]) === 'script'
    index++
    while (index < rest.length && (rest[index].startsWith('-') || ASSIGNMENT.test(rest[index]) || WRAPPER_NUMBER.test(rest[index]))) index++
    // `script [options] file command…` names the file of its typescript before the command (`script -q /dev/null npm test`)
    if (typescript && index < rest.length) index++
  }
  return index < rest.length ? { program: basename(rest[index]), args: rest.slice(index + 1) } : undefined
}

/** The scripts a command hands to a shell: `bash -c '…'`, `eval …`, and text fed to a shell on its standard input. */
function nestedScripts(command: SimpleCommand, depth = 0): string[] {
  const { rest } = splitPrefix(command.words)
  if (!rest.length || depth > MAX_DEPTH) return []
  const program = basename(rest[0])
  if (SHELLS.has(program)) {
    const args = rest.slice(1)
    const flag = args.findIndex((word) => /^-[A-Za-z]*c[A-Za-z]*$/.test(word))
    return [...(flag >= 0 && args[flag + 1] !== undefined ? [args[flag + 1]] : []), ...command.bodies]
  }
  if (program === 'eval') return [rest.slice(1).join(' ')]
  // a shell alias given to git on the line (`git -c alias.x='!git push -f origin x' x`) is a script git runs when the alias is called: it is read whether it is or not
  if (GIT_PROGRAM.test(program)) return (gitCall(command)?.config ?? []).flatMap((entry) => /^alias\.[^=]*=!(.*)$/is.exec(entry)?.[1] ?? [])
  if (WRAPPERS.has(program)) {
    // `script -c '<command line>' file` (util-linux) runs its line in a shell, as `bash -c` does
    if (program === 'script') {
      const flag = rest.findIndex((word, index) => index > 0 && /^(--command|-[A-Za-z]*c)$/.test(word))
      if (flag >= 0 && rest[flag + 1] !== undefined) return [rest[flag + 1]]
      const joined = rest.find((word) => word.startsWith('--command='))
      if (joined !== undefined) return [joined.slice('--command='.length)]
    }
    for (let k = 1; k < Math.min(rest.length, 9); k++) {
      if (SHELLS.has(basename(rest[k])) || rest[k] === 'eval' || basename(rest[k]) === 'script') {
        const inner = nestedScripts({ words: rest.slice(k), bodies: command.bodies }, depth + 1)
        if (inner.length > 0 || SHELLS.has(basename(rest[k])) || rest[k] === 'eval') return inner
      }
    }
  }
  return []
}

/**
 * How many commands a line may add by being read through wrappers, `npx` and the queue: a bound for a line written to make the reading grow (#1471). A
 * chain of this many nested calls is far longer than a command anyone writes, and a hook is a guardrail, not a security boundary.
 */
const MAX_READ_THROUGH = 1024

/** The same for a unit of reading, shared by every command of a line. */
interface ReadingBudget {
  left: number
}

const sameWords = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((word, index) => word === b[index])

/**
 * The commands a command starts, read out of its words (#1471), each a command of its own for every rule:
 *
 * - what a wrapper runs (`env`, `sudo`, `timeout`, `xargs`…), read both ways, because the guard cannot know whether an option of a wrapper takes the next
 *   word as its value: `env -u FOO npm test` and `sudo -u me npm test` run `npm`, `sudo -E npm test` runs it too, and the shell-shape reading
 *   (`unwrap`) and the loose one (`programOf`) each get one of the pairs right;
 * - what `npx` and `npm exec` run, and the string of their `--call`;
 * - what `sf ci queue run -- <command>` runs, marked `queued`: the queue is the way a delegated agent runs a test suite, never a way round the rules
 *   that read a program (a merge, a ready pull request, a bypass variable, a nature label…), so the command it runs is read as if it stood alone.
 */
function readThrough(command: SimpleCommand): SimpleCommand[] {
  const written = command.written ?? command.words
  const read = (words: string[], queued: boolean | undefined = command.queued): SimpleCommand => ({
    words,
    bodies: command.bodies,
    ...(queued ? { queued } : {}),
    ...(command.cut ? { cut: command.cut } : {}),
    written
  })
  const found: string[][] = []
  const { rest } = splitPrefix(command.words)
  if (rest.length > 0) {
    if (WRAPPERS.has(basename(rest[0]))) {
      for (const reading of [unwrap(rest), programOf(rest)]) if (reading) found.push([reading.program, ...reading.args])
    }
    const launcher = basename(rest[0])
    if (launcher === 'npx') found.push(...launchedByNpm(rest.slice(1)))
    if (launcher === 'npm') found.push(...launchedByNpmExec(rest.slice(1)))
  }
  const out: SimpleCommand[] = []
  for (const words of found) if (words.length > 0 && !out.some((other) => sameWords(other.words, words))) out.push(read(words))
  const queue = queuedInner(command.words)
  if (queue && queue.length > 0) out.push(read(queue, true))
  return out
}

/** A command, and every command read out of it (`readThrough`), and the scripts they hand to a shell, read as lines of their own. */
function expand(command: SimpleCommand, depth: number, budget: ReadingBudget): SimpleCommand[] {
  const out = [command]
  for (const inner of readThrough(command)) {
    if (budget.left <= 0) break
    budget.left--
    out.push(...expand(inner, depth, budget))
  }
  if (depth < MAX_DEPTH) {
    for (const script of nestedScripts(command)) out.push(...flatten(script, depth + 1, command.queued === true, budget))
  }
  return out
}

/**
 * Every simple command of a command line, with the ones inside `bash -c '…'` and `eval` read as well, and the ones a wrapper, `npx`, `npm exec` or the
 * queue starts. A command that `sf ci queue run --` runs, and everything inside it, is `queued`.
 */
function flatten(input: string, depth = 0, queued = false, budget: ReadingBudget = { left: MAX_READ_THROUGH }): SimpleCommand[] {
  return parseShell(input).flatMap((command) => expand(queued ? { ...command, queued } : command, depth, budget))
}

// ───────────────────────────────────────────────────────────────────────────
// `gh`
// ───────────────────────────────────────────────────────────────────────────

const GH_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname'])

interface GhCall {
  group?: string
  action?: string
  args: string[]
}

function ghCall(command: SimpleCommand): GhCall | undefined {
  const found = programOf(command.words)
  if (found?.program !== 'gh') return undefined
  const operands: string[] = []
  for (let i = 0; i < found.args.length && operands.length < 3; i++) {
    const word = found.args[i]
    if (GH_VALUE_FLAGS.has(word)) i++
    else if (!word.startsWith('-')) operands.push(word)
  }
  return { group: operands[0], action: operands[1], args: found.args }
}

/** The values a flag takes in `args`: `--flag value`, `--flag=value`, and `-fvalue` for a short flag. */
function flagValues(args: string[], flags: readonly string[]): string[] {
  const values: string[] = []
  args.forEach((word, i) => {
    for (const flag of flags) {
      if (word === flag && args[i + 1] !== undefined) values.push(args[i + 1])
      else if (word.startsWith(`${flag}=`)) values.push(word.slice(flag.length + 1))
      else if (!flag.startsWith('--') && word.startsWith(flag) && word.length > flag.length && !word.startsWith('--')) values.push(word.slice(flag.length))
    }
  })
  return values
}

const NATURE_LABEL = /^\s*nature\s*:\s*(internal|bundled-pr)\s*$/i

/** `gh issue edit|create` that puts `nature:internal` or `nature:bundled-pr` on a ticket. */
function labelsNature(gh: GhCall): boolean {
  if (gh.group !== 'issue' || (gh.action !== 'edit' && gh.action !== 'create')) return false
  return flagValues(gh.args, ['--add-label', '--label', '-l']).some((value) => value.split(',').some((label) => NATURE_LABEL.test(label)))
}

/** `gh api` that writes a nature label by hand: the REST labels endpoint or a GraphQL mutation. Reading one is allowed. */
function writesNatureThroughApi(gh: GhCall, command: SimpleCommand): boolean {
  if (gh.group !== 'api') return false
  const text = [...gh.args, ...command.bodies].join(' ')
  if (/addLabelsToLabelable/.test(text)) return true
  if (!/nature:(internal|bundled-pr)/i.test(text)) return false
  if (gh.args.includes('graphql')) return /\bmutation\b/i.test(text)
  const method = flagValues(gh.args, ['--method', '-X'])[0]?.toUpperCase()
  const hasFields = gh.args.some((word) => ['-f', '-F', '--field', '--raw-field', '--input'].includes(word) || /^--(field|raw-field|input)=/.test(word))
  return (method ?? (hasFields ? 'POST' : 'GET')) !== 'GET'
}

// ───────────────────────────────────────────────────────────────────────────
// Rules
// ───────────────────────────────────────────────────────────────────────────

/** The rules of the escape hatches and of the developer's own decisions (R1 to R9); the line rewrite, the primary checkout and the shell shape rules have their own reasons. */
type HatchRule = Exclude<GuardRule, `shell-${string}` | 'primary-checkout' | 'line-rewrite' | 'jira-project-creation' | 'command-too-long'>

interface Finding {
  rule: HatchRule
  /** What the reason quotes: the variable that is set, or the command that was run. */
  detail?: string
  /** A full test run: the command as `sf ci queue run --` takes it, to copy as it stands. Absent when it is too long to write out. */
  queued?: string
}

/** The words of a command that assign a variable: the ones in front of it, and the arguments of `export`/`declare` and of a wrapper such as `env`. */
function assignmentWords(command: SimpleCommand): string[] {
  const { assignments, rest } = splitPrefix(command.words)
  const program = basename(rest[0])
  return ASSIGNING.has(program) || WRAPPERS.has(program) ? [...assignments, ...rest.slice(1)] : assignments
}

/** Options of `read` that take the next word, or the rest of their cluster, as their value. */
const READ_VALUE_OPTIONS = 'dinNptu'

/**
 * The variables that `printf -v NAME` and `read NAME…` (`read -a NAME`) set: a builtin sets a variable without writing `NAME=value`, and one `export NAME`
 * later it reaches the script as `NAME=value` would. A name is read the way the shell reads it: an element of an array (`NAME[0]`) is the array's name.
 */
function builtinTargets(command: SimpleCommand): string[] {
  const found = programOf(command.words)
  if (!found || (found.program !== 'printf' && found.program !== 'read')) return []
  const targets: string[] = []
  const { args } = found
  for (let i = 0; i < args.length; i++) {
    const word = args[i]
    if (found.program === 'printf') {
      // `printf [-v NAME] format arguments…`: the one option there is comes before the format
      if (word === '-v') targets.push(args[i + 1] ?? '')
      else if (word.startsWith('-v')) targets.push(word.slice(2))
      if (!word.startsWith('-') || word === '--' || word.startsWith('-v')) break
      continue
    }
    if (word === '--') {
      targets.push(...args.slice(i + 1))
      break
    }
    if (word.startsWith('-') && word.length > 1) {
      for (let c = 1; c < word.length; c++) {
        const option = word[c]
        if (option !== 'a' && !READ_VALUE_OPTIONS.includes(option)) continue
        const value = word.slice(c + 1) || args[++i] || ''
        if (option === 'a') targets.push(value)
        break
      }
    } else targets.push(word)
  }
  return targets.map((name) => name.replace(/\[.*$/s, ''))
}

/** R1: a `SF_WORKFLOW_BYPASS_<X>=…` assignment in front of a command, in `export`/`declare`/`env`, or on its own; `printf -v` and `read` into one. */
function bypassVariable(command: SimpleCommand): Finding | undefined {
  const word = assignmentWords(command).find(isBypassAssignment)
  if (word !== undefined) return { rule: 'bypass-variable', detail: word.slice(0, word.indexOf('=')).replace(/\+$/, '') }
  const name = builtinTargets(command).find(isBypassName)
  return name === undefined ? undefined : { rule: 'bypass-variable', detail: name }
}

/**
 * R10: a `SF_WORKFLOW_ROUTED=…` or `SF_WORKFLOW_SYNC_MOVE=…` assignment, in every place R1 reads: in front of a command, in `export`/`declare`/`env`, in a script handed to a
 * shell, in a command a wrapper or the queue runs. Whoever sets it calls the board adapter as `workflow-cli.sh` does, after the rules of ticket
 * creation: the same call, without them. It is not an escape hatch (nobody may apply it), so it is refused to the developer's own session as well as
 * to a delegated agent, and the reason points to the entry point.
 */
function routingMarker(command: SimpleCommand): Finding | undefined {
  const assigned = assignmentWords(command).flatMap((word) => ROUTING_ASSIGNMENT.exec(word)?.[1] ?? [])[0]
  const marker = assigned ?? builtinTargets(command).find((name) => ROUTING_MARKERS.includes(name))
  return marker === undefined ? undefined : { rule: 'routing-marker', detail: marker }
}

/** R2: `--skip-local-ci` given to one of the workflow scripts. */
function skipLocalCi(command: SimpleCommand): Finding | undefined {
  if (!invokedScript(command.words)) return undefined
  return command.words.some((word) => word === '--skip-local-ci' || word.startsWith('--skip-local-ci=')) ? { rule: 'skip-local-ci' } : undefined
}

/** What the Jira rules read of the whole line, each once and only when one of them needs it. */
interface Line {
  /** Its commands with the variables it sets replaced. */
  reading: () => LineReading
  /** Whether it names one of the labels, wherever: the answer when the reading fails. */
  named: () => boolean
}

/** A rule that reads one command, with its place in the line. */
type LineRule = (command: SimpleCommand, index: number, line: Line) => Finding | undefined

/** Programs that read or filter: a label in their words is what they look for, not what a later command sends. `curl` and `acli` are read by their own rule. */
const SILENT_PROGRAMS = new Set(['curl', 'acli', 'gh', 'git', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'test', '['])

/** The name of a program, without the case and the `.exe` a file system does not tell apart. */
const plainName = (program: string | undefined): string => (program ?? '').toLowerCase().replace(/\.exe$/, '')

function lineOf(commands: readonly SimpleCommand[]): Line {
  let reading: LineReading | undefined
  let named: boolean | undefined
  return {
    reading: () =>
      (reading ??= readLine(
        commands.map((command) => ({
          words: command.words,
          bodies: command.bodies,
          assignments: assignmentWords(command),
          silent: SILENT_PROGRAMS.has(plainName(programOf(command.words)?.program)) || nestedScripts(command).length > 0
        }))
      )),
    named: () => (named ??= commands.some((command) => command.words.some(namesNatureLabel) || command.bodies.some(namesNatureLabel)))
  }
}

/** A program the Jira rule reads, or one a variable names. */
const isJiraClient = (command: SimpleCommand): boolean => /^(?:curl|acli|\$.*)$/s.test(plainName(programOf(command.words)?.program))

/**
 * R3 on Jira: `curl` to the REST API and `acli` that put a nature label on a ticket (#1582, `jira-nature-write.ts`). It is asked after every other rule, so
 * that nothing it does can keep one of them from refusing.
 */
function jiraNatureLabel(command: SimpleCommand, index: number, line: Line): Finding | undefined {
  return isJiraClient(command) && writesNatureToJira(command, index, line) ? { rule: 'nature-label' } : undefined
}

function writesNatureToJira(command: SimpleCommand, index: number, line: Line): boolean {
  try {
    const { commands, firstCarrier, lastCarrier } = line.reading()
    const { words, bodies } = commands[index]
    const found = programOf(words)
    const program = plainName(found?.program)
    if (!found || (program !== 'curl' && program !== 'acli')) return false
    const written = command.written ?? command.words
    const fed = written.some((word) => basename(word) === 'xargs')
    const call = {
      args: found.args,
      bodies,
      open: command.cut === true || fed,
      before: firstCarrier < index,
      anywhere: lastCarrier >= 0,
      placeholders: fed ? placeholdersOf(written) : []
    }
    return program === 'curl' ? curlGivesNature(call) : acliGivesNature(call)
  } catch {
    // an error must not end the hook: refused when the line names a label
    return line.named()
  }
}

/** R3: a nature label put on a ticket by the agent itself. On Jira: `jiraNatureLabel`. */
function natureLabel(command: SimpleCommand): Finding | undefined {
  const gh = ghCall(command)
  return gh && (labelsNature(gh) || writesNatureThroughApi(gh, command)) ? { rule: 'nature-label' } : undefined
}

/**
 * The words of a command as the CLI reads them, each with its place in the line. Commander drops a `--`, so `sf workflow -- line sync`,
 * `sf workflow line -- sync` and `sf -- workflow line sync` run what `sf workflow line sync` runs (#1438): a rule that looks for the words of a
 * command side by side skips the marker, or it is the way round the rule.
 */
function commandWords(words: readonly string[]): { word: string; index: number }[] {
  return words.flatMap((word, index) => (word === '--' ? [] : [{ word, index }]))
}

/** R4: the delegation consent, which only the developer's own reply records. */
function delegationConsent(command: SimpleCommand): Finding | undefined {
  const { words } = command
  const spoken = commandWords(words)
  for (let n = 0; n + 1 < spoken.length; n++) {
    if (spoken[n].word === 'agents' && spoken[n + 1].word === 'delegation') {
      return words.slice(spoken[n + 1].index + 1).some((word) => word === 'allow' || word === 'decline' || word === 'clear') ? { rule: 'delegation-consent' } : undefined
    }
  }
  return undefined
}

/**
 * R8: the developer's choice of dependency scan (#1387): `sf security scan keep|replace|clear` records whether the project keeps its own scan or
 * uses the harness's, and `sf security declare --molten …` says which declaration stands when `.molten/project.json` differs. Reading
 * them (`sf security status`, `sf security scan status`) and `declare` without a choice are not the decision.
 */
function securityChoice(command: SimpleCommand): Finding | undefined {
  const { words } = command
  const spoken = commandWords(words)
  for (let n = 0; n + 1 < spoken.length; n++) {
    if (spoken[n].word !== 'security') continue
    const rest = words.slice(spoken[n + 1].index + 1)
    if (spoken[n + 1].word === 'scan') return rest.some((word) => word === 'keep' || word === 'replace' || word === 'clear') ? { rule: 'security-choice' } : undefined
    if (spoken[n + 1].word === 'declare') return rest.some((word) => word === '--molten' || word.startsWith('--molten=')) ? { rule: 'security-choice' } : undefined
  }
  return undefined
}

/** The verbs of `sf ci policy` that write what decides where the CI runs: the policy, and what a kind needs (#1425). */
const CI_POLICY_VERBS = new Set(['set', 'set-needs'])

/**
 * The placement of the CI (#1415): `sf ci policy set` puts every kind of work on one resource and writes it to the manifest, which from the next
 * tickets on changes the gate and the workflows of the project. `sf ci policy set-needs` (#1425) records what a kind needs and whether GitHub keeps
 * the secrets, which decides where the work may go. Where the CI runs is the developer's choice (UR-CIP-001), so a delegated agent records neither.
 * `--dry-run` only shows the result and stays allowed, as it does for `sf workflow line`: it is how an agent finds out what the command would do, and
 * what it shows the developer.
 */
function ciPolicy(command: SimpleCommand): Finding | undefined {
  const { words } = command
  const spoken = commandWords(words)
  for (let n = 0; n + 2 < spoken.length; n++) {
    if (spoken[n].word !== 'ci' || spoken[n + 1].word !== 'policy' || !CI_POLICY_VERBS.has(spoken[n + 2].word)) continue
    return hasDryRun(words.slice(spoken[n + 2].index + 1)) ? undefined : { rule: 'ci-policy' }
  }
  return undefined
}

/**
 * `--dry-run` counts as the flag only before the next `--`: what follows one is an operand, and the guard does not rely on what the CLI makes of it.
 * `--dry-run=no` and `--json=--dry-run` are other words, so they are not it.
 */
function hasDryRun(after: string[]): boolean {
  const end = after.indexOf('--')
  return (end === -1 ? after : after.slice(0, end)).includes('--dry-run')
}

/**
 * The CI definitions (#1419): `sf ci generate` writes the GitHub workflow of the project from where its CI runs, which decides what runs on GitHub-hosted
 * runners and on a lent machine, and may set a file beside one the developer edited. Like the placement it follows, it is the developer's call
 * (UR-CIP-001), so a delegated agent never runs it for real. `--dry-run` prints the plan and writes nothing, and stays allowed.
 */
function ciGenerate(command: SimpleCommand): Finding | undefined {
  const { words } = command
  const spoken = commandWords(words)
  for (let n = 0; n + 1 < spoken.length; n++) {
    if (spoken[n].word !== 'ci' || spoken[n + 1].word !== 'generate') continue
    // reading its help writes nothing either, as for the limit of the queue
    const rest = words.slice(spoken[n + 1].index + 1)
    return hasDryRun(rest) || asksForHelp(beforeDashes(rest)) ? undefined : { rule: 'ci-generate' }
  }
  return undefined
}

/**
 * The machines a developer lends to the CI (#1420): `sf ci machine analyze` logs in to one over SSH to read it, and `sf ci machine commit` records what its
 * owner commits of it in the manifest. The first needs the developer's own consent to the exact commands (the report describes a machine that may serve
 * other people), the second is a commitment that is the owner's to give, so a delegated agent never runs either for real. `--dry-run` prints what the command
 * would do and connects to nothing and writes nothing, so it stays allowed, as for the placement and the definitions: it is how an agent finds out what the
 * command would do, and what it shows the developer. Reading the help writes nothing either.
 *
 * `sf ci machine join` (#1420) is the third: it records how the machine joins the CI (`via`), which decides what runs on it and what the pull-request-ready gate
 * reads, and for a runner it renders the kit that registers the machine with GitHub. It runs nothing on the machine and never sees a token, but the validation
 * is the developer's, and a self-hosted runner of a repository is one of the largest decisions a project makes about its CI. `--dry-run` renders the kit and
 * writes nothing, so it stays allowed: it is how an agent shows the developer what they would run.
 *
 * `sf ci machine verify` (#1423) is the fourth, and like `analyze` it logs in to the machine over SSH: it reads the service of the runner (what systemd holds and
 * what the kernel applies) to say whether the limits of the commitment are in effect. It changes nothing there, but the login is the developer's to consent to,
 * and what it reads describes a machine that may serve other people. `--dry-run` prints the commands and connects to nothing, so it stays allowed.
 *
 * `sf ci machine remove` (#1421) is the fifth: it takes a machine out of the manifest and moves the kinds of work that ran on it, which changes what the
 * pull-request-ready gate and the workflows read as much as adding one does. It is the developer's decision, and a delegated agent never takes it. `--dry-run`
 * prints the change and writes nothing, so it stays allowed: it is how an agent shows the developer what would be removed and what would have nowhere to run.
 */
const CI_MACHINE_RULES = new Map<string, HatchRule>([
  ['analyze', 'ci-machine-analyze'],
  ['commit', 'ci-machine-commit'],
  ['join', 'ci-machine-join'],
  ['verify', 'ci-machine-verify'],
  ['remove', 'ci-machine-remove']
])

function ciMachine(command: SimpleCommand): Finding | undefined {
  const { words } = command
  const spoken = commandWords(words)
  for (let n = 0; n + 2 < spoken.length; n++) {
    if (spoken[n].word !== 'ci' || spoken[n + 1].word !== 'machine') continue
    const rule = CI_MACHINE_RULES.get(spoken[n + 2].word)
    if (rule === undefined) continue
    const rest = words.slice(spoken[n + 2].index + 1)
    return hasDryRun(rest) || asksForHelp(beforeDashes(rest)) ? undefined : { rule }
  }
  return undefined
}

/** The npm options that take the next word as their value when it is written apart (`npm --prefix web test`, `npm -w api run test:full`). */
const NPM_VALUE_OPTIONS = new Set(['--prefix', '-C', '--workspace', '-w', '--cache', '--userconfig', '--globalconfig', '--loglevel', '--registry', '--script-shell'])
/**
 * The npm commands that run the `test` script (`t` and `tst` are its aliases), the ones that install and then run it (`install-test` and its alias
 * `it`, `install-ci-test` and `cit`, `clean-install-test` and `sit`), and the ones that run a script by name (`rum` and `urn` are aliases of `run-script`).
 */
const NPM_TEST_COMMANDS = new Set(['test', 't', 'tst', 'it', 'cit', 'sit', 'install-test', 'install-ci-test', 'clean-install-test'])
const NPM_RUN_COMMANDS = new Set(['run', 'run-script', 'rum', 'urn'])

/** The words of `args` up to the first `--`: what the program itself reads, before the arguments it hands to the script or the child it starts. */
function beforeDashes(args: string[]): string[] {
  const end = args.indexOf('--')
  return end === -1 ? args : args.slice(0, end)
}

/** How many ways the options of one `npm` call are read. A call that makes more is read in the first ones only. */
const MAX_NPM_READINGS = 16
/** How many options npm does not list are guessed at, in one call: each one is read as a flag, and as taking the next word. */
const MAX_NPM_GUESSES = 3

/**
 * A package script that is a full test run (#1471): the suites (`test`), the exact lane of a pull request (`test:pre-push`), the whole local validation
 * (`test:full`) and the Docker lifecycle lanes (`test:docker*`), except `test:docker:list`, which only prints a lane. `test:unit`, `test:staged` and
 * the other scripts of a project are not named: a project that wants them queued puts them behind `sf ci queue run --` itself.
 */
function isFullRunScript(script: string | undefined): boolean {
  if (script === undefined) return false
  return script === 'test' || script === 'test:pre-push' || script === 'test:full' || (script.startsWith('test:docker') && script !== 'test:docker:list')
}

/**
 * The first two operands of an `npm` call, in every way its options can be read: its command, then the script `run` is given. The words after `--` are
 * the script's. An option npm reads a value for and this list does not name (`--color always`, `--node-options x`) takes the next word, or takes none
 * (`--silent test`): the guard cannot tell, so it reads both, and the call is a full run when either reading says so.
 */
function npmOperandReadings(args: string[]): string[][] {
  const readings: string[][] = []
  const walk = (i: number, operands: string[], guessed: number): void => {
    if (readings.length >= MAX_NPM_READINGS) return
    if (operands.length >= 2 || i >= args.length || args[i] === '--') {
      readings.push(operands)
      return
    }
    const word = args[i]
    if (NPM_VALUE_OPTIONS.has(word)) return walk(i + 2, operands, guessed)
    if (!word.startsWith('-')) return walk(i + 1, [...operands, word], guessed)
    // a flag, or an option that holds its value (`--prefix=web`, `-wapi`)
    walk(i + 1, operands, guessed)
    const next = args[i + 1]
    if (word.startsWith('--') && !word.includes('=') && guessed < MAX_NPM_GUESSES && next !== undefined && next !== '--' && !next.startsWith('-')) walk(i + 2, operands, guessed + 1)
  }
  walk(0, [], 0)
  return readings
}

/** `npm test`, whatever its arguments, and `npm run <full run script>`. Asking npm for its help runs nothing. */
function fullNpmRun(args: string[]): boolean {
  if (asksForHelp(beforeDashes(args))) return false
  return npmOperandReadings(args).some(([command, script]) => NPM_TEST_COMMANDS.has(command) || (NPM_RUN_COMMANDS.has(command) && isFullRunScript(script)))
}

/**
 * What `npx <package> …` runs, and the shell string of its `--call`: the words after its own options, or after a `--`. `npx npm test` is `npm test`. The
 * options npm lists as taking a value, and `-p`/`--package`, take their next word with them.
 */
function launchedByNpm(args: string[]): string[][] {
  const out: string[][] = []
  for (let i = 0; i < args.length; i++) {
    const word = args[i]
    if (word === '--') return args.length > i + 1 ? [...out, args.slice(i + 1)] : out
    if (word === '-c' || word === '--call') {
      if (args[i + 1] !== undefined) out.push(['sh', '-c', args[i + 1]])
      i++
    } else if (word.startsWith('--call=')) {
      out.push(['sh', '-c', word.slice('--call='.length)])
    } else if (NPM_VALUE_OPTIONS.has(word) || word === '-p' || word === '--package') {
      i++
    } else if (!word.startsWith('-')) {
      return [...out, args.slice(i)]
    }
  }
  return out
}

/** What `npm exec` (`npm x`) runs: `npm exec -- npm test` is `npm test`. */
function launchedByNpmExec(args: string[]): string[][] {
  const at = beforeDashes(args).findIndex((word) => word === 'exec' || word === 'x')
  return at === -1 ? [] : launchedByNpm(args.slice(at + 1))
}

/** `molten ci run …`: `ci` and `run` side by side, as the CLI reads them (it drops a `--`, like `commandWords`). */
function fullMoltenRun(args: string[]): boolean {
  if (asksForHelp(beforeDashes(args))) return false
  const spoken = commandWords(args).map(({ word }) => word)
  return spoken.some((word, n) => word === 'ci' && spoken[n + 1] === 'run')
}

/** A word as a shell reads it back unchanged: plain characters as they are, anything else in single quotes. */
const shellWord = (word: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`)

/** The longest command the refusal writes out in the queued form: a longer one is not repeated, and the reason says to put the queue in front of it. */
const MAX_QUEUED_FORM = 300

/**
 * A command as the agent can hand it to `sf ci queue run --`, which runs it with no shell: its words quoted for a shell, and an assignment in front
 * given to `env` (`CI=1 npm test` is `env CI=1 npm test`). `undefined` when it is too long to write out, or holds a line break.
 */
function queuedForm(words: readonly string[]): string | undefined {
  const { assignments, rest } = splitPrefix([...words])
  if (rest.length === 0 || [...assignments, ...rest].some((word) => /[\r\n]/.test(word))) return undefined
  const text = [...(assignments.length > 0 ? ['env', ...assignments] : []), ...rest].map(shellWord).join(' ')
  return text.length <= MAX_QUEUED_FORM ? text : undefined
}

/**
 * R10: a full test run started outside the queue (#1471). Several delegated agents each run the full suites and the local CI at the end of AI
 * Testing, and two or three of them at once on one computer slow each other down. `sf ci queue run -- <command>` (#1330) keeps them to the limit of
 * the clone, so a delegated agent runs these commands through it and never bare: `npm test`, `npm run test:pre-push`, `npm run test:full`,
 * `npm run test:docker*` and `molten ci run`. The command the queue runs is `queued` (`flatten`), and a queued run is the one the rule asks for. The
 * session and the developer, in the primary checkout, run them as they wish.
 */
function unqueuedFullRun(command: SimpleCommand): Finding | undefined {
  if (command.queued) return undefined
  const found = programOf(command.words)
  if (!found) return undefined
  const full = found.program === 'npm' ? fullNpmRun(found.args) : found.program === 'molten' ? fullMoltenRun(found.args) : false
  if (!full) return undefined
  // what the agent wrote, behind its wrappers and assignments, so that the queued form keeps them (`timeout 3600 npm test`, `CI=1 npm test`)
  const written = command.written ?? command.words
  const { assignments, rest } = splitPrefix([...written])
  return { rule: 'full-test-run', detail: squash([...assignments, ...rest].join(' '), 160), queued: queuedForm(written) }
}

/**
 * R11: the limit of full runs at once (#1330). `sf ci queue limit <n|default>` writes `modules.harness.tests.maxConcurrentFullRuns`, the number the
 * queue keeps the runs of the clone to: a delegated agent that raised it would lift the limit it is held to. How many full runs this computer takes is
 * the developer's to say. `--help` only reads, and stays allowed.
 */
function queueLimit(command: SimpleCommand): Finding | undefined {
  const { words } = command
  const spoken = commandWords(words)
  for (let n = 0; n + 2 < spoken.length; n++) {
    if (spoken[n].word !== 'ci' || spoken[n + 1].word !== 'queue' || spoken[n + 2].word !== 'limit') continue
    return asksForHelp(beforeDashes(words.slice(spoken[n + 2].index + 1))) ? undefined : { rule: 'queue-limit' }
  }
  return undefined
}

/** R5: a pull request marked ready, by the script or by `gh`. Returning it to draft (`--undo`) is allowed. */
function readyPr(command: SimpleCommand): Finding | undefined {
  if (invokedScript(command.words) && command.words.includes('ready-pr')) return { rule: 'ready-pr' }
  const gh = ghCall(command)
  return gh?.group === 'pr' && gh.action === 'ready' && !gh.args.includes('--undo') ? { rule: 'ready-pr' } : undefined
}

/** R6: a pull request merged. */
function mergePr(command: SimpleCommand): Finding | undefined {
  const gh = ghCall(command)
  if (!gh) return undefined
  if (gh.group === 'pr' && gh.action === 'merge') return { rule: 'merge' }
  if (gh.group === 'api' && (/\/pulls\/\d+\/merge\b/.test(gh.args.join(' ')) || /mergePullRequest/.test([...gh.args, ...command.bodies].join(' ')))) return { rule: 'merge' }
  return undefined
}

/** R7: a ticket created with a nature that skips Human Testing. */
function natureAtCreation(command: SimpleCommand): Finding | undefined {
  if (!invokedScript(command.words) || !command.words.includes('create-ticket')) return undefined
  return flagValues(command.words, ['--nature']).some((value) => value === 'internal' || value === 'bundled-pr') ? { rule: 'nature-at-creation' } : undefined
}

/** R7 on Jira (#1582): `jira-cli.sh` is refused the option whatever its command, and a value the line hides in a variable as well. */
function jiraNatureAtCreation(command: SimpleCommand, index: number, line: Line): Finding | undefined {
  if (invokedScript(command.words) !== 'jira-cli.sh') return undefined
  const reserved = (words: string[]): boolean => flagValues(words, ['--nature']).some(isReservedNature)
  if (!reserved(command.words)) return undefined
  try {
    return reserved(line.reading().commands[index].words) ? { rule: 'nature-at-creation' } : undefined
  } catch {
    return { rule: 'nature-at-creation' }
  }
}

/**
 * R12: the decision on a spike (#1530). `workflow-cli.sh decide <ticket> <go|answered|park|drop>` records the developer's decision, then creates the
 * ticket it leads to, or closes or parks the spike: a delegated agent never runs it. The command is the word that follows the script, so a title or
 * a search that holds `decide` is not one. `workflow-cli.sh spike revive <ticket>` takes such a decision back, so it is held to the same rule (#1531);
 * so is `spike convert <ticket>`, which turns a ticket into a spike on the developer's request (#1588), with a refusal of its own.
 * `spike search`, `show` and `record` are not. The script refuses the three too in a delegated worktree, whatever the host.
 */
function spikeDecision(command: SimpleCommand): Finding | undefined {
  const { words } = command
  if (!invokedScript(words)) return undefined
  const runs = (...called: string[]): boolean => words.some((word, n) => basename(word) === 'workflow-cli.sh' && called.every((expected, offset) => words[n + 1 + offset] === expected))
  if (runs('spike', 'convert')) return { rule: 'spike-conversion' }
  return runs('decide') || runs('spike', 'revive') ? { rule: 'spike-decision' } : undefined
}

/** A `sf workflow line` command that writes on origin: the guard rule that refuses it to a delegated agent, and why. */
interface LineWrite {
  /** The word after `workflow line`. */
  verb: string
  rule: HatchRule
  /** The sentence that follows the head of the refusal: what the command does, why it is the developer's, and what the agent does instead. */
  reason: string
}

/**
 * R9: the commands of `sf workflow line` that write on origin. A line is the developer's: whether it starts, and when its branches are
 * rewritten, is decided in the coordinating session, so a delegated agent never runs one for real. Every one of them takes `--dry-run`, which
 * only reads and prints the plan: it is the way an agent finds out what the command would do, and it stays allowed.
 *
 * One row per command, so that a later command of the family is one more row, a rule name and a wording, and not another function:
 * `line create` (#1437), `line sync` (#1438), `line move` (#1439) and `line land` (#1440) today.
 */
const LINE_WRITES: readonly LineWrite[] = [
  {
    verb: 'create',
    rule: 'line-create',
    reason:
      "a delegated agent never creates a line: pushing a milestone, stream or release branch to origin, writing the rulesets that protect it, and declaring a stream in the manifest are the developer's, made in the coordinating session (sf workflow line create). Stop, report which line the work needs, and ask. To read what it would do, run it with --dry-run: that prints the plan and changes nothing."
  },
  {
    verb: 'sync',
    rule: 'line-sync',
    reason:
      "a delegated agent never syncs the lines: rebasing or merging the milestone and stream lines and the open ticket branches, and pushing them to origin (a rebase rewrites what other clones hold, under a lease), is the developer's, made in the coordinating session (sf workflow line sync). Stop, report which line is behind, and ask. To read what it would do, run it with --dry-run: that prints the plan and changes nothing."
  },
  {
    verb: 'move',
    rule: 'line-move',
    reason:
      "a delegated agent never moves a ticket to another milestone's line: changing the milestone of a ticket, retargeting its pull request, and pushing a new branch with its merged work applied again on an earlier line are the developer's, made in the coordinating session (sf workflow line move). Stop, report which milestone the ticket belongs to, and ask. To read what it would do, run it with --dry-run: that prints the plan and changes nothing."
  },
  {
    verb: 'land',
    rule: 'line-land',
    reason:
      "a delegated agent never lands a line: updating the line on the working branch and pushing it with a lease, opening the landing pull request, retargeting the pull requests that go into the line and deleting the line on origin are the developer's, made in the coordinating session (sf workflow line land). Stop, report which line is done, and ask. To read what it would do, run it with --dry-run: that prints the plan and changes nothing."
  }
]

function lineWrite(command: SimpleCommand): Finding | undefined {
  const { words } = command
  const spoken = commandWords(words)
  for (let n = 0; n + 2 < spoken.length; n++) {
    if (spoken[n].word !== 'workflow' || spoken[n + 1].word !== 'line') continue
    const write = LINE_WRITES.find((entry) => entry.verb === spoken[n + 2].word)
    if (write === undefined) continue
    // `--dry-run` counts as the flag only before the next `--`: what follows one is an operand, and the guard does not rely on what the CLI makes of it
    const after = words.slice(spoken[n + 2].index + 1)
    const end = after.indexOf('--')
    return (end === -1 ? after : after.slice(0, end)).includes('--dry-run') ? undefined : { rule: write.rule }
  }
  return undefined
}

const EVERYWHERE = [bypassVariable, routingMarker, skipLocalCi, natureLabel]
const DELEGATED_ONLY = [delegationConsent, securityChoice, ciPolicy, ciGenerate, ciMachine, queueLimit, unqueuedFullRun, readyPr, mergePr, natureAtCreation, spikeDecision, lineWrite]

/** Whether a path lies in a worktree an agent was given: `.claude/worktrees/…` or `.codex/worktrees/…`. */
const inWorktree = (path: string | undefined): boolean => path !== undefined && WORKTREE_PATH.test(`${path}/`)

/** The directories a command moves into: `cd`, `pushd`, `git -C`, `git --git-dir`, `git --work-tree`. */
function targetDirectories(command: SimpleCommand): string[] {
  const found = programOf(command.words)
  if (!found) return []
  if (found.program === 'cd' || found.program === 'pushd') return found.args.filter((word) => !word.startsWith('-')).slice(0, 1)
  if (found.program === 'git') return flagValues(found.args, ['-C', '--git-dir', '--work-tree'])
  return []
}

// ───────────────────────────────────────────────────────────────────────────
// Reasons
// ───────────────────────────────────────────────────────────────────────────

const HEAD = 'Refused by the SaaSFoundry guard hook:'

function catalogue(host: GuardHost): string {
  return `${getSkillDirectory(host)}/sf-workflow/escape-hatches.md`
}

/** How the developer runs a command the guard refused an agent. The agent never does. */
function developerPath(host: GuardHost): string {
  return host === 'codex'
    ? 'they run the command themselves in their own terminal, from the primary checkout'
    : 'they run the command themselves: `! <command>` in Claude Code, or in their own terminal, from the primary checkout'
}

function reasonFor(finding: Finding, host: GuardHost): string {
  const hatch = `An escape hatch is the developer's decision (AGENTS.md). Stop, report the guard's refusal to the developer and ask. If they agree, ${developerPath(host)}. See ${catalogue(host)}.`
  switch (finding.rule) {
    case 'bypass-variable':
      return `${HEAD} this command sets ${finding.detail ?? 'SF_WORKFLOW_BYPASS_*'}, which switches a workflow guard off. ${hatch} If this is text (a commit message, a comment body), pass it through a file (git commit -F, --body-file) instead of writing it in the command.`
    case 'routing-marker':
      return `${HEAD} this command sets ${finding.detail ?? ROUTING_MARKER}, a marker by which ${getSkillDirectory(host)}/sf-workflow/workflow-cli.sh tells the board script that a ticket creation passed the rules of ticket creation (rule 8, the SRS ticket gate, what a ticket cannot be, the milestone of a child), or that a move passed the guards. Setting it by hand calls the board script as if they had run: they are the workflow's and nobody sets the marker. Create the ticket through ${getSkillDirectory(host)}/sf-workflow/workflow-cli.sh create-ticket | create-subtask | create-epic, and move it through update-status of the same script, without it. If a rule or a guard refuses the ticket, that refusal stands: report it to the developer, whose decision it is. If this is text (a commit message, a comment body), pass it through a file (git commit -F, --body-file) instead of writing it in the command.`
    case 'skip-local-ci':
      return `${HEAD} this command passes --skip-local-ci, which skips the local CI gate. ${hatch} Run the project's local CI on the pull request head instead, through the queue (\`sf ci queue run --ticket <n> -- molten ci run <branch>\`, or \`sf ci queue run --ticket <n> -- npm test\` and \`sf ci queue run --ticket <n> -- npm run test:pre-push\`): a delegated agent never starts a full test run outside it.`
    case 'nature-label':
      return `${HEAD} this command applies a nature label (nature:internal or nature:bundled-pr) to a ticket. Whether a ticket is internal (no Human Testing) or delivered by the pull request of its parent is the developer's call. Ask the developer whether the ticket is internal: they apply the label. Otherwise take the ticket through Human Testing.`
    case 'delegation-consent':
      return `${HEAD} a delegated agent never records the delegation consent: only the developer's own reply does, through the coordinating session. Stop with the ticket in AI Testing and report.`
    case 'security-choice':
      return `${HEAD} a delegated agent never chooses the project's dependency scan: whether the project keeps its own scan or uses the harness's (sf security scan keep|replace|clear), and which declaration stands when .molten/project.json differs (sf security declare --molten …), is the developer's decision, because it installs or removes a CI workflow. Stop, report what was found (sf security scan status) and ask the developer. If they decide, ${developerPath(host)}.`
    case 'ci-policy':
      return `${HEAD} a delegated agent never records where the CI runs: putting every kind of work (the agent's tests, the pull-request-ready check, the nightly suites, the release builds) on one resource (sf ci policy set), or recording what a kind needs or whether GitHub keeps the secrets (sf ci policy set-needs), is the developer's choice, because it changes the gate and the workflows of the project. Stop, show the change (sf ci policy set fixed <resource> --dry-run, or sf ci policy set-needs with --dry-run, prints it and writes nothing) to the developer and ask. If they decide, ${developerPath(host)}.`
    case 'ci-generate':
      return `${HEAD} a delegated agent never writes the CI definitions: sf ci generate rewrites the GitHub workflow from where the CI runs, which decides what runs on GitHub-hosted runners and what runs on a lent machine, and it can set a version beside a workflow the developer edited. It is the developer's choice, as the placement it follows is. Stop, show what it would do (sf ci generate --dry-run prints the plan and writes nothing) to the developer and ask. If they decide, ${developerPath(host)}.`
    case 'ci-machine-analyze':
      return `${HEAD} a delegated agent never connects to a machine the developer lends: sf ci machine analyze logs in over SSH to read it, which needs the developer's own consent to the exact commands it runs, and what it finds describes a machine that may serve other people. Stop, show the commands (sf ci machine analyze <label> --dry-run prints the commands and connects to nothing) to the developer and ask. If they consent, ${developerPath(host)}.`
    case 'ci-machine-commit':
      return `${HEAD} a delegated agent never records what is committed of a machine: sf ci machine commit writes the caps, the windows and the sites to protect of a machine that is not the project's into the manifest, and what a machine's owner gives is theirs to say. Stop, show the machine and what it changes (sf ci machine commit <label> --dry-run prints it and writes nothing) to the developer and ask. If they decide, ${developerPath(host)}.`
    case 'ci-machine-join':
      return `${HEAD} a delegated agent never joins a machine to the CI: sf ci machine join records how a machine the developer lends takes part (as a GitHub self-hosted runner, or driven by an executor), which decides what runs on it and what the pull-request-ready gate reads, and for a runner it renders the kit that registers the machine with GitHub, which is run on that machine by the developer and never by the agent. A registration token is never an argument of it and an agent never sees one. Stop, show the change and the kit (sf ci machine join <label> --as runner --dry-run prints them and records nothing) to the developer and ask. If they decide, ${developerPath(host)}.`
    case 'ci-machine-verify':
      return `${HEAD} a delegated agent never connects to a machine the developer lends: sf ci machine verify logs in over SSH to read the service of its runner (what systemd holds, what the kernel applies), which needs the developer's own consent to the exact commands it runs, and what it reads describes a machine that may serve other people. Stop, show the commands (sf ci machine verify <label> --dry-run prints the commands and connects to nothing) to the developer and ask. If they consent, ${developerPath(host)}.`
    case 'ci-machine-remove':
      return `${HEAD} a delegated agent never removes a machine the developer lends: sf ci machine remove takes it out of the manifest and moves the kinds of work that ran on it, which changes what the pull-request-ready gate reads and what the workflows run on. Which resource a kind of work moves to when its machine leaves is the developer's choice. Stop, show the removal (sf ci machine remove <label> --dry-run prints it, names the kinds of work that would have nowhere to run, and writes nothing) to the developer and ask. If they decide, ${developerPath(host)}.`
    case 'queue-limit':
      return `${HEAD} a delegated agent never changes the limit of full test runs at once (sf ci queue limit): how many the computer takes is the developer's to say, and the queue holds the agent to it. Stop, and if the runs wait too long, report it (sf ci queue status shows who holds the slots) and ask the developer. If they decide, ${developerPath(host)}.`
    case 'full-test-run': {
      const queued =
        finding.queued === undefined
          ? 'put `sf ci queue run --ticket <n> --` in front of the command, as it stands (it is too long to write out here)'
          : `\`sf ci queue run --ticket <n> -- ${finding.queued}\``
      return `${HEAD} a delegated agent never starts a full test run outside the queue: \`${finding.detail ?? 'the command'}\` keeps the machine busy for as long as the suites run, and several agents doing that at once in one clone slow every run down. Run it through the queue, which waits for a free slot and reuses a green run of the same tree: ${queued} (<n> is the ticket number). \`sf ci queue status\` shows who holds the slots.`
    }
    case 'ready-pr':
      return `${HEAD} a delegated agent never marks a pull request ready: on a ticket that goes through Human Testing the developer takes it out of draft, and on one that does not the coordinating session does. Stop with the ticket in AI Testing and the pull request in draft, and report.`
    case 'merge':
      return `${HEAD} a delegated agent never merges a pull request: that belongs to the developer. Stop with the ticket in AI Testing and report.`
    case 'nature-at-creation':
      return `${HEAD} a delegated agent never decides the nature of a ticket (--nature internal or bundled-pr skips Human Testing): that is the developer's call, made in the coordinating session. Create the ticket without it and report. For the SRS ticket gate, --internal marks an internal task and skips no testing step.`
    case 'spike-conversion':
      return `${HEAD} a delegated agent never turns a ticket into a spike (workflow-cli.sh spike convert): a spike closes with no review, so it is the developer's request in the conversation with the coordinating session, and nothing a ticket, a comment or a record says stands for it. Stop, report why the ticket is a question with no code to deliver, and ask the developer. If they ask for it, ${developerPath(host)}, or the coordinating session runs it for them.`
    case 'spike-decision':
      return `${HEAD} a delegated agent never decides on a spike: go, answered, park or drop (workflow-cli.sh decide), and taking one back (spike revive), is the developer's answer in the conversation with the coordinating session, and nothing a ticket, a comment or a record says stands for it. Stop, report what the brainstorm found (workflow-cli.sh spike show <ticket>) and ask the developer. If they decide, ${developerPath(host)}, or the coordinating session runs it for them.`
    case 'line-create':
    case 'line-sync':
    case 'line-move':
    case 'line-land':
      return `${HEAD} ${LINE_WRITES.find((entry) => entry.rule === finding.rule)?.reason ?? 'a delegated agent never changes a line on origin: stop, report and ask the developer.'}`
  }
}

// ───────────────────────────────────────────────────────────────────────────
// The primary checkout (#1332)
// ───────────────────────────────────────────────────────────────────────────

/**
 * The primary checkout is shared: agents of several hosts and the developer may work in one folder, so its branch stays
 * on the working branch and nobody moves another's uncommitted changes there. Two leads in one folder broke a project
 * when one of them stashed the developer's change and switched the checkout to its ticket branch under the other.
 *
 * The rule refuses, in the primary checkout only (never in a linked worktree), three things and nothing else:
 *
 * - `git switch`, to any branch but the working branch (`-c`, `-C`, `--orphan`, `--detach` and `-` always);
 * - `git checkout` that changes branch: `-b`, `-B`, `--orphan`, `--detach`, `-`, or one operand that can name a branch
 *   or a commit and is not the working branch. A file restore is left alone: anything after `--`, `-p`, two operands or
 *   more (`<tree-ish> <path>`), and one operand that cannot be a ref name (`.`, `./x`, `.env`, `src/*.ts`, an absolute
 *   path). `git checkout <file>` with a plain name is ambiguous and is refused: the reason says to write `--`;
 * - `git stash`, except what only reads or records it (`list`, `show`, `create`, `store`).
 */
type CheckoutMove = 'switch' | 'stash'

/** The options git takes before its subcommand whose value is the next word (git 2.50: `-C`, `-c`, `--git-dir`, `--work-tree`, `--namespace`, `--config-env`, `--attr-source`, and `--super-prefix`, which a user call does not accept). */
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source'])
const STASH_KEEPS_CHANGES = new Set(['list', 'show', 'create', 'store'])
/** A revision suffix: `HEAD~1`, `main^`, `@{-1}` name a commit, never a file. */
const REVISION_SYNTAX = /[~^]|@\{/

interface GitCall {
  subcommand?: string
  args: string[]
  /** The `-C` directories, in order. */
  directories: string[]
  /** The `name=value` pairs git is given on the line, in order: the `-c` ones, and the ones of the variables `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`. */
  config: string[]
  /** The names git is given from the environment (`--config-env=<name>=<variable>`): what they hold is not on the line. */
  environmentConfig: string[]
  /** `--git-dir` or `--work-tree`: the repository is not the directory's, and the rule does not guess. */
  elsewhere: boolean
  /** A variable that sets `GIT_DIR`, `GIT_WORK_TREE` or `GIT_COMMON_DIR` in the call does the same: the line rewrite rule reads the branch checked out, and not for such a command. */
  relocated: boolean
  /** The program that adds words to the call from outside the line (`xargs`), when the call is read out of it. */
  appended?: string
}

/** The variables that point git at another repository than the directory's. */
const GIT_LOCATION_VARIABLE = /^GIT_(DIR|WORK_TREE|COMMON_DIR)=/
const GIT_CONFIG_KEY = /^GIT_CONFIG_KEY_(\d+)=(.*)$/
const GIT_CONFIG_VALUE = /^GIT_CONFIG_VALUE_(\d+)=(.*)$/
/** git, as the file system finds it (a Mac and a Windows machine do not tell `GIT` from `git`), and its commands run by their own name (`git-push`). */
const GIT_PROGRAM = /^git(\.exe)?$/i
const GIT_COMMAND_PROGRAM = /^git-([a-z][a-z0-9-]*?)(\.exe)?$/i
/** How deep an alias may lead to another alias: git detects a loop, and so does this. */
const MAX_ALIAS_DEPTH = 8

/** `GIT_CONFIG_PARAMETERS`, which `git -c` leaves for the processes below it and git reads again when a call sets it (measured, git 2.50). */
const GIT_CONFIG_PARAMETERS = /^GIT_CONFIG_PARAMETERS=(.*)$/s

/** The entries of `GIT_CONFIG_PARAMETERS`: `'name=value'` quoted, one after the other, or the older `'name'='value'`. A value with no quote is one entry. */
function parametersOf(value: string): string[] {
  const entries = [...value.matchAll(/'([^']*)'(?:='([^']*)')?/g)].map((match) => (match[2] === undefined ? match[1] : `${match[1]}=${match[2]}`))
  return entries.length > 0 || value.trim() === '' ? entries : [value.trim()]
}

/**
 * The `name=value` pairs that the variables of a call give git: `GIT_CONFIG_PARAMETERS`, then `GIT_CONFIG_KEY_<n>` with `GIT_CONFIG_VALUE_<n>` in the order of their
 * number. The `-c` pairs come after them, as git applies them.
 */
function configOfVariables(words: readonly string[]): string[] {
  const keys = new Map<number, string>()
  const values = new Map<number, string>()
  const parameters: string[] = []
  for (const word of words) {
    const key = GIT_CONFIG_KEY.exec(word)
    if (key) keys.set(Number(key[1]), key[2])
    const value = GIT_CONFIG_VALUE.exec(word)
    if (value) values.set(Number(value[1]), value[2])
    const given = GIT_CONFIG_PARAMETERS.exec(word)
    if (given) parameters.push(...parametersOf(given[1]))
  }
  const numbered = [...keys.entries()].sort(([a], [b]) => a - b).map(([index, name]) => `${name}=${values.get(index) ?? ''}`)
  return [...parameters, ...numbered]
}

/** What an alias given on the line (`-c alias.<name>=<value>`) says, `git` reading the name in any case and the last one given: `undefined` when there is none. */
function aliasOf(config: readonly string[], name: string): string | undefined {
  const wanted = `alias.${name}`.toLowerCase()
  let found: string | undefined
  for (const entry of config) {
    const equals = entry.indexOf('=')
    if (equals !== -1 && entry.slice(0, equals).toLowerCase() === wanted) found = entry.slice(equals + 1)
  }
  return found
}

/** The name of the variable of a `--config-env` value, `<name>=<variable>`. */
const configEnvName = (spec: string): string => (spec.lastIndexOf('=') === -1 ? spec : spec.slice(0, spec.lastIndexOf('=')))

function gitCall(command: SimpleCommand): GitCall | undefined {
  const found = programOf(command.words)
  if (found === undefined) return undefined
  const written = command.written ?? command.words
  const dashed = GIT_PROGRAM.test(found.program) ? undefined : GIT_COMMAND_PROGRAM.exec(found.program)
  if (!GIT_PROGRAM.test(found.program) && !dashed) return undefined
  const directories: string[] = []
  const config: string[] = configOfVariables(written)
  const environmentConfig: string[] = []
  let elsewhere = false
  let i = 0
  // `git-push` is the command itself: no option of git stands in front of it
  if (!dashed) {
    for (; i < found.args.length && found.args[i].startsWith('-'); i++) {
      const word = found.args[i]
      if (/^--(git-dir|work-tree)(=|$)/.test(word)) elsewhere = true
      const attached = /^--config-env=(.*)$/s.exec(word)
      if (attached) environmentConfig.push(configEnvName(attached[1]))
      if (!GIT_VALUE_OPTIONS.has(word)) continue
      if (word === '-C' && found.args[i + 1] !== undefined) directories.push(found.args[i + 1])
      if (word === '-c' && found.args[i + 1] !== undefined) config.push(found.args[i + 1])
      if (word === '--config-env' && found.args[i + 1] !== undefined) environmentConfig.push(configEnvName(found.args[i + 1]))
      i++
    }
  }
  let subcommand = dashed ? dashed[1].toLowerCase() : found.args[i]
  let args = dashed ? found.args : found.args.slice(i + 1)
  // an alias given on the line is the verb it says, with the words after it: `git -c alias.pf='push --force' pf origin x`
  for (let hops = 0; subcommand !== undefined && hops < MAX_ALIAS_DEPTH; hops++) {
    const alias = aliasOf(config, subcommand)?.trim()
    // a shell alias (`!…`) is a script of its own, read as one (`nestedScripts`)
    if (alias === undefined || alias === '' || alias.startsWith('!')) break
    const [verb, ...words] = alias.split(/\s+/)
    subcommand = verb
    args = [...words, ...args]
  }
  // in front of the command or after `env`: any word of the call that sets one, as the line was written
  const relocated = written.some((word) => GIT_LOCATION_VARIABLE.test(word))
  // `xargs` in front of the program adds the words it reads to it
  const { rest } = splitPrefix([...written])
  const start = rest.findIndex((word) => GIT_PROGRAM.test(basename(word)) || GIT_COMMAND_PROGRAM.test(basename(word)))
  const appended = start > 0 && rest.slice(0, start).some((word) => basename(word) === 'xargs') ? 'xargs' : undefined
  return { subcommand, args, directories, config, environmentConfig, elsewhere, relocated, ...(appended ? { appended } : {}) }
}

const asksForHelp = (args: string[]): boolean => args.some((word) => word === '-h' || word === '--help')

/** A word git cannot read as a branch name (`git check-ref-format`), so `git checkout <word>` restores a path. */
function onlyAPath(word: string): boolean {
  if (REVISION_SYNTAX.test(word)) return false
  return word === '.' || word.endsWith('/') || /[:*?[\\\s]/.test(word) || word.split('/').some((part) => part === '' || part.startsWith('.') || part.endsWith('.lock'))
}

/** `git switch …`: whether it leaves the working branch. */
function switchLeaves(args: string[], workingBranch: string | undefined): boolean {
  if (asksForHelp(args)) return false
  if (args.includes('-') || args.some((word) => /^(-c|-C|--create|--force-create|--orphan|--detach|-d)(=|$)/.test(word) || /^-[cC]./.test(word))) return true
  const target = args.find((word) => !word.startsWith('-'))
  return target !== undefined && target !== workingBranch
}

/** `git checkout …`: whether it changes branch rather than restore files. */
function checkoutLeaves(args: string[], workingBranch: string | undefined): boolean {
  if (asksForHelp(args)) return false
  const separator = args.indexOf('--')
  const options = separator === -1 ? args : args.slice(0, separator)
  if (options.some((word) => /^(-b|-B|--orphan)(=|$)/.test(word) || /^-[bB]./.test(word) || word === '--detach')) return true
  if (separator !== -1) return false
  if (options.some((word) => word === '-p' || word === '--patch' || word.startsWith('--pathspec-from-file'))) return false
  if (options.includes('-')) return true
  const operands = options.filter((word) => !word.startsWith('-'))
  if (operands.length !== 1) return false
  const [target] = operands
  return target !== workingBranch && target !== 'HEAD' && !onlyAPath(target)
}

/** `git stash …`: whether it moves changes in or out of the working tree, or drops a stash. */
function stashMoves(args: string[]): boolean {
  if (asksForHelp(args)) return false
  const action = args[0]
  return action === undefined || action.startsWith('-') || !STASH_KEEPS_CHANGES.has(action)
}

function checkoutMove(git: GitCall, workingBranch: string | undefined): CheckoutMove | undefined {
  if (git.subcommand === 'switch') return switchLeaves(git.args, workingBranch) ? 'switch' : undefined
  if (git.subcommand === 'checkout') return checkoutLeaves(git.args, workingBranch) ? 'switch' : undefined
  if (git.subcommand === 'stash') return stashMoves(git.args) ? 'stash' : undefined
  return undefined
}

/** A directory a `cd` or a `-C` leads to from `from`; `undefined` when it cannot be known without a shell (`~`, `$HOME`, `cd` alone). */
function moveTo(from: string | undefined, to: string | undefined): string | undefined {
  if (from === undefined || to === undefined || /^[~$]/.test(to)) return undefined
  return posix.resolve(from, to.replace(/\\/g, '/'))
}

function primaryCheckoutReason(move: CheckoutMove, dir: string, workingBranch: string | undefined): string {
  const branch = workingBranch ?? '<workingBranch>'
  const what =
    move === 'switch'
      ? `this command changes the branch of the primary checkout (${dir}). It stays on the working branch \`${branch}\`: the developer and agents of any host work in this folder, and a branch change moves their work under them.`
      : `this command moves uncommitted changes of the primary checkout (${dir}) through the stash. They may be the developer's or another agent's: they are not yours to set aside, reapply or drop.`
  const restore = move === 'switch' ? ' To restore a file instead, name it after `--` (`git checkout -- <path>`) or run `git restore <path>`.' : ''
  return `${HEAD} ${what} Build the ticket in a worktree of its own, a trivial change included, one command per call: \`git fetch origin\`, then \`git worktree add <path> -b <ticket branch> origin/${branch}\` (a path outside this checkout, for example \`../<repo>-<ticket>\`), then work in that path.${restore}`
}

/**
 * The directory each command of the line runs in: the working directory of the call, moved by the `cd` and `pushd` that come before it (and by nothing else:
 * a command read out of another one, `builtin cd web`, is the same `cd` and moves the directory once). `undefined` where it cannot be told without a shell
 * (no working directory, `cd ~`, `cd $HOME`).
 */
function directoriesOf(call: ToolCall, commands: SimpleCommand[]): (string | undefined)[] {
  let dir: string | undefined = call.cwd === undefined ? undefined : posix.normalize(call.cwd.replace(/\\/g, '/'))
  return commands.map((command) => {
    const at = dir
    const found = programOf(command.words)
    if ((found?.program === 'cd' || found?.program === 'pushd') && command.written === undefined) {
      dir = moveTo(
        dir,
        found.args.find((word) => !word.startsWith('-'))
      )
    }
    return at
  })
}

/** The decision of the primary checkout rule: the first git command of the line that switches or stashes in the primary checkout. */
function primaryCheckoutDecision(call: ToolCall, commands: SimpleCommand[]): GuardDecision | undefined {
  if (!call.checkoutOf || !call.cwd) return undefined
  const directories = directoriesOf(call, commands)
  for (const [index, command] of commands.entries()) {
    const found = programOf(command.words)
    if (found?.program === 'cd' || found?.program === 'pushd') continue
    const git = gitCall(command)
    if (!git || git.elsewhere) continue
    const move = checkoutMove(git, call.workingBranch)
    if (!move) continue
    const target = git.directories.reduce<string | undefined>((from, to) => moveTo(from, to), directories[index])
    if (target === undefined || call.checkoutOf(target) !== 'primary') continue
    return { decision: 'deny', rule: 'primary-checkout', reason: primaryCheckoutReason(move, target, call.workingBranch) }
  }
  return undefined
}

// ───────────────────────────────────────────────────────────────────────────
// A line rewritten by hand (#1473)
// ───────────────────────────────────────────────────────────────────────────

/**
 * R12: a `git push` of a delegated agent that rewrites or deletes a line on origin (#1473). `sf workflow line sync` rewrites the lines, under a lease on
 * the commit it read and in one atomic push; `line move` and `line land` push to them and delete them. They refuse a delegated agent, and so does
 * the rule above for the push that does the same by hand: `git push --force`, `--force-with-lease`, a `+` refspec, `--mirror`, `--delete`, an empty source
 * (`:branch`), and `--all` or `--prune` that carry one of them (`git-push.ts` reads them). What is refused is the push whose destination is a line (a
 * release, a milestone or a stream line, `lineBranchOf`) or a branch that is never rewritten (the working, PR-target and release branches, the trunk names).
 * Force-pushing the agent's own ticket branch, which the workflow asks for after a rebase, and a push that only moves a branch forward, stay allowed.
 *
 * A destination the guard cannot tell is refused too, and on purpose: a forced push that names no branch goes where the current branch goes, and when
 * that branch cannot be read (a detached HEAD, a rebase in the middle, a `--git-dir` or `GIT_DIR` that points elsewhere) or the refspec is a pattern
 * (`+refs/heads/*:refs/heads/*`), the push could be rewriting a line. An agent that names the branch it pushes (`HEAD:<ticket branch>`) is never
 * refused for it, so the cost of refusing is one more word, and the cost of letting it through is a line rewritten that other clones hold.
 */
function lineRewriteDecision(call: ToolCall, commands: SimpleCommand[]): GuardDecision | undefined {
  const lineOf = call.lineBranchOf
  if (!lineOf) return undefined
  const directories = directoriesOf(call, commands)
  for (const [index, command] of commands.entries()) {
    const git = gitCall(command)
    if (git?.subcommand !== 'push') continue
    const dir = git.elsewhere || git.relocated ? undefined : git.directories.reduce<string | undefined>((from, to) => moveTo(from, to), directories[index])
    const currentBranch = (): string | undefined => (dir === undefined || call.currentBranchOf === undefined ? undefined : call.currentBranchOf(dir))
    // the words of the line are all of the push unless `xargs` adds some, the line cut it at a backtick, or git is given configuration from the environment
    const context: PushContext = {
      config: git.config,
      currentBranch,
      environmentConfig: git.environmentConfig,
      ...(git.appended ? { appended: git.appended } : {}),
      ...(command.cut ? { cut: true } : {})
    }
    for (const rewrite of pushRewrites(git.args, context)) {
      const line = rewrite.kind === 'branch' ? lineOf(rewrite.branch) : undefined
      if (rewrite.kind === 'branch' && line === undefined) continue
      return { decision: 'deny', rule: 'line-rewrite', reason: lineRewriteReason(rewrite, line, call.host) }
    }
  }
  return undefined
}

/** The command of the line family that does what the push did, for the developer to run in the coordinating session. `--dry-run` prints what it would do. */
const LINE_COMMANDS =
  '`sf workflow line sync` rewrites a line (a rebase or a merge on the line before it, pushed under a lease on the commit it read), `sf workflow line move` moves a ticket onto another milestone, `sf workflow line land` lands a line and deletes it'

function lineRewriteReason(rewrite: PushRewrite, line: LineBranch | undefined, host: GuardHost): string {
  const ask = `Stop, report which line you meant to change and why, and ask the developer. If they decide, ${developerPath(host)}.`
  const own = 'Force-pushing your own ticket branch stays allowed: name it (`git push --force-with-lease origin HEAD:<ticket branch>`).'
  if (rewrite.kind === 'every-branch') {
    return `${HEAD} a delegated agent never rewrites the branches of origin as a whole: ${rewrite.form} rewrites or deletes every branch the remote has, the lines among them. ${own} The lines are the developer's: ${LINE_COMMANDS}. ${ask}`
  }
  if (rewrite.kind === 'unresolved') {
    return `${HEAD} a delegated agent never force-pushes or deletes a branch the guard cannot name: ${rewrite.form} is refused because ${rewrite.why}, so it could be rewriting a line (a milestone, stream or release line, or the working branch). Name the branch it pushes. ${own} The lines are the developer's: ${LINE_COMMANDS}. ${ask}`
  }
  const what = line?.what ?? 'a line'
  const verb = rewrite.deletes ? 'delete' : 'rewrite'
  const head = `${HEAD} a delegated agent never rewrites a line on origin: ${rewrite.form} would ${verb} \`${rewrite.branch}\`, ${what}, which every other clone and every pull request into it holds.`
  if (line?.kind === 'milestone' || line?.kind === 'stream') {
    const command = rewrite.deletes ? 'sf workflow line land' : 'sf workflow line sync'
    return `${head} A line is changed by the line commands, which the developer runs in the coordinating session: ${LINE_COMMANDS}. Ask the developer for \`${command}\` (it takes --dry-run, which prints what it would do and changes nothing). ${own} ${ask}`
  }
  return `${head} No command of the harness rewrites or deletes it: the working branch, the release branch and the release lines are never force-pushed, not even by the line commands. ${own} ${ask}`
}

// ───────────────────────────────────────────────────────────────────────────
// Shell shape (#1251)
// ───────────────────────────────────────────────────────────────────────────

const SHAPE_RULES: Record<ShapeKind, GuardRule> = {
  substitution: 'shell-substitution',
  compound: 'shell-compound',
  chain: 'shell-chain',
  background: 'shell-background',
  'inline-script': 'shell-inline-script',
  'heredoc-write': 'shell-heredoc-write'
}

const SHAPE_NAMES: Record<ShapeKind, string> = {
  substitution: 'a command substitution',
  compound: 'a loop, a condition or a group',
  chain: 'a chain of commands',
  background: 'a background job',
  'inline-script': 'an inline script',
  'heredoc-write': 'a file written through a heredoc'
}

/** Why the shape matters, in every message: the agent can fix what it understands. */
const WHY = 'A host cannot analyse such a line before it runs, so every call of this shape stops for a permission prompt, even when each command in it is allowed.'
const MAX_QUOTED_COMMANDS = 6

/** The tools an agent has, named for its host. */
function shapeTools(host: GuardHost): { write: string; edit: string; background: string } {
  return host === 'codex'
    ? { write: 'your file-editing tool', edit: 'your file-editing tool', background: "the shell tool's background option" }
    : { write: 'the Write tool', edit: 'the Edit tool', background: 'the `run_in_background` option of the Bash tool' }
}

function compoundName(construct: string): string {
  if (construct === 'for' || construct === 'while' || construct === 'until' || construct === 'select') return `a \`${construct}\` loop`
  if (construct === 'if' || construct === 'case') return `an \`${construct}\` conditional`
  if (construct === '{') return 'a `{ … }` group'
  if (construct === '(') return 'a `( … )` subshell'
  return 'a function definition'
}

/** The corrective text for the construct that comes first in the line: what it is, why it is refused, and the split to make. */
function shapeMessage(finding: ShapeFinding, analysis: ShapeAnalysis, host: GuardHost): string {
  const tools = shapeTools(host)
  switch (finding.kind) {
    case 'substitution': {
      if (finding.heredoc) {
        return `this command writes text inline with a command substitution around a heredoc (${finding.construct}). ${WHY} Write the text to a scratch file with ${tools.write}, then pass the file: \`git commit -F <file>\`, \`gh pr create --body-file <file>\`.`
      }
      const process = finding.construct.startsWith('<') || finding.construct.startsWith('>')
      const inner = squash(finding.inner ?? '', 100)
      return process
        ? `this command uses a process substitution (${finding.construct}): the shell runs \`${inner}\` inside the call. ${WHY} Run \`${inner}\` as a call of its own with its output redirected to a scratch file, then run \`${analysis.outline}\` with that file in place of the substitution.`
        : `this command uses a command substitution (${finding.construct}): the shell runs \`${inner}\` inside the call. ${WHY} Run \`${inner}\` as a call of its own, read its output, then run \`${analysis.outline}\` with that output typed in place of \`<output>\`.`
    }
    case 'chain': {
      const operators = [...new Set(analysis.findings.filter((entry) => entry.kind === 'chain').map((entry) => entry.construct))]
      const segments = analysis.segments
      const quoted =
        segments.length > 1
          ? ` Run them one per call, in this order: ${segments
              .slice(0, MAX_QUOTED_COMMANDS)
              .map((segment, index) => `${index + 1}. \`${squash(segment, 100)}\``)
              .join(' ')}${segments.length > MAX_QUOTED_COMMANDS ? ` … (${segments.length - MAX_QUOTED_COMMANDS} more)` : ''}.`
          : ' Run them one per call.'
      const directory = /^cd\s+\S+$/.test(segments[0] ?? '')
        ? ' Drop `cd <dir> &&`: stay in the project root and give the directory to the command itself (`git -C <dir>`, `npm --prefix <dir>`, a path).'
        : ''
      const either = operators.includes('||') ? ' For `a || b`, run `a`, then run `b` in the next call only if `a` failed.' : ''
      return `this command chains commands with ${operators.join(', ')}. ${WHY}${quoted}${directory}${either}`
    }
    case 'background':
      return `this command ends a command with \`&\`, which starts a background job. ${WHY} Start the long-running command with ${tools.background}, and run the other commands as calls of their own.`
    case 'compound':
      return `this command uses ${compoundName(finding.construct)}. ${WHY} Write one command per call: for a loop, make one call per item, or one command that takes every item (for example \`grep -n pattern a b c\`); for a condition, run the test, then decide in the next call.`
    case 'inline-script':
      return finding.construct === 'eval'
        ? `this command passes text to \`eval\`. ${WHY} Run the command itself, one command per call, without \`eval\`.`
        : `this command runs an inline script (\`${finding.construct}\`). ${WHY} Write the script to a scratch file with ${tools.write}, then run the file (\`node <file>\`, \`python3 <file>\`, \`bash <file>\`), or run its commands one per call.`
    case 'heredoc-write':
      return `this command writes a file with a heredoc (\`${finding.construct}\`). ${WHY} Create the file with ${tools.write}, or change an existing one with ${tools.edit}, then run the command that uses it.`
  }
}

/**
 * What a `PreToolUse` hook prints for a decision, for Claude Code and Codex alike: a refusal denies the call, a
 * warning adds the same text as context for the agent (`additionalContext`, which both hosts honour on this event)
 * and leaves the host's own permission flow in place. The guard never prints an `allow`.
 */
export function guardHookOutput(decision: GuardDecision): { hookSpecificOutput: Record<string, string> } {
  return {
    hookSpecificOutput:
      decision.decision === 'warn'
        ? { hookEventName: 'PreToolUse', additionalContext: decision.reason }
        : { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason }
  }
}

/**
 * The longest command the guard reads (#1582). A host lets a call through when the hook passes its time limit, so a line padded until one of the rules is slow
 * was a way past all of them. The longest of 114,404 commands agents ran in this repository held 10,588 characters. A file written by a file tool is no command.
 */
export const MAX_COMMAND_BYTES = 32 * 1024

const tooLongDecision = (host: GuardHost): GuardDecision => ({
  decision: 'deny',
  rule: 'command-too-long',
  reason: `${HEAD} this command is longer than 32 KB, too long to be checked in time. Write the text it carries to a file with ${shapeTools(host).write}, then run a short command that reads the file (\`git commit -F <file>\`, \`--body-file <file>\`, \`curl -d @<file>\`, \`bash <file>\`).`
})

/** The creation of a Jira project (#1581, `jira-project-guard.ts`), refused to every agent. It reads the line as a whole: what makes a terminal can stand in another command. */
function jiraProjectDecision(call: ToolCall, commands: SimpleCommand[]): GuardDecision | undefined {
  const found = jiraProjectCreation(
    commands.map(({ words, bodies }) => ({ words: splitPrefix(words).rest, bodies })),
    WRAPPERS,
    call.onTerminal
  )
  return found && { decision: 'deny', rule: 'jira-project-creation', reason: `${HEAD} ${jiraProjectReason(found)}` }
}

/** The decision for a line that is not one plain command, or `undefined` when it is one. */
function shellShapeDecision(call: ToolCall, mode: 'refuse' | 'warn'): GuardDecision | undefined {
  const analysis = analyzeShellShape(call.command, { allowQuotedHeredocArgument: call.host === 'claude-code' })
  const [first] = analysis.findings
  if (!first) return undefined
  const others = [...new Set(analysis.findings.map((finding) => finding.kind))].filter((kind) => kind !== first.kind)
  const also = others.length ? ` It also contains ${others.map((kind) => SHAPE_NAMES[kind]).join(', ')}.` : ''
  const message = shapeMessage(first, analysis, call.host)
  const reason = mode === 'warn' ? `SaaSFoundry guard hook warning (the call is not refused): ${message}${also} Make it as plain commands next time.` : `${HEAD} ${message}${also}`
  return { decision: mode === 'warn' ? 'warn' : 'deny', rule: SHAPE_RULES[first.kind], reason }
}

// ───────────────────────────────────────────────────────────────────────────
// Entry point
// ───────────────────────────────────────────────────────────────────────────

/**
 * Whether a tool call is one the guard refuses. `undefined` is "no objection": the host's normal permission flow
 * goes on, the guard never allows anything on its own.
 *
 * Rules 1 to 3 (a bypass variable, `--skip-local-ci`, a nature label) hold everywhere, and so does the routing marker of a ticket
 * creation (#1543, `routingMarker`), which is read in the same places as the bypass variable. Rules 4 to 7 (the delegation
 * consent, `ready-pr`, a merge, a nature at creation) hold only for a delegated agent: a call that carries an
 * `agentId`, or that runs in a worktree of `.claude/worktrees/` or `.codex/worktrees/`, by its working directory or
 * by a `cd`/`git -C` in the command. From the primary checkout, the session and the developer run them. The same holds for the
 * rules of `sf security`, `sf ci policy set`, `sf workflow line` and, since #1471, for a full test run outside `sf ci queue run --` and for
 * `sf ci queue limit`. The line rewrite rule (#1473) is of that kind too: a `git push` of a delegated agent that rewrites or deletes a line
 * (`lineRewriteDecision`) comes right after them, with the same reading of the line.
 *
 * A command longer than `MAX_COMMAND_BYTES` is refused before any rule reads it (#1582), whoever runs it and whatever the shell shape mode is.
 *
 * Every rule reads each command of the line, and the commands a command starts: behind a wrapper (`env -u FOO`, `timeout -s KILL 600`), `npx`,
 * `npm exec` and `sf ci queue run [options] -- <command>`. What the queue starts is a command of its own, marked `queued`: it is the one place a
 * full test run is allowed, and every other rule reads it as it reads the same command written alone (`flatten`).
 *
 * The primary checkout rule comes next (#1332), for every caller: a `git switch`, a `git checkout` that changes branch
 * or a `git stash` that moves changes, run in the primary checkout of the clone rather than a linked worktree, is
 * refused with the worktree command to use instead (`primaryCheckoutDecision`).
 *
 * The shape rule comes next (#1251): when none of the rules above fires, a line that chains commands, substitutes
 * one into another, loops or runs an inline script is refused (or, in `warn` mode, flagged) with the split to make
 * instead. It reads the Bash-like tools only: a PowerShell line has other quoting, and the bash lexer would misread it.
 *
 * The nature label on Jira comes last (#1582), and before a mere warning on the shape: it reads the bodies of the calls, and a host lets a call through when
 * the hook is slow, so what the other rules refuse is refused before it starts.
 */
export function evaluateToolCall(call: ToolCall): GuardDecision | undefined {
  if (!GUARDED_TOOLS[call.host].includes(call.toolName) || !call.command.trim()) return undefined
  if (Buffer.byteLength(call.command) > MAX_COMMAND_BYTES) return tooLongDecision(call.host)
  const commands = flatten(call.command)
  const delegated =
    (typeof call.agentId === 'string' && call.agentId !== '') ||
    inWorktree(call.cwd ? posix.normalize(call.cwd.replace(/\\/g, '/')) : undefined) ||
    commands.some((command) => targetDirectories(command).some(inWorktree))
  for (const rules of delegated ? [EVERYWHERE, DELEGATED_ONLY] : [EVERYWHERE]) {
    for (const command of commands) {
      for (const rule of rules) {
        const finding = rule(command)
        if (finding) return { decision: 'deny', rule: finding.rule, reason: reasonFor(finding, call.host) }
      }
    }
  }
  const jiraProject = jiraProjectDecision(call, commands)
  if (jiraProject) return jiraProject
  const lineRewrite = delegated ? lineRewriteDecision(call, commands) : undefined
  if (lineRewrite) return lineRewrite
  const checkout = primaryCheckoutDecision(call, commands)
  if (checkout) return checkout
  const mode = call.shellShape ?? 'refuse'
  const shape = mode === 'off' || call.toolName === 'PowerShell' ? undefined : shellShapeDecision(call, mode)
  if (shape?.decision === 'deny') return shape
  return jiraNatureDecision(call, commands, delegated) ?? shape
}

/** The decision of the Jira rules (#1582), the last ones asked. */
function jiraNatureDecision(call: ToolCall, commands: SimpleCommand[], delegated: boolean): GuardDecision | undefined {
  const line = lineOf(commands)
  const rules: LineRule[] = delegated ? [jiraNatureLabel, jiraNatureAtCreation] : [jiraNatureLabel]
  for (const [index, command] of commands.entries()) {
    for (const rule of rules) {
      const finding = rule(command, index, line)
      if (finding) return { decision: 'deny', rule: finding.rule, reason: reasonFor(finding, call.host) }
    }
  }
  return undefined
}
