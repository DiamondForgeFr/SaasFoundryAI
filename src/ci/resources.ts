import { plainText } from '../lines/render'
import type { CiArch, CiCommitment, CiDay, CiGithubResource, CiMachine, CiMachineVia, CiPlatform, CiProtectedSite, CiResourceId, CiWhenBusy, CiWindow } from '../types'
import { isObject, shown, type CiConfigIssue } from './config-issue'

/**
 * `ci.resources` of `.saasfoundry.json` (#1415, FR-CIP-001): where the project's CI can run. Three kinds of resource exist.
 *
 * - `github`: the repository's own runners. Always declared. Its optional facts are the plan of the owner and whether the project keeps the secrets
 *   of its jobs in GitHub's encrypted secrets (`trusted`, #1416: absent means no, so a job that uses secrets goes there only by a recorded choice).
 * - `local`: this computer, whichever one drives the ticket. Always declared. Nothing about it is recorded, since in a team it differs per developer.
 * - a machine the developer lends, named by a label: its platform, whether secrets may go there (`trusted`) and what the owner commits to it.
 *
 * **The manifest names a machine, it never locates or unlocks it** (AC-4): no address, host name, port, user, key or token. A label has no dot,
 * so a host name cannot serve as one, and is never only digits. How to reach the machine stays on the developer's computer (SSH configuration,
 * the executor's own configuration), never in a repository that other people clone.
 *
 * The block is optional and so is each key of it. The CLI does not run the schema at run time, so a hand-edited value that does not hold is
 * reported in `issues` and left out, never thrown: a machine with a field that does not hold is not used (never half-read, so that work does not
 * go to a machine the developer limited more than the manifest now says), except that a key an object must not hold stays out of the reading and
 * the object stays usable without it, and the key is reported. That is every object of the block: `resources`, `github`, `local`, a machine, its
 * commitment, each window of it and each protected site of it, and beyond it `ci` itself, `ci.policy`, a need and `ci.overflow` (#1479), through `reportUnlistedKeys`. The report names the key and never echoes its value, which may be a secret, and it blocks `sf ci policy set`,
 * which would otherwise write the key back. A key that a later release adds is therefore reported too, until that release lists it.
 *
 * The commitment of a machine (#1420, FR-CIP-006) holds the caps (`maxCores`, `maxMemoryGb`, `maxDiskGb`), the `windows` and the IANA `timezone` they
 * are written in, `lowPriority`, `maxLoadPerCore` and the sites to `protect`, each named by a label with a response-time threshold. A site is named like
 * a machine: its URL or host name resolves to the machine, so it never enters the manifest. The flat names shipped by #1415 stay, and each key added
 * since is optional with a default equal to what held before it, so none of them needs a migration. The last of them, `whenBusy` (#1423, D9), says what an
 * executor does with a job when the machine is busy: `wait` (the default) or `next`. It is read by an executor only, so it is reported, and ignored, on a machine
 * registered as a self-hosted runner, which GitHub queues and no executor reschedules.
 */

/** `github`: the repository's own runners. */
export const CI_RESOURCE_GITHUB = 'github'
/** `local`: the computer that drives the ticket. */
export const CI_RESOURCE_LOCAL = 'local'
/** The ids no machine can take, in any case. */
export const CI_RESERVED_RESOURCE_IDS: readonly string[] = [CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL]

/**
 * A machine label: letters and digits joined by one `_` or `-`, so that it is safe in a status description and a command line, and never
 * only digits. It has no dot, so a host name (`ci.example.com`) or an address (`10.0.0.1`) cannot be one: a label names a machine, it does not
 * locate it. `ci.overflow.to` takes the same shape. The schema carries the same expression (`schemas/saasfoundry-manifest.schema.json`), and a
 * test keeps the two equal.
 */
export const CI_MACHINE_LABEL_PATTERN = /^(?![0-9]+$)[A-Za-z0-9]+([_-][A-Za-z0-9]+)*$/

/** The longest label, in the schema as in the reader. */
export const CI_MACHINE_LABEL_MAX_LENGTH = 32

