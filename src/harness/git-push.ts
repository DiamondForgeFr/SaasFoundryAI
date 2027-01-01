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
 * What it is read from is what git reads, measured against git 2.50 on a local bare repository. Options are found anywhere after `push`, before or after the
 * remote; `--` ends them; a long option may be abbreviated down to what is unambiguous (`--force-w`, `--del`), as git accepts it, and `--no-<option>` cancels
 * the one before it and takes no value; the options that take the next word as their value (`--repo`, `-o`, `--push-option`, `--receive-pack`, `--exec`,
 * `--recurse-submodules`) do not leave it behind as an operand, and the ones that take a value after an `=` only (`--force-with-lease`, `--signed`) do not
 * take the next word. The first operand is the remote, whatever `--repo` says, the others are refspecs, and the words `tag <name>` are a tag, which is no branch.
 *
 * Where a rewrite lands is a branch name, or it is not known. git resolves a destination against the refs of the remote: `develop`, `heads/develop` and
 * `refs/heads/develop` are one branch. A forced push that names no refspec goes where the current branch goes. A refspec whose destination is a pattern
 * (`refs/heads/*`, `develo?`) reaches branches nobody named, one that holds an expansion (`"HEAD:$BRANCH"`) names a branch the shell chooses, and a word that
 * holds a brace expansion (`HEAD:{develop,x}`) is several words the shell writes: the guard evaluates none of them. The words of the push are not always all of
 * it either: `xargs` adds the words it reads, a backtick expansion that cuts the line adds the ones a command prints, and the configuration of the remote can be
 * read from the environment. The caller decides what an unknown destination is worth: it is reported as such, never guessed.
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
  /** The `-c name=value` pairs git was given in front of `push`, and the ones its variables `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>` give: what the push is configured to send when it names no refspec. */
  config: readonly string[]
  /** The branch checked out where the push runs, `undefined` when it cannot be told. Called only for a push that names no refspec, or `HEAD`. */
  currentBranch: () => string | undefined
  /** The names of the variables git was given from the environment (`--config-env=<name>=<variable>`): the name is on the line, the value is not. */
  environmentConfig?: readonly string[]
  /** The program that adds words to the push from outside the line (`xargs`): the words the line writes are not all of the push. */
  appended?: string
  /** The line was cut at a backtick expansion right after the words of the push: what the command in the backticks prints becomes more words of the push. */
  cut?: boolean
}

/**
 * The options of `git push` that take no value, or one after an `=` only: the names an abbreviation is resolved against. `--force-with-lease` and `--signed` are
 * here: git reads their value after an `=`, and `--signed no origin` has `no` for the remote (measured, git 2.50), so a reading that took the next word for the
 * value would swallow the remote.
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
  'set-upstream',
  'signed',
  'tags',
  'thin',
  'verbose',
  'verify'
]

/**
 * The options that take a value, which `--name value` gives as the next word (and `--name=value` attached). `--recurse-submodules` is one of them (`--recurse-submodules
 * no origin` has `origin` for the remote, and `--recurse-submodules origin` is refused for its value), the other four were always. `--no-<option>` takes none.
 */
const VALUE_OPTIONS = ['exec', 'push-option', 'receive-pack', 'recurse-submodules', 'repo']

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
/** The same two, as the names of variables read from the environment, whose value is not on the line. */
const REMOTE_PUSH_NAME = /^remote\.[^=]*\.push$/i
const PUSH_DEFAULT_NAME = /^push\.default$/i

