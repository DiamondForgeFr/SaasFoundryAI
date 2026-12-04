/**
 * A test run leaves the checkout it runs from as it found it (#1382).
 *
 * The specs that drive `sf new` and `sf update` move into a temporary project with `process.chdir`, and
 * move back in their `afterEach`. When such a spec times out under load, Jest runs that `afterEach` while
 * the command it started is still running: the rest of the command then resolves `.` against the
 * checkout, and writes there. That is how a local CI run removed the SRS `UserPromptSubmit` hook from this
 * repository's `.claude/settings.json`, and nothing failed.
 *
 * The global setup records the tracked files that differ from HEAD and a hash of each; the global teardown
 * compares the tracked files against that record and fails the run when one changed, created, modified or
 * deleted, naming each. Files that were already modified before the run are compared by content, so a
 * developer's work in progress is not reported unless the run changed it again.
 */
const { execFileSync } = require('node:child_process')
const { existsSync, lstatSync } = require('node:fs')
const { join } = require('node:path')

// Bounded like the specs' own children (#1344): a Git call that hangs must not hold the run.
const git = (root, args, input) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, timeout: 60_000, killSignal: 'SIGKILL' })

/** NUL-separated `git` output as a list of paths. */
const paths = (output) => output.split('\0').filter(Boolean)

/** The tracked paths whose working copy differs from `head` (staged or not, deleted included). */
function differingPaths(root, head) {
  return paths(git(root, ['diff', '--name-only', '--no-renames', '-z', head, '--']))
}

/** The blob id the working copy of each path would have, `null` when the path is gone. */
function workingIds(root, list) {
  const present = list.filter((path) => {
    try {
      return lstatSync(join(root, path)).isFile() || lstatSync(join(root, path)).isSymbolicLink()
    } catch {
      return false
    }
  })
  const ids =
    present.length > 0
      ? git(root, ['hash-object', '--no-filters', '--stdin-paths'], `${present.join('\n')}\n`)
          .trim()
          .split('\n')
      : []
  const byPath = new Map(present.map((path, index) => [path, ids[index]]))
  return Object.fromEntries(list.map((path) => [path, byPath.get(path) ?? null]))
}

/** The blob id of each path at `head`, `null` when the path is not in it. */
function headIds(root, head, list) {
  if (list.length === 0) return {}
  const ids = {}
  for (const line of paths(git(root, ['ls-tree', '-z', head, '--', ...list]))) {
    const match = /^\S+ blob (\S+)\t(.*)$/s.exec(line)
    if (match) ids[match[2]] = match[1]
  }
  return Object.fromEntries(list.map((path) => [path, ids[path] ?? null]))
}

/**
 * The state of the tracked files of the checkout at `root`, or `undefined` when `root` is not a Git work
 * tree (an unpacked tarball, a copy without `.git`): there is nothing to compare then.
 */
function snapshotCheckout(root) {
  if (!existsSync(root)) return undefined
  let head
  try {
    if (git(root, ['rev-parse', '--is-inside-work-tree']).trim() !== 'true') return undefined
    head = git(root, ['rev-parse', 'HEAD']).trim()
  } catch {
    return undefined
  }
  return { root, head, files: workingIds(root, differingPaths(root, head)) }
}

/**
 * The tracked files whose content changed since `snapshot`, sorted. A commit made during the run does not
 * count: the comparison is against the HEAD the snapshot recorded, not the current one.
 */
function changedSince(snapshot) {
  if (!snapshot) return []
  const { root, head, files } = snapshot
  const now = differingPaths(root, head)
  const candidates = [...new Set([...Object.keys(files), ...now])]
  const newlyDiffering = candidates.filter((path) => !(path in files))
  const before = { ...headIds(root, head, newlyDiffering), ...files }
  const after = workingIds(root, candidates)
  return candidates.filter((path) => before[path] !== after[path]).sort()
}

/** The message a run that changed the checkout fails with. */
function changedCheckoutMessage(root, changed) {
  return [
    `The test run changed ${changed.length === 1 ? 'a tracked file' : `${changed.length} tracked files`} of the checkout it ran from (${root}):`,
    ...changed.map((path) => `  - ${path}`),
    'A spec wrote into the repository instead of its temporary project: often a spec that moves into a temporary directory with',
    'process.chdir and timed out, so its afterEach moved back while the command it started was still writing (#1382).',
    'Inspect the change with git diff, restore it with git restore, and give the spec an absolute path or a wider budget.',
    'If you edited one of these files yourself while the run was going, rerun the suite.'
  ].join('\n')
}

module.exports = { snapshotCheckout, changedSince, changedCheckoutMessage }