export const CI_GITHUB_PLANS: readonly NonNullable<CiGithubResource['plan']>[] = ['free', 'pro', 'team', 'enterprise']
export const CI_PLATFORMS: readonly CiPlatform[] = ['linux', 'macos', 'windows']
export const CI_ARCHES: readonly CiArch[] = ['x64', 'arm64']
/** How a machine is driven (#1417): by an executor over SSH, which is the default, or as a self-hosted runner of the repository. */
export const CI_MACHINE_VIAS: readonly CiMachineVia[] = ['executor', 'runner']
/** What the pull-request-ready gate reads of a machine that does not say how it is driven. */
export const CI_MACHINE_VIA_DEFAULT: CiMachineVia = 'executor'
export const CI_DAYS: readonly CiDay[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
/** `HH:MM`, 24 hours, in the local time of the machine. */
export const CI_WINDOW_TIME_PATTERN = /^([01][0-9]|2[0-3]):[0-5][0-9]$/

/**
 * The keys that this release knows in each object of `ci.resources`. Another key is reported (never read, never echoed) wherever it is: the
 * manifest holds no address, user, key or token, and a later release that needs a key lists it here and in the schema.
 */
export const CI_RESOURCES_KEYS: readonly string[] = ['github', 'local', 'machines']
export const CI_GITHUB_KEYS: readonly string[] = ['plan', 'trusted']
/** `local` holds nothing: in a team the computer differs per developer. */
export const CI_LOCAL_KEYS: readonly string[] = []
export const CI_MACHINE_KEYS: readonly string[] = ['label', 'platform', 'arch', 'trusted', 'commitment', 'via']
export const CI_COMMITMENT_KEYS: readonly string[] = ['maxCores', 'maxMemoryGb', 'maxDiskGb', 'windows', 'timezone', 'lowPriority', 'maxLoadPerCore', 'protect', 'whenBusy']
export const CI_WINDOW_KEYS: readonly string[] = ['days', 'from', 'to']
/** A protected site holds a label and a threshold, and never a URL or a host name: it resolves to the machine. */
export const CI_PROTECT_KEYS: readonly string[] = ['label', 'maxResponseMs']

/**
 * An IANA time zone name, as the schema holds its shape: one to three parts joined by `/`, the first only letters (`UTC`, `Europe/Paris`,
 * `America/Argentina/Buenos_Aires`, `Etc/GMT+5`). The schema cannot say that the name exists, and the reader checks it (`isTimeZone`).
 */
export const CI_TIMEZONE_PATTERN = /^[A-Za-z]+(\/[A-Za-z0-9_+-]+){0,2}$/
export const CI_TIMEZONE_MAX_LENGTH = 64
/** The load average per logical core that no job may start above is a number over 0 and at most this: a machine loaded past 16 per core is hung, not busy. */
export const CI_MAX_LOAD_PER_CORE_LIMIT = 16
/** The response time of a protected site, in milliseconds: below the lower bound no measurement is steady, above the upper one the site is down. */
export const CI_MAX_RESPONSE_MS_MIN = 50
export const CI_MAX_RESPONSE_MS_MAX = 60000
/** What an executor does when a machine is busy (#1423, D9): wait for it, or go on to the next resource its kind may run on. */
export const CI_WHEN_BUSY: readonly CiWhenBusy[] = ['wait', 'next']
/** What an executor reads of a machine that does not say: it waits, and moves no work to another resource. */
export const CI_WHEN_BUSY_DEFAULT: CiWhenBusy = 'wait'

export interface CiResourcesReading {
  /** What is known about GitHub. `github` is always a resource: the object may be empty. */
  github: CiGithubResource
  /** The machines the project lends, in the order declared, without the ones that cannot be used. */
  machines: CiMachine[]
  /** `manifest` when `ci.resources` is recorded, `default` when it is not (GitHub and this computer). */
  source: 'manifest' | 'default'
  issues: CiConfigIssue[]
}

/** The ids a placement, a policy or an overflow may name: GitHub, this computer, then each usable machine label. */
export function declaredResourceIds(reading: Pick<CiResourcesReading, 'machines'>): CiResourceId[] {
  return [CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL, ...reading.machines.map((machine) => machine.label)]
}

/** Whether a value is `github` or `local` in any case: the ids no machine takes. */
export function isReservedResourceId(value: string): boolean {
  return CI_RESERVED_RESOURCE_IDS.includes(value.toLowerCase())
}

/** Whether a value has the shape of a machine label (not whether a machine has it). */
export function isMachineLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= CI_MACHINE_LABEL_MAX_LENGTH && CI_MACHINE_LABEL_PATTERN.test(value)
}

