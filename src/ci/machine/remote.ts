import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'

import { checkReadOnly } from './probes'

/**
 * The transport of the analysis of a lent machine (#1420, FR-CIP-006): one `ssh` process per session, run without a local shell, with a fixed set of
 * options, towards an alias the developer typed, carrying one command that this release wrote (`probes.ts`). Nothing that comes from the machine, the
 * manifest or the developer ever enters a local or a remote command: the alias is the one thing the developer chooses, it is checked against a
 * closed shape and it comes after `--`, so that it can never be read as an option (`-oProxyCommand=...`).
 *
 * The transport is an interface (`RemoteRunner`) that every caller receives, so that a spec replays recorded output and asserts the calls, and so that
 * nothing here connects to a machine unless the analysis was consented to (`analysis.ts` builds the runner only then).
 */

/**
 * The SSH alias of a machine, as the developer typed it: a name of `~/.ssh/config`, a host name or an address, with an optional `user@`. It starts with a
 * letter or a digit (never `-`, which `ssh` would read as an option), holds no space, no quote, no `=` and no shell character, and is at most 253
 * characters (the longest host name). An IPv6 literal, which needs `:`, is reached through an alias of `~/.ssh/config`.
 */
export const SSH_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,252}$/

export const isSshAlias = (value: unknown): value is string => typeof value === 'string' && SSH_ALIAS_PATTERN.test(value)

/** What an alias that does not hold says, so that a command can show it (the alias itself is never echoed: it may hold a user name). */
export const SSH_ALIAS_RULE = 'an SSH alias starts with a letter or a digit and holds only letters, digits, ".", "_", "@" and "-" (at most 253 characters)'

/**
 * The options of every session. `BatchMode` makes `ssh` fail instead of asking for a password, nothing is forwarded (agent, display, ports), no local
 * command runs, and a session that stops answering ends. `-T` asks for no terminal, so that a login banner or a prompt of the machine cannot sit between
 * the output and the parser.
 *
 * The host key is not left to the file of the developer, which a command-line option beats: `StrictHostKeyChecking=yes` ends the session on a key that is
 * unknown or has changed (the developer connects once by hand, which records it), whatever `~/.ssh/config` says (`accept-new`, `no`), and
 * `UpdateHostKeys=no` stops the session from adding keys to the known hosts file. `ControlMaster=no` and `ControlPath=none` keep it from sharing, or
 * leaving behind, a multiplexed connection that a `Host *` block of the configuration asks for.
 */
export const SSH_FIXED_OPTIONS: readonly string[] = [
  '-T',
  '-o',
  'BatchMode=yes',
  '-o',
  'StrictHostKeyChecking=yes',
  '-o',
  'UpdateHostKeys=no',
  '-o',
  'ControlMaster=no',
  '-o',
  'ControlPath=none',
  '-o',
  'ConnectTimeout=10',
  '-o',
  'ForwardAgent=no',
  '-o',
  'ForwardX11=no',
  '-o',
  'ClearAllForwardings=yes',
  '-o',
  'PermitLocalCommand=no',
  '-o',
  'ServerAliveInterval=15'
]

/** What one session may bring back: a probe is cut at 64 KiB (`parse.ts`), and the stream at 256 KiB, past which the session is ended. */
export const PROBE_OUTPUT_CAP = 64 * 1024
export const STREAM_OUTPUT_CAP = 256 * 1024
/** What is kept of what the session wrote on its error stream, only to name why it failed. */
export const STDERR_CAP = 4 * 1024

/**
 * The locale the script runs under, whatever the developer's configuration sends: `~/.ssh/config` often says `SendEnv LANG LC_*` and most sshd accept
 * it, and a machine that has another locale installed then answers `{ 8,17 8,86 9,47 }` to `sysctl -n vm.loadavg`, `0,0` to `ps`, and a localised date
 * and a 12-hour clock to `sar`: none of that is read by a parser written for the C locale. `env` sets it for the script itself, so that it holds
 * whatever the session carried (and in any login shell, which `NAME=value command` does not: csh does not read it). `S_TIME_FORMAT=ISO` makes `sar`
 * print its date as `YYYY-MM-DD`.
 */
