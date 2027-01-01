import { classifyBlocker } from '../../../security/blocker/classify'
import { harnessScanDeclaration } from '../../../security/scan-declaration'
import { blockedReport, finding, HEAD, lockfile, lockPackage, MERGE_BASE, scenario, type LockEntry, type Scenario } from '../../helpers/blocker-forge'

// #1522, review of #1541 — what the diff can prove, and what it can rewrite. An advisory is shared only when nothing the pull request changes brings it:
// the Go code it adds, the declaration it edits, the lockfile it compares against the merge base, the workflow and the configuration the scan runs from, and
// the attempt of the run the report comes from. Each case below is a pull request that used to be called shared, or that must stay own.

async function ask(options: Scenario = {}) {
  const forge = scenario(options)
  const answer = await classifyBlocker(forge.input, { gh: forge.gh })
  return { answer, forge }
}

const ids = (list: Array<{ id: string }>) => list.map((advisory) => advisory.id)
const reasons = (list: Array<{ id: string; reason: string }>) => Object.fromEntries(list.map((advisory) => [advisory.id, advisory.reason]))
const READ_CONTENT = /^(contents\/|compare\/|git\/blobs\/)/
const reads = (forge: { endpoints: () => string[] }) => forge.endpoints().filter((endpoint) => READ_CONTENT.test(endpoint))

