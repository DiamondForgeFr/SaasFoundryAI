import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { readBranchProtection, type BranchProtection } from '../harness/branch-protection'
import type { CreatedLineKind } from './create'
import type { LineSettings } from './settings'

/**
 * What protects a line on the forge (#1437, FR-LINES-006, AC-4): a milestone line, kept current on the line before it with a
 * rebase, takes a `--force-with-lease` push, and the release line never does.
 *
 * Protection follows the line, as **pattern-level repository rulesets that SaaSFoundry owns and recognises by their name**: one
 * ruleset per kind of line, never one per branch, so nothing piles up and nothing needs cleaning when a line ships. A pattern also
 * covers a line cut by hand or by MoltenTerm.
 *
 * | Line                                  | Required                       | How                                                                             |
 * | ------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------- |
 * | release line `rc-{version}`           | refuses force pushes           | our ruleset `SaaSFoundry lines: release`: `non_fast_forward` on `rc-*`          |
 * | milestone and stream, `sync: merge`   | refuse force pushes            | our ruleset `SaaSFoundry lines: milestone and stream`                           |
 * | milestone and stream, `sync: rebase`  | accept `--force-with-lease`    | nothing is created; a foreign rule that refuses is reported, never edited; our  |
 * |                                       |                                | own merge-era ruleset, if it exists, is deleted                                 |
 * | working branch                        | protected                      | read only, never created or changed                                             |
 *
 * It never writes a ruleset that is not ours. Everything is idempotent: a ruleset that is already what is needed is `already`, so
 * that a rerun finishes what a run without the permission left undone. A failure is never silent: it names the reason, the ruleset
 * as a file, and the command an administrator runs.
 *
 * The repository is read from origin's URL and passed explicitly (`repos/<owner>/<repo>`), never as `{owner}/{repo}`: `gh` resolves
 * that placeholder through `gh repo set-default`, which in a fork can point at the upstream, where a ruleset would be written to
 * someone else's repository. Classic branch protection (not rulesets) is not read: GitHub shows it to administrators only.
 */

export const RELEASE_RULESET_NAME = 'SaaSFoundry lines: release'
export const MERGE_LINES_RULESET_NAME = 'SaaSFoundry lines: milestone and stream'

/** The rule that refuses a force push (and any push that is not a fast-forward). */
export const NON_FAST_FORWARD = 'non_fast_forward'

/** Runs `gh` with the given arguments and, when `input` is given, writes it on the standard input. Resolves the standard output. */
export type GhApi = (args: string[], input?: string) => Promise<string>

export interface GithubRepository {
  host: string
  owner: string
  repo: string
}

const NAME = '[A-Za-z0-9_.-]+'

/**
 * The repository an origin URL names on GitHub, or `null`: `https://github.com/o/r(.git)`, `git@github.com:o/r.git`,
 * `ssh://git@github.com/o/r.git`, `git://github.com/o/r.git`. Another host is read only when `GH_HOST` names it (GitHub
 * Enterprise). The URL is never printed: it may carry a credential.
 */
export function parseGithubRemote(url: string, env: NodeJS.ProcessEnv = process.env): GithubRepository | null {
  const patterns = [new RegExp(`^(?:https?|git|ssh)://(?:[^/@]+@)?([^/:@]+)(?::\\d+)?/(${NAME})/(${NAME})/?$`), new RegExp(`^(?:[^/@:]+@)?([^/:@]+):(${NAME})/(${NAME})/?$`)]
  for (const pattern of patterns) {
    const match = pattern.exec(url.trim())
    if (match === null) continue
    const [, host, owner, name] = match
    const repo = name.replace(/\.git$/, '')
    const known = host.toLowerCase() === 'github.com' || (env.GH_HOST !== undefined && env.GH_HOST !== '' && host.toLowerCase() === env.GH_HOST.toLowerCase())
    if (known && repo !== '' && repo !== '.' && repo !== '..') return { host: host.toLowerCase(), owner, repo }
  }
  return null
}

