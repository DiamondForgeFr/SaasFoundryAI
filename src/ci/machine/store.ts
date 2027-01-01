import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { LedgerLockNotAFile, LedgerLockTimeout, withLock } from '../../harness/delegation-ledger'
import { resolveGitCommonDir } from '../../harness/git-agent-scope'
import type { CiArch, CiCommitment } from '../../types'
import { isObject } from '../config-issue'
import { isMachineLabel, isReservedResourceId, readCiResources } from '../resources'
import { MAX_CORES, capacityOf, proposedCommitment, type AnalysisOutcome, type AnalysisReport, type MachineCapacity } from './analysis'
import { HOSTING_SIGNAL_LABELS, type HostingSignal, type HostingVerdict } from './hosting'
import type { ProbePlatform } from './probes'
import { isSshAlias } from './remote'

/**
 * What the clone keeps about a lent machine and the manifest never holds (#1420, FR-CIP-006, AC-3): the SSH alias the developer typed, the address of each
 * site the machine serves and the CI must not slow down, and a summary of the last analysis. A machine is named, never located or unlocked, in a repository
 * other people clone, so this is where "how to reach it" lives: `<git-common-dir>/saasfoundry/ci-machines/machines.json`, keyed by the label of the machine.
 *
 * The file is private to the developer's computer. It is in the Git directory, which Git never tracks. It is written `0600` in a folder of its own, created
 * `0700` (the `saasfoundry` folder above it is shared with the other features of the clone, which keep their files there, and its mode is not this module's to
 * change), by a temporary file that is renamed over it (an interrupted write leaves the old file, never half of a new one), and **never through a link**: a
 * link at the place of the file, or of either folder, is refused, on writing and on reading. It holds no absolute path, and no key, password or token: how to
 * log in stays in the developer's SSH agent and `~/.ssh/config`.
 *
 * A change is made under an exclusive lock (`machines.lock`, in the same folder), read and written inside it, so that commands that run at the same time
 * (several `analyze` of several machines, a `commit` beside an `analyze`) keep each other's work: without it, each reads the file before any of the others
 * has written, and the last writer drops the rest while every one of them says it kept its own.
 *
 * It is read strictly. A file that is too large, that others can read, that is not JSON or that holds a key this release does not list is refused, never
 * half-read, and what a command was going to do with it is not done. Nothing the machine wrote ever enters it: the analysis is kept as numbers, the
 * verdict and the ids of the signals, never as text from the machine.
 */

/** The folder of the store, in the `saasfoundry` folder of the Git directory: its own, so that its mode is its own to set. */
export const MACHINE_STORE_DIR = 'ci-machines'
export const MACHINE_STORE_FILE = 'machines.json'
export const MACHINE_STORE_LOCK = 'machines.lock'
export const MACHINE_STORE_VERSION = 1
/** How long a change waits for the lock of another command, in milliseconds. */
export const MACHINE_STORE_LOCK_WAIT_MS = 10_000
/** The most a store holds: a file past this is not one of this release's. */
export const STORE_MAX_BYTES = 256 * 1024
export const STORE_MAX_MACHINES = 64
export const STORE_MAX_SITES = 32
/** The longest address of a site, the same bound browsers and servers commonly give a URL. */
export const SITE_URL_MAX_LENGTH = 2048

export class MachineStoreError extends Error {}

export interface StoredAnalysis {
  /** When the analysis ran, as an ISO date and time (UTC). */
  at: string
  status: 'done' | 'interrupted'
  platform: ProbePlatform
  arch: CiArch | null
  /**
   * What the machine measured of its own size (the cores, the total memory, the disk the home directory is on): what no cap of its commitment may exceed.
   * `null` for what was not read. An analysis kept before this was recorded reads as all `null`: its caps are not checked.
   */
  capacity: MachineCapacity
  hosting: { verdict: HostingVerdict; signals: HostingSignal[] }
  /**
   * What the analysis proposed, as the commitment the manifest holds, and whether its window was measured, a default that was not, or none. `null` for a
   * machine that looks like shared hosting: nothing is proposed before the terms of the host are known to allow CI.
   */
  proposal: { commitment: CiCommitment; window: 'measured' | 'default' | 'none' } | null
}

