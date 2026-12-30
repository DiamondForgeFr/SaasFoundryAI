import { isDeepStrictEqual } from 'node:util'

import chalk from 'chalk'

import {
  isNewProjectKey,
  promptCreateProject,
  promptJiraChoice,
  promptJiraOrigin,
  promptMapExisting,
  promptNewProjectKey,
  promptNewProjectName,
  promptSetupAccount
} from '../prompts/jira-mapping.prompts'
import { workflowStatusNames } from '../status/render'
import type { SaaSFoundryManifest } from '../types'
import { createJiraProject, planJiraProject, provisionReport, runJiraAdapter, type JiraCandidate, type JiraCreation, type JiraNewProject } from '../utils/jira-adapter-run'
import { TicketKeyRefusal } from '../workflow/apply-ticket-key'
import { readJiraMapping } from '../workflow/jira-mapping'
import { mappingOf, walkMapping, type JiraAnswer, type JiraMappingBlock } from '../workflow/jira-proposal'
import { holdsJiraSite, jiraKeyFromUrl } from '../workflow/jira-url'
import { readTicketKey } from '../workflow/ticket-key'
import { askInterruptible } from './update.issue-types'
import {
  candidateOf,
  describe,
  interruptible,
  labelOf,
  mapJiraProject,
  namesOf,
  neededFor,
  NOTHING_IN_FOLDER,
  NOTHING_WRITTEN,
  plain,
  refuseInApp,
  reportLines,
  reportOf,
  reportStop,
  SetupStop,
  subjectOf,
  type JiraSetup,
  type SetUpInput
} from './workflow-jira'

/**
 * `sf workflow use --create-project` (#1581): creates the Jira project of a workflow, then maps it.
 *
 * - Only a person starts a creation, who types its key on their terminal. Without a terminal the plan is shown, and the command to type.
 * - Whatever can be refused is refused before the first write in Jira: the manifest and the files that follow the key, both accounts, the key and the name.
 * - From the creation on, no message says that nothing happened: each end names what is in Jira and how to go on with that project, never with a second one.
 * - The setup account is a label. It goes to the adapter, and into no file.
 */

const BOARD_COLUMNS = 'board-columns'
const SPIKES =
  'A spike has no type: Jira lets nobody add one to this kind of project but by hand. If you want one, open the project in Jira, then Space settings, Work types, and add a type called Spike. ' +
  'Then run the mapping command below, and choose it for sf-spike.'

