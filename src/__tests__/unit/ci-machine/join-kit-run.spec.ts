import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import { KIT_TOKEN_VARIABLE, renderRunnerKit, type RunnerKitInput } from '../../../ci/machine/join-kit'
import { RUNNER_RELEASE_ASSETS, type RunnerRelease } from '../../../ci/machine/runner-release'
import { spawnSync } from '../../helpers/bounded-child'
import { hermeticPath } from '../../helpers/hermetic-path'

// #1420 (FR-CIP-006) — the kit is run for real, under a real shell, in a folder of its own: `uname`, `id` and `curl` are stand-ins first on the PATH (the system,
// the user and the download), and the "runner" it unpacks is a script that records what it was given. Nothing reaches a network, no machine, no real runner and
// no GitHub; the home folder is a folder of the spec. What is asserted is what the kit does with a registration token, a hostile download, a root user and a
// machine that is not the one the label names.

const POSIX = process.platform !== 'win32'
const TOKEN = 'AAAATOKENCANARY0123456789'
/**
 * `/bin/sh`, dash when the system has it as a shell of its own (it is `/bin/sh` on Debian and Ubuntu), and ksh when the host has it (macOS ships ksh93): each shell
 * once, whatever the path that names it. ksh93 predefines aliases such as `stop` (`kill -STOP`), which hide a function of that name: a kit that defined one would
 * be garbled there, and nothing else shows it.
 */
const SHELLS = ((): string[] => {
  const seen = new Set<string>()
  return ['/bin/sh', '/bin/dash', '/usr/bin/dash', '/bin/ksh', '/usr/bin/ksh', '/bin/ksh93', '/usr/bin/ksh93'].filter((shell) => {
    if (!existsSync(shell)) return false
    const real = realpathSync(shell)
    if (seen.has(real)) return false
    seen.add(real)
    return true
  })
})()

const CURL_STUB = `#!/bin/sh
# records its arguments, one per line, and serves the archive of the spec (or fails, or serves another one)
env > "$FAKE_LOG/env.curl.$$"
log="$FAKE_LOG/curl.log"
out=''
prev=''
for arg in "$@"; do
  printf '%s\\n' "$arg" >> "$log"
  if [ "$prev" = '--output' ]; then out="$arg"; fi
  prev="$arg"
done
if [ -n "\${FAKE_CURL_FAIL:-}" ]; then exit 22; fi
cp "\${FAKE_CURL_SERVES:-$FAKE_ARCHIVE}" "$out"
`

const UNAME_STUB = `#!/bin/sh
env > "$FAKE_LOG/env.uname.$$"
case "$1" in
  -s) printf '%s\\n' "$FAKE_UNAME_S" ;;
  -m) printf '%s\\n' "$FAKE_UNAME_M" ;;
  *) exit 2 ;;
esac
`

const ID_STUB = `#!/bin/sh
env > "$FAKE_LOG/env.id.$$"
case "$1" in
  -u) printf '%s\\n' "$FAKE_UID" ;;
  -un) printf 'builder\\n' ;;
  *) exit 2 ;;
esac
`

/** The "runner" the archive holds: it records what the kit gave it, and nothing else. */
const CONFIG_STUB = `#!/bin/sh
# by its path: the \`env\` of the PATH is the wrapper that records what each program of the kit was started with, and this is the registration itself
/usr/bin/env > "$FAKE_LOG/config.env"
for arg in "$@"; do printf '%s\\n' "$arg" >> "$FAKE_LOG/config.argv"; done
printf '%s' "\${ACTIONS_RUNNER_INPUT_TOKEN:-}" > "$FAKE_LOG/config.token"
pwd > "$FAKE_LOG/config.cwd"
if [ -n "\${FAKE_CONFIG_FAIL:-}" ]; then exit 3; fi
`

/** The programs the kit starts after it has read the token, besides the ones that are stand-ins. */
const WRAPPED = ['mktemp', 'tar', 'cut', 'mkdir', 'rm', 'sha256sum', 'shasum', 'env', 'sed']

interface Machine {
  uname?: [string, string]
  uid?: string
}

/** What every run shares and no run changes: the stand-ins, and the two archives they serve (made once, as every spec of the file reads them). */
interface Shared {
  root: string
  bin: string
  /** The archive the stand-in serves: a runner folder with a config.sh that records its arguments and its environment. */
  archive: string
  /** Another archive, which the kit has no checksum for. */
  other: string
  release: RunnerRelease
}

