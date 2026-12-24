import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import chalk from 'chalk'
import { Option, type Command } from 'commander'
import inquirer from 'inquirer'

import { recordQueueLimit } from '../harness/agent-support'
import { renderCiRulesDocuments } from '../harness/ci-rules'
import { resolveGitRoot } from '../harness/git-agent-scope'
import { eventsCommand as runEvents, type EventsOptions } from '../ci/events'
import { detectExecutor, executorLines } from '../ci/executor'
import { definitionsStatus, generateCiDefinitions, type GenerateOptions } from '../ci/generate'
import { runGuide } from '../ci/guide'
import { runMachineAnalysis, type MachineAnalyzeOptions } from '../ci/machine/analyze-run'
import { runMachineCommit, type MachineCommitOptions } from '../ci/machine/commit'
import { runMachineJoin, TOKEN_OPTION_NAMES, type MachineJoinOptions } from '../ci/machine/join'
import { createSshRunner } from '../ci/machine/remote'
import { runMachineRemove, type MachineRemoveOptions } from '../ci/machine/remove'
import { runMachineVerify, type MachineVerifyOptions } from '../ci/machine/verify-run'
import { setCiNeeds, type NeedsSetOptions } from '../ci/needs-set'
import { readCiPlacement } from '../ci/placement'
import { prReadyGateSummary, resolvePrReadyGate } from '../ci/pr-ready-gate'
import { CiPlacementError, readProjectManifest } from '../ci/placement-record'
import { issueLines, placementJson, placementLines, resourcesJsonView, resourcesLines } from '../ci/placement-view'
import { setCiPolicy, type PolicySetDeps, type PolicySetOptions } from '../ci/policy-set'
import { contextOf, readPushRepository, readRepositoryFacts, readRequiredChecks, type RepositoryFacts } from '../ci/repo-context'
import { QUEUE_LIMIT_DEFAULT, QUEUE_LIMIT_MAX, QUEUE_LIMIT_MIN, readQueueLimit, type QueueLimitReading } from '../ci/queue-limit'
import { gitOutput, isQueueStage, QUEUE_STAGES, QueueError, queueDirFor, queueStatus, runQueued, systemQueueHost, type QueueDeps, type QueueStage } from '../ci/queue'
import { usageReportCommand, type UsageReportOptions } from '../ci/usage-run'

/**
 * `sf ci`: the CI commands of the project. `sf ci queue` (#1330) keeps the full test runs of delegated agents within the limit
 * of the clone (`modules.harness.tests.maxConcurrentFullRuns`, default 1). `sf ci placement`, `sf ci policy set` and `sf ci resources list`
 * (#1415) say where each kind of work runs (`ci` of `.saasfoundry.json`), and change it only on the developer's validation. `sf ci generate`
 * (#1419) writes the GitHub workflow that the placement gives. #1425 adds `sf ci guide`, the flow a coding agent follows in conversation (it reads nothing: `0`, or `1` for a step
 * it does not have), `sf ci policy set-needs`, which records what a kind needs and whether GitHub keeps the secrets on the terms of `policy set` (`2` for needs nobody
 * validated or a `ci` block that does not hold, `1` for a value that does not hold), and `sf ci executor`, which says whether an executor with an interface is present.
 * This file is a thin registry: the logic lives in `src/ci/` (`queue.ts` and `queue-limit.ts`; `placement.ts`, `resources.ts`, `policy-set.ts`, `needs-set.ts`; `guide.ts`,
 * `executor.ts`; `generate.ts`, `definitions.ts`, `workflow-plan.ts`, `workflow-render.ts`, `machine-tools.ts`).
 *
 * Exit codes (.claude/docs/exit-codes.md): the child's code passes through `queue run`; `75` when no slot came in time or was free
 * under `--no-wait`; `1` for a queue or a placement that cannot be used (no Git checkout, no manifest, an unwritable directory, a bad
 * argument, a change that came in between a preview and its write); `2` when `sf ci policy set` says no on purpose (a resource that is not
 * declared, a mode that is not `fixed`, no validation, a kind that the hard constraints leave no resource, #1416) or when `sf ci generate`
 * refuses because the placement does not hold (#1419). `sf ci machine analyze` and `sf ci machine commit` (#1420) follow the same convention: `2` when
 * the command says no on purpose (no consent to the analysis, a machine nobody validated, a `ci` block that does not hold, a machine that looks like
 * shared hosting before the developer says its terms allow CI), `1` when it cannot be used as given (a label, an alias, a flag or a store that does not
 * hold, a machine that could not be analysed, a write that failed or a block that changed since the preview), `0` for a report, a preview, a "no" at the
 * prompt and a machine already recorded as shown. `sf ci machine join` (#1420) follows it too: `2` for a machine with no recorded commitment, a runner of a repository
 * that is public or whose visibility could not be read, a Mac or a Windows machine as a runner (#1423), and a join nobody validated. `sf ci machine verify` (#1423) follows it
 * as well: `2` when the limits are not in effect or no consent was given, `1` when the machine could not be read. The logic is in `src/ci/machine/` (`analyze-run.ts`, `commit.ts`,
 * `join.ts`, `verify-run.ts`, `store.ts`). `sf ci events` (#1423) tells what an executor recorded in its journal, and only reads: `0` for any reading (a journal that is not there
 * included, which is a degradation and never an error), `1` for a machine the project does not declare, a `--since` or a `--limit` that does not hold, and no checkout or manifest.
 * `sf ci machine remove` (#1421) follows the same convention: `2` for a machine nobody recorded, a `ci` block that does not hold, a kind of work that would have nowhere to run (named before
 * anything is asked), a `--move` that the constraints refuse, and a removal nobody validated; `1` for a label or an option that does not hold, a block that changed since the preview, and a
 * write that failed; `0` for a preview, a "no" at the prompt and a removal. The logic is in `src/ci/machine/remove.ts` and `remove-plan.ts`.
 */

