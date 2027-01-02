import { spawn } from 'node:child_process'
import { spawnSync } from '../../helpers/bounded-child'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

import { isNpmEnvironmentFailure, isTransientNpmNetworkError, NPM_ENVIRONMENT_FAILURE_MARKER, NPM_NETWORK_RETRY_ENV } from '../../../../tests/docker/lifecycle/npm-network'
import { ALL_SCENARIOS } from '../../../../tests/docker/scenarios'

// #1198 — `sf new` runs `npm install` inside the CLI, out of reach of the lane's npm settings:
// registry resets failed the lane and a stalled install held it until the 1800 s budget.
// The lifecycle image puts this wrapper first on PATH.
const REPO_ROOT = resolve(__dirname, '../../../..')
const LANE_DIR = resolve(REPO_ROOT, 'tests/docker/lifecycle/npm-lane')
const LAUNCHER = join(LANE_DIR, 'npm')
const lane = require(join(LANE_DIR, 'npm-lane.cjs')) as {
  LANE_NPM_ENV: Readonly<Record<string, string>>
  ENVIRONMENT_FAILURE_MARKER: string
  npmCommand: (args: readonly string[]) => string | undefined
  resolveRealNpm: (env: NodeJS.ProcessEnv, ownDir: string) => string | undefined
  laneEnvironment: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv
  DEFAULT_PUBLISH_ATTEMPTS: number
  DEFAULT_PUBLISH_PAUSE_MS: number
  missingVersion: (output: string) => { name: string; range: string; unserved?: boolean } | undefined
  projectRequest: (missing: { name: string; range: string }, args: readonly string[], cwd: string) => string | undefined
}

// Every test starts the lane wrapper, a Node process, and the fake or real npm behind it; the stall test may run it a
// few times with doubled budgets, and the registry tests run a real npm install. A loaded machine goes past the former 20 s of
// the unit project (#1205). The bound is a hang guard, not what the tests check.
const SPAWN_HEAVY_TIMEOUT_MS = 120_000
jest.setTimeout(SPAWN_HEAVY_TIMEOUT_MS)

interface Outcome {
  status: number | null
  stdout: string
  stderr: string
  durationMs: number
}

/** Async on purpose: the fake registry below answers from this same process. */
function runLane(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<Outcome> {
  const started = Date.now()
  return new Promise((done, fail) => {
    const child = spawn(LAUNCHER, [...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    child.once('error', fail)
    child.once('close', (status) => done({ status, stdout, stderr, durationMs: Date.now() - started }))
  })
}

/**
 * Waits for a killed process to be reaped. ESRCH: gone. EPERM: the pid now belongs to another user's process, so ours
 * is gone too. A loaded machine reaps late: the wait is wall-clock and wide (#1205), and only a live process fails it.
 */
async function expectGone(pid: number): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ESRCH' || code === 'EPERM') return
      throw error
    }
    await new Promise((wake) => setTimeout(wake, 50))
  }
  throw new Error(`Process ${pid} is still alive after the lane stopped its group.`)
}

