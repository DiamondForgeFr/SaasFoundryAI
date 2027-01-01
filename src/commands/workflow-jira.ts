import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'

import chalk from 'chalk'

import { isProjectKey, promptApplyMapping, promptJiraChoice, promptJiraProjectKey, promptKeepMapping } from '../prompts/jira-mapping.prompts'
import { workflowStatusNames } from '../status/render'
import type { SaaSFoundryManifest, WorkflowConfig } from '../types'
import { runJiraAdapter, type JiraAdapterRun, type JiraCandidate } from '../utils/jira-adapter-run'
import { isAppBesideRoot, TicketKeyRefusal } from '../workflow/apply-ticket-key'
import { declaredIssueType } from '../workflow/issue-types'
import { isJiraLabel, readJiraMapping, shownPurpose } from '../workflow/jira-mapping'
import { mappingOf, unanswered, walkMapping, type JiraAnswer, type JiraMappingBlock, type JiraProject, type JiraQuestion, type WalkInput } from '../workflow/jira-proposal'
import { jiraKeyFromUrl } from '../workflow/jira-url'
import { readTicketKey, type TicketKeyStyle } from '../workflow/ticket-key'
import { askInterruptible } from './update.issue-types'

/**
 * `sf workflow use` on a Jira project (#1577): collects the project key and the mapping, then has `jira-cli.sh verify` judge them on a candidate manifest.
 * Nothing in the project is written here, whatever happens: the caller writes, once, what this returns.
 *
 * Every id comes from a person or from the manifest. On a terminal each question has an answer; without one, the proposal is printed and the command ends
 * with 2. The site, the email and the token are the adapter's to find: this file asks, reads and prints none of them.
 */

export interface JiraUseOptions {
  projectKey?: string
  /** A file that holds the `workflow.jira` block. */
  mapping?: string
  /** Creates the project instead of mapping one that exists (#1581, `workflow-jira-create.ts`). */
  create?: boolean
  /** The name of the project to create. */
  projectName?: string
  /** The label of the setup account, which administers Jira. */
  account?: string
  /** Shows the creation, and starts none. */
  dryRun?: boolean
}

export interface JiraSetup {
  key: TicketKeyStyle
  jira: JiraMappingBlock
  /** Set when this command has just created the project. */
  created?: {
    /** Runs the write of the project, which calls its argument once the manifest names the Jira project. If it fails or is cut, says what is in Jira; else checks it. */
    record: (write: (recorded: () => void) => Promise<boolean>) => Promise<void>
  }
  /** Refuses a manifest that is not the one Jira was checked for: it changed during the command. Called on the block about to be written. */
  assertVerified: (manifest: SaaSFoundryManifest) => void
}

export interface SetUpInput {
  root: string
  manifest: SaaSFoundryManifest
  templateName: string
  options: JiraUseOptions
  /** `--pr-listener` was given: the commands printed to run next keep it. */
  prListener?: boolean
  /** The workflow block the command writes with this mapping. */
  workflowWith: (jira: JiraMappingBlock | undefined) => WorkflowConfig
  /** Throws when the project would refuse this key, or cannot be written. It writes nothing. */
  rehearse: (key: TicketKeyStyle) => Promise<void>
}

/** Ends the setup: what to say, and the exit code. */
export class SetupStop extends Error {
  constructor(
    readonly exitCode: 1 | 2,
    readonly lines: string[],
    /** The last line: what the command left. */
    readonly left = NOTHING_WRITTEN
  ) {
    super(lines[0])
  }
}

export const NOTHING_WRITTEN = 'Nothing was written.'
/** For an end that has just spoken of a project in Jira: "nothing" alone could be read as nothing in Jira. */
export const NOTHING_IN_FOLDER = 'Nothing was written in the folder on this computer (.saasfoundry.json and the skills).'
export const interruptible = <T>(ask: () => Promise<T>): Promise<T> => askInterruptible(ask, sayInterrupted)
const sayInterrupted = (): void => console.error(chalk.yellow(`\n⚠️  Interrupted. ${NOTHING_WRITTEN}`))

/** Prints why the setup stopped, and sets `process.exitCode` (.claude/docs/exit-codes.md). */
export function reportStop({ lines: [first, ...rest], left, exitCode }: SetupStop): void {
  console.error(chalk.red(`\n❌ ${first}`))
  for (const line of rest) console.error(`   ${line}`)
  console.error(chalk.gray(`   ${left}\n`))
  process.exitCode = exitCode
}

export async function refuseInApp(root: string, manifest: SaaSFoundryManifest): Promise<void> {
  if (await isAppBesideRoot(root, manifest)) {
    throw new SetupStop(2, ['This folder is one app of a multirepo project, and Jira is set up for the whole project.', 'Run the command in the project root, two folders up.'])
  }
}