describe('a Go advisory (review of #1541, 1)', () => {
  // A Go finding blocks when the code calls the vulnerable function: a pull request that only adds code calling a function of a module that is already required
  // turns a finding that did not block into one that does, with no dependency file in its diff.
  const goReport = (location = 'api') => blockedReport([finding({ id: 'GO-2026-0001', ecosystem: 'go', location, package: 'golang.org/x/net', version: 'v0.20.0' })])

  it('is own when the pull request only adds a Go file under the module: it is the code that calls the vulnerable function', async () => {
    const { answer, forge } = await ask({ files: ['api/handler.go'], report: goReport() })
    expect(answer).toMatchObject({ verdict: 'own', classified: true, counts: { blocking: 1, own: 1, shared: 0 } })
    expect(answer.own[0]).toMatchObject({ id: 'GO-2026-0001', reason: 'dependency-file-changed', files: ['api/handler.go'] })
    expect(reads(forge)).toEqual([])
  })

  it('is own for a file anywhere under the module, and for a module at the root, whatever the file is', async () => {
    expect((await ask({ files: ['api/internal/deep/x.go', 'web/app.ts'], report: goReport() })).answer.verdict).toBe('own')
    expect((await ask({ files: ['api/gen/service.pb.go'], report: goReport() })).answer.verdict).toBe('own')
    expect((await ask({ files: ['cmd/server/main.go'], report: goReport('.') })).answer.verdict).toBe('own')
  })

  it('is own when a go.mod, go.sum or go.work above the module changes', async () => {
    for (const file of ['go.mod', 'go.sum', 'go.work', 'go.work.sum']) expect([file, (await ask({ files: [file], report: goReport() })).answer.verdict]).toEqual([file, 'own'])
  })

  // Second review of #1541. A module builds code that is not under it: the go.mod of `api` says `replace example.com/lib => ../lib`, and the code that calls the
  // vulnerable function is in `lib`. The diff names `lib/calls.go` and nothing of `api`.
  it('is own when the module replaces a module outside its directory and the diff only changes a Go file of that directory (replace => ../lib)', async () => {
    const { answer, forge } = await ask({ files: ['lib/calls.go'], report: goReport('api') })
    expect(answer).toMatchObject({ verdict: 'own', classified: true, counts: { blocking: 1, own: 1, shared: 0 } })
    expect(answer.own[0]).toMatchObject({ id: 'GO-2026-0001', reason: 'dependency-file-changed', files: ['lib/calls.go'] })
    expect(reads(forge)).toEqual([])
  })

  it('is own when a go.work uses a module outside the advisory’s directory and the diff only changes a file of that module (use ../lib), or a go.work.sum', async () => {
    // `use ./api` and `use ./libs/util`: the advisory is in `api`, the diff is in `libs/util`, a directory the advisory does not name
    expect((await ask({ files: ['libs/util/util.go'], report: goReport('api') })).answer.verdict).toBe('own')
    // another module of the same workspace: its code is built into this one
    const report = blockedReport([finding({ id: 'GO-svc-b', ecosystem: 'go', location: 'svc/b', package: 'golang.org/x/net', version: 'v0.20.0' })])
    expect((await ask({ files: ['svc/a/lib.go'], report })).answer.verdict).toBe('own')
    expect((await ask({ files: ['svc/a/go.mod', 'svc/a/go.sum'], report })).answer.verdict).toBe('own')
    expect((await ask({ files: ['tools/go.work.sum'], report })).answer.verdict).toBe('own')
    expect((await ask({ files: ['third_party/vendor/modules.txt'], report: goReport('api') })).answer.verdict).toBe('own')
  })

  it('is own when the diff only changes a file cgo compiles, anywhere: C, C++, Objective-C, assembly, a header or an object file', async () => {
    for (const file of [
      'lib/native.c',
      'lib/native.h',
      'lib/asm_amd64.s',
      'lib/asm_amd64.S',
      'lib/native.cc',
      'lib/native.cpp',
      'lib/native.cxx',
      'lib/native.hh',
      'lib/native.hpp',
      'lib/native.m',
      'lib/native.syso'
    ]) {
      const { answer } = await ask({ files: ['web/src/app.ts', file], report: goReport('api') })
      expect([file, answer.verdict, answer.own[0]?.files]).toEqual([file, 'own', [file]])
    }
  })

  it('compares the extensions without regard to case, and a rename under both names', async () => {
    expect((await ask({ files: ['LIB/CALLS.GO'], report: goReport('api') })).answer.verdict).toBe('own')
    expect((await ask({ files: ['lib/Native.C'], report: goReport('api') })).answer.verdict).toBe('own')
    expect((await ask({ files: [{ path: 'docs/moved.txt', previous: 'lib/calls.go' }], report: goReport('api') })).answer.verdict).toBe('own')
    expect((await ask({ files: [{ path: 'lib/calls.go', previous: 'docs/moved.txt' }], report: goReport('api') })).answer.verdict).toBe('own')
  })

  it('stays shared when the diff changes nothing Go compiles or builds with, wherever it is: a TypeScript file, a document, a sibling directory of the same prefix', async () => {
    const { answer } = await ask({ files: ['web/src/app.ts', 'lib/readme.md', 'docs/api/readme.md', 'api2/Makefile', 'lib/notes.go.md', 'other/modules.txt'], report: goReport() })
    expect(answer).toMatchObject({ verdict: 'shared', counts: { blocking: 1, own: 0, shared: 1 } })
    // a lone .ts file, the case the reviewer reproduced
    expect((await ask({ files: ['web/src/app.ts'], report: goReport('api') })).answer.verdict).toBe('shared')
  })

  it('splits a Go advisory from an npm one: the Go code that changes is the Go advisory’s, not the npm one’s', async () => {
    const report = blockedReport([finding({ id: 'GO-api', ecosystem: 'go', location: 'api', package: 'a', version: 'v1.0.0' }), finding({ id: 'GHSA-web', location: 'web' })])
    const { answer } = await ask({ files: ['lib/calls.go'], report })
    expect([answer.verdict, ids(answer.own), ids(answer.shared)]).toEqual(['split', ['GO-api'], ['GHSA-web']])
  })
})

