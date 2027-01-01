import { isDeepStrictEqual } from 'node:util'

import type { CiArch, CiCommitment, CiDay, CiMachine, CiPlatform, CiProtectedSite, CiWhenBusy, CiWindow } from '../../types'
import { isObject } from '../config-issue'
import type { LocalPlatform } from '../constraints'
import { readCiPlacement, type CiPlacementReading } from '../placement'
import { CiPlacementError, ciBlockWithMachine, readProjectManifest, recordMachine } from '../placement-record'
import { blockingIssues } from '../policy-set'
import { localPlatformOf } from '../repo-context'
import { githubRunnerLabelProblem } from '../resources'
import {
  CI_ARCHES,
  CI_COMMITMENT_KEYS,
  CI_DAYS,
  CI_MAX_LOAD_PER_CORE_LIMIT,
  CI_MAX_RESPONSE_MS_MAX,
  CI_MAX_RESPONSE_MS_MIN,
  CI_PLATFORMS,
  CI_WHEN_BUSY,
  CI_WINDOW_TIME_PATTERN,
  isMachineLabel,
  isTimeZone
} from '../resources'
import { runnerCommitmentOf, WORKFLOW_KINDS } from '../workflow-plan'
import { checkMachineLabel, openMachineStore } from './command-support'
import { machineChangeJson, machineChangeLines, machineChangePreview, type MachineChange } from './change-preview'
import { sharedHostingStatement } from './hosting'
import { DROP_IN_FILE, UNIT_FOLDER } from './limits'
import { CAP_FIELDS, analysisFacts, checkCaps, fieldSources, notCheckedLines, provenanceLines, recordedAboveLines, type CapField, type CapSetting, type Provenance } from './provenance'
import { MachineStoreError, checkSiteUrl, machineKey, machineLocalOf, siteUrlOf, updateMachineLocal, type StoredAnalysis } from './store'

/**
 * `sf ci machine commit <label>` (#1420, FR-CIP-006, AC-3): records what the developer commits of a lent machine, under its label, in
 * `ci.resources.machines` of the manifest, and nothing else of it. It shows the commitment, the fields that change and the kinds of work that would run
 * somewhere else because of it, and writes only once the developer validated it: `--yes` (the flag is the validation, and a permission prompt asks for it,
 * and a delegated agent is refused by the guard) or a yes at a prompt at a terminal; without either, the preview is printed and the command refuses
 * (exit 2). `--json` never prompts. The logic is here, with the terminal, the prompt and the output injected, so that a spec drives every path.
 *
 * **What goes where.** The manifest holds the label, the platform, the architecture, whether secrets may go there and the commitment (caps, windows, time
 * zone, priority, load limit, the sites to protect by label and threshold). The address of a protected site (`--site-url <label>=<url>`) resolves to the
 * machine, so it goes to the store of the clone (Git directory, mode 0600), as does the SSH alias that `analyze` keeps. No address, user, alias or key is
 * ever written to the manifest, printed or put in an error: the value is refused before anything is written, and the refusal names the flag, not the value.
 *
 * **Where the values come from.** For each key of the commitment: what the manifest already records, then what the last analysis proposed
 * (`--from-analysis`), then the flags, then `--clear`: the last one wins. A proposal is a proposal: it is shown like any other value, with where each
 * value comes from, and recorded only after the validation. A key goes away only through `--clear <key>`, shown in the preview like any other change: a
 * value that is not given is kept, never dropped. A machine whose last analysis says shared hosting is not recorded before the developer says that the
 * terms of its host allow CI jobs (`--terms-allow-ci`): that is the first thing checked, before any preview or proposal, and the command refuses (exit 2)
 * with the statement.
 *
 * **The caps are held against the machine.** What a machine says about its size is data, and a cap is a promise to stay under what the machine has: a cap
 * that this run sets (a flag, or the proposal) and that is above what the last analysis measured is refused (exit 1) with the capacity named. With no
 * analysis to compare to, the cap is let through and the preview says it was not checked. A cap that is already recorded and that this run leaves alone is
 * never refused (this run did not set it), but when it is above what the analysis measured, the preview and the JSON warn of it.
 *
 * The placement is not written: the constraints place the kinds of work from what the manifest declares, so a machine that is trusted or of the right
 * platform can move a kind. The preview says which kinds; `sf ci policy set` records a placement.
 */

