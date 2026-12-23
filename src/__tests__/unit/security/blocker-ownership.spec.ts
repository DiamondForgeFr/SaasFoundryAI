import type { BlockingAdvisory } from '../../../security/blocker/contract'
import { classifyOwnership, OWN_FILES_LIMIT, type ChangedFile } from '../../../security/blocker/ownership'
import type { ScanCoverage } from '../../../security/blocker/report'
import { checkMatcher, globMatcher } from '../../../security/blocker/text'

// #1522 (AC-3, AC-4) — whose a blocking advisory is. The test is on dependency files, never on the package: an advisory is shared only when the diff
// changes no file that could bring it.

const npm = (location: string, id = `GHSA-${location}`): BlockingAdvisory => ({
  id,
  ecosystem: 'npm',
  package: 'lodash',
  version: '4.17.20',
  fixedVersion: '4.17.21',
  severity: 'high',
  surface: 'shipped-runtime',
  location
})
const go = (location: string, id = `GO-${location}`): BlockingAdvisory => ({
  id,
  ecosystem: 'go',
  package: 'stdlib',
  version: null,
  fixedVersion: null,
  severity: 'unknown',
  surface: 'shipped-runtime',
  location
})
const covers = (ecosystem: 'npm' | 'go', location: string, workspaces: string[] = []): ScanCoverage => ({ ecosystem, location, workspaces, status: 'scanned' })
const changes = (...paths: Array<string | [string, string]>): ChangedFile[] => paths.map((path) => (typeof path === 'string' ? { path, previous: null } : { path: path[0], previous: path[1] }))

function whose(advisories: BlockingAdvisory[], changed: ChangedFile[], options: { coverage?: ScanCoverage[]; dependencyFiles?: string[] } = {}): Record<string, string> {
  const coverage = options.coverage ?? advisories.map((advisory) => covers(advisory.ecosystem, advisory.location))
  return Object.fromEntries(
    classifyOwnership({ advisories, coverage, changed, dependencyFiles: options.dependencyFiles ?? [] }).map((advisory) => [
      advisory.id,
      advisory.reason === 'dependency-file-changed' ? 'own' : 'shared'
    ])
  )
}