/**
 * The labels GitHub gives to every self-hosted runner, whatever the developer asks for (#1420): `self-hosted`, the system and the architecture of the machine.
 * The runner adds the three itself (`src/Runner.Listener/Configuration/ConfigurationManager.cs` at the tag the kit pins: `self-hosted`, then the system and
 * the architecture it runs on; its architectures are X86, X64, Arm and Arm64), and a workflow selects with `runs-on: [self-hosted, linux]`, where a job goes to
 * any runner that has all the labels (https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-a-job).
 * A machine recorded under one of them would be named by the label of every other self-hosted runner of that system, so the work meant for it could run on
 * another machine. Labels are not case-sensitive (https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/apply-labels).
 */
export const CI_GITHUB_DEFAULT_RUNNER_LABELS: readonly string[] = ['self-hosted', 'linux', 'macos', 'windows', 'x64', 'x86', 'arm', 'arm64']

/**
 * The names of the runners GitHub hosts, as GitHub documents them, matched by their whole shape and never by their first word: `macos-mini`, `ubuntu-box` and
 * `windows-laptop` are ordinary names of a machine, which GitHub does not host and no job asks GitHub for. What the pattern covers (read on 2026-12-23):
 *  - the standard runners, "Supported runners and hardware resources" of https://docs.github.com/en/actions/reference/runners/github-hosted-runners:
 *    `ubuntu-slim`, `ubuntu-latest`, `ubuntu-24.04`, `ubuntu-22.04`, `ubuntu-26.04` and their `-arm` forms, `windows-latest`, `windows-2025`, `windows-2022`,
 *    `windows-2025-vs2026`, `windows-11-arm`, `windows-11-vs2026-arm`, `macos-latest`, `macos-15`, `macos-26`, `macos-15-intel`, `macos-26-intel`, and `xcode-27`
 *    (the label of the macOS arm64 runner that carries that Xcode);
 *  - the larger macOS runners, https://docs.github.com/en/actions/reference/runners/larger-runners: `macos-latest-large`, `macos-15-large`, `macos-26-large`
 *    and the same with `-xlarge`.
 * A version number is read by its shape (two digits, a dot and two digits for Ubuntu, four digits for Windows, two for macOS), so that the next release of GitHub is
 * covered without a change here. A machine label never holds a dot (`CI_MACHINE_LABEL_PATTERN`), so `ubuntu-24.04` can never be one: the dotted names are matched for
 * the rule's own sake, which is about the names. NOT covered, because GitHub does not list them: the names that the owner of an organisation gives to its larger
 * Linux and Windows runners, which are the owner's own.
 */
const GITHUB_HOSTED_RUNNER_LABEL =
  /^(?:ubuntu-(?:slim|latest|\d{2}\.\d{2}(?:-arm)?)|windows-(?:latest|\d{4}(?:-vs\d{4})?|\d{2}(?:-vs\d{4})?-arm)|macos-(?:(?:latest|\d{2})(?:-(?:large|xlarge))?|\d{2}-intel)|xcode-\d+)$/i

/**
 * Whether a label is one that GitHub already gives to runners: a default label of a self-hosted runner (`default`) or the name of a GitHub-hosted runner
 * (`hosted`), in any case. `undefined` for a label of the project's own.
 */
export function githubRunnerLabelKind(value: string): 'default' | 'hosted' | undefined {
  if (CI_GITHUB_DEFAULT_RUNNER_LABELS.includes(value.toLowerCase())) return 'default'
  return GITHUB_HOSTED_RUNNER_LABEL.test(value) ? 'hosted' : undefined
}

/** Whether a machine registered as a self-hosted runner under this label could be selected by what is not its own: see `githubRunnerLabelKind`. */
export function isGithubRunnerLabel(value: string): boolean {
  return githubRunnerLabelKind(value) !== undefined
}

/**
 * Why a label cannot name a self-hosted runner, in a sentence, or `undefined` when it can. It says the label only when `echo` is given: a caller that holds a label
 * which is recorded (or is being recorded, as `commit` does) says it, and one that holds a value that was typed and is recorded nowhere does not say it back.
 */
export function githubRunnerLabelProblem(value: string, echo?: string): string | undefined {
  const kind = githubRunnerLabelKind(value)
  if (kind === undefined) return undefined
  const which = echo === undefined ? 'this label' : `the label ${echo}`
  return kind === 'default'
    ? `${which} is one that GitHub gives to every self-hosted runner (self-hosted, the system, the architecture): a job that asks for it can go to any self-hosted runner that has it, not to this machine alone`
    : `${which} is the name of a runner that GitHub hosts: a job that asks for it could be sent to this machine instead of GitHub`
}

