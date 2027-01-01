import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'fs'
import path from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { addAccount, buildSandbox, CLASSIC, clearAccounts, manifestOf, removeSandbox, runOnSite, type Run, type Sandbox, SCOPED, siteOf } from '../../helpers/jira-site-stub'

jest.setTimeout(120_000)

/**
 * `jira-cli.sh credentials` (#1582, AC-6): which source holds the credentials, with no request and without opening the keychain. It walks the sources of every
 * other command, so each case that finds something is compared with what `whoami` then uses.
 */
const ACCOUNT = 'acme-label'
const withAccount = { ...manifestOf('solo'), skillsAccounts: { jira: ACCOUNT } }

let s: Sandbox
beforeEach(async () => {
  s = await buildSandbox()
  execFileSync('git', ['init', '-q'], { cwd: s.project })
  // The keychain says it has the item, and gives the secret only to a command that asks for it
  for (const [name, asks] of [
    ['security', '-w'],
    ['secret-tool', 'lookup']
  ])
    tool(name, [
      `printf '%s\\n' "${name} $*" >> "${s.dir}/keychain-calls"`,
      `[ -f "${s.dir}/keychain/$5" ] || exit 44`,
      `case " $* " in *" ${asks} "*) exec cat "${s.dir}/keychain/$5" ;; esac`,
      'echo "[1]"'
    ])
})
afterEach(() => removeSandbox(s))

const tool = (name: string, lines: string[]): void => {
  writeFileSync(path.join(s.bin, name), ['#!/bin/bash', ...lines, ''].join('\n'))
  chmodSync(path.join(s.bin, name), 0o755)
}
const keychainCalls = (): string => (existsSync(path.join(s.dir, 'keychain-calls')) ? readFileSync(path.join(s.dir, 'keychain-calls'), 'utf8') : '')
const entryFile = (): string => path.join(s.dir, 'home/.claude/credentials/atlassian', `${ACCOUNT}.env`)
const dotenv = (values: Record<string, string>, ignored: boolean): void => {
  if (ignored) writeFileSync(path.join(s.project, '.gitignore'), '.env\n')
  writeFileSync(
    path.join(s.project, '.env'),
    Object.entries(values)
      .map(([key, value]) => `${key}=${value}\n`)
      .join('')
  )
}

/** Runs it, and checks what holds for every run: no request, and no account named, in either form. */
async function look(manifest: unknown = withAccount, env: Record<string, string> = {}): Promise<Run & { answer: Record<string, unknown> }> {
  const run = await runOnSite(s, siteOf('team-managed', 'solo'), manifest, ['credentials', '--json'], env)
  const text = await runOnSite(s, siteOf('team-managed', 'solo'), manifest, ['credentials'], env)
  for (const each of [run, text]) {
    expect(each.requests).toEqual([])
    expect(each.stdout + each.stderr).not.toContain(ACCOUNT)
  }
  expect(text.code).toBe(run.code)
  const answer = JSON.parse(run.stdout) as Record<string, unknown>
  expect(text.stdout).toContain(`Credentials: ${(answer.source as string | null) ?? 'none'}\nState: ${answer.state as string}\n`)
  return { ...run, answer }
}
const sourceOfWhoami = async (env: Record<string, string> = {}): Promise<string | undefined> =>
  /^Credentials: (.*)$/m.exec((await runOnSite(s, siteOf('team-managed', 'solo'), withAccount, ['whoami'], env)).stdout)?.[1]

