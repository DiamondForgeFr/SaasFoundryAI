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
const fileOf = (ecosystem: 'npm' | 'go', location: string): string => `${location === '.' ? '' : `${location}/`}${ecosystem === 'go' ? 'go.mod' : 'package-lock.json'}`
const covers = (ecosystem: 'npm' | 'go', location: string, workspaces: string[] = []): ScanCoverage => ({ ecosystem, location, file: fileOf(ecosystem, location), workspaces, status: 'scanned' })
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

  // A `replace ... => ../lib` of a go.mod, or a `use ../lib` of a go.work, points a module at a directory the diff does not name as the module's: the file that
  // drives the build is the module's wherever it is, and so is a file Go compiles.
  it('is own for every Go advisory when the diff changes a file that drives a Go build, anywhere in the repository', () => {
    const advisories = [go('svc/a'), go('svc/b')]
    const both = { 'GO-svc/a': 'own', 'GO-svc/b': 'own' }
    for (const file of [
      'svc/a/go.sum',
      'svc/b/go.mod',
      'go.mod',
      'go.sum',
      'svc/go.work',
      'svc/go.work.sum',
      'other/go.work',
      'lib/go.mod',
      'lib/go.sum',
      'vendor/modules.txt',
      'svc/a/vendor/modules.txt',
      'tools/deep/vendor/modules.txt'
    ]) {
      expect([file, whose(advisories, changes(file))]).toEqual([file, both])
    }
    // wherever it is, and whatever the case: the build of a case-insensitive file system does not tell them apart
    for (const file of ['GO.MOD', 'Lib/Go.Sum', 'lib/GO.WORK', 'lib/Vendor/Modules.txt']) expect([file, whose(advisories, changes(file))]).toEqual([file, both])
    // a modules.txt that is not a vendor directory's, and a go.mod that is no file name (a directory of that name holds files of its own), do not drive a build
    expect(whose(advisories, changes('docs/modules.txt', 'notes/go.mod.md', 'lib/mygo.mod'))).toEqual({ 'GO-svc/a': 'shared', 'GO-svc/b': 'shared' })
    // a rename counts under both names
    expect(whose(advisories, changes(['lib/go.mod', 'docs/gone.txt']))).toEqual(both)
    expect(whose(advisories, changes(['docs/gone.txt', 'lib/go.mod']))).toEqual(both)
  })

  it('is own for every Go advisory when the diff changes a file Go compiles, anywhere in the repository: the module may build it through a replace or a use', () => {
    const advisories = [go('svc/a'), go('svc/b')]
    const both = { 'GO-svc/a': 'own', 'GO-svc/b': 'own' }
    for (const file of [
      'lib/calls.go',
      'shared/pkg/util.go',
      'lib/asm_amd64.s',
      'lib/asm_amd64.S',
      'lib/native.c',
      'lib/native.cc',
      'lib/native.cpp',
      'lib/native.cxx',
      'lib/native.h',
      'lib/native.hh',
      'lib/native.hpp',
      'lib/native.m',
      'lib/native.syso',
      'lib/CALLS.GO',
      'lib/Native.CPP',
      'x.go'
    ]) {
      expect([file, whose(advisories, changes(file))]).toEqual([file, both])
    }
    // a rename counts under both names
    expect(whose(advisories, changes(['docs/old.txt', 'lib/new.go']))).toEqual(both)
    expect(whose(advisories, changes(['lib/old.go', 'docs/new.txt']))).toEqual(both)
  })

  it('does not take a file Go does not compile for the cause of a Go advisory: a TypeScript or a Markdown file of another directory still gives shared', () => {
    const advisories = [go('svc/a'), go('svc/b')]
    const none = { 'GO-svc/a': 'shared', 'GO-svc/b': 'shared' }
    expect(whose(advisories, changes('web/src/app.ts', 'lib/readme.md', 'lib/Makefile', 'lib/data.json', 'lib/calls.go.md', 'lib/go.txt', 'lib/native.hxx'))).toEqual(none)
    // and a module still owns every file under its own directory, whatever it is
    expect(whose(advisories, changes('svc/a/readme.md'))).toEqual({ 'GO-svc/a': 'own', 'GO-svc/b': 'shared' })
  })

  // A Go finding blocks when the code CALLS the vulnerable function: a pull request that adds code calling a function of a module already required
  // makes the finding blocking, with no dependency file in its diff. Any file under the module is the module's, so that diff is the pull request's own.
  it('is own for a Go advisory when the diff changes any file under the module, a source file the pull request adds included', () => {
    expect(whose([go('api')], changes('api/handler.go'))).toEqual({ 'GO-api': 'own' })
    expect(whose([go('api')], changes('api/internal/deep/new_file.go'))).toEqual({ 'GO-api': 'own' })
    expect(whose([go('api')], changes('api/gen/service.pb.go', 'api/README.md', 'api/Makefile'))).toEqual({ 'GO-api': 'own' })
    // a module at the root holds every file of the repository
    expect(whose([go('.')], changes('cmd/server/main.go'))).toEqual({ 'GO-.': 'own' })
    expect(whose([go('.')], changes('docs/readme.md'))).toEqual({ 'GO-.': 'own' })
    // a rename out of the module counts: the old name is under it
    expect(whose([go('api')], changes(['elsewhere/handler.go', 'api/handler.go']))).toEqual({ 'GO-api': 'own' })
    // a sibling directory of the same prefix, and the web side, are not under it (a Go file there is the next test's: Go may build it anyway)
    expect(whose([go('api')], changes('web/src/app.ts', 'api2/readme.md', 'apis/Makefile', 'docs/api/readme.md'))).toEqual({ 'GO-api': 'shared' })
  })

  it('does not take an npm file for a Go advisory outside its module, nor a Go file of another directory for an npm one', () => {
    expect(whose([go('svc')], changes('package-lock.json', 'package.json', 'web/package.json'))).toEqual({ 'GO-svc': 'shared' })
    expect(whose([npm('.')], changes('go.mod', 'go.sum', 'svc/handler.go', 'lib/native.c', 'vendor/modules.txt'))).toEqual({ 'GHSA-.': 'shared' })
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

describe('which lockfile is compared for an npm advisory (#1522, AC-3)', () => {
  const lockfileOf = (advisory: BlockingAdvisory, changed: ChangedFile[], options: { coverage?: ScanCoverage[]; dependencyFiles?: string[] } = {}): string | null =>
    classifyOwnership({ advisories: [advisory], coverage: options.coverage ?? [covers('npm', advisory.location)], changed, dependencyFiles: options.dependencyFiles ?? [] })[0].lockfile

  it('is the lockfile of the advisory\u2019s directory, when it is in the diff with nothing but manifests of that lockfile', () => {
    expect(lockfileOf(npm('.'), changes('package-lock.json'))).toBe('package-lock.json')
    expect(lockfileOf(npm('.'), changes('package.json', 'package-lock.json', 'src/index.ts'))).toBe('package-lock.json')
    expect(lockfileOf(npm('web'), changes('web/package-lock.json', 'web/package.json'))).toBe('web/package-lock.json')
    expect(lockfileOf(npm('.'), changes('packages/ui/package.json', 'package-lock.json'), { coverage: [covers('npm', '.', ['packages/ui'])] })).toBe('package-lock.json')
  })

  it('is none when the lockfile is not in the diff: a manifest alone is not compared, the file rule stands', () => {
    expect(lockfileOf(npm('.'), changes('package.json'))).toBeNull()
    expect(lockfileOf(npm('.'), changes('src/index.ts'))).toBeNull()
  })

  it('is none when something else than the lockfile and its manifests brings the advisory: the .npmrc, another manager\u2019s lockfile, a shrinkwrap', () => {
    expect(lockfileOf(npm('.'), changes('package-lock.json', '.npmrc'))).toBeNull()
    expect(lockfileOf(npm('web'), changes('web/package-lock.json', 'web/yarn.lock'))).toBeNull()
    expect(lockfileOf(npm('.'), changes('package-lock.json', 'npm-shrinkwrap.json'))).toBeNull()
    expect(lockfileOf(npm('.'), changes('package-lock.json', 'packages/other/package.json'), { coverage: [covers('npm', '.', ['packages/ui'])] })).toBe('package-lock.json')
  })

  it('is none when a declared dependency file changes: the policy and the files the scan runs are the file rule\u2019s', () => {
    expect(lockfileOf(npm('.'), changes('package-lock.json', 'security/dependencies.json'), { dependencyFiles: ['security/dependencies.json'] })).toBeNull()
  })

  it('is none when the lockfile or a manifest is renamed: there is no file of that name at the merge base to compare', () => {
    expect(lockfileOf(npm('web'), changes(['web/package-lock.json', 'old/package-lock.json']))).toBeNull()
    expect(lockfileOf(npm('web'), changes('web/package-lock.json', ['web/package.json', 'old/package.json']))).toBeNull()
  })

  it('is none when the report names another file than the lockfile of the directory, and for a Go advisory', () => {
    const odd = [{ ...covers('npm', 'web'), file: 'other/package-lock.json' }]
    expect(lockfileOf(npm('web'), changes('web/package-lock.json'), { coverage: odd })).toBeNull()
    expect(lockfileOf(npm('web'), changes('web/package-lock.json'), { coverage: [] })).toBeNull()
    expect(lockfileOf(go('api'), changes('api/go.sum'))).toBeNull()
  })

  it('is the npm-shrinkwrap.json the scan read, when the report says so', () => {
    const coverage = [{ ...covers('npm', '.'), file: 'npm-shrinkwrap.json' }]
    expect(lockfileOf(npm('.'), changes('npm-shrinkwrap.json'), { coverage })).toBe('npm-shrinkwrap.json')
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