describe('lifecycle npm lane wrapper', () => {
  let root: string
  let fakeNpm: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'sf-npm-lane-'))
    fakeNpm = join(root, 'fake-npm')
    // A stand-in for npm whose behaviour each test picks through FAKE_MODE.
    writeFileSync(
      fakeNpm,
      `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const { spawn } = require('node:child_process')
const mode = process.env.FAKE_MODE
appendFileSync(process.env.FAKE_CALLS, process.argv.slice(2).join(' ') + '\\n')
const calls = readFileSync(process.env.FAKE_CALLS, 'utf8').trim().split('\\n').length
if (mode === 'env') {
  console.log(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('npm_config_')))))
} else if (mode === 'stall') {
  const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' })
  writeFileSync(process.env.FAKE_PID, String(sleeper.pid))
  setInterval(() => {}, 1000)
} else if (mode === 'slow') {
  setTimeout(() => process.exit(0), 800)
} else if (mode === 'reset-once') {
  if (calls === 1) { console.error('npm error code ECONNRESET\\nnpm error network aborted'); process.exit(1) }
} else if (mode === 'eresolve') {
  console.error('npm error code ERESOLVE'); process.exit(1)
} else if (mode === 'etarget') {
  // What npm printed on 2026-12-30 (#1644), until the run that finds the version published.
  if (calls < Number(process.env.FAKE_PUBLISHED_AT || Infinity)) {
    console.error('npm error code ETARGET')
    console.error('npm error notarget No matching version found for ' + process.env.FAKE_SPEC + '.')
    console.error("npm error notarget In most cases you or one of your dependencies are requesting a package version that doesn't exist.")
    console.error('npm error A complete log of this run can be found in: /root/.npm/_logs/debug-0.log')
    process.exit(1)
  }
} else if (mode === 'e404') {
  // What npm printed on 2027-01-02 (#1675), after an ETARGET on the first run when FAKE_SPEC is set.
  if (calls === 1 && process.env.FAKE_SPEC) {
    console.error('npm error code ETARGET\\nnpm error notarget No matching version found for ' + process.env.FAKE_SPEC + '.')
    process.exit(1)
  }
  if (calls < Number(process.env.FAKE_PUBLISHED_AT || Infinity)) {
    console.error('npm error code E404')
    console.error('npm error 404 Not Found - GET ' + process.env.FAKE_URL + ' - Not found')
    console.error('npm error 404')
    console.error("npm error 404  The requested resource 'x@" + process.env.FAKE_URL + "' could not be found or you do not have permission to access it.")
    process.exit(1)
  }
}
`
    )
    chmodSync(fakeNpm, 0o755)
  })

  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const fakeEnv = (mode: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
    const calls = join(root, `calls-${mode}-${Date.now()}-${Math.random()}`)
    writeFileSync(calls, '')
    return { PATH: process.env.PATH, HOME: process.env.HOME, SF_LANE_REAL_NPM: fakeNpm, FAKE_MODE: mode, FAKE_CALLS: calls, FAKE_PID: join(root, `pid-${mode}`), ...extra }
  }
  const callCount = (env: NodeJS.ProcessEnv) => readFileSync(env.FAKE_CALLS!, 'utf8').trim().split('\n').filter(Boolean).length

  it('applies the same fetch settings as the lane, and npm-network.ts reports its marker', () => {
    expect(lane.LANE_NPM_ENV).toEqual(NPM_NETWORK_RETRY_ENV)
    expect(lane.ENVIRONMENT_FAILURE_MARKER).toBe(NPM_ENVIRONMENT_FAILURE_MARKER)
    expect(Number(lane.LANE_NPM_ENV.npm_config_fetch_retries)).toBeGreaterThan(2)
    // npm's default fetch-timeout is 300000: one dead socket held an attempt for five minutes
    expect(Number(lane.LANE_NPM_ENV.npm_config_fetch_timeout)).toBeLessThan(300_000)
  })

  it('is first on the lifecycle image PATH, after the tests are copied, and executable', () => {
    const dockerfile = readFileSync(resolve(REPO_ROOT, 'Dockerfile.test'), 'utf8')
    const copy = dockerfile.indexOf('COPY tests/docker/ /workspace/')
    const path = dockerfile.indexOf('ENV PATH="/workspace/lifecycle/npm-lane:${PATH}"')
    expect(copy).toBeGreaterThan(-1)
    expect(path).toBeGreaterThan(copy)
    expect(dockerfile).toContain('RUN chmod 0755 /workspace/lifecycle/npm-lane/npm')
    expect(statSync(LAUNCHER).mode & 0o111).not.toBe(0)
  })

  it('reads the npm command past leading options', () => {
    expect(lane.npmCommand(['install'])).toBe('install')
    expect(lane.npmCommand(['--silent', 'ci', '--ignore-scripts'])).toBe('ci')
    expect(lane.npmCommand(['run', 'build'])).toBe('run')
  })

  it('finds the real npm on PATH past its own directory', () => {
    const other = join(root, 'bin')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'npm'), '#!/bin/sh\n')
    chmodSync(join(other, 'npm'), 0o755)
    expect(lane.resolveRealNpm({ PATH: [LANE_DIR, other].join(delimiter) }, LANE_DIR)).toBe(join(other, 'npm'))
  })

  it('passes the lane settings to npm, and keeps a value the caller set', async () => {
    const env = fakeEnv('env', { npm_config_fetch_retries: '9' })
    const outcome = await runLane(['config', 'list'], env, root)
    expect(outcome.status).toBe(0)
    const seen = JSON.parse(outcome.stdout) as Record<string, string>
    expect(seen).toMatchObject({ ...NPM_NETWORK_RETRY_ENV, npm_config_fetch_retries: '9' })
  })

  // The stall the lane saw on 2026-11-08 was this postinstall downloading 183 MiB of browsers
  it.each(['scaffolds/overlays/monorepo/web/package.json', 'scaffolds/overlays/multirepo/web/package.json'])(
    'keeps the generated web postinstall in %s from installing browsers in the lane, and only in the lane',
    (manifest) => {
      const postinstall = (JSON.parse(readFileSync(resolve(REPO_ROOT, manifest), 'utf8')) as { scripts: Record<string, string> }).scripts.postinstall
      const bin = join(root, 'fake-npx-bin')
      mkdirSync(bin, { recursive: true })
      const calls = join(root, 'npx-calls')
      writeFileSync(join(bin, 'npx'), `#!/bin/sh\necho "$@" >> "${calls}"\n`)
      chmodSync(join(bin, 'npx'), 0o755)
      const base = { PATH: [bin, process.env.PATH].join(delimiter), CI: 'true', HUSKY: '0', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' }
      const project = mkdtempSync(join(root, 'web-'))

      writeFileSync(calls, '')
      expect(spawnSync('sh', ['-c', postinstall], { cwd: project, env: lane.laneEnvironment(base) }).status).toBe(0)
      expect(readFileSync(calls, 'utf8')).toBe('')

      // Without the lane, a CI install still installs them: the lane changes nothing generated projects do
      expect(spawnSync('sh', ['-c', postinstall], { cwd: project, env: base }).status).toBe(0)
      expect(readFileSync(calls, 'utf8')).toContain('playwright install --with-deps')
    }
  )

  it('stops a stalled install at its budget, with its whole process group, and names it an environment failure', async () => {
    // The budget must expire after the fake npm has started its sleeper, or there is no group to stop: 400 ms is
    // enough idle, not on a loaded machine where Node itself takes longer to start (#1205). A budget that fired
    // before the sleeper was up proves nothing, so the test doubles it and tries again until it did.
    let env: NodeJS.ProcessEnv | undefined
    for (let timeoutMs = 400; !env; timeoutMs *= 2) {
      if (timeoutMs > 30_000) throw new Error('The fake npm never started its sleeper before the budget expired.')
      const attempt = fakeEnv('stall', { SF_LANE_NPM_INSTALL_TIMEOUT_MS: String(timeoutMs), FAKE_PID: join(root, `pid-stall-${timeoutMs}`) })
      const outcome = await runLane(['install'], attempt, root)
      // The fake never exits by itself: a 124 can only come from the budget, so no wall-clock bound is needed.
      expect(outcome.status).toBe(124)
      expect(outcome.stderr).toContain(NPM_ENVIRONMENT_FAILURE_MARKER)
      expect(outcome.stderr).toContain('did not finish within')
      expect(isNpmEnvironmentFailure(outcome.stderr)).toBe(true)
      // Not retried: a stall runs npm once, whatever the attempt count.
      expect(callCount(attempt)).toBeLessThanOrEqual(1)
      if (existsSync(attempt.FAKE_PID!)) env = attempt
    }
    expect(callCount(env)).toBe(1)
    await expectGone(Number(readFileSync(env.FAKE_PID!, 'utf8')))
  })

  it('does not put a budget on commands other than install and ci', async () => {
    const env = fakeEnv('slow', { SF_LANE_NPM_INSTALL_TIMEOUT_MS: '100' })
    const outcome = await runLane(['run', 'build'], env, root)
    expect(outcome.status).toBe(0)
  })

  it('runs an install again after a transient network error', async () => {
    const env = fakeEnv('reset-once')
    const outcome = await runLane(['install'], env, root)
    expect(outcome.status).toBe(0)
    expect(callCount(env)).toBe(2)
    expect(outcome.stderr).toContain('running it again')
  })

  it('fails a product error at once, without running it again', async () => {
    const env = fakeEnv('eresolve')
    const outcome = await runLane(['ci'], env, root)
    expect(outcome.status).toBe(1)
    expect(callCount(env)).toBe(1)
    expect(isNpmEnvironmentFailure(outcome.stderr)).toBe(false)
  })

  // #1644 — npm lists a package as the latest before the ones it needs: three lifecycle checks failed on it on 2026-12-30
  describe('when npm has no version for a range', () => {
    const MISSING = { name: '@aws-sdk/core', range: '^3.982.5' }
    const SPEC = `${MISSING.name}@${MISSING.range}`
    const packageDir = (manifest: Record<string, unknown>, dir = mkdtempSync(join(root, 'project-'))): string => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
      return dir
    }
    const etarget = (extra: NodeJS.ProcessEnv = {}) => fakeEnv('etarget', { FAKE_SPEC: SPEC, SF_LANE_NPM_PUBLISH_PAUSE_MS: '10', ...extra })

    it('runs the install again after a pause when only a dependency asks for it', async () => {
      const env = etarget({ FAKE_PUBLISHED_AT: '3' })
      const outcome = await runLane(['install'], env, packageDir({ dependencies: { '@aws-sdk/client-s3': '3.1164.0' } }))
      expect({ status: outcome.status, stderr: outcome.stderr }).toEqual({ status: 0, stderr: expect.stringContaining(`found no version matching ${SPEC}`) })
      expect(callCount(env)).toBe(3)
    })

    it('gives up after its last attempt, and reports the package and the range as an environment failure', async () => {
      const env = etarget({ SF_LANE_NPM_PUBLISH_ATTEMPTS: '3' })
      const outcome = await runLane(['install'], env, packageDir({ dependencies: { '@aws-sdk/client-s3': '3.1164.0' } }))
      expect(outcome.status).toBe(1)
      expect(callCount(env)).toBe(3)
      // The CLI reports only the last lines of a failed command, so the verdict must be the last one
      const verdict = outcome.stderr.trimEnd().split('\n').at(-1)!
      expect(verdict).toContain(NPM_ENVIRONMENT_FAILURE_MARKER)
      expect(verdict).toContain(SPEC)
      expect(isNpmEnvironmentFailure(verdict)).toBe(true)
      // The lane's own retry must not start the pauses over
      expect(isTransientNpmNetworkError(outcome.stderr)).toBe(false)
    })

    it('fails at once, as a product failure, when the project itself asks for it', async () => {
      const env = etarget()
      const dir = packageDir({ dependencies: { [MISSING.name]: MISSING.range } })
      const outcome = await runLane(['install'], env, dir)
      expect(outcome.status).toBe(1)
      expect(callCount(env)).toBe(1)
      expect(outcome.stderr).toContain(`package.json asks for ${SPEC}, which npm does not have`)
      expect(isNpmEnvironmentFailure(outcome.stderr)).toBe(false)
      expect(isTransientNpmNetworkError(outcome.stderr)).toBe(false)
    })

    it.each<[string, Record<string, unknown>]>([
      ['devDependencies', { devDependencies: { [MISSING.name]: MISSING.range } }],
      ['optionalDependencies', { optionalDependencies: { [MISSING.name]: MISSING.range } }],
      ['peerDependencies', { peerDependencies: { [MISSING.name]: MISSING.range } }],
      ['overrides', { overrides: { [MISSING.name]: MISSING.range } }],
      ['a nested override', { overrides: { '@aws-sdk/client-s3@3': { [`${MISSING.name}@^3`]: MISSING.range } } }],
      ['an override of the package and its dependencies', { overrides: { [MISSING.name]: { '.': MISSING.range, tslib: '2.8.1' } } }],
      ['an alias', { dependencies: { core: `npm:${SPEC}` } }]
    ])('finds the range a package.json asks for in %s', (_, manifest) => {
      const dir = packageDir(manifest)
      expect(lane.projectRequest(MISSING, ['ci'], dir)).toBe(join(dir, 'package.json'))
    })

    it('finds the range in the whole workspace, in the --prefix directory and on the command line', () => {
      const monorepo = packageDir({ workspaces: ['apps/*'] })
      const web = packageDir({}, join(monorepo, 'apps', 'web'))
      const api = packageDir({ dependencies: { [MISSING.name]: MISSING.range } }, join(monorepo, 'apps', 'api'))
      for (const cwd of [monorepo, web]) expect(lane.projectRequest(MISSING, ['install'], cwd)).toBe(join(api, 'package.json'))

      const empty = packageDir({})
      const other = packageDir({ dependencies: { [MISSING.name]: MISSING.range } })
      for (const args of [
        ['install', '--prefix', other],
        ['install', `--prefix=${other}`]
      ])
        expect(lane.projectRequest(MISSING, args, empty)).toBe(join(other, 'package.json'))
      expect(lane.projectRequest(MISSING, ['install', SPEC], empty)).toBe(`npm install ${SPEC}`)
    })

    it('leaves to a dependency another range of a package the project asks for, and what node_modules declares', () => {
      const dir = packageDir({ workspaces: ['apps/*'], dependencies: { [MISSING.name]: '^3.900.0' } })
      packageDir({ name: 'client-s3', dependencies: { [MISSING.name]: MISSING.range } }, join(dir, 'node_modules', 'client-s3'))
      expect(lane.projectRequest(MISSING, ['install'], dir)).toBeUndefined()
    })

    it('reads the package and the range npm reports, colours included, and nothing from another error', () => {
      expect(lane.missingVersion(`npm error code ETARGET\nnpm error notarget No matching version found for ${SPEC}.\n`)).toEqual(MISSING)
      expect(lane.missingVersion('npm \x1b[31merror\x1b[39m \x1b[94mnotarget\x1b[39m No matching version found for tslib@>=2.0.0 <3.0.0.')).toEqual({ name: 'tslib', range: '>=2.0.0 <3.0.0' })
      expect(lane.missingVersion('npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/nope')).toBeUndefined()
    })

    it('waits longer than npm caches a version list, and well inside the budget of every scenario', () => {
      const waitedMs = (lane.DEFAULT_PUBLISH_ATTEMPTS - 1) * lane.DEFAULT_PUBLISH_PAUSE_MS
      expect(waitedMs).toBeGreaterThan(300_000)
      for (const scenario of ALL_SCENARIOS) expect(waitedMs).toBeLessThanOrEqual((scenario.timeoutSeconds * 1_000) / 4)
    })
  })

  // #1675 — npm lists a version before it serves its file: the previous-release check failed on it on 2027-01-02
  describe('when npm does not serve the file of a version', () => {
    const REGISTRY = 'https://registry.npmjs.org'
    const URL = `${REGISTRY}/watchpack/-/watchpack-2.9.3.tgz`
    const FILE = { name: 'watchpack', range: '2.9.3', unserved: true }
    const notFound = (address: string) => `npm error code E404\nnpm error 404 Not Found - GET ${address} - Not found\nnpm error 404\n`
    const projectWith = (manifest: Record<string, unknown>): string => {
      const dir = mkdtempSync(join(root, 'project-'))
      writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
      return dir
    }
    const e404 = (extra: NodeJS.ProcessEnv = {}) => fakeEnv('e404', { FAKE_URL: URL, SF_LANE_NPM_PUBLISH_PAUSE_MS: '10', ...extra })

    it('gives up after its last attempt, and reports the package and the version as an environment failure', async () => {
      const env = e404({ SF_LANE_NPM_PUBLISH_ATTEMPTS: '3' })
      const outcome = await runLane(['ci'], env, projectWith({ devDependencies: { webpack: '5.1.0' } }))
      expect(outcome.status).toBe(1)
      expect(callCount(env)).toBe(3)
      const verdict = outcome.stderr.trimEnd().split('\n').at(-1)!
      expect(verdict).toContain('watchpack@2.9.3')
      expect(isNpmEnvironmentFailure(verdict)).toBe(true)
      expect(isTransientNpmNetworkError(outcome.stderr)).toBe(false)
    })

    it('counts its attempts with those of a version npm did not list', async () => {
      const env = e404({ FAKE_SPEC: 'watchpack@^2.9.3', SF_LANE_NPM_PUBLISH_ATTEMPTS: '3' })
      const outcome = await runLane(['install'], env, projectWith({}))
      expect(outcome.status).toBe(1)
      expect(callCount(env)).toBe(3)
      expect(outcome.stderr).toContain('found no version matching watchpack@^2.9.3')
      expect(outcome.stderr).toContain('was refused the file of watchpack@2.9.3')
    })

    it('fails at once, as a product failure, when the project itself asks for that version', async () => {
      const env = e404()
      const outcome = await runLane(['install'], env, projectWith({ dependencies: { watchpack: '2.9.3' } }))
      expect(outcome.status).toBe(1)
      expect(callCount(env)).toBe(1)
      expect(outcome.stderr).toContain('package.json asks for watchpack@2.9.3, whose file npm does not serve')
      expect(isNpmEnvironmentFailure(outcome.stderr)).toBe(false)
    })

    it.each<[string, Record<string, unknown>]>([
      ['overrides', { overrides: { watchpack: '2.9.3' } }],
      ['an alias', { dependencies: { watch: 'npm:watchpack@2.9.3' } }],
      ['a file address', { dependencies: { watchpack: URL } }]
    ])('finds the version a package.json asks for in %s', (_, manifest) => {
      const dir = projectWith(manifest)
      expect(lane.projectRequest(FILE, ['ci'], dir)).toBe(join(dir, 'package.json'))
    })

    it('finds the version on the command line, and leaves to npm the one it chose for a range', () => {
      const dir = projectWith({ dependencies: { watchpack: '^2.9.0' } })
      for (const spec of ['watchpack@2.9.3', URL, `watchpack@${URL}`]) expect(lane.projectRequest(FILE, ['install', spec], dir)).toBe(`npm install ${spec}`)
      expect(lane.projectRequest(FILE, ['install', 'watchpack'], dir)).toBeUndefined()
    })

    it.each([
      ['a package', URL, 'watchpack', '2.9.3'],
      ['a scoped package', `${REGISTRY}/@babel/core/-/core-7.30.1.tgz`, '@babel/core', '7.30.1'],
      ['an encoded scope', `${REGISTRY}/%40babel%2fcore/-/core-7.30.1.tgz`, '@babel/core', '7.30.1'],
      ['a pre-release', `${REGISTRY}/@scope/a-2-b/-/a-2-b-1.0.0-rc.1.tgz`, '@scope/a-2-b', '1.0.0-rc.1'],
      ['a registry with a path', 'http://127.0.0.1:4873/repository/npm/@scope/name/-/name-1.0.0.tgz', '@scope/name', '1.0.0'],
      ['a registry with a path, no scope', 'http://127.0.0.1:4873/repository/npm/watchpack/-/watchpack-2.9.3.tgz', 'watchpack', '2.9.3']
    ])('reads the version of %s in the address npm reports', (_, address, name, range) => {
      expect(lane.missingVersion(notFound(address))).toEqual({ name, range, unserved: true })
      expect(lane.missingVersion(`npm \x1b[31merror\x1b[39m \x1b[94m404\x1b[39m Not Found - GET ${address} - Not found`)).toEqual({ name, range, unserved: true })
    })

    it.each([`${REGISTRY}/nope`, `${REGISTRY}/@scope%2fnope`, 'http://127.0.0.1:4873/repository/npm/nope', 'https://codeload.github.com/o/r/tar.gz/v1.0.0'])(
      'reads no version in the E404 of %s',
      (address) => {
        expect(lane.missingVersion(notFound(address))).toBeUndefined()
      }
    )
  })
})