export interface MachineCommitOptions {
  fromAnalysis?: boolean
  platform?: string
  arch?: string
  trusted?: boolean
  notTrusted?: boolean
  maxCores?: string
  maxMemoryGb?: string
  maxDiskGb?: string
  /** `mon-fri 20:00-07:00`, repeatable: the windows replace the ones recorded. */
  window?: string[]
  timezone?: string
  /** `--low-priority` is `true`, `--no-low-priority` is `false`. */
  lowPriority?: boolean
  maxLoadPerCore?: string
  /** `blog:800`, repeatable: the sites to protect, by label and threshold in milliseconds. They replace the ones recorded. */
  protect?: string[]
  /** `wait` or `next`: what an executor does with a job when the machine is busy (#1423, D9). Only an executor reads it. */
  whenBusy?: string
  /** `blog=https://example.com/health`, repeatable: the address of a protected site, kept in the clone and never in the manifest. */
  siteUrl?: string[]
  /** The developer says that the terms of the host of a machine that looks like shared hosting allow CI jobs. Not recorded. */
  termsAllowCi?: boolean
  /** `max-cores`, repeatable: a key of the commitment to remove. The one way a recorded value goes away. */
  clear?: string[]
  yes?: boolean
  dryRun?: boolean
  json?: boolean
}

export interface MachineCommitDeps {
  /** Whether a person can answer a prompt: both the input and the output are a terminal. */
  interactive: boolean
  confirm(message: string): Promise<boolean>
  out(text: string): void
  /** The platform of this computer, which a kind that runs here is placed against. Absent: what Node reports. */
  localPlatform?: LocalPlatform
  /** The date now, for the age of an analysis. Absent: the clock. */
  now?(): Date
}

export type MachineCommitOutcome = 'written' | 'unchanged' | 'previewed' | 'declined'

export const MACHINE_VERSION = 1

const bad = (message: string, remediation: string): CiPlacementError => new CiPlacementError(message, 1, remediation)

// ── the flags ──────────────────────────────────────────────────────────────

const NUMBER = /^[0-9]{1,6}(\.[0-9]{1,3})?$/

/** A number the flag takes, or a refusal that names the flag and never the value. */
function numberFlag(flag: string, value: string | undefined, rule: string, accept: (n: number) => boolean): number | undefined {
  if (value === undefined) return undefined
  const parsed = NUMBER.test(value) ? Number(value) : Number.NaN
  if (!Number.isFinite(parsed) || !accept(parsed)) throw bad(`${flag} does not hold.`, `${flag} takes ${rule}.`)
  return parsed
}

/** `mon`, `mon-fri`, `sat,sun`, `daily`: the days of a window, in the order of the week. */
function daysOf(text: string): CiDay[] | undefined {
  if (text === 'daily') return [...CI_DAYS]
  const days = new Set<CiDay>()
  for (const part of text.split(',')) {
    const range = /^([a-z]{3})(?:-([a-z]{3}))?$/.exec(part)
    if (range === null) return undefined
    const from = CI_DAYS.indexOf(range[1] as CiDay)
    const to = range[2] === undefined ? from : CI_DAYS.indexOf(range[2] as CiDay)
    if (from < 0 || to < from) return undefined
    for (const day of CI_DAYS.slice(from, to + 1)) days.add(day)
  }
  return CI_DAYS.filter((day) => days.has(day))
}

/** `mon-fri 20:00-07:00`: one window, or a refusal that names the flag and the shape. */
function windowOf(text: string): CiWindow {
  const match = /^(\S+) ([0-9:]{5})-([0-9:]{5})$/.exec(text.trim())
  const days = match === null ? undefined : daysOf(match[1])
  if (match === null || days === undefined || !CI_WINDOW_TIME_PATTERN.test(match[2]) || !CI_WINDOW_TIME_PATTERN.test(match[3])) {
    throw bad(
      '--window does not hold.',
      '--window takes days and hours as in "mon-fri 20:00-07:00" or "sat,sun 08:00-12:00" or "daily 22:00-06:00" (the hours are on the clock of the machine, 24 hours); repeat it for several windows.'
    )
  }
  return { days, from: match[2], to: match[3] }
}

