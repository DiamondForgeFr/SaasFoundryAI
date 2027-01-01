import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, join, relative, resolve } from 'path'

import { spawnSync } from '../../helpers/bounded-child'
import { hermeticPath } from '../../helpers/hermetic-path'

const REPO_ROOT = resolve(__dirname, '../../../..')
const TESTS_ROOT = join(REPO_ROOT, 'src/__tests__')

// jest.gh-guard.js is plain CommonJS for the global setup, which Jest loads untransformed.
const guard = require(join(REPO_ROOT, 'jest.gh-guard.js')) as { takeRefusedGhCalls: () => string[]; assertNoRefusedGh: (spec: string) => void }

// #1556: specs that mocked `execSync` while the code called `execFileSync`, or that ran a shell script with no stand-in, started the
// real `gh` with the sign-in of whoever ran them. A `gh` that refuses every call now comes first on the PATH of every spec, and the
// test during which it was started fails. Each test here takes the calls it caused, so that the guard does not fail it.
describe('no spec reaches the real gh (#1556)', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sf-no-real-gh-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const REFUSED = 'gh: refused, a spec must not reach the real gh (#1556)'
  const calls = () => guard.takeRefusedGhCalls().map((call) => call.replace(/ \(in .*\)$/, ''))

  it('is checked after every test of every jest project', () => {
    const config = require(join(REPO_ROOT, 'jest.config.js')) as { globalSetup?: string; projects: { setupFilesAfterEnv?: string[] }[] }
    expect(config.globalSetup).toBe('<rootDir>/jest.global-setup.js')
    for (const project of config.projects) expect(project.setupFilesAfterEnv).toEqual(['<rootDir>/jest.setup.ts'])
    const setup = readFileSync(join(REPO_ROOT, 'jest.setup.ts'), 'utf8')
    expect(setup).toContain('afterEach(noRealGh)')
    expect(setup).toContain('afterAll(noRealGh)')
  })

  it.each<[string, () => NodeJS.ProcessEnv | undefined]>([
    ['no environment of its own', () => undefined],
    ['the environment of the spec', () => ({ ...process.env })],
    ['nothing but the PATH of the spec', () => ({ PATH: process.env.PATH })],
    ['nothing but the system directories', () => ({ PATH: hermeticPath('/usr/bin:/bin') })]
  ])('refuses and records the gh of a child given %s', (_, env) => {
    const child = spawnSync('gh', ['auth', 'status'], { env: env(), encoding: 'utf8' })
    expect(child.status).toBe(1)
    expect(child.stderr).toContain(REFUSED)
    expect(calls()).toEqual(['gh auth status'])
  })

  it('refuses the gh of a shell script, even one that hides the failure', () => {
    const child = spawnSync('/bin/bash', ['-c', 'gh pr list 2>/dev/null || true'], { env: { PATH: process.env.PATH }, encoding: 'utf8' })
    expect(child.status).toBe(0)
    expect(calls()).toEqual(['gh pr list'])
  })

  it('leaves a stand-in alone when the spec puts it first', () => {
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho "stand-in $*"\n')
    chmodSync(join(dir, 'gh'), 0o755)
    const child = spawnSync('gh', ['api', 'user'], { env: { PATH: `${dir}${delimiter}${process.env.PATH}` }, encoding: 'utf8' })
    expect(child.stdout).toBe('stand-in api user\n')
    expect(calls()).toEqual([])
  })

  it('names the spec, the call and the directory it ran in, once', () => {
    spawnSync('gh', ['api', 'graphql'], { cwd: dir, env: { ...process.env } })
    const check = () => guard.assertNoRefusedGh('src/__tests__/unit/some.spec.ts')
    expect(check).toThrow(/^src\/__tests__\/unit\/some\.spec\.ts would have run the real gh[^]*\n {2}- gh api graphql \(in .*sf-no-real-gh-/)
    expect(check).not.toThrow()
  })

  // A minimal PATH written by hand skips the refusing gh, and a Linux runner has the real one in /usr/bin.
  it('takes the system directories of a child through hermeticPath, never by hand', () => {
    const files = (folder: string): string[] =>
      readdirSync(folder).flatMap((entry) => {
        const path = join(folder, entry)
        if (statSync(path).isDirectory()) return entry === 'fixtures' ? [] : files(path)
        return entry.endsWith('.ts') ? [path] : []
      })
    const byHand = /\/usr\/bin(:|\$\{(path\.)?delimiter\})\/bin\b|'\/usr\/bin', ?'\/bin'\]\.join\(/
    const offenders = files(TESTS_ROOT).flatMap((path) =>
      readFileSync(path, 'utf8')
        .split('\n')
        .flatMap((line, index) => (byHand.test(line) && !line.includes('hermeticPath(') ? [`${relative(REPO_ROOT, path)}:${index + 1}`] : []))
    )
    expect(offenders).toEqual([])
  })
})
