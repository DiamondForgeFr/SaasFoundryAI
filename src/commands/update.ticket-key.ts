import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import chalk from 'chalk'

import { parseManifestText } from '../manifest-text'
import { findJiraSiteLines, type JiraSiteLine } from '../status/jira-site'
import type { SaaSFoundryManifest } from '../types'
import { JIRA_PROJECT_KEY_STEP } from '../utils/workflow-board'
import { appDirectories, applyTicketKey, isAppBesideRoot, TicketKeyRefusal, withProjectKeyLine, type ApplyTicketKeyOptions, type TicketKeyChange } from '../workflow/apply-ticket-key'
import { boardUrlOf, holdsJiraSite, legacyJiraUrl } from '../workflow/jira-url'
import { readTicketKey, type TicketKeyStyle } from '../workflow/ticket-key'
import { reportTicketKeyChange } from './workflow-ticket-key'

/**
 * What `sf update` does after migration 007 (#1577): the manifest of a Jira project now names its tickets by a key, and commitlint, the hooks, the instructions
 * and the apps of a multirepo project follow in the same run (`applyTicketKey`). The files are compared with the key, not with the migration, so a run that was
 * cut short is finished by the next one.
 *
 * What is not certain is left to the developer, with the command to run: a URL that names no key or another one, and an app that says something else than its
 * root. Every place that still holds the site is named. Nothing here prints the URL or a part of it.
 */
export interface TicketKeyReport {
  /** The project key of `workflow.ticketKey`. Absent when the manifest names none. */
  projectKey?: string
  /** Whether this update reads the key in the URL. */
  fromUrl: boolean
  /** Whether this update removes `workflow.projectUrl`. */
  urlRemoved: boolean
  /**
   * Why `workflow.projectUrl` stays: it names no key, names another one than `workflow.ticketKey`, names one that is read only by a migration this manifest
   * is past, or says nothing the manifest does not.
   */
  urlKept?: 'no-key' | 'contradiction' | 'not-read' | 'not-needed'
  /** Files brought to the key, relative to the project root. */
  written: string[]
  /** Edited files that are kept, with what the CLI proposes in `<file>.saasfoundry.new`. */
  sidecars: string[]
  /** Files left to change by hand. */
  byHand: string[]
  /** Apps of a multirepo project that name another tool or another key: no file follows the key. */
  apps?: string[]
  /** Manifests of the apps that still hold the URL of a site after this update. */
  appsWithUrl?: string[]
  /** Lines that still hold the host of a URL this update found, or a `Project URL` in the workflow section, after this update: where, never what. */
  siteLines?: JiraSiteLine[]
  /** This folder is an app beside its root, whose own `sf update` brings the files to the key. */
  runInRoot?: true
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
  if (legacy.action === 'keep') return legacy.reason
  return legacy.action === 'remove' && legacy.projectKey !== undefined ? 'not-read' : 'not-needed'
}

type AppWorkflow = NonNullable<SaaSFoundryManifest['workflow']>

/** The workflow of each app of a multirepo project that has a manifest of its own. */
async function appWorkflows(manifest: SaaSFoundryManifest): Promise<{ path: string; workflow: AppWorkflow }[]> {
  if (manifest.structure !== 'multirepo') return []
  const found: { path: string; workflow: AppWorkflow }[] = []
  for (const app of ['api', 'web']) {
    const path = `apps/${manifest.projectName}-${app}/.saasfoundry.json`
    try {
      const { workflow } = parseManifestText(await readFile(path, 'utf8'))
      if (workflow) found.push({ path, workflow })
    } catch {
      // Not there, or not readable: the change itself says so
    }
  }
  return found
}

/** Whether an app names another tool or another key than its root. `applyTicketKey` would make it follow, which only a developer decides. */
function differs(workflow: AppWorkflow, root: SaaSFoundryManifest, key: TicketKeyStyle): boolean {
  const declared = readTicketKey({ workflow })
  const otherKey = Boolean(workflow.ticketKey) && !(declared.ok && isDeepStrictEqual(declared.key, key))
  const legacy = legacyJiraUrl({ workflow: { ...workflow, ticketKey: key } })
  const otherUrl = legacy.action === 'keep' && legacy.reason === 'contradiction'
  return Boolean(workflow.tool && workflow.tool !== root.workflow?.tool) || otherKey || otherUrl
}

/** The apps whose manifest still holds a URL that is no board. `spent` is the key a dry run would bring them to, which removes the URL that names it. */
async function appsHoldingUrl(manifest: SaaSFoundryManifest, spent: TicketKeyStyle | undefined): Promise<string[]> {
  return (await appWorkflows(manifest))
    .filter(({ workflow }) => workflow.projectUrl && boardUrlOf(workflow) === undefined)
    .filter(({ workflow }) => !spent || legacyJiraUrl({ workflow: { ...workflow, ticketKey: spent } }).action !== 'remove')
    .map(({ path }) => path)
}

