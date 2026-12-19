import { spawn } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import type { GhApi } from '../../lines/protection'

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
  /** `OPEN` when absent. `gh pr list` lists the open ones only; `gh pr view` answers for any (#1439). */
  state?: 'OPEN' | 'MERGED' | 'CLOSED'
}

export interface ForgeState {
  /** Whether the token is an administrator of the repository. */
  admin: boolean
  /**
   * Makes the forge refuse: `admin` and `plan` refuse every write (a token with no admin, a plan with no rulesets), `read-plan`
   * refuses to list the rulesets, `read-rules` refuses the rules of a branch, `pr-list` refuses to list the pull requests (#1438); `pr-view` and
   * `pr-edit` refuse to read and to retarget a pull request, and `pr-edit-ignored` answers that it retargeted one and does not (#1439).
   */
  fail: 'admin' | 'plan' | 'read-plan' | 'read-rules' | 'pr-list' | 'pr-view' | 'pr-edit' | 'pr-edit-ignored' | null
  nextId: number
  rulesets: Required<Ruleset>[]
  /** The open pull requests `gh pr list` answers with (#1438); none when absent. */
  pullRequests?: StubPullRequest[]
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

/** Makes the bare origin refuse, as the forge does, a push that is not a fast-forward on a ref that an active ruleset gives `non_fast_forward`. */
export function installOriginHook(stub: ForgeStub, originDir: string): void {
  const hooks = path.join(originDir, 'hooks')
  mkdirSync(hooks, { recursive: true })
  writeFileSync(path.join(hooks, 'pre-receive'), `#!/bin/sh\nexec "${process.execPath}" "${SCRIPT}" --pre-receive "${stub.dir}"\n`)
  chmodSync(path.join(hooks, 'pre-receive'), 0o755)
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
      child.stdin.end(input ?? '')
    })
}

/** Makes origin a GitHub address for the CLI, while its fetches and pushes still go to the bare repository. */
export function githubOrigin(git: (args: string[]) => string, originDir: string): void {
  git(['remote', 'set-url', 'origin', FAKE_ORIGIN_URL])
  git(['config', `url.${originDir}.insteadOf`, FAKE_ORIGIN_URL])
}