export interface MachineLocal {
  /** The SSH alias, as the developer typed it. Absent for a machine that was never analysed. */
  ssh?: string
  /** The address of each protected site of the machine, by the label the manifest names it with. */
  sites?: Record<string, string>
  analysis?: StoredAnalysis
}

export interface MachineStore {
  v: typeof MACHINE_STORE_VERSION
  /** Keyed by the label of the machine in lower case: the manifest compares labels without regard to case. */
  machines: Record<string, MachineLocal>
}

export type StoreReading = { ok: true; exists: boolean; store: MachineStore } | { ok: false; problem: string }

/** Where the clone keeps its machines: the Git directory shared by every worktree. `undefined` outside a Git checkout. */
export async function machineStorePath(root: string): Promise<string | undefined> {
  const commonDir = await resolveGitCommonDir(root)
  return commonDir === undefined ? undefined : join(commonDir, 'saasfoundry', MACHINE_STORE_DIR, MACHINE_STORE_FILE)
}

/** The key of a label in the store. */
export const machineKey = (label: string): string => label.toLowerCase()

/** Whether an object has a key of its own: a label is a name, and `constructor` is the name of a property of every object. */
const hasOwn = (object: object | undefined, key: string): boolean => object !== undefined && Object.prototype.hasOwnProperty.call(object, key)

/** What is kept for a label, or `undefined`: only what the store holds under it, never what an object inherits. */
export const machineLocalOf = (store: MachineStore, label: string): MachineLocal | undefined => (hasOwn(store.machines, machineKey(label)) ? store.machines[machineKey(label)] : undefined)

/** The address kept for a protected site of a machine, or `undefined`: by the label of the site, without regard to case, and only a site the machine holds. */
export const siteUrlOf = (local: MachineLocal | undefined, site: string): string | undefined => (hasOwn(local?.sites, machineKey(site)) ? local?.sites?.[machineKey(site)] : undefined)

const OWN_WHERE = `the file of this clone that keeps the machines (${MACHINE_STORE_FILE} in the ${MACHINE_STORE_DIR} folder of the saasfoundry folder of its Git directory)`

// ───────────────────────────────────────────────────────────────────────────
// The address of a site
// ───────────────────────────────────────────────────────────────────────────

export type SiteUrlCheck = { ok: true; url: string } | { ok: false; reason: string }

/** Printable ASCII, no space: a control character, a bidirectional mark, a zero-width one and a space never enter an address. */
const SITE_URL_CHARACTERS = /^[\x21-\x7e]+$/

/**
 * Whether a value is the address of a site to probe: an `http` or `https` URL of printable ASCII, with a host and nothing a secret could ride in (no user
 * name or password, no query, no fragment). The reason never echoes the address, which resolves to the machine.
 */
export function checkSiteUrl(value: unknown): SiteUrlCheck {
  if (typeof value !== 'string' || value === '') return { ok: false, reason: 'the address of a site is a URL' }
  if (value.length > SITE_URL_MAX_LENGTH) return { ok: false, reason: `the address of a site is at most ${SITE_URL_MAX_LENGTH} characters` }
  if (!SITE_URL_CHARACTERS.test(value)) return { ok: false, reason: 'the address of a site holds printable ASCII only: no space, no control character, no bidirectional mark' }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return { ok: false, reason: 'the address of a site is a URL' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'the address of a site is an http or https URL' }
  if (parsed.hostname === '') return { ok: false, reason: 'the address of a site names a host' }
  if (parsed.username !== '' || parsed.password !== '') return { ok: false, reason: 'the address of a site carries no user name or password' }
  if (parsed.search !== '' || parsed.hash !== '' || value.includes('?') || value.includes('#')) return { ok: false, reason: 'the address of a site carries no query and no fragment' }
  return { ok: true, url: value }
}

