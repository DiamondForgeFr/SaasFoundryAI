import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { spawnSync } from '../../helpers/bounded-child'
import { blockUntilFile, isAlive } from '../../helpers/machine-time'
import { factsScript, identifyScript } from '../../../ci/machine/probes'
import {
  classifyStderr,
  createSshRunner,
  decodeOutput,
  isSshAlias,
  KILL_GRACE_MS,
  REMOTE_LOCALE,
  remoteCommand,
  SSH_ALIAS_RULE,
  SSH_ENV_KEYS,
  SSH_FIXED_OPTIONS,
  sshArgs,
  sshEnv,
  STREAM_OUTPUT_CAP,
  type SpawnFunction
} from '../../../ci/machine/remote'
import { planSampling } from '../../../ci/machine/sampling'
import { NONCE } from './fake-machine'

/**
 * The transport: one `ssh` process per session, started without a shell, with fixed options, towards an alias that is checked and placed after `--`.
 * No spec starts `ssh`: a fake `spawn` records what it was given and replays the streams of a process.
 */

interface FakeChild extends EventEmitter {
  stdout: EventEmitter
  stderr: EventEmitter
  kill: jest.Mock
}

function fakeSpawn(script?: (child: FakeChild) => void, behaviour: { closeOnKill?: boolean } = {}) {
  const calls: Array<{ file: string; args: readonly string[]; options: Parameters<SpawnFunction>[2] }> = []
  const children: FakeChild[] = []
  const spawn: SpawnFunction = (file, args, options) => {
    const child = new EventEmitter() as FakeChild
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = jest.fn(() => {
      // a process that was killed exits, and its pipes close with it, unless a descendant (a ControlMaster, a ProxyCommand) still holds them
      if (behaviour.closeOnKill !== false) setImmediate(() => child.emit('close', null))
      else setImmediate(() => child.emit('exit', null, 'SIGKILL'))
      return true
    })
    calls.push({ file, args, options })
    children.push(child)
    if (script !== undefined) setImmediate(() => script(child))
    return child as unknown as ChildProcess
  }
  return { spawn, calls, children }
}

const nonce = NONCE
// the specs that run a real process (a shell, ssh -G) are for systems that have one
const posixOnly = process.platform === 'win32' ? it.skip : it
const plan = (() => {
  const result = planSampling(1, 30)
  if (!result.ok) throw new Error('the plan of the specs does not hold')
  return result.plan
})()

describe('the SSH alias', () => {
  it.each(['vps-demo', 'deploy@vps.example.com', 'host_1', 'a', 'Host.Example-2', '203.0.113.9', 'x'.repeat(253)])('accepts %s', (alias) => {
    expect(isSshAlias(alias)).toBe(true)
  })

  it.each([
    ['an option', '-oProxyCommand=touch'],
    ['an option that reads a file', '-F/etc/hosts'],
    ['a dash alone', '-'],
    ['a leading space', ' host'],
    ['a space inside', 'host name'],
    ['a trailing newline', 'host\n'],
    ['a newline inside', 'host\nProxyCommand'],
    ['a semicolon', 'host;id'],
    ['a substitution', 'host$(id)'],
    ['a backtick', 'host`id`'],
    ['an equals sign', 'a=b'],
    ['a pipe', 'host|id'],
    ['an ampersand', 'host&id'],
    ['a single quote', "host'"],
    ['a double quote', 'host"'],
    ['a slash', 'host/path'],
    ['a backslash', 'host\\x'],
    ['a colon (an IPv6 literal is reached through an alias)', '::1'],
    ['brackets', '[::1]'],
    ['a non-ASCII letter', 'h\u00f4te'],
    ['a right-to-left override', 'host\u202e'],
    ['a NUL', 'host\u0000'],
    ['an empty string', ''],
    ['254 characters', 'x'.repeat(254)]
  ])('refuses %s', (_name, alias) => {
    expect(isSshAlias(alias)).toBe(false)
  })

  it('refuses what is not a string', () => {
    for (const value of [undefined, null, 42, {}, [], ['host']]) expect(isSshAlias(value)).toBe(false)
  })

  it('states its rule without the alias', () => {
    expect(SSH_ALIAS_RULE).toMatch(/starts with a letter or a digit/)
  })
})

