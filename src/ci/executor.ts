import { execFile } from 'node:child_process'
import { access, constants, realpath, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join, relative, sep } from 'node:path'

/**
 * `sf ci executor [--json]` (#1425, FR-CIP-010, AC-2): whether an executor with an interface, MoltenTerm, is present for the developer, so that a session can point to
 * it. It is found out, never guessed: a `molten` command of the `PATH` answers `molten version` with `MoltenTerm <version>`, and `molten help`, which MoltenTerm runs
 * only in one of its terminals, says whether this terminal is one. **Nothing in the CI depends on the answer**: the manifest, the placement and every `sf ci` command
 * are the same without an executor, and this command changes nothing.
 *
 * The command found is only taken from outside the project: a `molten` in the checkout, in any `node_modules` (which `npm run` puts first on the `PATH`), behind a
 * relative `PATH` entry or behind a link into the checkout is never run. Nothing it prints is repeated, but the version it matched.
 *
 * Exit codes: `0` for any answer, `1` outside a Git checkout.
 */

export const EXECUTOR_VERSION = 1

/** How long each question has: an app that does not answer must not hold a session. */
const EXECUTOR_TIMEOUT_MS = 5_000

const MOLTEN_VERSION = /^MoltenTerm (\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,20})?)(?![0-9A-Za-z.-])/

/** Runs `file` with the arguments and resolves its standard output; rejects when it fails or does not answer in time. */
export type MoltenRunner = (file: string, args: string[]) => Promise<string>

export interface ExecutorPresence {
  executorVersion: typeof EXECUTOR_VERSION
  detected: boolean
  name: 'MoltenTerm' | null
  version: string | null
  /** This terminal is one of the executor's, so its interface is in view. */
  terminal: boolean
  /** Why none is detected. `null` when one is. */
  reason: string | null
}

const runMolten: MoltenRunner = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: EXECUTOR_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))))
  })

const within = (folder: string, path: string): boolean => {
  const from = relative(folder, path)
  return from === '' || (from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from))
}
const inPackages = (path: string): boolean => path.split(sep).includes('node_modules')

/** The `molten` command of a `PATH` that the project cannot have put there, or `null`. */
export async function findMolten(pathVariable: string, root: string, platform: string = process.platform): Promise<string | null> {
  const project = await realpath(root).catch(() => root)
  const name = platform === 'win32' ? 'molten.exe' : 'molten'
  for (const entry of pathVariable.split(delimiter)) {
    if (!isAbsolute(entry)) continue
    const candidate = join(entry, name)
    try {
      const target = await realpath(candidate)
      if (!(await stat(target)).isFile()) continue
      await access(target, constants.X_OK)
      const folder = await realpath(entry)
      if ([candidate, folder, target].some((path) => within(project, path) || inPackages(path))) continue
      return candidate
    } catch {
      // nothing runnable there
    }
  }
  return null
}

const none = (reason: string): ExecutorPresence => ({ executorVersion: EXECUTOR_VERSION, detected: false, name: null, version: null, terminal: false, reason })

export async function detectExecutor(params: { root: string; path?: string; run?: MoltenRunner }): Promise<ExecutorPresence> {
  const run = params.run ?? runMolten
  const molten = await findMolten(params.path ?? process.env.PATH ?? '', params.root)
  if (molten === null) return none('no molten command is on the PATH of this terminal')
  const version = await run(molten, ['version'])
    .then((output) => MOLTEN_VERSION.exec(output)?.[1])
    .catch(() => undefined)
  if (version === undefined) return none('the molten command on the PATH did not answer as MoltenTerm')
  const terminal = await run(molten, ['help']).then(
    () => true,
    () => false
  )
  return { executorVersion: EXECUTOR_VERSION, detected: true, name: 'MoltenTerm', version, terminal, reason: null }
}

/** The text of `sf ci executor`, as lines. */
export function executorLines(presence: ExecutorPresence): string[] {
  const head = presence.detected
    ? presence.terminal
      ? `Executor: ${presence.name} ${presence.version}, and this terminal is one of its terminals.`
      : `Executor: ${presence.name} ${presence.version} is installed, and this terminal is not one of its terminals.`
    : `Executor: none detected, ${presence.reason}.`
  return [head, 'Nothing in the CI depends on it: the manifest, the placement and every sf ci command are the same without it.']
}
