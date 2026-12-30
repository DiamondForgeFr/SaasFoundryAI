import { execFile } from 'child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'fs'
import { mkdir, realpath, rm } from 'fs/promises'
import { createServer, IncomingMessage, Server } from 'http'
import { AddressInfo } from 'net'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { boardToolRefusal, boardToolShipsContract } from '../../../utils/board-adapter-contract'
import { execFileSync } from '../../helpers/bounded-child'
import { hermeticPath } from '../../helpers/hermetic-path'

const execFileP = promisify(execFile)
const ADAPTER = path.resolve(__dirname, '../../../../scaffolds/skills-templates/tools/jira')
const BASH = '/bin/bash'

jest.setTimeout(60_000)

// FR-BRD-002 — how jira-cli.sh connects. Everything here is a placeholder, and no request leaves the machine: `curl`,
// `security`, `secret-tool` and `sleep` are stubs, so neither a real keychain nor a real Jira is ever reached.
const SITE = 'placeholder-site.atlassian.net'
const EMAIL = 'dev@example.com'
const TOKEN = 'dummy-token-not-a-secret'
const CLOUD = '00000000-0000-4000-8000-000000000000'
/** What must show up in no argument, output or trace line. The bare site name covers the host and the URL. */
const PRIVATE = [TOKEN, EMAIL, 'placeholder-site', CLOUD]
/** What a Jira answer holds, and no command may print. */
const BODY = JSON.stringify({ emailAddress: EMAIL, displayName: 'Dummy Person', accountId: 'dummy-account-id', errorMessages: ['Message localise'] })

const CLASSIC = { ATLASSIAN_SITE: SITE, ATLASSIAN_EMAIL: EMAIL, ATLASSIAN_API_TOKEN: TOKEN }
const SCOPED = { ...CLASSIC, ATLASSIAN_CLOUD_ID: CLOUD }

const pairs = (values: Record<string, string>): string =>
  Object.entries(values)
    .map(([key, value]) => `${key}=${value}\n`)
    .join('')

interface Sandbox {
  dir: string
  project: string
  home: string
  bin: string
  log: string
  cli: string
}

let sandbox: Sandbox | undefined

afterEach(async () => {
  if (sandbox) await rm(sandbox.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  sandbox = undefined
})

const stub = (file: string, lines: string[]) => {
  writeFileSync(file, ['#!/bin/bash', ...lines, ''].join('\n'))
  chmodSync(file, 0o755)
}

/** A stub's first line: the credential variables it was started with, which no child of the adapter may hold. */
const childEnv = (s: Sandbox) => `env | grep '^ATLASSIAN_' >> "${s.log}/childenv"`

const realTool = (name: string): string => execFileSync('/usr/bin/which', [name], { encoding: 'utf8' }).trim()

async function build(manifest: Record<string, unknown> | null = { skillsAccounts: { jira: 'acme' }, workflow: { ticketKey: { style: 'key', projectKey: 'PROJ' } } }): Promise<Sandbox> {
  const dir = await realpath(mkdtempSync(path.join(tmpdir(), 'sf-jira-')))
  const s: Sandbox = { dir, project: path.join(dir, 'project'), home: path.join(dir, 'home'), bin: path.join(dir, 'bin'), log: path.join(dir, 'log'), cli: '' }
  for (const folder of [s.project, s.home, s.bin, s.log, path.join(s.log, 'answers')]) await mkdir(folder, { recursive: true })
  const skill = path.join(s.project, '.claude/skills/sf-tool-jira')
  execFileSync('/bin/mkdir', ['-p', path.dirname(skill)])
  execFileSync('/bin/cp', ['-R', ADAPTER, skill])
  s.cli = path.join(skill, 'jira-cli.sh')
  if (manifest) writeFileSync(path.join(s.project, '.saasfoundry.json'), JSON.stringify(manifest))
  execFileSync('git', ['init', '-q'], { cwd: s.project })

  // Every command the adapter may start records its arguments: `ps` would show them.
  for (const name of ['jq', 'git', 'stat', 'tr', 'uname', 'sed', 'dirname']) {
    stub(path.join(s.bin, name), [childEnv(s), `printf '%s\\n' "${name} $*" >> "${s.log}/argv"`, `exec "${realTool(name)}" "$@"`])
  }
  stub(path.join(s.bin, 'sleep'), [childEnv(s), `printf '%s\\n' "sleep $*" >> "${s.log}/argv"`, `printf '%s\\n' "$1" >> "${s.log}/sleeps"`])
  for (const name of ['security', 'secret-tool']) {
    stub(path.join(s.bin, name), [childEnv(s), `printf '%s\\n' "${name} $*" >> "${s.log}/argv"`, `[ -f "${s.log}/keychain" ] || exit 44`, `cat "${s.log}/keychain"`])
  }
  // Answers in order from log/answers/1, 2, …; 200 with a body full of personal fields once they run out.
  stub(path.join(s.bin, 'curl'), [
    childEnv(s),
    `printf '%s\\n' "curl $*" >> "${s.log}/argv"`,
    `n=$(( $(ls "${s.log}" | grep -c '^config\\.') + 1 ))`,
    `cat > "${s.log}/config.$n"`,
    `[ -f "${s.log}/curl-exit" ] && { echo "curl: (6) Could not resolve host: ${SITE}" >&2; exit 6; }`,
    `if [ -f "${s.log}/answers/$n" ]; then cat "${s.log}/answers/$n"; else printf 'HTTP/2 200 \\r\\ncontent-type: application/json\\r\\n\\r\\n%s' '${BODY}'; fi`
  ])
  sandbox = s
  return s
}

const answer = (s: Sandbox, n: number, status: number, headers: Record<string, string> = {}, body = BODY) =>
  writeFileSync(path.join(s.log, 'answers', String(n)), [`HTTP/2 ${status} `, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), '', body].join('\r\n'))

