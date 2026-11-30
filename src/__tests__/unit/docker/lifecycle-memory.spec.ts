import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  formatMemorySample,
  isMemoryTight,
  parseMeminfo,
  parseMemoryEvents,
  parseMemoryStat,
  parsePressure,
  parseProcessStatus,
  readMemorySample,
  readMemorySamples,
  recordMemorySample,
  summarizePhaseMemory,
  type MemorySample
} from '../../../../tests/docker/lifecycle/memory'
import { finishLifecyclePhase, startLifecyclePhase } from '../../../../tests/docker/lifecycle/timings'

// The memory evidence of a lifecycle lane (#1279): a hosted runner lost in the web E2E step left
// no artifact, so whether the machine ran out of memory has to be readable from the live log.
jest.setTimeout(60_000)

const REPO_ROOT = resolve(__dirname, '../../../..')
const WATCHER = join(REPO_ROOT, 'tests', 'docker', 'lifecycle', 'memory-watch.ts')

const MEMINFO = [
  'MemTotal:       16374540 kB',
  'MemFree:          812344 kB',
  'MemAvailable:    2097152 kB',
  'Shmem:            524288 kB',
  'SwapTotal:       4194300 kB',
  'SwapFree:        3145728 kB',
  ''
].join('\n')
const PRESSURE = ['some avg10=12.50 avg60=3.10 avg300=0.80 total=123456', 'full avg10=4.25 avg60=1.00 avg300=0.20 total=65432', ''].join('\n')

async function fakeMachine(root: string, options: { limit?: string; oomKill?: number } = {}): Promise<{ procRoot: string; cgroupRoot: string }> {
  const procRoot = join(root, 'proc')
  const cgroupRoot = join(root, 'cgroup')
  await mkdir(join(procRoot, 'pressure'), { recursive: true })
  await mkdir(cgroupRoot, { recursive: true })
  await writeFile(join(procRoot, 'meminfo'), MEMINFO)
  await writeFile(join(procRoot, 'pressure', 'memory'), PRESSURE)
  const processes: [string, string][] = [
    ['101', 'Name:\tchrome\nVmRSS:\t  614400 kB\n'],
    ['102', 'Name:\tchrome\nVmRSS:\t  409600 kB\n'],
    ['103', 'Name:\tnode\nVmRSS:\t  716800 kB\n'],
    ['104', 'Name:\tpostgres\nVmRSS:\t  102400 kB\n'],
    ['105', 'Name:\tWebKitWebProcess\nVmRSS:\t  204800 kB\n'],
    // A kernel thread has no VmRSS line; it is skipped.
    ['2', 'Name:\tkthreadd\n']
  ]
  for (const [pid, status] of processes) {
    await mkdir(join(procRoot, pid), { recursive: true })
    await writeFile(join(procRoot, pid, 'status'), status)
    // The command line is never read: a sample must not carry paths or credentials.
    await writeFile(join(procRoot, pid, 'cmdline'), '/home/runner/secret-path\0--token=must-not-leak\0')
  }
  await mkdir(join(procRoot, 'self'), { recursive: true })
  await writeFile(join(cgroupRoot, 'memory.current'), `${6 * 1024 * 1024 * 1024}\n`)
  await writeFile(join(cgroupRoot, 'memory.peak'), `${7 * 1024 * 1024 * 1024}\n`)
  await writeFile(join(cgroupRoot, 'memory.max'), `${options.limit ?? 'max'}\n`)
  await writeFile(join(cgroupRoot, 'memory.events'), `low 0\nhigh 0\nmax 3\noom 1\noom_kill ${options.oomKill ?? 0}\noom_group_kill 0\n`)
  await writeFile(join(cgroupRoot, 'memory.stat'), `anon ${4 * 1024 * 1024 * 1024}\nfile ${2 * 1024 * 1024 * 1024}\nkernel 1048576\nshmem 0\n`)
  return { procRoot, cgroupRoot }
}

function sample(at: string, availableMiB: number, currentMiB: number, fullAvg10 = 0, oomKill = 0): MemorySample {
  return {
    at,
    host: { totalMiB: 16_000, availableMiB, swapTotalMiB: 0, swapFreeMiB: 0, shmemMiB: 0 },
    pressure: { someAvg10: 0, fullAvg10 },
    container: { currentMiB, oom: oomKill, oomKill },
    top: []
  }
}

