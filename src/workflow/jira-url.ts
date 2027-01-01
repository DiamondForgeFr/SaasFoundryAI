/**
 * The Jira site and the manifest (#1577). A Jira project is named by its key and its mapping, and the site stays with the token, outside the repository.
 * A manifest written before that rule may still hold the URL in `workflow.projectUrl`: it is read without failing, and nothing shows it or copies it.
 *
 * Everything that prints, opens or copies the URL of a board goes through `boardUrlOf` or `withoutJiraSite`, never through `workflow.projectUrl`.
 * `legacyJiraUrl` says what can be done with an old URL, `https://<site>/browse/<KEY>`, whose key now lives in `workflow.ticketKey`. Its result holds no part
 * of the URL but the key, so a caller cannot print one.
 */
import type { WorkflowConfig } from '../types'
import { PROJECT_KEY_PATTERN, readTicketKey } from './ticket-key'

type BoardFields = Pick<WorkflowConfig, 'tool' | 'projectUrl'>

/**
 * The host of a URL typed with or without its scheme, a user or a port: `new URL` reads none out of a bare host. The old prompt took `https://<site>/` for a
 * domain and stored `https://https://<site>//browse/ABC`, so a scheme may come twice.
 */
const HOST = /^\s*(?:(?:[a-z][a-z0-9+.-]*:)?\/\/)*(?:[^/?#@]*@)?([^/?#:\s]*)/i
const hostOf = (url: string): string => HOST.exec(url)?.[1] ?? ''

const isOnGitHub = (url: unknown): boolean => typeof url === 'string' && /(?:^|\.)github\.com$/i.test(hostOf(url))

/** Whether a value is the address of an Atlassian site, compared on its host: a path or a query that names one is not. */
function isAtlassianSite(value: unknown): boolean {
  return typeof value === 'string' && /(?:^|\.)atlassian\.net\.?$/i.test(hostOf(value))
}

/**
 * The URL of the board, to show or to open, for a tool that has one. Jira has none, whatever the manifest holds, and an Atlassian site is no board of another
 * tool. A Jira site can have any other host, so with GitHub Projects only a URL on github.com is a board.
 */
export function boardUrlOf(workflow: BoardFields | undefined): string | undefined {
  const url = workflow?.projectUrl
  if (workflow?.tool === 'jira' || isAtlassianSite(url)) return undefined
  return workflow?.tool === 'github-projects' && url && !isOnGitHub(url) ? undefined : url
}

/** Whether a Jira manifest still holds the URL of its site, in whatever shape it was written. */
export function holdsJiraSite(workflow: BoardFields | undefined): boolean {
  return workflow?.tool === 'jira' && Boolean(workflow.projectUrl)
}

/**
 * What finds the host of a site in a text, its user, port and case left aside. Undefined for a value with no host, and for github.com. A host of one word, such
 * as `jira`, is an address only after `//`. An address inside another one is encoded: `%2F` is a slash.
 */
export function siteHostPattern(url: string): RegExp | undefined {
  const host = hostOf(url).replace(/\.$/, '')
  if (host === '' || isOnGitHub(url)) return undefined
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${host.includes('.') ? '(?:(?<![a-z0-9.-])|(?<=%2f))' : '(?://|%2f%2f)(?:[^/\\s@]*@)?'}${escaped}(?!\\.?[a-z0-9-])`, 'i')
}

/** The workflow block to write in another file: the same one, without the URL when it is a Jira site. */
export function withoutJiraSite<T extends BoardFields>(workflow: T): T {
  if (workflow.tool !== 'jira' && !isAtlassianSite(workflow.projectUrl)) return workflow
  const kept = { ...workflow }
  delete kept.projectUrl
  return kept
}

export type LegacyJiraUrl =
  /** Not a Jira project, or no URL in it. */
  | { action: 'none' }
  /** The URL can go: it holds nothing, or the key it names. `projectKey` is there when `workflow.ticketKey` does not have it yet. */
  | { action: 'remove'; projectKey?: string }
  /** The URL stays, for the developer to look at: no key can be read in it, or `workflow.ticketKey` says something else. */
  | { action: 'keep'; reason: 'no-key' | 'contradiction' }

/** The segment before a key, and what may follow it: `/browse/ABC` or `/browse/ABC-12`, `/projects/ABC`. */
const KEY_AFTER = new Map([
  ['browse', /^(.+?)(?:-[1-9][0-9]*)?$/],
  ['projects', /^(.+)$/]
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The project key in the path of a Jira URL, or undefined. Every `browse` and `projects` segment must be followed by a key, and all by the same one: a key is
 * read or it is not, never guessed, since a wrong one would rename the tickets of a project.
 */
export function jiraKeyFromUrl(url: string): string | undefined {
  // The one host that is known not to be a Jira site. A Jira site can have any other name.
  if (!/^https?:\/\//i.test(url) || isOnGitHub(url)) return undefined
  const [, ...path] = url
    .replace(/^(?:https?:\/\/)+/i, '')
    .replace(/[?#].*$/s, '')
    .split('/')
  const segments = path.filter((segment) => segment !== '')
  const keys = segments.flatMap((segment, index) => {
    const form = KEY_AFTER.get(segment)
    // A project of Bitbucket, whose key need not be the one of Jira
    if (segment === 'projects' && segments[index + 2] === 'repos') return ['']
    return form ? [form.exec(segments[index + 1] ?? '')?.[1] ?? ''] : []
  })
  const [key] = keys
  return key !== undefined && PROJECT_KEY_PATTERN.test(key) && keys.every((other) => other === key) ? key : undefined
}

/** What becomes of `workflow.projectUrl` in a parsed manifest. Pure: migration 007 applies it, and `sf update` asks it what is left for the developer. */
export function legacyJiraUrl(manifest: unknown): LegacyJiraUrl {
  const workflow = isRecord(manifest) ? manifest.workflow : undefined
  if (!isRecord(workflow) || workflow.tool !== 'jira' || typeof workflow.projectUrl !== 'string') return { action: 'none' }
  const url = workflow.projectUrl.trim()
  if (url === '') return { action: 'remove' }

  const projectKey = jiraKeyFromUrl(url)
  if (projectKey === undefined) return { action: 'keep', reason: 'no-key' }
  if (workflow.ticketKey === undefined || workflow.ticketKey === null) return { action: 'remove', projectKey }
  const declared = readTicketKey(manifest)
  const same = declared.ok && declared.key.style === 'key' && declared.key.projectKey === projectKey
  return same ? { action: 'remove' } : { action: 'keep', reason: 'contradiction' }
}
