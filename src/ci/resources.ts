import { plainText } from '../lines/render'
import type { CiArch, CiCommitment, CiDay, CiGithubResource, CiMachine, CiMachineVia, CiPlatform, CiResourceId, CiWindow } from '../types'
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
 * commitment and each window of it, and beyond it `ci` itself, `ci.policy`, a need and `ci.overflow` (#1479), through `reportUnlistedKeys`. The report names the key and never echoes its value, which may be a secret, and it blocks `sf ci policy set`,
 * which would otherwise write the key back. A key that a later release adds is therefore reported too, until that release lists it.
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
export const CI_COMMITMENT_KEYS: readonly string[] = ['maxCores', 'maxMemoryGb', 'maxDiskGb', 'windows', 'lowPriority']
export const CI_WINDOW_KEYS: readonly string[] = ['days', 'from', 'to']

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

const LABEL_SHAPE = `at most ${CI_MACHINE_LABEL_MAX_LENGTH} letters and digits, joined by one "_" or "-", and not only digits`

const isPositiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1
const isPositiveNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0

/**
 * Report each key of an object of the block that the manifest never holds there (AC-4: no address, host name, port, user, key or token). The
 * key is named and never its value, which may be a secret; `plainText` and `shown` keep a control character of a hand-typed key out of the
 * message. The key is only reported: the reading never carries it, so the caller reads the object as if it were not there.
 */
export function reportUnlistedKeys(value: Record<string, unknown>, listed: readonly string[], path: string, what: string, issues: CiConfigIssue[], reach = true): void {
  for (const key of Object.keys(value).filter((candidate) => !listed.includes(candidate))) {
    issues.push({
      path: `${path}.${plainText(key)}`,
      issue: `${path} carries ${shown(key)}, which the manifest never holds (${what}): the key is ignored.`,
      remediation: `Remove ${shown(key)} from ${path} in .saasfoundry.json.${
        reach ? " How to reach a machine (address, user, key, token) stays on your computer, in your SSH configuration or the executor's own configuration, never in the repository." : ''
      }`,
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
  const unusable = (at: string, issue: string, remediation: string) => problems.push({ path: at, issue: `${issue}: this machine is not used.`, remediation })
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
  return problems.length > before ? undefined : commitment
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