/** The mapping of a project that exists, checked by Jira. */
export async function mapJiraProject({ root, manifest, templateName, options, prListener, workflowWith }: SetUpInput): Promise<JiraSetup> {
  const onTerminal = Boolean(process.stdin.isTTY)
  const projectKey = await projectKeyOf(manifest, options, onTerminal)
  const key = { style: 'key' as const, projectKey }
  const account = manifest.skillsAccounts
  const candidateWith = (jira: JiraMappingBlock | undefined): JiraCandidate => candidateOf(workflowWith(jira), key, account)
  const again = `sf workflow use ${templateName} --project-key ${projectKey} --mapping <file>${prListener ? ' --pr-listener' : ''}`

  const jira = options.mapping === undefined ? await collect() : await mappingFromFile(options.mapping)
  const candidate = candidateWith(jira)
  const read = readJiraMapping(candidate)
  if (!read.ok) throw new SetupStop(2, ['The Jira mapping does not hold.', ...read.faults.flatMap(({ issue, remediation }) => [`- ${issue}`, `  ${remediation}`])])

  console.log(chalk.blue(`\n🔎 Checking the mapping against the Jira project ${projectKey}. Nothing is written in Jira.\n`))
  const run = await runJiraAdapter(root, 'verify', candidate, sayInterrupted)
  const report = reportOf(run)
  for (const line of reportLines(report.checks)) console.log(line)
  if (run.code !== 0 || !report.ok) {
    const failed = report.checks.filter(({ status, reason }) => status === 'fail' && reason !== 'blocked').map(({ name }) => name)
    const keep = options.mapping === undefined ? [`The mapping, to put in a file:`, ...JSON.stringify(jira, null, 2).split('\n')] : []
    throw new SetupStop(2, [`The Jira project ${projectKey} cannot carry this workflow yet: ${failed.join(', ')}.`, 'Fix what is named above, in Jira or in the mapping, then run:', again, ...keep])
  }

  const named = namedAsInJira(jira, report.mapping?.statuses ?? [])
  return {
    key,
    jira: named,
    assertVerified: (written) => {
      const now = candidateOf(written.workflow!, key, written.skillsAccounts)
      if (!isDeepStrictEqual(plain(now), plain(candidateWith(named)))) throw new TicketKeyRefusal('.saasfoundry.json changed while the Jira project was being checked', 'Run the command again.')
    }
  }

  async function collect(): Promise<JiraMappingBlock> {
    const declared = readTicketKey(manifest)
    // The ids of another project say nothing of this one
    const sameProject = declared.ok && declared.key.style === 'key' && declared.key.projectKey === projectKey
    const current = sameProject ? manifest.workflow?.jira : undefined
    const names = namesOf(workflowWith(undefined), current)
    const carried = carriedMapping(current, names.statuses)
    if (!onTerminal && carried !== undefined && readJiraMapping(candidateWith(carried)).ok) return carried

    const project = await describe(root, candidateWith(undefined), projectKey)
    const walk = { project, ...names, current }
    return onTerminal ? askMapping(walk) : refuseWithProposal(await walkMapping({ ...walk, answer: ({ proposed }) => proposed }), project, again)
  }
}

/** The key of `--project-key`, else the one the manifest declares, else the answer. The value is not repeated when it is refused: it can be a URL. */
async function projectKeyOf(manifest: SaaSFoundryManifest, { projectKey }: JiraUseOptions, onTerminal: boolean): Promise<string> {
  const form = 'A key is two characters or more: an uppercase letter, then uppercase letters, digits or _. PROJ for the tickets PROJ-1, PROJ-2.'
  if (projectKey !== undefined) {
    if (!isProjectKey(projectKey)) throw new SetupStop(2, ['--project-key: this is not a project key.', form])
    return projectKey
  }
  const declared = readTicketKey(manifest)
  if (declared.ok && declared.key.style === 'key') return declared.key.projectKey
  const { tool, projectUrl } = manifest.workflow ?? {}
  const fromUrl = tool === 'jira' && projectUrl ? jiraKeyFromUrl(projectUrl) : undefined
  if (onTerminal) return interruptible(() => promptJiraProjectKey(fromUrl))
  throw new SetupStop(2, [
    'This project has no Jira project key.',
    `Pass it with --project-key <KEY>.${fromUrl === undefined ? '' : ` The manifest names ${fromUrl} in the URL it still holds.`}`,
    form
  ])
}