/** One word of a printed command, quoted when a shell would read it as anything else. */
const word = (value: string): string => (/^[A-Za-z0-9_./=:-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`)
/** Both ends: a plan nobody sees is no plan a person agreed to. */
export const personThere = (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY)

/** The mapping to write, or undefined when there is none: a plan was shown, or the setup stopped, with its reason printed and its exit code set. */
export async function setUpJira(input: SetUpInput): Promise<JiraSetup | undefined> {
  try {
    await refuseInApp(input.root, input.manifest)
    return (await wantsNewProject(input)) ? await createAndMap(input) : await mapJiraProject(input)
  } catch (error) {
    if (!(error instanceof SetupStop)) throw error
    reportStop(error)
    return undefined
  }
}

/** Asked only when nothing says which project it is: no option, no key and no address of an older manifest. */
async function wantsNewProject({ manifest, options }: SetUpInput): Promise<boolean> {
  if (options.create) return true
  if (options.projectKey !== undefined || options.mapping !== undefined || !personThere()) return false
  const { ticketKey, tool, projectUrl } = manifest.workflow ?? {}
  if (ticketKey !== undefined || (tool === 'jira' && projectUrl && jiraKeyFromUrl(projectUrl) !== undefined)) return false
  return (await interruptible(promptJiraOrigin)) === 'create'
}

interface Wanted extends JiraNewProject {
  key: string
}

async function createAndMap(input: SetUpInput): Promise<JiraSetup | undefined> {
  const { root, manifest, templateName, options, workflowWith, rehearse } = input
  if (manifest.skillsAccounts?.jira === undefined) {
    throw new SetupStop(2, ['This project names no Jira account for the daily work.', 'Run `sf tools use jira <account>`, with another account than the one that administers Jira.'])
  }
  const wanted = await collect(input)
  const { key: projectKey } = wanted
  const key = { style: 'key' as const, projectKey }
  const candidateWith = (jira: JiraMappingBlock | undefined): JiraCandidate => candidateOf(workflowWith(jira), key, manifest.skillsAccounts)
  const mapIt = `sf workflow use ${templateName} --project-key ${projectKey}${input.prListener ? ' --pr-listener' : ''}`

  await rehearse(key).catch((error: Error) => {
    if (error instanceof TicketKeyRefusal) throw new SetupStop(2, [`${error.issue}.`, error.remediation])
    throw new SetupStop(1, ['This project could not record a new Jira project, so none is created.', ...error.message.split('\n')])
  })

  if (options.dryRun || !personThere()) return showCalls(input, wanted, candidateWith(undefined))

  console.error(chalk.gray(`Checking both accounts, the key ${projectKey} and the name. Nothing is written in Jira…`))
  const plan = await planJiraProject(root, wanted, candidateWith(undefined), 'json', () => sayInterrupted(NOTHING_WRITTEN))
  if (plan.code !== 0) {
    const found = provisionReport(plan.stdout)
    if (found?.outcome === 'exists' && found.left === null) {
      console.log(chalk.yellow(`\n⚠️  The Jira project ${projectKey} is there already, and SaaSFoundry created it. No other one is created.`))
      if (await interruptible(() => promptMapExisting(projectKey))) return mapJiraProject({ ...input, options: { projectKey } })
    }
    throw new SetupStop(plan.code, [`The Jira project ${projectKey} was not created.`, ...plan.message.split('\n')])
  }
  for (const line of plan.message.split('\n').filter(Boolean)) console.log(chalk.yellow(`⚠️  ${line.replace(/^! /, '')}`))
  for (const line of planLines(input, wanted)) console.log(line)
  if (!(await interruptible(() => promptCreateProject(projectKey)))) throw new SetupStop(2, [`The Jira project ${projectKey} was not created.`, 'It was not confirmed.'])

  // From the creation on the project exists: every way out says so, a signal included
  const sayLeft = (recorded: boolean): void => {
    console.error(chalk.yellow(`\n⚠️  The Jira project ${projectKey} was created, with its statuses and its workflow. Do not create another one.`))
    console.error(recorded ? `   .saasfoundry.json names it. To finish: ${mapIt}` : `   .saasfoundry.json does not name it yet. Once what stopped the command is settled, map it: ${mapIt}`)
  }
  const hold = holdSignals(sayLeft)
  let kept = false
  try {
    const creation = await createJiraProject(
      root,
      wanted,
      candidateWith(undefined),
      (line) => console.log(chalk.gray(`  ${line}`)),
      () => console.error(chalk.yellow(`\n⚠️  Interrupted. Waiting for what Jira is answering, to say what is there (about a minute at most)…`))
    )
    if (creation.outcome !== 'created') throw notCreated(creation, projectKey, mapIt)
    console.log(chalk.green(`\n✅ The Jira project ${projectKey} was created, with its statuses and its workflow`))
    hold.created()
    const setup = await recordable(creation)
    kept = setup !== undefined
    return setup
  } finally {
    if (!kept) hold.release()
  }

  async function recordable(creation: JiraCreation): Promise<JiraSetup | undefined> {
    try {
      const jira = await mapNewProject(input, candidateWith, creation, projectKey)
      return {
        key,
        jira,
        assertVerified: (written) => {
          if (!isDeepStrictEqual(plain(candidateOf(written.workflow!, key, written.skillsAccounts)), plain(candidateWith(jira)))) {
            throw new TicketKeyRefusal('.saasfoundry.json changed while the Jira project was being created', 'The project is in Jira: see below.')
          }
        },
        created: {
          record: async (write) => {
            try {
              if (await recorded(write, hold, sayLeft)) await finish(root, candidateWith(jira), creation, projectKey, mapIt)
            } finally {
              hold.release()
            }
          }
        }
      }
    } catch (error) {
      if (error instanceof SetupStop) reportStop(new SetupStop(error.exitCode, error.lines, NOTHING_IN_FOLDER))
      sayLeft(false)
      if (error instanceof SetupStop) return undefined
      throw error
    }
  }
}

interface SignalHold {
  /** The project is in Jira. A signal that came while Jira worked, and did not stop it, is answered now. */
  created: () => void
  /** The manifest names it. */
  named: () => void
  isNamed: () => boolean
  release: () => void
}

/**
 * One listener from the creation to the end of the command, so that no moment is left where a signal ends it in silence. While Jira creates the project,
 * `createJiraProject` answers the signals, and this one only remembers. The reads and the questions that follow end by themselves, and say nothing.
 */
function holdSignals(sayLeft: (recorded: boolean) => void): SignalHold {
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']
  let inJira = false
  let named = false
  let waiting: NodeJS.Signals | undefined
  const release = (): void => signals.forEach((signal) => void process.removeListener(signal, cut))
  const cut: NodeJS.SignalsListener = (signal) => {
    if (!inJira) {
      waiting = signal
      return
    }
    release()
    // A question can be open, and the terminal in raw mode
    if (process.stdin.isRaw) process.stdin.setRawMode(false)
    sayInterrupted('')
    sayLeft(named)
    process.kill(process.pid, signal)
  }
  for (const signal of signals) process.on(signal, cut)
  return {
    created: () => {
      inJira = true
      if (waiting) cut(waiting)
    },
    named: () => void (named = true),
    isNamed: () => named,
    release
  }
}

/** Runs the write of the project. A refusal and a failure are followed by what is in Jira. */
async function recorded(write: (recorded: () => void) => Promise<boolean>, hold: SignalHold, sayLeft: (recorded: boolean) => void): Promise<boolean> {
  try {
    const written = await write(hold.named)
    if (!written) sayLeft(false)
    return written
  } catch (error) {
    sayLeft(hold.isNamed())
    throw error
  }
}

/** The key, the name and the setup account, from the options, else from the person. What is missing without one is a refusal. */
async function collect({ manifest, options, templateName }: SetUpInput): Promise<Wanted> {
  const daily = manifest.skillsAccounts!.jira!
  const declared = readTicketKey(manifest)
  const current = declared.ok && declared.key.style === 'key' ? declared.key.projectKey : undefined
  // A key with a mapping is the one of a project that exists
  const mapped = manifest.workflow?.jira !== undefined ? current : undefined
  const key = options.projectKey ?? (mapped === undefined ? current : undefined)
  if (key !== undefined && !isNewProjectKey(key)) {
    // Not repeated: it can be a URL or a token
    throw new SetupStop(2, ['The project key is not one a new Jira project can have.', 'It takes 2 to 10 capital letters and digits, a letter first: PROJ for the tickets PROJ-1, PROJ-2.'])
  }
  const missing = [key === undefined ? '--project-key <KEY>' : '', options.projectName === undefined ? '--project-name <name>' : '', options.account === undefined ? '--account <setup account>' : '']
  if (!personThere() && missing.some(Boolean)) {
    throw new SetupStop(2, [
      'The Jira project to create is not described.',
      `Add ${missing.filter(Boolean).join(', ')}.`,
      ...(key === undefined && mapped !== undefined ? [`This project already uses the Jira project ${mapped}. To map that one again: sf workflow use ${templateName} --project-key ${mapped}`] : [])
    ])
  }
  if (key === undefined && mapped !== undefined) console.log(chalk.yellow(`\n⚠️  This project already uses the Jira project ${mapped}. A new one replaces it here; its tickets stay in ${mapped}.`))
  return {
    key: key ?? (await interruptible(promptNewProjectKey)),
    name: options.projectName ?? (await interruptible(() => promptNewProjectName(manifest.projectName))),
    account: options.account ?? (await interruptible(() => promptSetupAccount(daily)))
  }
}

/** What a person agrees to. The adapter has checked every value by now. */
function planLines(input: SetUpInput, { key, name, account }: Wanted): string[] {
  return [
    chalk.blue(`\n📋 A Jira project will be created with the account "${account}"\n`),
    `  Key and name   ${key}, "${name}"`,
    '  Kind           team-managed, Kanban',
    `  Statuses       ${workflowStatusNames(input.workflowWith(undefined)).join(', ')}`,
    '  Releases       on',
    ...consequences(input.manifest, key),
    '  If it fails    the project goes to the trash of Jira, where it stays 60 days. It is not deleted for good',
    ''
  ]
}

/** Where the tickets of this project are today, with or without a mapping: a declared key, the address of an older manifest, a GitHub board. */
function leftBehind(manifest: SaaSFoundryManifest, key: string): string[] {
  const { workflow } = manifest
  const declared = readTicketKey(manifest)
  const former = declared.ok && declared.key.style === 'key' ? declared.key.projectKey : workflow?.tool === 'jira' ? jiraKeyFromUrl(workflow.projectUrl ?? '') : undefined
  const left: string[] = []
  if (former !== undefined && former !== key) left.push(`  Replaces       ${former}, for this project. The project ${former} and its tickets stay in Jira`)
  // The address itself is not shown: it names the site
  else if (former === undefined && workflow !== undefined && holdsJiraSite(workflow))
    left.push('  Replaces       the Jira project of .saasfoundry.json, for this project. That one and its tickets stay in Jira')
  if (workflow?.tool === 'github-projects') left.push('  Replaces       GitHub Projects, for this project. Its board and its issues stay on GitHub')
  return left
}

function consequences(manifest: SaaSFoundryManifest, key: string): string[] {
  return [
    ...leftBehind(manifest, key),
    '  Who sees it    everybody on the Jira site, until you change it in Space settings, Access',
    '  By hand after  the columns of the board, which the command lists, and a type for spikes if you want one'
  ]
}

/** The calls a creation would send. Exit 0 when that was the question, 2 when a creation was asked for and nobody is there to agree. */
async function showCalls(input: SetUpInput, wanted: Wanted, candidate: JiraCandidate): Promise<undefined> {
  const run = await planJiraProject(input.root, wanted, candidate, 'calls', () => sayInterrupted(NOTHING_WRITTEN))
  if (run.code !== 0) throw new SetupStop(run.code, [`The Jira project ${wanted.key} cannot be created.`, ...run.message.split('\n')])
  console.log(run.stdout.trimEnd())
  console.log(['', ...consequences(input.manifest, wanted.key), ''].join('\n'))
  if (run.message !== '') console.error(chalk.yellow(run.message))
  if (input.options.dryRun) return undefined
  throw new SetupStop(2, [
    'Only a person on a terminal creates a Jira project. This is the plan.',
    'To create it, the developer types this in a terminal, then the key of the project:',
    `sf workflow use ${input.templateName} --create-project --project-key ${wanted.key} --project-name ${word(wanted.name)} --account ${wanted.account}${input.prListener ? ' --pr-listener' : ''}`
  ])
}

const sayInterrupted = (left: string): void => console.error(chalk.yellow(`\n⚠️  Interrupted. ${left}`))
/** `holdSignals` says it. */
const heldElsewhere = (): void => undefined

/** Every end of a creation but a whole project, by what is in Jira. */
function notCreated({ outcome, code, message }: JiraCreation, key: string, mapIt: string): SetupStop {
  const why = message.split('\n')
  const goOn = [
    `If ${key} is there with the statuses of the workflow, map it: ${mapIt}`,
    'If it is there without them, and nobody uses it, delete it in Jira: Space settings, then Delete space.',
    'Do not create another project before.'
  ]
  switch (outcome) {
    case 'nothing':
      return new SetupStop(code, [`The Jira project ${key} was not created.`, ...why], `Nothing was created in Jira. ${NOTHING_IN_FOLDER}`)
    case 'exists':
      return new SetupStop(code, [`The Jira project ${key} is there already, so none was created.`, ...why])
    case 'removed':
      return new SetupStop(1, [`The Jira project ${key} could not be set up, and is in the trash of Jira.`, ...why], NOTHING_IN_FOLDER)
    case 'left':
      return new SetupStop(1, [`The Jira project ${key} is in Jira, and the command could not finish it.`, ...why, '', 'Look at it in Jira first.', ...goOn], NOTHING_IN_FOLDER)
    default:
      return new SetupStop(1, [`A Jira project ${key} may be there: Jira did not say.`, ...why, '', `Look for ${key} in Jira first, in the spaces and in the trash.`, ...goOn], NOTHING_IN_FOLDER)
  }
}

/**
 * The mapping of the project that was just created. Its statuses are the ones the creation gave, by id. The types come from the template of Jira: what one of
 * them must be, or its name in English, settles it; a name in another language is asked, since nothing in Jira tells what it stands for. A French one is proposed.
 */
async function mapNewProject({ root, workflowWith }: SetUpInput, candidateWith: (jira: JiraMappingBlock | undefined) => JiraCandidate, creation: JiraCreation, key: string): Promise<JiraMappingBlock> {
  const project = await describe(root, candidateWith(undefined), key, heldElsewhere)
  const current = { statuses: Object.fromEntries(creation.statuses.map(({ logical, id }) => [logical, { id }])) }
  const answers: JiraAnswer[] = await walkMapping({
    project,
    ...namesOf(workflowWith(undefined), undefined),
    current,
    answer: (question) => {
      if (question.part === 'status' && !question.held) throw new SetupStop(1, [`Jira does not show the ${subjectOf(question)} it has just created.`])
      if (question.proposed !== undefined && !question.byFrenchName) return question.proposed
      // The template has no type for spikes, and one it has must not be taken for them
      if (question.logical.toLowerCase() === 'sf-spike' || (question.optional && question.choices.length === 0)) return undefined
      if (question.choices.length === 0) throw new SetupStop(2, [`Jira has nothing to give to ${subjectOf(question)}.`, neededFor(question)])
      return askInterruptible(() => promptJiraChoice(question), heldElsewhere)
    }
  })
  const jira = mappingOf(answers, project)
  const read = readJiraMapping(candidateWith(jira))
  if (!read.ok) throw new SetupStop(2, ['The Jira mapping does not hold.', ...read.faults.flatMap(({ issue, remediation }) => [`- ${issue}`, `  ${remediation}`])])
  console.log(chalk.blue(`\n📋 The mapping written in .saasfoundry.json\n`))
  for (const answer of answers) console.log(`  ${answer.id === undefined ? chalk.yellow(`${subjectOf(answer)}: none`) : `${subjectOf(answer)}: ${labelOf(answer)}`}`)
  console.log()
  return jira
}

/** The check of the daily account, then what a person has left to do in Jira, last. The project is recorded by now: a failure is one to fix, not to redo. */
async function finish(root: string, candidate: JiraCandidate, { warnings }: JiraCreation, key: string, mapIt: string): Promise<void> {
  const verify = '.claude/skills/sf-tool-jira/jira-cli.sh verify'
  const recorded = `The Jira project ${key} was created, and .saasfoundry.json names it. Do not create another one.`
  console.log(chalk.blue(`🔎 Checking the Jira project ${key} with the daily account. Nothing is written in Jira.\n`))
  let late = false
  try {
    const run = await runJiraAdapter(root, 'verify', candidate, heldElsewhere)
    const { checks, ok } = reportOf(run)
    const left = (name: string): boolean => warnings.some((warning) => warning.name === name)
    // Jira shows Fix versions some seconds to a minute after Releases is turned on: nothing is to be added by hand
    late = !left('releases') && checks.some(({ name, status }) => name === 'fix-versions' && status === 'warn')
    const told = [...(left(BOARD_COLUMNS) ? [BOARD_COLUMNS] : []), ...(late ? ['fix-versions'] : [])]
    if (checks.some(({ name, details }) => name === 'optional-types' && details.every((detail) => detail.startsWith('"sf-spike"')))) told.push('optional-types')
    for (const line of reportLines(checks, told)) console.log(line)
    if (run.code !== 0 || !ok) {
      const failed = checks.filter(({ status, reason }) => status === 'fail' && reason !== 'blocked').map(({ name }) => name)
      throw new SetupStop(2, [`The daily account cannot run the workflow on it yet: ${failed.join(', ')}.`, `Fix what is named above, then run: ${verify}`], recorded)
    }
  } catch (error) {
    if (!(error instanceof SetupStop)) throw error
    const before = process.exitCode
    reportStop(error.left === recorded ? error : new SetupStop(error.exitCode, [...error.lines, `Once that is settled, run: ${verify}`], recorded))
    // A file that could not follow is the graver of the two
    if (before === 1) process.exitCode = 1
  }

  console.log(chalk.yellow('\n📌 Left to do in Jira, by hand:'))
  // The columns last: they are what a person goes and does next
  const rows = [...warnings].sort((one, other) => Number(one.name === BOARD_COLUMNS) - Number(other.name === BOARD_COLUMNS))
  const items = [
    'The project is open to everybody on the Jira site. To change that: Space settings, Access.',
    ...(late ? [`Nothing for Fix versions: Jira takes up to a minute to show it on the create screens. Then check again: ${verify}`] : []),
    SPIKES,
    ...rows.map(({ detail, remediation }) => `${detail}. ${remediation}`)
  ]
  for (const item of items) console.log(`  - ${item}`)
  console.log(chalk.gray(`\n   The mapping command: ${mapIt}\n`))
}
