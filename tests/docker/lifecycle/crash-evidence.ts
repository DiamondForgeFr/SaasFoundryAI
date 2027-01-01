import { readFile } from 'node:fs/promises'
import { constants } from 'node:os'
import { join } from 'node:path'

import { stripAnsi } from './redaction'
import type { LifecyclePhase, SupervisedProcessResult } from './types'

// The first name of each number: an alias listed later (SIGIOT for SIGABRT) does not replace it
const SIGNAL_NAMES = new Map<number, string>()
for (const [name, number] of Object.entries(constants.signals)) if (!SIGNAL_NAMES.has(number)) SIGNAL_NAMES.set(number, name)
const LINE_LIMIT = 400

/**
 * The signal that ended a product process, when one did. `npm run` starts its script through `sh`, which
 * reports a child killed by signal N as exit status 128 + N: a crashed `node dist/main` reaches the lane as
 * status=139 with signal=null (#1422), never as signal=SIGSEGV.
 */
export function terminationSignal(result: Pick<SupervisedProcessResult, 'status' | 'signal'>): { name: string; via: 'signal' | 'shell-status' } | undefined {
  if (result.signal) return { name: result.signal, via: 'signal' }
  if (result.status !== null && result.status > 128 && result.status < 128 + 65) {
    const name = SIGNAL_NAMES.get(result.status - 128)
    if (name) return { name, via: 'shell-status' }
  }
  return undefined
}

/** The way a process ended, in words: the signal first, then the raw status and signal the lane received. */
export function describeTermination(result: Pick<SupervisedProcessResult, 'status' | 'signal'>): string {
  const raw = `status=${String(result.status)}, signal=${String(result.signal)}`
  const signal = terminationSignal(result)
  if (!signal) return `exited (${raw})`
  if (signal.via === 'signal') return `was killed by ${signal.name} (${raw})`
  return `crashed on ${signal.name} (${raw}: the npm script shell reports signal ${result.status! - 128} as 128 + ${result.status! - 128})`
}

/** The last non-empty line a stream printed, bounded, or undefined when it printed nothing. */
export function lastLine(text: string): string | undefined {
  const lines = stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return undefined
  const line = lines[lines.length - 1]
  return line.length > LINE_LIMIT ? `${line.slice(0, LINE_LIMIT)}…` : line
}

/** How a process ended and the last line of each stream, after its label or `it`. */
export function describeEndDetail(result: SupervisedProcessResult): string {
  const stdout = lastLine(result.stdout)
  const stderr = lastLine(result.stderr)
  return [
    `${describeTermination(result)}.`,
    stdout === undefined ? 'Nothing on stdout.' : `Last stdout line: ${JSON.stringify(stdout)}.`,
    stderr === undefined ? 'Nothing on stderr.' : `Last stderr line: ${JSON.stringify(stderr)}.`
  ].join(' ')
}

/** The process, how it ended and the last line of each stream: what a lane failure must name. */
export function describeProcessEnd(result: SupervisedProcessResult): string {
  return `${result.label} ${describeEndDetail(result)}`
}

/** The runtime a product phase booted on: what a native crash has to be read against. */
export interface ProductRuntimeFacts {
  node: string
  openssl: string
  platform: string
  arch: string
  /** `@prisma/client` as the product's lockfile pins it, or null when the lockfile names none. */
  prismaClient: string | null
  /** `binary` runs the Rust query engine in a child process; `library` loads it into node; `none` has no Rust engine (Prisma 7). */
  prismaEngine: 'binary' | 'library' | 'none' | 'unknown'
}

/**
 * Prisma before 7 ships a Rust query engine. Loaded into node as a Node-API library (the default), a crash
 * inside it is a crash of the API itself. The 1.0.0-beta API (Prisma 6.4.1) died on SIGSEGV twice in about a
 * hundred boots on the lane's Node 24, both times after Nest mapped its routes and before it listened: the
 * window of `PrismaService.$connect()`, where node loads that engine, and the only native code that runs
 * there (#1422). The binary engine runs the same engine in a child process, so the old product keeps its
 * code and its Prisma version, and an engine failure surfaces as a named Prisma error instead of a dead API.
 * Prisma 7 has no Rust engine.
 */
export function prismaEngineFor(prismaClient: string | null): Pick<ProductRuntimeFacts, 'prismaEngine'> & { env: NodeJS.ProcessEnv } {
  if (prismaClient === null) return { prismaEngine: 'unknown', env: {} }
  const major = Number.parseInt(prismaClient, 10)
  if (!Number.isInteger(major)) return { prismaEngine: 'unknown', env: {} }
  if (major >= 7) return { prismaEngine: 'none', env: {} }
  return { prismaEngine: 'binary', env: { PRISMA_CLIENT_ENGINE_TYPE: 'binary' } }
}

/** The `@prisma/client` version a package's lockfile pins, read before `npm ci` installs it. */
export async function lockedPrismaClientVersion(packageRoot: string): Promise<string | null> {
  try {
    const lock = JSON.parse(await readFile(join(packageRoot, 'package-lock.json'), 'utf8')) as { packages?: Record<string, { version?: unknown }> }
    const version = lock.packages?.['node_modules/@prisma/client']?.version
    return typeof version === 'string' ? version : null
  } catch {
    return null
  }
}

export function runtimeFacts(prismaClient: string | null, prismaEngine: ProductRuntimeFacts['prismaEngine']): ProductRuntimeFacts {
  return { node: process.version, openssl: process.versions.openssl, platform: process.platform, arch: process.arch, prismaClient, prismaEngine }
}

/** The processes and runtime of a product phase that failed, kept for the lane's failure artifacts. */
export interface ProductPhaseEvidence {
  phase: LifecyclePhase
  runtime: ProductRuntimeFacts
  processes: readonly SupervisedProcessResult[]
}

const evidenceByError = new WeakMap<object, ProductPhaseEvidence>()

export function attachProductPhaseEvidence<T>(error: T, evidence: ProductPhaseEvidence): T {
  if (typeof error === 'object' && error !== null) evidenceByError.set(error, evidence)
  return error
}

/** The evidence a failed product phase attached to its error, found anywhere in an error tree. */
export function findProductPhaseEvidence(error: unknown, seen = new Set<unknown>()): ProductPhaseEvidence | undefined {
  if (typeof error !== 'object' || error === null || seen.has(error)) return undefined
  seen.add(error)
  const own = evidenceByError.get(error)
  if (own) return own
  if (error instanceof AggregateError) {
    for (const inner of error.errors) {
      const found = findProductPhaseEvidence(inner, seen)
      if (found) return found
    }
  }
  return findProductPhaseEvidence((error as { cause?: unknown }).cause, seen)
}

/** The JSON summary of each process of a failed phase: signal, raw status and last lines, never the full log. */
export function summarizeProcesses(processes: readonly SupervisedProcessResult[]): unknown[] {
  return processes.map((result) => ({
    label: result.label,
    status: result.status,
    signal: result.signal,
    terminationSignal: terminationSignal(result)?.name ?? null,
    lastStdoutLine: lastLine(result.stdout) ?? null,
    lastStderrLine: lastLine(result.stderr) ?? null,
    outputTruncated: result.outputTruncated,
    startedAt: result.startedAt,
    finishedAt: result.finishedAt
  }))
}
