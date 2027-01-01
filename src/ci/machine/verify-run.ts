import { isObject } from '../config-issue'
import { runnerLimitsRefusal } from '../constraints'
import { readCiPlacement } from '../placement'
import { CiPlacementError, readProjectManifest } from '../placement-record'
import { blockingIssues } from '../policy-set'
import type { CiMachine } from '../../types'
import { ALIAS_SENTENCE, type AliasFrom } from './analyze-run'
import { checkMachineLabel, checkSshAlias, openMachineStore } from './command-support'
import type { GithubRepository } from '../../lines/protection'
import { LimitsError, limitsLines, limitsRemovalSteps, runnerServiceName, SERVICE_STEPS_CHAIN, systemLimitsOf, type SystemLimit } from './limits'
import { plannedVerifyCommands } from './probes'
import type { RemoteRunner } from './remote'
import { machineLocalOf } from './store'
import { OOM_VERSION_ID, verifyMachine, type Difference, type VerifiedUnit, type VerifyFailure, type VerifyOutcome, type VerifyReport } from './verify'

/**
 * `sf ci machine verify <label>` (#1423, FR-CIP-008, AC-1): is what the owner committed to in effect on the runner's service? Reads the machine over SSH, with the
 * same consent, the same transport and the same closed catalogue of read-only commands as `analyze` (the commands are `VERIFY_PROBES`), compares what it finds with the
 * limits the commitment gives, and says "in effect" or the exact difference. **It changes nothing on the machine and keeps nothing in this clone**: not the alias
 * (it uses the one `--ssh` gives, or the one `analyze` kept), not the result, and it writes nothing in the manifest. The logic is here, with the terminal, the
 * prompt, the output and the transport injected, so that a spec drives every path with a stand-in machine.
 *
 * **What it verifies.** A Linux machine recorded as a self-hosted runner (`via: runner`) whose commitment holds a cap or a priority: the limits the kit's second
 * script writes (`limits.ts`). A Mac or a Windows machine has none to verify (it joins through an executor), a machine an executor drives has no service of a
 * runner, and a commitment that holds only windows, a load limit or sites to protect has nothing a service holds: each is said before anything connects.
 *
 * **Which service.** The one whose name is `actions.runner.<owner>-<repository>.<label>.service` for the push remote of this checkout (the name the limits script was
 * rendered for), by its exact spelling first and, when the machine has none, by the one that differs from it only by the case of its letters (GitHub does not tell an owner
 * or a repository by its case, and the service keeps the case the runner was registered with): a runner of the same label for another repository is a homonym, reported
 * as information and never verified. The push remote is read
 * once, locally, before anything is contacted; a remote that is not a github.com repository is a refusal.
 *
 * Exit codes: `0` when the limits are in effect (and when the commitment has no limit to verify, and for `--dry-run` and a "no" at the prompt), `2` when it says no
 * on purpose (the limits are NOT in effect, with the difference printed; no consent; a machine that no entry records, that has no service to verify or that an
 * executor drives; a push remote that names no github.com repository), `1` when it cannot be done as given (a label, an alias or an option that does not hold, a machine that cannot be reached, a session that ended
 * early, a system that is not the one recorded, a store that does not hold).
 */

export interface MachineVerifyOptions {
  /** The SSH alias. Absent: the one the clone kept for this label. It is not kept by this command. */
  ssh?: string
  yes?: boolean
  dryRun?: boolean
  json?: boolean
}

export interface MachineVerifyDeps {
  /** Whether a person can answer a prompt: both the input and the output are a terminal. */
  interactive: boolean
  confirm(message: string): Promise<boolean>
  out(text: string): void
  /**
   * The GitHub repository the project pushes to, or `null` when its push remote is not one: the service of a runner is named after it
   * (`actions.runner.<owner>-<repository>.<label>.service`), and it is that one service that is verified. Read once, before anything is contacted.
   */
  readRepository(): Promise<GithubRepository | null>
  /** Builds the transport for an alias. It is called after the consent and not before. */
  runner(alias: string): RemoteRunner
  nonce?(): string
}

export type MachineVerifyOutcome = 'in-effect' | 'nothing-to-verify' | 'previewed' | 'declined'

export const VERIFY_VERSION = 1

