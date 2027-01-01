import { spawn } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import type { GhApi } from '../../lines/protection'
import { execFileSync } from './bounded-child'
import { sandboxGitEnv } from './pushed-git-sandbox'

/**
 * The forge of the specs of `sf workflow line create` (#1437): a `gh` that answers for one repository, `example/lines`, from a
 * state directory, and the `pre-receive` hook of the bare origin that refuses what the rulesets of that state refuse. Both are the
 * one script `lines-forge-script.cjs` (not named like this helper: Jest would resolve the extensionless import to it); nothing here reaches GitHub, and the real `gh` is never started: the stub is first on the `PATH`,
 * the token variables are dropped and `GH_CONFIG_DIR` is empty, so a real `gh` reached by mistake would fail to authenticate instead
 * of writing to a repository.
 */

const SCRIPT = path.resolve(__dirname, 'lines-forge-script.cjs')

/** The fake address of the repository: a GitHub URL, so that the owner and the repository are read, while pushes stay on the bare origin. */
export const FAKE_ORIGIN_URL = 'https://github.com/example/lines.git'

export interface Ruleset {
  id?: number
  name: string
  target?: string
  enforcement?: string
  conditions?: { ref_name?: { include?: string[]; exclude?: string[] } }
  rules?: Array<{ type: string }>
  bypass_actors?: unknown[]
}

/** A pull request as `gh pr list --json number,title,baseRefName,headRefName,headRefOid,isCrossRepository,isDraft,url` prints it. */
export interface StubPullRequest {
  number: number
  title: string
  baseRefName: string
  headRefName: string
  headRefOid: string
  isCrossRepository: boolean
  isDraft: boolean
  url: string
  /** `OPEN` when absent. `gh pr list --state open` lists the open ones only, `--state all` and `merged` the others (#1440); `gh pr view` answers for any (#1439). */
  state?: 'OPEN' | 'MERGED' | 'CLOSED'
  /** The commit a merge made on the base, once the pull request is merged (#1440). */
  mergeCommit?: { oid: string } | null
  /** The body the pull request was opened with (#1440). */
  body?: string
}

export interface ForgeState {
  /** Whether the token is an administrator of the repository. */
  admin: boolean
  /**
   * Makes the forge refuse: `admin` and `plan` refuse every write (a token with no admin, a plan with no rulesets), `read-plan`
   * refuses to list the rulesets, `read-rules` refuses the rules of a branch, `pr-list` refuses to list the pull requests (#1438); `pr-view` and
   * `pr-edit` refuse to read and to retarget a pull request, and `pr-edit-ignored` answers that it retargeted one and does not (#1439);
   * `pr-create` refuses to open one (#1440).
   */
  fail: 'admin' | 'plan' | 'read-plan' | 'read-rules' | 'pr-list' | 'pr-view' | 'pr-edit' | 'pr-edit-ignored' | 'pr-create' | null
  nextId: number
  rulesets: Required<Ruleset>[]
  /** The open pull requests `gh pr list` answers with (#1438); none when absent. */
  pullRequests?: StubPullRequest[]
  /** The bare origin the hook is installed on: where the stub reads the head of a pull request it opens, and where `developerMerges` merges (#1440). */
  originDir?: string
  /** The branches no push may reach, as the `pull_request` rule of a working branch says: only the merge of a pull request moves them (#1440). */
  requirePullRequest?: string[]
  /** What happens in the world at the n-th `gh pr list`, before it answers (#1440): see `whenListed`. */
  onList?: ListEvent[]
}

/** A change of the world that the stub makes at the `call`-th `gh pr list` (counted from 1, over the whole life of the stub), before that call answers. */
export interface ListEvent {
  call: number
  /** A branch of the origin that someone pushed to since the previous read: the ref (`refs/heads/<branch>`) and the commit it is at now. */
  moveRef?: { ref: string; sha: string }
  /** A pull request that was opened since the previous read. */
  openPullRequest?: StubPullRequest
}

export interface ForgeStub {
  dir: string
  /** The directory to put first on the `PATH`: it holds the `gh` of the stub. */
  binDir: string
  cleanup: () => void
}