/** `blog:800`: a site to protect, by label and threshold. */
function protectOf(text: string): CiProtectedSite {
  const match = /^([^:]+):([0-9]{1,6})$/.exec(text)
  const label = match?.[1]
  const threshold = match === null ? Number.NaN : Number(match[2])
  if (label === undefined || !isMachineLabel(label) || threshold < CI_MAX_RESPONSE_MS_MIN || threshold > CI_MAX_RESPONSE_MS_MAX) {
    throw bad(
      '--protect does not hold.',
      `--protect takes the label of a site and the response time past which it is slowed down, in milliseconds (${CI_MAX_RESPONSE_MS_MIN} to ${CI_MAX_RESPONSE_MS_MAX}), as in blog:800; a label names a site, it never locates it (no dot, no address). Repeat it for several sites.`
    )
  }
  return { label, maxResponseMs: threshold }
}

/** `blog=https://example.com/health`: the label of a protected site and its address. The address is never echoed. */
function siteOf(text: string): { label: string; url: string } {
  const at = text.indexOf('=')
  const label = at < 0 ? undefined : text.slice(0, at)
  if (label === undefined || !isMachineLabel(label)) {
    throw bad('--site-url does not hold.', '--site-url takes the label of a protected site and its address, as in blog=<address>. The address stays in this clone, never in the repository.')
  }
  const checked = checkSiteUrl(text.slice(at + 1))
  if (!checked.ok)
    throw bad(
      `--site-url does not hold: ${checked.reason}.`,
      'The address of a site is an http or https address with no user name, password, query or fragment. It stays in this clone, never in the repository.'
    )
  return { label, url: checked.url }
}

/** What `--clear` takes: the word the developer types, the key of the commitment it removes, and the flag that would set that key (it cannot be given too). */
const CLEARABLE: Readonly<Record<string, { key: keyof CiCommitment; flag: string }>> = {
  'max-cores': { key: 'maxCores', flag: '--max-cores' },
  'max-memory-gb': { key: 'maxMemoryGb', flag: '--max-memory-gb' },
  'max-disk-gb': { key: 'maxDiskGb', flag: '--max-disk-gb' },
  'max-load-per-core': { key: 'maxLoadPerCore', flag: '--max-load-per-core' },
  timezone: { key: 'timezone', flag: '--timezone' },
  windows: { key: 'windows', flag: '--window' },
  protect: { key: 'protect', flag: '--protect' },
  'low-priority': { key: 'lowPriority', flag: '--low-priority or --no-low-priority' },
  'when-busy': { key: 'whenBusy', flag: '--when-busy' }
}

/** Whether an object has a key of its own: a word typed by the developer may be the name of a property of every object (`constructor`). */
const hasOwn = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key)

interface Flags {
  platform?: CiPlatform
  arch?: CiArch
  trusted?: boolean
  /** The keys of the commitment the flags name, as given. */
  commitment: CiCommitment
  /** The keys of the commitment that `--clear` removes. */
  clear: Set<string>
  /** The address of each protected site, by label in lower case. It has no prototype: a site named `constructor` is a site, not a property of every object. */
  sites: Record<string, string>
}