/** What is shown before the consent: every command that would run, what it is compared with, what stays unchanged. */
export function verifyConsentLines(label: string, unit: string, expected: readonly SystemLimit[], aliasFrom: AliasFrom = 'passed', dryRun = false): string[] {
  const lines = [
    `Verification of the limits of the machine ${label} over SSH (read-only)`,
    '',
    `With your consent, this logs in to the machine through ${ALIAS_SENTENCE[aliasFrom]} (it is never printed and never recorded in the repository) and runs only these read-only commands, in one session:`,
    '',
    ...plannedVerifyCommands().map((command) => `  ${command}`),
    '',
    `It compares what they print with the limits the commitment of ${label} gives the service of its runner, ${unit} (the one service whose name is that, whatever the case of the owner and of the repository, which GitHub does not tell apart: a runner of the same label for another repository is not verified):`,
    ...limitsLines(expected),
    'It installs, writes, starts and stops nothing on the machine, asks for no password (it uses the login your SSH agent and configuration already give) and never accepts a host key on its own. The machine records the SSH login in its own logs.',
    'What the machine answers is read as data, never run and never followed.',
    'Nothing is recorded in .saasfoundry.json, and nothing is kept in this clone: not the alias, not the result.'
  ]
  if (dryRun) lines.push('', 'This is a dry run: it contacted nothing and kept nothing.')
  return lines
}

/** The same facts as the text of the consent, for `--json`: the commands and the limits, with no alias. Nothing ran, so nothing was contacted. */
export function verifyConsentJson(label: string, unit: string, expected: readonly SystemLimit[], status: 'dry-run' | 'no-consent', aliasFrom: AliasFrom = 'passed'): Record<string, unknown> {
  return {
    verifyVersion: VERIFY_VERSION,
    status,
    label,
    unit,
    commands: plannedVerifyCommands(),
    expected: expected.map(({ key, value }) => ({ key, value })),
    aliasFrom,
    readOnly: true,
    manifestWritten: false,
    contacted: false,
    kept: []
  }
}

const FAILURE_WORDS: Readonly<Record<VerifyFailure, string>> = {
  auth: 'SSH refused the login (no key or password was accepted)',
  'host-key': 'SSH does not recognise the host key of the machine (connect once by hand to record it)',
  connect: 'the connection was refused, reset or timed out',
  resolve: 'the name of the machine did not resolve',
  'not-posix': 'the machine does not run a POSIX shell',
  'ssh-missing': 'ssh is not installed on this computer',
  other: 'the session failed',
  timeout: 'the session took longer than it may',
  'no-answer': 'the machine answered nothing this release reads'
}

const MEANING_OF_STATE = (unit: VerifiedUnit): string => (unit.state === null ? 'not loaded' : `${unit.state.active} (${unit.state.sub})`)

function differenceLines(report: VerifyReport): string[] {
  const line = (difference: Difference): string =>
    `  - ${difference.id}${difference.unit === undefined ? '' : ` of ${difference.unit}`}: the commitment says ${difference.expected}; found ${difference.found}`
  return report.differences.map(line)
}

const START_STEP = 'sudo ./svc.sh start'

/** The differences that the limits script is no remedy for: what the difference itself says is what to do. */
const NOT_PUT_RIGHT_BY_THE_SCRIPT: ReadonlySet<string> = new Set(['listener', 'cgroup2', OOM_VERSION_ID])

/**
 * What puts the limits in effect, in the order they must run, as commands. A service that does not exist yet starts with the install (the three steps of the join, in
 * one line); one that exists is stopped first when it is not inactive (the script refuses to write under a service that runs, starts or stops), and the limits come
 * **before** the start, which is chained to them so that it never runs after a script that failed. The same list is the text and the `steps` of the JSON.
 */
export function remedySteps(report: VerifyReport): string[] {
  // a runner outside every service, a machine without cgroup v2 and a systemd older than 243 (which has no OOMPolicy) are not put right by the limits script: what the
  // difference says is what to do
  if (report.differences.every((difference) => NOT_PUT_RIGHT_BY_THE_SCRIPT.has(difference.id))) return []
  const unit = report.units[0]
  if (unit === undefined) return [SERVICE_STEPS_CHAIN]
  // the only thing that differs is that the service does not run (it stopped, failed, or was never started: after a job passed the memory cap, for one), and the limits file
  // on the machine is the one the commitment gives: the start is all that is left, and the script is not run again. When that file is absent or stale (a unit that was
  // installed and never started is "not loaded" too, whatever its limits file holds), the limits come first and the start after them, never before.
  if (unit.dropIn === 'matches' && report.differences.every((difference) => difference.id === 'service' || NOT_PUT_RIGHT_BY_THE_SCRIPT.has(difference.id))) return [START_STEP]
  const idle = unit.state !== null && (unit.state.active === 'inactive' || unit.state.active === 'failed')
  return [...(unit.state === null || idle ? [] : ['sudo ./svc.sh stop']), 'sudo sh <the limits script> && sudo ./svc.sh start']
}