export const REMOTE_LOCALE: readonly string[] = ['LC_ALL=C', 'LANG=C', 'S_TIME_FORMAT=ISO']

/**
 * The command the machine receives: `/bin/sh` reads the script, whatever the login shell is (fish and csh do not read POSIX), under the locale above.
 * The script is a constant of this release (`probes.ts`) and holds no single quote, which the spec of the catalogue checks, so that it needs no escaping.
 */
export function remoteCommand(script: string): string {
  if (script.includes("'")) throw new Error('A remote script holds no single quote: it is wrapped in single quotes.')
  return `exec env ${REMOTE_LOCALE.join(' ')} /bin/sh -c '${script}'`
}

/**
 * The arguments of `ssh`: the fixed options, then `--` so that nothing after it is an option, the alias, then the one remote command. A script that
 * is not made of the read-only forms of the catalogue (`checkReadOnly`) never gets here: the analysis changes nothing on the machine, and this is
 * the last place that says so, whoever built the script.
 */
export function sshArgs(alias: string, script: string): string[] {
  if (!isSshAlias(alias)) throw new Error(`The SSH alias does not hold: ${SSH_ALIAS_RULE}.`)
  const verdict = checkReadOnly(script)
  if (!verdict.ok) throw new Error(`The script is not made of the read-only commands of the catalogue (${verdict.refused.length} refused).`)
  return [...SSH_FIXED_OPTIONS, '--', alias, remoteCommand(script)]
}

/** Why a session that did not run its command failed, read from its error stream and never shown as written: the machine writes it. */
export type RemoteFailure = 'auth' | 'host-key' | 'connect' | 'resolve' | 'not-posix' | 'ssh-missing' | 'other'

export interface RemoteResult {
  /** What the command wrote, decoded as UTF-8 (a byte that is not is replaced) and cut at `STREAM_OUTPUT_CAP`. It is data: the machine wrote it. */
  stdout: string
  /** The status of the command, or `255` when `ssh` itself failed. `null` when the session was ended before it finished (timeout, cap) or never ran. */
  exitCode: number | null
  /** The session was ended because it passed its time. What it wrote before is kept. */
  timedOut: boolean
  /** The session was ended because it wrote more than the stream cap. What came before the cap is kept. */
  truncated: boolean
  /** Set when the session failed before or while running its command, from the error stream. */
  failure: RemoteFailure | null
}

export interface RunLimits {
  /** The session is ended after this many milliseconds. */
  timeoutMs: number
}

/** What every caller of a session receives: a script to run and the limits it runs under. A fake of it replays recorded output. */
export interface RemoteRunner {
  run(script: string, limits: RunLimits): Promise<RemoteResult>
}

/** The error stream of `ssh` or of the remote login, reduced to one of a few names. Its text is never shown: the machine writes it. */
export function classifyStderr(text: string): RemoteFailure {
  if (/Permission denied|Too many authentication failures|No supported authentication/i.test(text)) return 'auth'
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) return 'host-key'
  if (/Could not resolve hostname|Name or service not known|nodename nor servname/i.test(text)) return 'resolve'
  if (/Connection (timed out|refused|reset|closed)|No route to host|Network is unreachable|Operation timed out/i.test(text)) return 'connect'
  if (/is not recognized as an internal or external command|The term 'exec' is not recognized/i.test(text)) return 'not-posix'
  return 'other'
}

/** Decodes what a session wrote. A byte that is not UTF-8 becomes U+FFFD, so that nothing downstream sees an invalid string. */
export const decodeOutput = (bytes: Uint8Array): string => new TextDecoder('utf-8', { fatal: false }).decode(bytes)

/**
 * The environment of `ssh`: what it needs to find its configuration and the agent, and nothing else (no token of the developer's session, and not the
 * developer's locale, which a `SendEnv` of the configuration would forward to the machine; the locale of the script is `REMOTE_LOCALE`).
 */
export const SSH_ENV_KEYS: readonly string[] = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SSH_AUTH_SOCK', 'TMPDIR']

export function sshEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of SSH_ENV_KEYS) if (source[key] !== undefined) env[key] = source[key]
  return env
}

