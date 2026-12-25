import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { hostname, tmpdir } from 'os'
import { join } from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { queueStatusCommand } from '../../../commands/ci'

// #1575 — `sf ci queue status` names the ticket of a run as messages write it: `#12` for a number, the key as it is.

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))

describe('sf ci queue status', () => {
  let root: string
  let printed: string[]

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'sf-queue-status-')))
    execFileSync('git', ['init', '-q'], { cwd: root, env: cleanEnv })
    printed = []
    jest.spyOn(process, 'cwd').mockReturnValue(root)
    jest.spyOn(console, 'log').mockImplementation((line: string) => void printed.push(line))
  })
  afterEach(() => {
    jest.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  it.each<[string | undefined, string]>([
    ['1438', '#1438'],
    ['PROJ-1438', 'PROJ-1438'],
    ['holder', '#holder'],
    [undefined, 'checkout']
  ])('shows a run of ticket %j as %s, holding a slot and in line', async (ticket, name) => {
    const dir = join(root, '.git', 'saasfoundry', 'ci-queue')
    mkdirSync(dir, { recursive: true })
    const base = { v: 1, token: 't', pid: process.pid, host: hostname(), ticket, stage: 'suites', worktree: 'checkout' }
    writeFileSync(join(dir, 'slot-0.json'), JSON.stringify({ ...base, command: ['npm', 'test'], startedAt: Date.now() }) + '\n')
    writeFileSync(join(dir, `wait-${'a'.repeat(32)}.json`), JSON.stringify({ ...base, enqueuedAt: Date.now() }) + '\n')

    await queueStatusCommand()

    expect(printed).toContain(`  ${name} (suites, since 0 min): npm test`)
    expect(printed).toContain(`  1. ${name} (suites)`)
  })
})