const entryPath = (s: Sandbox, account = 'acme') => path.join(s.home, '.claude/credentials/atlassian', `${account}.env`)

async function entry(s: Sandbox, content: string, mode = 0o600, account = 'acme') {
  await mkdir(path.dirname(entryPath(s, account)), { recursive: true })
  writeFileSync(entryPath(s, account), content)
  chmodSync(entryPath(s, account), mode)
}

async function run(s: Sandbox, args: string[] = ['whoami'], env: Record<string, string> = {}) {
  const clean: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(clean)) if (key.startsWith('ATLASSIAN_') || key.startsWith('JIRA_') || /_proxy$/i.test(key)) delete clean[key]
  const options = { cwd: s.project, env: { ...clean, HOME: s.home, PATH: `${s.bin}:${hermeticPath('/usr/bin:/bin')}`, NO_COLOR: '1', ...env }, timeout: 30_000 }
  try {
    const result = await execFileP(BASH, ['-x', s.cli, ...args], options)
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; code?: number }
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

const read = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '')
const argvLog = (s: Sandbox) => read(path.join(s.log, 'argv'))
const requests = (s: Sandbox): string[] =>
  readdirSync(s.log)
    .filter((name) => name.startsWith('config.'))
    .sort()
    .map((name) => read(path.join(s.log, name)))
const urls = (s: Sandbox) => requests(s).map((config) => /^url = "(.*)"$/m.exec(config)?.[1])

/** AC-1: no private value in an argument of any command, nor in a line of either stream, the `bash -x` trace included. */
function expectNoLeak(s: Sandbox, result: { stdout: string; stderr: string }) {
  for (const value of PRIVATE) {
    expect(argvLog(s)).not.toContain(value)
    expect(result.stdout).not.toContain(value)
    expect(result.stderr).not.toContain(value)
  }
  expect(`${result.stdout}${result.stderr}`).not.toMatch(/Dummy Person|dummy-account-id|Message localise/)
}

describe('jira-cli.sh leaks no token, email, site or cloud id (AC-1)', () => {
  const sources: [string, (s: Sandbox, values: Record<string, string>) => Promise<Record<string, string>>][] = [
    ['environment', async (_s, values) => values],
    [
      'keychain',
      async (s, values) => {
        writeFileSync(path.join(s.log, 'keychain'), pairs(values))
        return {}
      }
    ],
    [
      'credentials entry',
      async (s, values) => {
        await entry(s, pairs(values))
        return {}
      }
    ],
    [
      '.env',
      async (s, values) => {
        writeFileSync(path.join(s.project, '.gitignore'), '.env\n')
        writeFileSync(path.join(s.project, '.env'), pairs(values))
        return {}
      }
    ]
  ]

  describe.each(sources)('from the %s', (source, put) => {
    it.each([
      ['classic', CLASSIC, `https://${SITE}/rest/api/3`],
      ['scoped', SCOPED, `https://api.atlassian.com/ex/jira/${CLOUD}/rest/api/3`]
    ])('runs every command with a %s token', async (kind, values, base) => {
      const s = await build()
      const env = await put(s, values)

      const whoami = await run(s, ['whoami'], env)
      expect(whoami).toMatchObject({ code: 0 })
      expect(whoami.stdout).toBe(`Token kind: ${kind}\nCredentials: ${source}\nProject access: yes (PROJ)\n`)
      expect(urls(s)).toEqual([`${base}/myself`, `${base}/project/PROJ`])
      expect(requests(s)[0]).toContain(`user = "${EMAIL}:${TOKEN}"`)
      expectNoLeak(s, whoami)

      for (const args of [['help'], [], ['no-such-command'], ['whoami', 'extra']]) expectNoLeak(s, await run(s, args, env))
      expect(
        argvLog(s)
          .split('\n')
          .filter((line) => line.startsWith('curl '))
      ).toEqual(['curl -q -K -', 'curl -q -K -'])
    })
  })

  it.each([401, 403, 404, 410, 302, 400, 500, 429])('leaks nothing on a %i answer', async (status) => {
    const s = await build()
    for (let n = 1; n <= 4; n++) answer(s, n, status, { location: `https://${SITE}/elsewhere`, 'retry-after': '0' })

    const result = await run(s, ['whoami'], SCOPED)

    expect(result.code).toBe(1)
    expectNoLeak(s, result)
  })

  it('leaks nothing when curl cannot reach the host, whose own message is dropped', async () => {
    const s = await build()
    writeFileSync(path.join(s.log, 'curl-exit'), '')

    const result = await run(s, ['whoami'], CLASSIC)

    expect(result).toMatchObject({ code: 1 })
    expect(result.stderr).toContain('could not reach Jira (curl exit 6)')
    expectNoLeak(s, result)
  })

  it('leaks nothing when tracing is asked through SHELLOPTS', async () => {
    const s = await build()

    const result = await run(s, ['whoami'], { ...SCOPED, SHELLOPTS: 'xtrace:verbose' })

    expect(result.code).toBe(0)
    expectNoLeak(s, result)
  })
})

