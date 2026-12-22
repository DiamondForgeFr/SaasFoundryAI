/**
 * Reading a `git push` (#1473): which branches of the remote it would rewrite or delete, and in what form. The guard hook refuses a delegated agent's push
 * that does so to a line (`tool-call-guard.ts`); this module is the reading of the words, pure: the words after `push` in, the rewrites out, no file
 * and no process (the branch checked out is asked through `PushContext`, and only when a push names none).
 *
 * A push **rewrites** when it replaces what the remote holds with something that does not contain it, or removes it: a forced push (`--force`, `-f`
 * bundled in any short flags, `--force-with-lease` with or without a value), a `+` refspec, `--mirror`, a deletion (`--delete`, `-d`, an empty source
 * `:branch`), and the two options that act on every branch (`--all` with a force or a deletion, `--prune` with `--all` or a pattern). A push that only
 * moves a branch forward rewrites nothing, whatever it names: git itself refuses anything else. A dry run (`--dry-run`, `-n`) sends nothing.
 *
 * What it is read from is what git reads. Options are found anywhere after `push`, before or after the remote; `--` ends them; a long option may be
 * abbreviated down to what is unambiguous (`--force-w`, `--del`), as git accepts it, and `--no-<option>` cancels the one before it; the options that take
 * the next word as their value (`--repo`, `-o`, `--push-option`, `--receive-pack`, `--exec`) do not leave it behind as an operand. The first operand is
 * the remote, the others are refspecs, and the words `tag <name>` are a tag, which is no branch.
 *
 * Where a rewrite lands is a branch name, or it is not known: a forced push that names no refspec goes where the current branch goes, and a refspec whose
 * destination is a pattern (`refs/heads/*`) reaches branches nobody named, and one that holds an expansion (`"HEAD:$BRANCH"`) names a branch the shell
 * chooses and the guard does not evaluate. The caller decides what an unknown destination is worth: it is reported as such, never guessed.
 */

/** One thing a push rewrites or deletes on the remote. `form` is how the push does it, as a noun phrase a message can quote. */
export type PushRewrite =
  /** A branch the push names, or goes to by default. */
  | { kind: 'branch'; branch: string; form: string; deletes: boolean }
  /** Every branch the remote has: `--mirror`, `--all` with a force or a deletion, `--prune` with `--all` or a pattern, the refspec `:` forced. */
  | { kind: 'every-branch'; form: string }
  /** A destination that cannot be told, and why. */
  | { kind: 'unresolved'; form: string; why: string }

export interface PushContext {
  /** The `-c name=value` pairs git was given in front of `push`: what the push is configured to send when it names no refspec. */
  config: readonly string[]
  /** The branch checked out where the push runs, `undefined` when it cannot be told. Called only for a push that names no refspec, or `HEAD`. */
  currentBranch: () => string | undefined
}

/**
 * The options of `git push` that take no value, or one after an `=` only: the names an abbreviation is resolved against. `--recurse-submodules` and
 * `--signed` are here, not among the value options: git reads their value after an `=`, and a reading that took the next word for it would swallow the remote.
 */
const FLAG_OPTIONS = [
  'all',
  'atomic',
  'branches',
  'delete',
  'dry-run',
  'follow-tags',
  'force',
  'force-if-includes',
  'force-with-lease',
  'ipv4',
  'ipv6',
  'mirror',
  'porcelain',
  'progress',
  'prune',
  'quiet',
  'recurse-submodules',
  'set-upstream',
  'signed',
  'tags',
  'thin',
  'verbose',
  'verify'
]

/** The options that take a value, which `--name value` gives as the next word. */
const VALUE_OPTIONS = ['exec', 'push-option', 'receive-pack', 'repo']

const LONG_OPTIONS = [...FLAG_OPTIONS, ...VALUE_OPTIONS]

/** The option a long name stands for, as git resolves it: the exact name, or the one option that starts with it. Ambiguous and unknown names are none: git refuses them. */
function resolveLong(name: string): string | undefined {
  if (LONG_OPTIONS.includes(name)) return name
  const candidates = name === '' ? [] : LONG_OPTIONS.filter((option) => option.startsWith(name))
  return candidates.length === 1 ? candidates[0] : undefined
}

