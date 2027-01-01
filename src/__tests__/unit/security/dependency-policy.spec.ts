import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  Finding,
  LODASH_HIGH,
  LODASH_MODERATE,
  MARKED_HIGH,
  MINIMIST_CRITICAL,
  Policy,
  SECURITY_DIR,
  TEXT_OSV,
  auditReport,
  auditVulnerability,
  calledFinding,
  defaultPolicy,
  govulncheckStream,
  importedFinding,
  importedOsv,
  monorepoLock,
  policyModule,
  requiredFinding,
  requiredOsv
} from './dependency-scan.fixtures'

const {
  EXIT_CODES,
  ScanInputError,
  buildReport,
  cleanLine,
  createRedactor,
  evaluatePolicy,
  fixedFromRange,
  lockfileWorkspaces,
  normalizeAdvisoryId,
  normalizeGovulncheck,
  normalizeNpmAudit,
  parseJsonStream,
  pinMatches,
  validatePolicy,
  REVIEW_LIMIT_DAYS
} = policyModule

const NOW = new Date('2026-12-04T10:00:00Z')

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: 'GHSA-aaaa-bbbb-cccc',
    aliases: [],
    ecosystem: 'npm',
    package: 'left-pad',
    version: '1.0.0',
    severity: 'high',
    summary: 'A finding',
    scope: 'runtime',
    location: '.',
    ...overrides
  }
}

function policyError(raw: unknown): { code: string; message: string } {
  try {
    validatePolicy(raw)
  } catch (error) {
    return error as { code: string; message: string }
  }
  throw new Error('the policy was accepted')
}

describe('validatePolicy', () => {
  it('accepts the policy file the harness ships', () => {
    const shipped = JSON.parse(readFileSync(resolve(SECURITY_DIR, 'dependencies.json'), 'utf8'))
    expect(validatePolicy(shipped)).toEqual({
      version: 1,
      scanners: { npm: '11.21.3', govulncheck: 'v1.10.0' },
      failOn: 'high',
      documentation: [],
      exclude: [],
      reviewed: []
    })
  })

  it('defaults what the file leaves out', () => {
    expect(validatePolicy({ version: 1 })).toEqual({ version: 1, scanners: {}, failOn: 'high', documentation: [], exclude: [], reviewed: [] })
  })

  it('normalises directories and advisory ids', () => {
    const policy = validatePolicy({
      version: 1,
      documentation: ['./docs/', 'docs', 'sites//x'],
      exclude: ['tests/fixtures/'],
      reviewed: [{ advisory: 'ghsa-ABCD-1234-wxyz', reason: ' accepted ', expires: '2027-01-31' }]
    })
    expect(policy.documentation).toEqual(['docs', 'sites/x'])
    expect(policy.exclude).toEqual(['tests/fixtures'])
    expect(policy.reviewed).toEqual([{ advisory: 'GHSA-abcd-1234-wxyz', reason: 'accepted', expires: '2027-01-31' }])
  })

  it.each<[string, unknown, string]>([
    ['not an object', [], 'must be a JSON object'],
    ['an unknown key', { version: 1, failon: 'high' }, 'unknown key "failon"'],
    ['another version', { version: 2 }, '"version" must be 1'],
    ['an unknown severity', { version: 1, failOn: 'medium' }, '"failOn" must be one of'],
    ['an unknown scanner', { version: 1, scanners: { snyk: '1' } }, 'unknown scanner "snyk"'],
    ['a floating npm pin', { version: 1, scanners: { npm: 'latest' } }, '"scanners.npm" must be a version'],
    ['a floating govulncheck pin', { version: 1, scanners: { govulncheck: 'latest' } }, '"scanners.govulncheck" must be an exact version'],
    ['a directory that leaves the project', { version: 1, exclude: ['../elsewhere'] }, 'exclude[0]'],
    ['an absolute directory', { version: 1, documentation: ['/srv/docs'] }, 'documentation[0]'],
    ['the project root as a directory', { version: 1, documentation: ['.'] }, 'documentation[0]'],
    ['a review without reason', { version: 1, reviewed: [{ advisory: 'GHSA-aaaa-bbbb-cccc', expires: '2027-01-31' }] }, 'reviewed[0].reason'],
    ['a review without expiry', { version: 1, reviewed: [{ advisory: 'GHSA-aaaa-bbbb-cccc', reason: 'x' }] }, 'reviewed[0].expires'],
    ['an impossible expiry date', { version: 1, reviewed: [{ advisory: 'GHSA-aaaa-bbbb-cccc', reason: 'x', expires: '2027-02-30' }] }, 'reviewed[0].expires'],
    ['an expiry that is not a date', { version: 1, reviewed: [{ advisory: 'GHSA-aaaa-bbbb-cccc', reason: 'x', expires: 'next year' }] }, 'reviewed[0].expires'],
    ['a review without advisory id', { version: 1, reviewed: [{ advisory: 'not an id', reason: 'x', expires: '2027-01-31' }] }, 'reviewed[0].advisory'],
    ['an unknown review key', { version: 1, reviewed: [{ advisory: 'GHSA-aaaa-bbbb-cccc', reason: 'x', expires: '2027-01-31', until: '2028-01-01' }] }, 'unknown key "until"'],
    [
      'the same advisory reviewed twice',
      {
        version: 1,
        reviewed: [
          { advisory: 'GHSA-aaaa-bbbb-cccc', reason: 'x', expires: '2027-01-31' },
          { advisory: 'ghsa-AAAA-bbbb-cccc', reason: 'y', expires: '2027-02-01' }
        ]
      },
      'reviewed twice'
    ]
  ])('refuses %s', (_name, raw, message) => {
    const error = policyError(raw)
    expect(error).toBeInstanceOf(ScanInputError)
    expect(error.code).toBe('policy-invalid')
    expect(error.message).toContain(message)
  })

  it('names every problem at once', () => {
    const error = policyError({ version: 3, failOn: 'none', extra: true })
    expect(error.message).toContain('unknown key "extra"')
    expect(error.message).toContain('"version" must be 1')
    expect(error.message).toContain('"failOn" must be one of')
  })
})