describe('the arguments of ssh', () => {
  it('puts the fixed options first, then "--", then the alias, then the one command', () => {
    const script = identifyScript(nonce)
    const args = sshArgs('vps-demo', script)
    expect(args.slice(0, SSH_FIXED_OPTIONS.length)).toEqual([...SSH_FIXED_OPTIONS])
    expect(args.slice(SSH_FIXED_OPTIONS.length)).toEqual(['--', 'vps-demo', remoteCommand(script)])
  })

  it('never reads the alias as an option: it comes after "--", and one that starts with a dash is refused', () => {
    expect(sshArgs('vps-demo', identifyScript(nonce)).indexOf('--')).toBeLessThan(sshArgs('vps-demo', identifyScript(nonce)).indexOf('vps-demo'))
    expect(() => sshArgs('-oProxyCommand=touch', identifyScript(nonce))).toThrow(/SSH alias does not hold/)
  })

  it('asks for no password, forwards nothing, runs no local command, and uses no terminal', () => {
    const options = SSH_FIXED_OPTIONS.join(' ')
    expect(options).toContain('-T')
    expect(options).toContain('BatchMode=yes')
    expect(options).toContain('ForwardAgent=no')
    expect(options).toContain('ForwardX11=no')
    expect(options).toContain('ClearAllForwardings=yes')
    expect(options).toContain('PermitLocalCommand=no')
    expect(options).toMatch(/ConnectTimeout=\d+/)
    expect(options).toMatch(/ServerAliveInterval=\d+/)
    expect(options).not.toMatch(/StrictHostKeyChecking=(no|accept-new)|UserKnownHostsFile|-A\b|-X\b|-L\b|-R\b|-D\b|-t\b/)
  })

  it('says, whatever the configuration of the developer says, that an unknown or changed host key ends the session and is never learned', () => {
    expect(SSH_FIXED_OPTIONS).toContain('StrictHostKeyChecking=yes')
    expect(SSH_FIXED_OPTIONS).toContain('UpdateHostKeys=no')
  })

  it('shares no connection with another session, and leaves no socket behind', () => {
    expect(SSH_FIXED_OPTIONS).toContain('ControlMaster=no')
    expect(SSH_FIXED_OPTIONS).toContain('ControlPath=none')
  })

  // The promise of the analysis (a host key is never accepted on its own) must not depend on the file of the developer: `Host * / StrictHostKeyChecking
  // no` or `UpdateHostKeys yes` or `ControlMaster auto` in `~/.ssh/config` would otherwise win over the defaults. `ssh -G` prints the options a
  // connection would use after reading a configuration, and opens none: it is run here on an invented alias of a documentation address, with a
  // configuration written for the spec that asks for everything the options above forbid.
  const sshAvailable = process.platform !== 'win32' && spawnSync('ssh', ['-V']).error === undefined
  const withSsh = sshAvailable ? it : it.skip
  withSsh('overrides a configuration that accepts any host key, learns new ones and shares a connection', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sf-ssh-'))
    try {
      const configuration = join(directory, 'config')
      writeFileSync(
        configuration,
        ['Host lent.example', '  HostName 192.0.2.10', '  StrictHostKeyChecking no', '  UpdateHostKeys yes', '  SendEnv LANG LC_*', '  ControlMaster auto', '  ControlPath /tmp/sf-spec-%C', ''].join(
          '\n'
        )
      )
      const printed = spawnSync('ssh', ['-G', '-F', configuration, ...SSH_FIXED_OPTIONS, '--', 'lent.example'], { encoding: 'utf8' })
      expect(printed.status).toBe(0)
      const effective = new Map(
        printed.stdout
          .split('\n')
          .map((line) => line.split(' '))
          .map(([key, ...value]) => [key, value.join(' ')] as const)
      )
      expect(effective.get('stricthostkeychecking')).toBe('true')
      expect(effective.get('updatehostkeys')).toBe('false')
      expect(effective.get('controlmaster')).toBe('false')
      expect(effective.has('controlpath')).toBe(false)
      expect(effective.get('batchmode')).toBe('yes')
      expect(effective.get('forwardagent')).toBe('no')
      // what the configuration sends is not stopped here, and does not need to be: the script fixes its own locale (`REMOTE_LOCALE`)
      expect(printed.stdout).toContain('sendenv LC_*')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('wraps the script for /bin/sh, so that the login shell of the account does not read it', () => {
    expect(remoteCommand('nproc')).toBe("exec env LC_ALL=C LANG=C S_TIME_FORMAT=ISO /bin/sh -c 'nproc'")
    expect(() => remoteCommand("nproc'; rm -rf /; '")).toThrow(/single quote/)
  })

  it('fixes the locale of the script itself, so that no decimal comma, 12-hour clock or localised date reaches a parser', () => {
    expect([...REMOTE_LOCALE]).toEqual(['LC_ALL=C', 'LANG=C', 'S_TIME_FORMAT=ISO'])
    expect(remoteCommand('nproc').startsWith(`exec env ${REMOTE_LOCALE.join(' ')} /bin/sh -c '`)).toBe(true)
  })

  // The command is read by the login shell of the account (any POSIX shell, here /bin/sh), which `exec`s `env`, which sets the locale for the script
  // whatever the environment of the session was: a configuration that sends `LANG` or `LC_*` (`SendEnv`, accepted by `AcceptEnv` on most distributions)
  // changes nothing. On a machine that has French installed, `sysctl -n vm.loadavg` prints `{ 8,17 8,86 9,47 }`, `ps` prints `0,0`, and `sar` changes its
  // date and its clock: with the locale forced, none of that reaches a parser.
  posixOnly('runs the script under the C locale even when the session carries a French one', () => {
    const { stdout, status } = spawnSync('/bin/sh', ['-c', remoteCommand('echo "$LC_ALL:$LANG:$S_TIME_FORMAT"')], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, LC_ALL: 'fr_FR.UTF-8', LANG: 'fr_FR.UTF-8', LC_NUMERIC: 'fr_FR.UTF-8' }
    })
    expect(status).toBe(0)
    expect(stdout.trim()).toBe('C:C:ISO')
  })

  it('refuses a script that is not made of the read-only commands, before anything is started', () => {
    expect(() => sshArgs('vps-demo', 'rm -rf /')).toThrow(/not made of the read-only commands/)
    expect(() => sshArgs('vps-demo', `${identifyScript(nonce)}; touch /tmp/x`)).toThrow(/read-only/)
  })

  it('accepts the scripts the catalogue builds', () => {
    expect(() => sshArgs('vps-demo', factsScript('linux', nonce, plan))).not.toThrow()
    expect(() => sshArgs('vps-demo', factsScript('macos', nonce, plan))).not.toThrow()
  })
})

