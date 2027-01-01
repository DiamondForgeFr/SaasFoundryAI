import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { ProviderAdapter, ProviderRunOutcome } from './adapters/types'
import { BudgetGate, DEFAULT_RESERVE, HARD_CEILING_USD } from './budget'
import { runsDirectory } from './confinement'
import { acquireLock, benchHome, cleanLeftovers, Lifetime, recoverAbandoned } from './lifetime'
import { text, usd } from './money'
import { PROBE_MODEL } from './probe'
import { chargeFor } from './runner'
import { createWorkspace, repositoryRoots } from './workspace'

/**
 * `npm run bench -- init-report`: starts the real host once, reads the session report (`system/init`) it prints before any model
 * request, and ends the process there (#934). It is how the bench looks at what a real session loads (its permission mode, its
 * plugins, its tools, its sockets) without asking a model anything.
 *
 * It goes through the bench's own launcher (the same arguments, settings, environment and workspace as a run, the same refusal to
 * go on if the report is not as needed) and through the lifetime ledger: the start is written first and the run is charged at its
 * cap, which is $0.01, because the host reported no cost for it.
 */

/** A session ended at its report cannot spend more than this: it is the cap the host is given and the amount the ledger charges. */
export const INIT_READ_CAP_USD = '0.01'

/** The report is the first thing the host prints. A session that has not printed it by now is not going to. */
const INIT_READ_DEADLINE_MS = 2 * 60_000

export interface InitReadOptions {
  adapter: ProviderAdapter
  repoRoot: string
  /** A full commit id: the tree the session starts in. */
  rev: string
  benchId: string
  outputDirectory: string
  lifetimeDirectory?: string
  workspaceParent?: string
  model?: string
  log?: (line: string) => void
}

export interface InitReadResult {
  status: ProviderRunOutcome['status']
  /** The session report, as the host printed it. Null when the host printed none. */
  init: Record<string, unknown> | null
  /** What the bench finds wrong in it for a run. */
  problems: string[]
  costUsd: string
  reason?: string
}

export async function readInitReport(options: InitReadOptions): Promise<InitReadResult> {
  const log = options.log ?? (() => undefined)
  const preflight = await options.adapter.preflight()
  for (const proof of preflight.proofs) log(`preflight: ${proof}`)
  if (!preflight.ok) throw new Error(`The session report is not read: ${preflight.problems.join('; ')}`)

  const lifetime = new Lifetime(options.lifetimeDirectory ?? benchHome())
  const lock = await acquireLock(lifetime.directory)
  const runId = `${options.benchId}-init`
  const candidate = { provider: 'claude-code', model: options.model ?? PROBE_MODEL, effort: 'low', capUsd: INIT_READ_CAP_USD }
  try {
    for (const entry of await recoverAbandoned(lifetime)) log(`recovered: run ${entry.runId} charged $${entry.chargedUsd}: ${entry.note}`)
    const modelParent = options.workspaceParent ?? runsDirectory(homedir())
    await mkdir(modelParent, { recursive: true, mode: 0o700 })
    // This command never touches the Keychain: an item a killed bench left there stays in the journal for the next `run`.
    const keychainUntouched = async (): Promise<void> => {
      throw new Error('the session report never touches the Keychain: a `run` removes it')
    }
    for (const left of await cleanLeftovers(lifetime, { workspaceParents: [modelParent], removeKeychain: keychainUntouched }))
      log(`leftover: ${left.outcome}: ${left.note} (${left.item.kind === 'keychain' ? left.item.service : left.item.path})`)
    const gate = new BudgetGate(HARD_CEILING_USD, DEFAULT_RESERVE, await lifetime.spent())
    const decision = gate.check(candidate.capUsd)
    if (!decision.ok) throw new Error(`The session report is not read: ${decision.reason}`)

    const journal = lifetime.journal()
    const protectedPaths = await repositoryRoots(options.repoRoot)
    const workspace = await createWorkspace({ repoRoot: options.repoRoot, rev: options.rev, dependencies: 'none', parent: modelParent, journal })
    try {
      await lifetime.append({
        event: 'start',
        runId,
        benchId: options.benchId,
        ticket: 934,
        candidate: `init-read:${candidate.model}`,
        capUsd: candidate.capUsd,
        pid: process.pid,
        workspaceRoot: workspace.root,
        at: new Date().toISOString()
      })
      let outcome: ProviderRunOutcome
      try {
        outcome = await options.adapter.run({
          candidate,
          cwd: workspace.dir,
          tmp: workspace.tmp,
          prompt: 'Reply with the word ok.',
          maxTurns: 1,
          deadline: Date.now() + INIT_READ_DEADLINE_MS,
          protectedPaths,
          stopAtInit: true,
          onSpawn: (pid) => {
            lifetime.append({ event: 'spawned', runId, childPid: pid, at: new Date().toISOString() }).catch((error: Error) => log(`warning: the process id could not be recorded: ${error.message}`))
          }
        })
      } catch (error) {
        const charge = chargeFor(
          {
            status: 'error',
            totalCostUsd: null,
            answeredModels: [],
            helperModels: [],
            usage: {},
            wallClockMs: 0,
            apiDurationMs: null,
            numTurns: null,
            subtype: null,
            isError: true,
            cliVersion: null,
            apiKeySource: null,
            transcript: '',
            notes: []
          },
          candidate.capUsd
        )
        await lifetime.append({ event: 'end', runId, costUsd: charge.usd, basis: charge.basis, status: 'error', at: new Date().toISOString() })
        throw error
      }
      const charge = chargeFor(outcome, candidate.capUsd)
      gate.record(charge.usd, candidate.capUsd)
      await lifetime.append({ event: 'end', runId, costUsd: charge.usd, basis: charge.basis, status: outcome.status, at: new Date().toISOString() })
      await mkdir(options.outputDirectory, { recursive: true })
      if (outcome.init) await writeFile(join(options.outputDirectory, 'init.json'), `${JSON.stringify(outcome.init, null, 2)}\n`, 'utf8')
      return { status: outcome.status, init: outcome.init ?? null, problems: outcome.initProblems ?? [], costUsd: text(usd(charge.usd)), reason: outcome.reason }
    } finally {
      await workspace.dispose().catch(() => undefined)
    }
  } finally {
    await lock.release()
  }
}