/** The repository of the first URL that names one, from `originUrls`. */
export function firstGithubRepository(urls: string[], env: NodeJS.ProcessEnv = process.env): GithubRepository | null {
  for (const url of urls) {
    const repository = parseGithubRemote(url, env)
    if (repository !== null) return repository
  }
  return null
}

// ---- the desired rulesets ----------------------------------------------------------------------------------------------------

export interface DesiredRuleset {
  name: string
  kind: 'release' | 'merge-lines'
  /** The ref patterns it covers, `refs/heads/rc-*`. */
  include: string[]
  /** The rule types it sets. */
  rules: string[]
}

export type DesiredRulesets = { ok: true; release: DesiredRuleset; mergeLines: DesiredRuleset } | { ok: false; error: string }

/** A branch pattern as a ref glob: its one placeholder becomes `*`. A glob character in the rest would be read by the forge, so it is refused. */
function refGlob(pattern: string, placeholder: '{version}' | '{name}'): string | null {
  const literal = pattern.replace(placeholder, '')
  if (/[*?[\]\\]/.test(literal)) return null
  return `refs/heads/${pattern.replace(placeholder, '*')}`
}

/**
 * The rulesets the lines need, from the branch patterns of the project: `rc-{version}` becomes `refs/heads/rc-*`. Pure. A pattern
 * that holds a glob character (`*`, `?`, `[`) in its literal part cannot be turned into a ref pattern that means what it says.
 */
export function desiredRulesets(settings: LineSettings, releasePattern: string): DesiredRulesets {
  const release = refGlob(releasePattern, '{version}')
  const milestone = refGlob(settings.branchNaming.milestone, '{version}')
  const stream = refGlob(settings.branchNaming.stream, '{name}')
  const bad = [
    ['workflow.branchNaming.release', release, releasePattern],
    ['workflow.branchNaming.milestone', milestone, settings.branchNaming.milestone],
    ['workflow.branchNaming.stream', stream, settings.branchNaming.stream]
  ].find(([, glob]) => glob === null)
  if (bad !== undefined || release === null || milestone === null || stream === null) {
    return {
      ok: false,
      error: `${bad?.[0] ?? 'A branch pattern'} is ${JSON.stringify(bad?.[2])}, which holds a character that GitHub reads as a pattern (* ? [ ]): a ruleset on it would not cover the branches of the lines.`
    }
  }
  return {
    ok: true,
    release: { name: RELEASE_RULESET_NAME, kind: 'release', include: [release], rules: [NON_FAST_FORWARD] },
    mergeLines: { name: MERGE_LINES_RULESET_NAME, kind: 'merge-lines', include: [milestone, stream], rules: [NON_FAST_FORWARD] }
  }
}

/** The body that creates a ruleset. No bypass actor: nobody is let past it by us. */
export function rulesetBody(desired: DesiredRuleset): Record<string, unknown> {
  return {
    name: desired.name,
    target: 'branch',
    enforcement: 'active',
    conditions: { ref_name: { include: desired.include, exclude: [] } },
    rules: desired.rules.map((type) => ({ type })),
    bypass_actors: []
  }
}

// ---- what the forge has ---------------------------------------------------------------------------------------------------

interface OwnedRuleset {
  id: number
  name: string
  enforcement: string
  target: string
  include: string[]
  exclude: string[]
  rules: Record<string, unknown>[]
  bypassActors: unknown[]
}

/** A rule that applies to a branch, as `GET rules/branches/<branch>` lists it. */
interface EffectiveRule {
  type: string
  rulesetId: number | null
  sourceType: string | null
  source: string | null
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [])