/** The block of `--mapping`. Its content is in no message, whatever it is: the reader of the mapping names what is wrong in it. */
async function mappingFromFile(path: string): Promise<JiraMappingBlock> {
  const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    throw new SetupStop(2, [`--mapping: the file could not be read (${error.code ?? 'unknown error'}).`, 'Give the path of a file that holds the `workflow.jira` block.'])
  })
  try {
    return JSON.parse(text) as JiraMappingBlock
  } catch {
    throw new SetupStop(2, ['--mapping: the file is not valid JSON.', 'It holds the `workflow.jira` block: statuses, types and subtaskType.'])
  }
}

export function candidateOf(workflow: WorkflowConfig, ticketKey: TicketKeyStyle, accounts: SaaSFoundryManifest['skillsAccounts']): JiraCandidate {
  const { tool, statuses, issueTypes, jira } = workflow
  return { workflow: { tool, ticketKey, statuses, issueTypes, jira }, ...(accounts?.jira === undefined ? {} : { skillsAccounts: { jira: accounts.jira } }) }
}

/** As a file holds it: without the fields that are undefined. */
export const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The names to map: the statuses, the declared types, and the types mapped today that the workflow does not declare, which must not vanish in silence. With
 * them, what each type is for, as the workflow describes it.
 */
export function namesOf(workflow: WorkflowConfig, current: unknown): Required<Pick<WalkInput, 'statuses' | 'issueTypes' | 'purposeOf'>> {
  const declared = workflowStatusNames({ statuses: workflow.issueTypes } as WorkflowConfig)
  const mapped = isRecord(current) && isRecord(current.types) ? Object.keys(current.types) : []
  return {
    statuses: workflowStatusNames(workflow),
    issueTypes: [...declared, ...mapped.filter((name) => !declared.some((other) => other.toLowerCase() === name.toLowerCase()))],
    purposeOf: (type) => shownPurpose(declaredIssueType({ workflow }, type)?.description)
  }
}

/** The current mapping without the statuses the new workflow no longer has. */
function carriedMapping(current: JiraMappingBlock | undefined, statuses: string[]): JiraMappingBlock | undefined {
  if (!isRecord(current) || !isRecord(current.statuses)) return current
  const kept = Object.entries(current.statuses).filter(([name]) => statuses.some((status) => status.toLowerCase() === name.toLowerCase()))
  return { ...current, statuses: Object.fromEntries(kept) }
}

/** What the project holds. The adapter says why it could not be read, and where it looks for the credentials. */
export async function describe(root: string, candidate: JiraCandidate, projectKey: string, onInterrupt = sayInterrupted): Promise<JiraProject> {
  console.error(chalk.gray(`Reading the issue types and statuses of the Jira project ${projectKey}…`))
  const run = await runJiraAdapter(root, 'describe', candidate, onInterrupt)
  if (run.code !== 0) throw new SetupStop(run.code, [`The Jira project ${projectKey} could not be read.`, ...run.message.split('\n')])
  const project = parsed(run) as (JiraProject & { describeVersion?: number }) | undefined
  if (project?.describeVersion !== 1) throw unreadable('describe')
  if (project.archived) throw new SetupStop(2, [`The Jira project ${projectKey} is archived.`, 'Restore it in Jira, or name another one with --project-key <KEY>.'])
  return project
}

/** One question at a time, then the whole mapping to confirm. */
async function askMapping(walk: Omit<WalkInput, 'answer'>): Promise<JiraMappingBlock> {
  const keep = walk.current !== undefined && (await interruptible(promptKeepMapping))
  const answers = await walkMapping({
    ...walk,
    answer: (question) => {
      if (question.choices.length === 0) {
        if (question.optional) return undefined
        throw new SetupStop(2, [`Jira has nothing to give to ${subjectOf(question)}.`, neededFor(question)])
      }
      return keep && question.held ? question.proposed : interruptible(() => promptJiraChoice(question))
    }
  })
  console.log(chalk.blue(`\n📋 Jira project ${walk.project.project}\n`))
  for (const answer of answers)
    console.log(`  ${answer.id === undefined ? chalk.yellow(`${subjectOf(answer)}: none, so no ticket of this type can be created`) : `${subjectOf(answer)}: ${labelOf(answer)}`}`)
  console.log()
  if (!(await interruptible(() => promptApplyMapping(walk.project.project)))) throw new SetupStop(2, ['The mapping was not confirmed.', 'Run the command again to choose other ids.'])
  return mappingOf(answers, walk.project)
}

export const subjectOf = ({ part, logical }: JiraQuestion): string => (logical === 'subtaskType' ? 'subtaskType' : `${part} ${isJiraLabel(logical) ? `"${logical}"` : '(a name that is not shown)'}`)
export const labelOf = ({ id, choices }: JiraAnswer): string => choices.find((choice) => choice.id === id)?.label ?? String(id)
export const neededFor = ({ expected }: JiraQuestion): string => `It needs ${expected}. Add one in Jira, or apply a template that does without it.`

