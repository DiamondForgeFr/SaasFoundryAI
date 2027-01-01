import { createHash } from 'node:crypto'
import { crc32, deflateRawSync } from 'node:zlib'

import { ForgeFailure, type ForgeFailureKind, type GhApi } from '../../security/blocker/forge'
import { harnessScanDeclaration } from '../../security/scan-declaration'
import type { ClassifyInput } from '../../security/blocker/classify'

/**
 * A stand-in for GitHub for the specs of `sf security classify` (#1522): the answers of `gh api` for one pull request, one check, one run and one artifact,
 * each of which a spec changes. It is a `GhApi`: it is handed an argument list, and the spec reads back every call that was made.
 */

export const REPOSITORY = { host: 'github.com', owner: 'acme', repo: 'app' }
export const HEAD = 'a'.repeat(40)
/** The tip of the branch the pull request goes into, and the commit the pull request started from (the diff is the change from there to the head). */
export const BASE = 'b'.repeat(40)
export const MERGE_BASE = 'c'.repeat(40)
export const WORKFLOW_FILE = '.github/workflows/dependency-security.yml'

/** One entry of a lockfile `packages` map, as npm writes it. */
export type LockEntry = Record<string, unknown>

/** A `package-lock.json` (version 3) holding the entries given, with the root and its workspaces; the paths are the keys of `packages`. */
export function lockfile(packages: Record<string, LockEntry>, options: { version?: number; workspaces?: string[]; root?: LockEntry } = {}): string {
  const root: LockEntry = { name: 'app', version: '1.0.0', ...(options.workspaces === undefined ? {} : { workspaces: options.workspaces }), ...options.root }
  return JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: options.version ?? 3, requires: true, packages: { '': root, ...packages } }, null, 2)
}