describe('the environment of ssh', () => {
  it('carries only what ssh needs to find its configuration and its agent', () => {
    const env = sshEnv({
      PATH: '/usr/bin',
      HOME: '/home/example',
      USER: 'example',
      SSH_AUTH_SOCK: '/run/agent.sock',
      GITHUB_TOKEN: 'ghp_not_a_real_token',
      SF_PROJECTS_TOKEN: 'not-a-real-token',
      AWS_SECRET_ACCESS_KEY: 'not-a-real-key',
      NPM_TOKEN: 'not-a-real-token',
      SSH_ASKPASS: '/tmp/askpass'
    })
    expect(Object.keys(env).sort()).toEqual(['HOME', 'PATH', 'SSH_AUTH_SOCK', 'USER'])
    expect(JSON.stringify(env)).not.toMatch(/token|secret|askpass/i)
  })

  it("lists its keys, none of which is a credential of the developer's session", () => {
    expect([...SSH_ENV_KEYS]).toEqual(['PATH', 'HOME', 'USER', 'LOGNAME', 'SSH_AUTH_SOCK', 'TMPDIR'])
  })

  it("does not carry the developer's locale: ssh forwards LANG and LC_* to the machine when its configuration says so", () => {
    const env = sshEnv({ PATH: '/usr/bin', HOME: '/home/example', LANG: 'fr_FR.UTF-8', LC_ALL: 'fr_FR.UTF-8', LC_NUMERIC: 'fr_FR.UTF-8', LC_TIME: 'fr_FR.UTF-8' })
    expect(Object.keys(env).sort()).toEqual(['HOME', 'PATH'])
  })
})

