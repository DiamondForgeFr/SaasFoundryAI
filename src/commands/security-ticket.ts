import chalk from 'chalk'

import { readPushRepository } from '../ci/repo-context'
import { resolveLedgerDir } from '../harness/delegation-ledger'
import { recordSharedBlocker, settledVerdict, ticketsDeliveredBy, type BlockerVerdict } from '../harness/shared-blockers'
import { deliveryPatterns } from '../lines/move'
import type { GithubRepository } from '../lines/protection'
import { readLines } from '../lines/resolve'
import { readManifestFileSafe } from '../manifest-file'
import { parseManifestText } from '../manifest-text'
import { classifyBlocker } from '../security/blocker/classify'
import { ghApiIn, readPullRequest, type GhApi } from '../security/blocker/forge'
import { scriptBoard, type TicketBoard } from '../security/blocker/ticket/board'
import { TICKET_EXIT_CODES, TICKET_VERSION, type TicketAnswer, type TicketFailure } from '../security/blocker/ticket/contract'
import { describeTicketAnswer } from '../security/blocker/ticket/render'
import { fileBlocker } from '../security/blocker/ticket/run'
import { clean } from '../security/blocker/text'
import type { SaaSFoundryManifest } from '../types'
import { fileExists } from '../utils'
import { showTicket, ticketKeyOf, type TicketKeyStyle } from '../workflow/ticket-key'

const MANIFEST_FILE = '.saasfoundry.json'

export interface SecurityTicketOptions {
  /** The pull request, as the text of its number. */
  pr?: string
  /** The failing check, as the pull request shows it. */
  check?: string
  /** Say what would be created or changed, and write nothing. */
  dryRun?: boolean
  json?: boolean
}

