import { CiPlacementError } from '../placement-record'
import { analyzeMachine, type AnalysisOutcome, type AnalysisReport } from './analysis'
import { ANALYSIS_VERSION, analysisJson, analysisLines } from './analysis-view'
import { checkMachineLabel, checkSshAlias, openMachineStore } from './command-support'
import { IDENTIFY_PROBE, plannedCommands } from './probes'
import type { RemoteRunner } from './remote'
import { planSampling, type SamplingPlan } from './sampling'
import { MachineStoreError, machineLocalOf, storedAnalysisOf, updateMachineLocal } from './store'

/**
 * `sf ci machine analyze <label>` (#1420, FR-CIP-006, AC-1): with the developer's consent, reads a lent machine over SSH, with the read-only commands of
 * the catalogue, and prints what it found. The logic is here, with the terminal, the prompt, the output and the transport injected, so that a spec
 * drives every path with a stand-in machine; `src/commands/ci.ts` wires them to the process.
 *
 * **The consent is the developer's, and it is given to the command.** A run that nobody consented to starts nothing: not a process, not a socket, not a
 * file. The consent is `--yes` (a flag a permission prompt asks for, and that a delegated agent is refused by the guard) or a yes at a prompt at a
 * terminal; `--json` never prompts. Before either, the text of the consent lists the commands that would run, written out, in the order they run. The
 * transport is built after the consent and not before. Nothing the machine answers can give the consent, widen what is read or change a refusal: it
 * is read as data.
 *
 * **The alias never leaves the clone.** The developer passes the SSH alias once (`--ssh`); it is kept in the store of the clone (Git directory, mode
 * 0600) with a summary of the result, and no output of this command, no error and no JSON ever prints it. The manifest is not written: that is the
 * `commit` command, once the developer has read the report.
 */

export interface MachineAnalyzeOptions {
  /** The SSH alias. Absent: the one the clone kept for this label. */
  ssh?: string
  /** The sampling window, in minutes (a string from the command line). */
  window?: string | number
  yes?: boolean
  dryRun?: boolean
  json?: boolean
}

export interface MachineAnalyzeDeps {
  /** Whether a person can answer a prompt: both the input and the output are a terminal. */
  interactive: boolean
  confirm(message: string): Promise<boolean>
  out(text: string): void
  /** Builds the transport for an alias. It is called after the consent and not before. */
  runner(alias: string): RemoteRunner
  now?(): Date
  nonce?(): string
}

export type MachineAnalyzeOutcome = 'analyzed' | 'interrupted' | 'previewed' | 'declined'

/** The window as the engine takes it: a whole number, or a value the engine refuses (a string that is not one is not guessed at). */
function windowOf(window: string | number | undefined): unknown {
  if (window === undefined) return undefined
  if (typeof window === 'number') return window
  return /^[0-9]{1,3}$/.test(window.trim()) ? Number(window.trim()) : Number.NaN
}

/** The platforms the analysis reads: which one it is is known only once the machine has said so, so the commands of both are shown. */
const PLATFORMS = [
  { platform: 'linux', name: 'Linux' },
  { platform: 'macos', name: 'macOS' }
] as const

/** What is shown before the consent: every command that would run, the sampling, what stays unchanged and where the result goes. */
export function consentLines(label: string, plan: SamplingPlan): string[] {
  const lines = [
    `Analysis of the machine ${label} over SSH (read-only)`,
    '',
    'With your consent, this logs in to the machine through the SSH alias you passed (it is never printed and never recorded in the repository) and runs only these read-only commands:',
    '',
    `  first, to know the system: ${IDENTIFY_PROBE.command}  (${IDENTIFY_PROBE.what})`
  ]
  for (const { platform, name } of PLATFORMS) {
    lines.push(
      `  then, if it is ${name}:`,
      ...plannedCommands(platform, plan)
        .slice(1)
        .map((command) => `    ${command}`)
    )
  }
  lines.push(
    '',
    `The load is read in one session, about ${plan.windowMinutes} minutes long (${plan.count} samples, ${plan.intervalSeconds} seconds apart): one login, not one per sample.`,
    'It installs, writes and starts nothing on the machine, asks for no password (it uses the login your SSH agent and configuration already give) and never accepts a host key on its own. The machine records the SSH login in its own logs.',
    'What the machine answers is read as data, never run and never followed.',
    'Nothing is recorded in .saasfoundry.json. The SSH alias and a summary of the result are kept in the Git directory of this clone, outside version control, readable only by you.'
  )
  return lines
}

/** The same facts as the text of the consent, for `--json`: the plan and the commands, with no alias. */
export function consentJson(label: string, plan: SamplingPlan, status: 'dry-run' | 'no-consent'): Record<string, unknown> {
  return {
    analysisVersion: ANALYSIS_VERSION,
    status,
    label,
    sampling: { windowMinutes: plan.windowMinutes, intervalSeconds: plan.intervalSeconds, count: plan.count },
    commands: {
      identify: IDENTIFY_PROBE.command,
      linux: plannedCommands('linux', plan).slice(1),
      macos: plannedCommands('macos', plan).slice(1)
    },
    readOnly: true,
    manifestWritten: false,
    keptLocally: ['ssh', 'analysis']
  }
}