/** What `spawn` has to be: a function that starts a process without a shell. Injected, so that no spec starts `ssh`. */
export type SpawnFunction = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess

/**
 * How long a session that was ended (a time limit, a stream cap) or whose process exited may take to close its pipes before the runner settles
 * without them. `close` waits for the pipes, and a descendant that holds them (a `ProxyCommand`, a multiplexed connection) keeps it from ever firing.
 */
export const KILL_GRACE_MS = 2000

export interface SshRunnerDeps {
  spawn?: SpawnFunction
  env?: NodeJS.ProcessEnv
  /** The grace period above, in milliseconds: `KILL_GRACE_MS` unless a spec shortens it. */
  graceMs?: number
}

/**
 * The runner over `ssh`. It starts `ssh` with `shell: false`, no input and no terminal, reads at most `STREAM_OUTPUT_CAP` bytes of what the command
 * writes (the session is ended past it), and ends the session at the time limit. It never throws on what the machine does: the result says how the
 * session ended. It throws on an alias that does not hold, before it starts anything.
 */
export function createSshRunner(alias: string, deps: SshRunnerDeps = {}): RemoteRunner {
  if (!isSshAlias(alias)) throw new Error(`The SSH alias does not hold: ${SSH_ALIAS_RULE}.`)
  const spawn: SpawnFunction = deps.spawn ?? (nodeSpawn as unknown as SpawnFunction)
  return {
    // async: a script that is refused rejects the call, before anything is started
    async run(script, limits) {
      const args = sshArgs(alias, script)
      return new Promise<RemoteResult>((resolve) => {
        const out: Buffer[] = []
        const err: Buffer[] = []
        let outBytes = 0
        let errBytes = 0
        let timedOut = false
        let truncated = false
        let spawnFailed = false
        let settled = false
        let graceTimer: ReturnType<typeof setTimeout> | undefined
        const grace = deps.graceMs ?? KILL_GRACE_MS

        const child = spawn('ssh', args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: sshEnv(deps.env ?? process.env) })
        const end = (code: number | null) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          clearTimeout(graceTimer)
          const stderr = decodeOutput(Buffer.concat(err))
          const killed = timedOut || truncated
          const failure: RemoteFailure | null = spawnFailed ? 'ssh-missing' : code !== 0 && !killed ? classifyStderr(stderr) : null
          resolve({ stdout: decodeOutput(Buffer.concat(out)), exitCode: spawnFailed || killed ? null : code, timedOut, truncated, failure })
          // what a descendant still writes after this is nobody's: the pipes are let go so that they hold nothing of this process open
          for (const pipe of [child.stdout, child.stderr]) {
            try {
              pipe?.destroy?.()
            } catch {
              // already closed
            }
          }
        }
        // `close` waits for the pipes as well as for the process: one that a descendant holds open would keep the run, and the analysis with it, waiting
        // for ever. After the process was ended or has exited, the runner waits this long for the pipes and then settles with what it has.
        const settleSoon = (code: number | null) => {
          if (settled || graceTimer !== undefined) return
          graceTimer = setTimeout(() => end(code), grace)
        }
        const stop = () => {
          try {
            child.kill('SIGKILL')
          } catch {
            // the process is already gone
          }
          settleSoon(null)
        }
        const timer = setTimeout(() => {
          timedOut = true
          stop()
        }, limits.timeoutMs)

        child.stdout?.on('data', (chunk: Buffer) => {
          if (truncated || settled) return
          const room = STREAM_OUTPUT_CAP - outBytes
          if (chunk.length > room) {
            out.push(chunk.subarray(0, Math.max(room, 0)))
            outBytes = STREAM_OUTPUT_CAP
            truncated = true
            stop()
            return
          }
          out.push(chunk)
          outBytes += chunk.length
        })
        child.stderr?.on('data', (chunk: Buffer) => {
          const room = STDERR_CAP - errBytes
          if (room <= 0 || settled) return
          err.push(chunk.subarray(0, room))
          errBytes += Math.min(chunk.length, room)
        })
        child.on('error', () => {
          spawnFailed = true
          end(null)
        })
        child.on('exit', (code: number | null) => settleSoon(code))
        child.on('close', (code: number | null) => end(code))
      })
    }
  }
}
