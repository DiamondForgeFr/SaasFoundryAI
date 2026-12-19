import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'

const CLI = path.resolve(__dirname, '../../../../.claude/skills/sf-tool-github-projects/github-projects-cli.sh')
const BASH = '/bin/bash'

interface Sandbox {
  dir: string
  env: NodeJS.ProcessEnv
  logPath: string
  statePath: string
  cleanup: () => Promise<void>
}

/**
 * A board with Status options "AI testing" and "Done", and issue #42 on it with the status `board` and the state `state`. The issue's state lives in a file:
 * `gh issue reopen` writes OPEN to it, unless FAKE_REOPEN_FAILS is set. The twin of `github-projects-cli.done-closes.spec.ts`, for the other way.
 */
async function sandbox(board: string, state: 'OPEN' | 'CLOSED'): Promise<Sandbox> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-gh-reopen-'))
  const binDir = path.join(dir, 'bin')
  const cacheDir = path.join(dir, 'cache')
  await mkdir(binDir, { recursive: true })
  await mkdir(cacheDir, { recursive: true })
  const logPath = path.join(dir, 'gh.log')
  const statePath = path.join(dir, 'state')
  writeFileSync(statePath, state)
  writeFileSync(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { projectUrl: 'https://github.com/orgs/FakeOrg/projects/42' } }))

  const shim = `#!/bin/bash
printf '%s\\n' "$*" >> '${logPath}'
case "$1 $2" in
  "repo view") echo "FakeOrg/FakeRepo" ;;
  "project view") echo '{"id":"PVT_FAKE"}' ;;
  "project field-list") echo '{"fields":[{"id":"PVTSSF_FAKE","name":"Status","options":[{"id":"opt_ai","name":"AI testing"},{"id":"opt_done","name":"Done"}]}]}' ;;
  "project item-edit") echo '{"id":"PVTI_FAKE"}' ;;
  "api graphql") echo '{"data":{"repository":{"issue":{"title":"T","state":"'"$(cat '${statePath}')"'","projectItems":{"nodes":[{"id":"PVTI_FAKE","project":{"number":42},"fieldValueByName":{"name":"${board}"}}]}}}}}' ;;
  "issue view") cat '${statePath}' ;;
  "issue reopen")
    [ -n "\${FAKE_REOPEN_FAILS:-}" ] && exit 1
    echo OPEN > '${statePath}' ;;
  "issue close") echo CLOSED > '${statePath}' ;;
  *) echo '{}' ;;
esac
`
  writeFileSync(path.join(binDir, 'gh'), shim)
  chmodSync(path.join(binDir, 'gh'), 0o755)
  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, SF_CACHE_DIR: cacheDir, PWD: dir }
  return { dir, env, logPath, statePath, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

async function run(box: Sandbox, status: string): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(BASH, [CLI, 'update-status', '42', status], { cwd: box.dir, env: box.env }, (error, stdout, stderr) => {
      resolve({ stdout, stderr, code: error ? Number(error.code) || 1 : 0 })
    })
  })
}

const log = (box: Sandbox) => readFileSync(box.logPath, 'utf8')
const state = (box: Sandbox) => readFileSync(box.statePath, 'utf8').trim()

// #1439 — Done means closed (#920), and leaving Done means open again: `sf workflow line move` brings a Done ticket back to AI testing when its work is applied
// again on an earlier line, and the milestone gate counts open tickets only.
describe('update-status away from Done reopens the issue (#1439)', () => {
  it('reopens a closed issue that leaves Done, and says so', async () => {
    const box = await sandbox('Done', 'CLOSED')
    try {
      const res = await run(box, 'AI testing')
      expect(res.code).toBe(0)
      expect(log(box)).toContain('issue reopen 42')
      expect(state(box)).toBe('OPEN')
      expect(res.stdout).toContain('✓ Issue #42 reopened')
    } finally {
      await box.cleanup()
    }
  })

  it('reads the status it leaves from the board, whatever the case it is written in', async () => {
    const box = await sandbox('done', 'CLOSED')
    try {
      expect((await run(box, 'AI testing')).code).toBe(0)
      expect(state(box)).toBe('OPEN')
    } finally {
      await box.cleanup()
    }
  })

  it('leaves alone an issue that is open already', async () => {
    const box = await sandbox('Done', 'OPEN')
    try {
      const res = await run(box, 'AI testing')
      expect(res.code).toBe(0)
      expect(log(box)).not.toContain('issue reopen')
      expect(res.stdout).not.toContain('reopened')
    } finally {
      await box.cleanup()
    }
  })

  it('fails, naming the issue, when it cannot reopen it', async () => {
    const box = await sandbox('Done', 'CLOSED')
    box.env.FAKE_REOPEN_FAILS = '1'
    try {
      const res = await run(box, 'AI testing')
      expect(res.code).not.toBe(0)
      expect(res.stderr).toContain('#42 left Done on the board but its issue is still closed')
      expect(res.stderr).toContain('gh issue reopen 42')
    } finally {
      await box.cleanup()
    }
  })

  it('reopens nothing for a ticket that was not Done, and nothing when the status stays Done', async () => {
    const working = await sandbox('AI testing', 'OPEN')
    try {
      expect((await run(working, 'AI testing')).code).toBe(0)
      expect(log(working)).not.toMatch(/issue (view|reopen)/)
    } finally {
      await working.cleanup()
    }
    const done = await sandbox('Done', 'CLOSED')
    try {
      expect((await run(done, 'Done')).code).toBe(0)
      expect(log(done)).not.toContain('issue reopen')
      expect(state(done)).toBe('CLOSED')
    } finally {
      await done.cleanup()
    }
  })
})
