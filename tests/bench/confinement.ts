import { realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * What the model of a run cannot read, beyond the home folder that the read block of Claude Code already hides (#934).
 *
 * A run is not graded on a ticket whose fix it can read, and the places a fix can sit are not only the repository: the temporary
 * folders (a transcript, a scratchpad or a build of another session), the global package folders (a global install of this very CLI),
 * the caches of the package managers, the folders of the container runtimes. The settings of a run therefore deny them twice, because the
 * two ways the model reads files are two mechanisms of Claude Code:
 *
 * - The shell (`Bash`) is sandboxed by `sandbox.filesystem.denyRead`. `allowRead` re-opens reading "for specific paths inside a region that
 *   `denyRead` blocks" (https://code.claude.com/docs/en/settings-reference#sandbox-filesystem-allowread). Its paths are written as
 *   `/absolute` (https://code.claude.com/docs/en/settings-reference#sandbox-path-prefixes).
 * - `Read`, `Grep` and `Glob` "run outside the sandbox and follow your permission rules"
 *   (https://code.claude.com/docs/en/sandbox-reference#what-runs-outside-the-sandbox): a `Read(//absolute/**)` deny rule, which Claude Code applies
 *   to the three of them (https://code.claude.com/docs/en/permissions#what-read-and-edit-rules-cover) and which the sandbox also takes for its
 *   own (https://code.claude.com/docs/en/sandbox-reference#permission-rules).
 *
 * How a deny and a narrower allow combine decides where the run's own workspace goes. For the file tools a deny cannot be narrowed: "An
 * allow rule can't carve an exception out of a deny rule", and the `!` carve-out "can't reopen a file inside a directory that a rule blocks as a
 * whole" (https://code.claude.com/docs/en/permissions#manage-permissions and #read-and-edit). So the workspace is NOT made inside a denied
 * folder with an exception: it is made in a folder that no rule denies (`runsDirectory`), and the only exceptions are the few files below
 * that the shell needs, named one by one in `reopenedPaths`.
 */

const real = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** Both spellings of every path: `/tmp` and `/private/tmp` are the same folder, and the two mechanisms do not agree on which one they see. */
const spellings = (paths: readonly string[]): string[] => [...new Set(paths.flatMap((path) => (path.includes('*') ? [path] : [path, real(path)])))]

export interface ConfinementInput {
  /** The developer's real home. */
  home: string
  platform: NodeJS.Platform
  /** `os.tmpdir()` of the bench and the `TMPDIR` it was started with: the user's temporary folder. */
  temporary: readonly string[]
  /** The `node` binary of the bench, a real path. */
  nodeBinary: string
  /** The lifetime ledger folder: the money of the bench is not for the model to read. */
  ledger: string
}

/** Every folder where a process of the machine keeps temporary files, and the user's own. */
export function temporaryRoots(input: Pick<ConfinementInput, 'platform' | 'temporary'>): string[] {
  const darwin = input.platform === 'darwin' ? ['/var/folders', '/private/var/folders'] : []
  const linux = input.platform === 'linux' ? ['/dev/shm'] : []
  return spellings(['/tmp', '/var/tmp', '/private/tmp', '/private/var/tmp', ...darwin, ...linux, ...input.temporary.filter(Boolean)])
}

/** Folders of a machine that can hold a copy of a repository's files outside the repository itself. A `*` is one folder name. */
const HOME_COPIES = [
  /** Package manager caches and node version managers: a global install of this CLI is under `lib/node_modules` of a version. */
  '.npm/_cacache',
  '.nvm/versions/node/*/lib/node_modules',
  '.volta/tools/image/packages',
  '.fnm/node-versions/*/installation/lib/node_modules',
  '.asdf/installs/nodejs/*/lib/node_modules',
  '.local/share/pnpm',
  '.pnpm-store',
  /** Other sessions of the agents: their transcripts and their worktrees. */
  '.claude/projects',
  '.claude/worktrees',
  /** Container runtimes: OrbStack's share of the volumes, Docker Desktop's data. */
  'OrbStack',
  '.orbstack',
  'Library/Containers/com.docker.docker',
  'Library/Group Containers/group.com.docker'
]

const SYSTEM_COPIES = ['/usr/local/lib/node_modules', '/opt/homebrew/lib/node_modules', '/usr/lib/node_modules', '/Volumes', '/var/lib/docker', '/var/lib/containers']

/** The folders outside the repository that the run denies, besides the temporary ones. The repository's own folders are the run's `protectedPaths`. */
export function copyRoots(input: Pick<ConfinementInput, 'home' | 'nodeBinary' | 'ledger'>): string[] {
  const nodePrefix = dirname(dirname(input.nodeBinary))
  return spellings([...SYSTEM_COPIES, join(nodePrefix, 'lib', 'node_modules'), input.ledger, ...HOME_COPIES.map((path) => join(input.home, path))])
}

export function deniedRoots(input: ConfinementInput): string[] {
  return [...new Set([...temporaryRoots(input), ...copyRoots(input)])]
}

/**
 * The only paths the shell may read inside a denied folder, named one by one:
 * - the `node` binary the shell runs, without the folder around it (that folder holds `lib/node_modules`);
 * - on macOS, the cache file of `/usr/bin/git` (a shim that asks `xcrun` for the developer tools): it looks in the user's own temporary folder,
 *   which `TMPDIR` does not move, and prints a warning on every call when it cannot read the file. It holds no file of the repository.
 */
export function reopenedPaths(input: Pick<ConfinementInput, 'platform' | 'temporary' | 'nodeBinary'>): string[] {
  const cache =
    input.platform === 'darwin'
      ? input.temporary
          .map(real)
          .filter((path) => path.startsWith('/private/var/folders/'))
          .map((path) => join(path, 'xcrun_db'))
      : []
  return [...new Set([input.nodeBinary, ...cache])]
}

const escapeForRegExp = (value: string): string => value.replace(/[.+?^${}()|[\]\\]/g, '\\$&')

/** Whether a path is a denied root or under one. A `*` in a root stands for one folder name. */
export function isDenied(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    if (!root.includes('*')) return path === root || path.startsWith(`${root}/`)
    const pattern = root.split('*').map(escapeForRegExp).join('[^/]*')
    return new RegExp(`^${pattern}(/|$)`).test(path)
  })
}

/**
 * Where the workspaces of the runs are made: outside every temporary folder, in a folder of the developer's home that no rule denies. The
 * read block of Claude Code keeps the model out of the rest of the home, and a run reads only its own `work` folder (its working directory)
 * and its own `tmp` (an additional directory).
 */
export function runsDirectory(home: string): string {
  return join(home, '.saasfoundryai', 'bench', 'runs')
}
