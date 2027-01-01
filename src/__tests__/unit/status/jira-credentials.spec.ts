import { checkJiraCredentials, collectJiraCredentials, JIRA_LIMIT_MS } from '../../../status/jira-credentials'
import type { SaaSFoundryManifest } from '../../../types'
import type { JiraAdapterRun } from '../../../utils/jira-adapter-run'

/** #1582, AC-6: what `sf status` makes of each answer of the Jira adapter. The adapter is replaced here; e2e/status-jira.spec.ts runs the shipped one. */
const ACCOUNT = 'acme-label'
const manifestWith = (tool: string, account: string | undefined = ACCOUNT): SaaSFoundryManifest =>
  ({ version: '1.6.0', structure: 'cli', projectName: 'acme', workflow: { tool }, ...(account ? { skillsAccounts: { jira: account } } : {}) }) as unknown as SaaSFoundryManifest

const said = (code: 0 | 2, stdout: unknown): JiraAdapterRun => ({ code, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), message: '' })
const died = (message: string): JiraAdapterRun => ({ code: 1, stdout: '', message })
const SLOW: JiraAdapterRun = { ...died('Error: the Jira adapter did not end in time'), timedOut: true }

const credentials = (state: string, source: string | null, detail: string | null = null, code: 0 | 2 = ['usable', 'not-opened'].includes(state) ? 0 : 2): JiraAdapterRun =>
  said(code, { credentialsVersion: 1, state, source, kind: null, detail })
const ENTRY = credentials('usable', 'credentials entry')
const SIGNED_IN = said(0, 'Token kind: classic\nCredentials: credentials entry\nProject access: yes (PROJ)\n')
const report = (...checks: [string, string, string?][]): Record<string, unknown> => ({
  verifyVersion: 1,
  ok: checks.every(([, status]) => status !== 'fail'),
  checks: checks.map(([name, status, reason]) => ({ name, status, reason }))
})
const VERIFIED = said(0, report(['mapping', 'pass'], ['project', 'pass']))

/** The line of the report, and the commands that ran with the time each was given. */
async function line(network: boolean, answers: Record<string, JiraAdapterRun>, account?: string) {
  const asked: [string, number][] = []
  const probe = (args: string[], timeoutMs: number): Promise<JiraAdapterRun> => {
    asked.push([args.join(' '), timeoutMs])
    return Promise.resolve(answers[args[0]] ?? died('Error: not expected'))
  }
  const jiraCredentials = await collectJiraCredentials('/nowhere', manifestWith('jira', account), { network, probe })
  const check = checkJiraCredentials({ checkedNetwork: network, jiraCredentials })
  return { check, asked, commands: asked.map(([command]) => command), text: JSON.stringify([jiraCredentials, check]) }
}

describe('sf status on a project that is not on Jira', () => {
  it.each(['github-projects', 'linear', 'notion', 'none'])('%s: asks nothing and says nothing', async (tool) => {
    const probe = jest.fn()
    expect(await collectJiraCredentials('/nowhere', manifestWith(tool), { network: true, probe })).toBeUndefined()
    expect(probe).not.toHaveBeenCalled()
    expect(checkJiraCredentials({ checkedNetwork: true })).toBeUndefined()
  })

  it('nor without a manifest', async () => {
    expect(await collectJiraCredentials('/nowhere', null, { network: true, probe: jest.fn() })).toBeUndefined()
  })
})

describe('sf status --no-network on a Jira project', () => {
  it.each([
    ['usable', 'environment', 'the environment'],
    ['not-opened', 'keychain', 'the OS keychain'],
    ['usable', 'credentials entry', 'the entry of `sf tools add atlassian`'],
    ['usable', '.env', 'the .env at the project root']
  ])('%s in %s: ok, with the source, and only `credentials` ran', async (state, source, told) => {
    const { check, commands } = await line(false, { credentials: credentials(state, source) })
    expect(check).toMatchObject({ name: 'jira-credentials', status: 'ok', details: `credentials from ${told}, not tried (--no-network)` })
    expect(commands).toEqual(['credentials --json'])
  })

  it('an entry that is not 0600: fail, with a command that runs as printed', async () => {
    const { check } = await line(false, { credentials: credentials('unsafe-mode', 'credentials entry') })
    expect(check).toMatchObject({ status: 'fail', details: expect.stringContaining('not mode 0600'), remediation: 'Run `chmod 600 ~/.claude/credentials/atlassian/*.env`.' })
  })

  it('nothing found: warn, with the two commands', async () => {
    const { check } = await line(false, { credentials: credentials('missing', null, 'skillsAccounts.jira of .saasfoundry.json names no account.') })
    expect(check).toMatchObject({ status: 'warn', details: 'no credentials found. skillsAccounts.jira of .saasfoundry.json names no account.' })
    expect(check?.remediation).toMatch(/`sf tools add atlassian <account>`.*`sf tools use jira <account>`/)
  })

  it('credentials that cannot be used: fail', async () => {
    const { check } = await line(false, { credentials: credentials('invalid', '.env', 'ATLASSIAN_EMAIL is missing from the .env') })
    expect(check).toMatchObject({ status: 'fail', details: expect.stringContaining('ATLASSIAN_EMAIL is missing from the .env') })
  })
})

