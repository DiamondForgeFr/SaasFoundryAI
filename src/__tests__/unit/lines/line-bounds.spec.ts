import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { readBranches } from '../../../lines/branches'
import { fetchBranches, originSha } from '../../../lines/cut'
import { NO_PROMPT_ENV, runGit } from '../../../lines/git-call'
import { GH_TIMEOUT_MS, ghApiIn, ghTimeoutFor, type GhApi } from '../../../lines/protection'
import { memoisedReads } from '../../../lines/sync-run'

// #1438 review (P2, P7) — what bounds a call of the line commands: no git call asks for a password on a terminal that nobody watches, `--timeout`
// reaches the calls to the GitHub API without ever cutting a ruleset read short, and what the sync reads of the repository it reads once.

describe('no git call of the line commands asks for a password', () => {
  let dir: string
  let log: string
  let env: NodeJS.ProcessEnv

  /** A `git` that answers nothing and writes what `GIT_TERMINAL_PROMPT` was, one line per call. */
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'sf-bounds-'))
    log = path.join(dir, 'calls.log')
    const stub = path.join(dir, 'git')
    writeFileSync(stub, `#!/bin/sh\necho "prompt=\${GIT_TERMINAL_PROMPT-unset}" >> "${log}"\nexit 1\n`)
    chmodSync(stub, 0o755)
    env = { PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}`, HOME: dir }
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const prompts = (): string[] => {
    try {
      return readFileSync(log, 'utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }

  it('says no to a prompt in the one place every call goes through', () => {
    expect(NO_PROMPT_ENV).toEqual({ GIT_TERMINAL_PROMPT: '0' })

    runGit(dir, ['fetch', 'origin'], { env })

    expect(prompts()).toEqual(['prompt=0'])
  })

  it('overrides a terminal that is set to prompt', () => {
    runGit(dir, ['fetch', 'origin'], { env: { ...env, GIT_TERMINAL_PROMPT: '1' } })

    expect(prompts()).toEqual(['prompt=0'])
  })

  it('applies to the reads of the branches, of what origin has and to the fetch of the branches a run pushed', () => {
    readBranches(dir, { env })
    originSha(dir, 'milestone/1.7.0', { env })
    fetchBranches(dir, ['milestone/1.7.0', 'feature/1-x'], { env })

    expect(prompts().length).toBeGreaterThanOrEqual(3)
    expect(prompts().every((line) => line === 'prompt=0')).toBe(true)
  })

  it('fetches every branch of a push in one call, and nothing when there is none', () => {
    fetchBranches(dir, ['milestone/1.7.0', 'feature/1-x', 'feature/2-y'], { env })
    expect(prompts()).toHaveLength(1)

    fetchBranches(dir, [], { env })
    expect(prompts()).toHaveLength(1)
  })
})

describe('--timeout and the calls to the GitHub API', () => {
  it('is never less than 30 seconds for the GitHub API, and is what was asked when that is more', () => {
    expect(GH_TIMEOUT_MS).toBe(30_000)
    expect(ghTimeoutFor(1_000)).toBe(30_000)
    expect(ghTimeoutFor(15_000)).toBe(30_000)
    expect(ghTimeoutFor(120_000)).toBe(120_000)
  })

  it('cuts a call that does not answer within the time it was given', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sf-bounds-gh-'))
    try {
      const stub = path.join(dir, 'gh')
      writeFileSync(stub, '#!/bin/sh\nsleep 20\n')
      chmodSync(stub, 0o755)
      const api = ghApiIn(dir, { PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}` }, 300)

      await expect(api(['api', 'repos/example/lines'])).rejects.toThrow('gh did not answer within 0.3 s')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the reads of the GitHub API one sync makes', () => {
  const counting = (): { api: GhApi; calls: string[][] } => {
    const calls: string[][] = []
    const api: GhApi = async (args, input) => {
      calls.push(input === undefined ? args : [...args, `<input ${input}>`])
      return JSON.stringify({ path: args[3] ?? null })
    }
    return { api, calls }
  }

  it('asks once for the same path, whatever the number of lines that ask', async () => {
    const { api, calls } = counting()
    const reads = memoisedReads(api)
    const read = ['api', '--hostname', 'github.com', 'repos/example/lines/rulesets']

    const answers = await Promise.all([reads(read), reads(read), reads(read)])

    expect(calls).toEqual([read])
    expect(new Set(answers).size).toBe(1)
    await reads(['api', '--hostname', 'github.com', 'repos/example/lines'])
    expect(calls).toHaveLength(2)
  })

  it('remembers a failure too, so that a refused read is not asked again for every line', async () => {
    let asked = 0
    const reads = memoisedReads(async () => {
      asked += 1
      throw new Error('HTTP 403')
    })
    const read = ['api', '--hostname', 'github.com', 'repos/example/lines/rulesets']

    await expect(reads(read)).rejects.toThrow('HTTP 403')
    await expect(reads(read)).rejects.toThrow('HTTP 403')

    expect(asked).toBe(1)
  })

  it('never remembers a write, or a call that carries a flag or an input', async () => {
    const { api, calls } = counting()
    const reads = memoisedReads(api)

    await reads(['api', '--hostname', 'github.com', 'repos/example/lines/rulesets', '--input', '-'], '{}')
    await reads(['api', '--hostname', 'github.com', 'repos/example/lines/rulesets', '--input', '-'], '{}')
    await reads(['api', '--hostname', 'github.com', '--method', 'DELETE'])
    await reads(['api', '--hostname', 'github.com', '--method', 'DELETE'])

    expect(calls).toHaveLength(4)
  })
})
