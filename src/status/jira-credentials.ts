/**
 * Whether Jira can be used from here (#1582, AC-6). The adapter this CLI ships answers, and nothing is read a second time in TypeScript: `credentials` says
 * which source holds them, with no request and without opening the keychain; with the network, `whoami` then `verify` try them.
 *
 * The report says which source it is and never which account, site, email or token: a message of the adapter that names the account loses the name here. An
 * answer this file does not recognise is said to be one. It is never read as good.
 */
import { seconds } from '../lines/run-workflow-cli'
import type { SaaSFoundryManifest } from '../types'
import { askJiraAdapter, type JiraAdapterRun } from '../utils/jira-adapter-run'
import type { Precondition } from './preconditions'

/** What each source of the adapter is called in the report. */
const SOURCES = {
  environment: 'the environment',
  keychain: 'the OS keychain',
  'credentials entry': 'the entry of `sf tools add atlassian`',
  '.env': 'the .env at the project root'
} as const
const STATES = ['usable', 'not-opened', 'unsafe-mode', 'invalid', 'missing'] as const

type Source = keyof typeof SOURCES

export interface JiraCredentialsAnswer {
  state: (typeof STATES)[number]
  source: Source | null
  detail: string | null
}

export interface StatusJiraCredentials {
  /** What `credentials` answered, or why there is no answer to go by. */
  credentials: JiraCredentialsAnswer | { unanswered: string }
  /**
   * Only for a keychain that has the item, once `whoami` asked for its secret: the source `whoami` went on with when that secret was refused or empty (`null`
   * when it found none it could use), or `unknown` when it did not end in time.
   */
  insteadOfKeychain?: Source | null | 'unknown'
  /** What came of `whoami`, then `verify`. Absent when neither ran: `--no-network`, or credentials that cannot be used. */
  access?: { step: 'whoami' | 'verify'; failure: string } | { toLookAt: string[] }
}

/** Runs one command of the adapter for this long at most. Injectable for a spec that starts nothing. */
export type JiraProbe = (args: string[], timeoutMs: number) => Promise<JiraAdapterRun>

export interface JiraCredentialsOptions {
  network: boolean
  probe?: JiraProbe
}

/** `credentials` reads files and asks the keychain a question: it has no reason to last. */
const LOCAL_LIMIT_MS = 10_000
/** For `whoami` and `verify` together. The adapter alone may wait 60 s for each request, and longer when Jira limits the rate. */
export const JIRA_LIMIT_MS = 30_000

export async function collectJiraCredentials(projectRoot: string, manifest: SaaSFoundryManifest | null, options: JiraCredentialsOptions): Promise<StatusJiraCredentials | undefined> {
  if (manifest?.workflow?.tool !== 'jira') return undefined
  const ask = options.probe ?? ((args: string[], timeoutMs: number) => askJiraAdapter(projectRoot, args, timeoutMs))
  const reasonOf = (run: JiraAdapterRun, limit: number): string => (run.timedOut ? `no answer in ${seconds(limit)}` : withoutAccount(errorOf(run.message), manifest.skillsAccounts?.jira))

  const run = await ask(['credentials', '--json'], LOCAL_LIMIT_MS)
  if (run.code === 1) return { credentials: { unanswered: reasonOf(run, LOCAL_LIMIT_MS) } }
  const credentials = credentialsIn(run)
  if (!credentials) return { credentials: { unanswered: UNKNOWN } }
  if (!options.network || run.code !== 0) return { credentials }

  const end = Date.now() + JIRA_LIMIT_MS
  const signedIn = await ask(['whoami'], JIRA_LIMIT_MS)
  const from = sourceNamed(/^Credentials: (.*)$/m.exec(signedIn.stdout)?.[1])
  const answer = credentials.source === 'keychain' ? { credentials, ...insteadOfKeychain(signedIn, from) } : { credentials }
  if (signedIn.code !== 0) return { ...answer, access: { step: 'whoami', failure: reasonOf(signedIn, JIRA_LIMIT_MS) } }
  if (!from || !WHOAMI_PASSED.test(signedIn.stdout)) return { ...answer, access: { step: 'whoami', failure: UNKNOWN } }

  const verified = await ask(['verify', '--json'], Math.max(1, end - Date.now()))
  if (verified.code === 1) return { ...answer, access: { step: 'verify', failure: reasonOf(verified, JIRA_LIMIT_MS) } }
  const checks = checksIn(verified)
  if (!checks) return { ...answer, access: { step: 'verify', failure: UNKNOWN } }
  // A check that waits for another one is not what has to be fixed
  const failed = checks.filter(({ status, reason }) => status === 'fail' && reason !== 'blocked')
  if (verified.code === 2) return { ...answer, access: { step: 'verify', failure: verdictOn(failed) } }
  return { ...answer, access: { toLookAt: checks.filter(({ status }) => status === 'warn').map(({ name }) => name) } }
}