/** A package of a lockfile at `node_modules/<name>`, as npm writes it. */
export const lockPackage = (name: string, version: string, extra: LockEntry = {}): [string, LockEntry] => [
  `node_modules/${name}`,
  { version, resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`, integrity: `sha512-${name}-${version}`, ...extra }
]

/** A zip archive of the given files, as `actions/upload-artifact` writes one (deflated, with the sizes in the central directory). */
export function makeZip(entries: Array<{ name: string; data: Buffer | string; method?: 0 | 8; crc?: number; size?: number; flags?: number }>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
    const method = entry.method ?? 8
    const stored = method === 8 ? deflateRawSync(data) : data
    const name = Buffer.from(entry.name)
    const crc = entry.crc ?? crc32(data)
    const size = entry.size ?? data.length
    const flags = entry.flags ?? 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(stored.length, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(stored.length, 20)
    central.writeUInt32LE(size, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, stored)
    centrals.push(central, name)
    offset += local.length + name.length + stored.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

export interface FindingOptions {
  id?: string
  location?: string
  ecosystem?: 'npm' | 'go'
  package?: string
  version?: string
  fixedVersion?: string
  disposition?: 'blocking' | 'reviewed' | 'reported'
  extra?: Record<string, unknown>
}

/** A finding as `report.json` holds it. */
export function finding(options: FindingOptions = {}): Record<string, unknown> {
  const disposition = options.disposition ?? 'blocking'
  return {
    ecosystem: options.ecosystem ?? 'npm',
    id: options.id ?? 'GHSA-aaaa-bbbb-cccc',
    package: options.package ?? 'lodash',
    version: options.version ?? '4.17.20',
    fixedVersion: options.fixedVersion ?? '4.17.21',
    severity: 'high',
    title: 'Prototype pollution',
    surface: 'shipped-runtime',
    published: '2026-12-22',
    verdict: disposition === 'blocking' ? 'blocked' : 'reported',
    disposition,
    why: disposition === 'blocking' ? 'runtime-high' : 'below-threshold',
    scope: 'runtime',
    location: options.location ?? '.',
    aliases: ['CVE-2026-0001'],
    ...options.extra
  }
}

/** A `blocked-policy` report of the findings given (or one blocking advisory in the root npm lockfile); `edit` changes it after it was built. */
export function blockedReport(findings: Array<Record<string, unknown>> = [finding()], edit: (report: Record<string, unknown>) => void = () => undefined): Record<string, unknown> {
  const locations = [...new Set(findings.map((entry) => `${entry.ecosystem}\n${entry.location}`))]
  const report: Record<string, unknown> = {
    schema: 1,
    status: 'blocked-policy',
    exitCode: 1,
    generatedAt: '2026-12-23T05:17:00Z',
    coverage: locations.map((key) => {
      const [ecosystem, location] = key.split('\n')
      return ecosystem === 'go'
        ? { ecosystem, scanner: 'govulncheck', location, file: location === '.' ? 'go.mod' : `${location}/go.mod`, status: 'scanned' }
        : { ecosystem, scanner: 'npm-audit', location, file: location === '.' ? 'package-lock.json' : `${location}/package-lock.json`, workspaces: [], status: 'scanned' }
    }),
    counts: {
      total: findings.length,
      blocking: findings.filter((entry) => entry.disposition === 'blocking').length,
      reviewed: findings.filter((entry) => entry.disposition === 'reviewed').length,
      reported: findings.filter((entry) => entry.disposition === 'reported').length
    },
    findings,
    reasons: ['runtime-high'],
    notes: []
  }
  edit(report)
  return report
}

export const reportZip = (report: unknown): Buffer => makeZip([{ name: 'report.json', data: typeof report === 'string' ? report : JSON.stringify(report) }])

export interface Scenario {
  /** The files the pull request changes: a path, or a path and the one it had. */
  files?: Array<string | { path: string; previous: string }>
  /** `report.json` of the artifact, or the whole zip. */
  report?: unknown
  zip?: Buffer
  head?: string
  /** The branch of the pull request and its body, which say which tickets it delivers. */
  headRef?: string
  prBody?: string
  prState?: 'open' | 'closed'
  fork?: boolean
  /** The name of the check, and what it concluded. */
  checkName?: string
  /** The check as the agent asks for it (default: `<workflow> / <job>`). */
  check?: string
  conclusion?: string | null
  status?: string
  extraChecks?: Array<Record<string, unknown>>
  detailsUrl?: string | null
  workflowName?: string
  runHead?: string
  runPath?: string
  artifacts?: Array<Record<string, unknown>>
  /** An endpoint (its start, after `repos/acme/app/`) that fails with this kind. */
  fail?: Record<string, ForgeFailureKind>
  /** An endpoint whose body is replaced. */
  body?: Record<string, unknown>
  /** The head the pull request has when it is read the second time. */
  movedHead?: string
  changedFiles?: number
  scan?: unknown
  /** The attempt of the run the failing check belongs to (default 1), and the latest attempt of the run (default: the same). */
  jobAttempt?: number
  runAttempt?: number
  /** The files of the repository at a commit, by `<commit>:<path>` (the commits are `MERGE_BASE`, `HEAD` and `BASE`). A file that is not here is missing. */
  contents?: Record<string, string | Buffer>
  /** The files (same keys) that GitHub gives by their blob and not inline, as it does for a file over 1 MB. */
  viaBlob?: string[]
}

export interface FakeForge {
  input: ClassifyInput
  gh: GhApi
  /** Every call, as the argument list it was made with. */
  calls: string[][]
  endpoints: () => string[]
}

const PREFIX = `repos/${REPOSITORY.owner}/${REPOSITORY.repo}/`

/** A stable blob id for a file of a scenario. */
const blobSha = (key: string): string => createHash('sha1').update(key).digest('hex')

/** The forge of a scenario, and the input that asks about its check. */
export function scenario(options: Scenario = {}): FakeForge {
  const head = options.head ?? HEAD
  const files = (options.files ?? ['src/index.ts']).map((file) =>
    typeof file === 'string' ? { filename: file, status: 'modified' } : { filename: file.path, previous_filename: file.previous, status: 'renamed' }
  )
  const checkName = options.checkName ?? 'Dependency security'
  const zip = options.zip ?? reportZip(options.report ?? blockedReport())
  let pullReads = 0
  const calls: string[][] = []

  const answers = (endpoint: string): unknown => {
    const path = endpoint.slice(PREFIX.length)
    const bare = path.split('?')[0]
    if (options.body?.[bare] !== undefined) return options.body[bare]
    if (bare === 'pulls/12') {
      pullReads += 1
      return {
        state: options.prState ?? 'open',
        changed_files: options.changedFiles ?? files.length,
        head: { sha: pullReads > 1 && options.movedHead ? options.movedHead : head, ref: options.headRef, repo: { full_name: options.fork ? 'someone/app' : 'acme/app' } },
        body: options.prBody ?? null,
        base: { ref: 'develop', sha: BASE, repo: { full_name: 'acme/app' } }
      }
    }
    if (bare === `compare/${BASE}...${head}`) return { merge_base_commit: { sha: MERGE_BASE }, status: 'ahead' }
    if (bare === 'actions/jobs/777') return { id: 777, run_id: 555, run_attempt: options.jobAttempt ?? 1 }
    if (bare.startsWith('contents/')) {
      const key = `${new URLSearchParams(path.split('?')[1] ?? '').get('ref')}:${bare.slice('contents/'.length).split('/').map(decodeURIComponent).join('/')}`
      const data = options.contents?.[key]
      if (data === undefined) return undefined
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data)
      const inline = bytes.length <= 1_000_000 && !(options.viaBlob ?? []).includes(key)
      return { type: 'file', encoding: inline ? 'base64' : 'none', size: bytes.length, sha: blobSha(key), content: inline ? bytes.toString('base64') : '' }
    }
    if (bare.startsWith('git/blobs/')) {
      const found = Object.entries(options.contents ?? {}).find(([key]) => blobSha(key) === bare.slice('git/blobs/'.length))
      if (found === undefined) return undefined
      const bytes = Buffer.isBuffer(found[1]) ? found[1] : Buffer.from(found[1])
      return { encoding: 'base64', size: bytes.length, content: bytes.toString('base64') }
    }
    if (bare === 'pulls/12/files') {
      const page = Number(new URLSearchParams(path.split('?')[1] ?? '').get('page') ?? '1')
      return files.slice((page - 1) * 100, page * 100)
    }
    if (bare === `commits/${head}/check-runs`) {
      const mine = {
        name: checkName,
        status: options.status ?? 'completed',
        conclusion: options.conclusion === undefined ? 'failure' : options.conclusion,
        details_url: options.detailsUrl === undefined ? 'https://github.com/acme/app/actions/runs/555/job/777' : options.detailsUrl
      }
      const all = [mine, ...(options.extraChecks ?? [])]
      return { total_count: all.length, check_runs: all }
    }
    if (bare === 'actions/runs/555')
      return {
        id: 555,
        name: options.workflowName ?? 'Dependency security',
        head_sha: options.runHead ?? head,
        path: options.runPath ?? WORKFLOW_FILE,
        event: 'pull_request',
        run_number: 7,
        run_attempt: options.runAttempt ?? options.jobAttempt ?? 1
      }
    if (bare === 'actions/runs/555/artifacts') {
      const artifacts = options.artifacts ?? [
        { id: 900, name: 'dependency-security-7-1', size_in_bytes: zip.length, expired: false, created_at: '2026-12-23T05:20:00Z', workflow_run: { head_sha: head } }
      ]
      return { total_count: artifacts.length, artifacts }
    }
    return undefined
  }

  const gh: GhApi = async (args) => {
    calls.push(args)
    const [verb, flag, host, endpoint] = args
    if (verb !== 'api' || flag !== '--hostname' || host !== REPOSITORY.host || args.length !== 4 || !endpoint.startsWith(PREFIX)) throw new Error(`unexpected call: ${args.join(' ')}`)
    const path = endpoint.slice(PREFIX.length)
    for (const [start, kind] of Object.entries(options.fail ?? {})) if (path.startsWith(start)) throw new ForgeFailure(kind)
    if (path.startsWith('actions/artifacts/')) return zip
    const body = answers(endpoint)
    if (body === undefined) throw new ForgeFailure('not-found')
    return Buffer.from(JSON.stringify(body))
  }

  return {
    input: {
      scan: 'scan' in options ? options.scan : harnessScanDeclaration(),
      repository: REPOSITORY,
      pullRequest: 12,
      check: options.check ?? (checkName === 'Dependency security' ? 'Dependency security / Dependency security' : checkName)
    },
    gh,
    calls,
    endpoints: () => calls.map((call) => call[3].slice(PREFIX.length))
  }
}
