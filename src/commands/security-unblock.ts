import { existsSync } from 'node:fs'
import path from 'node:path'

import chalk from 'chalk'

import { readPushRepository } from '../ci/repo-context'
import { WORKFLOW_SKILL_DIR } from '../installers/workflow-skill.installer'
import { deliveryPatterns } from '../lines/move'
import type { GithubRepository } from '../lines/protection'
import { runWorkflowCli } from '../lines/run-workflow-cli'
import { readManifestFileSafe } from '../manifest-file'
import { parseManifestText } from '../manifest-text'
import { ghApiIn, type GhApi } from '../security/blocker/forge'
import { clean } from '../security/blocker/text'
import { scriptBoard, withoutEscapeHatches, type TicketBoard } from '../security/blocker/ticket/board'
import { UNBLOCK_EXIT_CODES, UNBLOCK_VERSION, type UnblockAnswer, type UnblockFailure } from '../security/blocker/unblock/contract'
import { describeUnblockAnswer } from '../security/blocker/unblock/render'
import { listUnblock, verifyUnblock, type GateResult, type UnblockDeps } from '../security/blocker/unblock/run'
import { fileExists } from '../utils'
import { parseTicket, ticketKeyOf, type TicketKeyStyle, type TicketRef } from '../workflow/ticket-key'

const MANIFEST_FILE = '.saasfoundry.json'
const GATE_TIMEOUT_MS = 180_000

export interface SecurityUnblockOptions {
  /** The ticket of the shared blocker, as the text of its number or of its key. */
  ticket?: string
  /** The pull request that fixes it, as the text of its number. */
  fix?: string
  /** `verify` only: say what would be recorded, and write nothing. */
  dryRun?: boolean
  json?: boolean
}

/** What the command reads and writes outside the project: the specs stand in for all of them. */
export interface SecurityUnblockDeps {
  gh?: GhApi
  repository?: () => Promise<GithubRepository | null>
  board?: TicketBoard
  gate?: UnblockDeps['gate']
  sleep?: (ms: number) => Promise<void>
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The gate of `ready-pr` on the fix pull request, run on its own (`workflow-cli.sh local-ci-gate`), which changes no pull request: green on exit `0`, red on
 * `1`, and unavailable otherwise (a delegated worktree refuses it, or the script is not installed). No escape hatch of the shell reaches it.
 */
export function scriptGate(projectRoot: string, env: NodeJS.ProcessEnv = process.env): UnblockDeps['gate'] {
  return async (ticket, pullRequest): Promise<GateResult> => {
    const script = path.join(projectRoot, WORKFLOW_SKILL_DIR, 'workflow-cli.sh')
    if (!existsSync(script)) return 'unavailable'
    const outcome = await runWorkflowCli(script, ['local-ci-gate', String(ticket), '--pr', String(pullRequest)], {
      cwd: projectRoot,
      env: withoutEscapeHatches({ ...env, NO_COLOR: '1', GH_PROMPT_DISABLED: '1' }),
      timeoutMs: GATE_TIMEOUT_MS,
      what: 'the answer of the gate'
    })
    if (outcome.kind !== 'exit') return 'unavailable'
    return outcome.code === 0 ? 'green' : outcome.code === 1 ? 'red' : 'unavailable'
  }
}

const NUMBER = /^[1-9]\d{0,8}$/

function pullRequestOf(value: string | undefined): number {
  if (value === undefined || !NUMBER.test(value.trim())) throw new Error('--fix takes the number of the pull request that fixes it, for example --fix 123.')
  return Number(value.trim())
}

/** The ticket in the style of the project: where tickets are keys, a number names a pull request and is refused. */
function ticketOf(value: string | undefined, key: TicketKeyStyle): TicketRef {
  const text = value?.trim() ?? ''
  if (key.style === 'number') {
    if (!NUMBER.test(text)) throw new Error('--ticket takes the number of the ticket of the shared blocker, for example --ticket 123.')
    return Number(text)
  }
  const ticket = /-\d{1,9}$/.test(text) ? parseTicket(text, key) : undefined
  if (ticket === undefined) throw new Error(`--ticket takes the key of the ticket of the shared blocker, for example --ticket ${key.projectKey}-123.`)
  return ticket
}

async function unblock(step: 'list' | 'verify', options: SecurityUnblockOptions, deps: SecurityUnblockDeps): Promise<void> {
  try {
    const fix = pullRequestOf(options.fix)
    if (!(await fileExists(MANIFEST_FILE))) throw new Error(`No ${MANIFEST_FILE} found in the current directory: run this from the root of a SaaSFoundryAI project.`)
    const manifest = parseManifestText((await readManifestFileSafe(MANIFEST_FILE)).bytes.toString('utf8'))
    const key = ticketKeyOf(manifest)
    const ticket = ticketOf(options.ticket, key)

    const run: UnblockDeps = {
      gh: deps.gh ?? ghApiIn(process.cwd()),
      repository: await (deps.repository ?? (() => readPushRepository(process.cwd())))(),
      board: deps.board ?? scriptBoard({ projectRoot: process.cwd(), tool: manifest.workflow?.tool, key }),
      scan: manifest.security?.scan,
      patterns: deliveryPatterns(manifest),
      key,
      gate: deps.gate ?? scriptGate(process.cwd()),
      sleep: deps.sleep ?? wait
    }
    const answer = step === 'list' ? await listUnblock({ ticket, fix }, run) : await verifyUnblock({ ticket, fix, dryRun: options.dryRun === true }, run)
    print(answer, options.json)
    process.exitCode = UNBLOCK_EXIT_CODES[answer.outcome]
  } catch (error) {
    failUnblock(error instanceof Error ? error.message : String(error), options.json)
  }
}

/**
 * `sf security unblock list` (#1525, FR-WORKFLOW-12): before the merge of the fix, the message of the session ("merge #F, it unblocks #A, #B"), and apart the
 * pull requests that merge will not unblock. Reads only. See `security/blocker/unblock/run.ts` for the rules and `contract.ts` for the answer.
 */
export const securityUnblockListCommand = (options: SecurityUnblockOptions = {}, deps: SecurityUnblockDeps = {}): Promise<void> => unblock('list', options, deps)

/**
 * `sf security unblock verify` (#1525): after the merge, what each pull request the ticket lists is at, from the runs proven to hold the fix, recorded in the
 * ticket. It merges, pushes and re-runs nothing.
 */
export const securityUnblockVerifyCommand = (options: SecurityUnblockOptions = {}, deps: SecurityUnblockDeps = {}): Promise<void> => unblock('verify', options, deps)

function print(answer: UnblockAnswer, json: boolean | undefined): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`)
    return
  }
  for (const line of describeUnblockAnswer(answer)) console.log(line)
}

/** The command cannot be used: exit `1`. With `--json` the failure is a document too, and it says which version of the answer it belongs to; its text is cleaned like every other one. */
function failUnblock(message: string, json: boolean | undefined): void {
  const text = clean(message, 400)
  if (json) {
    const failure: UnblockFailure = { securityUnblockVersion: UNBLOCK_VERSION, error: text }
    process.stdout.write(`${JSON.stringify(failure)}\n`)
  } else console.error(chalk.red(`Error: ${text}`))
  process.exitCode = 1
}