/** A fact Jira did not give says nothing of the project: it is told apart from what the project lacks. */
function verdictOn(failed: Check[]): string {
  const unread = failed.filter(({ reason }) => reason === 'unreadable')
  const lacking = failed.filter((check) => !unread.includes(check))
  return [
    ...(lacking.length > 0 ? [`the Jira project cannot carry the workflow: ${named(lacking)}`] : []),
    ...(unread.length > 0 ? [`Jira could not be read, so this is not known: ${named(unread)}`] : [])
  ].join('; ')
}

/** `whoami` names its source before the first request. When it stopped earlier, only a sentence about another source says that the keychain gave nothing. */
function insteadOfKeychain(run: JiraAdapterRun, from: Source | null): Pick<StatusJiraCredentials, 'insteadOfKeychain'> {
  if (run.timedOut) return { insteadOfKeychain: 'unknown' }
  if (from) return from === 'keychain' ? {} : { insteadOfKeychain: from }
  return /^Error: .*(no Jira credentials found|credentials entry|the \.env)/m.test(run.message) ? { insteadOfKeychain: null } : {}
}

const sourceNamed = (name: unknown): Source | null => (Object.keys(SOURCES) as Source[]).find((source) => source === name) ?? null

const UNKNOWN = 'the Jira adapter gave an answer this CLI does not know'
/** The project was read, or there is no key to read one by: `verify` then names the missing key. */
const WHOAMI_PASSED = /^(Project access: yes \(|Signed in: yes$)/m

/** The sentence of the adapter. Any other line is of bash or of a tool, and may hold a path: it is left out. */
function errorOf(message: string): string {
  const line = message.split('\n').find((text) => text.startsWith('Error: '))
  return line?.slice('Error: '.length).trim() || 'the Jira adapter stopped and gave no reason'
}

/** Some sentences of the adapter name the account, for a person who runs it. Its characters are letters, digits, `-` and `_`. */
function withoutAccount(text: string, account: unknown): string {
  if (typeof account !== 'string' || account === '') return text
  const literal = account.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text.replace(new RegExp(`(?<![\\w-])${literal}(?![\\w-])`, 'g'), '<account>')
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function objectIn({ stdout }: JiraAdapterRun): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(stdout)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** The answer of `credentials`, when it is one of version 1 and its state is the one its exit code tells. */
function credentialsIn(run: JiraAdapterRun): JiraCredentialsAnswer | undefined {
  const { credentialsVersion, state, source, detail } = objectIn(run) ?? {}
  const known = STATES.find((name) => name === state)
  if (credentialsVersion !== 1 || !known) return undefined
  const good = known === 'usable' || known === 'not-opened'
  if (good !== (run.code === 0)) return undefined
  const from = sourceNamed(source)
  // Only credentials that are nowhere, or an account that is no label, come from no source
  if (from === null && (good || known === 'unsafe-mode' || source !== null)) return undefined
  return { state: known, source: from, detail: typeof detail === 'string' ? detail : null }
}

interface Check {
  name: string
  status: 'pass' | 'warn' | 'fail'
  reason?: unknown
}

/** The checks of `verify`, when the report is one of version 1 that agrees with itself and with its exit code. */
function checksIn(run: JiraAdapterRun): Check[] | undefined {
  const { verifyVersion, ok, checks } = objectIn(run) ?? {}
  if (verifyVersion !== 1 || !Array.isArray(checks) || checks.length === 0 || !checks.every(isCheck)) return undefined
  const passed = !checks.some(({ status }) => status === 'fail')
  return ok === passed && passed === (run.code === 0) ? checks : undefined
}
const isCheck = (value: unknown): value is Check => isRecord(value) && typeof value.name === 'string' && /^[a-z-]+$/.test(value.name) && ['pass', 'warn', 'fail'].includes(value.status as string)
const named = (checks: Check[]): string => checks.map(({ name }) => name).join(', ')

const ADAPTER = '.claude/skills/sf-tool-jira/jira-cli.sh'
const ADD_ACCOUNT = 'Run `sf tools add atlassian <account>`, then `sf tools use jira <account>`: `<account>` is a label, never an email.'

const VALUES = '`ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN` and `ATLASSIAN_SITE` (`ATLASSIAN_CLOUD_ID` for a scoped token)'

/** What makes credentials usable again where they are. `sf tools add` changes nothing of an entry that exists. */
function correctionOf(source: Source | null): string {
  if (source === 'environment') return `Set ${VALUES} in the environment.`
  if (source === '.env') return `Set ${VALUES} in the .env at the project root.`
  if (source === null) return ADD_ACCOUNT
  return 'Delete `~/.claude/credentials/atlassian/<account>.env`, then run `sf tools add atlassian <account>`: `<account>` is the label `skillsAccounts.jira` of `.saasfoundry.json` holds.'
}

/** Where the credentials come from. When the keychain has the item and `whoami` could not use it, both are said. */
function heldIn({ credentials, insteadOfKeychain: other }: { credentials: JiraCredentialsAnswer; insteadOfKeychain?: Source | null | 'unknown' }): string {
  if (other === 'unknown') return 'credentials from the OS keychain, if it gave its secret'
  if (other === null) return 'the OS keychain has the credentials, but its secret could not be used'
  if (other) return `credentials from ${SOURCES[other]} (the OS keychain has some too, but its secret could not be used)`
  return credentials.source ? `credentials from ${SOURCES[credentials.source]}` : 'no credentials read'
}

/** One line of the report, on a Jira project only. `fail` says that Jira cannot be used; without the network, credentials nobody found are a `warn`. */
export function checkJiraCredentials(report: { checkedNetwork: boolean; jiraCredentials?: StatusJiraCredentials }): Precondition | undefined {
  const found = report.jiraCredentials
  if (!found) return undefined
  const check = { name: 'jira-credentials', description: 'Jira credentials and access' }
  const { credentials, access } = found
  const unproven = report.checkedNetwork ? 'fail' : 'warn'

  if ('unanswered' in credentials) {
    return {
      ...check,
      status: unproven,
      details: `could not be checked: ${credentials.unanswered}`,
      remediation: `Run \`${ADAPTER} whoami\` to see what stops it. The adapter needs bash, jq and curl.`
    }
  }
  const { state, source, detail } = credentials
  if (state === 'missing') return { ...check, status: unproven, details: `no credentials found${detail ? `. ${detail}` : ''}`, remediation: ADD_ACCOUNT }
  const held = heldIn({ credentials, insteadOfKeychain: found.insteadOfKeychain })
  if (state === 'unsafe-mode') {
    return {
      ...check,
      status: 'fail',
      details: `${held}, which is not mode 0600: it was not used`,
      // The report names no account, and every entry has to be 0600
      remediation: 'Run `chmod 600 ~/.claude/credentials/atlassian/*.env`.'
    }
  }
  if (state === 'invalid') return { ...check, status: 'fail', details: `${held}, which cannot be used${detail ? `: ${detail}` : ''}`, remediation: correctionOf(source) }

  if (!access) {
    if (report.checkedNetwork) return { ...check, status: 'fail', details: `${held}, not tried`, remediation: `Run \`${ADAPTER} whoami\`.` }
    return { ...check, status: 'ok', details: `${held}, not tried (--no-network)` }
  }
  if ('failure' in access) {
    return {
      ...check,
      status: 'fail',
      details: `${held}; \`${access.step}\` did not pass: ${access.failure}`,
      remediation:
        access.step === 'whoami'
          ? `Run \`${ADAPTER} whoami\` once it is fixed. A new token is the developer's to make; when Jira is down or slow, try again later.`
          : `Run \`${ADAPTER} verify\`: it says what to change in Jira or in the mapping, or which right is missing. When Jira is down, slow or could not be read, try again first.`
    }
  }
  const toLookAt = access.toLookAt.length > 0 ? ` (to look at with \`${ADAPTER} verify\`: ${access.toLookAt.join(', ')})` : ''
  return { ...check, status: 'ok', details: `${held}; Jira answers, and the project can carry the workflow${toLookAt}` }
}