describe('pinMatches', () => {
  it.each([
    ['11.21.3', '11.21.3', true],
    ['11', '11.21.3', true],
    ['11.21', '11.21.3', true],
    ['11.21.3', '11.21.4', false],
    ['1', '11.21.3', false],
    ['11', '10.9.2', false],
    ['v1.10.0', 'v1.10.0', true],
    ['11.21.3', '', false]
  ])('pin %s against %s is %s', (pin, installed, expected) => {
    expect(pinMatches(pin, installed)).toBe(expected)
  })
})

describe('normalizeAdvisoryId', () => {
  it.each([
    ['ghsa-HRXW-jjj6-2G2J', 'GHSA-hrxw-jjj6-2g2j'],
    ['cve-2026-0001', 'CVE-2026-0001'],
    ['go-2026-6603', 'GO-2026-6603'],
    ['  GHSA-aaaa-bbbb-cccc ', 'GHSA-aaaa-bbbb-cccc'],
    ['', ''],
    ['two words', ''],
    ['x'.repeat(65), ''],
    [42, '']
  ])('%p becomes %p', (input, expected) => {
    expect(normalizeAdvisoryId(input)).toBe(expected)
  })
})

describe('fixedFromRange', () => {
  it.each([
    ['<4.17.21', '4.17.21'],
    ['>=4.0.0 <4.17.21', '4.17.21'],
    ['<=4.17.23', undefined],
    ['>=1.0.0', undefined],
    [undefined, undefined]
  ])('%p gives %p', (range, expected) => {
    expect(fixedFromRange(range)).toBe(expected)
  })
})

describe('cleanLine', () => {
  it('keeps one short line without markup', () => {
    expect(cleanLine('  a\n\tmulti   line <b>title</b> with `code`\u0007 ')).toBe('a multi line btitle/b with code')
  })

  it('bounds the text', () => {
    const line = cleanLine('x'.repeat(500), 20)
    expect([...line]).toHaveLength(21)
    expect(line.endsWith('…')).toBe(true)
  })
})