function remedyLines(report: VerifyReport): string[] {
  const steps = remedySteps(report)
  if (steps.length === 0) return [`The limits script does not put that right: what is said above is what to do. Then run sf ci machine verify ${report.label} again.`]
  return [
    `To put them in effect, on the machine, from the folder of the runner (sf ci machine join ${report.label} --as runner --dry-run prints the limits script again), in this order:`,
    ...steps.map((step) =>
      step === 'sudo ./svc.sh stop'
        ? `  ${step}       (the script refuses to write under a service that runs, starts or stops: it already took jobs)`
        : step === START_STEP
          ? `  ${step}       (its limits are in place)`
          : step === SERVICE_STEPS_CHAIN
            ? `  ${step}       (the runner is registered by the kit that sf ci machine join prints; && so that start never runs after a script that failed)`
            : `  ${step}       (&& so that start never runs after a script that failed)`
    ),
    `then run sf ci machine verify ${report.label} again.`
  ]
}

const COVERAGE =
  'Not covered, and not read: a container that a job starts runs under the Docker daemon, outside the cgroup of this service, so these limits do not hold it. The windows, the load and the disk are checked by the workflow, when a job starts.'

/** A runner of the same label for another repository: information, never a difference and never a pass. */
function homonymLines(report: VerifyReport): string[] {
  return report.homonyms.length === 0
    ? []
    : [
        `For information, not a difference: ${report.homonyms.join(', ')} ${report.homonyms.length === 1 ? 'carries' : 'carry'} the runner name ${report.label} too, for another repository. ${report.homonyms.length === 1 ? 'It was' : 'They were'} not verified, and nothing is said of ${report.homonyms.length === 1 ? 'its' : 'their'} limits.`
      ]
}

/** What the verification cannot read, as a person reads it: only said when the commitment asks for the niceness, which is what makes it matter. */
function nicenessLines(report: VerifyReport): string[] {
  if (!report.expected.some((limit) => limit.key === 'Nice')) return []
  return [
    'The niceness is read from the running Runner.Listener of the service, because systemd applies Nice and the I/O class when the service starts and the unit alone cannot say what runs. The I/O class has no reading that names no process: it is inferred, and not read, from the niceness (the same limits file sets both at the same moment), so it holds when the niceness does. Restart the service after any change to the limits.'
  ]
}

function inEffectLines(report: VerifyReport): string[] {
  return [
    `The limits of the commitment of ${report.label} are in effect on its runner service${report.systemd === null ? '' : ` (systemd ${report.systemd})`}.`,
    ...report.units.map((unit) => `  ${unit.unit}: ${MEANING_OF_STATE(unit)}. The service holds these (systemd, and the kernel for the ones that are cgroup limits):`),
    ...limitsLines(report.expected),
    ...nicenessLines(report),
    ...homonymLines(report),
    COVERAGE,
    'Nothing was changed on the machine, and nothing was kept in this clone.'
  ]
}

function differsLines(report: VerifyReport): string[] {
  return [
    `The limits of the commitment of ${report.label} are NOT in effect on its runner service. What differs:`,
    ...differenceLines(report),
    ...homonymLines(report),
    '',
    ...remedyLines(report),
    'Nothing was changed on the machine, and nothing was kept in this clone.'
  ]
}

export function verifyJson(outcome: Extract<VerifyOutcome, { report: VerifyReport }>): Record<string, unknown> {
  const { report } = outcome
  return {
    verifyVersion: VERIFY_VERSION,
    label: report.label,
    unit: report.unit,
    status: outcome.status,
    readOnly: true,
    contacted: true,
    kept: [],
    systemd: report.systemd,
    expected: report.expected.map(({ key, value }) => ({ key, value })),
    // the directives that are inferred and not read: the I/O class has no reading that names no process, so it is taken from the niceness of the same limits file
    inferred: report.expected.filter((limit) => limit.key === 'IOSchedulingClass').map((limit) => limit.key),
    units: report.units.map((unit) => ({ unit: unit.unit, state: unit.state, dropIn: unit.dropIn, differences: unit.differences })),
    homonyms: report.homonyms,
    differences: report.differences,
    // the commands that put it right, in the order they run (the limits before the start): none when it is in effect
    steps: outcome.status === 'differs' ? remedySteps(report) : []
  }
}

const sameLabel = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/**
 * Verify a machine, once the developer consented. Returns what happened; a refusal or a failure is a `CiPlacementError` carrying its exit code (2: it says no on
 * purpose, with the report printed first when there is one; 1: the command cannot be used as given, or the machine could not be read).
 */
