import { WORKFLOW_PRESETS } from '../prompts/workflow.prompts'
import type { WorkflowConfig } from '../types'
import { readTicketKey } from '../workflow/ticket-key'
import { boardToolRefusal } from './board-adapter-contract'

const GITHUB_PROJECT_URL = /^https:\/\/github\.com\/(orgs|users)\/[^/\s]+\/projects\/\d+\/?$/

type BoardFields = Pick<WorkflowConfig, 'tool' | 'projectUrl' | 'jira' | 'ticketKey'>

/**
 * The next step for a Jira project that is not set up (#1577), and the one place that decides it: `sf workflow use` refuses Jira while its adapter
 * declares no contract, so the command is named only from the day it runs.
 */
export function jiraSetupStep(use = 'sf workflow use <template>'): string {
  return boardToolRefusal('jira') ? 'Jira cannot be used yet: this CLI cannot set up a Jira project.' : `Run \`${use}\`.`
}

/** The next step for a Jira project with no project key (#1575). It does not depend on the adapter: the command sets a key whatever holds the tickets. */
export const JIRA_PROJECT_KEY_STEP = 'Set the project key with `sf workflow set-ticket-key <KEY>`.'

/**
 * Check a board URL passed as `--project-url` before it reaches the manifest:
 * `github-projects-cli.sh` reads the owner and number out of it, and refuses
 * every command when either is missing. Jira takes none (#1577): the value is
 * not repeated, since it holds the site.
 */
export function assertBoardUrl(tool: WorkflowConfig['tool'], url: string): string {
  if (tool === 'jira') {
    throw new Error('--project-url: a Jira project is not attached by its URL, and the manifest holds no Jira site. ' + jiraSetupStep())
  }
  const trimmed = url.trim()
  if (tool === 'github-projects' && !GITHUB_PROJECT_URL.test(trimmed)) {
    throw new Error(`--project-url: ${JSON.stringify(url)} is not a GitHub Projects URL (https://github.com/orgs/<owner>/projects/<number> or https://github.com/users/<owner>/projects/<number>)`)
  }
  if (!trimmed || /\s/.test(trimmed)) throw new Error(`--project-url: ${JSON.stringify(url)} is not a URL`)
  return trimmed
}

/** Why `--create-board` is refused for a tool other than GitHub Projects, with the way on for that tool. */
export function createBoardRefusal(tool: string, attach = 'pass --project-url <url>.'): string {
  return `--create-board creates a GitHub Projects board, not a ${tool} one${tool === 'jira' ? `. ${jiraSetupStep()}` : `: ${attach}`}`
}

/** The `sf workflow use` argument that re-applies the project's current template. */
export function templateArgument(workflow: Pick<WorkflowConfig, 'template'>): string {
  const preset = Object.entries(WORKFLOW_PRESETS).find(([, value]) => value.name === workflow.template)
  return preset?.[0] ?? workflow.template ?? '<template>'
}

/** The next step for a workflow whose tool needs a board and has none (#821). For Jira, one step for each thing that is missing. */
export function boardRemediation(workflow: BoardFields & Pick<WorkflowConfig, 'template'>): string {
  const use = `sf workflow use ${templateArgument(workflow)}`
  if (workflow.tool === 'jira') {
    const missing = missingJiraSetup(workflow)
    return [...(missing.projectKey ? [JIRA_PROJECT_KEY_STEP] : []), ...(missing.mapping ? [jiraSetupStep(use)] : [])].join(' ')
  }
  return workflow.tool === 'github-projects'
    ? `Attach a board with \`${use} --project-url <url>\`, or create one with \`${use} --create-board\`.`
    : `Attach the board with \`${use} --project-url <url>\`.`
}

/**
 * What a Jira workflow lacks to reach its project (#1577): the mapping, the project key, or both. Its URL is never asked for. A mapping that is there and
 * does not hold is not missing: `sf workflow validate` names its faults.
 */
export function missingJiraSetup(workflow: BoardFields): { mapping: boolean; projectKey: boolean } {
  const key = readTicketKey({ workflow })
  return { mapping: workflow.jira === undefined, projectKey: !key.ok || key.key.style !== 'key' }
}

export const NO_JIRA_MAPPING = 'no Jira mapping (workflow.jira is missing)'
export const NO_JIRA_PROJECT_KEY = 'no Jira project key (workflow.ticketKey holds none)'

/** What ties the workflow to its board and is missing, for a sentence: `undefined` when nothing is. */
export function missingBoardDetail(workflow?: BoardFields): string | undefined {
  if (!workflow?.tool || workflow.tool === 'none') return undefined
  if (workflow.tool !== 'jira') return workflow.projectUrl ? undefined : 'no board attached (workflow.projectUrl is empty)'
  const missing = missingJiraSetup(workflow)
  const parts = [...(missing.mapping ? [NO_JIRA_MAPPING] : []), ...(missing.projectKey ? [NO_JIRA_PROJECT_KEY] : [])]
  return parts.length > 0 ? parts.join(' and ') : undefined
}

/** A workflow whose tool tracks tickets on a board, without that board. */
export function isMissingBoard(workflow?: BoardFields): boolean {
  return missingBoardDetail(workflow) !== undefined
}

/** What a setup says of a workflow left without its board. */
export function missingBoardNotice(workflow: BoardFields): string {
  if (workflow.tool !== 'jira') return `No ${workflow.tool} board attached: the workflow scripts refuse ticket commands until one is.`
  return `The Jira project is not set up: ${missingBoardDetail(workflow)}.`
}

/** The setup summary's warning for a workflow left without its board, or undefined when it has one. */
export function missingBoardWarning(workflow?: BoardFields & Pick<WorkflowConfig, 'template'>): string | undefined {
  if (!workflow || !isMissingBoard(workflow)) return undefined
  return `${missingBoardNotice(workflow)} ${boardRemediation(workflow)}`
}