describe('lifecycle memory evidence', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-lifecycle-memory-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('parses the machine, pressure, cgroup and process sources', () => {
    expect(parseMeminfo(MEMINFO)).toEqual({ totalMiB: 15991, availableMiB: 2048, swapTotalMiB: 4096, swapFreeMiB: 3072, shmemMiB: 512 })
    expect(parseMeminfo('MemFree: 12 kB\n')).toBeUndefined()
    expect(parsePressure(PRESSURE)).toEqual({ someAvg10: 12.5, fullAvg10: 4.25 })
    expect(parsePressure('')).toBeUndefined()
    expect(parseMemoryEvents('oom 2\noom_kill 1\noom_group_kill 0\n')).toEqual({ oom: 2, oomKill: 1 })
    expect(parseMemoryEvents('')).toEqual({ oom: 0, oomKill: 0 })
    expect(parseMemoryStat('anon 1073741824\nfile 536870912\nfile_mapped 1024\n')).toEqual({ anonMiB: 1024, fileMiB: 512 })
    expect(parseMemoryStat('')).toEqual({})
    expect(parseProcessStatus('Name:\tchrome\nVmRSS:\t  102400 kB\n')).toEqual({ name: 'chrome', rssMiB: 100 })
    expect(parseProcessStatus('Name:\tkworker/0:1\n')).toBeUndefined()
  })

  it('reads one sample with the largest processes grouped by name, and no command line', async () => {
    const sources = await fakeMachine(root, { limit: String(14 * 1024 * 1024 * 1024), oomKill: 1 })
    const value = readMemorySample({ ...sources, now: () => new Date('2026-11-28T15:52:40.000Z') })
    expect(value).toEqual({
      at: '2026-11-28T15:52:40.000Z',
      host: { totalMiB: 15991, availableMiB: 2048, swapTotalMiB: 4096, swapFreeMiB: 3072, shmemMiB: 512 },
      pressure: { someAvg10: 12.5, fullAvg10: 4.25 },
      container: { currentMiB: 6144, anonMiB: 4096, fileMiB: 2048, peakMiB: 7168, limitMiB: 14336, oom: 1, oomKill: 1 },
      top: [
        { name: 'chrome', rssMiB: 1000 },
        { name: 'node', rssMiB: 700 },
        { name: 'WebKitWebProcess', rssMiB: 200 }
      ]
    })
    const line = formatMemorySample(value)
    expect(line).toBe(
      '[sf-memory] 15:52:40Z · host available 2.0/15.6 GiB, swap used 1.0/4.0 GiB, shm 0.5 GiB · psi some 12.50% full 4.25% · container 6.0 (anon 4.0, file 2.0, peak 7.0) GiB of 14.0 GiB, oom_kill 1 · top chrome 1.0, node 0.7, WebKitWebProcess 0.2 GiB'
    )
    expect(line).not.toMatch(/secret-path|must-not-leak/)
    expect(JSON.stringify(value)).not.toMatch(/secret-path|must-not-leak/)
  })

  it('says "no limit" for an unlimited cgroup and degrades to what a machine exposes', async () => {
    const sources = await fakeMachine(root)
    expect(formatMemorySample(readMemorySample(sources))).toContain('GiB of no limit, oom_kill 0')
    // macOS, or a cgroup v1 host: no source at all is still a sample, never an exception.
    const empty = readMemorySample({ procRoot: join(root, 'missing-proc'), cgroupRoot: join(root, 'missing-cgroup'), now: () => new Date('2026-11-28T00:00:00.000Z') })
    expect(empty).toEqual({ at: '2026-11-28T00:00:00.000Z', top: [] })
    expect(formatMemorySample(empty)).toBe('[sf-memory] 00:00:00Z')
  })

  it('samples faster when memory is tight', () => {
    expect(isMemoryTight(sample('2026-11-28T00:00:00.000Z', 8_000, 4_000))).toBe(false)
    expect(isMemoryTight(sample('2026-11-28T00:00:00.000Z', 3_000, 4_000))).toBe(true)
    expect(isMemoryTight(sample('2026-11-28T00:00:00.000Z', 8_000, 4_000, 1.5))).toBe(true)
    expect(isMemoryTight({ ...sample('2026-11-28T00:00:00.000Z', 8_000, 9_000), container: { currentMiB: 9_000, limitMiB: 10_000, oom: 0, oomKill: 0 } })).toBe(true)
    // A cgroup full of reclaimable page cache is not short of memory.
    expect(isMemoryTight({ ...sample('2026-11-28T00:00:00.000Z', 8_000, 9_000), container: { currentMiB: 9_000, anonMiB: 3_000, fileMiB: 6_000, limitMiB: 10_000, oom: 0, oomKill: 0 } })).toBe(false)
  })

  it('summarizes a phase from the samples inside its window only', () => {
    const samples = [
      sample('2026-11-28T10:00:00.000Z', 1_000, 15_000, 50, 1),
      sample('2026-11-28T10:01:00.000Z', 9_000, 5_000, 0.5),
      sample('2026-11-28T10:02:00.000Z', 6_000, 8_000, 2),
      sample('2026-11-28T10:03:00.000Z', 500, 15_500, 80, 2)
    ]
    expect(summarizePhaseMemory(samples, '2026-11-28T10:00:30.000Z', '2026-11-28T10:02:30.000Z')).toEqual({
      samples: 2,
      minHostAvailableMiB: 6_000,
      peakContainerMiB: 8_000,
      maxPressureFullAvg10: 2,
      oomKill: 0
    })
    expect(summarizePhaseMemory(samples, '2026-11-28T11:00:00.000Z', '2026-11-28T11:01:00.000Z')).toBeUndefined()
  })

  it('records the phase memory in the timing document', () => {
    const phase = startLifecyclePhase('web E2E suite in CI mode')
    const finished = finishLifecyclePhase(phase, 'passed', (startedAt, finishedAt) => {
      expect(Date.parse(finishedAt)).toBeGreaterThanOrEqual(Date.parse(startedAt))
      return { samples: 3, minHostAvailableMiB: 4_000, peakContainerMiB: 9_000, maxPressureFullAvg10: 0, oomKill: 0 }
    })
    expect(finished).toMatchObject({ name: 'web E2E suite in CI mode', status: 'passed', memory: { samples: 3, peakContainerMiB: 9_000 } })
    expect(finishLifecyclePhase(phase, 'passed', () => undefined)).not.toHaveProperty('memory')
    expect(finishLifecyclePhase(phase, 'failed')).not.toHaveProperty('memory')
  })

  it('appends samples a kill can cut, and reads back the whole ones', async () => {
    const sources = await fakeMachine(root)
    const file = join(root, 'artifacts', 'memory', 'new-multirepo.jsonl')
    const printed: string[] = []
    recordMemorySample(file, sources, (line) => printed.push(line))
    recordMemorySample(file, sources, (line) => printed.push(line))
    await writeFile(file, `${await readFile(file, 'utf8')}{"at":"2026-11-28T10:0`, 'utf8')
    expect(printed).toHaveLength(2)
    expect(printed.every((line) => line.startsWith('[sf-memory] '))).toBe(true)
    const samples = readMemorySamples(file)
    expect(samples).toHaveLength(2)
    expect(samples[0].container).toMatchObject({ currentMiB: 6144 })
    expect(readMemorySamples(join(root, 'absent.jsonl'))).toEqual([])
  })

  it('runs the sampler as a process that prints live lines and stops on SIGTERM', async () => {
    const sources = await fakeMachine(root)
    const file = join(root, 'memory', 'samples.jsonl')
    const child = spawn(process.execPath, ['--import', 'tsx', WATCHER, '--file', file, '--interval-ms', '50', '--proc-root', sources.procRoot, '--cgroup-root', sources.cgroupRoot], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    const deadline = Date.now() + 30_000
    while (readMemorySamples(file).length < 3 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50))
    const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)))
    child.kill('SIGTERM')
    expect(await exited).toBe(0)
    expect(stderr).toBe('')
    expect(readMemorySamples(file).length).toBeGreaterThanOrEqual(3)
    const lines = stdout.trim().split('\n')
    expect(lines.length).toBeGreaterThanOrEqual(3)
    expect(lines.every((line) => line.startsWith('[sf-memory] ') && line.includes('container 6.0 (anon 4.0, file 2.0, peak 7.0) GiB of no limit'))).toBe(true)
  })

  it('stops on its own once the lane that started it is gone', async () => {
    const sources = await fakeMachine(root)
    const file = join(root, 'memory', 'orphan.jsonl')
    const launcher = join(root, 'launcher.cjs')
    await writeFile(
      launcher,
      [
        "const { spawn } = require('node:child_process')",
        `const child = spawn(process.execPath, ['--import', 'tsx', ${JSON.stringify(WATCHER)}, '--file', ${JSON.stringify(file)}, '--interval-ms', '50', '--proc-root', ${JSON.stringify(sources.procRoot)}, '--cgroup-root', ${JSON.stringify(sources.cgroupRoot)}], { stdio: 'ignore', detached: true })`,
        'console.log(child.pid)',
        'child.unref()',
        // The lane is gone once the first sample is written: the watcher must notice and exit.
        `const wait = setInterval(() => { try { if (require('node:fs').statSync(${JSON.stringify(file)}).size > 0) { clearInterval(wait); process.exit(0) } } catch {} }, 20)`
      ].join('\n')
    )
    const pid = await new Promise<number>((done, fail) => {
      const parent = spawn(process.execPath, [launcher], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'inherit'] })
      let output = ''
      parent.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()))
      parent.once('exit', (code) => (code === 0 ? done(Number(output.trim())) : fail(new Error(`launcher exited ${code}`))))
    })
    const alive = (): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const deadline = Date.now() + 30_000
    while (alive() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50))
    const orphaned = alive()
    if (orphaned) process.kill(pid, 'SIGKILL')
    expect(orphaned).toBe(false)
  })
})