describe('the declaration of the scan is the one the pull request started from (review of #1541, 2)', () => {
  const harness = harnessScanDeclaration()
  const bare = { ...harness, dependencyfiles: undefined }
  const manifestAt = (commit: string, scan: unknown, extra: Record<string, unknown> = {}) => ({ [`${commit}:.saasfoundry.json`]: JSON.stringify({ version: '1.5.0', ...extra, security: { scan } }) })

  it('is not classified when the diff changes the declaration: a pull request that empties dependencyfiles cannot say which files bring an advisory', async () => {
    // the pull request drops `dependencyfiles` (the checkout holds its version), and changes the policy file the scan reads
    const { answer, forge } = await ask({ files: ['.saasfoundry.json', 'security/dependencies.json'], scan: bare, contents: manifestAt(MERGE_BASE, harness) })
    expect(answer).toMatchObject({ verdict: 'not-classified', classified: false, reason: 'declaration-changed', own: [], shared: [] })
    expect(answer.message).toContain('ordinary red check')
    expect(forge.endpoints()).toContain(`compare/${'b'.repeat(40)}...${HEAD}?per_page=1&page=1`)
  })

  it('is not classified when the pull request renames the check, adds a checks pattern, or changes the report it reads', async () => {
    const changed = [
      { ...harness, checks: [...harness.checks, '* / Anything'] },
      { ...harness, report: { ...harness.report, artifact: 'dependency-*' } },
      { ...harness, dependencyfiles: [...(harness.dependencyfiles ?? []), 'x'] }
    ]
    for (const scan of changed) {
      const { answer } = await ask({ files: ['.saasfoundry.json'], scan, contents: manifestAt(MERGE_BASE, harness) })
      expect([JSON.stringify(scan).length > 0, answer.reason]).toEqual([true, 'declaration-changed'])
    }
  })

  it('is not classified when the declaration was not there before the pull request, or the manifest was not at the merge base', async () => {
    expect((await ask({ files: ['.saasfoundry.json'], scan: harness, contents: { [`${MERGE_BASE}:.saasfoundry.json`]: JSON.stringify({ version: '1.5.0' }) } })).answer.reason).toBe(
      'declaration-changed'
    )
    expect((await ask({ files: ['.saasfoundry.json'], scan: harness, contents: {} })).answer.reason).toBe('declaration-unverified')
  })

  it('is not classified when the declaration of the merge base cannot be compared: a read that fails, a file that is not JSON or too large, a rename', async () => {
    const failing = (fail: Record<string, 'no-network' | 'rate-limited' | 'no-access'>) => ask({ files: ['.saasfoundry.json'], scan: harness, contents: manifestAt(MERGE_BASE, harness), fail })
    expect((await failing({ 'compare/': 'no-network' })).answer.reason).toBe('declaration-unverified')
    expect((await failing({ 'contents/': 'rate-limited' })).answer.reason).toBe('declaration-unverified')
    expect((await ask({ files: ['.saasfoundry.json'], scan: harness, contents: { [`${MERGE_BASE}:.saasfoundry.json`]: '{ not json' } })).answer.reason).toBe('declaration-unverified')
    expect((await ask({ files: ['.saasfoundry.json'], scan: harness, contents: { [`${MERGE_BASE}:.saasfoundry.json`]: Buffer.alloc(1024 * 1024 + 1, 0x20) } })).answer.reason).toBe(
      'declaration-unverified'
    )
    expect((await ask({ files: [{ path: 'elsewhere.json', previous: '.saasfoundry.json' }], scan: harness, contents: {} })).answer.reason).toBe('declaration-unverified')
    expect((await ask({ files: [{ path: '.saasfoundry.json', previous: 'old.json' }], scan: harness, contents: manifestAt(MERGE_BASE, bare) })).answer.reason).toBe('declaration-changed')
  })

  it('goes on when the diff changes the manifest but not its scan declaration, in whatever order the keys are', async () => {
    const reordered = { dependencyfiles: harness.dependencyfiles, report: { format: 'moltenterm', file: 'report.json', artifact: 'dependency-security-*' }, checks: harness.checks }
    const { answer } = await ask({ files: ['.saasfoundry.json', 'src/index.ts'], scan: harness, contents: manifestAt(MERGE_BASE, reordered, { workflow: { statuses: ['a'] } }) })
    expect(answer).toMatchObject({ verdict: 'shared', classified: true })
  })

  it('asks GitHub for nothing about the declaration when the diff does not touch the manifest', async () => {
    const { answer, forge } = await ask({ files: ['src/index.ts'], scan: harness })
    expect(answer.verdict).toBe('shared')
    expect(reads(forge)).toEqual([])
  })
})