describe('the credentials entry (AC-2, AC-5)', () => {
  it.each([0o644, 0o640, 0o604, 0o660, 0o700, 0o400])('refuses mode %s before any request, naming the account and chmod 600', async (mode) => {
    const s = await build()
    await entry(s, pairs(CLASSIC), mode)

    const result = await run(s)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain("account 'acme' is not mode 0600")
    expect(result.stderr).toContain('chmod 600 ~/.claude/credentials/atlassian/acme.env')
    expect(requests(s)).toEqual([])
    expectNoLeak(s, result)
  })

  it('judges the mode of the file a link points to', async () => {
    const s = await build()
    const target = path.join(s.home, 'loose.env')
    writeFileSync(target, pairs(CLASSIC))
    chmodSync(target, 0o644)
    await mkdir(path.dirname(entryPath(s)), { recursive: true })
    symlinkSync(target, entryPath(s))

    const result = await run(s)

    expect(result.code).toBe(1)
    expect(requests(s)).toEqual([])
  })

  const HOSTILE = '$(touch marker)`touch marker`;touch marker "q" \\b'
  const quoted = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')

  it.each(['entry', 'keychain', '.env', 'environment'])('takes a value of the %s literally and never runs it', async (source) => {
    const s = await build()
    const values = { ...CLASSIC, ATLASSIAN_API_TOKEN: HOSTILE }
    if (source === 'entry') await entry(s, pairs(values))
    if (source === 'keychain') writeFileSync(path.join(s.log, 'keychain'), pairs(values))
    if (source === '.env') {
      writeFileSync(path.join(s.project, '.gitignore'), '.env\n')
      writeFileSync(path.join(s.project, '.env'), pairs(values))
    }

    const result = await run(s, ['whoami'], source === 'environment' ? values : {})

    expect(result.code).toBe(0)
    expect(existsSync(path.join(s.project, 'marker'))).toBe(false)
    expect(requests(s)[0]).toContain(`user = "${quoted(`${EMAIL}:${HOSTILE}`)}"\n`)
  })

  it('reads quoted values, `export`, comments and CRLF, and nothing else of the file', async () => {
    const s = await build()
    await entry(s, `# comment\r\nPATH=/nowhere\r\nexport ATLASSIAN_EMAIL="${EMAIL}"\r\nATLASSIAN_API_TOKEN='${TOKEN}'\r\nATLASSIAN_SITE=https://Placeholder-Site.atlassian.net/\r\n`)

    const result = await run(s)

    expect(result.code).toBe(0)
    expect(urls(s)[0]).toBe(`https://${SITE}/rest/api/3/myself`)
    expect(requests(s)[0]).toContain(`user = "${EMAIL}:${TOKEN}"\n`)
  })

  it.each([
    ['a line of JSON', JSON.stringify(SCOPED)],
    ['the hexadecimal macOS prints for several lines', Buffer.from(pairs(SCOPED)).toString('hex')]
  ])('reads a keychain item written as %s', async (_form, secret) => {
    const s = await build()
    writeFileSync(path.join(s.log, 'keychain'), `${secret}\n`)

    const result = await run(s)

    expect(result).toMatchObject({ code: 0 })
    expect(requests(s)[0]).toContain(`user = "${EMAIL}:${TOKEN}"\n`)
    expectNoLeak(s, result)
  })
})

describe('values that would change the request are refused, with no request', () => {
  it.each([
    ['a new line in the token', { ...CLASSIC, ATLASSIAN_API_TOKEN: `${TOKEN}\nurl = "https://elsewhere.example.com"` }, 'ATLASSIAN_API_TOKEN'],
    ['a carriage return in the email', { ...CLASSIC, ATLASSIAN_EMAIL: `${EMAIL}\r` }, 'ATLASSIAN_EMAIL'],
    ['a tab in the cloud id', { ...SCOPED, ATLASSIAN_CLOUD_ID: `${CLOUD}\t` }, 'ATLASSIAN_CLOUD_ID'],
    ['a path in the cloud id', { ...SCOPED, ATLASSIAN_CLOUD_ID: `${CLOUD}/..` }, 'ATLASSIAN_CLOUD_ID'],
    ['a colon in the email', { ...CLASSIC, ATLASSIAN_EMAIL: `a:${EMAIL}` }, 'ATLASSIAN_EMAIL'],
    ['an unknown token kind', { ...CLASSIC, ATLASSIAN_TOKEN_KIND: 'oauth' }, 'ATLASSIAN_TOKEN_KIND'],
    ['a scoped token with no cloud id', { ...CLASSIC, ATLASSIAN_TOKEN_KIND: 'scoped' }, 'ATLASSIAN_CLOUD_ID']
  ])('%s', async (_case, values, named) => {
    const s = await build()

    const result = await run(s, ['whoami'], values)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain(named)
    expect(requests(s)).toEqual([])
    expectNoLeak(s, result)
  })

  it.each([
    'elsewhere.example.com',
    'placeholder-site.atlassian.net.example.com',
    'placeholder-site.atlassian.net/path',
    'placeholder-site.atlassian.net:8443',
    'user@elsewhere.example.com',
    'elsewhere.example.com/x.atlassian.net',
    'elsewhere.example.com#.atlassian.net',
    'http://placeholder-site.atlassian.net'
  ])('never sends a classic token to %s', async (site) => {
    const s = await build()

    const result = await run(s, ['whoami'], { ...CLASSIC, ATLASSIAN_SITE: site })

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('is not a Jira Cloud site')
    expect(result.stderr).not.toContain(site)
    expect(requests(s)).toEqual([])
  })

  it('completes a bare site name', async () => {
    const s = await build()

    await run(s, ['whoami'], { ...CLASSIC, ATLASSIAN_SITE: 'placeholder-site' })

    expect(urls(s)[0]).toBe(`https://${SITE}/rest/api/3/myself`)
  })

  it('refuses a key that is no project key before any request', async () => {
    const s = await build({ workflow: { ticketKey: { projectKey: 'PROJ/../../myself' } } })

    const result = await run(s, ['whoami'], CLASSIC)

    expect(result.code).toBe(1)
    expect(requests(s)).toEqual([])
  })
})

