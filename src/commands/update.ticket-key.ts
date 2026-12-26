import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'

import chalk from 'chalk'

import { parseManifestText } from '../manifest-text'
import type { SaaSFoundryManifest } from '../types'
import { JIRA_PROJECT_KEY_STEP } from '../utils/workflow-board'
import { applyTicketKey, TicketKeyRefusal, type ApplyTicketKeyOptions, type TicketKeyChange } from '../workflow/apply-ticket-key'
import { holdsJiraSite, legacyJiraUrl } from '../workflow/jira-url'
import { readTicketKey, type TicketKeyStyle } from '../workflow/ticket-key'
import { reportTicketKeyChange } from './workflow-ticket-key'

/**
 * What `sf update` does after migration 007 (#1577): the manifest of a Jira project now names its tickets by a key, and commitlint, the hooks, the instructions
 * and the apps of a multirepo project follow in the same run (`applyTicketKey`). The files are compared with the key, not with the migration, so a run that was
 * cut short is finished by the next one.
 *
 * What is not certain is left to the developer, with the command to run: a URL that names no key or another one, and an app that says something else than its
 * root. Nothing here prints the URL or a part of it.
 */
export interface TicketKeyReport {
  /** The project key of `workflow.ticketKey`. Absent when the manifest names none. */
  projectKey?: string
  /** Whether this update reads the key in the URL. */
  fromUrl: boolean
  /** Whether this update removes `workflow.projectUrl`. */
  urlRemoved: boolean
  /** Why `workflow.projectUrl` stays: it names no key, names another one than `workflow.ticketKey`, or says nothing the manifest does not. */
  urlKept?: 'no-key' | 'contradiction' | 'not-needed'
  /** Files brought to the key, relative to the project root. */
  written: string[]
  /** Edited files that are kept, with what the CLI proposes in `<file>.saasfoundry.new`. */
  sidecars: string[]
  /** Files left to change by hand. */
  byHand: string[]
  /** Apps of a multirepo project that name another tool or another key: no file follows the key. */
  apps?: string[]
  /** Why no file follows the key. */
  refused?: string
}

