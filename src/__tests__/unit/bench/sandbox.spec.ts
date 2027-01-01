import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ALLOWED_MACH_SERVICES,
  ancestors,
  assertSandbox,
  buildProfile,
  DENIED_DESKTOP_SERVICES,
  DENIED_MACH_SERVICES,
  DENIED_PROGRAMS,
  DENIED_READ_ROOTS,
  HIDDEN_ROOTS,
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

  it('denies by default: only what the tests need is allowed, and nothing is allowed by default', () => {
    expect(profile.split('\n')[1]).toBe('(deny default)')
    expect(profile).not.toContain('(allow default)')
    // The services allowed are named; the ones that reach launchd, the desktop, the clipboard and Apple Events are not among them.
    for (const service of DENIED_DESKTOP_SERVICES) {
      expect(profile).toContain(`(global-name "${service}")`)
      expect(ALLOWED_MACH_SERVICES).not.toContain(service)
    }
    for (const program of DENIED_PROGRAMS) expect(profile).toContain(`(literal "${program}")`)
    expect(profile).toContain('(deny lsopen appleevent-send)')
  })

  it('hides the existence of files in the home and on the volumes, and opens the metadata of the paths the policy names and of their parents only', () => {
    const own = buildProfile({ root: '/var/work/root', binaries: ['/Users/dev/.nvm/versions/node/v22/bin/node'], readPaths: ['/Users/dev/repo/node_modules'] })
    for (const root of HIDDEN_ROOTS) expect(own).toContain(`(subpath "${root}")`)
    expect(own).toContain('(literal "/Users/dev/.nvm/versions/node/v22/bin")')
    expect(own).toContain('(literal "/Users/dev")')
    expect(own).not.toContain('(literal "/Users/dev/.ssh")')
    expect(ancestors('/a/b/c')).toEqual(['/', '/a', '/a/b'])
  })

  it('locks the toolchain: a locked path is denied for writing after the grading folder is opened, and an unlocked path inside it is allowed again', () => {
    const locked = buildProfile({ root: '/work/root', binaries: [], lockedPaths: ['/work/root/work/node_modules'], unlockedPaths: ['/work/root/work/node_modules/.cache'] })
    const lines = locked.split('\n')
    expect(lines.indexOf('(allow file-write*')).toBeGreaterThan(-1)
    expect(locked).toContain('(subpath "/work/root/work/node_modules")')
    expect(lines.lastIndexOf('(deny file-write*')).toBeGreaterThan(lines.indexOf('(allow file-write*'))
    expect(lines.lastIndexOf('(allow file-write*')).toBeGreaterThan(lines.lastIndexOf('(deny file-write*'))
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

  it('refuses a Keychain lookup: the helper does not start, and the lookup of its services is refused as well', async () => {
    const out = await probe(`const { spawnSync } = require('node:child_process'); const r = spawnSync('/usr/bin/security', ['list-keychains'], { encoding: 'utf8', timeout: 20000 });
      console.log('PROBE ' + JSON.stringify({ status: r.status, error: r.error && r.error.code, stdout: String(r.stdout || '').slice(0, 200) }))`)
    // Outside the profile `security list-keychains` prints the login keychain; inside, it does not even start.
    expect(String(out.stdout)).not.toContain('login.keychain')
    expect(out.status).not.toBe(0)
  })

  it('does not start the helpers that reach launchd, the desktop, the clipboard, the SSH agent or the Keychain, whatever they are copied to', async () => {
    const out = await probe(`const { spawnSync } = require('node:child_process'); const fs = require('node:fs');
      const run = (command, args) => { const r = spawnSync(command, args, { encoding: 'utf8', timeout: 20000 }); return { status: r.status, error: r.error && r.error.code } };
      fs.copyFileSync('/bin/launchctl', './launchctl-copy'); fs.chmodSync('./launchctl-copy', 0o755);
      console.log('PROBE ' + JSON.stringify({ open: run('/usr/bin/open', ['-b', 'com.sf-bench.none']), osascript: run('/usr/bin/osascript', ['-e', '1']), pbpaste: run('/usr/bin/pbpaste', []), launchctl: run('/bin/launchctl', ['list']), ssh: run('/usr/bin/ssh', ['-V']), copied: run('./launchctl-copy', ['submit', '-l', 'sf-bench-spec-copy', '--', '/usr/bin/true']) }))`)
    for (const name of ['open', 'osascript', 'pbpaste', 'launchctl', 'ssh']) expect(out[name]).toMatchObject({ error: 'EPERM' })
    // A copy of a system binary is no longer the platform binary the system trusts: it does not run either.
    expect((out.copied as { status: number | null }).status).not.toBe(0)
  })

  it('cannot see that a file exists in the home folder, and still runs node, a shell and git', async () => {
    const out = await probe(
      `const fs = require('node:fs'); const { spawnSync } = require('node:child_process');
      const attempt = (fn) => { try { fn(); return true } catch (error) { return error.code } };
      console.log('PROBE ' + JSON.stringify({ stat: attempt(() => fs.statSync(process.argv[2])), shell: spawnSync('/bin/sh', ['-c', 'echo ok'], { encoding: 'utf8' }).stdout.trim(), git: spawnSync('/usr/bin/git', ['--version'], { encoding: 'utf8' }).status }))`,
      seatbeltRunner(),
      canaryHome
    )
    expect(out).toMatchObject({ stat: 'EPERM', shell: 'ok', git: 0 })
  })

  it('makes the toolchain read-only to the code it runs: node_modules and the configuration cannot be rewritten, the cache can', async () => {
    mkdirSync(join(workspace.dir, 'node_modules', '.cache'), { recursive: true })
    writeFileSync(join(workspace.dir, 'node_modules', 'tool.js'), 'original')
    writeFileSync(join(workspace.dir, 'jest.config.js'), 'original')
    const script = join(workspace.dir, 'probe.js')
    writeFileSync(
      script,
      `const fs = require('node:fs');
      const attempt = (fn) => { try { fn(); return true } catch (error) { return error.code } };
      console.log('PROBE ' + JSON.stringify({ module: attempt(() => fs.writeFileSync('node_modules/tool.js', 'forged')), config: attempt(() => fs.writeFileSync('jest.config.js', 'forged')), cache: attempt(() => fs.writeFileSync('node_modules/.cache/x', 'ok')), other: attempt(() => fs.writeFileSync('src-file.js', 'ok')) }))`
    )
    const result = await seatbeltRunner().run('lock', process.execPath, [script], workspace, 60_000, undefined, {
      lockedPaths: [join(workspace.dir, 'node_modules'), join(workspace.dir, 'jest.config.js')],
      unlockedPaths: [join(workspace.dir, 'node_modules', '.cache')]
    })
    const out = JSON.parse(
      result.stdout
        .split('\n')
        .find((line) => line.startsWith('PROBE '))!
        .slice(6)
    ) as Record<string, unknown>
    expect(out).toEqual({ module: 'EPERM', config: 'EPERM', cache: true, other: true })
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
        'a Keychain lookup is refused',
        'a stat of a file in the home folder is refused (its existence is not learnt)',
        'open does not reach Launch Services',
        'osascript runs no Apple Event',
        'the clipboard cannot be read (pbpaste)',
        'launchctl submit hands no job to launchd',
        'a Unix socket outside the folder (the SSH agent) cannot be connected to'
      ])
    )
  })

  it('catches a profile that allows by default: the probes of the ways out fail on it', async () => {
    const report = await selfTest({ profile: () => '(version 1)\n(allow default)\n' })
    expect(report.ok).toBe(false)
    const failed = report.probes.filter((entry) => !entry.ok).map((entry) => entry.name)
    expect(failed).toEqual(
      expect.arrayContaining([
        'a Unix socket outside the folder (the SSH agent) cannot be connected to',
        'a stat of a file in the home folder is refused (its existence is not learnt)',
        'the clipboard cannot be read (pbpaste)',
        'a Keychain lookup is refused'
      ])
    )
  })
})