export interface QueueRunCliOptions {
  ticket?: string
  stage?: string
  /** Commander: a number of minutes for `--wait <minutes>`, `false` for `--no-wait`, `true` when neither is given. */
  wait?: string | boolean
  reuse?: boolean
}

const LIMIT_HELP = `a whole number from ${QUEUE_LIMIT_MIN} to ${QUEUE_LIMIT_MAX}, or default`

async function checkoutRoot(): Promise<string> {
  const root = await resolveGitRoot(process.cwd())
  if (!root) throw new QueueError('this is not a Git checkout.', 1, 'Run it from a checkout of the project.')
  return root
}

/** The limit the checkout records, read without ever throwing: a manifest that is not there or not readable means the default. */
async function limitOf(root: string): Promise<QueueLimitReading> {
  let manifest: unknown
  try {
    manifest = JSON.parse(await readFile(join(root, '.saasfoundry.json'), 'utf8'))
  } catch {
    manifest = undefined
  }
  return readQueueLimit(manifest)
}

async function queueDeps(root: string, out: (text: string) => void = (text) => console.log(text)): Promise<QueueDeps> {
  const reading = await limitOf(root)
  for (const issue of reading.issues) console.error(chalk.yellow(`sf ci queue: ${issue.issue} ${issue.remediation}`))
  return {
    host: systemQueueHost(),
    dir: await queueDirFor(root),
    limit: reading.limit,
    env: process.env,
    git: gitOutput,
    out,
    err: (text) => console.error(text)
  }
}

function parseWait(value: string | boolean | undefined): number | undefined {
  if (value === undefined || value === true) return undefined
  if (value === false) return 0
  if (!/^\d+$/.test(value)) throw new QueueError(`--wait takes a whole number of minutes, not ${value}.`, 1)
  return Number(value)
}

/** `sf ci queue run [options] -- <command...>`: wait for a slot, run the command, release the slot, exit with its code. */
export async function queueRunCommand(command: string[], options: QueueRunCliOptions = {}): Promise<void> {
  const root = await checkoutRoot()
  if (options.stage !== undefined && !isQueueStage(options.stage)) throw new QueueError(`--stage is ${QUEUE_STAGES.join(' or ')}, not ${options.stage}.`, 1)
  const stage: QueueStage | undefined = options.stage === undefined ? undefined : (options.stage as QueueStage)
  const deps = await queueDeps(root)
  const waitMinutes = parseWait(options.wait)
  process.exitCode = await runQueued(
    {
      root,
      command,
      ...(options.ticket ? { ticket: options.ticket } : {}),
      ...(stage ? { stage } : {}),
      ...(waitMinutes !== undefined ? { waitMinutes } : {}),
      noWait: options.wait === false,
      noReuse: options.reuse === false
    },
    deps
  )
}