function ownedFrom(raw: unknown): OwnedRuleset | null {
  if (!isRecord(raw) || typeof raw.id !== 'number' || typeof raw.name !== 'string') return null
  const conditions = isRecord(raw.conditions) && isRecord(raw.conditions.ref_name) ? raw.conditions.ref_name : {}
  return {
    id: raw.id,
    name: raw.name,
    enforcement: typeof raw.enforcement === 'string' ? raw.enforcement : '',
    target: typeof raw.target === 'string' ? raw.target : '',
    include: strings(conditions.include),
    exclude: strings(conditions.exclude),
    rules: Array.isArray(raw.rules) ? raw.rules.filter(isRecord) : [],
    bypassActors: Array.isArray(raw.bypass_actors) ? raw.bypass_actors : []
  }
}

/** Whether the ruleset is what `desired` asks: active, on branches, with every pattern and every rule. Extra rules, patterns and bypass actors are an administrator's and stay. */
function satisfies(owned: OwnedRuleset, desired: DesiredRuleset): boolean {
  return (
    owned.enforcement === 'active' &&
    owned.target === 'branch' &&
    desired.include.every((pattern) => owned.include.includes(pattern)) &&
    desired.rules.every((type) => owned.rules.some((rule) => rule.type === type))
  )
}

/** The body of an update: what the administrator set stays, and what is missing is added. */
function mergedBody(owned: OwnedRuleset, desired: DesiredRuleset): Record<string, unknown> {
  return {
    name: owned.name,
    target: 'branch',
    enforcement: 'active',
    conditions: { ref_name: { include: [...owned.include, ...desired.include.filter((pattern) => !owned.include.includes(pattern))], exclude: owned.exclude } },
    rules: [...owned.rules, ...desired.rules.filter((type) => !owned.rules.some((rule) => rule.type === type)).map((type) => ({ type }))],
    bypass_actors: owned.bypassActors
  }
}

function effectiveFrom(raw: unknown): EffectiveRule[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(isRecord).map((rule) => ({
    type: typeof rule.type === 'string' ? rule.type : '',
    rulesetId: typeof rule.ruleset_id === 'number' ? rule.ruleset_id : null,
    sourceType: typeof rule.ruleset_source_type === 'string' ? rule.ruleset_source_type : null,
    source: typeof rule.ruleset_source === 'string' ? rule.ruleset_source : null
  }))
}

// ---- gh -----------------------------------------------------------------------------------------------------------------------

/** How long a call to the GitHub API may take when `--timeout` asks for less: a ruleset read or written is not a call to cut short (#1438). */
export const GH_TIMEOUT_MS = 30_000

/** The bound of a call to the GitHub API under `--timeout <s>`: what was asked, but never less than `GH_TIMEOUT_MS`. */
export const ghTimeoutFor = (timeoutMs: number): number => Math.max(timeoutMs, GH_TIMEOUT_MS)

/**
 * `gh` in `cwd`, bounded in time (`timeoutMs`, 30 s by default). A failure carries what `gh` said on both of its outputs, since the forge
 * answers its reason on one and `gh` its summary on the other.
 */
export function ghApiIn(cwd: string, env: NodeJS.ProcessEnv = process.env, timeoutMs: number = GH_TIMEOUT_MS): GhApi {
  return (args, input) =>
    new Promise((resolve, reject) => {
      let child: ReturnType<typeof spawn>
      try {
        child = spawn('gh', args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
      } catch (error) {
        reject(error)
        return
      }
      let stdout = ''
      let stderr = ''
      let done = false
      const finish = (action: () => void): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        action()
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish(() => reject(new Error(`gh did not answer within ${Number((timeoutMs / 1000).toFixed(1))} s`)))
      }, timeoutMs)
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length < 4 * 1024 * 1024) stdout += chunk
      })
      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < 64 * 1024) stderr += chunk
      })
      child.on('error', (error) => finish(() => reject((error as NodeJS.ErrnoException).code === 'ENOENT' ? new Error('gh is not installed or not on the PATH') : error)))
      child.on('close', (code) => finish(() => (code === 0 ? resolve(stdout) : reject(new Error(`${stderr.trim()}\n${stdout.trim()}`.trim() || `gh exited with status ${code ?? 'unknown'}`)))))
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(input ?? '')
    })
}

