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

/** Whether to keep what the manifest already maps, and ask only for the rest. */
export async function promptKeepMapping(): Promise<boolean> {
  const { keep } = await inquirer.prompt([{ type: 'confirm', name: 'keep', message: 'Keep the ids the manifest already maps, and choose only the others?', default: true }])
  return keep as boolean
}

/**
 * One status or type, among those the project holds. The proposed one is only the selected entry of the list. Without one, the first entry is no answer and
 * the question comes back: a list always has an entry selected, and Enter would take a status nobody chose.
 */
export async function promptJiraChoice({ part, logical, choices, proposed, optional }: JiraQuestion): Promise<string | undefined> {
  const subject = logical === 'subtaskType' ? 'issue type of the sub-tasks' : part === 'type' ? `issue type for ${logical}` : `status for ${logical}`
  const none = optional ? { name: 'None: no ticket of this type can be created in Jira', value: PICK } : { name: 'Choose one below', value: PICK }
  for (;;) {
    const { id } = await inquirer.prompt([
      {
        type: 'list',
        name: 'id',
        message: `Jira ${subject}${proposed === undefined ? '' : ' (proposed: the selected one)'}:`,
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