describe('what a session writes', () => {
  it('decodes bytes that are not UTF-8 into the replacement character instead of failing', () => {
    expect(decodeOutput(Buffer.from('6f6bff6f6b', 'hex'))).toBe('ok\ufffdok')
    expect(decodeOutput(Buffer.from('c328', 'hex'))).toBe('\ufffd(')
  })

  it.each([
    ['Permission denied (publickey).', 'auth'],
    ['Too many authentication failures', 'auth'],
    ['Host key verification failed.', 'host-key'],
    ['@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@', 'host-key'],
    ['ssh: Could not resolve hostname vps-demo: Name or service not known', 'resolve'],
    ['ssh: connect to host vps-demo port 22: Connection refused', 'connect'],
    ['ssh: connect to host vps-demo port 22: Operation timed out', 'connect'],
    ['ssh: connect to host vps-demo port 22: No route to host', 'connect'],
    ["'exec' is not recognized as an internal or external command", 'not-posix'],
    ['something nobody expected', 'other'],
    ['', 'other']
  ] as const)('reads %j as %s', (text, failure) => {
    expect(classifyStderr(text)).toBe(failure)
  })
})

describe('the runner over ssh', () => {
  it('refuses an alias that does not hold when it is built, before anything is started', () => {
    const { spawn, calls } = fakeSpawn()
    expect(() => createSshRunner('-oProxyCommand=touch', { spawn })).toThrow(/SSH alias does not hold/)
    expect(calls).toHaveLength(0)
  })

  it('starts ssh with no shell, no input, the fixed arguments and the closed environment', async () => {
    const { spawn, calls } = fakeSpawn((child) => {
      child.stdout.emit('data', Buffer.from('answer\n'))
      child.emit('close', 0)
    })
    const runner = createSshRunner('vps-demo', { spawn, env: { PATH: '/usr/bin', HOME: '/home/example', GITHUB_TOKEN: 'ghp_not_a_real_token' } })
    const script = identifyScript(nonce)
    const result = await runner.run(script, { timeoutMs: 5000 })
    expect(calls).toHaveLength(1)
    expect(calls[0].file).toBe('ssh')
    expect(calls[0].args).toEqual(sshArgs('vps-demo', script))
    expect(calls[0].options.shell).toBe(false)
    expect(calls[0].options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
    expect(calls[0].options.env).toEqual({ PATH: '/usr/bin', HOME: '/home/example' })
    expect(result).toEqual({ stdout: 'answer\n', exitCode: 0, timedOut: false, truncated: false, failure: null })
  })

  it('rejects a script that is not read-only without starting anything', async () => {
    const { spawn, calls } = fakeSpawn()
    const runner = createSshRunner('vps-demo', { spawn })
    await expect(runner.run('rm -rf /', { timeoutMs: 5000 })).rejects.toThrow(/read-only/)
    expect(calls).toHaveLength(0)
  })

  it('names why ssh failed, from its error stream, and never returns the text of that stream', async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stderr.emit('data', Buffer.from('deploy@vps-demo: Permission denied (publickey).\n'))
      child.emit('close', 255)
    })
    const result = await createSshRunner('vps-demo', { spawn }).run(identifyScript(nonce), { timeoutMs: 5000 })
    expect(result.failure).toBe('auth')
    expect(result.exitCode).toBe(255)
    expect(JSON.stringify(result)).not.toContain('deploy@')
  })

  it('keeps what a session wrote before it was cut at the time limit, and says it was cut', async () => {
    const { spawn, children } = fakeSpawn((child) => child.stdout.emit('data', Buffer.from('partial\n')))
    const result = await createSshRunner('vps-demo', { spawn }).run(identifyScript(nonce), { timeoutMs: 20 })
    expect(result).toEqual({ stdout: 'partial\n', exitCode: null, timedOut: true, truncated: false, failure: null })
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('ends a session that writes more than the stream cap, keeps what came before the cap and says so', async () => {
    const { spawn, children } = fakeSpawn((child) => {
      child.stdout.emit('data', Buffer.alloc(200 * 1024, 'a'))
      child.stdout.emit('data', Buffer.alloc(200 * 1024, 'b'))
      child.stdout.emit('data', Buffer.alloc(200 * 1024, 'c'))
    })
    const result = await createSshRunner('vps-demo', { spawn }).run(identifyScript(nonce), { timeoutMs: 5000 })
    expect(result.truncated).toBe(true)
    expect(result.stdout.length).toBe(STREAM_OUTPUT_CAP)
    expect(result.stdout).not.toContain('c')
    expect(children[0].kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('survives a stream of ten megabytes without holding it', async () => {
    const { spawn } = fakeSpawn((child) => {
      for (let index = 0; index < 160; index += 1) child.stdout.emit('data', Buffer.alloc(64 * 1024, 'x'))
    })
    const result = await createSshRunner('vps-demo', { spawn }).run(identifyScript(nonce), { timeoutMs: 5000 })
    expect(result.truncated).toBe(true)
    expect(result.stdout.length).toBe(STREAM_OUTPUT_CAP)
  })

  it('decodes bytes that are not text and does not throw', async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout.emit('data', Buffer.from('6f6bff00fe6f6b', 'hex'))
      child.emit('close', 0)
    })
    const result = await createSshRunner('vps-demo', { spawn }).run(identifyScript(nonce), { timeoutMs: 5000 })
    expect(result.stdout).toBe('ok\ufffd\u0000\ufffdok')
  })

  it('reports a missing ssh, and a process that cannot start, as a result', async () => {
    const { spawn } = fakeSpawn((child) => child.emit('error', new Error('spawn ssh ENOENT')))
    const result = await createSshRunner('vps-demo', { spawn }).run(identifyScript(nonce), { timeoutMs: 5000 })
    expect(result).toEqual({ stdout: '', exitCode: null, timedOut: false, truncated: false, failure: 'ssh-missing' })
  })

  it('classifies a failure from the first 4 KiB of an error stream that is much longer', async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stderr.emit('data', Buffer.from(`Connection refused\n${'z'.repeat(1024 * 1024)}`))
      child.emit('close', 255)
    })
    const result = await createSshRunner('vps-demo', { spawn }).run(identifyScript(nonce), { timeoutMs: 5000 })
    expect(result.failure).toBe('connect')
  })

  // `close` fires when the process has exited AND its pipes have closed: a descendant that kept them open (a `ProxyCommand`, a multiplexed connection)
  // keeps it from firing for ever, and the analysis would hang past its own time limit with nothing left to end it. The runner settles by itself.
  describe('a process whose pipes stay open', () => {
    it('settles after the kill at the time limit, with what was read, instead of waiting for a close that never comes', async () => {
      const { spawn, children } = fakeSpawn((child) => child.stdout.emit('data', Buffer.from('partial\n')), { closeOnKill: false })
      const result = await createSshRunner('vps-demo', { spawn, graceMs: 20 }).run(identifyScript(nonce), { timeoutMs: 20 })
      expect(result).toEqual({ stdout: 'partial\n', exitCode: null, timedOut: true, truncated: false, failure: null })
      expect(children[0].kill).toHaveBeenCalledWith('SIGKILL')
    })

    it('settles after the kill at the stream cap', async () => {
      const { spawn } = fakeSpawn((child) => child.stdout.emit('data', Buffer.alloc(STREAM_OUTPUT_CAP + 10, 'a')), { closeOnKill: false })
      const result = await createSshRunner('vps-demo', { spawn, graceMs: 20 }).run(identifyScript(nonce), { timeoutMs: 5000 })
      expect(result.truncated).toBe(true)
      expect(result.stdout.length).toBe(STREAM_OUTPUT_CAP)
    })

    it('settles shortly after the process exits, with its status, when something else holds the pipes', async () => {
      const { spawn } = fakeSpawn((child) => {
        child.stdout.emit('data', Buffer.from('answer\n'))
        child.emit('exit', 0, null)
      })
      const result = await createSshRunner('vps-demo', { spawn, graceMs: 20 }).run(identifyScript(nonce), { timeoutMs: 5000 })
      expect(result).toEqual({ stdout: 'answer\n', exitCode: 0, timedOut: false, truncated: false, failure: null })
    })

    it('ignores what comes after it settled, and does not wait the grace out when the pipes do close', async () => {
      const { spawn, children } = fakeSpawn(
        (child) => {
          child.stdout.emit('data', Buffer.from('answer\n'))
          child.emit('exit', 0, null)
          child.emit('close', 0)
        },
        { closeOnKill: false }
      )
      // Waiting the grace out would pass the time limit first, and the result would say so
      const result = await createSshRunner('vps-demo', { spawn, graceMs: 60_000 }).run(identifyScript(nonce), { timeoutMs: 5000 })
      expect(result).toEqual({ stdout: 'answer\n', exitCode: 0, timedOut: false, truncated: false, failure: null })
      children[0].stdout.emit('data', Buffer.from('late'))
      children[0].emit('close', 255)
      expect(result.stdout).toBe('answer\n')
    })

    // not a fake: a real process, standing in for ssh, whose background child keeps its output open after the process itself is killed
    posixOnly('really settles after the kill when a descendant keeps the output open', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'sf-remote-descendant-'))
      const pidFile = join(dir, 'pid')
      let descendant = 0
      const spawn: SpawnFunction = (_file, _args, options) => {
        const child = nodeSpawn('/bin/sh', ['-c', 'sleep 300 & echo partial; echo $! > "$0.part"; mv "$0.part" "$0"; wait', pidFile], options)
        // The time limit starts once the process has written what is read and its child runs, however long that took
        blockUntilFile(pidFile)
        descendant = Number(readFileSync(pidFile, 'utf8'))
        return child
      }
      try {
        const result = await createSshRunner('vps-demo', { spawn, graceMs: 100, env: { PATH: process.env.PATH } }).run(identifyScript(nonce), { timeoutMs: 300 })
        expect(result).toEqual({ stdout: 'partial\n', exitCode: null, timedOut: true, truncated: false, failure: null })
        // It did not wait for the output to close: what holds it open still runs
        expect(descendant).toBeGreaterThan(1)
        expect(isAlive(descendant)).toBe(true)
      } finally {
        if (descendant > 1) process.kill(descendant, 'SIGKILL')
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('has a grace period of a few seconds by default', () => {
      expect(KILL_GRACE_MS).toBeGreaterThanOrEqual(500)
      expect(KILL_GRACE_MS).toBeLessThanOrEqual(10_000)
    })
  })

  it('settles once when the process closes after it was killed', async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout.emit('data', Buffer.from('a'))
      child.emit('close', 0)
      child.emit('close', 255)
      child.emit('error', new Error('late'))
    })
    const result = await createSshRunner('vps-demo', { spawn }).run(identifyScript(nonce), { timeoutMs: 5000 })
    expect(result.exitCode).toBe(0)
    expect(result.failure).toBeNull()
  })
})