// ───────────────────────────────────────────────────────────────────────────
// The analysis it keeps
// ───────────────────────────────────────────────────────────────────────────

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/
const HOSTING_VERDICTS: readonly HostingVerdict[] = ['shared-hosting', 'vps-or-dedicated', 'unknown']
const HOSTING_SIGNALS = Object.keys(HOSTING_SIGNAL_LABELS) as HostingSignal[]
/** What an analysis always holds. Its `capacity` is not listed: an analysis kept before the capacity was recorded has none, and reads as one that does not know it. */
const ANALYSIS_KEYS = ['at', 'status', 'platform', 'arch', 'hosting', 'proposal']
const MACHINE_KEYS = ['ssh', 'sites', 'analysis']
const CAPACITY_KEYS = ['cores', 'memoryGb', 'diskGb']
/** The largest memory or disk, in gigabytes, a capacity is read for: a petabyte, past which what a machine says of itself is not read. */
const CAPACITY_MAX_GB = 1_000_000
const UNKNOWN_CAPACITY: MachineCapacity = { cores: null, memoryGb: null, diskGb: null }

/** The analysis a store keeps, from the outcome of a run: what a later `commit` reads, and no text the machine wrote. */
export function storedAnalysisOf(outcome: Extract<AnalysisOutcome, { report: AnalysisReport }>, at: Date): StoredAnalysis {
  const { report } = outcome
  return {
    at: at.toISOString(),
    status: outcome.status,
    platform: report.platform,
    arch: report.arch,
    capacity: capacityOf(report),
    hosting: { verdict: report.hosting.verdict, signals: [...report.hosting.signals] },
    proposal:
      report.proposal === null ? null : { commitment: proposedCommitment(report.proposal), window: report.proposal.window === null ? 'none' : report.proposal.window.measured ? 'measured' : 'default' }
  }
}

/** The commitment, read the way the manifest's own reader reads it: what that reader refuses is not kept. */
function holdsCommitment(value: unknown): CiCommitment | undefined {
  const reading = readCiResources({ ci: { resources: { machines: [{ label: 'probe', platform: 'linux', trusted: false, commitment: value }] } } })
  return reading.issues.length === 0 && reading.machines.length === 1 ? (reading.machines[0].commitment ?? {}) : undefined
}

type Check<T> = { ok: true; value: T } | { ok: false; problem: string }

const refused = (problem: string): { ok: false; problem: string } => ({ ok: false, problem })

/** A size the machine measured: a number in range, or `null` for what was not read. */
const isSize = (value: unknown, max: number, whole: boolean): value is number | null =>
  value === null || (typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= max && (!whole || Number.isInteger(value)))

function readCapacity(value: unknown): Check<MachineCapacity> {
  if (!isObject(value)) return refused('an analysis has a capacity that is not an object')
  if (Object.keys(value).length !== CAPACITY_KEYS.length || CAPACITY_KEYS.some((key) => !(key in value))) return refused('an analysis has a capacity that does not hold the keys of this release')
  if (!isSize(value.cores, MAX_CORES, true) || !isSize(value.memoryGb, CAPACITY_MAX_GB, false) || !isSize(value.diskGb, CAPACITY_MAX_GB, false))
    return refused('an analysis has a capacity that does not hold')
  return { ok: true, value: { cores: value.cores, memoryGb: value.memoryGb, diskGb: value.diskGb } }
}