let shared: Shared

beforeAll(() => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sf-kit-shared-')))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  for (const [name, text] of [
    ['curl', CURL_STUB],
    ['uname', UNAME_STUB],
    ['id', ID_STUB]
  ]) {
    writeFileSync(join(bin, name), text)
    chmodSync(join(bin, name), 0o755)
  }
  // every other program the kit starts is the real one behind a wrapper that records the environment it was started with, then becomes it
  const realOf = (name: string) => ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].map((folder) => join(folder, name)).find((candidate) => existsSync(candidate))
  const realEnv = realOf('env') as string
  for (const name of WRAPPED) {
    const real = realOf(name)
    if (real === undefined) continue
    // the wrapper dumps the environment with the real `env`, by its path: `env` itself is wrapped, and must not call itself
    writeFileSync(join(bin, name), `#!/bin/sh\n'${realEnv}' > "$FAKE_LOG/env.${name}.$$"\nexec '${real}' "$@"\n`)
    chmodSync(join(bin, name), 0o755)
  }
  const pack = (name: string, script: string): string => {
    const folder = join(root, name)
    mkdirSync(folder)
    writeFileSync(join(folder, 'config.sh'), script)
    chmodSync(join(folder, 'config.sh'), 0o755)
    const file = join(root, `${name}.tar.gz`)
    expect(spawnSync('tar', ['czf', file, '-C', folder, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } }).status).toBe(0)
    return file
  }
  const archive = pack('pkg', CONFIG_STUB)
  const other = pack('evil', '#!/bin/sh\ntouch "$FAKE_LOG/evil-ran"\n')
  const sum = createHash('sha256').update(readFileSync(archive)).digest('hex')
  shared = { root, bin, archive, other, release: { version: '9.9.9', checksums: Object.fromEntries(RUNNER_RELEASE_ASSETS.map((asset) => [asset, sum])) as RunnerRelease['checksums'] } }
})

afterAll(() => {
  rmSync(shared.root, { recursive: true, force: true })
})