/** `sf ci queue status [--json]`: the limit and where it comes from, the holders, the line, and the last green runs. */
export async function queueStatusCommand(options: { json?: boolean } = {}): Promise<void> {
  const root = await checkoutRoot()
  const reading = await limitOf(root)
  const view = await queueStatus(await queueDirFor(root), systemQueueHost(), reading.limit, reading.source, reading.issues)
  if (options.json) {
    console.log(JSON.stringify({ queueVersion: 1, ...view }, null, 2))
    return
  }
  const origin = reading.source === 'manifest' ? 'recorded in .saasfoundry.json' : `the default, nothing is recorded in .saasfoundry.json`
  console.log(`Full runs at once in this clone: ${view.limit} (${origin}).`)
  for (const issue of view.issues) console.log(chalk.yellow(`  ${issue.issue} ${issue.remediation}`))
  const now = Date.now()
  console.log(view.holders.length === 0 ? 'Holders: none.' : 'Holders:')
  for (const holder of view.holders)
    console.log(
      `  ${holder.ticket ? `#${holder.ticket}` : holder.worktree} (${holder.stage}, since ${Math.max(0, Math.round((now - Date.parse(holder.startedAt)) / 60_000))} min): ${holder.command.join(' ')}`
    )
  if (view.waiters.length > 0) console.log('Line:')
  for (const waiter of view.waiters) console.log(`  ${waiter.position}. ${waiter.ticket ? `#${waiter.ticket}` : waiter.worktree} (${waiter.stage})`)
  if (view.recentGreen.length > 0) console.log('Last green runs (reused on the same clean tree):')
  for (const run of view.recentGreen) console.log(`  ${run.head.slice(0, 12)} ${run.finishedAt}: ${run.command.join(' ')}`)
}

/** `sf ci queue limit <n|default>`: record the limit in `modules.harness.tests.maxConcurrentFullRuns`. `default` removes it. */
export async function queueLimitCommand(value: string): Promise<void> {
  const root = await checkoutRoot()
  let limit: number | undefined
  if (value !== 'default') {
    if (!/^\d+$/.test(value) || !Number.isInteger(Number(value)) || Number(value) < QUEUE_LIMIT_MIN || Number(value) > QUEUE_LIMIT_MAX)
      throw new QueueError(`the limit is ${LIMIT_HELP}, not ${value}.`, 1)
    limit = Number(value)
  }
  const record = await recordQueueLimit({ targetPath: root, limit })
  const shown = limit ?? QUEUE_LIMIT_DEFAULT
  console.log(
    record.changed ? `Recorded in .saasfoundry.json: ${shown} full run(s) at once in this clone.` : `Already recorded: ${shown} full run(s) at once in this clone; .saasfoundry.json is unchanged.`
  )
}

/** Run a `sf ci` command, printing its failure with the remediation and exiting with the failure's code. `prefix` names the command in the message. */
export async function runCiCli(prefix: string, task: () => Promise<void>): Promise<void> {
  try {
    await task()
  } catch (error) {
    if (error instanceof QueueError || error instanceof CiPlacementError) {
      console.error(chalk.red(`${prefix}: ${error.message}`))
      if (error.remediation) console.error(error.remediation)
      process.exitCode = error.exitCode
      return
    }
    throw error
  }
}

/** Run a queue command, printing its failure with the remediation and exiting with the failure's code. */
export const runQueueCli = (task: () => Promise<void>): Promise<void> => runCiCli('sf ci queue', task)

/** `sf ci placement [--json]`: for each kind of work, the resource it runs on and why. Reads only; a block that does not hold is shown with its issues, never refused. */
export async function placementCommand(options: { json?: boolean } = {}): Promise<void> {
  const root = await checkoutRoot()
  const manifest = await readProjectManifest(root)
  // the hard constraints read the visibility of the repository from GitHub and the platform of this computer; neither is ever an error (#1416)
  const facts = await readRepositoryFacts({ cwd: root })
  const reading = readCiPlacement(manifest, { context: contextOf(facts) })
  const gate = resolvePrReadyGate(root, manifest, reading)
  if (options.json) {
    console.log(JSON.stringify(placementJson(reading, facts, gate), null, 2))
    return
  }
  console.log(placementLines(reading, prReadyGateSummary(gate), facts).join('\n'))
  if (reading.issues.length > 0) console.log(chalk.yellow(issueLines(reading.issues).join('\n')))
}

/** `sf ci resources list [--json]`: GitHub, this computer and the machines the project lends. Reads only. */
export async function resourcesListCommand(options: { json?: boolean } = {}): Promise<void> {
  const root = await checkoutRoot()
  const reading = readCiPlacement(await readProjectManifest(root))
  if (options.json) {
    console.log(JSON.stringify(resourcesJsonView(reading.resources), null, 2))
    return
  }
  console.log(resourcesLines(reading.resources).join('\n'))
  if (reading.resources.issues.length > 0) console.log(chalk.yellow(issueLines(reading.resources.issues).join('\n')))
}

/** What `sf ci policy set` and `sf ci policy set-needs` are given: the terminal, what GitHub says of the repository, and what follows the placement. */
function policyDeps(root: string): PolicySetDeps {
  // GitHub is asked once: the placement is previewed with what it answers, and the definitions are compared with the same facts
  let facts: Promise<RepositoryFacts> | undefined
  const readFacts = () => (facts ??= readRepositoryFacts({ cwd: root }))
  return {
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    confirm: async (message) => (await inquirer.prompt([{ type: 'confirm', name: 'accepted', message, default: false }])).accepted === true,
    out: (text) => console.log(text),
    err: (text) => console.error(text),
    readFacts,
    // the instructions an agent reads follow the placement through `sf agents refresh` (#1418): the manifest holds the placement by now, so read it again
    staleInstructions: async () => (await renderCiRulesDocuments(root, await readProjectManifest(root))).documents.filter((document) => document.stale).map((document) => document.path),
    // the policy is written by then: a definition that cannot be compared is not worth failing the command for
    definitions: () => definitionsStatus({ root }, { readFacts }).catch(() => undefined)
  }
}

/** `sf ci policy set fixed <resource>`: preview the placement, then record it when the developer validated it (`--yes`, or the prompt). */
export async function policySetCommand(mode: string, resource: string | undefined, options: PolicySetOptions = {}): Promise<void> {
  const root = await checkoutRoot()
  await setCiPolicy({ root, mode, resource, options }, policyDeps(root))
}

/** `sf ci policy set-needs [kind]`: record what a kind needs and whether GitHub keeps the secrets, on the same terms as `policy set` (#1425). */
export async function policySetNeedsCommand(kind: string | undefined, options: NeedsSetOptions = {}): Promise<void> {
  const root = await checkoutRoot()
  await setCiNeeds({ root, kind, options }, policyDeps(root))
}

/** `sf ci generate [--dry-run] [--json]`: write the CI definitions the placement gives (the GitHub workflow), or show what would change. */
export async function generateCommand(options: GenerateOptions = {}): Promise<void> {
  const root = await checkoutRoot()
  await generateCiDefinitions(
    { root, options },
    { out: (text) => console.log(text), readFacts: () => readRepositoryFacts({ cwd: root }), readRequiredChecks: (branches) => readRequiredChecks({ cwd: root, branches }) }
  )
}

/** `sf ci report [--month [YYYY-MM]] [--json]`: the hours each machine ran in a month, and what an executor measured (#1424). Reads only. */
export async function reportCommand(options: UsageReportOptions = {}): Promise<void> {
  await usageReportCommand(await checkoutRoot(), options)
}

/** `sf ci executor [--json]`: whether an executor with an interface is present (#1425). Nothing in the CI depends on it, and it changes nothing. */
export async function executorCommand(options: { json?: boolean } = {}): Promise<void> {
  const presence = await detectExecutor({ root: await checkoutRoot() })
  console.log(options.json ? JSON.stringify(presence, null, 2) : executorLines(presence).join('\n'))
}

/**
 * `sf ci events [--machine <label>] [--since <date>] [--limit <n>] [--json]`: what an executor recorded about the machines you lend, one event at a time, and what was
 * done and what is left to do (#1423). Reads the journal of this clone and the manifest, never the network, and writes nothing.
 */
export async function eventsCommand(options: EventsOptions = {}): Promise<void> {
  await runEvents(await checkoutRoot(), options)
}

const isInteractive = (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY)
const confirmWith = async (message: string): Promise<boolean> => (await inquirer.prompt([{ type: 'confirm', name: 'accepted', message, default: false }])).accepted === true

/**
 * `sf ci machine analyze <label>`: with your consent, read a machine you lend over SSH (read-only), print what it found and keep the alias and a summary
 * in this clone. The transport is built after the consent and not before; the alias is never printed (#1420).
 */
export async function machineAnalyzeCommand(label: string, options: MachineAnalyzeOptions = {}): Promise<void> {
  const root = await checkoutRoot()
  await runMachineAnalysis({ root, label, options }, { interactive: isInteractive(), confirm: confirmWith, out: (text) => console.log(text), runner: (alias) => createSshRunner(alias) })
}

/** `sf ci machine commit <label>`: show what you commit of a machine, and record it in `ci.resources.machines` only after you validate it (#1420). */
export async function machineCommitCommand(label: string, options: MachineCommitOptions = {}): Promise<void> {
  const root = await checkoutRoot()
  await runMachineCommit({ root, label, options }, { interactive: isInteractive(), confirm: confirmWith, out: (text) => console.log(text) })
}

/**
 * `sf ci machine remove <label>`: take a machine you lend out of `ci.resources.machines`, with what names it, after showing where each kind of work runs without it and
 * naming the kinds that would have nowhere to run; writes only after you validate it, and runs nothing on the machine or on GitHub (#1421).
 */
export async function machineRemoveCommand(label: string, options: MachineRemoveOptions = {}): Promise<void> {
  const root = await checkoutRoot()
  await runMachineRemove(
    { root, label, options },
    {
      interactive: isInteractive(),
      confirm: confirmWith,
      out: (text) => console.log(text),
      // the remote is read locally, to name the service of a runner in the steps that remove it; nothing is asked of GitHub
      readRepository: () => readPushRepository(root)
    }
  )
}

/**
 * `sf ci machine join <label> --as runner|executor`: render the kit that registers a machine you lend as a GitHub self-hosted runner (the developer runs it on the
 * machine; this command runs nothing there and never sees a token), or record that an executor drives it; records `via` only after you validate it (#1420).
 */
export async function machineJoinCommand(label: string, options: MachineJoinOptions = {}): Promise<void> {
  const root = await checkoutRoot()
  await runMachineJoin(
    { root, label, options },
    {
      interactive: isInteractive(),
      confirm: confirmWith,
      out: (text) => console.log(text),
      // the push remote is read once (`readRepository`) and the visibility is asked of that same repository, which is the one the kit registers the runner with
      readFacts: (repository) => readRepositoryFacts({ cwd: root, repository }),
      readRepository: () => readPushRepository(root)
    }
  )
}

/**
 * `sf ci machine verify <label>`: with your consent, read the service of the runner of a machine you lend over SSH (read-only) and say whether the limits of its
 * commitment are in effect, or the exact difference. It keeps nothing in this clone and writes nothing; the transport is built after the consent (#1423).
 */
export async function machineVerifyCommand(label: string, options: MachineVerifyOptions = {}): Promise<void> {
  const root = await checkoutRoot()
  await runMachineVerify(
    { root, label, options },
    {
      interactive: isInteractive(),
      confirm: confirmWith,
      out: (text) => console.log(text),
      // the service of a runner is named after the push remote: it is read once, locally, before anything is contacted
      readRepository: () => readPushRepository(root),
      runner: (alias) => createSshRunner(alias)
    }
  )
}

/** `sf ci guide [step] [--json]`: the flow an agent follows in conversation, from no CI to a running one (#1425). Reads nothing, needs no checkout. */
export async function guideCommand(step: string | undefined, options: { json?: boolean } = {}): Promise<void> {
  runGuide(step, options, (text) => console.log(text))
}

/** What a repeatable option collects: the values given, in order. */
const collect = (value: string, previous: string[] = []): string[] => [...previous, value]

/** Register `sf ci` and its verbs. */
export function registerCiCommands(ci: Command): Command {
  ci.command('guide')
    .description('The guide a coding agent follows in conversation to set up and operate the CI: every step, its command and preview, and what to ask you')
    .argument('[step]', 'one step: state, choose, lend, policy, read, workflow, held, report or remove')
    .allowExcessArguments(false)
    .option('--json', 'Output the versioned guide')
    .action((step: string | undefined, options: { json?: boolean }) => runCiCli('sf ci guide', () => guideCommand(step, options)))
  ci.command('placement')
    .description('Show where each kind of work runs (agent tests, pull-request-ready check, nightly suites, release builds), and why')
    .option('--json', 'Output the versioned placement')
    .action((options: { json?: boolean }) => runCiCli('sf ci placement', () => placementCommand(options)))
  const policy = ci.command('policy').description('Choose where the CI runs (written to .saasfoundry.json, after you validate it)')
  policy
    .command('set')
    .description('Put every kind of work on one resource: shows the resulting placement, and writes it only after you validate it')
    .argument('<mode>', 'fixed (auto comes with a later release)')
    .argument('[resource]', 'github, local, or the label of a machine declared in ci.resources.machines')
    .option('--yes', "Validate the placement shown, and write it (an agent passes it only on the developer's answer)")
    .option('--dry-run', 'Show the placement and write nothing')
    .option('--json', 'Output the versioned preview and result')
    .action((mode: string, resource: string | undefined, options: PolicySetOptions) => runCiCli('sf ci policy set', () => policySetCommand(mode, resource, options)))
  policy
    .command('set-needs')
    .description('Record what a kind of work needs (secrets, a platform) and whether GitHub keeps the secrets: shows where each kind then runs, and writes only after you validate it')
    .argument('[kind]', 'agentTests, prReady, nightly or release')
    .allowExcessArguments(false)
    .option('--secrets', 'the kind uses secrets (signing certificates, keys), which go only where they may')
    .option('--no-secrets', 'the kind uses none (recorded too, so that it is known the question was asked)')
    .option('--platform <platform>', 'linux, macos, windows, or any to take the platform need away')
    .option('--github-trusted', 'the secrets of the jobs are kept in GitHub, so a job that uses them may run there')
    .option('--no-github-trusted', 'they are not kept in GitHub')
    .option('--yes', "Validate the needs shown, and write them (an agent passes it only on the developer's answer)")
    .option('--dry-run', 'Show the needs and where each kind then runs, and write nothing')
    .option('--json', 'Output the versioned preview and result')
    .action((kind: string | undefined, options: NeedsSetOptions) => runCiCli('sf ci policy set-needs', () => policySetNeedsCommand(kind, options)))
  ci.command('generate')
    .description('Write the CI definitions the placement gives: the GitHub workflow carries only the validation placed on GitHub (a workflow you edited is never overwritten)')
    .option('--dry-run', 'Show what would change and write nothing')
    .option('--json', 'Output the versioned report')
    .action((options: GenerateOptions) => runCiCli('sf ci generate', () => generateCommand(options)))
  const resources = ci.command('resources').description('The resources the CI can run on (GitHub, this computer, the machines you lend)')
  resources
    .command('list')
    .description('List the declared resources: GitHub, this computer and the machines, with what each commits')
    .option('--json', 'Output the versioned list')
    .action((options: { json?: boolean }) => runCiCli('sf ci resources list', () => resourcesListCommand(options)))
  const machine = ci
    .command('machine')
    .description('Onboard a machine you lend to the CI: analyse it (read-only, with your consent), record what you commit, join it, verify the limits of its runner, and remove it again')
  machine
    .command('analyze')
    .description(
      'Read a machine over SSH, read-only and only with your consent: what runs, its usual load and what is free; prints a report and proposes a commitment. Records nothing in the manifest'
    )
    .argument('<label>', 'the label of the machine (a name, never an address)')
    // nothing after the label is read as anything else: a word that nobody asked for is a mistake to refuse, not a flag that was not seen (`-- --dry-run`)
    .allowExcessArguments(false)
    .option('--ssh <alias>', 'the SSH alias of the machine, as your SSH configuration names it (kept in this clone only; asked once, then remembered)')
    .option('--window <minutes>', 'how long to read the load, in whole minutes from 1 to 60 (default 10)')
    .option('--yes', "Give your consent to the commands shown (an agent passes it only on the developer's answer)")
    .option('--dry-run', 'Show the commands that would run and connect to nothing')
    .option('--json', 'Output the versioned report (never prompts: without --yes it shows the commands and refuses)')
    .action((label: string, options: MachineAnalyzeOptions) => runCiCli('sf ci machine analyze', () => machineAnalyzeCommand(label, options)))
  machine
    .command('commit')
    .description('Record what you commit of a machine under its label in ci.resources.machines: shows the change first, and writes only after you validate it')
    .argument('<label>', 'the label of the machine (a name, never an address)')
    // nothing after the label is read as anything else: a word that nobody asked for is a mistake to refuse, not a flag that was not seen (`-- --dry-run`)
    .allowExcessArguments(false)
    .option('--from-analysis', 'start from the platform and the commitment the last analysis of this machine proposed (your flags win, key by key)')
    .option('--platform <platform>', 'linux, macos or windows (needed for a machine that was not analysed)')
    .option('--arch <arch>', 'x64 or arm64')
    .option('--trusted', 'secrets (signing certificates, keys) may go to this machine')
    .option('--not-trusted', 'secrets may not go to this machine (the default for a new one)')
    .option('--max-cores <n>', 'the most cores the CI may use, a whole number')
    .option('--max-memory-gb <n>', 'the most memory the CI may use, in GB')
    .option('--max-disk-gb <n>', 'the most disk the CI may use, in GB')
    .option('--window <window>', 'a window the machine is lent in, as "mon-fri 20:00-07:00" (repeat it; replaces the ones recorded)', collect)
    .option('--timezone <zone>', 'the IANA time zone the windows are read in, such as Europe/Paris')
    .option('--low-priority', 'run the jobs at low priority')
    .option('--no-low-priority', 'run the jobs at normal priority')
    .option('--max-load-per-core <n>', 'no job starts above this one-minute load average per core')
    .option('--protect <site>', 'a site the machine serves that the CI must not slow down, as blog:800 (label and response time in ms; repeat it)', collect)
    .option(
      '--when-busy <how>',
      'what an executor does with a job when the machine is over a commitment: wait (the default) or next (the next resource the constraints accept for its kind); a runner has none'
    )
    .option('--site-url <site=address>', 'the address of a protected site, as blog=<address>: kept in this clone only, never in the manifest (repeat it)', collect)
    .option('--terms-allow-ci', 'for a machine that looks like shared hosting: you checked that the terms of its host allow CI jobs (not recorded)')
    .option(
      '--clear <key>',
      'remove a recorded value, shown in the change (max-cores, max-memory-gb, max-disk-gb, max-load-per-core, timezone, windows, protect, when-busy or low-priority; repeat it); a value not given is kept, never dropped',
      collect
    )
    .option('--yes', "Validate the machine shown, and write it (an agent passes it only on the developer's answer)")
    .option('--dry-run', 'Show the machine and what changes, and write nothing')
    .option('--json', 'Output the versioned preview and result')
    .action((label: string, options: MachineCommitOptions) => runCiCli('sf ci machine commit', () => machineCommitCommand(label, options)))
  const join = machine
    .command('join')
    .description(
      'Join a machine you commit to the CI: as a GitHub self-hosted runner (prints a kit that you run on the machine; nothing is run here) or as a machine an executor drives; records how only after you validate it'
    )
    .argument('<label>', 'the label of the machine, as recorded by sf ci machine commit (a name, never an address)')
    // a word that nobody asked for is a mistake to refuse, never one to read: the usual parser says an unknown option back, value included, and a registration
    // token is never to be said back, so an option nobody declared is an operand here, and an operand beyond the label is refused by its count
    .allowUnknownOption()
    .allowExcessArguments(false)
    .option('--as <how>', 'runner (register the machine as a self-hosted runner of this repository: a private repository only) or executor (an executor drives it over SSH)')
    .option('--yes', "Validate the change shown, and record it (an agent passes it only on the developer's answer)")
    .option('--dry-run', 'Show the change and the kit, and write nothing')
    .option('--json', 'Output the versioned preview and result (never prompts: without --yes it shows the change and refuses)')
  // never an option of the command: declared only so that a registration token passed with one is refused without being said back
  for (const name of TOKEN_OPTION_NAMES) join.addOption(new Option(`${name} [value]`).hideHelp())
  join.addHelpText(
    'after',
    '\nA registration token is never an argument of this command: the kit reads it from SF_RUNNER_TOKEN, in the shell of the machine where you run the kit.\nA runner is refused for a public repository, and for one whose visibility could not be read, and for a Mac or a Windows machine, whose cores and memory cannot be held: those join through an executor.\nThe limits of the commitment are applied to a Linux runner by a second script, which you read and run with sudo on the machine; sf ci machine verify says whether they are in effect.'
  )
  join.action((label: string, options: MachineJoinOptions) => runCiCli('sf ci machine join', () => machineJoinCommand(label, options)))
  machine
    .command('verify')
    .description(
      'Read the service of the runner of a machine over SSH, read-only and only with your consent, and say whether the limits of its commitment are in effect (CPU, memory, tasks, priority), or the exact difference. Writes and keeps nothing'
    )
    .argument('<label>', 'the label of the machine, as recorded by sf ci machine commit (a name, never an address)')
    // nothing after the label is read as anything else: a word that nobody asked for is a mistake to refuse, not a flag that was not seen (`-- --dry-run`)
    .allowExcessArguments(false)
    .option('--ssh <alias>', 'the SSH alias of the machine, as your SSH configuration names it (or the one sf ci machine analyze kept in this clone); it is not kept by this command')
    .option('--yes', "Give your consent to the commands shown (an agent passes it only on the developer's answer)")
    .option('--dry-run', 'Show the commands that would run and connect to nothing')
    .option('--json', 'Output the versioned report (never prompts: without --yes it shows the commands and refuses)')
    .action((label: string, options: MachineVerifyOptions) => runCiCli('sf ci machine verify', () => machineVerifyCommand(label, options)))
  machine
    .command('remove')
    .description(
      'Remove a machine you lend from ci.resources.machines, with what names it: shows where each kind of work runs without it, names the kinds that would have nowhere to run, and writes only after you validate it. Runs nothing on the machine or on GitHub'
    )
    .argument('<label>', 'the label of the machine, as recorded by sf ci machine commit (a name, never an address)')
    // nothing after the label is read as anything else: a word that nobody asked for is a mistake to refuse, not a flag that was not seen (`-- --dry-run`)
    .allowExcessArguments(false)
    .option(
      '--move <kind=resource>',
      'where a kind of work that ran on the machine goes, as nightly=github (repeat it); the constraints must accept it. --yes never places a kind that has nowhere to run',
      collect
    )
    .option('--yes', "Validate the removal shown, and write it (an agent passes it only on the developer's answer)")
    .option('--dry-run', 'Show the removal and write nothing')
    .option('--json', 'Output the versioned preview and result (never prompts: without --yes it shows the removal and refuses)')
    .action((label: string, options: MachineRemoveOptions) => runCiCli('sf ci machine remove', () => machineRemoveCommand(label, options)))
  ci.command('report')
    .description('Report the hours of CI each machine you lend ran in a month, from the forge, and what an executor measured')
    .option('--month [month]', 'the month as YYYY-MM, UTC (the current month, to date, without a value)')
    .option('--json', 'Output the versioned report')
    .action((options: UsageReportOptions) => runCiCli('sf ci report', () => reportCommand(options)))
  ci.command('events')
    .description(
      'Tell what an executor recorded about the machines you lend (breaches, suspensions, protected-site incidents), what it did and what is left to do; reads the journal of this clone, never the network'
    )
    .allowExcessArguments(false)
    .option('--machine <label>', 'only the events of this machine (a label declared in ci.resources.machines)')
    .option('--since <date>', 'only the events from this day (UTC, as 2026-12-01) or instant (as 2026-12-01T08:00:00Z)')
    .option('--limit <n>', 'the most recent events shown, a whole number from 1 to 500 (default 20)')
    .option('--json', 'Output the versioned events')
    .action((options: EventsOptions) => runCiCli('sf ci events', () => eventsCommand(options)))
  ci.command('executor')
    .description('Say whether an executor with an interface (MoltenTerm) is present, so that a session can point to it. Nothing in the CI depends on it')
    .option('--json', 'Output the versioned answer')
    .action((options: { json?: boolean }) => runCiCli('sf ci executor', () => executorCommand(options)))
  const queue = ci.command('queue').description('Keep the full test runs of delegated agents within the limit of the clone (#1330)')
  queue
    .command('run')
    .description('Wait for a slot, run the command (no shell: give its arguments after --), release the slot and exit with its code')
    .argument('[command...]', 'the command and its arguments, after --')
    .option('--ticket <n>', 'the ticket the run is for (shown to the runs waiting behind it)')
    .option('--stage <stage>', `${QUEUE_STAGES.join(' or ')}: the heavy local validation goes before the suites (inferred when absent)`)
    .option('--wait <minutes>', 'give up after this many minutes in line (default 180), exit 75')
    .option('--no-wait', 'one attempt: exit 75 with the place kept for 5 minutes when no slot is free')
    .option('--no-reuse', 'run even when a green run of the same command on the same clean tree is recorded')
    .action((command: string[], options: QueueRunCliOptions) => runQueueCli(() => queueRunCommand(command, options)))
  queue
    .command('status')
    .description('Show the limit and where it comes from, the holders, the line and the last green runs')
    .option('--json', 'Output the versioned state')
    .action((options: { json?: boolean }) => runQueueCli(() => queueStatusCommand(options)))
  queue
    .command('limit')
    .description(`Record how many full runs may go at once in this clone (${LIMIT_HELP}); written to .saasfoundry.json`)
    .argument('<value>', LIMIT_HELP)
    .action((value: string) => runQueueCli(() => queueLimitCommand(value)))
  return ci
}