describe('lifecycle npm lane against a local registry', () => {
  const PACKAGE = 'sf-lane-fixture'
  /** Listed as published while the PACKAGE version it needs is not there yet (#1644). */
  const DEPENDENT = 'sf-lane-dependent'
  const FILE = `/${PACKAGE}/-/${PACKAGE}-1.1.0.tgz`
  let root: string
  let server: Server
  let registry: string
  let resetsLeft = 0
  let resets = 0
  let unpublishedReads = 0
  /** How many more requests for the file of PACKAGE 1.1.0 are refused, though the version is listed (#1675). */
  let unservedReads = 0
  let requests: string[] = []

  beforeEach(() => {
    resetsLeft = 0
    unpublishedReads = 0
    unservedReads = 0
    requests = []
  })

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'sf-npm-lane-registry-'))
    mkdirSync(join(root, 'src', 'package'), { recursive: true })
    writeFileSync(join(root, 'src', 'package', 'package.json'), JSON.stringify({ name: PACKAGE, version: '1.0.0' }))
    const tarball = join(root, 'fixture.tgz')
    expect(spawnSync('tar', ['-czf', tarball, '-C', join(root, 'src'), 'package']).status).toBe(0)
    const bytes = readFileSync(tarball)
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
    // One archive serves every package: npm checks its integrity, not the name inside.
    const release = (name: string, version: string, dependencies = {}) => ({ name, version, dependencies, dist: { tarball: `${registry}/${name}/-/${name}-${version}.tgz`, integrity } })

    server = createServer((request, response) => {
      if (resetsLeft > 0) {
        resetsLeft--
        resets++
        request.socket.destroy()
        return
      }
      requests.push(request.url!)
      if (request.url === `/${PACKAGE}` || request.url === `/${DEPENDENT}`) {
        response.setHeader('content-type', 'application/json')
        // As registry.npmjs.org answers: npm then reuses the list for five minutes without asking again
        response.setHeader('cache-control', 'public, max-age=300')
        const versions = request.url === `/${DEPENDENT}` ? [release(DEPENDENT, '1.0.0', { [PACKAGE]: '^1.1.0' })] : [release(PACKAGE, '1.0.0')]
        if (request.url === `/${PACKAGE}` && unpublishedReads-- <= 0) versions.push(release(PACKAGE, '1.1.0'))
        response.end(JSON.stringify({ name: versions[0].name, 'dist-tags': { latest: '1.0.0' }, versions: Object.fromEntries(versions.map((entry) => [entry.version, entry])) }))
        return
      }
      if (request.url?.endsWith('.tgz') && !(request.url === FILE && unservedReads-- > 0)) {
        response.setHeader('content-type', 'application/octet-stream')
        response.end(bytes)
        return
      }
      response.statusCode = 404
      // A 404 that may be cached: npm must still ask for the file again
      response.setHeader('cache-control', 'public, max-age=300')
      response.end(JSON.stringify({ error: 'Not found' }))
    })
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
    registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise((closed) => server.close(closed))
    rmSync(root, { recursive: true, force: true })
  })

  const project = (name: string, dependencies: Record<string, string> = {}): string => {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', private: true, dependencies }))
    writeFileSync(join(dir, '.npmrc-empty'), '')
    return dir
  }
  const installEnv = (dir: string, extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
    PATH: [LANE_DIR, process.env.PATH].join(delimiter),
    HOME: process.env.HOME,
    npm_config_registry: `${registry}/`,
    npm_config_cache: join(dir, '.cache'),
    npm_config_userconfig: join(dir, '.npmrc-empty'),
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_loglevel: 'error',
    // Retry quickly: the count is under test here, not npm's back-off.
    npm_config_fetch_retry_mintimeout: '20',
    npm_config_fetch_retry_maxtimeout: '100',
    ...extra
  })

  it(
    'fails on the resets with npm alone, and the lane reads it as an environment failure',
    async () => {
      const dir = project('without-lane-retries')
      resetsLeft = 3
      resets = 0
      const outcome = await runLane(['install', PACKAGE], installEnv(dir, { npm_config_fetch_retries: '0', SF_LANE_NPM_INSTALL_ATTEMPTS: '1' }), dir)
      expect(outcome.status).not.toBe(0)
      expect(outcome.stderr).toMatch(/ECONNRESET|network/)
      expect(isNpmEnvironmentFailure(outcome.stderr)).toBe(true)
      expect(existsSync(join(dir, 'node_modules', PACKAGE, 'package.json'))).toBe(false)
    },
    SPAWN_HEAVY_TIMEOUT_MS
  )

  it(
    'installs through the same resets with the lane settings',
    async () => {
      const dir = project('with-lane-retries')
      resetsLeft = 3
      resets = 0
      const outcome = await runLane(['install', PACKAGE], installEnv(dir, {}), dir)
      expect({ status: outcome.status, stderr: outcome.stderr }).toEqual({ status: 0, stderr: expect.any(String) })
      expect(resets).toBe(3)
      expect(existsSync(join(dir, 'node_modules', PACKAGE, 'package.json'))).toBe(true)
    },
    SPAWN_HEAVY_TIMEOUT_MS
  )

  // #1644 — a second run alone is not enough: npm answers it from the version list it cached a moment before
  it(
    'installs a package whose dependency is published between two attempts',
    async () => {
      const dir = project('publishing')
      unpublishedReads = 1
      const outcome = await runLane(['install', DEPENDENT], installEnv(dir, { SF_LANE_NPM_PUBLISH_ATTEMPTS: '2', SF_LANE_NPM_PUBLISH_PAUSE_MS: '10' }), dir)
      expect({ status: outcome.status, stderr: outcome.stderr }).toEqual({ status: 0, stderr: expect.stringContaining(`found no version matching ${PACKAGE}@^1.1.0`) })
      expect(existsSync(join(dir, 'node_modules', PACKAGE, 'package.json'))).toBe(true)
    },
    SPAWN_HEAVY_TIMEOUT_MS
  )

  // #1675 — the version is listed, its file is not served yet
  describe('whose file of a listed version is not served yet', () => {
    const REFUSED = `was refused the file of ${PACKAGE}@1.1.0`
    const publishEnv = (dir: string, attempts: number) => installEnv(dir, { SF_LANE_NPM_PUBLISH_ATTEMPTS: String(attempts), SF_LANE_NPM_PUBLISH_PAUSE_MS: '10' })
    const fileReads = () => requests.filter((url) => url === FILE).length
    const installed = (dir: string) => existsSync(join(dir, 'node_modules', PACKAGE, 'package.json'))

    it.each([
      ['a dependency needs', { [DEPENDENT]: '1.0.0' }],
      ['npm chose for a range of the project', { [PACKAGE]: '^1.1.0' }]
    ])('installs a version %s once its file is served', async (title, dependencies) => {
      const dir = project(`serving-${title.split(' ')[0]}`, dependencies)
      unservedReads = 1
      const outcome = await runLane(['install'], publishEnv(dir, 2), dir)
      expect({ status: outcome.status, stderr: outcome.stderr }).toEqual({ status: 0, stderr: expect.stringContaining(REFUSED) })
      expect(fileReads()).toBe(2)
      expect(installed(dir)).toBe(true)
    })

    // The command of the failed run: `sf update` refreshes the lock, then runs `npm ci`
    it('installs from a lock that names the version once its file is served', async () => {
      const dir = project('serving-lock', { [DEPENDENT]: '1.0.0' })
      expect((await runLane(['install', '--package-lock-only'], publishEnv(dir, 1), dir)).status).toBe(0)
      unservedReads = 1
      const outcome = await runLane(['ci'], publishEnv(dir, 2), dir)
      expect({ status: outcome.status, stderr: outcome.stderr }).toEqual({ status: 0, stderr: expect.stringContaining(REFUSED) })
      expect(installed(dir)).toBe(true)
    })

    it('reports an environment failure when the file never comes', async () => {
      const dir = project('never-served', { [DEPENDENT]: '1.0.0' })
      unservedReads = Infinity
      const outcome = await runLane(['install'], publishEnv(dir, 3), dir)
      expect(outcome.status).toBe(1)
      expect(fileReads()).toBe(3)
      const verdict = outcome.stderr.trimEnd().split('\n').at(-1)!
      expect(verdict).toContain(REFUSED)
      expect(isNpmEnvironmentFailure(verdict)).toBe(true)
    })

    it.each([
      [3, 0],
      [2, 1]
    ])('waits for the version, then for its file, within one budget: %i attempts end with status %i', async (attempts, status) => {
      const dir = project(`both-${attempts}`, { [DEPENDENT]: '1.0.0' })
      unpublishedReads = 1
      unservedReads = 1
      const outcome = await runLane(['install'], publishEnv(dir, attempts), dir)
      expect({ status: outcome.status, stderr: outcome.stderr }).toEqual({ status, stderr: expect.stringContaining(REFUSED) })
      expect(outcome.stderr).toContain(`found no version matching ${PACKAGE}@^1.1.0`)
      expect(isNpmEnvironmentFailure(outcome.stderr)).toBe(status !== 0)
    })

    it.each([
      ['the version a package.json asks for', { [PACKAGE]: '1.1.0' }, FILE],
      ['an unknown package', { 'sf-lane-unknown': '^1.0.0' }, '/sf-lane-unknown']
    ])('fails at once, as a product failure, on %s', async (title, dependencies, url) => {
      const dir = project(`product-${title.split(' ')[0]}`, dependencies)
      unservedReads = Infinity
      const outcome = await runLane(['install'], publishEnv(dir, 3), dir)
      expect(outcome.status).toBe(1)
      expect(outcome.stderr).toContain('npm error code E404')
      expect(requests.filter((asked) => asked === url)).toHaveLength(1)
      expect(isNpmEnvironmentFailure(outcome.stderr)).toBe(false)
    })
  })
})