/** What `remote.<name>.push` gives, set by a `-c` of git: a refspec the push sends when it names none. */
const REMOTE_PUSH_CONFIG = /^remote\.[^=]*\.push=(.*)$/i
/** The values of `push.default` that send more than the current branch, or send it where its configuration says: not a name this reading can know. */
const WIDE_PUSH_DEFAULT = /^push\.default=(matching|upstream|tracking)$/i

interface PushFlags {
  /** The flags that force and delete, as they were written: `--force`, `-f`, `--force-with-lease`, `--delete`, `-d`. */
  force?: string
  lease?: string
  deletion?: string
}

/** The branch a ref names: `refs/heads/x` and `x` are `x`, any other `refs/…` (a tag, a note) is `other`, which is no branch. */
function branchOf(ref: string): string | 'other' {
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length)
  return ref.startsWith('refs/') ? 'other' : ref
}

/** What a refspec rewrites, or `undefined` when it only moves a branch forward or reaches no branch. */
function refspecRewrite(spec: string, flags: PushFlags, currentBranch: () => string | undefined): PushRewrite | undefined {
  const plus = spec.startsWith('+')
  const body = plus ? spec.slice(1) : spec
  const colon = body.indexOf(':')
  const source = colon === -1 ? body : body.slice(0, colon)
  // `HEAD` and `main` alone name the branch they are: the destination is the source
  const destination = colon === -1 ? body : body.slice(colon + 1)
  const emptySource = colon !== -1 && source === ''
  const forcing = flags.force ?? flags.lease

  // `:` alone is the matching refspec, which sends every branch both sides have: forced, it rewrites them all
  if (body === ':')
    return plus || forcing !== undefined || flags.deletion !== undefined ? { kind: 'every-branch', form: plus ? 'a `+` refspec' : `a forced push (\`${flags.deletion ?? forcing}\`)` } : undefined

  const deletes = flags.deletion !== undefined || emptySource
  const form = deletes
    ? flags.deletion !== undefined
      ? `a deletion (\`${flags.deletion}\`)`
      : 'a deletion (an empty source, `:<branch>`)'
    : plus
      ? 'a `+` refspec'
      : forcing !== undefined
        ? `a forced push (\`${forcing}\`)`
        : undefined
  if (form === undefined) return undefined

  // an expansion (`$BRANCH`, `$(…)`, a backtick) is a branch the shell will name, and the guard does not evaluate it: a forced or deleting push cannot be told from one at a line
  if (/[$`]/.test(spec)) return { kind: 'unresolved', form, why: `its refspec (\`${spec}\`) holds an expansion, which the guard does not evaluate` }

  const target = destination === '' ? source : destination
  if (target.includes('*')) return { kind: 'unresolved', form, why: `its destination (\`${target}\`) is a pattern, which reaches the branches it matches` }
  // as a whole refspec, `HEAD` and `@` stand for the branch checked out
  if (colon === -1 && (target === 'HEAD' || target === '@')) {
    const current = currentBranch()
    return current === undefined
      ? { kind: 'unresolved', form, why: 'the branch it pushes is the checked-out one, and none could be read (a detached HEAD, a rebase in the middle, or a directory the guard cannot read)' }
      : { kind: 'branch', branch: current, form, deletes }
  }
  const branch = branchOf(target)
  return branch === 'other' ? undefined : { kind: 'branch', branch, form, deletes }
}

/**
 * What the push `git push <args>` rewrites or deletes, in the order it names them. The words are the ones after `push`, quotes already taken off.
 * An empty list is a push that only moves branches forward, or sends nothing.
 */
export function pushRewrites(args: readonly string[], context: PushContext): PushRewrite[] {
  const flags: PushFlags = {}
  let dryRun = false
  let mirror = false
  let all = false
  let prune = false
  let tags = false
  let repoGiven = false
  const operands: string[] = []
  let optionsEnded = false

  for (let i = 0; i < args.length; i++) {
    const word = args[i]
    if (optionsEnded || !word.startsWith('-') || word === '-') {
      operands.push(word)
    } else if (word === '--') {
      optionsEnded = true
    } else if (word.startsWith('--')) {
      const equals = word.indexOf('=')
      const written = equals === -1 ? word : word.slice(0, equals)
      const negated = written.startsWith('--no-')
      const option = resolveLong(negated ? written.slice('--no-'.length) : written.slice(2))
      if (option === 'force') flags.force = negated ? undefined : written
      else if (option === 'force-with-lease') flags.lease = negated ? undefined : written
      else if (option === 'delete') flags.deletion = negated ? undefined : written
      // `--dry-run` takes no value: git refuses `--dry-run=false`, and a push that is refused sends nothing, but the reading does not rely on it and takes only the bare option for a dry run
      else if (option === 'dry-run') dryRun = !negated && equals === -1
      else if (option === 'mirror') mirror = !negated
      else if (option === 'all' || option === 'branches') all = !negated
      else if (option === 'prune') prune = !negated
      else if (option === 'tags') tags = !negated
      if (option !== undefined && VALUE_OPTIONS.includes(option)) {
        if (option === 'repo') repoGiven = true
        if (equals === -1) i++
      }
    } else {
      // bundled short flags: `-fu`, `-vf`, `-nd`; `-o` takes the rest of the word, or the next word, as its value
      for (let c = 1; c < word.length; c++) {
        const flag = word[c]
        if (flag === 'f') flags.force = '-f'
        else if (flag === 'd') flags.deletion = '-d'
        else if (flag === 'n') dryRun = true
        else if (flag === 'o') {
          if (c === word.length - 1) i++
          break
        }
      }
    }
  }
  if (dryRun) return []

  const rewrites: PushRewrite[] = []
  const forcing = flags.force ?? flags.lease
  if (mirror) rewrites.push({ kind: 'every-branch', form: '`--mirror`' })
  if (all && (forcing !== undefined || flags.deletion !== undefined)) rewrites.push({ kind: 'every-branch', form: `\`--all\` with \`${flags.deletion ?? forcing}\`` })

  // the first operand is the remote, unless `--repo` gave it
  const operandRefspecs = repoGiven ? operands : operands.slice(1)
  const refspecs: string[] = []
  for (let i = 0; i < operandRefspecs.length; i++) {
    // `tag <name>` is a tag, which is no branch
    if (operandRefspecs[i] === 'tag' && i + 1 < operandRefspecs.length) i++
    else refspecs.push(operandRefspecs[i])
  }

  // a push that names no refspec sends what its configuration says: the refspecs of `remote.<name>.push`, else the current branch. `--all` sends every
  // branch, `--tags` the tags, `--mirror` every ref, and `--delete` has nothing to delete
  let specs = refspecs
  // `tag <name>` names something to push: the push is not a default one, though no branch is left in it
  if (operandRefspecs.length === 0 && !all && !mirror && !tags && flags.deletion === undefined) {
    const configured = context.config.flatMap((entry) => REMOTE_PUSH_CONFIG.exec(entry)?.[1] ?? [])
    if (configured.length > 0) {
      specs = configured
    } else if (context.config.some((entry) => WIDE_PUSH_DEFAULT.test(entry))) {
      if (forcing !== undefined) rewrites.push({ kind: 'unresolved', form: `a forced push (\`${forcing}\`)`, why: 'the push names no branch, and `push.default` sends branches the guard cannot know' })
    } else {
      specs = ['HEAD']
    }
  }

  // `--prune` removes the remote branches that have no counterpart here: with `--all` or a pattern, that is any branch the remote has
  if (prune && (all || specs.some((spec) => spec.includes('*') || spec.replace(/^\+/, '') === ':'))) rewrites.push({ kind: 'every-branch', form: '`--prune`' })

  for (const spec of specs) {
    const rewrite = refspecRewrite(spec, flags, context.currentBranch)
    if (rewrite !== undefined) rewrites.push(rewrite)
  }
  return rewrites
}