/**
 * Whether a value is an IANA time zone name this runtime knows. The shape is the schema's (`CI_TIMEZONE_PATTERN`, at most
 * `CI_TIMEZONE_MAX_LENGTH`), and the existence is what a schema cannot say, so the reader asks the runtime's own zone database. It does not ask
 * `Intl.supportedValuesOf('timeZone')`: that list leaves out names in daily use (`UTC`, `Asia/Kolkata` and `America/Argentina/Buenos_Aires` are
 * missing from it on Node 22) and would drop a machine over a right name. The runtime also reads a name without regard to case, which an executor
 * on another system may not, so a name that only differs from the zone's own spelling by its case (`europe/paris`) is refused too.
 */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > CI_TIMEZONE_MAX_LENGTH || !CI_TIMEZONE_PATTERN.test(value)) return false
  try {
    const spelled = new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone
    return spelled === value || spelled.toLowerCase() !== value.toLowerCase()
  } catch {
    return false
  }
}

const minutesOf = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))

/**
 * Whether one of the windows covers a moment, given as a day and the minutes since midnight in the clock the windows are written in. This is the
 * rule that the gate of a runner, an executor and the views share: **a window belongs to the day it opens** (#1420). `fri 20:00-07:00` covers
 * Friday from 20:00 and Saturday until 07:00 (Saturday 03:00 is inside it, Friday 03:00 is not, and Saturday 20:30 is not either, since Saturday
 * opens nothing). `from` is inside a window and `to` is not. A window with `to` after `from` stays on its own day. No window at all covers every moment.
 */
export function windowCovers(windows: readonly CiWindow[] | undefined, day: CiDay, minutes: number): boolean {
  if (windows === undefined) return true
  const dayIndex = CI_DAYS.indexOf(day)
  const before = CI_DAYS[(dayIndex + CI_DAYS.length - 1) % CI_DAYS.length]
  return windows.some((window) => {
    const from = minutesOf(window.from)
    const to = minutesOf(window.to)
    if (from < to) return window.days.includes(day) && minutes >= from && minutes < to
    return (window.days.includes(day) && minutes >= from) || (window.days.includes(before) && minutes < to)
  })
}

const LABEL_SHAPE = `at most ${CI_MACHINE_LABEL_MAX_LENGTH} letters and digits, joined by one "_" or "-", and not only digits`

const isPositiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1
const isPositiveNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0

/**
 * Report each key of an object of the block that the manifest never holds there (AC-4: no address, host name, port, user, key or token). The
 * key is named and never its value, which may be a secret; `plainText` and `shown` keep a control character of a hand-typed key out of the
 * message. The key is only reported: the reading never carries it, so the caller reads the object as if it were not there. `reach` adds the
 * sentence that says where the address or the credential belongs instead: `true` is the one for a machine, a string is the one of another object
 * (a protected site's URL), `false` adds none.
 */
export function reportUnlistedKeys(value: Record<string, unknown>, listed: readonly string[], path: string, what: string, issues: CiConfigIssue[], reach: boolean | string = true): void {
  const where =
    typeof reach === 'string'
      ? ` ${reach}`
      : reach
        ? " How to reach a machine (address, user, key, token) stays on your computer, in your SSH configuration or the executor's own configuration, never in the repository."
        : ''
  for (const key of Object.keys(value).filter((candidate) => !listed.includes(candidate))) {
    issues.push({
      path: `${path}.${plainText(key)}`,
      issue: `${path} carries ${shown(key)}, which the manifest never holds (${what}): the key is ignored.`,
      remediation: `Remove ${shown(key)} from ${path} in .saasfoundry.json.${where}`,
      kind: 'key'
    })
  }
}

/** The default reading: GitHub and this computer, nothing lent. */
function defaults(issues: CiConfigIssue[] = []): CiResourcesReading {
  return { github: {}, machines: [], source: 'default', issues }
}

/**
 * The resources a manifest declares. `manifest` is whatever was parsed from `.saasfoundry.json`, so the block may not be what the schema
 * says: the reader never throws. An absent block is the default, with no issue.
 */
