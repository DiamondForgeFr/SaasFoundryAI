import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { PhaseMemorySummary } from './memory'

export interface LifecycleTiming {
  schemaVersion: 1
  scenario: string
  depth: 'smoke' | 'full'
  status: 'passed' | 'failed' | 'crashed' | 'aborted'
  startedAt: string
  finishedAt: string
  durationMs: number
  budgetMs: number
  teardownReserveMs: number
  phases: LifecyclePhaseTiming[]
}

export interface LifecyclePhaseTiming {
  name: string
  status: 'passed' | 'failed'
  startedAt: string
  finishedAt: string
  durationMs: number
  /** The memory the phase used, from the lane's memory samples (#1279); absent without a sampler. */
  memory?: PhaseMemorySummary
}

export interface LifecycleTimingStart {
  startedAt: string
  monotonicStart: number
  phases: LifecyclePhaseTiming[]
}

export function startLifecycleTiming(): LifecycleTimingStart {
  return { startedAt: new Date().toISOString(), monotonicStart: performance.now(), phases: [] }
}

export function startLifecyclePhase(name: string): { name: string; startedAt: string; monotonicStart: number } {
  return { name, startedAt: new Date().toISOString(), monotonicStart: performance.now() }
}

export function finishLifecyclePhase(
  phase: ReturnType<typeof startLifecyclePhase>,
  status: LifecyclePhaseTiming['status'],
  memory?: (startedAt: string, finishedAt: string) => PhaseMemorySummary | undefined
): LifecyclePhaseTiming {
  const finishedAt = new Date().toISOString()
  const summary = memory?.(phase.startedAt, finishedAt)
  return {
    name: phase.name,
    status,
    startedAt: phase.startedAt,
    finishedAt,
    durationMs: Math.max(0, Math.round(performance.now() - phase.monotonicStart)),
    ...(summary ? { memory: summary } : {})
  }
}

/** The directory every lifecycle evidence file goes under: the mounted artifacts in a container. */
export function lifecycleArtifactsRoot(): string {
  return resolve(process.env.SF_TEST_ARTIFACTS_DIR ?? join(process.cwd(), '.tmp', 'docker-artifacts'))
}

export async function writeLifecycleTiming(
  scenario: string,
  depth: 'smoke' | 'full',
  start: ReturnType<typeof startLifecycleTiming>,
  status: LifecycleTiming['status'],
  budget: { budgetMs: number; teardownReserveMs: number }
): Promise<void> {
  const directory = join(lifecycleArtifactsRoot(), 'timings')
  await mkdir(directory, { recursive: true })
  const timing: LifecycleTiming = {
    schemaVersion: 1,
    scenario,
    depth,
    status,
    startedAt: start.startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.max(0, Math.round(performance.now() - start.monotonicStart)),
    budgetMs: budget.budgetMs,
    teardownReserveMs: budget.teardownReserveMs,
    phases: start.phases
  }
  await writeFile(join(directory, `${scenario}.json`), `${JSON.stringify(timing, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
}