function parseFlags(options: MachineCommitOptions): Flags {
  const flags: Flags = { commitment: {}, clear: new Set(), sites: Object.create(null) as Record<string, string> }
  if (options.platform !== undefined) {
    if (!(CI_PLATFORMS as readonly string[]).includes(options.platform)) throw bad('--platform does not hold.', `--platform takes ${CI_PLATFORMS.join(', ')}.`)
    flags.platform = options.platform as CiPlatform
  }
  if (options.arch !== undefined) {
    if (!(CI_ARCHES as readonly string[]).includes(options.arch)) throw bad('--arch does not hold.', `--arch takes ${CI_ARCHES.join(' or ')}.`)
    flags.arch = options.arch as CiArch
  }
  if (options.trusted === true && options.notTrusted === true)
    throw bad('--trusted and --not-trusted cannot be given together.', 'Say whether secrets (signing certificates, keys) may go to the machine: --trusted, or --not-trusted.')
  if (options.trusted === true) flags.trusted = true
  if (options.notTrusted === true) flags.trusted = false

  const maxCores = numberFlag('--max-cores', options.maxCores, 'a whole number of 1 or more', (n) => Number.isInteger(n) && n >= 1)
  if (maxCores !== undefined) flags.commitment.maxCores = maxCores
  const maxMemoryGb = numberFlag('--max-memory-gb', options.maxMemoryGb, 'a number of gigabytes above 0', (n) => n > 0)
  if (maxMemoryGb !== undefined) flags.commitment.maxMemoryGb = maxMemoryGb
  const maxDiskGb = numberFlag('--max-disk-gb', options.maxDiskGb, 'a number of gigabytes above 0', (n) => n > 0)
  if (maxDiskGb !== undefined) flags.commitment.maxDiskGb = maxDiskGb
  const maxLoadPerCore = numberFlag('--max-load-per-core', options.maxLoadPerCore, `a number above 0 and at most ${CI_MAX_LOAD_PER_CORE_LIMIT}`, (n) => n > 0 && n <= CI_MAX_LOAD_PER_CORE_LIMIT)
  if (options.window !== undefined && options.window.length > 0) flags.commitment.windows = options.window.map(windowOf)
  if (options.timezone !== undefined) {
    if (!isTimeZone(options.timezone)) throw bad('--timezone does not hold.', '--timezone takes an IANA time zone name such as Europe/Paris, written as the zone is.')
    flags.commitment.timezone = options.timezone
  }
  if (options.lowPriority !== undefined) flags.commitment.lowPriority = options.lowPriority
  if (maxLoadPerCore !== undefined) flags.commitment.maxLoadPerCore = maxLoadPerCore
  if (options.protect !== undefined && options.protect.length > 0) flags.commitment.protect = options.protect.map(protectOf)
  if (options.whenBusy !== undefined) {
    if (!(CI_WHEN_BUSY as readonly string[]).includes(options.whenBusy)) throw bad('--when-busy does not hold.', `--when-busy takes ${CI_WHEN_BUSY.join(' (the default) or ')}.`)
    flags.commitment.whenBusy = options.whenBusy as CiWhenBusy
  }
  for (const text of options.siteUrl ?? []) {
    const site = siteOf(text)
    flags.sites[machineKey(site.label)] = site.url
  }
  for (const name of options.clear ?? []) {
    if (!hasOwn(CLEARABLE, name)) throw bad('--clear does not hold.', `--clear takes one of ${Object.keys(CLEARABLE).join(', ')}; repeat it for several.`)
    const { key, flag } = CLEARABLE[name]
    if (flags.commitment[key] !== undefined) throw bad(`--clear ${name} and ${flag} cannot be given together.`, `Either remove ${name} from the commitment, or give it a value: not both.`)
    flags.clear.add(key)
  }
  return flags
}

// ── the commitment ─────────────────────────────────────────────────────────

/**
 * The commitment with the keys of `over` laid over the ones of `under`, key by key, in the order of the manifest, then the keys of `clear` taken away: the
 * one way a key goes. Empty: `undefined`.
 */
function layer(under: CiCommitment | undefined, over: Array<CiCommitment | undefined>, clear: ReadonlySet<string>): CiCommitment | undefined {
  const merged: Record<string, unknown> = { ...under }
  for (const commitment of over) Object.assign(merged, commitment)
  for (const key of clear) delete merged[key]
  const ordered: Record<string, unknown> = {}
  for (const key of CI_COMMITMENT_KEYS) if (merged[key] !== undefined) ordered[key] = merged[key]
  return Object.keys(ordered).length === 0 ? undefined : (ordered as CiCommitment)
}

const sameLabel = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
const machineIn = (reading: CiPlacementReading, label: string): CiMachine | undefined => reading.resources.machines.find((machine) => sameLabel(machine.label, label))

/** What a refusal says about a block that does not hold: where, never the value (it may be a secret). */
const issueWhere = (issues: ReadonlyArray<{ path: string }>): string => [...new Set(issues.map((issue) => issue.path))].join(', ')

// ── what a changed commitment still asks ───────────────────────────────────

/** One thing the developer still has to do for a committed value to be in effect. */
export interface CommitFollowUp {
  id: 'generate' | 'limits'
  text: string
}

/** What the limits script of a runner writes: the caps and the priority. */
const serviceValues = (machine: CiMachine | undefined) => [machine?.commitment?.maxCores, machine?.commitment?.maxMemoryGb, machine?.commitment?.lowPriority === true ? true : undefined]

/**
 * A changed commitment of a self-hosted runner is in effect only once what was rendered from it is rendered again (#1425), whether or not a kind of work moves:
 * the workflow holds the windows, the load, the disk and the limits of the service container, and the limits script of the machine the caps and the priority. An
 * executor reads what is committed, so its machines need neither.
 */
