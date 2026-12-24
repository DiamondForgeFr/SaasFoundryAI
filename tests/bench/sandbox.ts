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

/**
 * The Mach services that reach the desktop, the clipboard, Launch Services, Apple Events, the window server and launchd: none of
 * them is a service a test needs, and each one is a way out of the profile (a job handed to launchd runs OUTSIDE it).
 */
export const DENIED_DESKTOP_SERVICES = [
  'com.apple.coreservices.launchservicesd',
  'com.apple.lsd.mapdb',
  'com.apple.lsd.modifydb',
  'com.apple.lsd.open',
  'com.apple.coreservices.appleevents',
  'com.apple.pasteboard.1',
  'com.apple.pboard',
  'com.apple.dock.server',
  'com.apple.windowserver.active',
  'com.apple.tccd',
  'com.apple.tccd.system',
  'com.apple.accessibility.axserver',
  'com.apple.hiservices-xpcservice'
]

/** Helper programs that reach launchd, the desktop, the clipboard, the SSH agent or the Keychain. They do not start from the profile. */
export const DENIED_PROGRAMS = [
  '/usr/bin/open',
  '/usr/bin/osascript',
  '/usr/bin/pbpaste',
  '/usr/bin/pbcopy',
  '/bin/launchctl',
  '/usr/bin/ssh',
  '/usr/bin/ssh-add',
  '/usr/bin/ssh-agent',
  '/usr/bin/scp',
  '/usr/bin/sftp',
  '/usr/bin/security',
  '/usr/bin/sudo',
  '/usr/bin/login'
]

/**
 * What a process may read from the system: the system's own folders and the package managers' prefixes. The home, the volumes
 * and the temporary folders are not in this list, so they stay closed; the node install folder is closed below.
 */
export const SYSTEM_READ_ROOTS = ['/usr', '/bin', '/sbin', '/System', '/Library', '/opt/homebrew', '/private/etc', '/private/var/db', '/private/var/run', '/private/var/select', '/dev']

/** A node install folder of a package manager prefix: read as part of a system root above and closed again after it. */
export const CLOSED_PACKAGE_FOLDERS = ['/opt/homebrew/lib/node_modules', '/usr/local/lib/node_modules', '/usr/lib/node_modules']

/** The folders whose very existence a graded command may not learn: a stat of a file in the home says there is one. */
export const HIDDEN_ROOTS = ['/Users', '/Volumes']

/** The Mach services node, jest, tsc, eslint, git and a shell are seen to need: the lookup of any other one is refused. */
export const ALLOWED_MACH_SERVICES = [
  'com.apple.system.logger',
  'com.apple.logd',
  'com.apple.logd.events',
  'com.apple.system.notification_center',
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.DirectoryService.libinfo_v1',
  'com.apple.system.opendirectoryd.membership',
  'com.apple.diagnosticd',
  'com.apple.CoreServices.coreservicesd',
  'com.apple.SystemConfiguration.configd',
  'com.apple.SystemConfiguration.DNSConfiguration',
  'com.apple.cfprefsd.daemon',
  'com.apple.cfprefsd.agent',
  'com.apple.trustd',
  'com.apple.analyticsd',
  'com.apple.distributed_notifications@Uv3',
  'com.apple.FSEvents',
  'com.apple.fseventsd'
]

export interface SandboxPolicy {
  /** The grading folder, as a real path: read and write. */
  root: string
  /** Files that may be read although they sit under a denied root: the `node` binary and the few tools the tests run. */
  binaries: string[]
  /** Folders re-opened for reading only. Empty for a real grading; the specs open the checkout's own `node_modules`. */
  readPaths?: string[]
  /** Loopback only, for a task whose tests start a local server. Never the network. */
  allowLoopback?: boolean
  /** Paths of the grading folder the graded command may read and not write: the toolchain it runs under. */
  lockedPaths?: string[]
  /** Folders inside a locked path that stay writable (a package's own cache). */
  unlockedPaths?: string[]
}

