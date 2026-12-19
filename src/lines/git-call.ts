import { spawnSync } from 'node:child_process'

import { LOCAL_PROBE_BOUNDS } from '../utils/local-probe-bounds'

/**
 * The git calls the line commands that write have in common (#1437, #1438): the bounds a call is given, the environment it runs in, and
 * how what git printed is shown. A push and a fetch reach the network, so they get more time than a local probe, and still a bound.
 */

export interface GitCallOptions {
  /** The environment of the git commands; the process's own by default. A spec gives its sandbox's. */
  env?: NodeJS.ProcessEnv
}

export interface GitBounds {
  timeout: number
  killSignal: 'SIGKILL'
}

/** A push and a fetch reach the network: they get more time than the local probes, and still a bound. */
export const NETWORK_BOUNDS: GitBounds = { timeout: 120_000, killSignal: 'SIGKILL' }

/** A rebase or a merge of a whole line writes a working tree: it is local, and more than a probe. */
export const WORKTREE_BOUNDS: GitBounds = { timeout: 600_000, killSignal: 'SIGKILL' }

/** The largest output of a git call read whole: a rebase of a big range can print a lot, and none of it is needed beyond the first lines. */
const MAX_BUFFER = 16 * 1024 * 1024

/**
 * The environment of a git call that reaches the network: git must never ask for a credential on a terminal (`GIT_TERMINAL_PROMPT=0`: it
 * reads `/dev/tty`, so a call with no standard input still waits for an answer until its bound), and so must not ask on a graphical prompt
 * another helper opens (`GIT_ASKPASS` is the user's own and is left). Every git call of the line commands is given it, a read of the clone
 * included: a fetch that asks for a password is a command that hangs on a machine with no one in front of it.
 */
export const NO_PROMPT_ENV: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0' }

/** Runs `git <args>` in `cwd`, bounded, with no terminal to ask anything on and no shell. */
export function runGit(cwd: string, args: string[], options: GitCallOptions & { bounds?: GitBounds; extraEnv?: NodeJS.ProcessEnv } = {}) {
  return spawnSync('git', args, {
    cwd,
    env: { ...(options.env ?? process.env), ...NO_PROMPT_ENV, ...(options.extraEnv ?? {}) },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: MAX_BUFFER,
    ...(options.bounds ?? LOCAL_PROBE_BOUNDS)
  })
}

export const splitLines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')

/** What git printed, without a credential: a URL in a message may carry `user:token@`. */
export const redact = (text: string): string => text.replace(/(\w+:\/\/)[^/@\s]+@/g, '$1')

/** The first lines git and the remote said about a refusal: the cause, without the URL it was talking to and without the hints. */
export function refusalMessage(stderr: string): string {
  const said = splitLines(redact(stderr)).filter((line) => !/^(To |hint:|Everything up-to-date)/.test(line))
  const remote = said
    .filter((line) => line.startsWith('remote:'))
    .map((line) => line.replace(/^remote:\s*/, ''))
    .filter((line) => line !== '')
  return (remote.length > 0 ? remote : said).slice(0, 2).join(' / ') || 'git push failed'
}

/** Why a spawned git did not run at all (not installed, killed on its bound), or `''` when it ran. */
export function spawnFailure(run: { error?: Error }): string {
  if (run.error === undefined) return ''
  return (run.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'git is not installed or not on the PATH' : redact(run.error.message)
}