export function readCiResources(manifest: unknown): CiResourcesReading {
  const ci = isObject(manifest) ? manifest.ci : undefined
  if (!isObject(ci) || ci.resources === undefined) return defaults()

  const issues: CiConfigIssue[] = []
  const block = ci.resources
  if (!isObject(block)) {
    issues.push({
      path: 'ci.resources',
      issue: `ci.resources is ${shown(block)}, which is not an object: GitHub and this computer are the only resources.`,
      remediation: 'Make ci.resources an object with github, local and machines in .saasfoundry.json, or remove it.'
    })
    return defaults(issues)
  }
  reportUnlistedKeys(block, CI_RESOURCES_KEYS, 'ci.resources', 'the resources are named, they are not located or unlocked', issues)

  const github: CiGithubResource = {}
  if (block.github !== undefined) {
    if (!isObject(block.github)) {
      issues.push({
        path: 'ci.resources.github',
        issue: `ci.resources.github is ${shown(block.github)}, which is not an object: the plan of GitHub is not stated.`,
        remediation: 'Make ci.resources.github an object such as { "plan": "free" } in .saasfoundry.json, or remove it.'
      })
    } else {
      reportUnlistedKeys(block.github, CI_GITHUB_KEYS, 'ci.resources.github', 'GitHub is named by its plan, it is not located or unlocked', issues)
      if (block.github.plan !== undefined) {
        if ((CI_GITHUB_PLANS as readonly unknown[]).includes(block.github.plan)) github.plan = block.github.plan as CiGithubResource['plan']
        else
          issues.push({
            path: 'ci.resources.github.plan',
            issue: `ci.resources.github.plan is ${shown(block.github.plan)}, which is not ${CI_GITHUB_PLANS.join(', ')}: the plan of GitHub is not stated.`,
            remediation: `Set ci.resources.github.plan to ${CI_GITHUB_PLANS.join(', ')} in .saasfoundry.json, or remove it.`
          })
      }
      if (block.github.trusted !== undefined) {
        if (typeof block.github.trusted === 'boolean') github.trusted = block.github.trusted
        else
          issues.push({
            path: 'ci.resources.github.trusted',
            issue: `ci.resources.github.trusted is ${shown(block.github.trusted)}, which is not true or false: the secrets of the project are not read as kept in GitHub.`,
            remediation: 'Set ci.resources.github.trusted to true when the secrets of the jobs are kept in GitHub, else false, in .saasfoundry.json, or remove it.'
          })
      }
    }
  }

  if (block.local !== undefined) {
    if (!isObject(block.local)) {
      issues.push({
        path: 'ci.resources.local',
        issue: `ci.resources.local is ${shown(block.local)}, which is not an object: this computer is still a resource.`,
        remediation: 'Make ci.resources.local an empty object, {}, in .saasfoundry.json, or remove it.'
      })
    } else {
      reportUnlistedKeys(block.local, CI_LOCAL_KEYS, 'ci.resources.local', 'this computer is nothing but a name here, it differs per developer and is not located or unlocked', issues)
    }
  }

  const machines: CiMachine[] = []
  const machinesBlock = block.machines
  if (machinesBlock !== undefined) {
    if (!Array.isArray(machinesBlock)) {
      issues.push({
        path: 'ci.resources.machines',
        issue: `ci.resources.machines is ${shown(machinesBlock)}, which is not a list: no machine is used.`,
        remediation: 'Make ci.resources.machines a list of machines in .saasfoundry.json, or remove it.'
      })
    } else {
      const seen = new Set<string>()
      machinesBlock.forEach((entry, index) => {
        const machine = readMachine(entry, index, seen, issues)
        if (machine !== undefined) machines.push(machine)
      })
    }
  }

  return { github, machines, source: 'manifest', issues }
}