describe('where the credentials come from', () => {
  it.each([
    ['not ignored', async () => undefined],
    [
      'tracked although a rule ignores it',
      async (s: Sandbox) => {
        writeFileSync(path.join(s.project, '.gitignore'), '.env\n')
        execFileSync('git', ['add', '-f', '.env'], { cwd: s.project })
      }
    ]
  ])('never reads a .env that is %s, and says so (AC-3)', async (_case, arrange) => {
    const s = await build()
    writeFileSync(path.join(s.project, '.env'), pairs(CLASSIC))
    await arrange(s)

    const result = await run(s)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('The .env at the project root was not read: Git does not ignore it')
    expect(requests(s)).toEqual([])
    expectNoLeak(s, result)
  })

  it('never reads a .env in the skill folder (AC-4)', async () => {
    const s = await build()
    writeFileSync(path.join(s.project, '.gitignore'), '.env\n')
    writeFileSync(path.join(path.dirname(s.cli), '.env'), pairs(CLASSIC))

    const result = await run(s)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('no Jira credentials found')
    expect(requests(s)).toEqual([])
  })

  it('takes the first source that holds a token: environment, keychain, entry, then .env', async () => {
    const s = await build()
    writeFileSync(path.join(s.project, '.gitignore'), '.env\n')
    writeFileSync(path.join(s.project, '.env'), pairs({ ...CLASSIC, ATLASSIAN_API_TOKEN: 'dummy-from-dotenv' }))
    await entry(s, pairs({ ...CLASSIC, ATLASSIAN_API_TOKEN: 'dummy-from-entry' }))
    writeFileSync(path.join(s.log, 'keychain'), pairs({ ...CLASSIC, ATLASSIAN_API_TOKEN: 'dummy-from-keychain' }))
    const used = async (env: Record<string, string> = {}) => {
      const before = requests(s).length
      await run(s, ['whoami'], env)
      return /^user = ".*:(.*)"$/m.exec(requests(s)[before])?.[1]
    }

    expect(await used({ ...CLASSIC, ATLASSIAN_API_TOKEN: 'dummy-from-env' })).toBe('dummy-from-env')
    expect(await used()).toBe('dummy-from-keychain')
    await rm(path.join(s.log, 'keychain'))
    expect(await used()).toBe('dummy-from-entry')
    await rm(entryPath(s))
    expect(await used()).toBe('dummy-from-dotenv')
    expect(argvLog(s)).toMatch(/security find-generic-password -s saasfoundry-jira -a acme -w/)
  })

  it('never completes the token of one source with the site of another', async () => {
    const s = await build()
    await entry(s, pairs(CLASSIC))

    const result = await run(s, ['whoami'], { ATLASSIAN_API_TOKEN: TOKEN, ATLASSIAN_EMAIL: EMAIL })

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLASSIAN_SITE is missing from the environment')
    expect(requests(s)).toEqual([])
  })

  it.each([
    ['an email', EMAIL],
    ['a path', '../../x'],
    ['two lines', 'acme\nother']
  ])('refuses %s as skillsAccounts.jira, without printing it', async (_case, account) => {
    const s = await build({ skillsAccounts: { jira: account } })

    const result = await run(s)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('must be a label of letters, digits, - and _ (an email is refused)')
    expect(result.stderr).not.toContain(account)
    expect(argvLog(s)).not.toContain(account)
    expect(requests(s)).toEqual([])
  })

  it.each([
    ['with an account', { skillsAccounts: { jira: 'acme' } }, 'sf tools add atlassian acme'],
    ['with none', {}, 'sf tools add atlassian <account>'],
    ['with no manifest', null, 'sf tools add atlassian <account>']
  ])('with no credentials, %s, names the command and the variables CI sets (AC-8)', async (_case, manifest, command) => {
    const s = await build(manifest)

    const result = await run(s)

    expect(result.code).toBe(1)
    for (const named of [command, 'ATLASSIAN_SITE', 'ATLASSIAN_EMAIL', 'ATLASSIAN_API_TOKEN', 'ATLASSIAN_CLOUD_ID']) expect(result.stderr).toContain(named)
    expect(requests(s)).toEqual([])
  })

  it('works from the environment with no manifest, and says the project was not checked', async () => {
    const s = await build(null)

    const result = await run(s, ['whoami'], CLASSIC)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Signed in: yes\nProject access: not checked')
    expect(requests(s)).toHaveLength(1)
  })
})