describe('whose a blocking advisory is (#1522)', () => {
  it('is shared when the diff changes no dependency file', () => {
    expect(whose([npm('.')], changes('src/index.ts', 'README.md', 'docs/lockfile.md', 'src/package-lock.json.bak'))).toEqual({ 'GHSA-.': 'shared' })
    expect(whose([npm('.')], [])).toEqual({ 'GHSA-.': 'shared' })
  })

  it.each([
    ['its lockfile', 'package-lock.json'],
    ['its manifest', 'package.json'],
    ['its shrinkwrap', 'npm-shrinkwrap.json']
  ])('is own when the diff changes %s', (_, path) => {
    expect(whose([npm('.')], changes('src/index.ts', path))).toEqual({ 'GHSA-.': 'own' })
  })

  it('is own when a manifest changes and the lockfile does not: a transitive dependency of what the manifest adds', () => {
    // the diff never names the vulnerable package, and it is the pull request's all the same
    const [advisory] = classifyOwnership({ advisories: [npm('.')], coverage: [covers('npm', '.')], changed: changes('package.json'), dependencyFiles: [] })
    expect(advisory.reason).toBe('dependency-file-changed')
    expect(advisory.files).toEqual(['package.json'])
  })

  it('is own when the diff renames a lockfile, under either of its names', () => {
    expect(whose([npm('web')], changes(['web/package-lock.json', 'frontend/package-lock.json']))).toEqual({ 'GHSA-web': 'own' })
    expect(whose([npm('frontend')], changes(['web/package-lock.json', 'frontend/package-lock.json']))).toEqual({ 'GHSA-frontend': 'own' })
    // a rename that moves a source file leaves the others shared
    expect(whose([npm('.')], changes(['src/b.ts', 'src/a.ts']))).toEqual({ 'GHSA-.': 'shared' })
  })

  it('reads a monorepo lockfile by lockfile: a change in web is web\u2019s, and api stays shared', () => {
    const advisories = [npm('.'), npm('web'), npm('api')]
    expect(whose(advisories, changes('web/package-lock.json'))).toEqual({ 'GHSA-.': 'shared', 'GHSA-web': 'own', 'GHSA-api': 'shared' })
    expect(whose(advisories, changes('api/package.json', 'web/src/app.ts'))).toEqual({ 'GHSA-.': 'shared', 'GHSA-web': 'shared', 'GHSA-api': 'own' })
    expect(whose(advisories, changes('package-lock.json'))).toEqual({ 'GHSA-.': 'own', 'GHSA-web': 'shared', 'GHSA-api': 'shared' })
  })

  it('is split when the diff brings some of the advisories and not the others (AC-4)', () => {
    const result = classifyOwnership({ advisories: [npm('web'), npm('api')], coverage: [covers('npm', 'web'), covers('npm', 'api')], changed: changes('web/package-lock.json'), dependencyFiles: [] })
    expect(result.map((advisory) => [advisory.id, advisory.reason, advisory.files])).toEqual([
      ['GHSA-web', 'dependency-file-changed', ['web/package-lock.json']],
      ['GHSA-api', 'no-dependency-file-changed', []]
    ])
  })

  it('is own when a workspace manifest changes, and shared for another lockfile that does not list that workspace', () => {
    const coverage = [covers('npm', '.', ['packages/ui', 'packages/core']), covers('npm', 'docs')]
    expect(whose([npm('.'), npm('docs')], changes('packages/ui/package.json'), { coverage })).toEqual({ 'GHSA-.': 'own', 'GHSA-docs': 'shared' })
    expect(whose([npm('.')], changes('packages/other/package.json'), { coverage })).toEqual({ 'GHSA-.': 'shared' })
  })

  it('takes the files that decide what a whole tree resolves: an .npmrc or another manager\u2019s lockfile above the lockfile', () => {
    expect(whose([npm('web')], changes('.npmrc'))).toEqual({ 'GHSA-web': 'own' })
    expect(whose([npm('web')], changes('pnpm-workspace.yaml'))).toEqual({ 'GHSA-web': 'own' })
    expect(whose([npm('web')], changes('api/.npmrc'))).toEqual({ 'GHSA-web': 'shared' })
    expect(whose([npm('web')], changes('web/yarn.lock'))).toEqual({ 'GHSA-web': 'own' })
  })

  it('reads go.mod and go.sum by module, the root go.mod for every module, and a Go workspace for the modules below it', () => {
    const advisories = [go('.'), go('svc/a'), go('svc/b')]
    expect(whose(advisories, changes('svc/a/go.sum'))).toEqual({ 'GO-.': 'shared', 'GO-svc/a': 'own', 'GO-svc/b': 'shared' })
    expect(whose(advisories, changes('svc/b/go.mod'))).toEqual({ 'GO-.': 'shared', 'GO-svc/a': 'shared', 'GO-svc/b': 'own' })
    // the Go the standard library is judged against comes from the root go.mod
    expect(whose(advisories, changes('go.mod'))).toEqual({ 'GO-.': 'own', 'GO-svc/a': 'own', 'GO-svc/b': 'own' })
    expect(whose(advisories, changes('go.sum'))).toEqual({ 'GO-.': 'own', 'GO-svc/a': 'shared', 'GO-svc/b': 'shared' })
    expect(whose(advisories, changes('svc/go.work'))).toEqual({ 'GO-.': 'shared', 'GO-svc/a': 'own', 'GO-svc/b': 'own' })
    expect(whose([go('svc/a')], changes('svc/a/vendor/modules.txt'))).toEqual({ 'GO-svc/a': 'own' })
  })

  it('does not take an npm file for a Go advisory, nor a Go file for an npm one', () => {
    expect(whose([go('.')], changes('package-lock.json', 'package.json'))).toEqual({ 'GO-.': 'shared' })
    expect(whose([npm('.')], changes('go.mod', 'go.sum'))).toEqual({ 'GHSA-.': 'shared' })
  })

  it('is own for every advisory when the diff changes a file the project declares as a dependency file, by path, glob or directory', () => {
    const advisories = [npm('.'), npm('web'), go('svc')]
    const own = { 'GHSA-.': 'own', 'GHSA-web': 'own', 'GO-svc': 'own' }
    expect(whose(advisories, changes('security/dependencies.json'), { dependencyFiles: ['security/dependencies.json'] })).toEqual(own)
    expect(whose(advisories, changes('scripts/saasfoundry/dependency-scan.cjs'), { dependencyFiles: ['scripts/saasfoundry/dependency-*.cjs'] })).toEqual(own)
    expect(whose(advisories, changes('config/deps/pins.txt'), { dependencyFiles: ['config/deps'] })).toEqual(own)
    expect(whose(advisories, changes('vendor/a/b/c.txt'), { dependencyFiles: ['vendor/**'] })).toEqual(own)
    expect(whose(advisories, changes('src/index.ts'), { dependencyFiles: ['security/dependencies.json', 'scripts/saasfoundry/dependency-*.cjs'] })).toEqual({
      'GHSA-.': 'shared',
      'GHSA-web': 'shared',
      'GO-svc': 'shared'
    })
    // a rename away from a declared file counts: the old name is in the diff too
    expect(whose(advisories, changes(['elsewhere/x.json', 'security/dependencies.json']), { dependencyFiles: ['security/dependencies.json'] })).toEqual(own)
  })

  it('names the files that bring an own advisory, five at most, and none for a shared one', () => {
    const paths = Array.from({ length: 12 }, (_, index) => `packages/p${index}/package.json`)
    const coverage = [
      covers(
        'npm',
        '.',
        Array.from({ length: 12 }, (_, index) => `packages/p${index}`)
      )
    ]
    const [own] = classifyOwnership({ advisories: [npm('.')], coverage, changed: changes(...paths), dependencyFiles: [] })
    expect(own.files).toHaveLength(OWN_FILES_LIMIT)
    expect(own.files[0]).toBe('packages/p0/package.json')
  })

  it('gives the safe answer when the coverage does not list the advisory\u2019s lockfile: files of its directory still bring it', () => {
    expect(whose([npm('web')], changes('web/package-lock.json'), { coverage: [] })).toEqual({ 'GHSA-web': 'own' })
  })

  it('compares paths as text: a `./` prefix and a trailing slash change nothing, and no path is opened', () => {
    expect(whose([npm('.')], changes('./package-lock.json'))).toEqual({ 'GHSA-.': 'own' })
    expect(whose([npm('.')], changes('../package-lock.json', '/package-lock.json', 'a/../package-lock.json'))).toEqual({ 'GHSA-.': 'shared' })
  })
})