export type GhFailureKind = 'plan' | 'admin' | 'auth' | 'missing' | 'other'

/** What a failure of `gh api` says about why: the plan of the repository, the permission of the token, or something else. */
export function classifyGhFailure(message: string): { kind: GhFailureKind; summary: string } {
  if (/upgrade to github pro|make this repository public/i.test(message)) {
    return { kind: 'plan', summary: 'rulesets on a private repository need GitHub Pro, Team or Enterprise, and this repository is on a plan that has none (or make it public)' }
  }
  if (/must have admin rights|admin access|resource not accessible|HTTP 403/i.test(message)) {
    return { kind: 'admin', summary: 'the token has no permission to change the rulesets of this repository (it needs admin on the repository)' }
  }
  if (/HTTP 401|bad credentials|gh auth login|not logged in|authentication/i.test(message)) {
    return { kind: 'auth', summary: 'gh is not authenticated for this repository (run gh auth login)' }
  }
  if (/not installed|not on the path|ENOENT/i.test(message)) return { kind: 'missing', summary: 'gh is not installed or not on the PATH' }
  const first =
    message
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line !== '') ?? 'the call failed'
  return { kind: 'other', summary: first.slice(0, 200) }
}

const apiPath = (repository: GithubRepository, rest = ''): string => `repos/${repository.owner}/${repository.repo}${rest}`

async function getJson(api: GhApi, repository: GithubRepository, rest: string): Promise<unknown> {
  return JSON.parse(await api(['api', '--hostname', repository.host, apiPath(repository, rest)]))
}

// ---- the plan -------------------------------------------------------------------------------------------------------------------

/** A ruleset that is not ours and refuses a force push on a line that has to accept it. */
export interface ForeignRuleset {
  id: number | null
  name: string | null
  sourceType: string | null
  source: string | null
}

export interface ProtectionAction {
  type: 'create' | 'update' | 'delete'
  name: string
  id: number | null
  /** The body sent (create, update); `null` for a delete. */
  body: Record<string, unknown> | null
  /** The call, as the plan prints it. */
  call: string
}

export interface ProtectionLine {
  subject: string
  /** What is required of it, or where it stands. */
  text: string
  detail: string
}

export type Admin = 'yes' | 'no' | 'unknown'

export interface ProtectionPlan {
  repository: GithubRepository | null
  /** Why nothing can be read or written (origin is not on GitHub); the rule to apply by hand. */
  unsupported: string | null
  /** A problem of the project's own settings, found before anything is changed: the command refuses to go on. */
  blocking: string | null
  admin: Admin
  /** What the new branch needs: refuse force pushes, or accept `--force-with-lease`. */
  expectation: 'refuses' | 'accepts'
  /** The branch the expectation is about. */
  branch: string
  lines: ProtectionLine[]
  actions: ProtectionAction[]
  /** Foreign rulesets that refuse a force push the line must accept: reported, never edited. */
  blockedBy: ForeignRuleset[]
  /** Why the rulesets of the repository could not be listed (a plan without rulesets, a token that cannot read them): nothing can be ensured. */
  readError: { kind: GhFailureKind; summary: string } | null
  /** The rule to apply by hand, in a sentence: what the line needs, whoever applies it. */
  manual: string
  /** A ruleset of ours that exists and still does not apply to the branch (an exclusion): nothing to write can fix it. */
  stuck: string | null
  warnings: string[]
}

export interface ProtectionInput {
  api: GhApi
  repository: GithubRepository | null
  branch: string
  kind: CreatedLineKind
  settings: LineSettings
  releasePattern: string
  workingBranch: string
}

const shownRuleset = (rule: { name: string | null; id: number | null; sourceType: string | null }): string =>
  `${rule.name === null ? 'a ruleset' : `ruleset "${rule.name}"`}${rule.id === null ? '' : ` (id ${rule.id}${rule.sourceType === null ? '' : `, ${rule.sourceType.toLowerCase()}`})`}`

