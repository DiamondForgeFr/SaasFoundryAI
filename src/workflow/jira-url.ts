/**
 * The Jira site and the manifest (#1577). A Jira project is named by its key and its mapping, and the site stays with the token, outside the repository.
 * A manifest written before that rule may still hold the URL in `workflow.projectUrl`: it is read without failing, and nothing shows it or copies it.
 *
 * Everything that prints, opens or copies the URL of a board goes through `boardUrlOf` or `withoutJiraSite`, never through `workflow.projectUrl`.
 */
import type { WorkflowConfig } from '../types'

type BoardFields = Pick<WorkflowConfig, 'tool' | 'projectUrl'>

/** The URL of the board, for a tool that has one. Jira has none, whatever the manifest holds. */
export function boardUrlOf(workflow: BoardFields | undefined): string | undefined {
  return workflow?.tool === 'jira' ? undefined : workflow?.projectUrl
}

/** Whether a Jira manifest still holds the URL of its site. */
export function holdsJiraSite(workflow: BoardFields | undefined): boolean {
  return workflow?.tool === 'jira' && Boolean(workflow.projectUrl)
}

/** The workflow block to write in another file: the same one, without the URL when the tool is Jira. */
export function withoutJiraSite<T extends BoardFields>(workflow: T): T {
  if (workflow.tool !== 'jira') return workflow
  const kept = { ...workflow }
  delete kept.projectUrl
  return kept
}