/** One machine of the list, or `undefined` when it cannot be used (and why is in `issues`). */
function readMachine(entry: unknown, index: number, seen: Set<string>, issues: CiConfigIssue[]): CiMachine | undefined {
  const base = `ci.resources.machines[${index}]`
  const problems: CiConfigIssue[] = []
  const unusable = (path: string, issue: string, remediation: string) => problems.push({ path, issue: `${issue}: this machine is not used.`, remediation })

  if (!isObject(entry)) {
    issues.push({
      path: base,
      issue: `${base} is ${shown(entry)}, which is not an object: this machine is not used.`,
      remediation: 'Make it an object with a label, a platform and trusted in .saasfoundry.json, or remove it.'
    })
    return undefined
  }

  const { label, platform, arch, trusted, commitment, via } = entry

  if (!isMachineLabel(label)) {
    unusable(
      `${base}.label`,
      label === undefined ? `${base}.label is missing` : `${base}.label is ${shown(label)}, which is not a machine label (${LABEL_SHAPE})`,
      'Give the machine a label that says which one it is, such as mac-mini, in .saasfoundry.json. A label never locates a machine: no dot, no address.'
    )
  } else if (isReservedResourceId(label)) {
    unusable(
      `${base}.label`,
      `${base}.label is ${shown(label)}, which is reserved: github and local name the repository's runners and this computer`,
      'Give the machine another label in .saasfoundry.json.'
    )
  } else if (seen.has(label.toLowerCase())) {
    unusable(
      `${base}.label`,
      `${base}.label is ${shown(label)}, which another machine already has (labels are compared without regard to case)`,
      'Give each machine a label of its own in .saasfoundry.json.'
    )
  }

  if (!(CI_PLATFORMS as readonly unknown[]).includes(platform)) {
    unusable(
      `${base}.platform`,
      platform === undefined ? `${base}.platform is missing` : `${base}.platform is ${shown(platform)}, which is not ${CI_PLATFORMS.join(', ')}`,
      `Set ${base}.platform to ${CI_PLATFORMS.join(', ')} in .saasfoundry.json.`
    )
  }
  if (arch !== undefined && !(CI_ARCHES as readonly unknown[]).includes(arch)) {
    unusable(`${base}.arch`, `${base}.arch is ${shown(arch)}, which is not ${CI_ARCHES.join(' or ')}`, `Set ${base}.arch to ${CI_ARCHES.join(' or ')} in .saasfoundry.json, or remove it.`)
  }
  if (typeof trusted !== 'boolean') {
    unusable(
      `${base}.trusted`,
      trusted === undefined ? `${base}.trusted is missing` : `${base}.trusted is ${shown(trusted)}, which is not true or false`,
      `Set ${base}.trusted to true when secrets (signing certificates, keys) may go to this machine, else false, in .saasfoundry.json.`
    )
  }
  // how the machine is driven decides which checks the pull-request-ready gate reads (#1417): a value that does not hold drops the machine, as a
  // platform does, so that the gate never reads a machine as an executor's or a runner's by guessing
  if (via !== undefined && !(CI_MACHINE_VIAS as readonly unknown[]).includes(via)) {
    unusable(
      `${base}.via`,
      `${base}.via is ${shown(via)}, which is not ${CI_MACHINE_VIAS.join(' or ')}`,
      `Set ${base}.via to ${CI_MACHINE_VIAS.join(' or ')} in .saasfoundry.json, or remove it (an executor drives the machine).`
    )
  }
  const committed = commitment === undefined ? undefined : readCommitment(commitment, `${base}.commitment`, problems, issues)

  // an address or a credential is never recorded: the machine stays usable without the key, and the value is never echoed (it may be a secret)
  reportUnlistedKeys(entry, CI_MACHINE_KEYS, base, 'a machine is named, it is not located or unlocked', issues)

  if (problems.length > 0) {
    issues.push(...problems)
    return undefined
  }

  seen.add((label as string).toLowerCase())
  // `whenBusy` is the executor's (D9): a runner is queued by GitHub, which no executor reschedules. The machine stays usable and the key stays in the reading
  // (what is recorded is shown as it is), but it is said that nothing reads it, so that nobody counts on a reschedule that cannot happen
  if (committed?.whenBusy !== undefined && via === 'runner') {
    issues.push({
      path: `${base}.commitment.whenBusy`,
      issue: `${base}.commitment.whenBusy is set on a machine registered as a self-hosted runner, which GitHub queues and no executor reschedules: it is ignored.`,
      remediation: `Remove whenBusy from ${base}.commitment in .saasfoundry.json, or drive the machine through an executor (sf ci machine join ${label as string} --as executor).`,
      kind: 'state'
    })
  }
  return {
    label: label as string,
    platform: platform as CiPlatform,
    ...(arch !== undefined ? { arch: arch as CiArch } : {}),
    trusted: trusted as boolean,
    ...(committed !== undefined ? { commitment: committed } : {}),
    ...(via !== undefined ? { via: via as CiMachineVia } : {})
  }
}

/**
 * The commitment of a machine, or `undefined` with a problem pushed when one of its values does not hold. A key it must not hold goes to `issues`
 * and not to `problems`: the machine stays usable without it, as for a key of the machine itself.
 */