describe('the report of the attempt that produced the failing check (review of #1541, 4)', () => {
  const artifact = (id: number, name: string) => ({ id, name, size_in_bytes: 10, expired: false, created_at: '2026-12-23T05:00:00Z', workflow_run: { head_sha: HEAD } })

  it('reads the artifact of the attempt of the job, not the one of a later or an earlier attempt', async () => {
    const artifacts = [artifact(1, 'dependency-security-7-1'), artifact(2, 'dependency-security-7-2')]
    expect((await ask({ artifacts, jobAttempt: 2 })).answer.report?.artifact).toBe('dependency-security-7-2')
    // only the failed jobs of the run were re-run: the check that failed is the one of attempt 1, and the run is at attempt 2
    expect((await ask({ artifacts, jobAttempt: 1, runAttempt: 2 })).answer.report?.artifact).toBe('dependency-security-7-1')
  })

  it('is not classified when the run has artifacts of other attempts only, or of another run number', async () => {
    expect((await ask({ artifacts: [artifact(1, 'dependency-security-7-1')], jobAttempt: 2 })).answer).toMatchObject({ verdict: 'not-classified', reason: 'report-not-for-attempt', report: null })
    expect((await ask({ artifacts: [artifact(2, 'dependency-security-7-2')], jobAttempt: 1, runAttempt: 2 })).answer.reason).toBe('report-not-for-attempt')
    expect((await ask({ artifacts: [artifact(3, 'dependency-security-6-1')] })).answer.reason).toBe('report-not-for-attempt')
  })

  it('takes an artifact whose name says no attempt only for a run that never had a second one', async () => {
    const plain = [artifact(4, 'dependency-security-report')]
    expect((await ask({ artifacts: plain })).answer.verdict).toBe('shared')
    expect((await ask({ artifacts: plain, jobAttempt: 2 })).answer.reason).toBe('report-not-for-attempt')
    expect((await ask({ artifacts: plain, jobAttempt: 1, runAttempt: 2 })).answer.reason).toBe('report-not-for-attempt')
  })

  it('is not classified when the check names no job, the job is not found, or it belongs to another run', async () => {
    const scan = { ...harnessScanDeclaration(), checks: ['Dependency security'] }
    const noJob = await ask({ scan, check: 'Dependency security', detailsUrl: 'https://github.com/acme/app/actions/runs/555' })
    expect(noJob.answer.reason).toBe('not-an-actions-job')
    expect((await ask({ fail: { 'actions/jobs/': 'not-found' } })).answer.reason).toBe('not-an-actions-job')
    expect((await ask({ body: { 'actions/jobs/777': { id: 777, run_id: 999, run_attempt: 1 } } })).answer.reason).toBe('forge-error')
    expect((await ask({ body: { 'actions/jobs/777': { id: 777, run_id: 555 } } })).answer.reason).toBe('forge-error')
    expect((await ask({ fail: { 'actions/jobs/': 'no-network' } })).answer.reason).toBe('no-network')
  })
})

