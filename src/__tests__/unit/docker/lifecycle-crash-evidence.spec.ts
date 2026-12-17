import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  attachProductPhaseEvidence,
  describeProcessEnd,
  findProductPhaseEvidence,
  lastLine,
  lockedPrismaClientVersion,
  prismaEngineFor,
  runtimeFacts,
  summarizeProcesses,
  terminationSignal
} from '../../../../tests/docker/lifecycle/crash-evidence'
import type { SupervisedProcessResult } from '../../../../tests/docker/lifecycle/types'

function ended(status: number | null, signal: NodeJS.Signals | null, stdout = '', stderr = ''): SupervisedProcessResult {
  return {
    label: 'before-update api',
    pid: 1,
    status,
    signal,
    stdout,
    stderr,
    outputBytes: stdout.length + stderr.length,
    outputTruncated: false,
    fatalEvents: [],
    startedAt: new Date(0).toISOString(),
    finishedAt: new Date(1).toISOString()
  }
}

describe('lifecycle crash evidence (#1422)', () => {
  it('reads a signal re-raised by the npm script shell as 128 + N, and a signal the lane received itself', () => {
    expect(terminationSignal(ended(139, null))).toEqual({ name: 'SIGSEGV', via: 'shell-status' })
    expect(terminationSignal(ended(134, null))).toEqual({ name: 'SIGABRT', via: 'shell-status' })
    expect(terminationSignal(ended(null, 'SIGKILL'))).toEqual({ name: 'SIGKILL', via: 'signal' })
    expect(terminationSignal(ended(1, null))).toBeUndefined()
    expect(terminationSignal(ended(0, null))).toBeUndefined()
    expect(terminationSignal(ended(255, null))).toBeUndefined()
  })

  it('names the process, the way it ended and the last line of each stream', () => {
    expect(describeProcessEnd(ended(139, null, '\u001b[32mStarting\u001b[39m\nMapped {/api/health, GET} route\n\n', 'Segmentation fault (core dumped)\n'))).toBe(
      'before-update api crashed on SIGSEGV (status=139, signal=null: the npm script shell reports signal 11 as 128 + 11). ' +
        'Last stdout line: "Mapped {/api/health, GET} route". Last stderr line: "Segmentation fault (core dumped)".'
    )
    expect(describeProcessEnd(ended(1, null))).toBe('before-update api exited (status=1, signal=null). Nothing on stdout. Nothing on stderr.')
    expect(describeProcessEnd(ended(null, 'SIGTERM', 'bye'))).toMatch(/^before-update api was killed by SIGTERM \(status=null, signal=SIGTERM\)\. Last stdout line: "bye"\./)
  })

  it('bounds a last line', () => {
    expect(lastLine('x'.repeat(1000))).toHaveLength(401)
    expect(lastLine('\n \n')).toBeUndefined()
  })

  it('runs a Prisma query engine out of process only where Prisma still ships one', () => {
    expect(prismaEngineFor('6.4.1')).toEqual({ prismaEngine: 'binary', env: { PRISMA_CLIENT_ENGINE_TYPE: 'binary' } })
    expect(prismaEngineFor('5.22.0').prismaEngine).toBe('binary')
    expect(prismaEngineFor('7.10.1')).toEqual({ prismaEngine: 'none', env: {} })
    expect(prismaEngineFor(null)).toEqual({ prismaEngine: 'unknown', env: {} })
    expect(prismaEngineFor('latest')).toEqual({ prismaEngine: 'unknown', env: {} })
  })

  it('reads the Prisma client version the lockfile pins, and nothing from a missing or foreign lockfile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sf-crash-evidence-'))
    try {
      await expect(lockedPrismaClientVersion(root)).resolves.toBeNull()
      await writeFile(join(root, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/@prisma/client': { version: '6.4.1' } } }))
      await expect(lockedPrismaClientVersion(root)).resolves.toBe('6.4.1')
      await writeFile(join(root, 'package-lock.json'), JSON.stringify({ packages: { '': { name: 'web' } } }))
      await expect(lockedPrismaClientVersion(root)).resolves.toBeNull()
      await writeFile(join(root, 'package-lock.json'), '{ not json')
      await expect(lockedPrismaClientVersion(root)).resolves.toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('finds the evidence of a failed phase anywhere in an error tree, and only there', () => {
    const evidence = { phase: 'before-update' as const, runtime: runtimeFacts('6.4.1', 'binary'), processes: [ended(139, null)] }
    const primary = attachProductPhaseEvidence(new Error('crashed'), evidence)
    expect(findProductPhaseEvidence(primary)).toBe(evidence)
    expect(findProductPhaseEvidence(new AggregateError([new Error('teardown'), primary], 'both'))).toBe(evidence)
    expect(findProductPhaseEvidence(Object.assign(new Error('wrapped'), { cause: primary }))).toBe(evidence)
    expect(findProductPhaseEvidence(new Error('unrelated'))).toBeUndefined()
    expect(findProductPhaseEvidence('not an error')).toBeUndefined()
  })

  it('summarizes each process without its full log', () => {
    const [summary] = summarizeProcesses([ended(139, null, 'a\nlast out', 'Segmentation fault (core dumped)')]) as Record<string, unknown>[]
    expect(summary).toEqual(
      expect.objectContaining({ label: 'before-update api', status: 139, signal: null, terminationSignal: 'SIGSEGV', lastStdoutLine: 'last out', lastStderrLine: 'Segmentation fault (core dumped)' })
    )
    expect(summary).not.toHaveProperty('stdout')
  })
})