function readCommitment(value: unknown, path: string, problems: CiConfigIssue[], issues: CiConfigIssue[]): CiCommitment | undefined {
  // a commitment that does not hold drops the machine whole, and the message says what that means: nothing is lent from it, not even with the part that holds
  const unusable = (at: string, issue: string, remediation: string) =>
    problems.push({ path: at, issue: `${issue}: this machine is not used at all until its commitment holds, and is never lent with only the part of it that does.`, remediation })
  if (!isObject(value)) {
    unusable(path, `${path} is ${shown(value)}, which is not an object`, `Make ${path} an object such as { "maxCores": 4 } in .saasfoundry.json, or remove it.`)
    return undefined
  }
  reportUnlistedKeys(value, CI_COMMITMENT_KEYS, path, 'a commitment caps what a machine gives, it does not locate or unlock it', issues)

  const commitment: CiCommitment = {}
  const before = problems.length
  if (value.maxCores !== undefined) {
    if (isPositiveInteger(value.maxCores)) commitment.maxCores = value.maxCores
    else
      unusable(
        `${path}.maxCores`,
        `${path}.maxCores is ${shown(value.maxCores)}, which is not a whole number of 1 or more`,
        `Set ${path}.maxCores to a whole number of 1 or more in .saasfoundry.json, or remove it.`
      )
  }
  for (const key of ['maxMemoryGb', 'maxDiskGb'] as const) {
    if (value[key] === undefined) continue
    if (isPositiveNumber(value[key])) commitment[key] = value[key]
    else unusable(`${path}.${key}`, `${path}.${key} is ${shown(value[key])}, which is not a number above 0`, `Set ${path}.${key} to a number of gigabytes above 0 in .saasfoundry.json, or remove it.`)
  }
  if (value.lowPriority !== undefined) {
    if (typeof value.lowPriority === 'boolean') commitment.lowPriority = value.lowPriority
    else
      unusable(`${path}.lowPriority`, `${path}.lowPriority is ${shown(value.lowPriority)}, which is not true or false`, `Set ${path}.lowPriority to true or false in .saasfoundry.json, or remove it.`)
  }
  if (value.windows !== undefined) {
    const windows = readWindows(value.windows, `${path}.windows`, unusable, issues)
    if (windows !== undefined) commitment.windows = windows
  }
  // #1420: what the onboarding of a machine records beside the caps. Each key is optional, and one that does not hold drops the machine as a cap does.
  if (value.timezone !== undefined) {
    if (isTimeZone(value.timezone)) commitment.timezone = value.timezone
    else
      unusable(
        `${path}.timezone`,
        `${path}.timezone is ${shown(value.timezone)}, which is not an IANA time zone name such as Europe/Paris (at most ${CI_TIMEZONE_MAX_LENGTH} characters, written as the zone is)`,
        `Set ${path}.timezone to a time zone such as Europe/Paris in .saasfoundry.json, or remove it (the windows then follow the clock of the machine).`
      )
  }
  if (value.maxLoadPerCore !== undefined) {
    if (typeof value.maxLoadPerCore === 'number' && Number.isFinite(value.maxLoadPerCore) && value.maxLoadPerCore > 0 && value.maxLoadPerCore <= CI_MAX_LOAD_PER_CORE_LIMIT)
      commitment.maxLoadPerCore = value.maxLoadPerCore
    else
      unusable(
        `${path}.maxLoadPerCore`,
        `${path}.maxLoadPerCore is ${shown(value.maxLoadPerCore)}, which is not a number above 0 and at most ${CI_MAX_LOAD_PER_CORE_LIMIT}`,
        `Set ${path}.maxLoadPerCore to the one-minute load average per core above which no job starts (for example 0.7) in .saasfoundry.json, or remove it.`
      )
  }
  if (value.protect !== undefined) {
    const protect = readProtect(value.protect, `${path}.protect`, unusable, issues)
    if (protect !== undefined) commitment.protect = protect
  }
  // #1423 (D9): what an executor does when the machine is busy. A value that does not hold drops the machine, as the others do: an executor must never read
  // a machine as one that waits when its owner may have said that work goes elsewhere, or the other way round
  if (value.whenBusy !== undefined) {
    if ((CI_WHEN_BUSY as readonly unknown[]).includes(value.whenBusy)) commitment.whenBusy = value.whenBusy as CiWhenBusy
    else
      unusable(
        `${path}.whenBusy`,
        `${path}.whenBusy is ${shown(value.whenBusy)}, which is not ${CI_WHEN_BUSY.join(' or ')}`,
        `Set ${path}.whenBusy to ${CI_WHEN_BUSY.join(' (the default) or ')} in .saasfoundry.json, or remove it (the machine then waits when busy, as it did before the key existed).`
      )
  }
  return problems.length > before ? undefined : commitment
}

/** The reason a protected site is read from nothing but a label and a threshold: its URL or host name resolves to the machine. */
const SITE_REACH = 'The address of a site (URL, host name) resolves to the machine, so it stays on your computer, in the local configuration of this clone, never in the repository.'

