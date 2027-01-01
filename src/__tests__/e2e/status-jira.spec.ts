import { execFile } from 'child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'fs'
import path from 'path'
import { promisify } from 'util'

import { addAccount, buildSandbox, CLASSIC, clearAccounts, expectNoPrivate, manifestOf, removeSandbox, type Sandbox, SCOPED, seen, serveSite, type Site, siteOf } from '../helpers/jira-site-stub'
import { sandboxGitEnv } from '../helpers/pushed-git-sandbox'

/**
 * `sf status` on a Jira project (#1582, AC-6, TC-BRD-032): the built command and the adapter it ships, on the stub site. HOME, the keychain and `curl` are
 * those of the sandbox, for what the command starts too: no real credential is looked for and nothing leaves the machine.
 */
jest.setTimeout(180_000)

const execFileP = promisify(execFile)
const SF = path.resolve(__dirname, '../../../bin/sf.js')
const ACCOUNT = 'acme-label'
const FORMS = [[], ['--json'], ['--agent-friendly']]

let s: Sandbox
let site: Site
beforeEach(async () => {
  s = await buildSandbox()
  site = siteOf('team-managed', 'solo')
  writeManifest({ skillsAccounts: { jira: ACCOUNT } })
})
afterEach(() => removeSandbox(s))

function writeManifest(more: Record<string, unknown>, tool = 'jira'): void {
  const { workflow } = manifestOf('solo')
  writeFileSync(path.join(s.project, '.saasfoundry.json'), JSON.stringify({ version: '1.6.0', manifestVersion: 99, structure: 'cli', projectName: 'acme', workflow: { ...workflow, tool }, ...more }))
}

/** Runs `sf status`. Whatever it says, it names no account, site, email or token, and starts nothing with one in its arguments. */
async function status(args: string[], credentials: Record<string, string> = {}): Promise<{ code: number; stdout: string; requests: string[]; ms: number }> {
  const clean = Object.fromEntries(Object.entries(sandboxGitEnv()).filter(([name]) => !/^(ATLASSIAN|JIRA|SF|GITHUB)_|_proxy$/i.test(name)))
  const env = { ...clean, ...(await serveSite(s, site, credentials)), NO_COLOR: '1', SF_SKILL_NO_WARN: '1', SF_CACHE_DIR: path.join(s.dir, 'cache') }
  const start = Date.now()
  const { code, stdout, stderr } = await execFileP(process.execPath, [SF, 'status', ...args], { cwd: s.project, env, timeout: 120_000 }).then(
    (run) => ({ code: 0, ...run }),
    (error: { code?: number; stdout: string; stderr: string }) => ({ code: error.code ?? -1, stdout: error.stdout, stderr: error.stderr })
  )
  expectNoPrivate(stdout + stderr)
  expect(stdout + stderr).not.toContain(ACCOUNT)
  return { code, stdout, requests: seen(s).requests, ms: Date.now() - start }
}
interface Line {
  name: string
  status: string
  details: string | null
  remediation: string | null
}
const jiraLine = (stdout: string): Line | undefined => (JSON.parse(stdout) as { preconditions: Line[] }).preconditions.find(({ name }) => name === 'jira-credentials')

describe('sf status --no-network', () => {
  it('names the source, in every form of the report, and sends nothing', async () => {
    const told = async (source: string, credentials: Record<string, string> = {}): Promise<void> => {
      for (const form of FORMS) {
        const { stdout, requests } = await status(['--no-network', ...form], credentials)
        expect(stdout).toContain(`credentials from ${source}, not tried (--no-network)`)
        expect(requests).toEqual([])
      }
    }
    await addAccount(s, ACCOUNT, CLASSIC)
    await told('the entry of `sf tools add atlassian`')
    await addAccount(s, ACCOUNT, CLASSIC, 'keychain')
    await told('the OS keychain')
    await told('the environment', SCOPED)
  })

  it('fails on an entry that is not 0600, and warns when there is none', async () => {
    await addAccount(s, ACCOUNT, CLASSIC)
    chmodSync(path.join(s.dir, 'home/.claude/credentials/atlassian', `${ACCOUNT}.env`), 0o644)
    const loose = await status(['--no-network', '--json'])
    expect([loose.code, jiraLine(loose.stdout)?.status, loose.requests]).toEqual([1, 'fail', []])

    await clearAccounts(s)
    const none = await status(['--no-network', '--json'])
    expect([jiraLine(none.stdout)?.status, none.requests]).toEqual(['warn', []])
  })
})