describe('sf status with the network on a Jira project', () => {
  it('runs whoami then verify, within one time limit', async () => {
    const { check, asked } = await line(true, { credentials: ENTRY, whoami: SIGNED_IN, verify: VERIFIED })
    expect(asked.map(([command]) => command)).toEqual(['credentials --json', 'whoami', 'verify --json'])
    expect(JIRA_LIMIT_MS).toBeLessThanOrEqual(30_000)
    for (const [, limit] of asked) expect(limit).toBeLessThanOrEqual(JIRA_LIMIT_MS)
    expect(check).toMatchObject({ status: 'ok', details: 'credentials from the entry of `sf tools add atlassian`; Jira answers, and the project can carry the workflow' })
  })

  it('gives verify only the time whoami left', async () => {
    const now = jest.spyOn(Date, 'now')
    try {
      let clock = 1_000_000
      now.mockImplementation(() => clock)
      const limits: number[] = []
      const probe = (args: string[], timeoutMs: number): Promise<JiraAdapterRun> => {
        limits.push(timeoutMs)
        if (args[0] === 'whoami') clock += JIRA_LIMIT_MS - 5_000
        return Promise.resolve(args[0] === 'credentials' ? ENTRY : args[0] === 'whoami' ? SIGNED_IN : SLOW)
      }
      const jiraCredentials = await collectJiraCredentials('/nowhere', manifestWith('jira'), { network: true, probe })
      expect(limits.slice(1)).toEqual([JIRA_LIMIT_MS, 5_000])
      expect(checkJiraCredentials({ checkedNetwork: true, jiraCredentials })).toMatchObject({ status: 'fail', details: expect.stringContaining('`verify` did not pass: no answer in 30 s') })
    } finally {
      now.mockRestore()
    }
  })

  it('names what verify only warns about', async () => {
    const { check } = await line(true, { credentials: ENTRY, whoami: SIGNED_IN, verify: said(0, report(['mapping', 'pass'], ['token-scopes', 'warn'])) })
    expect(check).toMatchObject({ status: 'ok', details: expect.stringContaining('token-scopes') })
  })

  it.each([
    ['a refusal', died('Error: token expired or lacks a scope (HTTP 401). Stop and ask the developer for a new token.'), 'token expired or lacks a scope (HTTP 401)'],
    ['no answer', SLOW, 'no answer in 30 s'],
    ['lines that are not of the adapter', died('/home/someone/x.sh: line 3: broken\nError: could not reach Jira (curl exit 6)'), '`whoami` did not pass: could not reach Jira (curl exit 6)'],
    ['no reason at all', died('/home/someone/x.sh: line 3: broken'), 'gave no reason']
  ])('whoami fails with %s: fail, and verify does not run', async (_name, whoami, told) => {
    const { check, commands, text } = await line(true, { credentials: ENTRY, whoami, verify: VERIFIED })
    expect(check).toMatchObject({ status: 'fail', details: expect.stringContaining(told) })
    expect(commands).toEqual(['credentials --json', 'whoami'])
    expect(text).not.toContain('/home/')
  })

  it('verify fails: fail, with the names of the checks to fix and not of those that wait for them', async () => {
    const verify = said(2, report(['mapping', 'pass'], ['types', 'fail', 'missing'], ['transitions', 'fail', 'blocked']))
    const { check } = await line(true, { credentials: ENTRY, whoami: SIGNED_IN, verify })
    expect(check?.status).toBe('fail')
    expect(check?.details).toMatch(/cannot carry the workflow: types$/)
  })

  it('verify that could not run: fail, with its message', async () => {
    const { check } = await line(true, { credentials: ENTRY, whoami: SIGNED_IN, verify: died('Error: could not reach Jira (curl exit 28)') })
    expect(check).toMatchObject({ status: 'fail', details: expect.stringContaining('`verify` did not pass: could not reach Jira (curl exit 28)') })
  })

  it.each([
    ['unsafe-mode', 'credentials entry'],
    ['missing', null],
    ['invalid', 'environment']
  ])('credentials that are %s: fail, and nothing is sent', async (state, source) => {
    const { check, commands } = await line(true, { credentials: credentials(state, source), whoami: SIGNED_IN, verify: VERIFIED })
    expect(check?.status).toBe('fail')
    expect(commands).toEqual(['credentials --json'])
  })
})