describe('what the scan runs from (review of #1541, 5)', () => {
  it.each([
    '.github/workflows/other.yml',
    '.github/workflows/dependency-security.yml',
    '.github/actions/scan/action.yml',
    '.github/actions/scan/run.sh',
    '.github/CODEOWNERS',
    '.github/dependabot.yml',
    './.github/workflows/x.yml',
    '.GitHub/workflows/x.yml',
    '.npmrc',
    './.npmrc'
  ])('is not classified when the diff changes %s', async (file) => {
    const { answer } = await ask({ files: ['src/index.ts', file] })
    expect([file, answer.verdict, answer.reason]).toEqual([file, 'not-classified', 'scan-changed'])
  })

  it('is not classified when a file is renamed from or to those paths', async () => {
    expect((await ask({ files: [{ path: 'docs/ci.yml', previous: '.github/workflows/ci.yml' }] })).answer.reason).toBe('scan-changed')
    expect((await ask({ files: [{ path: '.npmrc', previous: 'old.npmrc' }] })).answer.reason).toBe('scan-changed')
    expect((await ask({ files: [{ path: 'old.npmrc', previous: '.npmrc' }] })).answer.reason).toBe('scan-changed')
  })

  it('does not take a file of another directory of that name for the scan: an .npmrc of a package is the file rule\u2019s, and own', async () => {
    const report = blockedReport([finding({ location: 'web' })])
    const { answer } = await ask({ files: ['web/.npmrc', 'docs/.github-notes.md', 'src/.github/x.yml'], report })
    expect(answer).toMatchObject({ verdict: 'own', classified: true })
    expect(answer.own[0]).toMatchObject({ reason: 'dependency-file-changed', files: ['web/.npmrc'] })
  })
})