function followUpsOf(before: CiMachine | undefined, next: CiMachine, readings: readonly CiPlacementReading[]): CommitFollowUp[] {
  if (next.via !== 'runner') return []
  const steps: CommitFollowUp[] = []
  const placed = readings.some((reading) => reading.kinds.some((kind) => kind.resource === next.label && (WORKFLOW_KINDS as readonly string[]).includes(kind.kind)))
  if (placed && !isDeepStrictEqual(runnerCommitmentOf(before?.commitment), runnerCommitmentOf(next.commitment))) {
    steps.push({
      id: 'generate',
      text: 'The windows, the load, the disk and the limits of the service container are written in the GitHub workflow: run sf ci generate (sf ci generate --dry-run shows what changes first), then commit and push. Until then GitHub runs the old values, and a re-run uses the workflow of its commit.'
    })
  }
  const values = serviceValues(next)
  if (!isDeepStrictEqual(serviceValues(before), values)) {
    steps.push({
      id: 'limits',
      text: values.some((value) => value !== undefined)
        ? `The caps and the priority are on the service of the runner: print the limits script with sf ci machine join ${next.label} --as runner --dry-run, then on the machine, in the folder of the runner, stop the service (sudo ./svc.sh stop), run that script with sudo sh, start it (sudo ./svc.sh start), and check with sf ci machine verify ${next.label}.`
        : `No cap or priority is left, and the service of the runner still has the old ones: on the machine, stop it (sudo ./svc.sh stop), remove ${UNIT_FOLDER}/actions.runner.<owner>-<repository>.${next.label}.service.d/${DROP_IN_FILE}, run sudo systemctl daemon-reload, then start it (sudo ./svc.sh start).`
    })
  }
  return steps
}

// ── the command ────────────────────────────────────────────────────────────

/**
 * Preview the machine and write it when the developer validated it. Returns what happened; a refusal or a failure is a `CiPlacementError` carrying its
 * exit code (2: the CLI says no on purpose; 1: the command cannot be used as given, or a write failed).
 */