const realPathOf = (path: string): string | undefined => {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/** The `workflow.projectUrl` of the root and of its apps, by folder, as this update found them. Only here: a report holds none. */
type UrlsFound = Map<string, string>

async function urlsFound(before: SaaSFoundryManifest, after: SaaSFoundryManifest): Promise<UrlsFound> {
  const found: UrlsFound = new Map()
  const add = (folder: string, workflow: AppWorkflow | undefined): void => {
    if (typeof workflow?.projectUrl === 'string' && boardUrlOf(workflow) === undefined) found.set(folder, workflow.projectUrl)
  }
  add('.', before.workflow)
  for (const { path, workflow } of await appWorkflows(after)) add(dirname(path), workflow)
  return found
}

/** The lines that still hold a site, or a `Project URL` in the workflow section, a dry run counting the files it would write as written. */
async function siteLinesLeft(urls: UrlsFound, key: TicketKeyStyle | undefined, foreseen: string[]): Promise<JiraSiteLine[]> {
  // CLAUDE.md is often a link to the AGENTS.md beside it
  const written = new Set(foreseen.map(realPathOf))
  return findJiraSiteLines('.', await appDirectories('.'), {
    sites: [...urls.values()],
    asWritten: (file, text) => (key?.style === 'key' && text && written.has(realPathOf(file)) ? withProjectKeyLine(text, key.projectKey, [urls.get('.'), urls.get(dirname(file))]) : text)
  })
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
  const besideRoot = await isAppBesideRoot('.', after)
  const report: TicketKeyReport = {
    ...(key ? { projectKey: key.projectKey } : {}),
    fromUrl,
    urlRemoved,
    ...(kept ? { urlKept: kept } : {}),
    written: [],
    sidecars: [],
    byHand: []
  }

  // Read before the change, which takes them out of the apps
  const urls = await urlsFound(before, after)
  const formerUrl = urls.get('.')
  let change: TicketKeyChange | undefined
  if (key && kept !== 'contradiction' && !besideRoot) {
    const apps = (await appWorkflows(after)).filter(({ workflow }) => differs(workflow, after, key)).map(({ path }) => path)
    if (apps.length > 0) report.apps = apps
    else {
      try {
        const planned = await applyTicketKey('.', key, { dryRun: true, formerUrl, mutate: (step) => step(clone(after)) })
        // Nothing to write once the key was there: what a developer keeps edited is not proposed again on every update
        if (fromUrl || planned.written.length > 0) change = dryRun ? planned : await applyTicketKey('.', key, { mutate, formerUrl })
      } catch (error) {
        report.refused = error instanceof Error ? error.message : String(error)
        if (!(error instanceof TicketKeyRefusal) && !dryRun) process.exitCode = 1
      }
    }
  }
  if (change) {
    const manifests = change.written.filter((path) => path !== '.saasfoundry.json')
    Object.assign(report, { written: fromUrl ? [...manifests, '.saasfoundry.json'] : change.written, sidecars: change.sidecars, byHand: change.byHand })
  }

  const appsWithUrl = await appsHoldingUrl(after, dryRun && change ? key : undefined)
  if (appsWithUrl.length > 0) report.appsWithUrl = appsWithUrl
  const siteLines = await siteLinesLeft(urls, key, dryRun && change ? change.written : [])
  if (siteLines.length > 0) report.siteLines = siteLines
  if (!change && !urlRemoved && !kept && !report.apps && !report.refused && !report.appsWithUrl && !report.siteLines) return undefined
  if (besideRoot) report.runInRoot = true

  if (dryRun) return report
  if (change) reportTicketKeyChange({ ...change, written: report.written, switched: fromUrl })
  if (urlRemoved) say(`Removed workflow.projectUrl from .saasfoundry.json: ${report.projectKey ? 'the key names the project' : 'it held nothing'}.`)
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
function logLeft({ projectKey, urlKept: kept, apps, appsWithUrl, siteLines, runInRoot, refused }: TicketKeyReport): void {
  if (siteLines) warn(`These lines still hold the address of a site, and are kept as they are: ${siteLines.map(({ file, line }) => `${file} (line ${line})`).join(', ')}`)
  if (runInRoot) {
    warn('This folder is one app of a multirepo project, whose root sets the project key. Run `sf update` in the project root, two folders up.')
    return
  }
  if (siteLines) warn('Remove the address of the Jira site from them.')

  const remove = 'then remove workflow.projectUrl from .saasfoundry.json.'
  const setKey = `${JIRA_PROJECT_KEY_STEP.replace(/\.$/, '')}, ${remove}`
  if (kept === 'contradiction') {
    warn('workflow.projectUrl names another project than workflow.ticketKey, so both are kept as they are.')
    warn(`Set the right key with \`sf workflow set-ticket-key <KEY>\`, ${remove}`)
  } else if (kept === 'not-read') {
    warn('workflow.ticketKey names no Jira project, and workflow.projectUrl is no longer read for one in a manifest of this version, so it is kept as it is.')
    warn(setKey)
  } else if (kept && !projectKey) {
    warn('workflow.ticketKey names no Jira project, and workflow.projectUrl holds no key that can be read, so it is kept as it is.')
    warn(setKey)
  } else if (kept) warn(`workflow.projectUrl still holds the site of a Jira project, which workflow.ticketKey names by its key, ${projectKey}. Remove it from .saasfoundry.json.`)
  if (apps) {
    warn(`These apps name another tool or another key than the root, so no file was brought to the key ${projectKey}: ${apps.join(', ')}`)
    warn(`To make the whole project follow the root, run \`sf workflow set-ticket-key ${projectKey}\`.`)
  }
  if (appsWithUrl) warn(`workflow.projectUrl still holds the address of a site in ${appsWithUrl.join(', ')}. Remove it there.`)
  if (refused) {
    warn(`The files were not brought to the key ${projectKey}: ${refused}`)
    warn(`The next sf update finishes it, or \`sf workflow set-ticket-key ${projectKey}\`.`)
  }
}