describe('an npm lockfile that the diff changes is compared with the one of the merge base (review of #1541, 3; AC-3)', () => {
  const lock = (...entries: Array<[string, LockEntry]>) => lockfile(Object.fromEntries(entries))
  const lodash = lockPackage('lodash', '4.17.20')
  const leftPad = (version: string) => lockPackage('left-pad', version)
  const base = lock(lodash, leftPad('1.0.0'))

  /** The root lockfile at the merge base and at the head, and the diff that changes it (and whatever else is given). */
  const compared = (before: string | Buffer | undefined, after: string | Buffer | undefined, options: Scenario = {}) =>
    ask({
      files: ['package-lock.json'],
      ...options,
      contents: { ...(before === undefined ? {} : { [`${MERGE_BASE}:package-lock.json`]: before }), ...(after === undefined ? {} : { [`${HEAD}:package-lock.json`]: after }), ...options.contents }
    })

  it('is shared when the lockfile changes and the package is there as it was: an unrelated bump, a new dependency, a range', async () => {
    const head = lock(lodash, leftPad('1.3.0'), lockPackage('new-dep', '2.0.0'))
    const { answer, forge } = await compared(base, head, { files: ['package.json', 'package-lock.json', 'src/index.ts'] })
    expect(answer).toMatchObject({ verdict: 'shared', classified: true, counts: { blocking: 1, own: 0, shared: 1 } })
    expect(answer.shared[0]).toMatchObject({ package: 'lodash', version: '4.17.20', reason: 'lockfile-entry-unchanged', files: [] })
    // the merge base, the lockfile of each side, and nothing else of GitHub
    expect(reads(forge)).toEqual([`compare/${'b'.repeat(40)}...${HEAD}?per_page=1&page=1`, `contents/package-lock.json?ref=${MERGE_BASE}`, `contents/package-lock.json?ref=${HEAD}`])
  })

  it('is shared when GitHub gives the lockfile by its blob: a file over 1 MB is not in the answer', async () => {
    const head = lock(lodash, leftPad('1.3.0'))
    const { answer, forge } = await compared(base, head, { viaBlob: [`${MERGE_BASE}:package-lock.json`, `${HEAD}:package-lock.json`] })
    expect(answer.verdict).toBe('shared')
    expect(forge.endpoints().filter((endpoint) => endpoint.startsWith('git/blobs/'))).toHaveLength(2)
  })

  it('is own when the package is not in the merge base lockfile: the pull request adds it, or a transitive dependency of what it adds', async () => {
    const before = lock(leftPad('1.0.0'))
    const { answer } = await compared(before, base)
    expect(answer).toMatchObject({ verdict: 'own', classified: true })
    expect(answer.own[0]).toMatchObject({ reason: 'lockfile-entry-changed', files: ['package-lock.json'] })
  })

  it('is own when the version is not the one the package had', async () => {
    const before = lock(lockPackage('lodash', '4.17.19'), leftPad('1.0.0'))
    expect((await compared(before, base)).answer.own[0].reason).toBe('lockfile-entry-changed')
  })

  it('is own when the same version sits elsewhere in the tree and the pull request adds a new path to it', async () => {
    const head = lock(lodash, leftPad('1.0.0'), ['node_modules/left-pad/node_modules/lodash', lodash[1]])
    expect((await compared(base, head)).answer).toMatchObject({ verdict: 'own', own: [{ reason: 'lockfile-entry-changed' }] })
  })

  it('is own when the pull request changes the resolved or the integrity of the package', async () => {
    for (const change of [{ resolved: 'https://evil.example/lodash.tgz' }, { integrity: 'sha512-another' }]) {
      const head = lock(leftPad('1.0.0'), [lodash[0], { ...lodash[1], ...change }])
      expect([JSON.stringify(change), (await compared(base, head)).answer.own[0]?.reason]).toEqual([JSON.stringify(change), 'lockfile-entry-changed'])
    }
  })

  it.each(['dev', 'optional', 'devOptional', 'peer'])('is own when the %s flag of the package changes', async (flag) => {
    const head = lock([lodash[0], { ...lodash[1], [flag]: true }], leftPad('1.0.0'))
    expect((await compared(base, head)).answer.own[0].reason).toBe('lockfile-entry-changed')
  })

  it('is own when the pull request gives a workspace that ships an edge to a package that only the documentation reached', async () => {
    const make = (appDependencies: Record<string, string>) =>
      lockfile(Object.fromEntries([lodash, ['docs', { name: 'docs', dependencies: { lodash: '*' } }], ['packages/app', { name: 'app', dependencies: appDependencies }]]), {
        workspaces: ['docs', 'packages/app']
      })
    const { answer } = await compared(make({}), make({ lodash: '*' }), { files: ['packages/app/package.json', 'package-lock.json'] })
    expect(answer).toMatchObject({ verdict: 'own', own: [{ reason: 'lockfile-entry-changed' }] })
  })

  it('is own, never shared, whenever the comparison cannot be made: and it says so', async () => {
    const cannot = async (label: string, result: ReturnType<typeof compared>) => {
      const { answer } = await result
      expect([label, answer.verdict, answer.own[0]?.reason, answer.shared]).toEqual([label, 'own', 'lockfile-not-compared', []])
    }
    const head = lock(lodash, leftPad('1.3.0'))
    await cannot('no version in the report', compared(base, head, { report: blockedReport([finding({ extra: { version: undefined } })]) }))
    await cannot('no file at the merge base', compared(undefined, head))
    await cannot('no file at the head', compared(base, undefined))
    await cannot('lockfile version 1 at the merge base', compared(JSON.stringify({ lockfileVersion: 1, dependencies: {} }), head))
    await cannot('lockfile version 1 at the head', compared(base, JSON.stringify({ lockfileVersion: 1, dependencies: {} })))
    await cannot('a lockfile that is not JSON', compared(base, '{ "lockfileVersion": 3, "packages": '))
    await cannot('a lockfile with an entry that is not an entry', compared(base, JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/lodash': 4 } })))
    await cannot('a lockfile over the size limit', compared(base, Buffer.alloc(9 * 1024 * 1024, 0x20)))
    await cannot('a read of the file that fails', compared(base, head, { fail: { 'contents/': 'no-network' } }))
    await cannot('a read of the blob that fails', compared(base, head, { viaBlob: [`${HEAD}:package-lock.json`], fail: { 'git/blobs/': 'rate-limited' } }))
    await cannot('a merge base that cannot be found', compared(base, head, { fail: { 'compare/': 'no-access' } }))
    await cannot('a package that is not in the head lockfile at that version', compared(base, lock(leftPad('1.3.0'))))
  })

  it('keeps the file rule when no comparison applies: a manifest alone, a policy file, another manager, a rename, a Go module', async () => {
    const own = async (files: Scenario['files'], options: Scenario = {}) => {
      const { answer, forge } = await ask({ files, ...options })
      expect([files, answer.verdict, answer.own[0]?.reason, reads(forge)]).toEqual([files, 'own', 'dependency-file-changed', []])
    }
    await own(['package.json'])
    await own(['package-lock.json', 'security/dependencies.json'])
    await own(['package-lock.json', 'scripts/saasfoundry/dependency-scan.cjs'])
    await own(['pnpm-lock.yaml'])
    await own(['package-lock.json', '.npmrc'.replace('.npmrc', 'web/.npmrc')], { report: blockedReport([finding({ location: 'web' })]) })
    await own([{ path: 'package-lock.json', previous: 'old/package-lock.json' }])
    await own(['go.mod'], { report: blockedReport([finding({ ecosystem: 'go', package: 'x', version: 'v1.0.0' })]) })
  })

  it('compares each lockfile of a monorepo with its own: the one that is as it was is shared, the other is own', async () => {
    const report = blockedReport([finding({ id: 'GHSA-web', location: 'web' }), finding({ id: 'GHSA-api', location: 'api' })])
    const contents = {
      [`${MERGE_BASE}:web/package-lock.json`]: base,
      [`${HEAD}:web/package-lock.json`]: lock(lodash, leftPad('2.0.0')),
      [`${MERGE_BASE}:api/package-lock.json`]: lock(leftPad('1.0.0')),
      [`${HEAD}:api/package-lock.json`]: base
    }
    const { answer } = await ask({ files: ['web/package-lock.json', 'api/package-lock.json'], report, contents })
    expect(answer).toMatchObject({ verdict: 'split', classified: true, counts: { blocking: 2, own: 1, shared: 1 } })
    expect(reasons([...answer.own, ...answer.shared])).toEqual({ 'GHSA-api': 'lockfile-entry-changed', 'GHSA-web': 'lockfile-entry-unchanged' })
  })

  it('reads each lockfile once for the advisories of one directory, and compares no more than ten of them', async () => {
    const places = Array.from({ length: 11 }, (_, index) => `app${index}`)
    const report = blockedReport(places.map((location) => finding({ id: `GHSA-${location}`, location })))
    const contents: Record<string, string> = {}
    for (const place of places) {
      contents[`${MERGE_BASE}:${place}/package-lock.json`] = base
      contents[`${HEAD}:${place}/package-lock.json`] = base
    }
    const { answer, forge } = await ask({ files: places.map((place) => `${place}/package-lock.json`), report, contents })
    expect(answer.shared).toHaveLength(10)
    expect(answer.own.map((advisory) => [advisory.location, advisory.reason])).toEqual([['app10', 'lockfile-not-compared']])
    expect(forge.endpoints().filter((endpoint) => endpoint.startsWith('compare/'))).toHaveLength(1)
    const twice = blockedReport([finding({ id: 'A' }), finding({ id: 'B', package: 'left-pad', version: '1.0.0' })])
    const second = await compared(base, lock(lodash, leftPad('1.0.0')), { report: twice })
    expect(second.answer.shared).toHaveLength(2)
    expect(reads(second.forge).filter((endpoint) => endpoint.startsWith('contents/'))).toHaveLength(2)
  })

  it('is not classified when the head of the pull request moved while the lockfiles were read', async () => {
    const { answer } = await compared(base, lock(lodash, leftPad('1.3.0')), { movedHead: 'd'.repeat(40) })
    expect(answer).toMatchObject({ verdict: 'not-classified', reason: 'run-not-for-head', shared: [] })
  })
})