describe('what to do about credentials that cannot be used', () => {
  it.each<[string | null, RegExp]>([
    // `sf tools add` leaves an entry that exists as it is
    ['credentials entry', /^Delete `~\/\.claude\/credentials\/atlassian\/<account>\.env`, then run `sf tools add atlassian <account>`/],
    ['environment', /^Set `ATLASSIAN_EMAIL`.* in the environment\.$/],
    ['.env', /^Set `ATLASSIAN_EMAIL`.* in the \.env at the project root\.$/],
    [null, /^Run `sf tools add atlassian <account>`, then `sf tools use jira <account>`/]
  ])('from %s', async (source, steps) => {
    for (const network of [false, true]) {
      const { check } = await line(network, { credentials: credentials('invalid', source, 'ATLASSIAN_EMAIL is missing') })
      expect(check).toMatchObject({ status: 'fail', remediation: expect.stringMatching(steps) })
    }
  })
})

describe('a check of verify that Jira gave no fact for', () => {
  const told = async (...checks: [string, string, string?][]) => (await line(true, { credentials: ENTRY, whoami: SIGNED_IN, verify: said(2, report(...checks)) })).check

  it('is a fail that says nothing against the project, and asks to try again', async () => {
    const check = await told(['permissions', 'fail', 'unreadable'], ['types', 'fail', 'blocked'])
    expect(check).toMatchObject({ status: 'fail', remediation: expect.stringContaining('could not be read, try again first') })
    expect(check?.details).toMatch(/Jira could not be read, so this is not known: permissions$/)
    expect(check?.details).not.toContain('cannot carry')
  })

  it('is told apart from what the project lacks', async () => {
    const check = await told(['permissions', 'fail', 'unreadable'], ['types', 'fail', 'missing'])
    expect(check?.details).toMatch(/cannot carry the workflow: types; Jira could not be read, so this is not known: permissions$/)
  })
})

describe('a keychain that has the item and does not give its secret', () => {
  const KEYCHAIN = credentials('not-opened', 'keychain')
  const signedInFrom = (source: string): JiraAdapterRun => ({ ...SIGNED_IN, stdout: SIGNED_IN.stdout.replace('credentials entry', source) })
  const details = async (whoami: JiraAdapterRun, verify = VERIFIED): Promise<string> => (await line(true, { credentials: KEYCHAIN, whoami, verify })).check?.details ?? ''
  const UNUSED = '(the OS keychain has some too, but its secret could not be used)'

  it.each([
    ['credentials entry', 'the entry of `sf tools add atlassian`'],
    ['.env', 'the .env at the project root']
  ])('names %s, which whoami used, whatever comes after', async (source, told) => {
    const start = `credentials from ${told} ${UNUSED}; `
    const whoami = signedInFrom(source)
    expect(await details(whoami)).toBe(`${start}Jira answers, and the project can carry the workflow`)
    expect(await details(whoami, said(2, report(['types', 'fail', 'missing'])))).toContain(start)
    expect(await details(whoami, died('Error: could not reach Jira (curl exit 6)'))).toContain(start)
    expect(await details(whoami, said(0, ''))).toContain(start)
    expect(await details({ ...died('Error: not found (HTTP 404)'), stdout: `Token kind: classic\nCredentials: ${source}\n` })).toContain(start)
  })

  it.each([
    'no Jira credentials found. Run: sf tools add atlassian acme-label',
    "the credentials entry of account 'acme-label' is not mode 0600, so it was not used.",
    'ATLASSIAN_EMAIL is missing from the .env'
  ])('says so when no other source could be used: %s', async (message) => {
    const text = await details(died(`Error: ${message}`))
    expect(text).toMatch(/^the OS keychain has the credentials, but its secret could not be used; `whoami` did not pass: /)
    expect(text).not.toContain(ACCOUNT)
  })

  it('names the keychain alone when whoami used it, and does not claim it when whoami did not end', async () => {
    expect(await details(signedInFrom('keychain'))).toMatch(/^credentials from the OS keychain; /)
    expect(await details(died('Error: ATLASSIAN_EMAIL is missing from the keychain'))).toMatch(/^credentials from the OS keychain; /)
    expect(await details(SLOW)).toMatch(/^credentials from the OS keychain, if it gave its secret; /)
  })

  it('a source it does not know is no pass', async () => {
    expect(await details(signedInFrom('vault'))).toContain('an answer this CLI does not know')
  })
})