describe('answers and rate limits (AC-6, AC-7)', () => {
  it('answers a 401 with one request and no retry', async () => {
    const s = await build()
    answer(s, 1, 401)

    const result = await run(s, ['whoami'], CLASSIC)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('token expired or lacks a scope')
    expect(requests(s)).toHaveLength(1)
    expect(read(path.join(s.log, 'sleeps'))).toBe('')
  })

  it.each([
    [403, 'permission denied (HTTP 403)'],
    [404, 'not found (HTTP 404)'],
    [410, 'this Jira endpoint was removed (HTTP 410)'],
    [302, 'a redirect (HTTP 302), which is not followed']
  ])('gives %i its own message and exits 1 at once', async (status, message) => {
    const s = await build()
    answer(s, 1, status, { location: 'https://elsewhere.example.com/' })

    const result = await run(s, ['whoami'], CLASSIC)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain(message)
    expect(requests(s)).toHaveLength(1)
    expect(requests(s)[0]).not.toMatch(/^location/m)
    expect(requests(s)[0]).toContain('proto = "=https"')
  })

  it('names the refused fields of a 400, never the messages', async () => {
    const s = await build()
    answer(s, 1, 400, {}, JSON.stringify({ errorMessages: ['Message localise'], errors: { labels: 'Message localise' } }))

    const result = await run(s, ['whoami'], CLASSIC)

    expect(result.stderr).toContain('(HTTP 400), fields: labels')
    expect(result.stderr).not.toContain('Message localise')
  })

  it.each([429, 503])('waits for Retry-After on %i, then succeeds', async (status) => {
    const s = await build()
    answer(s, 1, status, { 'Retry-After': '1' })
    answer(s, 2, status, { 'retry-after': '2' })

    const result = await run(s, ['whoami'], CLASSIC)

    expect(result.code).toBe(0)
    expect(read(path.join(s.log, 'sleeps'))).toBe('1\n2\n')
    expect(requests(s)).toHaveLength(4)
  })

  it.each([
    ['gives up after 3 retries', [{ 'retry-after': '1' }, { 'retry-after': '1' }, { 'retry-after': '1' }, { 'retry-after': '1' }], '1\n1\n1\n', 4],
    ['never waits more than 60 s in all', [{ 'retry-after': '40' }, { 'retry-after': '40' }], '40\n', 2],
    ['does not wait at all for more than 60 s', [{ 'retry-after': '61' }], '', 1],
    ['survives an enormous Retry-After', [{ 'retry-after': '99999999999999999999' }], '', 1],
    ['reads the reset of the RateLimit header without Retry-After', [{ ratelimit: '"jira-burst-based";r=0;t=30' }, { ratelimit: '"x";r=0;t=30' }, { ratelimit: '"x";r=0;t=30' }], '30\n30\n', 3],
    ['backs off 1, 2, 4 with no header', [{}, {}, {}, {}], '1\n2\n4\n', 4]
  ])('%s', async (_case, headers, sleeps, count) => {
    const s = await build()
    headers.forEach((header, index) => answer(s, index + 1, 429, header as Record<string, string>))

    const result = await run(s, ['whoami'], CLASSIC)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('gave up after')
    expect(read(path.join(s.log, 'sleeps'))).toBe(sleeps)
    expect(requests(s)).toHaveLength(count)
  })

  it.each([403, 404])('reports a project it cannot read (%i) and exits 1', async (status) => {
    const s = await build()
    answer(s, 2, status)

    const result = await run(s, ['whoami'], SCOPED)

    expect(result.code).toBe(1)
    expect(result.stdout).toBe('Token kind: scoped\nCredentials: environment\nProject access: no (PROJ)\n')
    expectNoLeak(s, result)
  })
})

/** Replaces the router with a script that sources the libraries and runs these lines, as a later command would. */
function probe(s: Sandbox, lines: string[]): Sandbox {
  const script = path.join(s.dir, 'probe.sh')
  const lib = path.join(path.dirname(s.cli), 'lib')
  writeFileSync(script, ['jira_die() { printf \'%s\\n\' "$1" >&2; exit 1; }', `. "${lib}/credentials.sh"`, `. "${lib}/http.sh"`, 'jira_resolve_credentials', ...lines].join('\n'))
  return Object.assign(s, { cli: script })
}

