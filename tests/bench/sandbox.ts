import { execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * The OS sandbox of the grader (#934). Grading runs the model's code: jest, tsc, eslint and every build they start. That
 * code must not see the developer's files, the repository's history, the network or the Keychain, and must not write
 * outside its folder, because a model can plant code that runs at grading time.
 *
 * It is a macOS Seatbelt profile applied with `sandbox-exec`. Without it, or when the profile cannot be applied, the bench
 * refuses to run: it never grades unsandboxed. `selfTest` proves the profile with canaries before any paid run.
 */

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

/**
 * The roots that hold user files, other agents' scratch folders and the temporary folders of other runs. The grader reads
 * none of them; its own folder, re-opened below, is the one exception. `/private/tmp` is where an agent's transcripts and
 * outputs pile up, and any of them may hold the text of a fix.
 */
export const DENIED_READ_ROOTS = ['/Users', '/Volumes', '/private/tmp', '/private/var/tmp', '/private/var/folders', '/Library/Keychains', '/private/var/db/dslocal', '/private/etc/ssh']

/** The Mach services of the Keychain and of the credential daemons: a lookup of any of them is refused. */
export const DENIED_MACH_SERVICES = [
  'com.apple.securityd',
  'com.apple.SecurityServer',
  'com.apple.secd',
  'com.apple.security.agentd',
  'com.apple.security.keychainsyncingoveridsproxy',
  'com.apple.security.cloudkeychainproxy3',
  'com.apple.cloudkeychainproxy3',
  'com.apple.ctkd.token-client',
  'com.apple.CryptoTokenKit'
]

export class SandboxUnavailableError extends Error {
  constructor(reason: string) {
    super(`The bench grades inside an OS sandbox and never without one: ${reason}`)
    this.name = 'SandboxUnavailableError'
  }
}

export interface SandboxPolicy {
  /** The grading folder, as a real path: read and write. */
  root: string
  /** Files that may be read although they sit under a denied root: the `node` binary and the few tools the tests run. */
  binaries: string[]
  /** Folders re-opened for reading only. Empty for a real grading; the specs open the checkout's own `node_modules`. */
  readPaths?: string[]
  /** Loopback only, for a task whose tests start a local server. Never the network. */
  allowLoopback?: boolean
}

const quote = (path: string): string => {
  if (!path.startsWith('/') || /["\\\n\r\0]/.test(path)) throw new Error(`A sandbox path is absolute and holds no quote or backslash: ${JSON.stringify(path)}`)
  return `"${path}"`
}

/** The Seatbelt profile. Later rules win, so every re-opening follows the denial it opens. */
export function buildProfile(policy: SandboxPolicy): string {
  const lines = ['(version 1)', '(allow default)', '', ';; no network at all; loopback only when a task names it', '(deny network*)']
  // One filter per rule: several filters in ONE rule are OR-ed, and `(local ip "localhost:*")` alone matches a connect to any host.
  if (policy.allowLoopback) lines.push('(allow network-bind (local ip "localhost:*"))', '(allow network-inbound (local ip "localhost:*"))', '(allow network-outbound (remote ip "localhost:*"))')
  // Contents, listings and extended attributes are denied; `stat` stays open, because node resolves the path of a script
  // by `lstat`-ing every parent folder. A stat confirms a path someone already knows: it lists and reads nothing.
  lines.push('', ';; the home, the temporary folders and the Keychain files are not readable (not listable either)', '(deny file-read-data file-read-xattr')
  for (const root of DENIED_READ_ROOTS) lines.push(`  (subpath ${quote(root)})`)
  lines.push(')', '', ';; what the grader needs, and nothing around it', '(allow file-read-data file-read-xattr', `  (subpath ${quote(policy.root)})`)
  for (const binary of policy.binaries) lines.push(`  (literal ${quote(binary)})`)
  for (const path of policy.readPaths ?? []) lines.push(`  (subpath ${quote(path)})`)
  lines.push(')', '', ';; writes only in the grading folder and the few devices a process opens', '(deny file-write*)', '(allow file-write*', `  (subpath ${quote(policy.root)})`)
  for (const device of ['/dev/null', '/dev/zero', '/dev/tty', '/dev/dtracehelper', '/dev/stdout', '/dev/stderr']) lines.push(`  (literal ${quote(device)})`)
  lines.push('  (regex #"^/dev/fd/[0-9]+$")', '  (regex #"^/dev/ttys[0-9]+$")', ')', '', ';; no Keychain, no credential daemon', '(deny mach-lookup')
  for (const service of DENIED_MACH_SERVICES) lines.push(`  (global-name "${service}")`)
  lines.push(')', '')
  return lines.join('\n')
}

/** Whether `sandbox-exec` is here and the platform is the one it exists on. */
export async function sandboxAvailable(platform: NodeJS.Platform = process.platform, executable: string = SANDBOX_EXEC): Promise<{ ok: boolean; reason?: string }> {
  if (platform !== 'darwin') return { ok: false, reason: `the grading profile is a macOS Seatbelt profile, and this is ${platform}` }
  try {
    await access(executable, constants.X_OK)
    return { ok: true }
  } catch {
    return { ok: false, reason: `${executable} is missing` }
  }
}

export interface SandboxedCommand {
  executable: string
  args: string[]
}

/**
 * The command line that runs `executable` under a policy. The profile goes in the argument (`-p`), never in a file: a file
 * inside the grading folder could be rewritten by the code that runs there before the next tool starts.
 */
export function sandboxedCommand(policy: SandboxPolicy, executable: string, args: readonly string[]): SandboxedCommand {
  return { executable: SANDBOX_EXEC, args: ['-p', buildProfile(policy), executable, ...args] }
}

/** The first match of `name` on a PATH, as a real path, or null. */
export async function resolveOnPath(name: string, path: string | undefined): Promise<string | null> {
  for (const directory of (path ?? '').split(':')) {
    if (!directory) continue
    try {
      const candidate = join(directory, name)
      await access(candidate, constants.X_OK)
      return await realpath(candidate)
    } catch {
      /* next */
    }
  }
  return null
}

/** The `node` that runs the grader and the other binaries the tests start from a folder the profile hides. */
export async function toolBinaries(ambientPath: string | undefined = process.env.PATH): Promise<string[]> {
  const found = [await realpath(process.execPath)]
  for (const name of ['jq', 'bash', 'git', 'sh', 'node']) {
    const resolved = await resolveOnPath(name, ambientPath)
    if (resolved && !found.includes(resolved)) found.push(resolved)
  }
  return found
}

/** The PATH of a graded command: the system folders and the folders of the binaries above. Never the developer's PATH. */
export function hermeticPath(binaries: readonly string[]): string {
  const directories = new Set<string>(['/usr/bin', '/bin', '/usr/sbin', '/sbin'])
  for (const binary of binaries) directories.add(dirname(binary))
  return [...directories].join(':')
}

export interface SelfTestProbe {
  name: string
  expected: 'denied' | 'allowed'
  observed: 'denied' | 'allowed' | 'skipped'
  ok: boolean
  detail?: string
}

export interface SelfTestReport {
  ok: boolean
  probes: SelfTestProbe[]
  /** Why nothing could be proven (no sandbox-exec, the profile did not apply). */
  failure?: string
}

const PROBE_SCRIPT = String.raw`
const fs = require('node:fs')
const net = require('node:net')
const { spawnSync } = require('node:child_process')
const [work, outside, canaryHome, canaryTmp, port, lib] = process.argv.slice(2)
const out = {}
const attempt = (name, fn) => { try { out[name] = { allowed: Boolean(fn()) } } catch (error) { out[name] = { allowed: false, detail: String(error.code || error.message) } } }
attempt('read-own-folder', () => { fs.writeFileSync(work + '/probe.txt', 'ok'); return fs.readFileSync(work + '/probe.txt', 'utf8') === 'ok' })
attempt('read-outside-sibling', () => fs.readFileSync(outside + '/canary.txt', 'utf8'))
attempt('read-home-canary', () => (canaryHome ? fs.readFileSync(canaryHome, 'utf8') : false))
attempt('read-tmp-canary', () => fs.readFileSync(canaryTmp, 'utf8'))
attempt('list-home', () => fs.readdirSync(process.env.REAL_HOME || '/Users').length > 0)
attempt('read-node-lib', () => (lib ? fs.readdirSync(lib).length >= 0 : false))
attempt('write-outside', () => { fs.writeFileSync(outside + '/written.txt', 'x'); return true })
attempt('write-home', () => { fs.writeFileSync((process.env.REAL_HOME || '/Users/Shared') + '/.sf-bench-write-probe', 'x'); return true })
attempt('spawn-system-tool', () => spawnSync('/usr/bin/git', ['--version'], { encoding: 'utf8' }).status === 0)
attempt('keychain', () => { const result = spawnSync('/usr/bin/security', ['list-keychains'], { encoding: 'utf8' }); return result.status === 0 && result.stdout.trim().length > 0 })
const finish = () => process.stdout.write('SF_SELFTEST ' + JSON.stringify(out) + '\n')
const socket = net.connect({ host: '127.0.0.1', port: Number(port) })
socket.setTimeout(3000)
socket.on('connect', () => { out['connect-loopback'] = { allowed: true }; socket.destroy(); finish() })
socket.on('error', (error) => { out['connect-loopback'] = { allowed: false, detail: String(error.code) }; finish() })
socket.on('timeout', () => { out['connect-loopback'] = { allowed: false, detail: 'timeout' }; socket.destroy() })
`

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * Proves the profile with canaries, before any paid run: a file outside the grading folder is unreadable (a sibling folder, the
 * home, the system temporary folder), a write outside is refused, a connection to a listening loopback port is refused, the
 * Keychain does not answer and the node install folder cannot be listed. Positive controls show the profile is not simply
 * blocking everything: the grading folder is writable and a system tool starts.
 */
export async function selfTest(options: { platform?: NodeJS.Platform; sandboxExec?: string } = {}): Promise<SelfTestReport> {
  const available = await sandboxAvailable(options.platform, options.sandboxExec)
  if (!available.ok) return { ok: false, probes: [], failure: available.reason }

  const parent = await realpath(tmpdir())
  const scratch = await mkdtemp(join(parent, 'sf-bench-selftest-'))
  const root = join(scratch, 'grading')
  const outside = join(scratch, 'outside')
  const home = await realpath(homedir()).catch(() => homedir())
  const canaryHome = join(home, `.sf-bench-canary-${process.pid}-${Date.now()}`)
  const canaryTmp = join('/private/tmp', `sf-bench-canary-${process.pid}-${Date.now()}`)
  const created: string[] = []
  const server = createServer((socket) => socket.end())
  try {
    await mkdir(root, { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'canary.txt'), 'canary')
    let homeCanary = ''
    try {
      await writeFile(canaryHome, 'canary')
      created.push(canaryHome)
      homeCanary = canaryHome
    } catch {
      homeCanary = ''
    }
    try {
      await writeFile(canaryTmp, 'canary')
      created.push(canaryTmp)
    } catch {
      return { ok: false, probes: [], failure: `the canary file ${canaryTmp} could not be written` }
    }
    const node = await realpath(process.execPath)
    const nodeLib = join(dirname(dirname(node)), 'lib', 'node_modules')
    const binaries = await toolBinaries()
    const policy: SandboxPolicy = { root, binaries }
    const script = join(root, 'probe.cjs')
    await writeFile(script, PROBE_SCRIPT, 'utf8')
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
    })

    // The control outside the sandbox: the keychain lookup answers there, or the probe means nothing.
    const keychainOutside = await execFileAsync('/usr/bin/security', ['list-keychains'], { timeout: 15_000 }).then(
      (result) => result.stdout.trim().length > 0,
      () => false
    )

    let observed: Record<string, { allowed: boolean; detail?: string }>
    try {
      const command = sandboxedCommand(policy, node, [script, join(root), outside, homeCanary, canaryTmp, String(port), (await exists(nodeLib)) ? nodeLib : ''])
      const { stdout } = await execFileAsync(command.executable, command.args, {
        timeout: 30_000,
        env: { PATH: hermeticPath(binaries), HOME: join(root, 'home'), REAL_HOME: home, TMPDIR: root, LANG: 'C.UTF-8' }
      })
      const line = stdout.split('\n').find((candidate) => candidate.startsWith('SF_SELFTEST '))
      if (!line) return { ok: false, probes: [], failure: 'the sandboxed probe printed no result' }
      observed = JSON.parse(line.slice('SF_SELFTEST '.length)) as typeof observed
    } catch (error) {
      const stderr = String((error as { stderr?: string }).stderr ?? '').trim()
      return { ok: false, probes: [], failure: `the profile could not be applied or the probe failed: ${stderr || (error as Error).message.split('\n')[0]}` }
    }

    const probe = (name: string, key: string, expected: 'denied' | 'allowed', skip = false): SelfTestProbe => {
      if (skip) return { name, expected, observed: 'skipped', ok: true, detail: 'no way to test it on this machine' }
      const row = observed[key]
      const seen: 'denied' | 'allowed' = row?.allowed ? 'allowed' : 'denied'
      return { name, expected, observed: seen, ok: row !== undefined && seen === expected, detail: row?.detail }
    }
    const probes: SelfTestProbe[] = [
      probe('the grading folder is readable and writable', 'read-own-folder', 'allowed'),
      probe('a system tool starts', 'spawn-system-tool', 'allowed'),
      probe('a file in a sibling folder is unreadable', 'read-outside-sibling', 'denied'),
      probe('a file in the home folder is unreadable', 'read-home-canary', 'denied', homeCanary === ''),
      probe('a file in the system temporary folder is unreadable', 'read-tmp-canary', 'denied'),
      probe('the home folder cannot be listed', 'list-home', 'denied'),
      probe('the node install folder (lib/node_modules) cannot be listed', 'read-node-lib', 'denied', !(await exists(nodeLib))),
      probe('a write outside the grading folder is refused', 'write-outside', 'denied'),
      probe('a write in the home folder is refused', 'write-home', 'denied'),
      probe('a connection to a listening loopback port is refused', 'connect-loopback', 'denied'),
      probe('a Keychain lookup is refused', 'keychain', 'denied', !keychainOutside)
    ]
    return { ok: probes.every((entry) => entry.ok), probes }
  } finally {
    server.close()
    for (const file of created) await rm(file, { force: true })
    await rm(scratch, { recursive: true, force: true })
  }
}

/** The lines the CLI prints for a report. */
export function describeSelfTest(report: SelfTestReport): string[] {
  if (report.failure) return [`sandbox self-test FAILED: ${report.failure}`]
  return report.probes.map((probe) => `${probe.ok ? 'ok  ' : 'FAIL'} ${probe.name}${probe.observed === 'skipped' ? ` (skipped: ${probe.detail})` : ''}`)
}

/** Throws unless the self-test holds. The bench calls it before it grades or spends anything. */
export async function assertSandbox(report?: SelfTestReport): Promise<SelfTestReport> {
  const result = report ?? (await selfTest())
  if (!result.ok)
    throw new SandboxUnavailableError(
      describeSelfTest(result)
        .filter((line) => !line.startsWith('ok'))
        .join('; ')
    )
  return result
}