describe('sf status with the network', () => {
  it('runs whoami then verify, and says that Jira can carry the workflow', async () => {
    await addAccount(s, ACCOUNT, CLASSIC)
    for (const form of FORMS) {
      const { stdout, requests } = await status(form)
      expect(stdout).toContain('Jira answers, and the project can carry the workflow')
      expect(requests.slice(0, 3)).toEqual(['GET /rest/api/3/myself', 'GET /rest/api/3/project/PROJ', 'GET /rest/api/3/myself'])
      expect(requests.length).toBeGreaterThan(5)
    }
  })

  it('fails with the message of whoami when Jira refuses the token, and stops there', async () => {
    site.answers['GET /rest/api/3/myself'] = 401
    const { code, stdout, requests } = await status(['--json'], CLASSIC)
    expect(code).toBe(1)
    expect(jiraLine(stdout)).toMatchObject({ status: 'fail', details: expect.stringContaining('`whoami` did not pass: token expired or lacks a scope (HTTP 401)') })
    expect(requests).toEqual(['GET /rest/api/3/myself'])
  })

  it('fails with the names of the checks when the project cannot carry the workflow', async () => {
    site.permissions.EDIT_ISSUES = false
    const { code, stdout } = await status(['--json'], CLASSIC)
    expect(code).toBe(1)
    expect(jiraLine(stdout)).toMatchObject({ status: 'fail', details: expect.stringMatching(/cannot carry the workflow: permissions$/) })
  })

  it('says that Jira could not be read when it answers 500, and not that the project cannot carry the workflow', async () => {
    site.answers['GET /rest/api/3/mypermissions?projectKey=PROJ'] = 500
    const { code, stdout } = await status(['--json'], CLASSIC)
    expect(code).toBe(1)
    expect(jiraLine(stdout)).toMatchObject({ status: 'fail', details: expect.stringMatching(/Jira could not be read, so this is not known: permissions$/) })
    expect(stdout).not.toContain('cannot carry')
  })

  it.each([
    ['refuses its secret', 'exit 51'],
    ['gives an empty one', 'exit 0']
  ])('names the entry that was used when the keychain %s', async (_name, gives) => {
    await addAccount(s, ACCOUNT, CLASSIC)
    // It has the item, and only a command that asks for the secret (-w, lookup) meets the refusal
    for (const name of ['security', 'secret-tool']) {
      writeFileSync(path.join(s.bin, name), `#!/bin/bash\ncase " $* " in *" -w "*|*" lookup "*) ${gives} ;; esac\necho "[1]"\n`)
      chmodSync(path.join(s.bin, name), 0o755)
    }
    const used = await status(['--json'])
    expect(jiraLine(used.stdout)).toMatchObject({
      status: 'ok',
      details: expect.stringMatching(/^credentials from the entry of .* \(the OS keychain has some too, but its secret could not be used\)/)
    })

    await clearAccounts(s)
    const none = await status(['--json'])
    expect(jiraLine(none.stdout)).toMatchObject({
      status: 'fail',
      details: expect.stringMatching(/^the OS keychain has the credentials, but its secret could not be used; `whoami` did not pass: no Jira credentials found/)
    })
    expect(none.requests).toEqual([])
  })

  it('sends nothing when the entry is not 0600', async () => {
    await addAccount(s, ACCOUNT, CLASSIC)
    chmodSync(path.join(s.dir, 'home/.claude/credentials/atlassian', `${ACCOUNT}.env`), 0o640)
    const { code, stdout, requests } = await status(['--json'])
    expect([code, jiraLine(stdout)?.status, requests]).toEqual([1, 'fail', []])
  })

  it('does not wait for a Jira that never answers, and leaves nothing running', async () => {
    writeFileSync(path.join(s.bin, 'curl'), `#!/bin/bash\necho $$ > "${s.dir}/hanging"\nexec /bin/sleep 170\n`)
    const { code, stdout, ms } = await status(['--json'], CLASSIC)
    expect(code).toBe(1)
    expect(jiraLine(stdout)).toMatchObject({ status: 'fail', details: expect.stringContaining('`whoami` did not pass: no answer in 30 s') })
    expect(ms).toBeLessThan(90_000)
    expect(existsSync(path.join(s.dir, 'hanging'))).toBe(true)
    const pid = Number(readFileSync(path.join(s.dir, 'hanging'), 'utf8'))
    expect(() => process.kill(pid, 0)).toThrow()
  })
})

describe('a project that is not on Jira', () => {
  it('has no line of it, and starts nothing of it', async () => {
    writeManifest({ skillsAccounts: { jira: ACCOUNT } }, 'github-projects')
    await addAccount(s, ACCOUNT, CLASSIC)
    for (const form of FORMS) {
      const { stdout, requests } = await status(['--no-network', ...form], CLASSIC)
      // The report names the skill the sandbox installs and the folder of the sandbox
      const told = stdout
        .split(s.dir)
        .join('')
        .replace(/sf-tool-jira/g, '')
      expect(told).not.toMatch(/jira/i)
      expect(requests).toEqual([])
      expect(existsSync(path.join(s.log, 'jq'))).toBe(false)
    }
  })
})
