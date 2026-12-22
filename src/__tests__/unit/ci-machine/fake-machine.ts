import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { RemoteResult, RemoteRunner, RunLimits } from '../../../ci/machine/remote'

/**
 * A machine that replays a synthetic fixture (`src/__tests__/fixtures/ci-machines/`, see its README: written by hand, never recorded from a real
 * machine). It stands behind the `RemoteRunner` interface, so that no spec starts `ssh`: it reads the script the analysis sends, finds the probes it
 * frames (the ids and the nonce are in the script) and answers each with the file of its id, framed the way the script says. Nothing here runs a command.
 */

export const FIXTURES_DIR = join(__dirname, '..', '..', 'fixtures', 'ci-machines')

/** What a probe answers when it is overridden: its output and status, or `null` for a command that is not there (127). */
export type ProbeAnswer = { text: string; exit?: number } | null

export interface Scenario {
  identify: string
  probes: Map<string, { text: string; exit: number }>
  samples: string[]
}

const MISSING = Symbol('missing')

function readText(path: string): string | typeof MISSING {
  return existsSync(path) ? readFileSync(path, 'utf8') : MISSING
}

/** The ids of the probes the machine has: every `<id>.txt` of its folder and every entry of its `exit-codes.json`. */
export function loadScenario(name: string): Scenario {
  const directory = join(FIXTURES_DIR, name)
  const exits: Record<string, number> = existsSync(join(directory, 'exit-codes.json')) ? JSON.parse(readFileSync(join(directory, 'exit-codes.json'), 'utf8')) : {}
  const probes = new Map<string, { text: string; exit: number }>()
  const ids = new Set<string>(Object.keys(exits))
  for (const id of [
    'nproc',
    'nproc-all',
    'cores',
    'memsize',
    'vmstat',
    'meminfo',
    'disk',
    'processes',
    'listening',
    'services',
    'docker',
    'podman',
    'sysstat',
    'host-cpanel',
    'host-plesk',
    'host-directadmin',
    'host-cloudlinux',
    'host-cagefs',
    'host-shell',
    'host-procs',
    'host-homes',
    'host-vhosts'
  ]) {
    if (existsSync(join(directory, `${id}.txt`))) ids.add(id)
  }
  for (const id of ids) {
    const text = readText(join(directory, `${id}.txt`))
    probes.set(id, { text: text === MISSING ? '' : text, exit: exits[id] ?? 0 })
  }
  const samples = readFileSync(join(directory, 'samples.txt'), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
  return { identify: readFileSync(join(directory, 'identify.txt'), 'utf8'), probes, samples }
}

export interface FakeMachineOptions {
  /** Replaces the answer of a probe by id (`identify` and `sample` included, the latter replacing every sample). `null` is a command that is not there. */
  overrides?: Record<string, ProbeAnswer>
  /** Replaces the lines the samples are taken from. */
  samples?: string[]
  /** Text written before the first frame, as a login banner or a message of the day would. */
  preamble?: string
  /** Text written after the last frame. */
  epilogue?: string
  /** Rewrites what the session returns, for the specs that need a failure, a cut or a stream of the wrong size. */
  transform?: (result: RemoteResult, call: number, script: string) => RemoteResult
  /** Ends the stream after this many frames of the second session, with no end marker for the last (a session cut in the middle of a probe). */
  cutAfterFrames?: number
}

export interface FakeMachine extends RemoteRunner {
  /** The scripts the analysis sent, in order. */
  scripts: string[]
  limits: RunLimits[]
}

const BEGIN = /echo "@@SF:BEGIN:([0-9a-f]{24}):([a-z0-9.-]{1,32})"/g

/** The ids of the frames of a script, in order, with the nonce it carries. */
export function framesOfScript(script: string): { nonce: string; ids: string[] } {
  const found = [...script.matchAll(BEGIN)]
  return { nonce: found[0]?.[1] ?? '', ids: found.map((match) => match[2]) }
}

export function fakeMachine(name: string, options: FakeMachineOptions = {}): FakeMachine {
  const scenario = loadScenario(name)
  const scripts: string[] = []
  const limits: RunLimits[] = []
  const samples = options.samples ?? scenario.samples
  return {
    scripts,
    limits,
    async run(script, limit) {
      const call = scripts.length
      scripts.push(script)
      limits.push(limit)
      const { nonce, ids } = framesOfScript(script)
      let taken = 0
      const parts: string[] = options.preamble === undefined ? [] : [options.preamble]
      ids.forEach((id, index) => {
        if (options.cutAfterFrames !== undefined && index > options.cutAfterFrames) return
        parts.push(`@@SF:BEGIN:${nonce}:${id}\n`)
        const override = options.overrides !== undefined && id in options.overrides ? options.overrides[id] : undefined
        let answer: { text: string; exit: number }
        if (override === null) answer = { text: '', exit: 127 }
        else if (override !== undefined) answer = { text: override.text, exit: override.exit ?? 0 }
        else if (id === 'identify') answer = { text: scenario.identify, exit: 0 }
        else if (id === 'sample') {
          answer = { text: `${samples[taken % samples.length]}\n`, exit: 0 }
          taken += 1
        } else answer = scenario.probes.get(id) ?? { text: '', exit: 127 }
        parts.push(answer.text)
        if (options.cutAfterFrames !== undefined && index === options.cutAfterFrames) return
        parts.push(`@@SF:END:${nonce}:${id}:${answer.exit}\n`)
      })
      if (options.epilogue !== undefined) parts.push(options.epilogue)
      const result: RemoteResult = { stdout: parts.join(''), exitCode: 0, timedOut: false, truncated: false, failure: null }
      return options.transform === undefined ? result : options.transform(result, call, script)
    }
  }
}

/** A runner factory the analysis can be given, that counts how often it was asked to build one. */
export function countingFactory(runner: RemoteRunner): { factory: () => RemoteRunner; built: () => number } {
  let built = 0
  return {
    factory: () => {
      built += 1
      return runner
    },
    built: () => built
  }
}

/** The nonce a spec gives the analysis, so that the replay and the assertions know it. */
export const NONCE = '0123456789abcdef01234567'