describe('jira-cli.sh credentials names the source the other commands use', () => {
  it.each([
    ['classic', CLASSIC],
    ['scoped', SCOPED]
  ])('environment, keychain, entry, then .env, with a %s token', async (kind, values) => {
    dotenv(values, true)
    await addAccount(s, ACCOUNT, values)
    await addAccount(s, ACCOUNT, values, 'keychain')

    const usable = (source: string) => ({ credentialsVersion: 1, state: 'usable', source, kind, detail: null })
    expect(await look(withAccount, values)).toMatchObject({ code: 0, stderr: '', answer: usable('environment') })
    expect(await sourceOfWhoami(values)).toBe('environment')
    expect(keychainCalls()).toBe('')

    expect(await look()).toMatchObject({ code: 0, answer: { credentialsVersion: 1, state: 'not-opened', source: 'keychain', kind: null, detail: null } })
    // Its secret was never asked for, so no window asks for a password
    expect(keychainCalls()).toMatch(new RegExp(`^security find-generic-password -s saasfoundry-jira -a ${ACCOUNT}$`, 'm'))
    expect(keychainCalls()).not.toMatch(/ -[wg]\b/)
    expect(await sourceOfWhoami()).toBe('keychain')

    await clearAccounts(s)
    await addAccount(s, ACCOUNT, values)
    expect(await look()).toMatchObject({ code: 0, answer: usable('credentials entry') })
    expect(await sourceOfWhoami()).toBe('credentials entry')

    await clearAccounts(s)
    expect(await look()).toMatchObject({ code: 0, answer: usable('.env') })
    expect(await sourceOfWhoami()).toBe('.env')
  })

  it('asks secret-tool whether the item exists, and never looks the secret up', async () => {
    await addAccount(s, ACCOUNT, CLASSIC, 'keychain')
    // No `security` anywhere on this PATH, as on Linux
    const bin = path.join(s.dir, 'linux')
    mkdirSync(bin)
    for (const name of ['bash', 'cat', 'grep', 'env', 'curl', 'jq', 'git', 'stat', 'tr', 'sed', 'dirname', 'secret-tool']) {
      const own = path.join(s.bin, name)
      symlinkSync(existsSync(own) ? own : execFileSync('/usr/bin/which', [name], { encoding: 'utf8' }).trim(), path.join(bin, name))
    }

    expect(await look(withAccount, { PATH: bin })).toMatchObject({ code: 0, answer: { state: 'not-opened', source: 'keychain' } })
    expect(keychainCalls()).toBe(`secret-tool search service saasfoundry-jira account ${ACCOUNT}\n`.repeat(2))

    await clearAccounts(s)
    expect(await look(withAccount, { PATH: bin })).toMatchObject({ code: 2, answer: { state: 'missing' } })
  })
})

describe('jira-cli.sh credentials says what cannot be used', () => {
  it.each([0o644, 0o640, 0o604, 0o700, 0o400])('an entry of mode %s, which it does not read', async (mode) => {
    await addAccount(s, ACCOUNT, CLASSIC)
    chmodSync(entryFile(), mode)

    expect(await look()).toMatchObject({ code: 2, answer: { state: 'unsafe-mode', source: 'credentials entry', kind: null, detail: null } })
  })

  it.each<[string, Record<string, string>, string]>([
    ['no token', { ATLASSIAN_SITE: CLASSIC.ATLASSIAN_SITE }, 'the credentials entry holds no ATLASSIAN_API_TOKEN'],
    ['no email', { ...CLASSIC, ATLASSIAN_EMAIL: '' }, 'ATLASSIAN_EMAIL is missing from the credentials entry'],
    ['a site that is not of Jira Cloud', { ...CLASSIC, ATLASSIAN_SITE: 'elsewhere.example.com' }, 'ATLASSIAN_SITE from the credentials entry is not a Jira Cloud site'],
    ['a scoped token and no cloud id', { ...CLASSIC, ATLASSIAN_TOKEN_KIND: 'scoped' }, 'a scoped token needs ATLASSIAN_CLOUD_ID']
  ])('an entry with %s', async (_name, values, detail) => {
    await addAccount(s, ACCOUNT, values)

    const { code, answer } = await look()

    expect({ code, answer }).toMatchObject({ code: 2, answer: { state: 'invalid', source: 'credentials entry', kind: null } })
    expect(answer.detail).toMatch(new RegExp(`^${detail}`))
    expect(answer.detail).not.toContain('elsewhere')
  })

  it('an account that is no label, without repeating it', async () => {
    const { code, answer, stdout } = await look({ ...withAccount, skillsAccounts: { jira: 'someone@example.com' } })

    expect({ code, answer }).toMatchObject({ code: 2, answer: { state: 'invalid', source: null, detail: expect.stringContaining('must be a label') } })
    expect(stdout).not.toContain('someone')
  })

  it.each<[string, unknown, () => void, string]>([
    ['no account is recorded', manifestOf('solo'), () => undefined, 'skillsAccounts.jira of .saasfoundry.json names no account.'],
    ['the account is nowhere', withAccount, () => undefined, 'The account of skillsAccounts.jira is not in the keychain and has no entry.'],
    ['the .env is not ignored', withAccount, () => dotenv(CLASSIC, false), 'Git does not ignore it']
  ])('nothing, when %s', async (_name, manifest, arrange, detail) => {
    arrange()
    const { code, answer } = await look(manifest)

    expect({ code, answer }).toMatchObject({ code: 2, answer: { state: 'missing', source: null, kind: null, detail: expect.stringContaining(detail) } })
  })

  it('exits 1 with nothing on stdout when it could not look: a manifest that is not JSON, an argument it does not know', async () => {
    const site = siteOf('team-managed', 'solo')
    expect(await runOnSite(s, site, '{', ['credentials', '--json'], {})).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('Error: cannot read .saasfoundry.json') })
    expect(await runOnSite(s, site, withAccount, ['credentials', '--manifest'], {})).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('credentials takes --json only') })
  })
})