describe('the transport library, for the commands later requirements add', () => {
  it('sends a JSON body on stdin and hands the answer back', async () => {
    const s = await build()
    const script = path.join(s.dir, 'probe.sh')
    const lib = path.join(path.dirname(s.cli), 'lib')
    writeFileSync(
      script,
      [
        'jira_die() { printf \'%s\\n\' "$1" >&2; exit 1; }',
        `. "${lib}/credentials.sh"`,
        `. "${lib}/http.sh"`,
        'jira_resolve_credentials',
        `jira_call POST /rest/api/3/issue '{ "summary": "a \\"quoted\\" \\\\ title\\nsecond line" }'`,
        `printf '%s %s\\n' "$JIRA_STATUS" "$(printf '%s' "$JIRA_BODY" | jq -r .accountId)"`,
        `jira_request GET "@elsewhere.example.com/x"`
      ].join('\n')
    )
    answer(s, 1, 201)
    s.cli = script

    const result = await run(s, [], CLASSIC)

    expect(result.stdout).toBe('201 dummy-account-id\n')
    expect(requests(s)).toHaveLength(1)
    const data = /^data-raw = "(.*)"$/m.exec(requests(s)[0])?.[1] ?? ''
    expect(JSON.parse(data.replace(/\\(["\\])/g, '$1'))).toEqual({ summary: 'a "quoted" \\ title\nsecond line' })
    expect(result.stderr).toContain('not a Jira API path')
    expect(argvLog(s)).not.toContain('quoted')
  })
})

describe('what the adapter starts', () => {
  it.each(['environment', 'credentials entry'])('holds no ATLASSIAN_* variable, with credentials from the %s', async (source) => {
    const s = await build()
    if (source !== 'environment') await entry(s, pairs(SCOPED))
    // Without a token, the other variables are not used, and are not passed on either.
    const env: Record<string, string> = source === 'environment' ? SCOPED : { ATLASSIAN_EMAIL: EMAIL, ATLASSIAN_SITE: SITE, ATLASSIAN_CLOUD_ID: CLOUD }

    const result = await run(s, ['whoami'], env)

    expect(result).toMatchObject({ code: 0 })
    expect(argvLog(s)).toContain('curl -q -K -')
    expect(read(path.join(s.log, 'childenv'))).toBe('')
  })

  it('takes its libraries from its own folder, whatever CDPATH holds', async () => {
    const s = await build()
    const decoy = path.join(s.dir, 'decoy', '.claude/skills/sf-tool-jira/lib')
    await mkdir(decoy, { recursive: true })
    for (const lib of ['credentials.sh', 'http.sh']) writeFileSync(path.join(decoy, lib), 'echo DECOY-SOURCED\n')
    s.cli = '.claude/skills/sf-tool-jira/jira-cli.sh'

    const result = await run(s, ['whoami'], { ...CLASSIC, CDPATH: path.join(s.dir, 'decoy') })

    expect(result).toMatchObject({ code: 0 })
    expect(result.stdout).not.toContain('DECOY')
    expect(result.stdout).toContain('Project access: yes (PROJ)')
  })

  it.each([['transition', 'workflow-cli.sh update-status']])('says `%s` was removed and what replaces it, with no request', async (command, replacement) => {
    const s = await build()

    const result = await run(s, [command, 'PROJ-1', 'x'], CLASSIC)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain(`\`${command}\` was removed`)
    expect(result.stderr).toContain(replacement)
    expect(requests(s)).toEqual([])
  })

  it('sends nothing when a value cannot be escaped', async () => {
    const s = await build()
    stub(path.join(s.bin, 'sed'), ['exit 1'])

    const result = await run(s, ['whoami'], CLASSIC)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('cannot prepare the request (sed failed)')
    expect(requests(s)).toEqual([])
  })

  it('does not tell a folder outside Git to edit .gitignore', async () => {
    const s = await build()
    await rm(path.join(s.project, '.git'), { recursive: true })
    writeFileSync(path.join(s.project, '.env'), pairs(CLASSIC))

    const result = await run(s)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('The .env at the project root was not read: this folder is not a Git repository')
    expect(result.stderr).not.toContain('.gitignore')
    expect(requests(s)).toEqual([])
  })

  it.each([
    ['POST', 'without Retry-After', {}, 1],
    ['PUT', 'without Retry-After', {}, 1],
    ['DELETE', 'without Retry-After', {}, 1],
    ['GET', 'without Retry-After', {}, 4],
    ['POST', 'with Retry-After', { 'retry-after': '1' }, 4]
  ])('sends a %s answered 503 %s as many times as it is safe to', async (method, _case, headers, count) => {
    const s = await build()
    for (let n = 1; n <= 4; n++) answer(s, n, 503, headers as Record<string, string>)

    const result = await run(probe(s, [`jira_call ${method} /rest/api/3/issueLink`]), [], CLASSIC)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('HTTP 503')
    expect(requests(s)).toHaveLength(count)
  })

  it.each([
    ['POST /rest/api/3/search/jql', 4],
    ['POST /rest/api/3/workflows/preview', 4],
    ['PUT /rest/api/3/search/jql', 1],
    ['POST /rest/api/3/search/jql/x', 1],
    ['POST /rest/api/3/search', 1]
  ])('takes %s for a read, answered 503 without Retry-After, only when it is one', async (request, count) => {
    const s = await build()
    for (let n = 1; n <= 4; n++) answer(s, n, 503)

    const result = await run(probe(s, [`jira_call ${request} '{"jql":"key = PROJ-1"}'`]), [], CLASSIC)

    expect(result.code).toBe(1)
    expect(requests(s)).toHaveLength(count)
    expect(result.stderr.includes('may have been applied')).toBe(count === 1)
  })

  it('never sends a comment again after a 503, even when Jira says when to', async () => {
    const s = await build()
    for (let n = 1; n <= 4; n++) answer(s, n, 503, { 'retry-after': '1' })

    const result = await run(probe(s, [`jira_call POST /rest/api/3/issue/PROJ-1/comment '{"body":{}}'`]), [], CLASSIC)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('may have been applied')
    expect(requests(s)).toHaveLength(1)
  })

  // #1581 — a second creation would be refused for the key the first one took, and read as "nothing was created"
  it.each([
    [503, '/rest/api/3/project', 1],
    [429, '/rest/api/3/project', 1],
    [503, '/rest/api/3/project?x=1', 1],
    [503, '/rest/api/3/projects', 4],
    [429, '/rest/api/3/projects', 4]
  ])('answered %i with Retry-After, sends a POST to %s %i time(s)', async (status, at, count) => {
    const s = await build()
    for (let n = 1; n <= 4; n++) answer(s, n, status, { 'retry-after': '1' })

    const result = await run(probe(s, [`jira_call POST ${at} '{"key":"PROJ"}'`]), [], CLASSIC)

    expect(result.code).toBe(1)
    expect(requests(s)).toHaveLength(count)
    expect(result.stderr.includes('may have been applied')).toBe(status === 503 && count === 1)
  })

  // #1581 — a run that created something has to undo it, so no answer may end the script
  describe('jira_try, which returns where jira_request ends the script', () => {
    const tried = async (arrange: (s: Sandbox) => void, request = 'PUT /rest/api/3/statuses') => {
      const s = await build()
      arrange(s)
      const result = await run(probe(s, [`jira_try ${request} '{"a":1}'`, `printf '%s|%s|%s' "$?" "$JIRA_STATUS" "$JIRA_CAUSE"`]), [], SCOPED)
      expectNoLeak(s, result)
      return { ...result, count: requests(s).length }
    }
    const always =
      (status: number, headers: Record<string, string> = {}) =>
      (s: Sandbox) => {
        for (let n = 1; n <= 4; n++) answer(s, n, status, headers)
      }

    it.each([
      ['a cut connection', (s: Sandbox) => writeFileSync(path.join(s.log, 'curl-exit'), ''), '1||could not reach Jira (curl exit 6)', 1],
      ['an answer that is not HTTP', (s: Sandbox) => writeFileSync(path.join(s.log, 'answers', '1'), 'nothing'), '1||Jira gave no readable HTTP answer', 1],
      ['an unreadable status', (s: Sandbox) => writeFileSync(path.join(s.log, 'answers', '1'), 'HTTP/2 abc\r\n\r\n'), '1||Jira gave no readable HTTP status', 1],
      ['a 100 and nothing after it', (s: Sandbox) => writeFileSync(path.join(s.log, 'answers', '1'), 'HTTP/1.1 100 \r\n\r\n'), '1||Jira gave no readable HTTP answer', 1],
      ['a 503', always(503), '1|503|Jira is unavailable (HTTP 503): the PUT was not sent again', 1],
      ['a 429 to the end', always(429, { 'retry-after': '1' }), '1|429|Jira is rate limiting or unavailable (HTTP 429): gave up after 3 retries', 4],
      ['a refusal, which is an answer', always(400), '0|400|', 1],
      ['a good answer', always(200), '0|200|', 1]
    ])('%s', async (_case, arrange, says, count) => {
      const result = await tried(arrange)
      expect(result.code).toBe(0)
      expect(result.stdout.startsWith(says)).toBe(true)
      expect(result.count).toBe(count)
    })

    it('leaves jira_request as it was, and no cause from an earlier try', async () => {
      const s = await build()
      answer(s, 1, 503)
      answer(s, 3, 503)
      const lines = ['jira_try PUT /rest/api/3/x', 'jira_try PUT /rest/api/3/x', `printf '[%s]' "$JIRA_CAUSE"`, 'jira_request PUT /rest/api/3/x', 'printf after']

      const result = await run(probe(s, lines), [], CLASSIC)

      expect(result).toMatchObject({ code: 1, stdout: '[]' })
      expect(requests(s)).toHaveLength(3)
    })
  })

  it('retries a POST answered 429 without Retry-After, which Jira did not process', async () => {
    const s = await build()
    answer(s, 1, 429)

    const result = await run(probe(s, ['jira_call POST /rest/api/3/issue', 'printf %s "$JIRA_STATUS"']), [], CLASSIC)

    expect(result).toMatchObject({ code: 0, stdout: '200' })
    expect(requests(s)).toHaveLength(2)
  })
})

// The stubbed curl above proves what the adapter writes. Here the real curl reads that config, pointed at local servers.
describe('the config, read by the real curl', () => {
  let servers: Server[] = []
  afterEach(() => {
    for (const server of servers) server.close()
    servers = []
  })

  const listen = async (handle: (request: IncomingMessage) => [number, Record<string, string>]) => {
    const seen: IncomingMessage[] = []
    const server = createServer((request, response) => {
      seen.push(request)
      const [status, headers] = handle(request)
      response.writeHead(status, headers)
      response.end(status === 200 ? BODY : '')
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
  }

  const throughRealCurl = (s: Sandbox, url: string) =>
    stub(path.join(s.bin, 'curl'), [`sed -e 's#^url = "https://[^/]*#url = "${url}#' -e 's#^proto = "=https"#proto = "=http"#' | tee "${s.log}/config.1" | "${realTool('curl')}" "$@"`])

  it('sends the credentials as they are', async () => {
    const token = 'dummy "quoted" \\ $(x) token'
    const s = await build({})
    const jira = await listen(() => [200, {}])
    throughRealCurl(s, jira.url)

    const result = await run(s, ['whoami'], { ...CLASSIC, ATLASSIAN_API_TOKEN: token })

    expect(result).toMatchObject({ code: 0 })
    expect(jira.seen.map((r) => [r.method, r.url])).toEqual([['GET', '/rest/api/3/myself']])
    expect(jira.seen[0].headers.authorization).toBe(`Basic ${Buffer.from(`${EMAIL}:${token}`).toString('base64')}`)
  })

  /** Keeps the body of each request the server receives. */
  const bodies = () => {
    const received: string[] = []
    return {
      received,
      handle: (request: IncomingMessage): [number, Record<string, string>] => {
        const chunks: Buffer[] = []
        request.on('data', (chunk: Buffer) => chunks.push(chunk))
        request.on('end', () => received.push(Buffer.concat(chunks).toString('utf8')))
        return [200, {}]
      }
    }
  }

  const post = async (value: unknown) => {
    const s = await build({})
    const server = bodies()
    const jira = await listen(server.handle)
    throughRealCurl(s, jira.url)
    const file = path.join(s.dir, 'body.json')
    writeFileSync(file, JSON.stringify(value))
    const started = Date.now()
    const result = await run(probe(s, [`jira_call POST /rest/api/3/issue "$(cat "${file}")"`]), [], CLASSIC)
    return { result, received: server.received, elapsed: Date.now() - started }
  }

  it('sends a body exactly: quotes, backslashes, new lines, ampersands and UTF-8', async () => {
    const value = { a: 'say "hi"', b: 'C:\\temp\\\\x \\"', c: 'one\ntwo\r\tthree', d: 'é à ü € 漢字 🙂', e: '& && \\& \\1 $(x) `y`' }

    const { result, received } = await post(value)

    expect(result).toMatchObject({ code: 0 })
    expect(received).toEqual([JSON.stringify(value)])
  })

  // bash 3.2 took cubic time on the escaping: 74 s for 18 KB.
  it('sends a body of about 50 KB in a few seconds', async () => {
    const value = { text: 'a "quoted" \\ word é\n'.repeat(2500) }

    const { result, received, elapsed } = await post(value)

    expect(result).toMatchObject({ code: 0 })
    expect(received).toEqual([JSON.stringify(value)])
    expect(elapsed).toBeLessThan(15_000)
  })

  it('reads an answer of about 500 KB in a few seconds', async () => {
    const s = await build()
    answer(s, 1, 200, {}, JSON.stringify({ accountId: 'dummy-account-id', text: 'é "x" \\ '.repeat(50_000) }))
    const started = Date.now()

    const result = await run(probe(s, ['jira_call GET /rest/api/3/issue', `printf '%s' "$JIRA_BODY" | jq -r .accountId`]), [], CLASSIC)

    expect(result).toMatchObject({ code: 0, stdout: 'dummy-account-id\n' })
    expect(Date.now() - started).toBeLessThan(15_000)
  })

  it('follows no redirect, even with a .curlrc that asks for it', async () => {
    const s = await build({})
    writeFileSync(path.join(s.home, '.curlrc'), 'location\nlocation-trusted\n')
    const elsewhere = await listen(() => [200, {}])
    const jira = await listen(() => [302, { location: `${elsewhere.url}/stolen` }])
    throughRealCurl(s, jira.url)

    const result = await run(s, ['whoami'], CLASSIC)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('redirect (HTTP 302), which is not followed')
    expect(jira.seen).toHaveLength(1)
    expect(elsewhere.seen).toEqual([])
  })
})

// #1578 — what is declared is what workflow-cli.sh sends to the adapter, and nothing else. Written out here, so that a command more is a decision
const DECLARED = {
  contract: 1,
  commands: ['status', 'update-status', 'get-labels', 'get-issue-type', 'get-parent', 'list-incomplete-children'],
  optional: {
    ticket: ['create-ticket', 'create-subtask', 'create-epic', 'add-to-project', 'get-ticket', 'edit-ticket', 'comment', 'list'],
    text: ['normal-text'],
    hierarchy: ['link-subtask', 'unlink-subtask', 'list-children'],
    srs: ['inspect-srs-tickets'],
    complexity: ['set-complexity', 'get-complexity'],
    'find-or-create': ['find-tickets', 'close-duplicate'],
    close: ['close-ticket'],
    // Together or not at all: a marker with no record to read would hold a ticket for good
    ui: ['set-ui', 'clear-ui', 'record-ui-validation', 'get-ui-validation'],
    label: ['ensure-label']
  }
}
/** Answered, and no command of a board: the connection, the check of the project, its creation, and the help. */
const APART = ['capabilities', 'whoami', 'credentials', 'verify', 'describe', 'provision', 'help']
/**
 * Answered when it is run directly, and not declared: it only reads for now (#1580, slice C). Declared, `ready-pr`, `create-subtask` and `ticket-facts` would
 * use it. The slice that adds its writes moves it to DECLARED.
 */
const NOT_DECLARED = ['milestone']

describe('the contract of the adapter (#1503, #1578)', () => {
  it('declares what it implements, and Jira can be selected', async () => {
    const s = await build()

    for (const args of [['capabilities', '--json'], ['capabilities']]) {
      const result = await run(s, args)
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual(DECLARED)
    }
    expect(boardToolShipsContract('jira')).toBe(true)
    expect(boardToolRefusal('jira')).toBeUndefined()
  })

  it('answers with no manifest, no credentials and no request, so that being offline never reads as "no contract"', async () => {
    const s = await build(null)

    expect((await run(s, ['capabilities', '--json'])).code).toBe(0)
    expect(requests(s)).toEqual([])
    expect(argvLog(s)).not.toMatch(/^(security|secret-tool|git) /m)
  })

  it.each([[['--yaml']], [['--json', 'more']]])('refuses the arguments %j', async (args) => {
    const s = await build()

    const result = await run(s, ['capabilities', ...args])

    expect([result.code, result.stdout]).toEqual([1, ''])
    expect(result.stderr).toContain('capabilities takes --json only')
  })

  it('routes every command it declares, and declares every command of a board it routes', async () => {
    const s = await build()
    const declared = [...DECLARED.commands, ...Object.values(DECLARED.optional).flat()]
    const router = readFileSync(s.cli, 'utf8').split('case "$COMMAND" in\n')[1].split('\n  *)')[0]
    const routed = [...router.matchAll(/^ {2}([a-z][a-z-]*)(?: \| [a-z-]+)*\)/gm)].map((match) => match[1])
    expect(routed.filter((command) => !APART.includes(command) && command !== 'transition').sort()).toEqual([...declared, ...NOT_DECLARED].sort())
    expect(NOT_DECLARED.filter((command) => declared.includes(command))).toEqual([])

    const { stdout } = await run(s, ['no-such-command'])
    expect(/Available commands: (.*)/.exec(stdout)?.[1].split(', ').sort()).toEqual([...declared, ...NOT_DECLARED, ...APART].sort())
    const help = (await run(s, ['help'])).stdout
    expect([...declared, ...NOT_DECLARED].filter((command) => !new RegExp(`^ {2}${command} `, 'm').test(help))).toEqual([])
  })
})
