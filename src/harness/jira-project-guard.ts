/**
 * The creation of a Jira project (#1581) is a person's: `sf workflow use --create-project` creates one after an answer typed on a terminal. A pseudo-terminal
 * gives an agent a terminal, so the guard hook refuses two things to every agent, the main session included:
 *
 * - `workflow use … --create-project` without `--dry-run`, however the CLI is started;
 * - any `workflow use` on a line that makes a pseudo-terminal, or in a call that asks the host for one (`"tty": true` of Codex), since on a terminal the command offers to create a project by itself.
 *
 * A plain `sf workflow use` has no terminal, creates nothing, and stays allowed. As for the other rules, a script file that does this is not seen.
 *
 * Everything here reads each word once: a host lets a call through when the hook is slow, so no pattern may start again inside a long word.
 */

/** A command of the line, behind its reserved words and assignments. */
export interface ReadCommand {
  words: readonly string[]
  /** What a heredoc or a here-string feeds it. */
  bodies: readonly string[]
}

/** Programs that run another one, or what is typed to it, on a pseudo-terminal. */
const TERMINAL_MAKERS = new Set(['script', 'expect', 'autoexpect', 'unbuffer', 'socat', 'tmux', 'screen', 'zellij', 'dtach', 'abduco', 'ttyd', 'faketty', 'winpty', 'zpty'])
/** These make one when they are asked to: `ssh -tt`, `docker exec -it`, `podman run --tty`. */
const TERMINAL_ON_DEMAND = new Set(['ssh', 'docker', 'podman'])
const asksTerminal = (word: string): boolean => word === '--tty' || word === '--tty=true' || (/^-[A-Za-z]+$/.test(word) && word.includes('t'))
/** An interpreter makes one through a module: `pty` and `pexpect` in Python, `node-pty`, `IO::Pty` and `Expect` in Perl, `PTY` in Ruby. */
const INTERPRETER = /^(?:python|pypy|node|bun|deno|tsx|ts-node|perl|ruby|php|lua|tclsh|wish)[0-9.]*$/i
const TERMINAL_MODULE = /(?:^|[^A-Za-z])(?:pty|openpty|forkpty|ptyprocess|pexpect)(?![A-Za-z])/i
/** `Expect` of Perl and Tcl counts only where it is loaded: `expect` alone is also an option, a test name or an assertion. */
const EXPECT_MODULE = /(?:^-[A-Za-z]*M|(?:^|[^A-Za-z])(?:use|require)\s)\s*Expect(?![A-Za-z])/
/** They print their words and run none. */
const PRINTERS = new Set(['echo', 'printf'])
/** They search, show or store the text they are given, and start none of it. */
const TEXT_PROGRAMS = new Set([...PRINTERS, 'grep', 'egrep', 'fgrep', 'cat', 'head', 'tail', 'wc'])
/** These do too, for these commands only: `git rebase -x`, `git grep -O` and `gh alias` run a text. */
const TEXT_COMMANDS = new Map([
  ['git', new Set(['commit', 'log'])],
  ['gh', new Set(['issue', 'pr'])]
])

const basename = (word: string): string => word.slice(word.lastIndexOf('/') + 1)

/** The words after `workflow use`, or undefined. An option or a `--` may stand between the two: the CLI drops a `--`. */
function afterUse(words: readonly string[]): readonly string[] | undefined {
  let open = false
  for (const [index, word] of words.entries()) {
    if (open && word === 'use') return words.slice(index + 1)
    if (word === 'workflow') open = true
    else if (!word.startsWith('-')) open = false
  }
  return undefined
}

/** `--dry-run` counts only before the next `--`, as for the other rules. */
const isDryRun = (words: readonly string[]): boolean => {
  const end = words.indexOf('--')
  return (end === -1 ? words : words.slice(0, end)).includes('--dry-run')
}

function createsProject({ words }: ReadCommand): boolean {
  const rest = afterUse(words)
  // The option is looked for in the whole command: where it stands is the CLI's to judge
  return rest !== undefined && words.includes('--create-project') && !isDryRun(rest)
}

/** `workflow use` as words, or inside one: the text of a script given to `expect -c`, the list given to `pty.spawn`, what `tmux send-keys` types. */
function namesUse({ words, bodies }: ReadCommand): boolean {
  if (afterUse(words) !== undefined) return true
  return [...words, ...bodies].some((text) => text.includes('workflow') && afterUse(text.split(/[^A-Za-z0-9_-]+/).filter(Boolean)) !== undefined)
}

/** A command that takes `workflow use` as a text, if it holds it at all. As words of their own, they are a command to start. */
function onlyText({ words }: ReadCommand): boolean {
  const program = basename(words[0] ?? '')
  return (TEXT_PROGRAMS.has(program) || TEXT_COMMANDS.get(program)?.has(words[1] ?? '') === true) && afterUse(words) === undefined
}

/** `wrappers` are the programs that start another one: what they start can be any word after them. */
function makesTerminal({ words, bodies }: ReadCommand, wrappers: ReadonlySet<string>): boolean {
  const program = basename(words[0] ?? '')
  if (TERMINAL_MAKERS.has(program)) return true
  if (TERMINAL_ON_DEMAND.has(program)) return words.some(asksTerminal)
  if (wrappers.has(program) && words.some((word) => TERMINAL_MAKERS.has(basename(word)))) return true
  return INTERPRETER.test(program) && [...words, ...bodies].some((text) => TERMINAL_MODULE.test(text) || EXPECT_MODULE.test(text))
}

/** Which of the two the line does, or undefined. `onTerminal`: the host runs the whole line on a pseudo-terminal, because the call asks for one. */
export function jiraProjectCreation(commands: readonly ReadCommand[], wrappers: ReadonlySet<string>, onTerminal = false): 'creation' | 'terminal' | undefined {
  // Text that is printed creates nothing, as long as nothing else on the line can run it
  if (commands.length === 1 && PRINTERS.has(basename(commands[0].words[0] ?? ''))) return undefined
  if (commands.some(createsProject)) return 'creation'
  // The call asks for a terminal, and no command of the line starts what its text names (#1582)
  if (onTerminal && commands.every(onlyText)) return undefined
  return commands.some(namesUse) && (onTerminal || commands.some((command) => makesTerminal(command, wrappers))) ? 'terminal' : undefined
}

export function jiraProjectReason(found: 'creation' | 'terminal'): string {
  const plan =
    'To show the plan, run `sf workflow use <template> --create-project --project-key <KEY> --project-name <name> --account <setup account> --dry-run`, with no terminal around it: it creates nothing.'
  return found === 'creation'
    ? `an agent never creates a Jira project: the developer types \`sf workflow use <template> --create-project\` in their own terminal, reads the plan and agrees there. ${plan} Then give the developer the command to type.`
    : `this line runs \`sf workflow use\` on a pseudo-terminal, where the command offers to create a Jira project, and only the developer agrees to that, in their own terminal. Run it as a plain command: with no terminal it asks nothing, and says which options it needs. ${plan}`
}