function readAnalysis(value: unknown): Check<StoredAnalysis> {
  if (!isObject(value)) return refused('an analysis is not an object')
  if (Object.keys(value).some((key) => !ANALYSIS_KEYS.includes(key) && key !== 'capacity') || ANALYSIS_KEYS.some((key) => !(key in value)))
    return refused('an analysis does not hold the keys of this release')
  let capacity = UNKNOWN_CAPACITY
  if (value.capacity !== undefined) {
    const read = readCapacity(value.capacity)
    if (!read.ok) return read
    capacity = read.value
  }
  if (typeof value.at !== 'string' || !ISO_DATE_TIME.test(value.at) || Number.isNaN(Date.parse(value.at))) return refused('an analysis has no date')
  if (value.status !== 'done' && value.status !== 'interrupted') return refused('an analysis has no status')
  if (value.platform !== 'linux' && value.platform !== 'macos') return refused('an analysis has no platform')
  if (value.arch !== null && value.arch !== 'x64' && value.arch !== 'arm64') return refused('an analysis has no architecture')
  const hosting = value.hosting
  if (!isObject(hosting) || Object.keys(hosting).some((key) => key !== 'verdict' && key !== 'signals')) return refused('an analysis has no hosting verdict')
  if (!HOSTING_VERDICTS.includes(hosting.verdict as HostingVerdict)) return refused('an analysis has no hosting verdict')
  const signals = hosting.signals
  if (!Array.isArray(signals) || signals.length > HOSTING_SIGNALS.length || new Set(signals).size !== signals.length || signals.some((signal) => !HOSTING_SIGNALS.includes(signal as HostingSignal)))
    return refused('an analysis has signals that this release does not list')
  let proposal: StoredAnalysis['proposal'] = null
  if (value.proposal !== null) {
    const kept = value.proposal
    if (!isObject(kept) || Object.keys(kept).some((key) => key !== 'commitment' && key !== 'window') || !['measured', 'default', 'none'].includes(kept.window as string))
      return refused('an analysis has a proposal that does not hold')
    const commitment = holdsCommitment(kept.commitment)
    if (commitment === undefined) return refused('an analysis has a commitment that does not hold')
    proposal = { commitment, window: kept.window as 'measured' | 'default' | 'none' }
  }
  return {
    ok: true,
    value: {
      at: value.at,
      status: value.status,
      platform: value.platform,
      arch: value.arch,
      capacity,
      hosting: { verdict: hosting.verdict as HostingVerdict, signals: [...(signals as HostingSignal[])] },
      proposal
    }
  }
}

function readMachineLocal(value: unknown): Check<MachineLocal> {
  if (!isObject(value)) return refused('a machine is not an object')
  if (Object.keys(value).some((key) => !MACHINE_KEYS.includes(key))) return refused('a machine holds a key that this release does not list')
  const local: MachineLocal = {}
  if (value.ssh !== undefined) {
    if (!isSshAlias(value.ssh)) return refused('an SSH alias does not hold: it starts with a letter or a digit and holds only letters, digits, ".", "_", "@" and "-"')
    local.ssh = value.ssh
  }
  if (value.sites !== undefined) {
    if (!isObject(value.sites)) return refused('the sites of a machine are not an object')
    const labels = Object.keys(value.sites)
    if (labels.length > STORE_MAX_SITES) return refused(`a machine keeps at most ${STORE_MAX_SITES} sites`)
    const sites: Record<string, string> = {}
    for (const site of labels) {
      if (!isMachineLabel(site) || site !== site.toLowerCase()) return refused('a site is named by a label in lower case, never by an address')
      const checked = checkSiteUrl(value.sites[site])
      if (!checked.ok) return refused(`the address of a site does not hold: ${checked.reason}`)
      sites[site] = checked.url
    }
    local.sites = sites
  }
  if (value.analysis !== undefined) {
    const analysis = readAnalysis(value.analysis)
    if (!analysis.ok) return refused(analysis.problem)
    local.analysis = analysis.value
  }
  return { ok: true, value: local }
}

/** The store as a value, or what is wrong with it. The reason never echoes a value of the store: it may hold an alias or an address. */
export function checkMachineStore(value: unknown): Check<MachineStore> {
  if (!isObject(value)) return refused('it is not an object')
  if (Object.keys(value).some((key) => key !== 'v' && key !== 'machines')) return refused('it holds a key that this release does not list')
  if (value.v !== MACHINE_STORE_VERSION) return refused(`it is not version ${MACHINE_STORE_VERSION}`)
  if (!isObject(value.machines)) return refused('its machines are not an object')
  const labels = Object.keys(value.machines)
  if (labels.length > STORE_MAX_MACHINES) return refused(`it keeps at most ${STORE_MAX_MACHINES} machines`)
  const machines: Record<string, MachineLocal> = {}
  for (const label of labels) {
    if (!isMachineLabel(label) || label !== label.toLowerCase() || isReservedResourceId(label)) return refused('a machine is named by a label in lower case, never by an address')
    const local = readMachineLocal(value.machines[label])
    if (!local.ok) return refused(local.problem)
    machines[label] = local.value
  }
  return { ok: true, value: { v: MACHINE_STORE_VERSION, machines } }
}

