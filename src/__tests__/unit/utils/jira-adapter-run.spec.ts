import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const mockAdapter = { path: '' }
jest.mock('../../../utils/board-adapter-contract', () => ({ ...jest.requireActual('../../../utils/board-adapter-contract'), templateAdapterPath: () => mockAdapter.path }))

import { runJiraAdapter, type JiraCandidate } from '../../../utils/jira-adapter-run'

// #1577 — the candidate manifest lives in a private folder that is gone when the adapter ends, whatever ended it
const CANDIDATE: JiraCandidate = { workflow: { tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' }, statuses: [], issueTypes: [], jira: undefined }, skillsAccounts: { jira: 'work' } }

describe('runJiraAdapter', () => {
  let dir: string
  const log = () => join(dir, 'log')
  /** The folder the adapter was given, from its --manifest argument. */
  const folder = () =>
    readFileSync(log(), 'utf8')
      .split('\n')[0]
      .replace(/\/manifest\.json$/, '')
  const adapter = (...lines: string[]) => writeFileSync(mockAdapter.path, ['#!/bin/bash', `printf '%s\\n' "$4" > "${log()}"`, ...lines, ''].join('\n'))

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sf-adapter-run-'))
    mockAdapter.path = join(dir, 'jira-cli.sh')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('gives the adapter the candidate alone, readable by its owner only, in the project folder', async () => {
    adapter('printf "%s|" "$1" "$2" "$3" "$PWD"', 'ls -ld "$(dirname "$4")" "$4" | cut -c1-10 | tr "\\n" "|"', 'cat "$4"', 'echo note >&2')
    const run = await runJiraAdapter(dir, 'verify', CANDIDATE)
    const [command, json, flag, cwd, folderMode, fileMode, content] = run.stdout.split('|')
    expect([command, json, flag, folderMode, fileMode]).toEqual(['verify', '--json', '--manifest', 'drwx------', '-rw-------'])
    expect(cwd.endsWith(dir.replace(/^\/private/, ''))).toBe(true)
    expect(JSON.parse(content)).toEqual(JSON.parse(JSON.stringify(CANDIDATE)))
    expect(run).toMatchObject({ code: 0, message: 'note' })
    expect(existsSync(folder())).toBe(false)
  })

  it.each([
    ['exit 2', 2],
    ['exit 1', 1],
    ['exit 127', 1],
    ['kill -9 $$', 1],
    ['kill -9 0', 1]
  ])('an adapter that ends with `%s` gives %i, and leaves no folder', async (end, code) => {
    adapter(end)
    expect((await runJiraAdapter(dir, 'describe', CANDIDATE)).code).toBe(code)
    expect(existsSync(folder())).toBe(false)
  })

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('on %s, stops the adapter and what it started, removes the folder, then passes the signal on', async (signal) => {
    adapter('sleep 60 &', `echo $! >> "${log()}"`, `touch "${join(dir, 'started')}"`, 'wait')
    const kill = jest.spyOn(process, 'kill')
    const passed: unknown[] = []
    kill.mockImplementation(((pid: number, name: string) => {
      if (pid === process.pid) return passed.push([name, existsSync(folder())]) > 0
      return realKill(pid, name)
    }) as never)
    const said = jest.fn()
    const listeners = process.listenerCount(signal)
    try {
      const run = runJiraAdapter(dir, 'verify', CANDIDATE, said)
      while (!existsSync(join(dir, 'started'))) await new Promise((resolve) => setTimeout(resolve, 20))
      expect(readdirSync(folder())).toEqual(['manifest.json'])
      process.emit(signal, signal)
      expect(passed).toEqual([[signal, false]])
      expect(said).toHaveBeenCalledTimes(1)
      expect((await run).code).toBe(1)
      const child = Number(readFileSync(log(), 'utf8').split('\n')[1])
      await expect(gone(child)).resolves.toBe(true)
      expect(process.listenerCount(signal)).toBe(listeners)
    } finally {
      kill.mockRestore()
    }
  })
})

const realKill = process.kill.bind(process)
async function gone(pid: number): Promise<boolean> {
  for (let tries = 0; tries < 250; tries++) {
    try {
      realKill(pid, 0)
    } catch {
      return true
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}
