/**
 * The Jira site and the manifest (#1577). A Jira project is named by its key and its mapping, and the site stays with the token, outside the repository.
 * A manifest written before that rule may still hold the URL in `workflow.projectUrl`: it is read without failing, and nothing shows it or copies it.
 *
 * Everything that prints, opens or copies the URL of a board goes through `boardUrlOf` or `withoutJiraSite`, never through `workflow.projectUrl`.
 */
import type { WorkflowConfig } from '../types'

type BoardFields = Pick<WorkflowConfig, 'tool' | 'projectUrl'>

/** The host of a URL typed with or without its scheme, a user or a port: `new URL` reads none out of a bare host. */
const HOST = /^\s*(?:(?:[a-z][a-z0-9+.-]*:)?\/\/)?(?:[^/?#@]*@)?([^/?#:\s]*)/i

/** Whether a value is the address of an Atlassian site, compared on its host: a path or a query that names one is not. */
function isAtlassianSite(value: unknown): boolean {
  const host = typeof value === 'string' ? HOST.exec(value)?.[1] : undefined
  return /(?:^|\.)atlassian\.net\.?$/i.test(host ?? '')
}

/** The URL of the board, for a tool that has one. Jira has none, whatever the manifest holds, and an Atlassian site is no board of another tool. */
export function boardUrlOf(workflow: BoardFields | undefined): string | undefined {
  return workflow?.tool === 'jira' || isAtlassianSite(workflow?.projectUrl) ? undefined : workflow?.projectUrl
}

/** Whether a Jira manifest still holds the URL of its site, in whatever shape it was written. */
export function holdsJiraSite(workflow: BoardFields | undefined): boolean {
  return workflow?.tool === 'jira' && Boolean(workflow.projectUrl)
}

/** The workflow block to write in another file: the same one, without the URL when it is a Jira site. */
export function withoutJiraSite<T extends BoardFields>(workflow: T): T {
  if (workflow.tool !== 'jira' && !isAtlassianSite(workflow.projectUrl)) return workflow
  const kept = { ...workflow }
  delete kept.projectUrl
  return kept
}