/** Replaces the alias in a message that would carry it: an error of the transport is a fixed text, and this holds if one day it is not. */
const without = (text: string, alias: string): string => text.split(alias).join('<alias>')

type Reported = Extract<AnalysisOutcome, { report: AnalysisReport }>

/**
 * Analyse a machine once the developer consented, and keep what the clone keeps. Returns what happened; a refusal or a failure is a `CiPlacementError`
 * carrying its exit code (2: no consent was given; 1: the command cannot be used as given, or the machine could not be analysed).
 */
export async function runMachineAnalysis(params: { root: string; label: string; options: MachineAnalyzeOptions }, deps: MachineAnalyzeDeps): Promise<MachineAnalyzeOutcome> {
  const { root, options } = params
  const label = checkMachineLabel(params.label)
  const sampling = planSampling(windowOf(options.window))
  if (!sampling.ok) throw new CiPlacementError(sampling.reason, 1, 'Pass --window with a whole number of minutes, or leave it out for the default.')
  const { plan } = sampling
  // the store is read before anything is contacted: a store that does not hold stops the command with the machine untouched
  const { path, store } = await openMachineStore(root)
  const alias = options.ssh === undefined ? machineLocalOf(store, label)?.ssh : checkSshAlias(options.ssh)
  if (alias === undefined) {
    throw new CiPlacementError(
      'no SSH alias is known for this machine.',
      1,
      'Pass the name your SSH configuration gives it: sf ci machine analyze <label> --ssh <alias>. It is kept in this clone only, never in the repository.'
    )
  }

  const show = (text: string) => deps.out(text)
  const showConsent = () => (options.json ? undefined : show(consentLines(label, plan).join('\n')))

  if (options.dryRun) {
    if (options.json) show(JSON.stringify(consentJson(label, plan, 'dry-run'), null, 2))
    else show(consentLines(label, plan).join('\n'))
    return 'previewed'
  }

  let by: 'flag' | 'prompt' = 'flag'
  if (options.yes !== true) {
    showConsent()
    if (!deps.interactive || options.json) {
      // an agent reads the commands from the JSON to show them to the developer: the same facts as the text, plus the reason the run did not start
      if (options.json) show(JSON.stringify({ ...consentJson(label, plan, 'no-consent'), reason: analysisJson({ status: 'no-consent' }).reason }, null, 2))
      throw new CiPlacementError(
        options.json && deps.interactive ? 'no analysis ran: --json does not ask for a consent, so nobody gave it.' : 'no analysis ran: the developer consents to the commands above.',
        2,
        'Read them, then run it again with --yes. An agent shows them to the developer and passes --yes only on their answer.'
      )
    }
    if (!(await deps.confirm(`Run this read-only analysis on the machine ${label}?`))) {
      show(analysisLines({ status: 'no-consent' }).join('\n'))
      return 'declined'
    }
    by = 'prompt'
  }

  let outcome: AnalysisOutcome
  try {
    outcome = await analyzeMachine({ consent: { given: true, by }, runner: () => deps.runner(alias), windowMinutes: plan.windowMinutes, ...(deps.nonce === undefined ? {} : { nonce: deps.nonce }) })
  } catch (error) {
    throw new CiPlacementError(`the analysis could not start: ${without((error as Error).message, alias)}`, 1, 'Nothing was recorded, and nothing was changed on the machine.')
  }

  if (outcome.status !== 'done' && outcome.status !== 'interrupted') {
    // unreachable, unsupported, invalid: the report says why, in words of this release; nothing is kept for a machine that could not be read
    show(options.json ? JSON.stringify({ ...analysisJson(outcome), label }, null, 2) : analysisLines(outcome).join('\n'))
    throw new CiPlacementError('the machine was not analysed.', 1, 'Nothing was recorded, and nothing was changed on the machine.')
  }
  const reported: Reported = outcome

  let keptError: string | undefined
  try {
    const at = (deps.now ?? (() => new Date()))()
    await updateMachineLocal(path, label, (current) => ({ ...current, ssh: alias, analysis: storedAnalysisOf(reported, at) }))
  } catch (error) {
    keptError = error instanceof MachineStoreError ? error.message : 'the store could not be written.'
  }

  if (options.json) {
    show(JSON.stringify({ ...analysisJson(reported), label, kept: keptError === undefined ? ['ssh', 'analysis'] : [] }, null, 2))
  } else {
    show(analysisLines(reported).join('\n'))
    if (keptError === undefined) {
      show(
        [
          '',
          'The SSH alias and a summary of this analysis are kept in the Git directory of this clone, outside version control.',
          `To record a commitment for ${label}: sf ci machine commit ${label} --from-analysis (it shows the change first, and writes only what you validate).`
        ].join('\n')
      )
    }
  }
  if (keptError !== undefined) {
    throw new CiPlacementError(`the report is above, but it could not be kept: ${keptError}`, 1, 'Fix what the message says, then run the analysis again (it reads the machine again).')
  }
  return reported.status === 'interrupted' ? 'interrupted' : 'analyzed'
}
