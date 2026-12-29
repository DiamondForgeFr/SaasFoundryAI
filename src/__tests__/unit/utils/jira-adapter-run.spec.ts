import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const mockAdapter = { path: '' }
jest.mock('../../../utils/board-adapter-contract', () => ({ ...jest.requireActual('../../../utils/board-adapter-contract'), templateAdapterPath: () => mockAdapter.path }))

import { createJiraProject, planJiraProject, runJiraAdapter, type JiraCandidate } from '../../../utils/jira-adapter-run'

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

// #1581 — a creation cannot be asked twice, so what the adapter did not say is never read as "nothing was created"
describe('createJiraProject', () => {
  let dir: string
  const REPORT = { provisionVersion: 1, project: null, statuses: [], removed: null, left: null, warnings: [] }
  const adapter = (...lines: string[]) => writeFileSync(mockAdapter.path, ['#!/bin/bash', ...lines, ''].join('\n'))
  const create = (steps: string[] = []) => createJiraProject(dir, { name: 'My project', account: 'admin' }, CANDIDATE, (line) => steps.push(line), jest.fn())

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sf-adapter-run-'))
    mockAdapter.path = join(dir, 'jira-cli.sh')
    process.env.SF_WORKFLOW_ROUTED = 'provision'
  })
  afterEach(() => {
    delete process.env.SF_WORKFLOW_ROUTED
    rmSync(dir, { recursive: true, force: true })
  })

  it('alone gives the marker, which the reads take away from the environment, and the setup account is not in the candidate', async () => {
    adapter(`printf '%s|' "$SF_WORKFLOW_ROUTED" "$*" >> "${join(dir, 'log')}"`, `cat "\${@: -1}" >> "${join(dir, 'log')}"`, `echo >> "${join(dir, 'log')}"`)
    await runJiraAdapter(dir, 'describe', CANDIDATE)
    await planJiraProject(dir, { name: 'My project', account: 'admin' }, CANDIDATE, 'json')
    await create()
    const runs = readFileSync(join(dir, 'log'), 'utf8').trim().split('\n')
    expect(runs.map((line) => line.split('|')[0])).toEqual(['', '', 'provision'])
    expect(runs[1]).toContain('provision --name My project --account admin --dry-run --json --manifest')
    expect(runs[2]).toContain('provision --name My project --account admin --json --manifest')
    for (const line of runs) expect(line.split('|')[2]).not.toContain('admin')
  })

  it('gives the steps as they come, and the rest at the end', async () => {
    const steps: string[] = []
    adapter('echo "- Create project PROJ" >&2', 'echo "Error: no" >&2', `echo '${JSON.stringify({ ...REPORT, outcome: 'left' })}'`, 'exit 1')
    expect(await create(steps)).toMatchObject({ outcome: 'left', code: 1, message: 'Error: no' })
    expect(steps).toEqual(['- Create project PROJ'])
  })

  const SENT = 'echo "- Create project PROJ" >&2'
  it.each<[string, string[], string]>([
    ['killed after it sent the creation', [SENT, 'kill -9 $$'], 'unknown'],
    ['killed before it', ['echo "Error: x" >&2', 'kill -9 $$'], 'nothing'],
    ['that answers something else', [SENT, 'echo "{}"', 'exit 1'], 'unknown'],
    ['that says created and fails', [SENT, `echo '${JSON.stringify({ ...REPORT, outcome: 'created' })}'`, 'exit 1'], 'unknown'],
    ['that exits 0 and says nothing', ['exit 0'], 'unknown'],
    ['that says nothing was created and exits 0', [SENT, `echo '${JSON.stringify({ ...REPORT, outcome: 'nothing' })}'`], 'unknown']
  ])('an adapter %s gives %s', async (_case, lines, outcome) => {
    adapter(...lines)
    expect((await create()).outcome).toBe(outcome)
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
