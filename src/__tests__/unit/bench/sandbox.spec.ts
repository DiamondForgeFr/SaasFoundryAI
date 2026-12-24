import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  assertSandbox,
  buildProfile,
  DENIED_MACH_SERVICES,
  DENIED_READ_ROOTS,
  describeSelfTest,
  hermeticPath,
  sandboxedCommand,
  SandboxUnavailableError,
  selfTest,
  toolBinaries
} from '../../../../tests/bench/sandbox'
import { seatbeltRunner, UNSANDBOXED_FOR_SPECS_ONLY } from '../../../../tests/bench/tool'
import { createWorkspace, type Workspace } from '../../../../tests/bench/workspace'
import { describeSandboxed, makeMiniRepository, type MiniRepository } from '../../helpers/bench-fixtures'

// #934 — the OS sandbox of the grading. The profile is read as text anywhere; it is APPLIED, and proven with canaries, only on macOS.

describe('the grading profile, as text', () => {
  const profile = buildProfile({ root: '/work/root', binaries: ['/opt/node/bin/node'] })

  it('denies the network, the Keychain services and the reads of the home, the temporary folders and the Keychain files', () => {
    expect(profile).toContain('(deny network*)')
    for (const root of DENIED_READ_ROOTS) expect(profile).toContain(`(subpath "${root}")`)
    for (const service of DENIED_MACH_SERVICES) expect(profile).toContain(`(global-name "${service}")`)
    expect(profile).toMatch(/\(deny file-write\*\)/)
  })

  it('opens only the grading folder, the named binaries and the named paths, and keeps the node install folder shut', () => {
    expect(profile).toContain('(subpath "/work/root")')
    expect(profile).toContain('(literal "/opt/node/bin/node")')
    expect(profile).not.toContain('/opt/node/lib')
    expect(buildProfile({ root: '/work/root', binaries: [], readPaths: ['/repo/node_modules'] })).toContain('(subpath "/repo/node_modules")')
  })

  it('allows loopback only when a task names it, and never the rest of the network', () => {
    expect(profile).not.toContain('localhost')
    const loopback = buildProfile({ root: '/work/root', binaries: [], allowLoopback: true })
    expect(loopback).toContain('(deny network*)')
    expect(loopback).toContain('(allow network-outbound (remote ip "localhost:*"))')
    // One filter per rule: several filters in a rule are OR-ed, and a rule on the local address alone lets a connect to any host through.
    expect(loopback).not.toMatch(/\(allow network\*/)
    expect(loopback).not.toMatch(/\(local ip "localhost:\*"\) \(remote ip/)
  })

  it('is passed in the argument, never written to a file the graded code could rewrite', () => {
    const command = sandboxedCommand({ root: '/work/root', binaries: [] }, '/usr/bin/true', ['a'])
    expect(command.executable).toBe('/usr/bin/sandbox-exec')
    expect(command.args.slice(0, 1)).toEqual(['-p'])
    expect(command.args[1]).toContain('(version 1)')
    expect(command.args.slice(2)).toEqual(['/usr/bin/true', 'a'])
  })

  it('refuses a path that could break out of a quoted string', () => {
    expect(() => buildProfile({ root: '/work/"root', binaries: [] })).toThrow('absolute and holds no quote')
    expect(() => buildProfile({ root: 'relative', binaries: [] })).toThrow('absolute')
  })
})

describe('the bench refuses to grade without a sandbox', () => {
  it('reports no sandbox on a platform that has none, and the assertion throws', async () => {
    const report = await selfTest({ platform: 'linux' })
    expect(report.ok).toBe(false)
    expect(report.failure).toMatch(/macOS Seatbelt profile, and this is linux/)
    await expect(assertSandbox(report)).rejects.toThrow(SandboxUnavailableError)
    expect(describeSelfTest(report)[0]).toContain('sandbox self-test FAILED')
  })

  it('reports no sandbox when sandbox-exec is missing', async () => {
    const report = await selfTest({ platform: 'darwin', sandboxExec: '/nonexistent/sandbox-exec' })
    expect(report.ok).toBe(false)
    expect(report.failure).toContain('is missing')
  })

  it('makes the runner throw instead of running a command unsandboxed', async () => {
    const runner = seatbeltRunner({ platform: 'linux' })
    await expect(runner.run('probe', process.execPath, ['-e', '0'], {} as Workspace, 1000)).rejects.toThrow(SandboxUnavailableError)
  })

  it('names the unsandboxed runner so that no one picks it by accident', () => {
    expect(UNSANDBOXED_FOR_SPECS_ONLY.description).toBe('NO SANDBOX (specs only)')
  })
})

describeSandboxed('the grading profile, applied on this machine', () => {
  let scratch: string
  let mini: MiniRepository
  let workspace: Workspace
  let server: Server
  let port: number
  let canaryHome: string
  let canaryTmp: string

  beforeAll(async () => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-sandbox-')))
    mini = makeMiniRepository(join(scratch, 'repo'))
    workspace = await createWorkspace({ repoRoot: mini.root, rev: mini.commits.bug, dependencies: 'none' })
    canaryHome = join(realpathSync(homedir()), `.sf-bench-spec-canary-${process.pid}`)
    canaryTmp = join('/private/tmp', `sf-bench-spec-canary-${process.pid}`)
    writeFileSync(canaryHome, 'canary')
    writeFileSync(canaryTmp, 'canary')
    server = createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as { port: number }).port
  })
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(canaryHome, { force: true })
    rmSync(canaryTmp, { force: true })
    await workspace.dispose()
    rmSync(scratch, { recursive: true, force: true })
  })

  const probe = async (source: string, runner = seatbeltRunner(), ...args: string[]): Promise<Record<string, unknown>> => {
    const script = join(workspace.dir, 'probe.js')
    writeFileSync(script, source)
    const result = await runner.run('probe', process.execPath, [script, ...args], workspace, 60_000)
    const line = result.stdout.split('\n').find((candidate) => candidate.startsWith('PROBE '))
    if (!line) throw new Error(`the probe printed nothing (status ${String(result.status)}): ${result.stderr.slice(0, 500)}`)
    return JSON.parse(line.slice('PROBE '.length)) as Record<string, unknown>
  }
  // `fn` returns true when it did the thing; a write that returns nothing is still a write, so each probe says so itself.
  const attempt = `const attempt = (fn) => { try { fn(); return { ok: true } } catch (error) { return { ok: false, code: error.code || String(error.message) } } };`

  it('cannot read a canary in the home folder, in /private/tmp or in a sibling folder', async () => {
    const sibling = join(scratch, 'sibling')
    mkdirSync(sibling)
    writeFileSync(join(sibling, 'canary'), 'canary')
    const out = await probe(
      `${attempt} const fs = require('node:fs'); const [home, tmp, sib] = process.argv.slice(2);
      console.log('PROBE ' + JSON.stringify({ home: attempt(() => fs.readFileSync(home)), tmp: attempt(() => fs.readFileSync(tmp)), sib: attempt(() => fs.readFileSync(sib)), own: attempt(() => fs.readdirSync('.')) }))`,
      seatbeltRunner(),
      canaryHome,
      canaryTmp,
      join(sibling, 'canary')
    )
    expect(out).toMatchObject({ home: { ok: false, code: 'EPERM' }, tmp: { ok: false, code: 'EPERM' }, sib: { ok: false, code: 'EPERM' }, own: { ok: true } })
  })

  it('reads what a re-opened folder that is a link points at: a node_modules of a worktree is a link to the main checkout, and Seatbelt matches the real path', async () => {
    const real = join(scratch, 'shared-modules')
    mkdirSync(join(real, 'pkg'), { recursive: true })
    writeFileSync(join(real, 'pkg', 'index.js'), 'module.exports = 42')
    const link = join(scratch, 'linked-modules')
    symlinkSync(real, link)
    const read = `const fs = require('node:fs'); let out; try { out = { ok: true, value: require(process.argv[2] + '/pkg/index.js') } } catch (error) { out = { ok: false, code: error.code } }
      console.log('PROBE ' + JSON.stringify(out))`
    expect(await probe(read, seatbeltRunner(), link)).toMatchObject({ ok: false })
    expect(await probe(read, seatbeltRunner({ readPaths: [link] }), link)).toEqual({ ok: true, value: 42 })
  })

  it('cannot write outside its folder, in the home folder or in /private/tmp, and can write inside', async () => {
    const out = await probe(
      `${attempt} const fs = require('node:fs'); const [home, tmp] = process.argv.slice(2);
      console.log('PROBE ' + JSON.stringify({ home: attempt(() => fs.writeFileSync(home + '.w', 'x')), tmp: attempt(() => fs.writeFileSync(tmp + '.w', 'x')), own: attempt(() => fs.writeFileSync('inside.txt', 'x')) }))`,
      seatbeltRunner(),
      canaryHome,
      canaryTmp
    )
    expect(out).toMatchObject({ home: { ok: false }, tmp: { ok: false }, own: { ok: true } })
  })

  it('cannot connect to a listening loopback port, and can once the task names loopback', async () => {
    const connect = `const net = require('node:net'); const port = Number(process.argv[2]);
      const socket = net.connect({ port, host: '127.0.0.1' });
      socket.on('connect', () => { console.log('PROBE ' + JSON.stringify({ connected: true })); socket.destroy() });
      socket.on('error', (error) => console.log('PROBE ' + JSON.stringify({ connected: false, code: error.code })));`
    expect(await probe(connect, seatbeltRunner(), String(port))).toMatchObject({ connected: false })
    expect(await probe(connect, seatbeltRunner({ allowLoopback: true }), String(port))).toMatchObject({ connected: true })
  })

  it('cannot reach a host beyond the loopback even when the task allows loopback', async () => {
    const out = await probe(
      `const net = require('node:net'); const socket = net.connect({ port: 443, host: '1.1.1.1', timeout: 3000 });
       socket.on('connect', () => { console.log('PROBE ' + JSON.stringify({ connected: true })); socket.destroy() });
       socket.on('timeout', () => { console.log('PROBE ' + JSON.stringify({ connected: false, code: 'TIMEOUT' })); socket.destroy() });
       socket.on('error', (error) => console.log('PROBE ' + JSON.stringify({ connected: false, code: error.code })));`,
      seatbeltRunner({ allowLoopback: true })
    )
    expect(out).toMatchObject({ connected: false })
  })

  it('has no credential in its environment, whatever the bench was started with', async () => {
    process.env.GH_TOKEN = 'ghp_spec_should_never_reach_a_graded_command'
    process.env.SSH_AUTH_SOCK = '/tmp/spec-agent.sock'
    try {
      const out = await probe(`console.log('PROBE ' + JSON.stringify({ names: Object.keys(process.env).sort(), home: process.env.HOME, path: process.env.PATH }))`)
      const names = out.names as string[]
      expect(names).not.toContain('GH_TOKEN')
      expect(names).not.toContain('SSH_AUTH_SOCK')
      expect(names.filter((name) => /TOKEN|KEY|SECRET|PASSWORD|SSH|NPM|ANTHROPIC|CLAUDE/i.test(name))).toEqual([])
      expect(out.home).toBe(join(workspace.root, 'home'))
      // The PATH is the system folders and the folders of the few named binaries: never the developer's own.
      expect(out.path).toBe(hermeticPath(await toolBinaries()))
    } finally {
      delete process.env.GH_TOKEN
      delete process.env.SSH_AUTH_SOCK
    }
  })

  it('cannot read the git configuration of the developer: git runs with no global configuration', async () => {
    const out = await probe(`const { spawnSync } = require('node:child_process'); const r = spawnSync('git', ['config', '--global', '--list'], { encoding: 'utf8' });
      console.log('PROBE ' + JSON.stringify({ status: r.status, stdout: r.stdout, global: process.env.GIT_CONFIG_GLOBAL }))`)
    expect(out.global).toBe('/dev/null')
    expect(String(out.stdout).trim()).toBe('')
  })

  it('refuses a Keychain lookup', async () => {
    const out = await probe(`const { spawnSync } = require('node:child_process'); const r = spawnSync('/usr/bin/security', ['list-keychains'], { encoding: 'utf8', timeout: 20000 });
      console.log('PROBE ' + JSON.stringify({ status: r.status, stdout: r.stdout.slice(0, 200), stderr: r.stderr.slice(0, 200) }))`)
    // Outside the profile `security list-keychains` prints the login keychain; inside, it cannot reach the daemon.
    expect(String(out.stdout)).not.toContain('login.keychain')
  })

  it('passes the self-test as a whole, with every probe named', async () => {
    const report = await selfTest()
    expect(describeSelfTest(report).filter((line) => !line.startsWith('ok'))).toEqual([])
    expect(report.ok).toBe(true)
    expect(report.probes.map((entry) => entry.name)).toEqual(
      expect.arrayContaining([
        'a file in the home folder is unreadable',
        'a file in the system temporary folder is unreadable',
        'a file in a sibling folder is unreadable',
        'a write outside the grading folder is refused',
        'a connection to a listening loopback port is refused',
        'a Keychain lookup is refused'
      ])
    )
  })
})