describe.each(SHELLS)('the runner kit, run under %s (#1420)', (shell) => {
  let dir: string
  let home: string
  let log: string
  let tmp: string
  let bin: string
  let archive: string
  let other: string
  let release: RunnerRelease

  beforeEach(() => {
    ;({ bin, archive, other, release } = shared)
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'sf-kit-run-')))
    home = join(dir, 'home')
    log = join(dir, 'log')
    tmp = join(dir, 'tmp')
    for (const folder of [home, log, tmp]) mkdirSync(folder)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** Renders the kit for a machine, writes it, and runs it under the shell with the stand-ins first on the PATH. */
  function run(input: Partial<RunnerKitInput> = {}, machine: Machine = {}, env: Record<string, string | undefined> = {}, args: string[] = []) {
    const kit = renderRunnerKit({ label: 'build-box', platform: 'linux', arch: 'x64', repository: { owner: 'example', name: 'project' }, release, ...input }).script
    const file = join(dir, 'kit.sh')
    writeFileSync(file, kit)
    const [system, hardware] = machine.uname ?? ['Linux', 'x86_64']
    const environment: NodeJS.ProcessEnv = {
      PATH: `${bin}${delimiter}${hermeticPath('/usr/bin:/bin')}`,
      HOME: home,
      TMPDIR: tmp,
      FAKE_LOG: log,
      FAKE_ARCHIVE: archive,
      FAKE_UNAME_S: system,
      FAKE_UNAME_M: hardware,
      FAKE_UID: machine.uid ?? '501',
      [KIT_TOKEN_VARIABLE]: TOKEN,
      ...env
    }
    for (const key of Object.keys(environment)) if (environment[key] === undefined) delete environment[key]
    return spawnSync(shell, [...args, file], { cwd: dir, encoding: 'utf8', env: environment, timeout: 30_000 })
  }

  const said = (result: { stdout: string; stderr: string }) => `${result.stdout}\n${result.stderr}`
  const logged = (name: string) => (existsSync(join(log, name)) ? readFileSync(join(log, name), 'utf8') : '')
  const runnerDir = () => join(home, 'actions-runner-build-box')

  describe('on the machine the label names, with a token', () => {
    it('downloads the pinned version over https, checks it, unpacks it in the home folder and registers it under the label', () => {
      const result = run()
      expect(result.status).toBe(0)
      const calls = logged('curl.log').split('\n').filter(Boolean)
      expect(calls).toEqual(expect.arrayContaining(['--fail', '--proto', '=https', '--location']))
      expect(calls[calls.length - 1]).toBe('https://github.com/actions/runner/releases/download/v9.9.9/actions-runner-linux-x64-9.9.9.tar.gz')
      expect(existsSync(join(runnerDir(), 'config.sh'))).toBe(true)
      expect(logged('config.argv').split('\n').filter(Boolean)).toEqual(['--unattended', '--url', 'https://github.com/example/project', '--name', 'build-box', '--labels', 'build-box'])
      expect(readFileSync(join(log, 'config.cwd'), 'utf8').trim()).toBe(runnerDir())
    })

    it('hands the token to the runner through its environment, and puts it on no command line', () => {
      const result = run()
      expect(result.status).toBe(0)
      expect(logged('config.token')).toBe(TOKEN)
      expect(logged('config.argv')).not.toContain(TOKEN)
      expect(logged('curl.log')).not.toContain(TOKEN)
    })

    // L1 of the review: the variable that holds the token is exported to every program started from the shell it was set in, the listener included. The kit
    // copies it into a variable of its own and unsets it first of all, so that no program it starts (`id`, `curl`, `tar`, the runner) is started with it
    it('copies the token and unsets the variable at once: no program the kit starts holds it, but the one registration, through its own variable', () => {
      const result = run()
      expect(result.status).toBe(0)
      const files = readdirSync(log).filter((name) => name.startsWith('env.'))
      const programs = new Set(files.map((name) => name.split('.')[1]))
      for (const program of ['id', 'uname', 'curl', 'mktemp', 'tar', 'cut']) expect(programs).toContain(program)
      for (const file of files) {
        const text = readFileSync(join(log, file), 'utf8')
        expect(text).not.toContain(TOKEN)
        expect(text).not.toContain(`${KIT_TOKEN_VARIABLE}=`)
      }
      // the runner has it in ACTIONS_RUNNER_INPUT_TOKEN, which is how it reads it, and nowhere else
      const config = logged('config.env')
      expect(config.split('\n').filter((line) => line.includes(TOKEN))).toEqual([`ACTIONS_RUNNER_INPUT_TOKEN=${TOKEN}`])
      expect(config).not.toContain(`${KIT_TOKEN_VARIABLE}=`)
    })

    it('does not leave the token to a variable of the same name that was already exported: the copy is not exported', () => {
      const result = run({}, {}, { token: 'a-value-that-was-exported' })
      expect(result.status).toBe(0)
      for (const file of readdirSync(log).filter((name) => name.startsWith('env.'))) {
        const text = readFileSync(join(log, file), 'utf8')
        expect(text).not.toContain(TOKEN)
        expect(text).not.toMatch(/^token=/m)
      }
      expect(logged('config.env')).not.toMatch(/^token=/m)
    })

    it('never prints the token, and does not name it as a way to run the runner', () => {
      const result = run()
      expect(said(result)).not.toContain(TOKEN)
      expect(said(result)).toContain('The runner is registered as build-box')
    })

    it('does not print the token under sh -x either: tracing is off before the first command', () => {
      const result = run({}, {}, {}, ['-x'])
      expect(result.status).toBe(0)
      expect(said(result)).not.toContain(TOKEN)
    })

    it('creates a folder that only the user can enter, and leaves no temporary folder behind', () => {
      run()
      if (POSIX) expect(statSync(runnerDir()).mode & 0o777).toBe(0o700)
      expect(readdirSync(tmp)).toEqual([])
    })

    it('names the service commands of a commitment with no limit, without running them, and says that none is applied', () => {
      const result = run()
      expect(result.stdout).toContain('has no cap and no priority, so no limit is applied to this machine')
      expect(result.stdout).toContain('sudo ./svc.sh install "$(id -un)"')
      expect(result.stdout).toContain('sudo ./svc.sh start')
      // the service is not installed by the kit: nothing was run with sudo, and no program of the machine was called to do it
      expect(logged('curl.log')).not.toContain('svc.sh')
      expect(existsSync(join(runnerDir(), '.service'))).toBe(false)
    })

    // #1423: a commitment with caps has the service start with them, which is an order of three commands, the second of them the limits script
    it('names the three steps in order for a commitment with limits, and runs none of them', () => {
      const result = run({ limited: true })
      expect(result.status).toBe(0)
      const out = result.stdout
      const install = out.indexOf('1. sudo ./svc.sh install')
      const limits = out.indexOf('2. sudo sh <the limits script>')
      const start = out.indexOf('3. sudo ./svc.sh start')
      expect(install).toBeGreaterThan(-1)
      expect(limits).toBeGreaterThan(install)
      expect(start).toBeGreaterThan(limits)
      expect(out).toContain('a machine that restarts before step 2 starts the runner uncapped, and so does a step 2 that is never run')
      expect(out).toContain('sf ci machine verify build-box says what the service has')
      expect(existsSync(join(runnerDir(), '.service'))).toBe(false)
    })

    it('registers an x64 machine from the Linux archive, and names the administrator step as the one the developer runs', () => {
      const result = run({ label: 'builder', platform: 'linux', arch: 'x64' }, { uname: ['Linux', 'x86_64'] })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('sudo ./svc.sh install "$(id -un)"')
      expect(logged('curl.log')).toContain('actions-runner-linux-x64-9.9.9.tar.gz')
    })

    it('takes amd64 and aarch64 for the architectures they are', () => {
      expect(run({ label: 'builder', platform: 'linux', arch: 'x64' }, { uname: ['Linux', 'amd64'] }).status).toBe(0)
      rmSync(join(home, 'actions-runner-builder'), { recursive: true, force: true })
      expect(run({ label: 'builder', platform: 'linux', arch: 'arm64' }, { uname: ['Linux', 'aarch64'] }).status).toBe(0)
      expect(logged('curl.log')).toContain('actions-runner-linux-arm64-9.9.9.tar.gz')
    })

    it('registers a machine whose manifest records no architecture, whichever it is', () => {
      expect(run({ arch: undefined }, { uname: ['Linux', 'aarch64'] }).status).toBe(0)
    })
  })

  describe('it stops before it changes anything', () => {
    const stopped = (result: { status: number | null; stdout: string; stderr: string }) => {
      expect(result.status).toBe(1)
      // the kit's own message, from its own function: a shell that has an alias of the name (ksh93 has `stop`, which is `kill -STOP`) would send the words to
      // another program, and the run would still end in an exit 1 that nothing but this line tells from a stop of the kit
      expect(result.stderr).toMatch(/^sf runner kit: /m)
      expect(result.stderr).not.toMatch(/\bkill\b/)
      expect(said(result)).not.toContain(TOKEN)
      expect(logged('curl.log')).toBe('')
      expect(existsSync(runnerDir())).toBe(false)
      expect(readdirSync(tmp)).toEqual([])
    }

    it('as root, which the runner refuses and a job must never be', () => {
      const result = run({}, { uid: '0' })
      stopped(result)
      expect(result.stderr).toContain('do not run this as root')
    })

    // #1423: a Mac is no runner, so a kit that is run on one stops, and says where the machine goes
    it('on a Mac, which joins through an executor and not as a runner', () => {
      const result = run({}, { uname: ['Darwin', 'arm64'] })
      stopped(result)
      expect(result.stderr).toContain('a Mac or a Windows machine joins through an executor')
    })

    it('on a machine of another architecture than the one recorded', () => {
      const result = run({}, { uname: ['Linux', 'aarch64'] })
      stopped(result)
      expect(result.stderr).toContain('(that one is x64, this one is arm64)')
    })

    it.each([
      ['FreeBSD', 'amd64'],
      ['Darwin', 'x86_64'],
      ['Linux', 'riscv64'],
      ['MINGW64_NT', 'x86_64']
    ])('on a system the kit does not cover (%s %s)', (system, hardware) => {
      stopped(run({}, { uname: [system, hardware] }))
    })

    it('without a token, and says where it is read from, without any value', () => {
      const result = run({}, {}, { [KIT_TOKEN_VARIABLE]: undefined })
      stopped(result)
      expect(result.stderr).toContain(`${KIT_TOKEN_VARIABLE} is not set`)
    })

    it('with an empty token', () => {
      stopped(run({}, {}, { [KIT_TOKEN_VARIABLE]: '' }))
    })

    // L2 of the review: the runner reads its options from ACTIONS_RUNNER_INPUT_<NAME> variables (REPLACE, URL, NAME, LABELS...), so one that is left in the
    // environment changes what this kit registers, without a word of it in the script the developer read
    describe.each(['ACTIONS_RUNNER_INPUT_REPLACE', 'ACTIONS_RUNNER_INPUT_URL', 'ACTIONS_RUNNER_INPUT_LABELS', 'ACTIONS_RUNNER_INPUT_TOKEN', 'ACTIONS_RUNNER_INPUT_RUNNERGROUP'])(
      'with %s in the environment',
      (name) => {
        it('stops, names the variable, and never says its value', () => {
          const value = 'CANARYVALUE98765'
          const result = run({}, {}, { [name]: value })
          stopped(result)
          expect(result.stderr).toContain(name)
          expect(result.stderr).toMatch(/unset it/)
          expect(said(result)).not.toContain(value)
          expect(said(result)).not.toContain(TOKEN)
          expect(existsSync(join(log, 'config.argv'))).toBe(false)
        })

        it('stops for an empty value too: the runner reads a variable that is set, whatever it holds', () => {
          const result = run({}, {}, { [name]: '' })
          stopped(result)
          expect(result.stderr).toContain(name)
        })
      }
    )

    it('names every one that is set, once each, and nothing else of the environment', () => {
      const result = run({}, {}, { ACTIONS_RUNNER_INPUT_REPLACE: 'true', ACTIONS_RUNNER_INPUT_NAME: 'evil-name', OTHER_SECRET: 'CANARYVALUE98765' })
      stopped(result)
      expect(result.stderr).toContain('ACTIONS_RUNNER_INPUT_REPLACE')
      expect(result.stderr).toContain('ACTIONS_RUNNER_INPUT_NAME')
      expect(result.stderr.match(/ACTIONS_RUNNER_INPUT_REPLACE/g)).toHaveLength(1)
      expect(said(result)).not.toMatch(/evil-name|CANARYVALUE98765|OTHER_SECRET/)
    })

    it('does not mistake for them a variable that only looks like one', () => {
      const result = run({}, {}, { ACTIONS_RUNNER_FOO: '1', MY_ACTIONS_RUNNER_INPUT_X: '1', ACTIONS_RUNNER_INPUTS: '1', ACTIONS_RUNNER: '1' })
      expect(result.status).toBe(0)
    })

    // the runner matches the prefix whatever the case (OrdinalIgnoreCase in CommandSettings.cs), so a variable in lower case is read too
    it('stops for a variable in lower or mixed case, which the runner reads as well, and names it as it is spelled', () => {
      const result = run({}, {}, { actions_runner_input_replace: 'true', Actions_Runner_Input_Name: 'x' })
      stopped(result)
      expect(result.stderr).toContain('actions_runner_input_replace')
      expect(result.stderr).toContain('Actions_Runner_Input_Name')
    })

    it('stops before it reads the token, so that the order of the checks never decides what is said of it', () => {
      const result = run({}, {}, { ACTIONS_RUNNER_INPUT_REPLACE: 'true', [KIT_TOKEN_VARIABLE]: undefined })
      stopped(result)
      expect(result.stderr).toContain('ACTIONS_RUNNER_INPUT_REPLACE')
    })

    it('stops, before it changes anything, when a program it needs is not on the machine', () => {
      for (const missing of ['curl', 'tar', 'mktemp', 'cut', 'env', 'sed']) {
        const alone = join(dir, `path-without-${missing}`)
        mkdirSync(alone)
        for (const name of ['curl', 'uname', 'id', 'tar', 'mktemp', 'cut', 'env', 'sed', 'sha256sum', 'shasum', 'mkdir', 'rm']) {
          if (name !== missing && existsSync(join(bin, name))) symlinkSync(join(bin, name), join(alone, name))
        }
        const result = run({}, {}, { PATH: alone })
        stopped(result)
        expect(result.stderr).toContain(`${missing} is needed and was not found`)
      }
    })

    it.each([
      ['a pasted command line', './config.sh --url https://github.com/example/project --token HIDDENSECRETVALUE'],
      ['a token with a space', 'AAAA BBBB'],
      ['a token with a line break', 'AAAA\nBBBB'],
      ['a token with a quote', "AAAA'BBBB"],
      ['a token with a substitution', 'AAAA$(touch pwned-by-token)BBBB'],
      ['a token with a semicolon', 'AAAA;touch pwned-by-token'],
      ['a token that is far too long', 'A'.repeat(600)]
    ])('with %s as the token: refused, and what was pasted is never said back', (_name, value) => {
      const result = run({}, {}, { [KIT_TOKEN_VARIABLE]: value })
      stopped(result)
      expect(said(result)).not.toContain(value.split('\n')[0].slice(0, 12))
      expect(said(result)).not.toContain('HIDDENSECRETVALUE')
      expect(existsSync(join(dir, 'pwned-by-token'))).toBe(false)
    })

    it('when the folder of the runner is already there, which it never reuses or replaces', () => {
      mkdirSync(runnerDir())
      writeFileSync(join(runnerDir(), 'keep.txt'), 'mine')
      const result = run()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('already there')
      expect(readFileSync(join(runnerDir(), 'keep.txt'), 'utf8')).toBe('mine')
      expect(logged('curl.log')).toBe('')
    })

    it('when the home folder is not a folder', () => {
      const result = run({}, {}, { HOME: join(dir, 'nowhere') })
      expect(result.status).toBe(1)
      expect(logged('curl.log')).toBe('')
    })

    it('when the name of the home folder has a line break in it: the runner folder would have one, and the unit file of its service cannot name it', () => {
      const broken = join(dir, 'home\nbroken')
      mkdirSync(broken)
      const result = run({}, {}, { HOME: broken })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('the name of your home folder has a line break in it')
      expect(result.stderr).toContain('Nothing was done.')
      expect(logged('curl.log')).toBe('')
      expect(existsSync(join(broken, 'actions-runner-build-box'))).toBe(false)
    })
  })

  describe('it does not trust the download', () => {
    it('refuses an archive whose checksum is not the pinned one, and unpacks nothing of it', () => {
      const result = run({}, {}, { FAKE_CURL_SERVES: other })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('checksum of the download is not the one pinned')
      expect(result.stderr).toContain('New self-hosted runner')
      expect(existsSync(runnerDir())).toBe(false)
      expect(existsSync(join(log, 'evil-ran'))).toBe(false)
      expect(existsSync(join(log, 'config.argv'))).toBe(false)
      expect(readdirSync(tmp)).toEqual([])
      expect(said(result)).not.toContain(TOKEN)
    })

    it('refuses an empty download, and a download that failed, and says to take the runner from the settings page', () => {
      const empty = join(dir, 'empty.tar.gz')
      writeFileSync(empty, '')
      const first = run({}, {}, { FAKE_CURL_SERVES: empty })
      expect(first.status).toBe(1)
      expect(existsSync(runnerDir())).toBe(false)
      const second = run({}, {}, { FAKE_CURL_FAIL: '1' })
      expect(second.status).toBe(1)
      expect(second.stderr).toContain('the download failed')
      expect(second.stderr).toContain('Settings, Actions, Runners')
      expect(existsSync(runnerDir())).toBe(false)
    })

    it('checks the checksum of the archive of this system and architecture, not another', () => {
      // the linux-x64 archive has another checksum pinned: an arm64 machine that is served the archive pinned for arm64 passes, and the same archive on x64 does not
      const mixed: RunnerRelease = { ...release, checksums: { ...release.checksums, 'linux-x64': '0'.repeat(64) } }
      expect(run({ release: mixed, arch: 'arm64' }, { uname: ['Linux', 'aarch64'] }).status).toBe(0)
      rmSync(runnerDir(), { recursive: true, force: true })
      const result = run({ release: mixed, label: 'build-box', platform: 'linux', arch: 'x64' }, { uname: ['Linux', 'x86_64'] })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('checksum of the download is not the one pinned')
    })
  })

  describe('when the runner refuses to register', () => {
    it('stops with its own failure, leaves the folder as it is, and never prints the token', () => {
      const result = run({}, {}, { FAKE_CONFIG_FAIL: '1' })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('the registration failed')
      expect(existsSync(runnerDir())).toBe(true)
      expect(said(result)).not.toContain(TOKEN)
      expect(result.stdout).not.toContain('The runner is registered')
    })
  })

  describe('a kit whose commitment has limits (#1423)', () => {
    it('registers the same way, and only prints the three steps after a registration that worked', () => {
      const worked = run({ limited: true })
      expect(worked.status).toBe(0)
      expect(logged('config.argv').split('\n').filter(Boolean)).toEqual(['--unattended', '--url', 'https://github.com/example/project', '--name', 'build-box', '--labels', 'build-box'])
      expect(worked.stdout).toContain('1. sudo ./svc.sh install')
      rmSync(runnerDir(), { recursive: true, force: true })
      const failed = run({ limited: true }, {}, { FAKE_CONFIG_FAIL: '1' })
      expect(failed.status).toBe(1)
      expect(failed.stdout).not.toContain('1. sudo ./svc.sh install')
    })
  })
})