/** A brace expansion, `{a,b}` or `{1..3}`: a pair with a comma or a `..` between, that holds no other pair (`{a,{b,c}}` holds `{b,c}`). `@{1}`, `{}` and `{a}` are left as they are by the shell, and so is `{a,b` with no closing brace. */
const BRACE_EXPANSION = /\{[^{}]*(,|\.\.)[^{}]*\}/
/** A character of a pattern: the shell replaces the word by the names of the files it matches, when it matches one. */
const GLOB = /[*?[]/
/** How a word starts when it can be an option once the shell has expanded it: a dash, or the start of an expansion. */
const STARTS_LIKE_OPTION = /^[-{*?[]/

interface PushFlags {
  /** The flags that force and delete, as they were written: `--force`, `-f`, `--force-with-lease`, `--delete`, `-d`. */
  force?: string
  lease?: string
  deletion?: string
}

/**
 * The branch a ref names. git resolves a destination against the refs of the remote, with the rules of `git rev-parse` (`remote.c`, `ref_rev_parse_rules`): `x`,
 * `heads/x` and `refs/heads/x` are all `refs/heads/x` when the remote has it (measured on a local bare repository, git 2.50: `HEAD:heads/develop` rewrote
 * `develop`). The other short forms reach no branch of the remote: `tags/x` and `remotes/x` are a tag and a remote-tracking ref when the remote has one, and a new
 * branch of that name when it has none, which is never a branch `x`. Any other `refs/…` (a tag, a note) is `other`, which is no branch. Only one `heads/` goes:
 * `refs/heads/heads/x` is the branch `heads/x`, and git keeps it apart from `x`.
 */
function branchOf(ref: string): string | 'other' {
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length)
  if (ref.startsWith('heads/') && ref.length > 'heads/'.length) return ref.slice('heads/'.length)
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
  // `*` is a refspec pattern; `?` and `[` are no character of a ref name, so a word that holds one is a glob the shell replaces by the file names it matches, when it matches one
  if (GLOB.test(body)) return { kind: 'unresolved', form, why: `its refspec (\`${spec}\`) is a pattern, which reaches the branches it matches` }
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
 * How the words of a push say that it rewrites or deletes, or `undefined` when they do not: a deletion, a force, `--mirror`, a `+` refspec, an empty source. It reads
 * the flags and the refspecs the push names, not what its configuration sends, which is what it is asked for when the words may not be all of the push.
 */
function rewritingForm(flags: PushFlags, mirror: boolean, refspecs: readonly string[]): string | undefined {
  const forcing = flags.force ?? flags.lease
  if (flags.deletion !== undefined) return `a deletion (\`${flags.deletion}\`)`
  if (forcing !== undefined) return `a forced push (\`${forcing}\`)`
  if (mirror) return '`--mirror`'
  if (refspecs.some((spec) => spec.startsWith('+'))) return 'a `+` refspec'
  if (refspecs.some((spec) => spec.startsWith(':'))) return 'a deletion (an empty source, `:<branch>`)'
  return undefined
}

/**
 * What the push `git push <args>` rewrites or deletes, in the order it names them. The words are the ones after `push`, quotes already taken off.
 * An empty list is a push that only moves branches forward, or sends nothing.
 */
export function pushRewrites(args: readonly string[], context: PushContext): PushRewrite[] {
  // the words the line writes are not all of the push: whatever they say, it can be any push
  if (context.appended !== undefined) {
    return [
      {
        kind: 'unresolved',
        form: `a push completed by \`${context.appended}\``,
        why: `${context.appended} adds the words it reads from its input to the push, which the guard does not read, and they can hold a force, a deletion or any branch`
      }
    ]
  }

  const flags: PushFlags = {}
  let dryRun = false
  let mirror = false
  let all = false
  let prune = false
  let tags = false
  const operands: string[] = []
  let optionsEnded = false
  /** The first word that holds a brace expansion, and the first that does and could be an option once the shell has expanded it. */
  let braced: string | undefined
  let optionExpansion: string | undefined

  for (let i = 0; i < args.length; i++) {
    const word = args[i]
    const brace = BRACE_EXPANSION.test(word)
    if (brace && braced === undefined) braced = word
    if (!optionsEnded && (brace || GLOB.test(word)) && STARTS_LIKE_OPTION.test(word) && optionExpansion === undefined) optionExpansion = word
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
      // `--no-<option>` resets it and takes no value (`--no-exec origin` has `origin` for the remote)
      if (option !== undefined && VALUE_OPTIONS.includes(option) && !negated && equals === -1) i++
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

  // the first operand is the remote, whatever `--repo` says: git reads `--repo` only for a push that names no operand
  const operandRefspecs = operands.slice(1)
  const refspecs: string[] = []
  for (let i = 0; i < operandRefspecs.length; i++) {
    // `tag <name>` is a tag, which is no branch
    if (operandRefspecs[i] === 'tag' && i + 1 < operandRefspecs.length) i++
    else refspecs.push(operandRefspecs[i])
  }

  // the shell expands a brace or a pattern before git reads the words: what the guard reads is not what git is given. A word that could be an option holds the force
  // itself, so it is refused whatever else the push says; any other is refused when the push forces or deletes, because the words it adds are branches to rewrite
  const visible = rewritingForm(flags, mirror, refspecs)
  if (optionExpansion !== undefined) {
    rewrites.push({
      kind: 'unresolved',
      form: `a push with the word \`${optionExpansion}\``,
      why: 'the shell expands it, and what it gives could be an option (a force, a deletion), which the guard does not read'
    })
  }
  if (visible !== undefined && braced !== undefined) {
    rewrites.push({ kind: 'unresolved', form: visible, why: `its words hold a brace expansion (\`${braced}\`), which the shell turns into several words the guard does not read` })
  }
  if (visible !== undefined && context.cut === true) {
    rewrites.push({ kind: 'unresolved', form: visible, why: 'its words stop at a backtick expansion, whose output the shell adds to the push and the guard does not evaluate' })
  }

  if (mirror) rewrites.push({ kind: 'every-branch', form: '`--mirror`' })
  if (all && (forcing !== undefined || flags.deletion !== undefined)) rewrites.push({ kind: 'every-branch', form: `\`--all\` with \`${flags.deletion ?? forcing}\`` })

  // a push that names no refspec sends what its configuration says: the refspecs of `remote.<name>.push`, else the current branch. `--all` sends every
  // branch, `--tags` the tags, `--mirror` every ref, and `--delete` has nothing to delete
  let specs = refspecs
  // `tag <name>` names something to push: the push is not a default one, though no branch is left in it
  if (operandRefspecs.length === 0 && !all && !mirror && !tags && flags.deletion === undefined) {
    const configured = context.config.flatMap((entry) => REMOTE_PUSH_CONFIG.exec(entry)?.[1] ?? [])
    const fromEnvironment = context.environmentConfig ?? []
    if (fromEnvironment.some((name) => REMOTE_PUSH_NAME.test(name))) {
      // its refspec is a variable of the environment, which the line does not hold: the push goes where that says, plus what `-c` gave
      rewrites.push({
        kind: 'unresolved',
        form: forcing !== undefined ? `a forced push (\`${forcing}\`)` : 'a push that names no branch',
        why: 'the push names no refspec, and the refspec of its remote is read from an environment variable the guard does not read'
      })
      specs = configured
    } else if (configured.length > 0) {
      specs = configured
    } else if (context.config.some((entry) => WIDE_PUSH_DEFAULT.test(entry))) {
      if (forcing !== undefined) rewrites.push({ kind: 'unresolved', form: `a forced push (\`${forcing}\`)`, why: 'the push names no branch, and `push.default` sends branches the guard cannot know' })
    } else if (fromEnvironment.some((name) => PUSH_DEFAULT_NAME.test(name))) {
      if (forcing !== undefined)
        rewrites.push({ kind: 'unresolved', form: `a forced push (\`${forcing}\`)`, why: 'the push names no branch, and `push.default` is read from an environment variable the guard does not read' })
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
