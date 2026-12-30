import { join } from 'node:path'

import chalk from 'chalk'
import { pathExists } from 'fs-extra'

import { listenerPath, listenerState, placeListener, removeShippedListener, type ListenerState } from '../installers/review-listener'
import { appsOf, isRealFolder, whyNotFollowing } from '../installers/workflow-tool-files'
import { promptPullRequestListener } from '../prompts/jira-mapping.prompts'
import type { SaaSFoundryManifest } from '../types'
import { readManifest } from '../utils'
import { askInterruptible } from './update.issue-types'

/**
 * What `sf workflow use` does with the job that moves tickets on pull request events (#1582), once the workflow is written.
 *
 * - Jira: the job needs a Jira token in the secrets of GitHub, so nobody gets it unasked. On a terminal the risk is said, then the question is put, with No as
 *   the answer by default. Without one, only `--pr-listener` installs it.
 * - GitHub Projects: a repository that comes from another tool gets the job, as a new project does.
 * - An edited file is never replaced nor removed, and one that a project deleted is not put back.
 */
const RISK = [
  'The job needs a Jira token in the Actions secrets of the GitHub repository. Anybody who can push a branch there can read it.',
  'A classic token opens everything its owner can do in Jira and Confluence: take a scoped token, of an account made for this project.',
  'Without the job, tickets are moved with `workflow-cli.sh update-status`.'
]

/** One repository of the project: the root, or an app of a multirepo project. */
interface Repository {
  folder: string
  /** False when the app does not follow the workflow yet: `why` says what is in the way. */
  ready: boolean
  why?: string
  /** False for an app that is absent, or a link: it belongs to another checkout. */
  here: boolean
  state: ListenerState
}

async function repositoriesOf(root: string, manifest: SaaSFoundryManifest): Promise<Repository[]> {
  const folders = ['', ...(manifest.structure === 'multirepo' ? appsOf(manifest) : [])]
  return Promise.all(
    folders.map(async (folder) => {
      const why = folder === '' ? undefined : await whyNotFollowing(root, folder, manifest.workflow!.tool).catch(() => 'its .saasfoundry.json cannot be read')
      return { folder, ready: why === undefined, why, here: folder === '' || (await isRealFolder(root, folder)), state: await listenerState(root, folder) }
    })
  )
}

const warn = (line: string): void => console.log(chalk.yellow(`⚠️  ${line}`))
const done = (line: string): void => console.log(chalk.green(`✅ ${line}`))
const holds = ({ state }: Repository, tool: 'github-projects' | 'jira'): boolean => 'tool' in state && state.tool === tool
const isStale = (repository: Repository): boolean => repository.ready && repository.state.kind === 'shipped' && holds(repository, 'github-projects')

function warnOfLeftListener({ folder, state }: Repository): void {
  const file = listenerPath(folder)
  if (state.kind === 'unsafe')
    warn(`${file} is reached through a link, so it was neither read nor changed. If it is the job of GitHub Projects, it will fail on each pull request: remove it yourself.`)
  else warn(`${file} moves tickets on GitHub Projects only, and does not sign in to Jira: it will fail on each pull request. It was left as it is. Remove that file yourself.`)
}

/** Installs the job of `tool` in one repository, and says what became of it. True when the repository has the job, or a proposal of it. */
async function install(root: string, folder: string, tool: 'github-projects' | 'jira'): Promise<boolean> {
  const file = listenerPath(folder)
  const [name, former] = tool === 'jira' ? ['Jira', 'GitHub Projects'] : ['GitHub Projects', 'Jira']
  const failing = `it moves tickets on ${former} only, so it will fail on each pull request`
  switch (await placeListener(root, folder, tool)) {
    case 'added':
      done(`${file} written: it moves the ${name} ticket of a pull request`)
      return true
    case 'replaced':
      done(`${file} replaced by the one that moves ${name} tickets`)
      return true
    case 'proposed':
      warn(`${file} holds your edits, so it is kept: ${failing}. Merge ${file}.saasfoundry.new into it, then delete that file.`)
      return true
    case 'not-proposed':
      warn(`${file} holds your edits, so it is kept: ${failing}. ${file}.saasfoundry.new is there already, with other content: merge it, delete it, then run the command again.`)
      return false
    case 'unsafe':
      warn(`${file} was not written: a link, or something else than a file, is in its path.`)
      return false
    default:
      return true
  }
}

export interface JiraListenerInput {
  root: string
  manifest: SaaSFoundryManifest
  templateName: string
  /** `--pr-listener` was given. */
  requested: boolean
  /** Somebody reads the risk, and can answer. */
  personThere: boolean
}

