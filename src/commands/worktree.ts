import chalk from 'chalk'
import type { Command } from 'commander'

import { prepareWorktreeDependencies, renderDepsResult, WorktreeDepsError } from '../worktree/deps'
import { createHost } from '../worktree/host'

export interface WorktreeDepsCommandOptions {
  force?: boolean
  /** Commander sets it to `false` for `--no-clone`, and to `true` otherwise. */
  clone?: boolean
}

/**
 * `sf worktree deps [path]` (#1454): fill the dependencies of a new worktree, by a copy-on-write clone of the primary checkout's
 * `node_modules` when it can and by `npm ci --prefer-offline` when it cannot. It prints the path it took and the time it took.
 *
 * Exit codes (.claude/docs/exit-codes.md): `0` when the dependencies are in place, whichever path filled them; `1` when the
 * command refused (the primary checkout, a project that is not npm, a `node_modules` that is already there) or an install failed.
 */
export async function worktreeDepsCommand(path: string | undefined, options: WorktreeDepsCommandOptions = {}): Promise<void> {
  try {
    const result = await prepareWorktreeDependencies({ path: path ?? process.cwd(), force: options.force === true, clone: options.clone !== false }, createHost(), (line) => console.log(line))
    console.log(renderDepsResult(result))
  } catch (error) {
    if (!(error instanceof WorktreeDepsError)) throw error
    console.error(chalk.red(`Error: ${error.message}`))
    process.exitCode = 1
  }
}

export function registerWorktreeCommands(worktree: Command): Command {
  worktree
    .command('deps')
    .description("Fill a worktree's dependencies: clone the primary checkout's node_modules copy-on-write when the lockfiles match, else npm ci --prefer-offline")
    .argument('[path]', 'A directory of the worktree (default: the current directory)')
    .option('--force', "Remove the worktree's own node_modules first when it already has one")
    .option('--no-clone', 'Never clone: always run npm ci --prefer-offline')
    .action((path: string | undefined, options: WorktreeDepsCommandOptions) => worktreeDepsCommand(path, options))
  return worktree
}