export async function runMachineCommit(params: { root: string; label: string; options: MachineCommitOptions }, deps: MachineCommitDeps): Promise<MachineCommitOutcome> {
  const { root, options } = params
  const label = checkMachineLabel(params.label)
  const flags = parseFlags(options)
  // the store is read before the manifest is touched: a store that does not hold stops the command with everything as it was
  const { path: storePath, store } = await openMachineStore(root)
  const local = machineLocalOf(store, label)

  // the terms of a host that looks like shared hosting come first: before a preview, before a proposal is read, whatever the other flags say. A machine
  // that cannot be recorded until its terms allow CI jobs is not shown as one that can, and the only next step is the one that says so (L4 of the review)
  const terms = local?.analysis?.hosting.verdict === 'shared-hosting' && options.termsAllowCi !== true ? sharedHostingStatement(local.analysis.hosting.signals) : undefined
  if (terms !== undefined) {
    if (options.json) deps.out(JSON.stringify({ machineVersion: MACHINE_VERSION, label, written: false, refused: true, terms: { required: true, statement: terms } }, null, 2))
    throw new CiPlacementError(
      `not written: ${terms}`,
      2,
      'Read the terms of your host. When they allow CI jobs, run it again with --terms-allow-ci (that is your statement, and it is not recorded). An agent asks the developer first.'
    )
  }
  const now = (deps.now ?? (() => new Date()))()

  const manifest = await readProjectManifest(root)
  const current = isObject(manifest) ? manifest.ci : undefined
  const early = readCiPlacement(manifest)
  if (current !== undefined && !isObject(current)) {
    throw new CiPlacementError(
      'ci in .saasfoundry.json is not an object, so no machine can be recorded beside it.',
      2,
      'Fix it first, then run the command again (sf workflow validate says what is wrong).'
    )
  }
  const blocking = blockingIssues(early)
  if (blocking.length > 0) {
    throw new CiPlacementError(
      `the ci block of .saasfoundry.json does not hold, so a machine recorded beside it could not be trusted: ${issueWhere(blocking)}.`,
      2,
      'Fix it first, then run the command again (sf workflow validate says what is wrong).'
    )
  }
  const existing = machineIn(early, label)

  // what the last analysis proposed, when the developer asks for it
  let analysis: StoredAnalysis | undefined
  if (options.fromAnalysis) {
    analysis = local?.analysis
    if (analysis === undefined) {
      throw bad('no analysis of this machine is kept in this clone.', 'Run sf ci machine analyze <label> first (it asks for your consent), or give the values with the flags.')
    }
    // a run that ended early read part of the machine: its proposal rests on part of the readings, and is not offered for recording
    if (analysis.status === 'interrupted') {
      throw bad(
        'the last analysis of this machine was interrupted before it finished, so its proposal rests on part of the readings.',
        `Run sf ci machine analyze ${label} again, or give the values yourself with the flags (without --from-analysis).`
      )
    }
    if (analysis.proposal === null) {
      throw bad(
        'the last analysis of this machine proposed no commitment: nothing is measured on a machine that looks like shared hosting that a cap could rest on, whatever its terms allow.',
        'Give the caps yourself with the flags (--max-cores, --max-memory-gb, --max-disk-gb, --window), without --from-analysis.'
      )
    }
    if (flags.platform !== undefined && flags.platform !== analysis.platform) {
      throw bad(
        `the platform of the last analysis (${analysis.platform}) is not the one passed with --platform (${flags.platform}).`,
        'Analyse the machine you mean, or give the values with the flags, without --from-analysis.'
      )
    }
    if (existing !== undefined && flags.platform === undefined && existing.platform !== analysis.platform) {
      throw bad('the platform of the last analysis is not the one recorded for this machine.', 'Analyse the right machine, or pass --platform to record the platform you mean.')
    }
  }

  const platform = flags.platform ?? existing?.platform ?? analysis?.platform
  if (platform === undefined) {
    throw bad('a new machine needs its platform.', `Pass --platform (${CI_PLATFORMS.join(', ')}), or analyse the machine first and pass --from-analysis.`)
  }
  const arch = flags.arch ?? existing?.arch ?? (analysis !== undefined && analysis.platform === platform ? (analysis.arch ?? undefined) : undefined)
  const proposal = analysis?.proposal?.commitment
  const commitment = layer(existing?.commitment, [proposal, flags.commitment], flags.clear)
  const candidate: CiMachine = {
    label: existing?.label ?? label,
    platform,
    ...(arch === undefined ? {} : { arch }),
    trusted: flags.trusted ?? existing?.trusted ?? false,
    ...(commitment === undefined ? {} : { commitment }),
    ...(existing?.via === undefined ? {} : { via: existing.via })
  }

  // what an executor does when the machine is busy is the executor's: a machine recorded as a self-hosted runner is queued by GitHub, which nothing reschedules
  if (flags.commitment.whenBusy !== undefined && candidate.via === 'runner') {
    throw bad(
      '--when-busy does not apply to a machine recorded as a self-hosted runner.',
      `GitHub queues the jobs of a runner, and no executor reschedules them. Drive the machine through an executor first (sf ci machine join ${candidate.label} --as executor), or leave --when-busy out.`
    )
  }

  // what is written must read back, through the reader of the block, as exactly this machine, and add no issue: checked before anything is shown or written
  const context = { localPlatform: deps.localPlatform ?? localPlatformOf() }
  const known = new Set(early.issues.map((issue) => `${issue.path}\n${issue.issue}`))
  const held = readCiPlacement({ ...(manifest as Record<string, unknown>), ci: ciBlockWithMachine(current, label, candidate as unknown as Record<string, unknown>) }, { context })
  const next = machineIn(held, label)
  const added = held.issues.filter((issue) => !known.has(`${issue.path}\n${issue.issue}`) && issue.kind !== 'state')
  if (next === undefined || added.length > 0) {
    throw bad(
      `the machine does not hold: ${issueWhere(added.length > 0 ? added : [{ path: 'ci.resources.machines' }])}.`,
      'A machine holds a label, a platform, an architecture, whether secrets may go there and a commitment, and never an address, a user, a key or a token.'
    )
  }

  // where each value comes from, and the caps held against what the last analysis measured, before anything is shown: a cap above the machine is refused
  const passed = new Set<string>(Object.keys(flags.commitment))
  if (flags.platform !== undefined || flags.arch !== undefined) passed.add('platform')
  if (flags.trusted !== undefined) passed.add('trusted')
  const proposed = new Set<string>(Object.keys(proposal ?? {}))
  if (analysis !== undefined && flags.platform === undefined && flags.arch === undefined) proposed.add('platform')
  const sources = fieldSources({ existing, next, passed, proposed, cleared: flags.clear, windowIsDefault: analysis?.proposal?.window === 'default' })
  const settings: Partial<Record<CapField, CapSetting>> = {}
  // a cap already recorded that this run leaves alone is not this run's to refuse: it is warned of when it is above the machine
  const recorded: Partial<Record<CapField, number>> = {}
  for (const { field, source } of sources) {
    const cap = CAP_FIELDS.find((candidate) => candidate === field)
    const value = cap === undefined ? undefined : next.commitment?.[cap]
    if (cap === undefined || value === undefined) continue
    if (source === 'passed' || source === 'proposed') settings[cap] = { value, by: source === 'passed' ? 'flag' : 'proposal' }
    else if (source === 'recorded') recorded[cap] = value
  }
  const caps = checkCaps({ settings, recorded, analysis: local?.analysis, platform: next.platform, label })
  if (caps.refusal !== undefined) throw bad(caps.refusal.message, caps.refusal.remediation)
  const provenance: Provenance = { analysis: analysis === undefined ? null : analysisFacts(analysis, now), fields: sources, capacity: caps.facts }

  const nextBlock = ciBlockWithMachine(current, label, next as unknown as Record<string, unknown>)
  const before = readCiPlacement(manifest, { context })
  const after = readCiPlacement({ ...(manifest as Record<string, unknown>), ci: nextBlock }, { context })
  const change: MachineChange = machineChangePreview(before, after, label)

  // the address of each protected site goes to the store, for the sites the machine commits to protect
  const protectedSites = (next.commitment?.protect ?? []).map((site) => machineKey(site.label))
  const stray = Object.keys(flags.sites).filter((site) => !protectedSites.includes(site))
  if (stray.length > 0) {
    throw bad(`--site-url names a site that is not protected: ${stray.join(', ')}.`, 'Protect the site first with --protect <label>:<ms>, or give the address of a site that is.')
  }
  const keptSites = Object.fromEntries(Object.entries(flags.sites).filter(([site, url]) => siteUrlOf(local, site) !== url))
  const missingSites = protectedSites.filter((site) => flags.sites[site] === undefined && siteUrlOf(local, site) === undefined)
  const manifestUnchanged = isDeepStrictEqual(nextBlock, current)
  const unchanged = manifestUnchanged && Object.keys(keptSites).length === 0

  // what `--clear` did, or could not do: said in words, never left to be read between the lines of the change
  const notes: string[] = []
  for (const [word, { key }] of Object.entries(CLEARABLE)) {
    if (flags.clear.has(key) && sources.find((entry) => entry.field === key)?.replaces === null) notes.push(`Nothing to clear for ${word}: no value is recorded for it.`)
  }
  // `runs-on: [self-hosted, linux]` goes to any self-hosted runner that has the label, and GitHub gives `linux`, `x64`... to every one of them (#1420). `commit`
  // records a commitment and never how the machine is driven, so it cannot know whether this machine is meant for an executor only (where the label is a name and
  // nothing else): it warns, for a new machine as for one that is recorded, and refuses nothing, so that a manifest stays readable and a commitment can be edited.
  // `sf ci machine join --as runner` and `sf ci generate` are where such a label is refused. The label is recorded by this very command, so it may be said
  const reservedLabel = githubRunnerLabelProblem(next.label, next.label)
  if (reservedLabel !== undefined) {
    notes.push(
      `Warning: ${reservedLabel}. sf ci machine join and sf ci generate refuse it as a self-hosted runner, so this machine can only be driven by an executor (sf ci machine join ${next.label} --as executor). To drive it as a runner, record it under a label of your own (sf ci machine commit <label>, a name such as mac-mini or build-box).`
    )
  }
  const addresses = Object.keys(local?.sites ?? {})
  if (flags.clear.has('protect') && addresses.length > 0) {
    notes.push(`The addresses kept in this clone for ${addresses.join(', ')} stay there (they are never in the manifest): they are used again if the site is protected again.`)
  }

  const kept = Object.keys(keptSites).map((site) => `site:${site}`)
  const show = (written: boolean, flagsOfRun: { refused?: boolean; unchanged?: boolean } = {}) => {
    if (!options.json) return
    deps.out(
      JSON.stringify(
        {
          machineVersion: MACHINE_VERSION,
          label: next.label,
          change: machineChangeJson(change),
          provenance,
          written,
          ...(flagsOfRun.unchanged ? { unchanged: true } : {}),
          ...(flagsOfRun.refused ? { refused: true } : {}),
          ...(notes.length > 0 ? { notes } : {}),
          ...(followUp.length > 0 && !flagsOfRun.unchanged ? { followUp } : {}),
          local: { kept, missingSites }
        },
        null,
        2
      )
    )
  }

  const aboveMachine = recordedAboveLines(provenance.capacity, label)
  const followUp = followUpsOf(existing, next, [before, after])
  if (unchanged) {
    if (options.json) show(false, { unchanged: true })
    else deps.out([...machineChangeLines(change), ...aboveMachine.flatMap((line) => ['', line]), ...notes.flatMap((note) => ['', note])].join('\n'))
    return 'unchanged'
  }

  if (!options.json) {
    const lines = machineChangeLines(change)
    const where = provenanceLines(provenance, next)
    if (where.length > 0) lines.push('', ...where)
    for (const line of notCheckedLines(provenance.capacity)) lines.push('', line)
    for (const line of aboveMachine) lines.push('', line)
    for (const note of notes) lines.push('', note)
    if (kept.length > 0) lines.push('', `${options.dryRun ? 'Would keep' : 'Will keep'} in this clone only, never in the manifest: the address of ${Object.keys(keptSites).join(', ')}.`)
    if (missingSites.length > 0)
      lines.push(
        '',
        `Note: no address kept in this clone for the protected ${missingSites.length === 1 ? 'site' : 'sites'} ${missingSites.join(', ')}: pass --site-url ${missingSites[0]}=<address> so that an executor can watch it.`
      )
    for (const step of followUp) lines.push('', `Once recorded: ${step.text}`)
    lines.push('', manifestUnchanged ? 'Writes nothing in .saasfoundry.json.' : 'Writes this machine in ci.resources.machines of .saasfoundry.json, and nothing else of it.')
    deps.out(lines.join('\n'))
  }

  if (options.dryRun) {
    show(false)
    return 'previewed'
  }
  if (options.yes !== true) {
    if (!deps.interactive) {
      show(false, { refused: true })
      throw new CiPlacementError(
        'not written: the developer validates the machine above.',
        2,
        'Read it, then run it again with --yes. An agent shows the preview to the developer and passes --yes only on their answer.'
      )
    }
    // `--json` has no room for a question: the output is the preview, which a prompt would hold back until it is answered
    if (options.json) {
      show(false, { refused: true })
      throw new CiPlacementError(
        'not written: --json does not ask for a confirmation, so nobody validated the machine above.',
        2,
        'Read it, then run it again with --yes to write it, or without --json to be asked. --dry-run --json only shows it.'
      )
    }
    if (!(await deps.confirm(`Record the machine ${next.label} in .saasfoundry.json?`))) {
      deps.out('Nothing written.')
      return 'declined'
    }
  }

  if (!manifestUnchanged) await recordMachine({ root, label, expected: current, next: next as unknown as Record<string, unknown> })
  if (kept.length > 0) {
    try {
      await updateMachineLocal(storePath, label, (existingLocal) => ({ ...existingLocal, sites: { ...existingLocal?.sites, ...keptSites } }))
    } catch (error) {
      if (!options.json && !manifestUnchanged) deps.out('Recorded in .saasfoundry.json.')
      throw new CiPlacementError(
        `the machine is ${manifestUnchanged ? 'as it was' : 'recorded'}, but the address of its sites could not be kept: ${error instanceof MachineStoreError ? error.message : 'the store could not be written.'}`,
        1,
        'Fix what the message says, then run the command again with the same flags: it records nothing twice.'
      )
    }
  }
  if (options.json) show(true)
  else {
    const lines = [manifestUnchanged ? 'Nothing to record in .saasfoundry.json.' : 'Recorded in .saasfoundry.json.']
    if (kept.length > 0) lines.push(`The address of ${Object.keys(keptSites).join(', ')} is kept in the Git directory of this clone, outside version control.`)
    // the workflow is asked for once: the follow-up of a runner says it, and more of why
    if (change.moves.length > 0 && !followUp.some((step) => step.id === 'generate'))
      lines.push('The CI definitions follow the placement: run sf ci generate (sf ci generate --dry-run shows what changes first).')
    lines.push(...followUp.map((step) => step.text))
    lines.push('sf ci placement shows where each kind of work runs now; sf ci policy set records a placement.')
    deps.out(lines.join('\n'))
  }
  return 'written'
}