/** The sites a machine serves and the CI must not slow down: each a label and a response-time threshold. A list or an entry that does not hold is not read. */
function readProtect(value: unknown, path: string, unusable: (path: string, issue: string, remediation: string) => void, issues: CiConfigIssue[]): CiProtectedSite[] | undefined {
  const fix = `Make ${path} a list of sites such as { "label": "blog", "maxResponseMs": 800 } in .saasfoundry.json, or remove it.`
  if (!Array.isArray(value) || value.length === 0) {
    unusable(path, `${path} is ${shown(value)}, which is not a list of at least one protected site`, fix)
    return undefined
  }
  const sites: CiProtectedSite[] = []
  const seen = new Set<string>()
  let valid = true
  value.forEach((site, index) => {
    const at = `${path}[${index}]`
    if (isObject(site)) reportUnlistedKeys(site, CI_PROTECT_KEYS, at, 'a protected site is named by a label with a threshold, it is not located', issues, SITE_REACH)
    if (!isObject(site)) {
      valid = false
      unusable(at, `${at} is ${shown(site)}, which is not an object`, fix)
      return
    }
    if (!isMachineLabel(site.label)) {
      valid = false
      unusable(
        `${at}.label`,
        site.label === undefined ? `${at}.label is missing` : `${at}.label is ${shown(site.label)}, which is not a site label (${LABEL_SHAPE})`,
        `${fix} A label never locates a site: no dot, no address.`
      )
      return
    }
    if (seen.has(site.label.toLowerCase())) {
      valid = false
      unusable(
        `${at}.label`,
        `${at}.label is ${shown(site.label)}, which another protected site already has (labels are compared without regard to case)`,
        'Give each protected site a label of its own in .saasfoundry.json.'
      )
      return
    }
    seen.add(site.label.toLowerCase())
    const threshold = site.maxResponseMs
    if (typeof threshold !== 'number' || !Number.isInteger(threshold) || threshold < CI_MAX_RESPONSE_MS_MIN || threshold > CI_MAX_RESPONSE_MS_MAX) {
      valid = false
      unusable(
        `${at}.maxResponseMs`,
        `${at}.maxResponseMs is ${shown(threshold)}, which is not a whole number of milliseconds from ${CI_MAX_RESPONSE_MS_MIN} to ${CI_MAX_RESPONSE_MS_MAX}`,
        `Set ${at}.maxResponseMs to the response time, in milliseconds, past which the site is slowed down (for example 800) in .saasfoundry.json.`
      )
      return
    }
    sites.push({ label: site.label, maxResponseMs: threshold })
  })
  return valid ? sites : undefined
}

function readWindows(value: unknown, path: string, unusable: (path: string, issue: string, remediation: string) => void, issues: CiConfigIssue[]): CiWindow[] | undefined {
  const fix = `Make ${path} a list of windows such as { "days": ["mon", "tue"], "from": "20:00", "to": "07:00" } in .saasfoundry.json, or remove it.`
  if (!Array.isArray(value) || value.length === 0) {
    unusable(path, `${path} is ${shown(value)}, which is not a list of at least one window`, fix)
    return undefined
  }
  const windows: CiWindow[] = []
  let valid = true
  value.forEach((window, index) => {
    const at = `${path}[${index}]`
    if (isObject(window)) reportUnlistedKeys(window, CI_WINDOW_KEYS, at, 'a window holds days, from and to, nothing that locates or unlocks a machine', issues)
    const days = isObject(window) ? window.days : undefined
    const holds =
      isObject(window) &&
      Array.isArray(days) &&
      days.length > 0 &&
      days.every((day) => (CI_DAYS as readonly unknown[]).includes(day)) &&
      new Set(days).size === days.length &&
      typeof window.from === 'string' &&
      CI_WINDOW_TIME_PATTERN.test(window.from) &&
      typeof window.to === 'string' &&
      CI_WINDOW_TIME_PATTERN.test(window.to)
    if (!holds) {
      valid = false
      unusable(at, `${at} is ${shown(window)}, which is not days (${CI_DAYS.join(', ')}, none twice) with a from and a to as HH:MM`, fix)
      return
    }
    if (window.from === window.to) {
      valid = false
      unusable(
        at,
        `${at} has the same from and to (${shown(window.from)}), so it is not clear whether it is no time or the whole day`,
        'Give the window a different from and to, or a window that crosses midnight such as 20:00 to 07:00.'
      )
      return
    }
    windows.push({ days: [...(days as CiDay[])], from: window.from as string, to: window.to as string })
  })
  return valid ? windows : undefined
}
