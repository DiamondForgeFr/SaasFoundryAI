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
  missingVersion: (output: string) => { name: string; range: string } | undefined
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
})

describe('lifecycle npm lane against a local registry', () => {
  const PACKAGE = 'sf-lane-fixture'
  /** Listed as published while the PACKAGE version it needs is not there yet (#1644). */
  const DEPENDENT = 'sf-lane-dependent'
  let root: string
  let server: Server
  let registry: string
  let resetsLeft = 0
  let resets = 0
  let unpublishedReads = 0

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
      if (request.url === `/${PACKAGE}` || request.url === `/${DEPENDENT}`) {
        response.setHeader('content-type', 'application/json')
        // As registry.npmjs.org answers: npm then reuses the list for five minutes without asking again
        response.setHeader('cache-control', 'public, max-age=300')
        const versions = request.url === `/${DEPENDENT}` ? [release(DEPENDENT, '1.0.0', { [PACKAGE]: '^1.1.0' })] : [release(PACKAGE, '1.0.0')]
        if (request.url === `/${PACKAGE}` && unpublishedReads-- <= 0) versions.push(release(PACKAGE, '1.1.0'))
        response.end(JSON.stringify({ name: versions[0].name, 'dist-tags': { latest: '1.0.0' }, versions: Object.fromEntries(versions.map((entry) => [entry.version, entry])) }))
        return
      }
      if (request.url?.endsWith('.tgz')) {
        response.setHeader('content-type', 'application/octet-stream')
        response.end(bytes)
        return
      }
      response.statusCode = 404
      response.end('{}')
    })
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
    registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise((closed) => server.close(closed))
    rmSync(root, { recursive: true, force: true })
  })

  const project = (name: string): string => {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', private: true }))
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
})