describe('the matchers of the declaration (#1522)', () => {
  it('matches a check as MoltenTerm does: case and spaces ignored, * for any text, nothing else special', () => {
    const matches = checkMatcher('Dependency security / Dependency  Security')
    expect(matches('dependency security / dependency security')).toBe(true)
    expect(matches('Dependency security / Dependency security (extra)')).toBe(false)
    expect(checkMatcher('* / Dependency security')('CI / Dependency security')).toBe(true)
    expect(checkMatcher('build [x86]')('build [x86]')).toBe(true)
    expect(checkMatcher('build [x86]')('build x')).toBe(false)
    expect(checkMatcher('a.c')('abc')).toBe(false)
  })

  it('matches a glob as Go does: * stops at /, ? is one character, a class, an escape; ** crosses directories; a bad pattern matches nothing', () => {
    expect(globMatcher('dependency-security-*')('dependency-security-12-1')).toBe(true)
    expect(globMatcher('scripts/*.cjs')('scripts/a/b.cjs')).toBe(false)
    expect(globMatcher('scripts/**')('scripts/a/b.cjs')).toBe(true)
    expect(globMatcher('a?c')('abc')).toBe(true)
    expect(globMatcher('a?c')('a/c')).toBe(false)
    expect(globMatcher('[a-c]x')('bx')).toBe(true)
    expect(globMatcher('[^a-c]x')('bx')).toBe(false)
    expect(globMatcher('a\\*')('a*')).toBe(true)
    expect(globMatcher('a\\*')('ab')).toBe(false)
    expect(globMatcher('[a')('a')).toBe(false)
    expect(globMatcher('a\\')('a')).toBe(false)
    expect(globMatcher('(x)+')('(x)+')).toBe(true)
  })
})