export interface TicketKeyStepOptions {
  /** The manifest as it was read, and as the migrations leave it. */
  before: SaaSFoundryManifest
  after: SaaSFoundryManifest
  dryRun: boolean
  mutate?: ApplyTicketKeyOptions['mutate']
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const say = (line: string): void => console.log(chalk.gray(`  ${line}`))
const warn = (line: string): void => console.log(chalk.yellow(`  ${line}`))

function urlKept(manifest: SaaSFoundryManifest): TicketKeyReport['urlKept'] {
  if (!holdsJiraSite(manifest.workflow)) return undefined
  const legacy = legacyJiraUrl(manifest)
  return legacy.action === 'keep' ? legacy.reason : 'not-needed'
}

/** The apps whose own manifest names another tool or another key. `applyTicketKey` would make them follow, which only a developer decides. */
async function appsThatDiffer(manifest: SaaSFoundryManifest, key: TicketKeyStyle): Promise<string[]> {
  if (manifest.structure !== 'multirepo') return []
  const differing: string[] = []
  for (const app of ['api', 'web']) {
    const path = `apps/${manifest.projectName}-${app}/.saasfoundry.json`
    let child: SaaSFoundryManifest
    try {
      child = parseManifestText(await readFile(path, 'utf8'))
    } catch {
      // Not there, or not readable: the change itself says so
      continue
    }
    const workflow = child?.workflow
    if (!workflow) continue
    const declared = readTicketKey(child)
    const otherKey = Boolean(workflow.ticketKey) && !(declared.ok && isDeepStrictEqual(declared.key, key))
    const legacy = legacyJiraUrl({ workflow: { ...workflow, ticketKey: key } })
    const otherUrl = legacy.action === 'keep' && legacy.reason === 'contradiction'
    if ((workflow.tool && workflow.tool !== manifest.workflow?.tool) || otherKey || otherUrl) differing.push(path)
  }
  return differing
}

/** Brings the files to the key and says what was done and what is left. A dry run writes and prints nothing: it returns the report. `undefined` when there is nothing to say. */
export async function followTicketKey({ before, after, dryRun, mutate }: TicketKeyStepOptions): Promise<TicketKeyReport | undefined> {
  if (after.workflow?.tool !== 'jira') return undefined
  const legacy = legacyJiraUrl(before)
  const kept = urlKept(after)
  const urlRemoved = before.workflow?.projectUrl !== undefined && after.workflow.projectUrl === undefined
  const fromUrl = urlRemoved && legacy.action === 'remove' && legacy.projectKey !== undefined
  const read = readTicketKey(after)
  const key = read.ok && read.key.style === 'key' ? read.key : undefined
  const report: TicketKeyReport = {
    ...(key ? { projectKey: key.projectKey } : {}),
    fromUrl,
    urlRemoved,
    ...(kept ? { urlKept: kept } : {}),
    written: [],
    sidecars: [],
    byHand: []
  }

  let change: TicketKeyChange | undefined
  if (key && kept !== 'contradiction') {
    const apps = await appsThatDiffer(after, key)
    if (apps.length > 0) report.apps = apps
    else {
      try {
        const planned = await applyTicketKey('.', key, { dryRun: true, mutate: (step) => step(clone(after)) })
        // Nothing to write once the key was there: what a developer keeps edited is not proposed again on every update
        if (fromUrl || planned.written.length > 0) change = dryRun ? planned : await applyTicketKey('.', key, { mutate })
      } catch (error) {
        if (error instanceof TicketKeyRefusal) {
          // The app of a multirepo project beside its root: the root brings the files to the key, and this says so once
          if (!after.projection || fromUrl) report.refused = error.message
        } else {
          report.refused = error instanceof Error ? error.message : String(error)
          if (!dryRun) process.exitCode = 1
        }
      }
    }
  }
  if (change) {
    const manifests = change.written.filter((path) => path !== '.saasfoundry.json')
    Object.assign(report, { written: fromUrl ? [...manifests, '.saasfoundry.json'] : change.written, sidecars: change.sidecars, byHand: change.byHand })
  }
  if (!change && !urlRemoved && !kept && !report.apps && !report.refused) return undefined

  if (dryRun) return report
  if (change) reportTicketKeyChange({ ...change, written: report.written, switched: fromUrl })
  if (urlRemoved) say(`Removed workflow.projectUrl: ${report.projectKey ? 'the key names the project' : 'it held nothing'}, and the site of Jira stays outside the repository.`)
  logLeft(report)
  console.log()
  return report
}

/** Print what a dry run foresees. */
export function logTicketKeyReport(report: TicketKeyReport): void {
  const { projectKey, fromUrl, urlRemoved, written, sidecars, byHand } = report
  if (fromUrl) say(`Would name the tickets by the key of the Jira project, read in workflow.projectUrl: ${projectKey}-12 instead of #12.`)
  if (urlRemoved) say('Would remove workflow.projectUrl.')
  if (written.length > 0) say(`Would bring to the key ${projectKey}: ${written.join(', ')}`)
  for (const path of sidecars) warn(`${path} was edited, so it would be kept, with the new version in ${path}.saasfoundry.new.`)
  if (byHand.length > 0) warn(`To change by hand, not written: ${byHand.join(', ')}`)
  logLeft(report)
  console.log()
}

/** What only the developer can decide, and the command that does it. */
function logLeft({ projectKey, urlKept: kept, apps, refused }: TicketKeyReport): void {
  const remove = 'then remove workflow.projectUrl from .saasfoundry.json.'
  if (kept === 'contradiction') {
    warn('workflow.projectUrl names another project than workflow.ticketKey, so both are kept as they are.')
    warn(`Set the right key with \`sf workflow set-ticket-key <KEY>\`, ${remove}`)
  } else if (kept && !projectKey) {
    warn('workflow.ticketKey names no Jira project, and none was read in workflow.projectUrl, so it is kept as it is.')
    warn(`${JIRA_PROJECT_KEY_STEP.replace(/\.$/, '')}, ${remove}`)
  } else if (kept) warn(`workflow.projectUrl still holds the site of a Jira project, which workflow.ticketKey names by its key, ${projectKey}. Remove it from .saasfoundry.json.`)
  if (apps) {
    warn(`These apps name another tool or another key than the root, so no file was brought to the key ${projectKey}: ${apps.join(', ')}`)
    warn(`To make the whole project follow the root, run \`sf workflow set-ticket-key ${projectKey}\`.`)
  }
  if (refused) {
    warn(`The files were not brought to the key ${projectKey}: ${refused}`)
    warn(`The next sf update finishes it, or \`sf workflow set-ticket-key ${projectKey}\`.`)
  }
}