/** Without a terminal nobody confirms, so nothing is taken: the block is on stdout with what can be proposed, the choices and the command on stderr. */
function refuseWithProposal(answers: JiraAnswer[], project: JiraProject, again: string): never {
  const missing = unanswered(answers)
  const proposed = answers.filter(({ id }) => id !== undefined)
  const unmapped = answers.filter(({ id, optional }) => id === undefined && optional)
  const list = (title: string, lines: string[]): string[] => (lines.length === 0 ? [] : [title, ...lines.map((line) => `  ${line}`)])
  console.log(JSON.stringify(mappingOf(answers, project), null, 2))
  throw new SetupStop(2, [
    `The Jira mapping of project ${project.project} is not confirmed.`,
    ...list(
      'To choose, an empty id in the block above:',
      missing.map((question) => `${subjectOf(question)}: ${question.choices.length === 0 ? `nothing in Jira. ${neededFor(question)}` : question.choices.map(({ label }) => label).join(' | ')}`)
    ),
    ...list(
      'Proposed, to confirm:',
      proposed.map((answer) => `${subjectOf(answer)}: ${labelOf(answer)}`)
    ),
    ...list(
      'Without an issue type, so no ticket of this type can be created:',
      unmapped.map((question) => `${subjectOf(question)}${question.choices.length === 0 ? '' : `: ${question.choices.map(({ label }) => label).join(' | ')}`}`)
    ),
    'Put the block in a file once the developer has confirmed every id, then run:',
    again
  ])
}

export interface Check {
  name: string
  status: 'pass' | 'warn' | 'fail'
  reason?: string
  details: string[]
  blockedBy?: string[]
  remediation?: string
}

function parsed({ stdout }: JiraAdapterRun): unknown {
  try {
    return JSON.parse(stdout)
  } catch {
    return undefined
  }
}

const unreadable = (command: string): SetupStop => new SetupStop(1, [`The answer of the Jira adapter to ${command} could not be read.`, 'Report it with `sf feedback bug`.'])

interface Report {
  verifyVersion?: number
  ok: boolean
  checks: Check[]
  mapping?: { statuses: { id: string; name: string | null }[] } | null
}

/** The mapping with the name Jira gives to each status, whatever the file said: the id decides, and the name must not tell another story. */
function namedAsInJira(jira: JiraMappingBlock, statuses: { id: string; name: string | null }[]): JiraMappingBlock {
  const entryOf = (id: string): { id: string; name?: string } => {
    const name = statuses.find((status) => status.id === id)?.name
    return isJiraLabel(name) ? { id, name } : { id }
  }
  return { ...jira, statuses: Object.fromEntries(Object.entries(jira.statuses).map(([logical, { id }]) => [logical, entryOf(id)])) }
}

export function reportOf(run: JiraAdapterRun): Report {
  if (run.code === 1) throw new SetupStop(1, ['The Jira project could not be checked.', ...run.message.split('\n')])
  const report = parsed(run) as Report | undefined
  if (report?.verifyVersion !== 1 || !Array.isArray(report.checks)) throw unreadable('verify')
  return report
}

/** What the report has to say beside "passed". The checks that wait for another one are one line, so that the failure to fix stays in sight. */
export function reportLines(checks: Check[], toldLater: string[] = []): string[] {
  const waits = checks.filter(({ reason }) => reason === 'blocked')
  const judged = checks.filter((check) => !waits.includes(check))
  const colour = { pass: chalk.gray, warn: chalk.yellow, fail: chalk.red }
  const count = (status: Check['status']): number => judged.filter((check) => check.status === status).length
  return [
    ...judged
      .filter(({ status, details }) => status !== 'pass' || details.length > 0)
      .flatMap(({ name, status, details, remediation }) => [
        colour[status](`  ${status}  ${name}`),
        ...(toldLater.includes(name) && status !== 'fail'
          ? ['        -> see the end of this output']
          : [...details.map((detail) => `        ${detail}`), ...(remediation?.split('\n') ?? []).map((line) => `        -> ${line}`)])
      ]),
    ...(waits.length === 0 ? [] : [`  not checked  ${waits.map(({ name }) => name).join(', ')} (fix ${[...new Set(waits.flatMap(({ blockedBy }) => blockedBy ?? []))].join(', ')} first)`]),
    `  ${checks.length} checks: ${count('pass')} passed, ${count('warn')} to look at, ${count('fail')} failed, ${waits.length} not checked`
  ]
}