/** What the command reads and writes outside the project: `gh`, the repository `origin` names, the ticket tool, the milestone, the clock. The specs stand in for all of them. */
export interface SecurityTicketDeps {
  gh?: GhApi
  repository?: () => Promise<GithubRepository | null>
  board?: TicketBoard
  milestone?: () => Promise<string | null>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** Where the clone keeps its harness state (`<git-common-dir>/saasfoundry`), `undefined` outside a Git checkout. */
  ledgerDir?: () => Promise<string | undefined>
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The title of the milestone being prepared (the active milestone of the working line), or `null` when the project has none: no working line, no active
 * milestone, a ticket tool that has no milestones. It **throws** when the milestones could not be read (the tool did not answer, the lines could not be
 * resolved): that is not a project with none, and the command creates no ticket then, instead of creating one that lands in no milestone.
 */
export async function workingMilestone(manifest: unknown): Promise<string | null> {
  const read = await readLines({ projectRoot: process.cwd(), manifest, distances: false })
  if (!read.ok) throw new Error('the lines of the project could not be read')
  if (read.report.sources.milestones !== 'read' && read.report.sources.milestones !== 'unsupported') throw new Error('the milestones could not be read')
  const title = read.report.lines.find((line) => line.kind === 'working')?.milestone?.title
  return title === undefined || title === '' ? null : clean(title, 100)
}

/** The columns of the project's workflow, in their order: `workflow.statuses`, whose entries are names or `{ name }` objects. */
function workflowColumns(manifest: SaaSFoundryManifest): string[] {
  const statuses: unknown = manifest.workflow?.statuses
  if (!Array.isArray(statuses)) return []
  return statuses.map((status: unknown) => (typeof status === 'string' ? status : (status as { name?: unknown } | null)?.name)).filter((name): name is string => typeof name === 'string')
}

/**
 * `sf security ticket` (#1523, FR-WORKFLOW-10): one ticket per shared blocker, found or created through the ticket tool. It runs `sf security classify`
 * in this process (a verdict is never handed in), and for a shared blocker looks for the open ticket that already lists the advisories, adds to it what it
 * lacks, or creates one bug in the milestone being prepared. See `security/blocker/ticket/run.ts` for the rules, and `contract.ts` for the answer.
 *
 * The exit code is `0` for an answer (created, reused, would-*, not a shared blocker), `2` when a rule or the ticket tool says no (a tool that lacks the
 * capability, a search that did not reach the end, an advisory that is not one, too many advisories) and `1` when the command cannot be used (no manifest, a
 * `--pr` or a `--check` that is not valid) or a call to the ticket tool failed (.claude/docs/exit-codes.md).
 */
export async function securityTicketCommand(options: SecurityTicketOptions = {}, deps: SecurityTicketDeps = {}): Promise<void> {
  try {
    if (options.pr === undefined || !/^[1-9]\d{0,8}$/.test(options.pr.trim())) throw new Error('--pr takes the number of a pull request, for example --pr 123.')
    const check = options.check?.trim() ?? ''
    if (check === '' || check.length > 500) throw new Error('--check takes the name of a check, as the pull request shows it, for example --check "Dependency security / Dependency security".')
    if (!(await fileExists(MANIFEST_FILE))) throw new Error(`No ${MANIFEST_FILE} found in the current directory: run this from the root of a SaaSFoundryAI project.`)
    const manifest = parseManifestText((await readManifestFileSafe(MANIFEST_FILE)).bytes.toString('utf8'))
    const key = ticketKeyOf(manifest)

    const repository = await (deps.repository ?? (() => readPushRepository(process.cwd())))()
    const gh = deps.gh ?? ghApiIn(process.cwd())
    // taken before anything is read: what the run records is true of that moment, and a slow run must not pass for the latest one
    const readAt = new Date((deps.now ?? Date.now)()).toISOString()
    let checkPassed = false
    const classified = await classifyBlocker(
      { scan: manifest.security?.scan, repository, pullRequest: Number(options.pr.trim()), check },
      {
        gh,
        checkPassed: () => {
          checkPassed = true
        }
      }
    )
    const answer = await fileBlocker(
      { classified, dryRun: options.dryRun === true },
      {
        board: deps.board ?? scriptBoard({ projectRoot: process.cwd(), tool: manifest.workflow?.tool, key }),
        milestone: deps.milestone ?? (() => workingMilestone(manifest)),
        sleep: deps.sleep ?? wait,
        now: deps.now ?? Date.now,
        statuses: workflowColumns(manifest)
      }
    )
    const verdict = settledVerdict(classified.verdict, classified.reason, checkPassed)
    await noteBlocker(answer, verdict, { gh, repository, manifest, key, ledgerDir: deps.ledgerDir ?? (() => resolveLedgerDir(process.cwd())), readAt })
    print(answer, options.json)
    process.exitCode = TICKET_EXIT_CODES[answer.outcome]
  } catch (error) {
    failTicket(error instanceof Error ? error.message : String(error), options.json)
  }
}

/**
 * What the capture of a delegation believes a `blocker=<ticket>` claim against (#1524): one line in the clone for each shared blocker filed or found, with the
 * tickets its pull request delivers, and, when the run finds something else than `shared` for that pull request, one that says so of the pull request alone,
 * whether or not an earlier line is there: a slower, older run may write after this one. A run that settles nothing (another check, a rate limit, no network, a
 * check still running, cancelled or skipped) writes nothing. A line that cannot be written is a warning, never a failed command: the ticket is there.
 */
async function noteBlocker(
  answer: TicketAnswer,
  verdict: BlockerVerdict | undefined,
  context: { gh: GhApi; repository: GithubRepository | null; manifest: SaaSFoundryManifest; key: TicketKeyStyle; ledgerDir: () => Promise<string | undefined>; readAt: string }
): Promise<void> {
  if (answer.dryRun || verdict === undefined || context.repository === null) return
  const filed = (answer.outcome === 'created' || answer.outcome === 'reused') && (verdict === 'shared' || verdict === 'split') ? answer.ticket : null
  if (verdict === 'shared' && filed === null) return
  const line = { pullRequest: answer.pullRequest, verdict, at: context.readAt }
  try {
    const dir = await context.ledgerDir()
    if (dir === undefined) return
    if (verdict !== 'shared') await recordSharedBlocker(dir, { ...line, ticket: null, delivers: [] })
    if (filed === null) return
    const pullRequest = await readPullRequest(context.gh, context.repository, answer.pullRequest)
    await recordSharedBlocker(dir, { ...line, ticket: filed, delivers: ticketsDeliveredBy(pullRequest, deliveryPatterns(context.manifest), context.key) })
  } catch {
    answer.warnings.push(
      filed === null
        ? `What this clone writes down for pull request #${answer.pullRequest} could not be brought up to date, so a delegation it blocked may still be excused.`
        : `This blocker could not be written down in this clone, so a delegation that names ${showTicket(filed)} as what stopped it is judged as any other.`
    )
  }
}

function print(answer: TicketAnswer, json: boolean | undefined): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`)
    return
  }
  for (const line of describeTicketAnswer(answer)) console.log(line)
}

/** The command cannot be used: exit `1`. With `--json` the failure is a document too, and it says which version of the answer it belongs to; its text is cleaned like every other one. */
function failTicket(message: string, json: boolean | undefined): void {
  const text = clean(message, 400)
  if (json) {
    const failure: TicketFailure = { securityTicketVersion: TICKET_VERSION, error: text }
    process.stdout.write(`${JSON.stringify(failure)}\n`)
  } else console.error(chalk.red(`Error: ${text}`))
  process.exitCode = 1
}
