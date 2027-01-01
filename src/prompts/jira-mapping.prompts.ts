import inquirer from 'inquirer'

import { isJiraLabel } from '../workflow/jira-mapping'
import type { JiraQuestion } from '../workflow/jira-proposal'
import { PROJECT_KEY_PATTERN } from '../workflow/ticket-key'

/** The questions that map a workflow to a Jira project (#1577). None asks for a site, an email or a token: the Jira adapter finds them by itself. */

/** Whether a value can be a project key. A token in capitals would match the pattern. */
export const isProjectKey = (value: string): boolean => PROJECT_KEY_PATTERN.test(value) && value.length <= 32 && isJiraLabel(value)

const PICK = ''

export async function promptJiraProjectKey(proposed?: string): Promise<string> {
  const { projectKey } = await inquirer.prompt([
    {
      type: 'input',
      name: 'projectKey',
      message: 'Jira project key (PROJ for the tickets PROJ-1, PROJ-2):',
      default: proposed,
      validate: (input: string) => isProjectKey(input) || 'Not a project key: two characters or more, an uppercase letter, then uppercase letters, digits or _'
    }
  ])
  return projectKey as string
}

/** Whether the Jira project exists, or is to be created (#1581). */
export async function promptJiraOrigin(): Promise<'map' | 'create'> {
  const { origin } = await inquirer.prompt([
    {
      type: 'list',
      name: 'origin',
      message: 'The Jira project of this workflow:',
      choices: [
        { name: 'Map a Jira project that exists', value: 'map' },
        { name: 'Create a new one (it takes an account that administers Jira)', value: 'create' }
      ],
      default: 'map'
    }
  ])
  return origin as 'map' | 'create'
}

/** Whether a new Jira project can have this key: Jira is stricter for one than for those it already has. */
export const isNewProjectKey = (value: string): boolean => /^[A-Z][A-Z0-9]{1,9}$/.test(value) && isProjectKey(value)

export async function promptNewProjectKey(): Promise<string> {
  const { projectKey } = await inquirer.prompt([
    {
      type: 'input',
      name: 'projectKey',
      message: 'Key of the new Jira project (PROJ for the tickets PROJ-1, PROJ-2):',
      validate: (input: string) => isNewProjectKey(input) || 'Not a key for a new project: 2 to 10 capital letters and digits, a letter first'
    }
  ])
  return projectKey as string
}

/** The adapter judges the name; only what it could not even be given is refused here. */
export async function promptNewProjectName(proposed?: string): Promise<string> {
  const { projectName } = await inquirer.prompt([
    {
      type: 'input',
      name: 'projectName',
      message: 'Name of the new Jira project:',
      default: proposed,
      filter: (input: string) => input.trim(),
      validate: (input: string) => (input.trim() !== '' && !input.trim().startsWith('--') && [...input.trim()].length <= 80) || '1 to 80 characters'
    }
  ])
  return projectName as string
}

/** The account that administers Jira, by its label, and never the one of the daily work: that one must not keep these rights. */
export async function promptSetupAccount(daily: string): Promise<string> {
  const { account } = await inquirer.prompt([
    {
      type: 'input',
      name: 'account',
      message: `Label of the account that administers Jira, for the setup only (added with \`sf tools add atlassian <account>\`, and not "${isJiraLabel(daily) ? daily : 'the daily one'}"):`,
      validate: (input: string) => {
        if (!/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(input)) return 'A label takes letters, digits, - and _: never an email or a token'
        return input.toLowerCase() !== daily.toLowerCase() || 'That is the account of the daily work: administration rights are for the setup only'
      }
    }
  ])
  return account as string
}

/** What Inquirer keeps of an open question. Its types hide it. */
interface OpenPrompt {
  rl: { once(event: 'close', listener: () => void): unknown; listenerCount(event: 'SIGINT'): number }
  onForceClose: () => void
}