/** After a workflow on Jira was written. */
export async function settleJiraListener({ root, manifest, templateName, requested, personThere }: JiraListenerInput): Promise<void> {
  const repositories = await repositoriesOf(root, manifest)
  const stale = repositories.filter(isStale)
  const installed = repositories.some((repository) => holds(repository, 'jira'))
  const linked = await Promise.all(repositories.map(({ folder, state }) => state.kind === 'unsafe' && pathExists(join(root, listenerPath(folder)))))
  const others = (left: Repository[]): void => left.filter((repository) => holds(repository, 'github-projects') || linked[repositories.indexOf(repository)]).forEach(warnOfLeftListener)

  // A project that has the job is not asked again, unless a repository still holds the one that fails
  if (!requested && (!personThere || (installed && stale.length === 0))) {
    others(repositories)
    if (!installed) {
      console.log(
        chalk.gray(
          `Pull requests move no Jira ticket by themselves. \`sf workflow use ${templateName} --pr-listener\` installs the job that does. It needs a Jira token in the GitHub secrets, which anybody who can push a branch can read: an agent passes that option only when the developer said yes.\n`
        )
      )
    }
    return
  }

  console.log(chalk.blue('\n🔀 Pull requests can move the Jira tickets by themselves: to In review when they leave draft, to Done when they are merged.\n'))
  for (const line of RISK) console.log(`  ${line}`)
  if (!requested) for (const { folder } of stale) console.log(`  ${listenerPath(folder)} is the job of GitHub Projects, and fails on Jira: Yes replaces it, No removes it.`)
  console.log()

  const wanted =
    requested ||
    (await askInterruptible(promptPullRequestListener, () => {
      console.error(chalk.yellow('\n⚠️  Interrupted. The workflow is applied, and no job that moves the tickets was installed.'))
      others(repositories)
    }))

  if (!wanted) {
    for (const { folder } of stale) if (await removeShippedListener(root, folder)) done(`${listenerPath(folder)} removed: it moved tickets on GitHub Projects only`)
    others(repositories.filter((repository) => !stale.includes(repository)))
    console.log(chalk.gray('No job installed. Move the tickets with `workflow-cli.sh update-status`.\n'))
    return
  }

  const have: string[] = []
  for (const repository of repositories) {
    const { folder, ready, why, here, state } = repository
    if (!ready) {
      others([repository])
      warn(`${folder} did not get the job: ${why}.`)
      if (here) process.exitCode = 1
      continue
    }
    // Deleted in this repository, while another one has it: only the option, which names the job, puts it back
    if (state.kind === 'absent' && installed && !requested) continue
    if (await install(root, folder, 'jira')) have.push(folder)
    // Asked for, and not there: a script must not read a success
    else process.exitCode = 1
  }
  if (have.length > 0) sayWhatIsLeft(have)
}

/** What a person does on GitHub. `gh secret set` asks for the value, so no secret is typed on a command line. */
function sayWhatIsLeft(folders: string[]): void {
  const where = folders.length === 1 && folders[0] === '' ? 'in the project root' : `in each of these repositories: ${folders.map((folder) => folder || 'the project root').join(', ')}`
  console.log(chalk.yellow(`\n📌 Left to do, ${where}. Each command asks for the value; never type a token on a command line:\n`))
  // Nothing after a command: a shell on a terminal can take a `#` there for a word of it
  for (const line of [
    '  gh secret set ATLASSIAN_EMAIL',
    '  gh secret set ATLASSIAN_API_TOKEN',
    '\n  For a scoped token, which is the one to take:\n',
    '  gh secret set ATLASSIAN_CLOUD_ID',
    '\n  For a classic token, instead of the cloud id:\n',
    '  gh secret set ATLASSIAN_SITE'
  ])
    console.log(line)
  console.log('\n  The scopes of the token: read:jira-work, write:jira-work and read:jira-user.')
  console.log(`  Then commit ${listenerPath('')} and bring it to the branch your pull requests target.`)
  console.log('  No Jira token in GitHub after all? Delete that file: this command does not put it back.\n')
}

/** The ticket tool each repository had, read before the command writes: only one that comes from another tool gets the job of GitHub Projects. */
export async function formerTools(root: string, manifest: SaaSFoundryManifest): Promise<Map<string, string | undefined>> {
  const tools = new Map<string, string | undefined>([['', manifest.workflow?.tool]])
  if (manifest.structure === 'multirepo') for (const app of appsOf(manifest)) tools.set(app, (await readManifest(join(root, app)))?.workflow?.tool)
  return tools
}

/**
 * After a workflow on another tool than Jira was written. The job of GitHub Projects needs no new kind of secret, and is what a project of that tool gets:
 * nothing is asked. `deposit` is false for a project that never was on Jira, whose apps this command does not touch.
 */
export async function settleOtherListener(root: string, manifest: SaaSFoundryManifest, former: Map<string, string | undefined>, deposit: boolean): Promise<void> {
  const tool = manifest.workflow?.tool
  for (const repository of await repositoriesOf(root, manifest)) {
    const { folder, ready, state } = repository
    if (tool !== 'github-projects') {
      if (holds(repository, 'jira')) warn(`${listenerPath(folder)} moves Jira tickets, which this project no longer has: it will fail on each pull request. Remove that file yourself.`)
      continue
    }
    if (!ready) continue
    const arrives = deposit && former.get(folder) !== 'github-projects' && (state.kind === 'absent' || state.kind === 'unsafe')
    if (holds(repository, 'jira') || arrives) await install(root, folder, 'github-projects')
  }
}