// ───────────────────────────────────────────────────────────────────────────
// Reading and writing
// ───────────────────────────────────────────────────────────────────────────

const isErrno = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException | undefined)?.code === code

/**
 * What is wrong with the two folders of the store, the shared `saasfoundry` folder of the Git directory and the folder of its own: a link or not a folder.
 * `missing` when one is not there yet (nothing is kept), `undefined` when both are folders.
 */
async function foldersProblem(path: string): Promise<{ problem: string } | 'missing' | undefined> {
  for (const folder of [dirname(dirname(path)), dirname(path)]) {
    try {
      const found = await lstat(folder)
      if (found.isSymbolicLink() || !found.isDirectory()) return { problem: `a folder of ${OWN_WHERE} is a link or not a folder: it is refused.` }
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return 'missing'
      return { problem: `${OWN_WHERE} cannot be reached (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).` }
    }
  }
  return undefined
}

/** The store of a clone. A missing file is an empty store; a link, a file others can read, or content that does not hold is a problem, never a guess. */
export async function readMachineStore(path: string): Promise<StoreReading> {
  const empty: MachineStore = { v: MACHINE_STORE_VERSION, machines: {} }
  const folders = await foldersProblem(path)
  if (folders === 'missing') return { ok: true, exists: false, store: empty }
  if (folders !== undefined) return { ok: false, problem: folders.problem }
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { ok: true, exists: false, store: empty }
    return { ok: false, problem: `${OWN_WHERE} cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).` }
  }
  if (info.isSymbolicLink() || !info.isFile()) return { ok: false, problem: `${OWN_WHERE} is a link or not a regular file: it is refused.` }
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) return { ok: false, problem: `${OWN_WHERE} can be read by other accounts: restrict it first (chmod 600 on it).` }
  if (info.size > STORE_MAX_BYTES) return { ok: false, problem: `${OWN_WHERE} is larger than a store of this release can be: it is refused.` }
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return { ok: false, problem: `${OWN_WHERE} is not valid JSON.` }
  }
  const checked = checkMachineStore(parsed)
  if (!checked.ok) return { ok: false, problem: `${OWN_WHERE} does not hold: ${checked.problem}.` }
  return { ok: true, exists: true, store: checked.value }
}

/**
 * Replace the store, whole and atomically: a temporary file written `0600`, synced, then renamed over the file. A store that the reader would refuse is never
 * written, and neither is one through a link (of the file or of either of its folders). It does not lock: a change that reads first goes through
 * `updateMachineLocal`, which does, and calls this inside the lock.
 */
export async function writeMachineStore(path: string, store: MachineStore): Promise<void> {
  const checked = checkMachineStore(store)
  if (!checked.ok) throw new MachineStoreError(`nothing was kept: the store would not hold (${checked.problem}).`)
  const directory = dirname(path)
  const folders = await foldersProblem(path)
  if (folders !== undefined && folders !== 'missing') throw new MachineStoreError(`nothing was kept: ${folders.problem}`)
  // only what is missing is created, with a mode of its own: a folder that is there, the shared one above all, keeps the mode it has
  if (folders === 'missing') await mkdir(directory, { recursive: true, mode: 0o700 })

  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(`${JSON.stringify(checked.value, null, 2)}\n`)
      await handle.sync()
    } finally {
      await handle.close()
    }
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) throw new MachineStoreError(`nothing was kept: ${OWN_WHERE} is a link or not a regular file.`)
    await rename(temporary, path)
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
}

/**
 * Run `action` under the exclusive lock of the store, once its folders are known to be folders. Why the lock could not be had is a `MachineStoreError` that
 * says it and what to do about it (`prefix` opens the message: what the command did not do): the lock is held by another command (wait a moment), or what
 * stands at the place of the lock is not a file (a directory, a link: no wait frees it, and it is not this module's to remove).
 */
