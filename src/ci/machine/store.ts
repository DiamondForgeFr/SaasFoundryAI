import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { resolveGitCommonDir } from '../../harness/git-agent-scope'
import type { CiArch, CiCommitment } from '../../types'
import { isObject } from '../config-issue'
import { isMachineLabel, isReservedResourceId, readCiResources } from '../resources'
import { proposedCommitment, type AnalysisOutcome, type AnalysisReport } from './analysis'
import { HOSTING_SIGNAL_LABELS, type HostingSignal, type HostingVerdict } from './hosting'
import type { ProbePlatform } from './probes'
import { isSshAlias } from './remote'

/**
 * What the clone keeps about a lent machine and the manifest never holds (#1420, FR-CIP-006, AC-3): the SSH alias the developer typed, the address of each
 * site the machine serves and the CI must not slow down, and a summary of the last analysis. A machine is named, never located or unlocked, in a repository
 * other people clone, so this is where "how to reach it" lives: `<git-common-dir>/saasfoundry/ci-machines.json`, keyed by the label of the machine.
 *
 * The file is private to the developer's computer. It is in the Git directory, which Git never tracks. It is written `0600` in a `0700` directory, by a
 * temporary file that is renamed over it (an interrupted write leaves the old file, never half of a new one), and **never through a link**: a link at the
 * place of the file, or of its directory, is refused, on writing and on reading. It holds no absolute path, and no key, password or token: how to log in
 * stays in the developer's SSH agent and `~/.ssh/config`.
 *
 * It is read strictly. A file that is too large, that others can read, that is not JSON or that holds a key this release does not list is refused, never
 * half-read, and what a command was going to do with it is not done. Nothing the machine wrote ever enters it: the analysis is kept as numbers, the
 * verdict and the ids of the signals, never as text from the machine.
 */

export const MACHINE_STORE_FILE = 'ci-machines.json'
export const MACHINE_STORE_VERSION = 1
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
  return commonDir === undefined ? undefined : join(commonDir, 'saasfoundry', MACHINE_STORE_FILE)
}

/** The key of a label in the store. */
export const machineKey = (label: string): string => label.toLowerCase()

/** What is kept for a label, or `undefined`. */
export const machineLocalOf = (store: MachineStore, label: string): MachineLocal | undefined => store.machines[machineKey(label)]

const OWN_WHERE = 'the file of this clone that keeps the machines (ci-machines.json in the saasfoundry folder of its Git directory)'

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
const ANALYSIS_KEYS = ['at', 'status', 'platform', 'arch', 'hosting', 'proposal']
const MACHINE_KEYS = ['ssh', 'sites', 'analysis']

/** The analysis a store keeps, from the outcome of a run: what a later `commit` reads, and no text the machine wrote. */
export function storedAnalysisOf(outcome: Extract<AnalysisOutcome, { report: AnalysisReport }>, at: Date): StoredAnalysis {
  const { report } = outcome
  return {
    at: at.toISOString(),
    status: outcome.status,
    platform: report.platform,
    arch: report.arch,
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

function readAnalysis(value: unknown): Check<StoredAnalysis> {
  if (!isObject(value)) return refused('an analysis is not an object')
  if (Object.keys(value).some((key) => !ANALYSIS_KEYS.includes(key)) || ANALYSIS_KEYS.some((key) => !(key in value))) return refused('an analysis does not hold the keys of this release')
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

/** The store of a clone. A missing file is an empty store; a link, a file others can read, or content that does not hold is a problem, never a guess. */
export async function readMachineStore(path: string): Promise<StoreReading> {
  const empty: MachineStore = { v: MACHINE_STORE_VERSION, machines: {} }
  try {
    const directory = await lstat(dirname(path))
    if (directory.isSymbolicLink() || !directory.isDirectory()) return { ok: false, problem: `the folder of ${OWN_WHERE} is a link or not a folder: it is refused.` }
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { ok: true, exists: false, store: empty }
    return { ok: false, problem: `${OWN_WHERE} cannot be reached (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).` }
  }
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
 * written, and neither is one through a link (of the file or of its directory).
 */
export async function writeMachineStore(path: string, store: MachineStore): Promise<void> {
  const checked = checkMachineStore(store)
  if (!checked.ok) throw new MachineStoreError(`nothing was kept: the store would not hold (${checked.problem}).`)
  const directory = dirname(path)
  const found = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (found !== undefined && (found.isSymbolicLink() || !found.isDirectory())) throw new MachineStoreError(`nothing was kept: the folder of ${OWN_WHERE} is a link or not a folder.`)
  if (found === undefined) await mkdir(directory, { recursive: true, mode: 0o700 })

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

/** Change what is kept for one machine, and nothing about the others. A store that does not hold is refused, and left as it is. */
export async function updateMachineLocal(path: string, label: string, change: (current: MachineLocal | undefined) => MachineLocal): Promise<void> {
  const reading = await readMachineStore(path)
  if (!reading.ok) throw new MachineStoreError(`nothing was kept: ${reading.problem}`)
  const machines = { ...reading.store.machines, [machineKey(label)]: change(machineLocalOf(reading.store, label)) }
  await writeMachineStore(path, { v: MACHINE_STORE_VERSION, machines })
}