describe('an answer sf status does not know is said, never read as good', () => {
  const good = { credentialsVersion: 1, state: 'usable', source: 'environment', kind: 'classic', detail: null }
  it.each<[string, JiraAdapterRun]>([
    ['no JSON', said(0, 'usable')],
    ['nothing', said(0, '')],
    ['a list', said(0, [good])],
    ['another version', said(0, { ...good, credentialsVersion: 2 })],
    ['a state it does not know', said(0, { ...good, state: 'fine' })],
    ['a source it does not know', said(0, { ...good, source: 'vault' })],
    ['a source that is a name of every object', said(0, { ...good, source: 'toString' })],
    ['no source', said(0, { ...good, source: null })],
    ['a good state with exit 2', said(2, good)],
    ['a bad state with exit 0', said(0, { ...good, state: 'missing', source: null })]
  ])('credentials: %s', async (_name, answer) => {
    for (const network of [false, true]) {
      const { check, commands, text } = await line(network, { credentials: answer, whoami: SIGNED_IN, verify: VERIFIED })
      expect(check).toMatchObject({ status: network ? 'fail' : 'warn', details: 'could not be checked: the Jira adapter gave an answer this CLI does not know' })
      expect(commands).toEqual(['credentials --json'])
      expect(text).not.toContain('vault')
    }
  })

  it.each([
    ['nothing', ''],
    ['a refusal with exit 0', 'Token kind: classic\nProject access: no (PROJ)\n'],
    ['other words', 'Welcome\n']
  ])('whoami: %s', async (_name, stdout) => {
    const { check, commands } = await line(true, { credentials: ENTRY, whoami: said(0, stdout), verify: VERIFIED })
    expect(check).toMatchObject({ status: 'fail', details: expect.stringContaining('an answer this CLI does not know') })
    expect(commands).not.toContain('verify --json')
  })

  it.each<[string, JiraAdapterRun]>([
    ['nothing', said(0, '')],
    ['another version', said(0, { ...report(['mapping', 'pass']), verifyVersion: 2 })],
    ['no check', said(0, report())],
    ['a status it does not know', said(0, report(['mapping', 'skipped']))],
    ['a failed check with exit 0', said(0, report(['mapping', 'fail']))],
    ['a failed check that says ok', said(0, { ...report(['mapping', 'fail']), ok: true })],
    ['no failed check with exit 2', said(2, report(['mapping', 'pass']))],
    ['not ok, with exit 0', said(0, { ...report(['mapping', 'pass']), ok: false })],
    ['a name that is not one of a check', said(2, report(['See https://your-domain.atlassian.net', 'fail']))]
  ])('verify: %s', async (_name, verify) => {
    const { check } = await line(true, { credentials: ENTRY, whoami: SIGNED_IN, verify })
    expect(check).toMatchObject({ status: 'fail', details: expect.stringContaining('an answer this CLI does not know') })
  })

  it('a report with the network whose access was not tried is no pass', () => {
    const jiraCredentials = { credentials: { state: 'usable' as const, source: 'environment' as const, detail: null } }
    expect(checkJiraCredentials({ checkedNetwork: true, jiraCredentials })?.status).toBe('fail')
  })
})

describe('the account is never named', () => {
  it.each([ACCOUNT, 'a', 'jira', 'HTTP'])('%s, wherever a message of the adapter puts it', async (account) => {
    const message = `Error: the credentials entry of account '${account}' is not mode 0600, so it was not used. Run: chmod 600 ~/.claude/credentials/atlassian/${account}.env, then: sf tools use jira ${account}`
    for (const step of ['credentials', 'whoami', 'verify']) {
      const { check } = await line(true, { credentials: ENTRY, whoami: SIGNED_IN, verify: VERIFIED, [step]: died(message) }, account)
      expect(check?.status).toBe('fail')
      expect(check?.details).toContain("account '<account>'")
      expect(check?.details).toContain('atlassian/<account>.env')
      expect(check?.details).toContain('not used')
    }
  })

  it('and a manifest that names none changes no message', async () => {
    const { check } = await line(true, { credentials: ENTRY, whoami: died('Error: not found (HTTP 404)') }, '')
    expect(check?.details).toContain('not found (HTTP 404)')
  })
})