async function underStoreLock<T>(path: string, prefix: string, waitMs: number, action: () => Promise<T>): Promise<T> {
  // the lock is a file of the folder of the store: a folder that is a link is refused before anything is created in it
  const folders = await foldersProblem(path)
  if (folders !== undefined && folders !== 'missing') throw new MachineStoreError(`${prefix}${folders.problem}`)
  try {
    return await withLock(dirname(path), action, MACHINE_STORE_LOCK, waitMs)
  } catch (error) {
    if (error instanceof LedgerLockNotAFile) {
      throw new MachineStoreError(
        `${prefix}${MACHINE_STORE_LOCK} is not a lock file: it is ${error.found}, in the ${MACHINE_STORE_DIR} folder of the saasfoundry folder of the Git directory of this clone. Remove it, then run the command again.`
      )
    }
    if (error instanceof LedgerLockTimeout) {
      throw new MachineStoreError(`${prefix}the store of the machines is locked by another command of this clone (one is running, or was stopped a moment ago). Run the command again in a moment.`)
    }
    throw error
  }
}

/**
 * Change what is kept for one machine, and nothing about the others. A store that does not hold is refused, and left as it is. The read, the change and the
 * write are made under the exclusive lock of the store, so that commands that run at the same time keep each other's work; a lock that stays taken for
 * `waitMs` is a refusal that says so, one whose holder is gone is broken, and one that is not a file is refused at once.
 */
export async function updateMachineLocal(path: string, label: string, change: (current: MachineLocal | undefined) => MachineLocal, options: { waitMs?: number } = {}): Promise<void> {
  await underStoreLock(path, 'nothing was kept: ', options.waitMs ?? MACHINE_STORE_LOCK_WAIT_MS, async () => {
    const reading = await readMachineStore(path)
    if (!reading.ok) throw new MachineStoreError(`nothing was kept: ${reading.problem}`)
    const machines = { ...reading.store.machines, [machineKey(label)]: change(machineLocalOf(reading.store, label)) }
    await writeMachineStore(path, { v: MACHINE_STORE_VERSION, machines })
  })
}

/**
 * Forget one machine, and nothing about the others (#1421): its alias, the addresses of its sites and the summary of its last analysis go with its entry. Made under
 * the same exclusive lock as every other change of the store, and refused the same way when the store does not hold. A machine the store does not keep is not an error:
 * what was asked, that nothing is kept for it, is true. Returns whether something was removed. When it was the last one, the file stays, with no machine in it.
 */
export async function removeMachineLocal(path: string, label: string, options: { waitMs?: number } = {}): Promise<boolean> {
  return underStoreLock(path, 'nothing was removed from this clone: ', options.waitMs ?? MACHINE_STORE_LOCK_WAIT_MS, async () => {
    const reading = await readMachineStore(path)
    if (!reading.ok) throw new MachineStoreError(`nothing was removed from this clone: ${reading.problem}`)
    if (machineLocalOf(reading.store, label) === undefined) return false
    const machines = Object.fromEntries(Object.entries(reading.store.machines).filter(([key]) => key !== machineKey(label)))
    await writeMachineStore(path, { v: MACHINE_STORE_VERSION, machines })
    return true
  })
}

/**
 * Whether a change of the store would be written, found out without making one: the folders are folders, the lock can be taken (and is given back at once),
 * and the file, if there is one, holds. A command that reads a machine for a long time calls it before it connects, so that a store that cannot be written
 * costs the developer a message and not a login and a whole sampling window. The change itself is still made under the lock, later and by `updateMachineLocal`:
 * a lock another command takes in between is its own refusal there, never a lost update. A refusal says what is wrong and carries no prefix: the caller says
 * what it did not do.
 */
export async function checkMachineStoreWritable(path: string, options: { waitMs?: number } = {}): Promise<void> {
  await underStoreLock(path, '', options.waitMs ?? MACHINE_STORE_LOCK_WAIT_MS, async () => {
    const reading = await readMachineStore(path)
    if (!reading.ok) throw new MachineStoreError(reading.problem)
  })
}