export function forgeStub(): ForgeStub {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-lines-forge-'))
  const binDir = path.join(dir, 'bin')
  mkdirSync(binDir)
  writeFileSync(path.join(binDir, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${SCRIPT}" "$@"\n`)
  chmodSync(path.join(binDir, 'gh'), 0o755)
  mkdirSync(path.join(dir, 'gh-config'))
  const initial: ForgeState = { admin: true, fail: null, nextId: 100, rulesets: [] }
  writeFileSync(path.join(dir, 'state.json'), JSON.stringify(initial))
  return { dir, binDir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

export const forgeState = (stub: ForgeStub): ForgeState => JSON.parse(readFileSync(path.join(stub.dir, 'state.json'), 'utf8')) as ForgeState

export function setForge(stub: ForgeStub, patch: Partial<Pick<ForgeState, 'admin' | 'fail'>>): void {
  writeFileSync(path.join(stub.dir, 'state.json'), JSON.stringify({ ...forgeState(stub), ...patch }))
}

/** Puts a ruleset that is not ours (or ours, as an administrator left it) on the repository; returns its id. */
export function seedRuleset(stub: ForgeStub, ruleset: Ruleset): number {
  const state = forgeState(stub)
  const id = ruleset.id ?? state.nextId
  state.nextId = Math.max(state.nextId, id + 1)
  state.rulesets.push({
    id,
    name: ruleset.name,
    target: ruleset.target ?? 'branch',
    enforcement: ruleset.enforcement ?? 'active',
    conditions: { ref_name: { include: ruleset.conditions?.ref_name?.include ?? [], exclude: ruleset.conditions?.ref_name?.exclude ?? [] } },
    rules: ruleset.rules ?? [],
    bypass_actors: ruleset.bypass_actors ?? []
  })
  writeFileSync(path.join(stub.dir, 'state.json'), JSON.stringify(state))
  return id
}

/** Opens a pull request on the stub: `gh pr list` lists it from now on. */
export function seedPullRequest(stub: ForgeStub, pullRequest: Partial<StubPullRequest> & Pick<StubPullRequest, 'number' | 'baseRefName' | 'headRefName' | 'headRefOid'>): void {
  const state = forgeState(stub)
  state.pullRequests = [
    ...(state.pullRequests ?? []),
    { title: `Ticket ${pullRequest.number}`, isCrossRepository: false, isDraft: false, url: `https://github.com/example/lines/pull/${pullRequest.number}`, ...pullRequest }
  ]
  writeFileSync(path.join(stub.dir, 'state.json'), JSON.stringify(state))
}

/**
 * Plays a change of the world at the `call`-th `gh pr list` of the stub, before that call answers: a push of someone else to a branch of the origin, or a pull
 * request opened since the previous read. What lies between two reads of the command under test is out of reach of a spec that runs it as a process, and this is
 * how one gets there.
 */
export function whenListed(stub: ForgeStub, event: ListEvent): void {
  const state = forgeState(stub)
  writeFileSync(path.join(stub.dir, 'state.json'), JSON.stringify({ ...state, onList: [...(state.onList ?? []), event] }))
}

/** How many times `gh pr list` was asked since the stub was made. */
export const listCalls = (stub: ForgeStub): number => logLines(path.join(stub.dir, 'gh.log')).filter((line) => line === 'LIST pr').length

/** The base branch the stub holds for pull request `number`: what `gh pr edit` changed. */
export const pullRequestBase = (stub: ForgeStub, number: number): string | undefined => forgeState(stub).pullRequests?.find((entry) => entry.number === number)?.baseRefName

const logLines = (file: string): string[] => {
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

/** Every call `gh api` received, as `METHOD path`. */
export const ghCalls = (stub: ForgeStub): string[] => logLines(path.join(stub.dir, 'gh.log'))

/** Every ref a push touched on the origin, as `create|update|delete <ref> protected=yes|no`: `yes` when a rule that refuses force pushes covered the ref at that moment. */
export const hookLog = (stub: ForgeStub): string[] => logLines(path.join(stub.dir, 'hook.log'))

/**
 * Makes the bare origin refuse, as the forge does, a push that is not a fast-forward on a ref that an active ruleset gives `non_fast_forward`, a deletion on a ref
 * that has a `deletion` rule, and any push to a branch of `requirePullRequest` (#1440). The origin is recorded in the state, for the pull requests the stub opens.
 */
export function installOriginHook(stub: ForgeStub, originDir: string): void {
  const hooks = path.join(originDir, 'hooks')
  mkdirSync(hooks, { recursive: true })
  writeFileSync(path.join(hooks, 'pre-receive'), `#!/bin/sh\nexec "${process.execPath}" "${SCRIPT}" --pre-receive "${stub.dir}"\n`)
  chmodSync(path.join(hooks, 'pre-receive'), 0o755)
  writeFileSync(path.join(stub.dir, 'state.json'), JSON.stringify({ ...forgeState(stub), originDir }))
}

/** The branches only the merge of a pull request moves, as the `pull_request` rule of the working branch says: a push to one is refused by the origin, and logged. */
export function requirePullRequestFor(stub: ForgeStub, ...branches: string[]): void {
  writeFileSync(path.join(stub.dir, 'state.json'), JSON.stringify({ ...forgeState(stub), requirePullRequest: branches }))
}

export const MERGE_METHODS = ['merge', 'rebase', 'squash', 'fast-forward'] as const
export type MergeMethod = (typeof MERGE_METHODS)[number]

/** What the forge does for a developer who merges a pull request on the bare origin: how its refs and its pull requests change. */
export interface DeveloperMerge {
  /** The commit the merge made on the base (for a fast-forward, the head itself). */
  sha: string
}

/**
 * The developer merging a pull request of the stub, as GitHub does it, on the bare origin and **without a push** (no hook runs, nothing is logged): the base
 * moves to a merge commit (`merge`), to the commits of the head replayed under another committer (`rebase`: new ids, the same patches), to one commit holding the
 * whole change (`squash`) or to the head itself (`fast-forward`, where the forge allows it). The pull request becomes merged and names its merge commit. With
 * `deleteHead` the head branch is deleted, and the open pull requests whose base was that branch go to the base of the merged one, as the forge retargets them.
 */
export function developerMerges(stub: ForgeStub, number: number, method: MergeMethod, options: { deleteHead?: boolean } = {}): DeveloperMerge {
  const state = forgeState(stub)
  const pull = state.pullRequests?.find((entry) => entry.number === number)
  if (pull === undefined || state.originDir === undefined) throw new Error(`pull request #${number} is not on the stub, or its origin is unknown`)
  const originDir = state.originDir
  const env = sandboxGitEnv()
  const githubEnv = { ...env, GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'noreply@github.com' }
  const holder = mkdtempSync(path.join(tmpdir(), 'sf-forge-merge-'))
  const run = (args: string[], cwd: string, environment: NodeJS.ProcessEnv = env): string =>
    execFileSync('git', args, { cwd, env: environment, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  try {
    run(['clone', '-q', originDir, holder], tmpdir())
    run(['checkout', '-q', pull.baseRefName], holder)
    const head = `origin/${pull.headRefName}`
    if (method === 'merge') run(['merge', '--no-ff', '-q', '-m', `Merge pull request #${number} from example/${pull.headRefName}`, head], holder, githubEnv)
    else if (method === 'fast-forward') run(['merge', '--ff-only', '-q', head], holder)
    else if (method === 'squash') {
      run(['merge', '--squash', '-q', head], holder)
      run(['commit', '-q', '-m', `${pull.title} (#${number})`], holder, githubEnv)
    } else {
      for (const commit of run(['rev-list', '--reverse', '--no-merges', `${pull.baseRefName}..${head}`], holder)
        .split('\n')
        .filter(Boolean)) {
        run(['cherry-pick', '--allow-empty', commit], holder, githubEnv)
      }
    }
    const sha = run(['rev-parse', 'HEAD'], holder)
    // the objects go into the bare origin by a fetch, which runs no hook, and the base moves by hand: what the forge does when it merges
    run(['--git-dir', originDir, 'fetch', '-q', holder, `HEAD:refs/forge-merge/${number}`], tmpdir())
    run(['--git-dir', originDir, 'update-ref', `refs/heads/${pull.baseRefName}`, sha], tmpdir())
    run(['--git-dir', originDir, 'update-ref', '-d', `refs/forge-merge/${number}`], tmpdir())
    const merged = { ...pull, state: 'MERGED' as const, mergeCommit: { oid: sha } }
    const retargeted = (state.pullRequests ?? []).map((entry) => {
      if (entry.number === number) return merged
      return options.deleteHead === true && entry.baseRefName === pull.headRefName && (entry.state ?? 'OPEN') === 'OPEN' ? { ...entry, baseRefName: pull.baseRefName } : entry
    })
    if (options.deleteHead === true) run(['--git-dir', originDir, 'update-ref', '-d', `refs/heads/${pull.headRefName}`], tmpdir())
    writeFileSync(path.join(stub.dir, 'state.json'), JSON.stringify({ ...state, pullRequests: retargeted }))
    return { sha }
  } finally {
    rmSync(holder, { recursive: true, force: true })
  }
}

/** The environment of a process that reaches the stub as `gh`: no token of the machine, an empty `gh` configuration. */
export function forgeEnv(stub: ForgeStub, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, PATH: `${stub.binDir}${path.delimiter}${base.PATH ?? ''}`, GH_STUB_DIR: stub.dir, GH_CONFIG_DIR: path.join(stub.dir, 'gh-config') }
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_HOST', 'GH_REPO']) delete env[key]
  return env
}

/** A `GhApi` that plays `gh api` through the stub, as a process, with the body on its standard input. */
export function stubApi(stub: ForgeStub): GhApi {
  return (args, input) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, GH_STUB_DIR: stub.dir }, stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => (stdout += String(chunk)))
      child.stderr.on('data', (chunk) => (stderr += String(chunk)))
      child.on('error', reject)
      child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(`${stderr.trim()}\n${stdout.trim()}`.trim()))))
      // a call the stub answers without its input exits before the input is written, and the closed pipe is no failure: its exit code is the answer
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') reject(error)
      })
      child.stdin.end(input ?? '')
    })
}

/** Makes origin a GitHub address for the CLI, while its fetches and pushes still go to the bare repository. */
export function githubOrigin(git: (args: string[]) => string, originDir: string): void {
  git(['remote', 'set-url', 'origin', FAKE_ORIGIN_URL])
  git(['config', `url.${originDir}.insteadOf`, FAKE_ORIGIN_URL])
}