/**
 * Reads what protects the new line and what has to change, and writes nothing. It asks the forge for: whether the token is an
 * administrator, the rulesets of the repository (ours by name), the rules that apply to the line's branch (the branch need not
 * exist: the forge answers for a name), and the protection of the working branch.
 */
export async function readProtection(input: ProtectionInput): Promise<ProtectionPlan> {
  const { api, repository, branch, kind, settings } = input
  const expectation = kind === 'release' || settings.sync === 'merge' ? 'refuses' : 'accepts'
  const manual =
    expectation === 'refuses'
      ? `refuse force pushes (non-fast-forward updates) on ${branch}, with a repository ruleset or a branch protection rule`
      : `accept a --force-with-lease push on ${branch}: no ruleset or protection rule may refuse force pushes there`
  const empty: ProtectionPlan = {
    repository,
    unsupported: null,
    blocking: null,
    admin: 'unknown',
    expectation,
    branch,
    lines: [],
    actions: [],
    blockedBy: [],
    readError: null,
    manual,
    stuck: null,
    warnings: []
  }
  if (repository === null) {
    return { ...empty, unsupported: `origin is not a GitHub repository this command can read, so it cannot protect the line: ${manual}.` }
  }

  const desired = desiredRulesets(settings, input.releasePattern)
  if (!desired.ok) return { ...empty, blocking: desired.error }
  const own = kind === 'release' ? desired.release : desired.mergeLines
  const releaseGlob = desired.release.include[0].replace(/^refs\/heads\//, '')

  const plan: ProtectionPlan = { ...empty, lines: [], actions: [], blockedBy: [], warnings: [] }
  const fail = (error: unknown) => classifyGhFailure(error instanceof Error ? error.message : String(error))

  // the permission: only an administrator writes a ruleset. Known before anything is written, so that a plan can say it.
  try {
    const body = await getJson(api, repository, '')
    const admin = isRecord(body) && isRecord(body.permissions) ? body.permissions.admin : undefined
    plan.admin = admin === true ? 'yes' : admin === false ? 'no' : 'unknown'
  } catch (error) {
    plan.admin = 'unknown'
    plan.warnings.push(`The permission of the token on ${repository.owner}/${repository.repo} could not be read: ${fail(error).summary}.`)
  }

  // the rulesets of the repository, and which of them are ours
  let ownedRelease: OwnedRuleset | null = null
  let ownedMerge: OwnedRuleset | null = null
  let rulesetsRead = true
  try {
    const listed = await getJson(api, repository, '/rulesets?includes_parents=false&per_page=100')
    const entries = Array.isArray(listed) ? listed.filter(isRecord) : []
    for (const entry of entries) {
      const wanted = entry.name === RELEASE_RULESET_NAME ? 'release' : entry.name === MERGE_LINES_RULESET_NAME ? 'merge' : null
      if (wanted === null || typeof entry.id !== 'number' || (typeof entry.source_type === 'string' && entry.source_type !== 'Repository')) continue
      const full = ownedFrom(await getJson(api, repository, `/rulesets/${entry.id}`))
      if (full === null) continue
      if (wanted === 'release') ownedRelease = ownedRelease ?? full
      else ownedMerge = ownedMerge ?? full
    }
  } catch (error) {
    rulesetsRead = false
    plan.readError = fail(error)
  }

  // the rules that apply to the line's branch, whoever set them
  let effective: EffectiveRule[] | null = null
  try {
    effective = effectiveFrom(await getJson(api, repository, `/rules/branches/${encodeURIComponent(branch)}`))
  } catch (error) {
    plan.warnings.push(`The rules that apply to ${branch} could not be read: ${fail(error).summary}.`)
  }
  const refusing = (effective ?? []).filter((rule) => rule.type === NON_FAST_FORWARD)

  const ownedOf = kind === 'release' ? ownedRelease : ownedMerge
  const call = (method: string, id?: number): string => `${method} ${apiPath(repository, id === undefined ? '/rulesets' : `/rulesets/${id}`)}`
  const sync = settings.sync

  if (expectation === 'refuses') {
    const subject = branch
    if (refusing.length > 0) {
      const first = refusing[0]
      const byOurs = ownedOf !== null && first.rulesetId === ownedOf.id
      plan.lines.push({
        subject,
        text: 'refuses force pushes',
        detail: byOurs ? `ruleset "${own.name}" already applies` : `${shownRuleset({ name: null, id: first.rulesetId, sourceType: first.sourceType })} already applies`
      })
    } else if (!rulesetsRead) {
      plan.lines.push({ subject, text: 'must refuse force pushes', detail: `the rulesets could not be read: ${plan.readError?.summary ?? 'unknown'}` })
    } else if (ownedOf === null) {
      plan.actions.push({ type: 'create', name: own.name, id: null, body: rulesetBody(own), call: call('POST') })
      plan.lines.push({ subject, text: 'must refuse force pushes', detail: `ruleset "${own.name}" is created (${own.include.join(', ')})` })
    } else if (!satisfies(ownedOf, own)) {
      plan.actions.push({ type: 'update', name: own.name, id: ownedOf.id, body: mergedBody(ownedOf, own), call: call('PUT', ownedOf.id) })
      plan.lines.push({ subject, text: 'must refuse force pushes', detail: `ruleset "${own.name}" exists and is brought up to date` })
    } else if (effective !== null) {
      plan.stuck = `ruleset "${own.name}" exists and asks for it, yet does not apply to ${branch}: check its excluded refs and its enforcement`
      plan.lines.push({ subject, text: 'must refuse force pushes', detail: plan.stuck })
    } else {
      plan.lines.push({ subject, text: 'must refuse force pushes', detail: `ruleset "${own.name}" exists; whether it applies could not be read` })
    }
  } else {
    // rebase: the line accepts --force-with-lease, so no rule may refuse it
    const subject = branch
    const ours = ownedMerge
    const foreign = refusing.filter((rule) => ours === null || rule.rulesetId !== ours.id)
    if (ours !== null) {
      plan.actions.push({ type: 'delete', name: ours.name, id: ours.id, body: null, call: call('DELETE', ours.id) })
    }
    if (effective === null) {
      plan.lines.push({ subject, text: `accepts --force-with-lease (sync: ${sync})`, detail: 'could not be checked: the rules of the branch could not be read' })
    } else if (foreign.length > 0) {
      for (const rule of foreign) {
        let name: string | null = null
        if (rule.rulesetId !== null) {
          try {
            const full = await getJson(api, repository, `/rulesets/${rule.rulesetId}`)
            name = isRecord(full) && typeof full.name === 'string' ? full.name : null
          } catch {
            name = null
          }
        }
        plan.blockedBy.push({ id: rule.rulesetId, name, sourceType: rule.sourceType, source: rule.source })
      }
      plan.lines.push({
        subject,
        text: 'refuses force pushes',
        detail: `blocked by ${plan.blockedBy.map(shownRuleset).join(', ')}: exclude ${settings.branchNaming[kind === 'stream' ? 'stream' : 'milestone'].replace(/\{(version|name)\}/, '*')} from it, a ruleset that is not ours is never edited here`
      })
    } else {
      plan.lines.push({
        subject,
        text: `accepts --force-with-lease (sync: ${sync})`,
        detail: ours !== null ? `ruleset "${ours.name}" refuses it today; it is ours, left from sync: merge, and is deleted` : 'no ruleset refuses it (classic branch protection is not read)'
      })
    }
  }

  // the release line, when it is not the line being created: read only, set when a release is frozen
  if (kind !== 'release') {
    if (ownedRelease === null) {
      plan.lines.push({ subject: releaseGlob, text: 'not protected yet', detail: `ruleset "${RELEASE_RULESET_NAME}" is set when a release is frozen (sf workflow line create --freeze)` })
    } else if (satisfies(ownedRelease, desired.release)) {
      plan.lines.push({ subject: releaseGlob, text: 'refuses force pushes', detail: `ruleset "${RELEASE_RULESET_NAME}" exists` })
    } else {
      plan.lines.push({ subject: releaseGlob, text: 'not fully protected', detail: `ruleset "${RELEASE_RULESET_NAME}" exists and does not set everything it should: a freeze brings it up to date` })
    }
  }

  // the working branch: read only (D11)
  const working = await workingBranchProtection(api, repository, input.workingBranch)
  plan.lines.push({
    subject: input.workingBranch,
    text: working === 'protected' ? 'protected' : working === 'unprotected' ? 'unprotected' : 'protection unknown',
    detail: working === 'unprotected' ? 'it takes a push with no pull request and no check (read only, never changed here)' : 'read only, never changed here'
  })
  if (working === 'unprotected')
    plan.warnings.push(`The working branch "${input.workingBranch}" is not protected: a pull request and a status check are not required there. This command never creates that protection.`)
  return plan
}

/** The protection of the working branch, through the existing reader, with the placeholder repository replaced by the explicit one. */
async function workingBranchProtection(api: GhApi, repository: GithubRepository, branch: string): Promise<BranchProtection> {
  const explicit = (args: string[]): Promise<string> => api(['api', '--hostname', repository.host, ...args.slice(1).map((arg) => arg.replace('repos/{owner}/{repo}', apiPath(repository)))])
  return readBranchProtection({ targetPath: '', branch, gh: explicit })
}

// ---- writing it -------------------------------------------------------------------------------------------------------------------

export interface ProtectionStep {
  action: ProtectionAction
  result: 'done' | 'failed'
  message: string | null
}

export type ProtectionState = 'ok' | 'already' | 'applied' | 'blocked-by' | 'failed' | 'unknown' | 'unsupported'

export interface ProtectionOutcome {
  state: ProtectionState
  detail: string
  steps: ProtectionStep[]
  /** For `failed` and `blocked-by`: the reason, and what an administrator runs. */
  failure: { reason: string; commands: string[]; file: string | null } | null
  warnings: string[]
}

const gh = (repository: GithubRepository, ...rest: string[]): string => ['gh', 'api', '--hostname', repository.host, ...rest].join(' ')

/** The commands an administrator runs for the actions that could not be made, with the bodies written to a file that is not guessable. */
export function manualCommands(repository: GithubRepository, actions: ProtectionAction[]): { commands: string[]; file: string | null } {
  const writes = actions.filter((action) => action.body !== null)
  let file: string | null = null
  if (writes.length > 0) {
    const dir = mkdtempSync(path.join(tmpdir(), 'sf-line-protection-'))
    file = path.join(dir, 'rulesets.json')
    writeFileSync(file, `${JSON.stringify(writes.length === 1 ? writes[0].body : writes.map((action) => ({ call: action.call, body: action.body })), null, 2)}\n`, { mode: 0o600 })
  }
  const commands = actions.map((action) => {
    if (action.type === 'delete') return gh(repository, '--method', 'DELETE', apiPath(repository, `/rulesets/${action.id}`))
    const target = action.type === 'create' ? apiPath(repository, '/rulesets') : apiPath(repository, `/rulesets/${action.id}`)
    return gh(repository, '--method', action.type === 'create' ? 'POST' : 'PUT', target, '--input', writes.length === 1 ? (file ?? '<file>') : `<the body of ${action.name} in ${file ?? 'the file'}>`)
  })
  return { commands, file }
}

/**
 * Makes what the plan says, then checks the effective rules of the branch: a mismatch is `failed`, never `done`. Without admin it
 * writes nothing and says what to run. A foreign rule that blocks a rebase line is `blocked-by`, which is not written around.
 */
export async function applyProtection(input: ProtectionInput, plan: ProtectionPlan): Promise<ProtectionOutcome> {
  const { api, repository } = input
  if (plan.unsupported !== null || repository === null) return { state: 'unsupported', detail: plan.unsupported ?? 'origin is not a GitHub repository', steps: [], failure: null, warnings: [] }
  const failed = (why: string, actions: ProtectionAction[]): ProtectionOutcome => {
    const { commands, file } = manualCommands(repository, actions)
    return { state: 'failed', detail: why, steps: [], failure: { reason: why, commands, file }, warnings: [] }
  }

  // the rulesets could not be listed, so none can be ensured: the rule is the administrator's to apply
  if (plan.readError !== null && plan.expectation === 'refuses' && plan.actions.length === 0) {
    return failed(`the rulesets of the repository could not be read: ${plan.readError.summary}. Apply the rule by hand: ${plan.manual}`, [])
  }
  if (plan.stuck !== null) return failed(plan.stuck, [])

  const steps: ProtectionStep[] = []
  if (plan.actions.length > 0) {
    if (plan.admin === 'no') return failed('the token has no admin permission on the repository, and only an administrator changes rulesets', plan.actions)
    for (const action of plan.actions) {
      const args = [
        'api',
        '--hostname',
        repository.host,
        '--method',
        action.type === 'create' ? 'POST' : action.type === 'update' ? 'PUT' : 'DELETE',
        apiPath(repository, action.type === 'create' ? '/rulesets' : `/rulesets/${action.id}`)
      ]
      try {
        if (action.body === null) await api(args)
        else await api([...args, '--input', '-'], JSON.stringify(action.body))
        steps.push({ action, result: 'done', message: null })
      } catch (error) {
        const why = classifyGhFailure(error instanceof Error ? error.message : String(error))
        steps.push({ action, result: 'failed', message: why.summary })
        const outcome = failed(
          why.summary,
          plan.actions.filter((candidate) => !steps.some((step) => step.action === candidate && step.result === 'done'))
        )
        return { ...outcome, steps }
      }
    }
  }

  // a ruleset that is not ours refuses what the line has to accept: whatever of ours had to go is gone, the rest is the owner's to change
  if (plan.blockedBy.length > 0) {
    return {
      state: 'blocked-by',
      detail: `the line does not accept --force-with-lease: ${plan.blockedBy.map(shownRuleset).join(', ')} refuse${plan.blockedBy.length === 1 ? 's' : ''} force pushes on it`,
      steps,
      failure: { reason: 'a ruleset that is not ours refuses force pushes on the line', commands: [], file: null },
      warnings: []
    }
  }

  // verify what the forge now says of the branch
  let after: EffectiveRule[] | null = null
  try {
    after = effectiveFrom(await getJson(api, repository, `/rules/branches/${encodeURIComponent(plan.branch)}`))
  } catch {
    after = null
  }
  if (after === null) {
    return {
      state: steps.length > 0 ? 'applied' : 'unknown',
      detail: 'what the forge now says of the branch could not be read, so the result is not verified',
      steps,
      failure: null,
      warnings: ['The rules that apply to the branch could not be read after the change: check them on the forge.']
    }
  }
  const refuses = after.some((rule) => rule.type === NON_FAST_FORWARD)
  if (plan.expectation === 'refuses' && !refuses) return { ...failed('the forge does not report a rule that refuses force pushes on the branch after the change', []), steps }
  if (plan.expectation === 'accepts' && refuses) return { ...failed('a rule still refuses force pushes on the branch after the change', []), steps }
  if (steps.length > 0)
    return { state: 'applied', detail: plan.expectation === 'refuses' ? 'the branch refuses force pushes' : 'the branch accepts --force-with-lease', steps, failure: null, warnings: [] }
  return {
    state: plan.expectation === 'refuses' ? 'already' : 'ok',
    detail: plan.expectation === 'refuses' ? 'the branch already refuses force pushes' : 'no rule refuses force pushes on the branch',
    steps,
    failure: null,
    warnings: []
  }
}