export async function runMachineVerify(params: { root: string; label: string; options: MachineVerifyOptions }, deps: MachineVerifyDeps): Promise<MachineVerifyOutcome> {
  const { root, options } = params
  const label = checkMachineLabel(params.label)
  const passed = options.ssh === undefined ? undefined : checkSshAlias(options.ssh)
  const json = options.json === true
  const show = (text: string) => deps.out(text)
  // what a refusal says of the label is the recorded one: a label nobody recorded is whatever the developer typed, and a typo is not echoed
  const refuse = (message: string, remediation: string, reason: string, recorded?: string): never => {
    if (json) show(JSON.stringify({ verifyVersion: VERIFY_VERSION, ...(recorded === undefined ? {} : { label: recorded }), status: 'refused', reason, contacted: false, kept: [] }, null, 2))
    throw new CiPlacementError(message, 2, remediation)
  }

  // ── what is committed, and whether there is anything to verify: all of it is read here, before anything is contacted ──
  const manifest = await readProjectManifest(root)
  const current = isObject(manifest) ? manifest.ci : undefined
  if (current !== undefined && !isObject(current)) {
    throw new CiPlacementError(
      'ci in .saasfoundry.json is not an object, so no machine can be verified beside it.',
      2,
      'Fix it first, then run the command again (sf workflow validate says what is wrong).'
    )
  }
  const reading = readCiPlacement(manifest)
  const blocking = blockingIssues(reading)
  if (blocking.length > 0) {
    throw new CiPlacementError(
      `the ci block of .saasfoundry.json does not hold, so no commitment can be read from it: ${[...new Set(blocking.map((issue) => issue.path))].join(', ')}.`,
      2,
      'Fix it first, then run the command again (sf workflow validate says what is wrong).'
    )
  }
  const machine: CiMachine | undefined = reading.resources.machines.find((candidate) => sameLabel(candidate.label, label))
  if (machine === undefined) {
    return refuse(
      'no machine is recorded under this label, so there is nothing to verify.',
      'Record what you lend first: sf ci machine commit <label>, then join it as a runner (sf ci machine join <label> --as runner).',
      'no-machine'
    )
  }
  const unheld = runnerLimitsRefusal(machine.platform)
  if (unheld !== undefined) {
    return refuse(
      `${machine.label} is recorded as ${machine.platform}, and ${unheld}: there are no limits of a service to verify on it.`,
      `Drive it through an executor (sf ci machine join ${machine.label} --as executor): the executor keeps the commitment.`,
      'unsupported-platform',
      machine.label
    )
  }
  if (machine.via !== 'runner') {
    return refuse(
      `${machine.label} is not recorded as a self-hosted runner (it is driven by an executor, or nothing is recorded), so it has no service of a runner whose limits could be read.`,
      `If it is a runner, record it (sf ci machine join ${machine.label} --as runner); an executor keeps the commitment of a machine it drives, and this command does not read that.`,
      'not-a-runner',
      machine.label
    )
  }
  let expected: SystemLimit[]
  try {
    expected = systemLimitsOf(machine.commitment)
  } catch (error) {
    if (error instanceof LimitsError)
      throw new CiPlacementError(`the commitment of ${machine.label} cannot become limits: ${error.message}`, 1, 'Record a value that holds (sf ci machine commit), then run the command again.')
    throw error
  }
  if (expected.length === 0) {
    if (json) show(JSON.stringify({ verifyVersion: VERIFY_VERSION, label: machine.label, status: 'nothing-to-verify', contacted: false, kept: [] }, null, 2))
    else {
      show(
        [
          `The commitment of ${machine.label} holds no cap and no priority, so it asks for no limit on the service of its runner and there is nothing to verify. Nothing was contacted, so what the machine holds is not known.`,
          `A limits file written earlier, under a commitment that had a cap or a priority, may still limit the service. To take it off, on the machine: ${limitsRemovalSteps().join(', then ')}, and restart the service (the folder of the service is not removed: it may hold other drop-ins).`,
          'The windows, the load limit and the disk are checked by the workflow when a job starts, not by the machine.'
        ].join('\n')
      )
    }
    return 'nothing-to-verify'
  }

  // the service of a runner is named after the repository: it is the one whose name is exactly that which is verified, so the push remote is read here, once, before
  // anything is contacted (a local read: it is the same one the join reads)
  let repository: GithubRepository | null
  try {
    repository = await deps.readRepository()
  } catch {
    repository = null
  }
  if (repository === null || repository.host !== 'github.com') {
    return refuse(
      'the push remote of this checkout is not a repository on github.com, so the name of the service of the runner is not known and nothing can be verified.',
      'The kit registers a runner with a github.com repository, and its service is named after it. Run the command from a checkout whose push remote is that repository.',
      'unsupported-repository',
      machine.label
    )
  }
  let unit: string
  try {
    unit = runnerServiceName(repository.owner, repository.repo, machine.label)
  } catch (error) {
    if (error instanceof LimitsError)
      throw new CiPlacementError(
        `the service of the runner cannot be named: ${error.message}`,
        1,
        'Nothing was contacted. A value of the manifest or of the remote does not hold: fix it, then run the command again.'
      )
    throw error
  }

  // a dry run connects to nothing and reads no store, so it needs no alias
  if (options.dryRun) {
    const aliasFrom: AliasFrom = passed === undefined ? 'passed-or-remembered' : 'passed'
    show(json ? JSON.stringify(verifyConsentJson(machine.label, unit, expected, 'dry-run', aliasFrom), null, 2) : verifyConsentLines(machine.label, unit, expected, aliasFrom, true).join('\n'))
    return 'previewed'
  }

  // the store is read before anything is contacted: a store that does not hold stops the command with the machine untouched
  const { store } = await openMachineStore(root)
  const alias = passed ?? machineLocalOf(store, machine.label)?.ssh
  if (alias === undefined) {
    throw new CiPlacementError(
      'no SSH alias is known for this machine.',
      1,
      'Pass the name your SSH configuration gives it: sf ci machine verify <label> --ssh <alias> (it is not kept: sf ci machine analyze <label> --ssh <alias> keeps it in this clone only). --dry-run shows the commands without one.'
    )
  }
  const aliasFrom: AliasFrom = passed === undefined ? 'remembered' : 'passed'

  if (options.yes !== true) {
    if (!json) show(verifyConsentLines(machine.label, unit, expected, aliasFrom).join('\n'))
    if (!deps.interactive || json) {
      if (json) show(JSON.stringify({ ...verifyConsentJson(machine.label, unit, expected, 'no-consent', aliasFrom), reason: 'the developer consents to the commands above' }, null, 2))
      throw new CiPlacementError(
        json && deps.interactive ? 'no verification ran: --json does not ask for a consent, so nobody gave it.' : 'no verification ran: the developer consents to the commands above.',
        2,
        'Read them, then run it again with --yes. An agent shows them to the developer and passes --yes only on their answer.'
      )
    }
    if (!(await deps.confirm(`Run this read-only verification on the machine ${machine.label}?`))) {
      show('Nothing was run: no consent was given.')
      return 'declined'
    }
  }

  const without = (text: string): string => text.split(alias).join('<alias>')
  let outcome: VerifyOutcome
  try {
    outcome = await verifyMachine({
      label: machine.label,
      unit,
      expected,
      consent: { given: true, by: options.yes === true ? 'flag' : 'prompt' },
      runner: () => deps.runner(alias),
      ...(deps.nonce === undefined ? {} : { nonce: deps.nonce })
    })
  } catch (error) {
    throw new CiPlacementError(`the verification could not start: ${without((error as Error).message)}`, 1, 'Nothing was changed on the machine.')
  }

  if (outcome.status === 'in-effect' || outcome.status === 'differs') {
    show(json ? JSON.stringify(verifyJson(outcome), null, 2) : (outcome.status === 'in-effect' ? inEffectLines(outcome.report) : differsLines(outcome.report)).join('\n'))
    if (outcome.status === 'in-effect') return 'in-effect'
    throw new CiPlacementError(`the limits of ${machine.label} are not in effect on its runner service.`, 2, 'The differences are above; the steps that put them in effect are above too.')
  }

  // the machine could not be read: nothing is said of its limits
  const why =
    outcome.status === 'unreachable'
      ? `the machine could not be read: ${FAILURE_WORDS[outcome.failure]}.`
      : outcome.status === 'unsupported'
        ? `the machine answered as ${outcome.system === 'macos' ? 'a Mac' : outcome.system === 'windows' ? 'a Windows machine' : 'a system this release does not read'}, and a runner whose limits are verified is a Linux one.`
        : outcome.status === 'interrupted'
          ? 'the session ended before the machine had answered everything, so nothing is said of its limits.'
          : 'no verification ran.'
  if (json) show(JSON.stringify({ verifyVersion: VERIFY_VERSION, label: machine.label, status: outcome.status, contacted: true, readOnly: true, kept: [], reason: why }, null, 2))
  throw new CiPlacementError(`not verified: ${why}`, 1, 'Nothing was changed on the machine and nothing was kept. Fix what the message says, then run the command again.')
}