describe('createRedactor', () => {
  const redact = createRedactor({
    roots: ['/work/app', '/private/work/app'],
    env: { NODE_AUTH_TOKEN: 'abcd-1234-efgh-5678', DB_PASSWORD: 'p@ss/word!', HOME: '/home/runner', CI: 'true', SHORT_TOKEN: 'abc' }
  })

  it('makes the project root relative', () => {
    expect(redact('error in /work/app/apps/web/package-lock.json')).toBe('error in apps/web/package-lock.json')
    expect(redact('cwd is /work/app')).toBe('cwd is .')
    expect(redact('see /private/work/app/docs')).toBe('see docs')
  })

  it('does not take another directory for the root', () => {
    expect(redact('/srv/work/app-other/file')).toBe('[path]')
  })

  it('removes a path of a machine from its first directory on, however short', () => {
    expect(redact('cannot open /tmp')).toBe('cannot open [path]')
    expect(redact('in /usr/local/lib/node_modules/npm/index.js')).toBe('in [path]')
    expect(redact('at /github/workspace/package-lock.json')).toBe('at [path]')
  })

  it('leaves a route of an advisory title alone', () => {
    const title = 'SSRF in /api/proxy through /v1/users/{id} and /healthz'
    expect(redact(title)).toBe(title)
  })

  it('does not take the name of the git author for a secret', () => {
    const git = createRedactor({ env: { GIT_AUTHOR_NAME: 'Jane Developer', GIT_AUTHOR_EMAIL: 'jane@example.com', NODE_AUTH_TOKEN: 'secret-token-1', AWS_SECRET_ACCESS_KEY: 'aws-secret-value' } })
    expect(git('commit by Jane Developer, jane@example.com')).toBe('commit by Jane Developer, jane@example.com')
    expect(git('sent secret-token-1 and aws-secret-value')).toBe('sent *** and ***')
  })

  it.each([
    ['a path of another machine', 'ENOENT: /home/runner/.npm/_logs/2026-debug.log', 'ENOENT: [path]'],
    ['a path after an equals sign', 'cache=/Users/dev/.cache/npm', 'cache=[path]'],
    ['a quoted path', 'cannot read "/etc/passwd" now', 'cannot read "[path]" now'],
    ['a home shortcut', 'wrote ~/.npmrc', 'wrote [path]'],
    ['a Windows path', String.raw`open C:\Users\dev\app\go.mod failed`, 'open [path] failed'],
    ['a file URL', 'at file:///home/runner/work/app/x.js:1', 'at [path]']
  ])('removes %s', (_name, input, expected) => {
    expect(redact(input)).toBe(expected)
  })

  it('removes the value of a secret environment variable, and only of those', () => {
    expect(redact('failed with abcd-1234-efgh-5678 in the header')).toBe('failed with *** in the header')
    expect(redact('the password was p@ss/word!')).toBe('the password was ***')
    expect(redact('abc stays: too short to be a secret, and CI is true')).toBe('abc stays: too short to be a secret, and CI is true')
  })

  it.each([
    ['a GitHub token', 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789 here', 'token *** here'],
    ['an npm token', 'npm_abcdefghijklmnopqrstuvwxyz0123456789', '***'],
    ['credentials in a URL', 'GET https://user:s3cret@registry.example.com/pkg', 'GET https://***@registry.example.com/pkg'],
    ['a registry auth line', '//registry.npmjs.org/:_authToken=NpmTokenValue123', '//registry.npmjs.org/:_authToken=***'],
    ['a bearer header', 'Authorization: Bearer abcdefghijklmnop', 'Authorization: Bearer ***'],
    ['a token assignment', 'GITHUB_TOKEN=whatever-value done', 'GITHUB_TOKEN=*** done']
  ])('removes %s', (_name, input, expected) => {
    expect(redact(input)).toBe(expected)
  })

  it.each([
    'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
    'request to https://registry.npmjs.org/-/npm/v1/security/advisories/bulk failed',
    '@scope/package and node_modules/left-pad and ./relative/path and ../up',
    'range >=1.0.0 <2.0.0 and a/b and 1/2'
  ])('leaves %p alone', (text) => {
    expect(redact(text)).toBe(text)
  })
})

describe('lockfileWorkspaces', () => {
  const lock = (root: Record<string, unknown>, paths: string[]) => ({ lockfileVersion: 3, packages: { '': root, ...Object.fromEntries(paths.map((path) => [path, { name: path }])) } })

  it('lists the directories the root declares as workspaces, inside the lockfile root', () => {
    expect(lockfileWorkspaces(lock({ workspaces: ['apps/*', 'packages/**'] }, ['apps/web', 'apps/api', 'packages/a/b', 'tools/x', 'node_modules/left-pad']))).toEqual([
      'apps/api',
      'apps/web',
      'packages/a/b'
    ])
    expect(lockfileWorkspaces(lock({ workspaces: { packages: ['./docs/'] } }, ['docs']))).toEqual(['docs'])
  })

  it('honours a negated pattern', () => {
    expect(lockfileWorkspaces(lock({ workspaces: ['apps/*', '!apps/legacy'] }, ['apps/web', 'apps/legacy']))).toEqual(['apps/web'])
  })

  it('takes a `file:` dependency for no workspace: a lockfile lists it, linked like one, and the project has no workspace', () => {
    // What npm writes for "shared": "file:../shared" and "lib": "file:vendor/lib" in a project that declares no workspaces
    const file = lock({ name: 'app', dependencies: { shared: 'file:../shared', lib: 'file:vendor/lib' } }, ['../shared', 'vendor/lib'])
    expect(lockfileWorkspaces(file)).toEqual([])
  })

  it('takes neither a link outside the lockfile root nor a link the patterns do not declare for a workspace', () => {
    expect(lockfileWorkspaces(lock({ workspaces: ['apps/*'] }, ['apps/web', '../shared', 'vendor/lib']))).toEqual(['apps/web'])
  })
})

describe('parseJsonStream', () => {
  it('reads the objects of a stream, pretty printed or not, whatever the strings hold', () => {
    const values = parseJsonStream('{"a": "x } { y"}\n{\n  "b": {"c": "q\\"}"}\n}  {"d": 1}')
    expect(values).toEqual([{ a: 'x } { y' }, { b: { c: 'q"}' } }, { d: 1 }])
  })

  it('refuses a truncated or unbalanced stream', () => {
    expect(() => parseJsonStream('{"a": 1')).toThrow('truncated')
    expect(() => parseJsonStream('{"a": 1}}')).toThrow('not a JSON stream')
  })
})

describe('normalizeNpmAudit', () => {
  const normalize = (vulnerabilities: Record<string, unknown>, policy: Policy = defaultPolicy({ documentation: ['docs'] }), lockRoot = '.') =>
    normalizeNpmAudit({ output: auditReport(vulnerabilities), lock: monorepoLock, lockRoot, policy })

  it('makes one finding per advisory with its package, version, fix and advisory ids', () => {
    const { findings, packages } = normalize({ lodash: auditVulnerability('lodash', [LODASH_HIGH, LODASH_MODERATE], ['node_modules/lodash']) })
    expect(packages).toBe(1)
    expect(findings).toHaveLength(2)
    expect(findings[0]).toEqual({
      id: 'GHSA-35jh-r3h4-6jhm',
      aliases: ['NPM-1106913'],
      ecosystem: 'npm',
      package: 'lodash',
      version: '4.17.20',
      fixed: '4.17.21',
      severity: 'high',
      summary: 'Command Injection in lodash',
      url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm',
      scope: 'runtime',
      location: '.',
      paths: ['node_modules/lodash']
    })
    expect(findings[1].severity).toBe('moderate')
  })

  it('takes the fix from the package when the range names none', () => {
    const { findings } = normalize({ lodash: auditVulnerability('lodash', [{ ...LODASH_HIGH, range: '<=4.17.23' }], ['node_modules/lodash'], { name: 'lodash', version: '4.18.1' }) })
    expect(findings[0].fixed).toBe('4.18.1')
  })

  // #1526: npm can have a fix for a range that names no fixed version (a transitive package): the finding says it
  it.each<[string, unknown, boolean | undefined, string | undefined]>([
    ['true', true, true, undefined],
    ['false', false, undefined, undefined],
    ['an update of the parent', { name: 'wrapper', version: '2.0.0', isSemVerMajor: true }, true, undefined],
    ['a version of the package', { name: 'lodash', version: '4.18.1' }, true, '4.18.1']
  ])('carries the fix npm says it has when fixAvailable is %s (#1526)', (_label, fixAvailable, expected, fixed) => {
    const vulnerability = auditVulnerability('lodash', [{ ...LODASH_HIGH, range: '>=4.0.0 <=4.17.23' }], ['node_modules/lodash'], fixAvailable)
    const [entry] = normalize({ lodash: vulnerability }).findings
    expect(entry.fixAvailable).toBe(expected)
    expect(entry.fixed).toBe(fixed)
  })

  it('classifies a dependency as runtime, documentation or development from where the lockfile uses it', () => {
    const { findings } = normalize({
      lodash: auditVulnerability('lodash', [LODASH_HIGH], ['node_modules/lodash']),
      marked: auditVulnerability('marked', [MARKED_HIGH], ['node_modules/marked']),
      minimist: auditVulnerability('minimist', [MINIMIST_CRITICAL], ['node_modules/minimist'])
    })
    const scopes = Object.fromEntries(findings.map((entry) => [entry.package, entry.scope]))
    expect(scopes).toEqual({ lodash: 'runtime', marked: 'documentation', minimist: 'development' })
  })

  it('treats the documentation workspace as runtime when the policy does not list it', () => {
    const { findings } = normalize({ marked: auditVulnerability('marked', [MARKED_HIGH], ['node_modules/marked']) }, defaultPolicy())
    expect(findings[0].scope).toBe('runtime')
  })

  it('resolves a nested copy like Node does, and keeps the strongest scope of a package', () => {
    const { findings } = normalize({
      inner: auditVulnerability('inner', [LODASH_HIGH], ['node_modules/inner', 'node_modules/wrapper/node_modules/inner'])
    })
    expect(findings.map((entry) => [entry.version, entry.scope])).toEqual([
      ['1.0.0', 'development'],
      ['2.0.0', 'runtime']
    ])
  })

  it('counts an optional dependency as runtime and a dependency of a development tool as development', () => {
    const { findings } = normalize({
      'native-extra': auditVulnerability('native-extra', [LODASH_HIGH], ['node_modules/native-extra']),
      'dev-dep': auditVulnerability('dev-dep', [LODASH_HIGH], ['node_modules/dev-dep'])
    })
    expect(Object.fromEntries(findings.map((entry) => [entry.package, entry.scope]))).toEqual({ 'native-extra': 'runtime', 'dev-dep': 'development' })
  })

  it('makes what a lockfile under a documentation directory ships documentation, and its tooling development', () => {
    const documentationLock = {
      lockfileVersion: 3,
      packages: {
        '': { name: 'docs', dependencies: { lodash: '4.17.20' }, devDependencies: { minimist: '0.0.8' } },
        'node_modules/lodash': { version: '4.17.20' },
        'node_modules/minimist': { version: '0.0.8', dev: true }
      }
    }
    const { findings } = normalizeNpmAudit({
      output: auditReport({
        lodash: auditVulnerability('lodash', [LODASH_HIGH], ['node_modules/lodash']),
        minimist: auditVulnerability('minimist', [MINIMIST_CRITICAL], ['node_modules/minimist'])
      }),
      lock: documentationLock,
      lockRoot: 'sites/docs',
      policy: defaultPolicy({ documentation: ['sites/docs'] })
    })
    expect(Object.fromEntries(findings.map((entry) => [entry.package, entry.scope]))).toEqual({ lodash: 'documentation', minimist: 'development' })
  })

  it('counts what it cannot place as runtime', () => {
    const { findings } = normalize({ ghost: auditVulnerability('ghost', [LODASH_HIGH], ['node_modules/ghost']) })
    expect(findings[0]).toMatchObject({ scope: 'runtime', version: undefined })
  })

  it('leaves a package that is only vulnerable through another one to the finding on that one', () => {
    const { findings, packages } = normalize({
      lodash: auditVulnerability('lodash', [LODASH_HIGH], ['node_modules/lodash']),
      wrapper: { name: 'wrapper', severity: 'high', via: ['lodash'], effects: [], nodes: ['node_modules/wrapper'] }
    })
    expect(packages).toBe(2)
    expect(findings.map((entry) => entry.package)).toEqual(['lodash'])
  })

  it('gives an advisory without a GitHub url an id of the registry', () => {
    const { findings } = normalize({ lodash: auditVulnerability('lodash', [{ ...LODASH_HIGH, url: undefined }], ['node_modules/lodash']) })
    expect(findings[0]).toMatchObject({ id: 'NPM-1106913', aliases: [] })
  })

  it('names the scanner failure, with its cause and without the machine', () => {
    const failure = JSON.stringify({
      message: 'request to https://registry.npmjs.org/-/npm/v1/security/audits/quick failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org',
      error: { code: 'ENOTFOUND', summary: '' }
    })
    expect(() => normalizeNpmAudit({ output: failure, lock: monorepoLock, lockRoot: '.', policy: defaultPolicy() })).toThrow(/npm audit failed \(ENOTFOUND\): .*ENOTFOUND registry\.npmjs\.org/)
    try {
      normalizeNpmAudit({ output: failure, lock: monorepoLock, lockRoot: '.', policy: defaultPolicy() })
    } catch (error) {
      expect((error as { code: string }).code).toBe('scanner-failed')
    }
  })

  it.each([
    ['text that is not JSON', 'npm ERR! something'],
    ['an empty output', ''],
    ['a JSON array', '[]'],
    ['a report of another version', JSON.stringify({ auditReportVersion: 1, vulnerabilities: {} })],
    ['a report with no vulnerabilities field', JSON.stringify({ auditReportVersion: 2 })]
  ])('refuses %s', (_name, output) => {
    expect(() => normalizeNpmAudit({ output, lock: monorepoLock, lockRoot: '.', policy: defaultPolicy() })).toThrow(ScanInputError)
  })
})

describe('normalizeGovulncheck', () => {
  const policy = defaultPolicy()
  const requiredOfCalled = { osv: 'GO-2021-0113', fixed_version: 'v0.3.7', trace: [{ module: 'golang.org/x/text', version: 'v0.3.5' }] }
  const stream = govulncheckStream({ osvs: [TEXT_OSV, importedOsv, requiredOsv], findings: [requiredFinding, requiredOfCalled, importedFinding, calledFinding, importedFinding, requiredOfCalled] })

  it('reads the highest level of each vulnerability and module', () => {
    const findings = normalizeGovulncheck({ output: stream, location: 'services/api', policy, expectedVersion: 'v1.10.0' })
    expect(findings.map((entry) => [entry.id, entry.reachability]).sort()).toEqual([
      ['GO-2021-0113', 'called'],
      ['GO-2022-1059', 'imported'],
      ['GO-2026-5970', 'required']
    ])
    const called = findings.find((entry) => entry.id === 'GO-2021-0113')
    expect(called).toEqual({
      id: 'GO-2021-0113',
      aliases: ['CVE-2021-38561', 'GHSA-ppp9-7jff-5vj2'],
      ecosystem: 'go',
      package: 'golang.org/x/text',
      version: '0.3.5',
      fixed: '0.3.7',
      severity: 'unknown',
      summary: 'Out-of-bounds read in golang.org/x/text/language',
      url: 'https://pkg.go.dev/vuln/GO-2021-0113',
      scope: 'runtime',
      reachability: 'called',
      location: 'services/api'
    })
  })

  it('takes a module under a documentation directory as documentation', () => {
    const findings = normalizeGovulncheck({ output: stream, location: 'docs/tools', policy: defaultPolicy({ documentation: ['docs'] }) })
    expect(new Set(findings.map((entry) => entry.scope))).toEqual(new Set(['documentation']))
  })

  it('finds nothing in a clean scan', () => {
    expect(normalizeGovulncheck({ output: govulncheckStream(), location: '.', policy })).toEqual([])
  })

  it('refuses another scanner version than the pinned one', () => {
    expect(() => normalizeGovulncheck({ output: govulncheckStream({ version: 'v1.9.0' }), location: '.', policy, expectedVersion: 'v1.10.0' })).toThrow(
      'govulncheck v1.10.0 is required, but v1.9.0 ran'
    )
  })

  it.each([
    ['no output', ''],
    ['output with no configuration message', '{"progress": {"message": "x"}}'],
    ['another tool', '{"config": {"scanner_name": "other"}}'],
    ['a truncated stream', govulncheckStream().slice(0, -5)]
  ])('refuses %s', (_name, output) => {
    expect(() => normalizeGovulncheck({ output, location: '.', policy })).toThrow(ScanInputError)
  })
})

describe('evaluatePolicy', () => {
  const evaluate = (findings: Finding[], policy = defaultPolicy(), now = NOW) => evaluatePolicy(findings, policy, now)

  it.each<[string, Finding, string, string]>([
    ['a high runtime finding', finding({ severity: 'high' }), 'blocking', 'runtime-high'],
    ['a critical runtime finding', finding({ severity: 'critical' }), 'blocking', 'runtime-critical'],
    ['a moderate runtime finding', finding({ severity: 'moderate' }), 'reported', 'below-threshold'],
    ['a low runtime finding', finding({ severity: 'low' }), 'reported', 'below-threshold'],
    ['a critical development-only finding', finding({ severity: 'critical', scope: 'development' }), 'reported', 'development-only'],
    ['a critical documentation-only finding', finding({ severity: 'critical', scope: 'documentation' }), 'reported', 'documentation-only'],
    ['a runtime finding of unknown severity', finding({ severity: 'unknown' }), 'blocking', 'runtime-unknown'],
    ['a Go vulnerability the code calls', finding({ ecosystem: 'go', severity: 'unknown', reachability: 'called' }), 'blocking', 'runtime-unknown'],
    ['a Go vulnerability only imported', finding({ ecosystem: 'go', severity: 'unknown', reachability: 'imported' }), 'reported', 'not-called'],
    ['a Go vulnerability only required', finding({ ecosystem: 'go', severity: 'unknown', reachability: 'required' }), 'reported', 'not-called']
  ])('%s is %s (%s)', (_name, entry, disposition, why) => {
    const result = evaluate([entry])
    expect(result.findings[0]).toMatchObject({ disposition, why })
    expect(result.counts.blocking).toBe(disposition === 'blocking' ? 1 : 0)
  })

  it('blocks from the severity the policy names', () => {
    const moderate = finding({ severity: 'moderate' })
    expect(evaluate([moderate], defaultPolicy({ failOn: 'moderate' })).counts.blocking).toBe(1)
    expect(evaluate([finding({ severity: 'high' })], defaultPolicy({ failOn: 'critical' })).counts.blocking).toBe(0)
    expect(evaluate([finding({ severity: 'info' })], defaultPolicy({ failOn: 'low' })).counts.blocking).toBe(0)
  })

  describe('a review', () => {
    const review = (expires: string, advisory = 'GHSA-aaaa-bbbb-cccc') => defaultPolicy({ reviewed: [{ advisory, reason: 'no exposed path', expires }] })

    it('accepts a blocking finding up to its expiry date', () => {
      const result = evaluate([finding()], review('2026-12-20'))
      expect(result.findings[0]).toMatchObject({ disposition: 'reviewed', review: { reason: 'no exposed path', expires: '2026-12-20' } })
      expect(result.counts).toEqual({ total: 1, blocking: 0, reviewed: 1, reported: 0 })
      expect(result.reasons).toEqual([])
    })

    it('still accepts it on the day of its expiry', () => {
      expect(evaluate([finding()], review('2026-12-04')).counts.blocking).toBe(0)
    })

    it('blocks again the day after its expiry, and says why', () => {
      const result = evaluate([finding()], review('2026-12-03'))
      expect(result.findings[0]).toMatchObject({ disposition: 'blocking', reviewExpired: { expires: '2026-12-03' } })
      expect(result.reasons).toEqual(['the review of GHSA-aaaa-bbbb-cccc expired on 2026-12-03: high GHSA-aaaa-bbbb-cccc in left-pad@1.0.0 (.) blocks again'])
    })

    it('counts the expiry date in UTC', () => {
      expect(evaluate([finding()], review('2026-12-04'), new Date('2026-12-04T23:59:59Z')).counts.blocking).toBe(0)
      expect(evaluate([finding()], review('2026-12-04'), new Date('2026-12-05T00:00:00Z')).counts.blocking).toBe(1)
    })

    it('matches any alias of the finding', () => {
      const result = evaluate([finding({ id: 'GO-2021-0113', aliases: ['CVE-2021-38561'], ecosystem: 'go', reachability: 'called', severity: 'unknown' })], review('2027-01-01', 'CVE-2021-38561'))
      expect(result.findings[0].disposition).toBe('reviewed')
    })

    it('does not accept another advisory', () => {
      expect(evaluate([finding()], review('2027-01-01', 'GHSA-zzzz-zzzz-zzzz')).counts.blocking).toBe(1)
    })

    it('says so when a review matches nothing, expires soon, or has expired', () => {
      const policy = defaultPolicy({
        reviewed: [
          { advisory: 'GHSA-unused-0000-0000', reason: 'x', expires: '2027-06-01' },
          { advisory: 'GHSA-aaaa-bbbb-cccc', reason: 'x', expires: '2026-12-10' }
        ]
      })
      expect(evaluate([finding()], policy).notes).toEqual([
        'the review of GHSA-unused-0000-0000 matches no finding: remove it from security/dependencies.json',
        'the review of GHSA-aaaa-bbbb-cccc expires on 2026-12-10'
      ])
      expect(evaluatePolicy([finding()], policy, NOW, { complete: false }).notes).toEqual(['the review of GHSA-aaaa-bbbb-cccc expires on 2026-12-10'])
    })

    // FR-WORKFLOW-13 (#1526): the limit is stated to the fix, and a longer review is named without turning a project's scan red
    it('notes a review that runs past the stated limit, and still accepts the finding (#1526)', () => {
      expect(REVIEW_LIMIT_DAYS).toBe(90)
      expect(evaluate([finding()], review('2027-03-04')).notes).toEqual([])
      const result = evaluate([finding()], review('2027-03-05'))
      expect(result.counts).toMatchObject({ blocking: 0, reviewed: 1 })
      expect(result.notes).toEqual(['the review of GHSA-aaaa-bbbb-cccc runs until 2027-03-05, more than 90 days ahead: shorten it'])
    })

    it('notes a review that accepts an advisory with a fixed version, once per review (#1526)', () => {
      const result = evaluate([finding({ fixed: '1.1.0' }), finding({ fixed: '1.1.0', version: '0.9.0' })], review('2026-12-31'))
      expect(result.counts).toMatchObject({ blocking: 0, reviewed: 2 })
      expect(result.notes).toEqual(['the review of GHSA-aaaa-bbbb-cccc covers left-pad (fixed in 1.1.0): bump, unless the bump breaks the build and the reason says so'])
    })

    it('notes a review of an advisory npm has a fix for, when no fixed version is named (#1526)', () => {
      expect(evaluate([finding({ fixAvailable: true })], review('2026-12-31')).notes).toEqual([
        'the review of GHSA-aaaa-bbbb-cccc covers left-pad (npm has a fix): bump, unless the bump breaks the build and the reason says so'
      ])
    })

    it('names every package the review covers that can be fixed (#1526)', () => {
      const findings = [finding({ fixed: '1.1.0' }), finding({ package: 'right-pad', fixAvailable: true }), finding({ package: 'mid-pad' })]
      expect(evaluate(findings, review('2026-12-31')).notes).toEqual([
        'the review of GHSA-aaaa-bbbb-cccc covers left-pad (fixed in 1.1.0), right-pad (npm has a fix): bump, unless the bump breaks the build and the reason says so'
      ])
    })

    it('names the location of a package that can be fixed outside the root, so a partial bump says which lockfile (#1526)', () => {
      const findings = [finding({ fixed: '1.1.0' }), finding({ fixed: '1.1.0', location: 'web' })]
      expect(evaluate(findings, review('2026-12-31')).notes).toEqual([
        'the review of GHSA-aaaa-bbbb-cccc covers left-pad (fixed in 1.1.0), left-pad in web (fixed in 1.1.0): bump, unless the bump breaks the build and the reason says so'
      ])
    })

    it('keeps that note within the length the report accepts, however many packages (#1526)', () => {
      const findings = Array.from({ length: 12 }, (_value, index) => finding({ package: `${'p'.repeat(200)}-${index}`, fixAvailable: true }))
      const [note] = evaluate(findings, review('2026-12-31')).notes
      expect(note).toContain('and 9 more')
      expect(note.length).toBeLessThanOrEqual(1000)
      const [deep] = evaluate(
        findings.map((entry) => ({ ...entry, location: 'd'.repeat(300) })),
        review('2026-12-31')
      ).notes
      expect(deep).toContain('and 11 more')
      expect(deep.length).toBeLessThanOrEqual(1000)
    })

    it('says nothing of a fixed version where no review accepts anything (#1526)', () => {
      expect(evaluate([finding({ fixed: '1.1.0', scope: 'development' })], review('2026-12-31')).notes).toEqual([])
      expect(evaluate([finding({ fixed: '1.1.0' })], review('2026-12-03')).notes).toEqual(['the review of GHSA-aaaa-bbbb-cccc expired on 2026-12-03'])
    })
  })

  it('lists the blocking findings first, then by severity', () => {
    const result = evaluate([
      finding({ id: 'GHSA-1111-1111-1111', severity: 'moderate' }),
      finding({ id: 'GHSA-2222-2222-2222', severity: 'high' }),
      finding({ id: 'GHSA-3333-3333-3333', severity: 'critical', scope: 'development' }),
      finding({ id: 'GHSA-4444-4444-4444', severity: 'critical' })
    ])
    expect(result.findings.map((entry) => entry.id)).toEqual(['GHSA-4444-4444-4444', 'GHSA-2222-2222-2222', 'GHSA-3333-3333-3333', 'GHSA-1111-1111-1111'])
    expect(result.counts).toEqual({ total: 4, blocking: 2, reviewed: 0, reported: 2 })
  })
})

describe('buildReport', () => {
  const tools = { node: 'v22.15.0', npm: '11.21.3' }
  const build = (input: Partial<Parameters<typeof buildReport>[0]> = {}) => buildReport({ policy: defaultPolicy(), coverage: [], failures: [], findings: [], tools, now: NOW, ...input })

  it('passes when nothing blocks', () => {
    expect(build({ findings: [finding({ severity: 'moderate' })] })).toMatchObject({ schema: 1, status: 'reported-only', exitCode: 0, reasons: [] })
  })

  it('is blocked, exit 1, when a runtime finding is high', () => {
    const report = build({ findings: [finding()] })
    expect(report).toMatchObject({ status: 'blocked-policy', exitCode: 1 })
    expect(report.reasons).toHaveLength(1)
  })

  it('is a scanner input failure, exit 2, when part of the scan did not run, whatever else it found', () => {
    const clean = build({ failures: [{ code: 'scanner-failed', message: 'npm audit failed' }] })
    expect(clean).toMatchObject({ status: 'scanner-input-failure', exitCode: 2, reasons: ['scanner-failed: npm audit failed'] })
    const withFinding = build({ failures: [{ code: 'missing-lockfile', message: 'no lockfile' }], findings: [finding()] })
    expect(withFinding).toMatchObject({ status: 'scanner-input-failure', exitCode: 2, counts: { blocking: 1 } })
    expect(withFinding.reasons[0]).toBe('missing-lockfile: no lockfile')
  })

  it('carries the content the moltenterm report reads', () => {
    const report = build()
    expect(Object.keys(report)).toEqual(expect.arrayContaining(['schema', 'status', 'exitCode', 'coverage', 'findings', 'reasons']))
    expect(report.generatedAt).toBe('2026-12-04T10:00:00.000Z')
    expect(EXIT_CODES).toEqual({ 'reported-only': 0, 'blocked-policy': 1, 'scanner-input-failure': 2 })
  })

  describe('a finding of the report', () => {
    const only = (entry: Finding, policy = defaultPolicy()) => build({ findings: [entry], policy }).findings[0]

    it('is named as the reader of MoltenTerm names it: fixedVersion, title, surface, published, verdict', () => {
      const entry = only(
        finding({ fixed: '1.0.1', summary: 'Prototype pollution', published: '2021-10-06', url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', paths: ['node_modules/left-pad'] })
      )

      expect(entry).toEqual({
        ecosystem: 'npm',
        id: 'GHSA-aaaa-bbbb-cccc',
        package: 'left-pad',
        version: '1.0.0',
        fixedVersion: '1.0.1',
        severity: 'high',
        title: 'Prototype pollution',
        surface: 'shipped-runtime',
        published: '2021-10-06',
        verdict: 'blocked',
        disposition: 'blocking',
        why: 'runtime-high',
        scope: 'runtime',
        location: '.',
        aliases: [],
        url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
        paths: ['node_modules/left-pad']
      })
      expect(entry).not.toHaveProperty('fixed')
      expect(entry).not.toHaveProperty('summary')
    })

    it('leaves out what the scanner did not say, instead of an empty value', () => {
      const entry = only(finding({ version: undefined, summary: '' }))
      expect(Object.keys(entry)).not.toEqual(expect.arrayContaining(['version', 'fixedVersion', 'title', 'published', 'reachability', 'review']))
    })

    it.each([
      ['runtime', 'shipped-runtime'],
      ['development', 'developer-build-install'],
      ['documentation', 'docs-only']
    ])('reaches %s as the surface %s', (scope, surface) => {
      expect(only(finding({ scope })).surface).toBe(surface)
    })

    it('is blocked only when it blocks: a reviewed finding and a reported one are reported', () => {
      expect(only(finding())).toMatchObject({ verdict: 'blocked', disposition: 'blocking' })
      expect(only(finding({ severity: 'moderate' }))).toMatchObject({ verdict: 'reported', disposition: 'reported' })
      const reviewed = defaultPolicy({ reviewed: [{ advisory: 'GHSA-aaaa-bbbb-cccc', reason: 'no exposed path', expires: '2026-12-20' }] })
      expect(only(finding(), reviewed)).toMatchObject({ verdict: 'reported', disposition: 'reviewed', review: { expires: '2026-12-20' } })
      const expired = defaultPolicy({ reviewed: [{ advisory: 'GHSA-aaaa-bbbb-cccc', reason: 'no exposed path', expires: '2026-12-03' }] })
      expect(only(finding(), expired)).toMatchObject({ verdict: 'blocked', disposition: 'blocking', reviewExpired: { expires: '2026-12-03' } })
    })
  })
})

describe('the publication day of a Go advisory', () => {
  const published = (value: unknown) => {
    const stream = govulncheckStream({ osvs: [{ ...TEXT_OSV, published: value }], findings: [calledFinding] })
    return normalizeGovulncheck({ output: stream, location: '.', policy: defaultPolicy() })[0].published
  }

  it.each([
    ['an RFC 3339 moment', '2021-10-06T17:51:21Z', '2021-10-06'],
    ['a moment with fractions of a second', '2021-10-06T17:51:21.123456Z', '2021-10-06'],
    ['a moment with an offset, read in UTC', '2021-10-06T23:30:00-02:00', '2021-10-07'],
    ['a plain day', '2021-10-06', '2021-10-06']
  ])('is kept for %s', (_name, value, day) => {
    expect(published(value)).toBe(day)
  })

  it.each([
    ['text that is no date', 'yesterday'],
    ['a day that does not exist', '2021-02-31'],
    ['a moment with no time zone', '2021-10-06T17:51:21'],
    ['a number', 20211006],
    ['nothing', undefined]
  ])('is left out for %s', (_name, value) => {
    expect(published(value)).toBeUndefined()
  })
})