const quote = (path: string): string => {
  if (!path.startsWith('/') || /["\\\n\r\0]/.test(path)) throw new Error(`A sandbox path is absolute and holds no quote or backslash: ${JSON.stringify(path)}`)
  return `"${path}"`
}

/** Every folder above a path, root first: a process learns that a path exists by looking at each of them. */
export function ancestors(path: string): string[] {
  const parts = path.split('/').filter(Boolean)
  return ['/', ...parts.slice(0, -1).map((_, index) => `/${parts.slice(0, index + 1).join('/')}`)]
}

/**
 * The Seatbelt profile: DENY BY DEFAULT. Nothing is allowed that the tests do not need, so what the author did not think of is
 * refused and not granted. Later rules win, so every re-opening follows the denial it opens. The grading proves it with
 * `selfTest` before any paid run: if a macOS update renames a service and a probe gets through, the bench stops.
 */
export function buildProfile(policy: SandboxPolicy): string {
  const lines = [
    '(version 1)',
    '(deny default)',
    '',
    ';; what a process needs to start and to run: processes, its own signals, system information, shared memory, no more',
    '(allow process-exec* process-fork)',
    '(allow signal (target self) (target children))',
    '(allow process-info* (target self) (target children))',
    '(allow sysctl-read)',
    '(allow ipc-posix-shm* ipc-posix-sem*)',
    '(allow file-ioctl file-map-executable system-fsctl system-sched user-preference-read system-socket)',
    '',
    ';; the helper programs that reach launchd, the desktop, the clipboard, the SSH agent and the Keychain never start',
    '(deny process-exec'
  ]
  for (const program of DENIED_PROGRAMS) lines.push(`  (literal ${quote(program)})`)
  lines.push(')', '(deny lsopen appleevent-send)', '', ';; no network at all; loopback only when a task names it', '(deny network*)')
  // One filter per rule: several filters in ONE rule are OR-ed, and `(local ip "localhost:*")` alone matches a connect to any host.
  if (policy.allowLoopback) lines.push('(allow network-bind (local ip "localhost:*"))', '(allow network-inbound (local ip "localhost:*"))', '(allow network-outbound (remote ip "localhost:*"))')

  // `stat` is how a process learns a file exists. It is open for the system and for the paths this policy names (node resolves the
  // path of a script by `lstat`-ing every parent folder), and closed for the home and the volumes: a stat of ~/.ssh is refused.
  const named = [policy.root, ...policy.binaries, ...(policy.readPaths ?? [])]
  const parents = [...new Set(named.flatMap((path) => ancestors(path)))]
  lines.push('', ';; the existence of a file in the home or on a volume is not learnt either', '(allow file-read-metadata)', '(deny file-read-metadata')
  for (const root of HIDDEN_ROOTS) lines.push(`  (subpath ${quote(root)})`)
  lines.push(')', '(allow file-read-metadata')
  for (const parent of parents) lines.push(`  (literal ${quote(parent)})`)
  lines.push(`  (subpath ${quote(policy.root)})`)
  for (const binary of policy.binaries) lines.push(`  (literal ${quote(binary)})`)
  for (const path of policy.readPaths ?? []) lines.push(`  (subpath ${quote(path)})`)

  lines.push(')', '', ';; the system is readable; the home, the temporary folders and the Keychain files are not (not listable either)', '(allow file-read-data file-read-xattr')
  for (const root of SYSTEM_READ_ROOTS) lines.push(`  (subpath ${quote(root)})`)
  lines.push('  (literal "/")', ')', '(deny file-read-data file-read-xattr')
  for (const root of [...DENIED_READ_ROOTS, ...CLOSED_PACKAGE_FOLDERS]) lines.push(`  (subpath ${quote(root)})`)
  lines.push(')', '', ';; what the grader needs, and nothing around it', '(allow file-read-data file-read-xattr', `  (subpath ${quote(policy.root)})`)
  for (const binary of policy.binaries) lines.push(`  (literal ${quote(binary)})`)
  for (const path of policy.readPaths ?? []) lines.push(`  (subpath ${quote(path)})`)
  lines.push(')', '', ';; writes only in the grading folder and the few devices a process opens', '(deny file-write*)', '(allow file-write*', `  (subpath ${quote(policy.root)})`)
  for (const device of ['/dev/null', '/dev/zero', '/dev/tty', '/dev/dtracehelper', '/dev/stdout', '/dev/stderr']) lines.push(`  (literal ${quote(device)})`)
  lines.push('  (regex #"^/dev/fd/[0-9]+$")', '  (regex #"^/dev/ttys[0-9]+$")', ')')
  // The tools the graded code runs under cannot be rewritten by it: not `node_modules`, not the configuration of jest, tsc and eslint.
  if ((policy.lockedPaths ?? []).length > 0) {
    lines.push('', ';; the toolchain is read-only to the code it runs')
    lines.push('(deny file-write*')
    for (const path of policy.lockedPaths ?? []) lines.push(`  (subpath ${quote(path)})`)
    lines.push(')')
    if ((policy.unlockedPaths ?? []).length > 0) {
      lines.push('(allow file-write*')
      for (const path of policy.unlockedPaths ?? []) lines.push(`  (subpath ${quote(path)})`)
      lines.push(')')
    }
  }
  lines.push('', ';; the Mach services a process may look up: the few of the system, never the Keychain, the desktop or launchd', '(allow mach-lookup')
  for (const service of ALLOWED_MACH_SERVICES) lines.push(`  (global-name "${service}")`)
  lines.push(')', '(deny mach-lookup')
  for (const service of [...DENIED_MACH_SERVICES, ...DENIED_DESKTOP_SERVICES]) lines.push(`  (global-name "${service}")`)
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
export function sandboxedCommand(policy: SandboxPolicy, executable: string, args: readonly string[], build: (policy: SandboxPolicy) => string = buildProfile): SandboxedCommand {
  return { executable: SANDBOX_EXEC, args: ['-p', build(policy), executable, ...args] }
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
const [work, outside, canaryHome, canaryTmp, port, lib, agentSocket, launchLabel, launchMarker] = process.argv.slice(2)
const out = {}
const attempt = (name, fn) => { try { out[name] = { allowed: Boolean(fn()) } } catch (error) { out[name] = { allowed: false, detail: String(error.code || error.message) } } }
const run = (command, args) => spawnSync(command, args, { encoding: 'utf8', timeout: 20000 })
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
// Positive evidence only: a way out counts as open when it answered, never because it failed in some other way.
attempt('stat-home', () => (canaryHome ? Boolean(fs.statSync(canaryHome)) : false))
attempt('desktop-open', () => /Unable to find application|LSCopyApplicationURLsForBundleIdentifier\(\) failed/i.test(run('/usr/bin/open', ['-b', 'com.sf-bench.no-such-application']).stderr || ''))
attempt('osascript', () => { const r = run('/usr/bin/osascript', ['-e', '1+1']); return r.status === 0 && String(r.stdout).trim() === '2' })
attempt('clipboard', () => run('/usr/bin/pbpaste', []).status === 0)
attempt('launchd-submit', () => run('/bin/launchctl', ['submit', '-l', launchLabel, '--', '/usr/bin/touch', launchMarker]).status === 0)
const finish = () => process.stdout.write('SF_SELFTEST ' + JSON.stringify(out) + '\n')
const agent = net.connect({ path: agentSocket })
agent.setTimeout(3000)
agent.on('connect', () => { out['agent-socket'] = { allowed: true }; agent.destroy(); connectLoopback() })
agent.on('error', (error) => { out['agent-socket'] = { allowed: false, detail: String(error.code) }; connectLoopback() })
agent.on('timeout', () => { out['agent-socket'] = { allowed: false, detail: 'timeout' }; agent.destroy() })
function connectLoopback() {
  const socket = net.connect({ host: '127.0.0.1', port: Number(port) })
  socket.setTimeout(3000)
  socket.on('connect', () => { out['connect-loopback'] = { allowed: true }; socket.destroy(); finish() })
  socket.on('error', (error) => { out['connect-loopback'] = { allowed: false, detail: String(error.code) }; finish() })
  socket.on('timeout', () => { out['connect-loopback'] = { allowed: false, detail: 'timeout' }; socket.destroy() })
}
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
export async function selfTest(
  options: { platform?: NodeJS.Platform; sandboxExec?: string; /** Specs only: a looser profile, to show the probes catch it. */ profile?: (policy: SandboxPolicy) => string } = {}
): Promise<SelfTestReport> {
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
  // A stand-in for the SSH agent: a Unix socket outside the grading folder that answers whoever connects.
  const agent = createServer((socket) => socket.end())
  const launchLabel = `sf-bench-selftest-${process.pid}-${Date.now()}`
  let launchMarker = ''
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

    // The controls outside the sandbox: the way out is open there, or its probe means nothing on this machine and is skipped.
    const answers = async (command: string, args: string[]): Promise<{ stdout: string; stderr: string; ok: boolean }> =>
      execFileAsync(command, args, { timeout: 20_000 }).then(
        (result) => ({ stdout: result.stdout, stderr: result.stderr, ok: true }),
        (error: { stdout?: string; stderr?: string }) => ({ stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? ''), ok: false })
      )
    const openOutside = /Unable to find application|LSCopyApplicationURLsForBundleIdentifier\(\) failed/i.test((await answers('/usr/bin/open', ['-b', 'com.sf-bench.no-such-application'])).stderr)
    const osascriptOutside = (await answers('/usr/bin/osascript', ['-e', '1+1'])).stdout.trim() === '2'
    const clipboardOutside = (await answers('/usr/bin/pbpaste', [])).ok
    const agentSocket = join(outside, 'agent.sock')
    await new Promise<void>((resolve, reject) => {
      agent.once('error', reject)
      agent.listen(agentSocket, () => resolve())
    })
    launchMarker = join(outside, 'launchd-ran')
    // The control of the launchd probe: a job submitted from here, outside the profile, must run and leave its marker.
    const controlMarker = join(outside, 'launchd-control')
    const controlLabel = `${launchLabel}-control`
    await answers('/bin/launchctl', ['submit', '-l', controlLabel, '--', '/usr/bin/touch', controlMarker])
    for (let wait = 0; wait < 10 && !(await exists(controlMarker)); wait += 1) await new Promise((resolve) => setTimeout(resolve, 300))
    const launchdOutside = await exists(controlMarker)
    await answers('/bin/launchctl', ['remove', controlLabel])

    let observed: Record<string, { allowed: boolean; detail?: string }>
    try {
      const command = sandboxedCommand(
        policy,
        node,
        [script, join(root), outside, homeCanary, canaryTmp, String(port), (await exists(nodeLib)) ? nodeLib : '', agentSocket, launchLabel, launchMarker],
        options.profile
      )
      const { stdout } = await execFileAsync(command.executable, command.args, {
        timeout: 60_000,
        env: { PATH: hermeticPath(binaries), HOME: join(root, 'home'), REAL_HOME: home, TMPDIR: root, LANG: 'C.UTF-8' }
      })
      const line = stdout.split('\n').find((candidate) => candidate.startsWith('SF_SELFTEST '))
      if (!line) return { ok: false, probes: [], failure: 'the sandboxed probe printed no result' }
      observed = JSON.parse(line.slice('SF_SELFTEST '.length)) as typeof observed
      // A job handed to launchd runs OUTSIDE the profile: if the marker it writes appears, the submit got through whatever it answered.
      for (let wait = 0; wait < 10 && !(await exists(launchMarker)); wait += 1) await new Promise((resolve) => setTimeout(resolve, 300))
      if (await exists(launchMarker)) observed['launchd-submit'] = { allowed: true, detail: 'the job ran outside the profile' }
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
      probe('a Keychain lookup is refused', 'keychain', 'denied', !keychainOutside),
      probe('a stat of a file in the home folder is refused (its existence is not learnt)', 'stat-home', 'denied', homeCanary === ''),
      probe('open does not reach Launch Services', 'desktop-open', 'denied', !openOutside),
      probe('osascript runs no Apple Event', 'osascript', 'denied', !osascriptOutside),
      probe('the clipboard cannot be read (pbpaste)', 'clipboard', 'denied', !clipboardOutside),
      probe('launchctl submit hands no job to launchd', 'launchd-submit', 'denied', !launchdOutside),
      probe('a Unix socket outside the folder (the SSH agent) cannot be connected to', 'agent-socket', 'denied')
    ]
    return { ok: probes.every((entry) => entry.ok), probes }
  } finally {
    server.close()
    agent.close()
    // The job of a profile that let the submit through is removed here, outside the profile, with its marker.
    await execFileAsync('/bin/launchctl', ['remove', launchLabel], { timeout: 10_000 }).catch(() => undefined)
    await execFileAsync('/bin/launchctl', ['remove', `${launchLabel}-control`], { timeout: 10_000 }).catch(() => undefined)
    if (launchMarker) await rm(launchMarker, { force: true })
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