/**
 * The answers, or undefined when the input ends first (Ctrl-D, a terminal that goes away): Inquirer then never answers. It closes the input itself after
 * an answer or a Ctrl-C, and takes its SIGINT listener off first: with the listener still there, the input ended by itself.
 */
function untilEndOfInput<T>(asked: Promise<T>): Promise<T | undefined> {
  const { ui } = asked as { ui?: OpenPrompt }
  if (!ui) return asked
  const ended = new Promise<undefined>((resolve) => {
    ui.rl.once('close', () => {
      if (ui.rl.listenerCount('SIGINT') === 0) return
      // Inquirer turns the exit of a process with an open question into a SIGINT. Its own `close` throws on an input that ended, from Node 24 on.
      process.removeListener('exit', ui.onForceClose)
      resolve(undefined)
    })
  })
  return Promise.race([asked, ended])
}

/** The person types the key of the project: a key pressed by habit creates nothing, and there is no option that answers. The end of input is a No. */
export async function promptCreateProject(key: string): Promise<boolean> {
  const answers = await untilEndOfInput(
    inquirer.prompt<{ create: string }>([{ type: 'input', name: 'create', message: `Create this project in Jira? Type its key, ${key}, to agree. Anything else cancels:` }])
  )
  return answers?.create.trim() === key
}

export async function promptMapExisting(project: string): Promise<boolean> {
  const answers = await untilEndOfInput(
    inquirer.prompt<{ mapExisting: boolean }>([{ type: 'confirm', name: 'mapExisting', message: `Is ${project} the project of this workflow, to be mapped instead?`, default: false }])
  )
  return answers?.mapExisting ?? false
}

/** Whether pull requests move the tickets by themselves, once the risk was said. The end of input is a No. */
export async function promptPullRequestListener(): Promise<boolean> {
  const answers = await untilEndOfInput(
    inquirer.prompt<{ prListener: boolean }>([{ type: 'confirm', name: 'prListener', message: 'Install the job, and put a Jira token in the secrets of GitHub?', default: false }])
  )
  return answers?.prListener ?? false
}

/** Whether to keep what the manifest already maps, and ask only for the rest. */
export async function promptKeepMapping(): Promise<boolean> {
  const { keep } = await inquirer.prompt([{ type: 'confirm', name: 'keep', message: 'Keep the ids the manifest already maps, and choose only the others?', default: true }])
  return keep as boolean
}

/**
 * One status or type, among those the project holds. The proposed one is only the selected entry of the list. Without one, the first entry is no answer and
 * the question comes back: a list always has an entry selected, and Enter would take a status nobody chose.
 */
export async function promptJiraChoice({ part, logical, purpose, choices, proposed, optional }: JiraQuestion): Promise<string | undefined> {
  const subject = logical === 'subtaskType' ? 'issue type of the sub-tasks' : part === 'type' ? `issue type for ${logical}` : `status for ${logical}`
  const none = optional ? { name: 'None: no ticket of this type can be created in Jira', value: PICK } : { name: 'Choose one below', value: PICK }
  for (;;) {
    const { id } = await inquirer.prompt([
      {
        type: 'list',
        name: 'id',
        message: `Jira ${subject}${proposed === undefined ? '' : ' (proposed: the selected one)'}${purpose === undefined ? '' : ` - ${purpose}`}:`,
        choices: [...(optional || proposed === undefined ? [none] : []), ...choices.map(({ id, label }) => ({ name: label, value: id }))],
        default: proposed ?? PICK,
        pageSize: 15
      }
    ])
    if (id !== PICK) return id as string
    if (optional) return undefined
  }
}

export async function promptApplyMapping(project: string): Promise<boolean> {
  const { apply } = await inquirer.prompt([{ type: 'confirm', name: 'apply', message: `Check this mapping against the Jira project ${project}, and write it if no check fails?`, default: true }])
  return apply as boolean
}
