import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import { KIT_TOKEN_VARIABLE, renderRunnerKit, type RunnerKitInput } from '../../../ci/machine/join-kit'
import { RUNNER_RELEASE_ASSETS, type RunnerRelease } from '../../../ci/machine/runner-release'
import { spawnSync } from '../../helpers/bounded-child'

// #1420 (FR-CIP-006) — the kit is run for real, under a real shell, in a folder of its own: `uname`, `id` and `curl` are stand-ins first on the PATH (the system,
// the user and the download), and the "runner" it unpacks is a script that records what it was given. Nothing reaches a network, no machine, no real runner and
// no GitHub; the home folder is a folder of the spec. What is asserted is what the kit does with a registration token, a hostile download, a root user and a
// machine that is not the one the label names.

const POSIX = process.platform !== 'win32'
const TOKEN = 'AAAATOKENCANARY0123456789'
/** `/bin/sh`, and dash when the system has it as a shell of its own (it is `/bin/sh` on Debian and Ubuntu): each shell once, whatever the path that names it. */
const SHELLS = ((): string[] => {
  const seen = new Set<string>()
  return ['/bin/sh', '/bin/dash', '/usr/bin/dash'].filter((shell) => {
    if (!existsSync(shell)) return false
    const real = realpathSync(shell)
    if (seen.has(real)) return false
    seen.add(real)
    return true
  })
})()

const CURL_STUB = `#!/bin/sh
# records its arguments, one per line, and serves the archive of the spec (or fails, or serves another one)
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
case "$1" in
  -s) printf '%s\\n' "$FAKE_UNAME_S" ;;
  -m) printf '%s\\n' "$FAKE_UNAME_M" ;;
  *) exit 2 ;;
esac
`

const ID_STUB = `#!/bin/sh
case "$1" in
  -u) printf '%s\\n' "$FAKE_UID" ;;
  -un) printf 'builder\\n' ;;
  *) exit 2 ;;
esac
`

/** The "runner" the archive holds: it records what the kit gave it, and nothing else. */
const CONFIG_STUB = `#!/bin/sh
for arg in "$@"; do printf '%s\\n' "$arg" >> "$FAKE_LOG/config.argv"; done
printf '%s' "\${ACTIONS_RUNNER_INPUT_TOKEN:-}" > "$FAKE_LOG/config.token"
pwd > "$FAKE_LOG/config.cwd"
if [ -n "\${FAKE_CONFIG_FAIL:-}" ]; then exit 3; fi
`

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
    const kit = renderRunnerKit({ label: 'mac-mini', platform: 'macos', arch: 'arm64', repository: { owner: 'example', name: 'project' }, release, ...input }).script
    const file = join(dir, 'kit.sh')
    writeFileSync(file, kit)
    const [system, hardware] = machine.uname ?? ['Darwin', 'arm64']
    const environment: NodeJS.ProcessEnv = {
      PATH: `${bin}${delimiter}/usr/bin${delimiter}/bin`,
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
  const runnerDir = () => join(home, 'actions-runner-mac-mini')

  describe('on the machine the label names, with a token', () => {
    it('downloads the pinned version over https, checks it, unpacks it in the home folder and registers it under the label', () => {
      const result = run()
      expect(result.status).toBe(0)
      const calls = logged('curl.log').split('\n').filter(Boolean)
      expect(calls).toEqual(expect.arrayContaining(['--fail', '--proto', '=https', '--location']))
      expect(calls[calls.length - 1]).toBe('https://github.com/actions/runner/releases/download/v9.9.9/actions-runner-osx-arm64-9.9.9.tar.gz')
      expect(existsSync(join(runnerDir(), 'config.sh'))).toBe(true)
      expect(logged('config.argv').split('\n').filter(Boolean)).toEqual(['--unattended', '--url', 'https://github.com/example/project', '--name', 'mac-mini', '--labels', 'mac-mini'])
      expect(readFileSync(join(log, 'config.cwd'), 'utf8').trim()).toBe(runnerDir())
    })

    it('hands the token to the runner through its environment, and puts it on no command line', () => {
      const result = run()
      expect(result.status).toBe(0)
      expect(logged('config.token')).toBe(TOKEN)
      expect(logged('config.argv')).not.toContain(TOKEN)
      expect(logged('curl.log')).not.toContain(TOKEN)
    })

    it('never prints the token, and does not name it as a way to run the runner', () => {
      const result = run()
      expect(said(result)).not.toContain(TOKEN)
      expect(said(result)).toContain('The runner is registered as mac-mini')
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

    it('says that the commitment is not applied, and names the service commands without running them', () => {
      const result = run()
      expect(result.stdout).toContain('This kit does not apply the caps, windows and priority of the commitment of mac-mini')
      expect(result.stdout).toContain('./svc.sh install')
      // on a Mac the service is the user's own and the runner refuses sudo: the kit names none there
      expect(result.stdout).not.toContain('sudo')
    })

    it('names the administrator step of a Linux machine, as the one the developer runs', () => {
      const result = run({ label: 'builder', platform: 'linux', arch: 'x64' }, { uname: ['Linux', 'x86_64'] })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('sudo ./svc.sh install "$(id -un)"')
      expect(logged('curl.log')).toContain('actions-runner-linux-x64-9.9.9.tar.gz')
    })

    it('takes amd64 and aarch64 for the architectures they are', () => {
      expect(run({ label: 'builder', platform: 'linux', arch: 'x64' }, { uname: ['Linux', 'amd64'] }).status).toBe(0)
      rmSync(join(home, 'actions-runner-builder'), { recursive: true, force: true })
      expect(run({ label: 'builder', platform: 'linux', arch: 'arm64' }, { uname: ['Linux', 'aarch64'] }).status).toBe(0)
    })

    it('registers a machine whose manifest records no architecture, whichever it is', () => {
      expect(run({ arch: undefined }, { uname: ['Darwin', 'x86_64'] }).status).toBe(0)
    })
  })

  describe('it stops before it changes anything', () => {
    const stopped = (result: { status: number | null; stdout: string; stderr: string }) => {
      expect(result.status).toBe(1)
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

    it('on a machine of another system than the one the label names, and says both', () => {
      const result = run({ label: 'builder', platform: 'linux', arch: 'x64' }, { uname: ['Darwin', 'arm64'] })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('not the machine recorded under the label builder (that one is linux, this one is osx)')
      expect(logged('curl.log')).toBe('')
    })

    it('on a machine of another architecture than the one recorded', () => {
      const result = run({}, { uname: ['Darwin', 'x86_64'] })
      stopped(result)
      expect(result.stderr).toContain('(that one is arm64, this one is x64)')
    })

    it.each([
      ['FreeBSD', 'amd64'],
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
      // the linux-x64 archive has another checksum pinned: a Mac that is served the archive pinned for a Mac passes, and the same archive on Linux x64 does not
      const mixed: RunnerRelease = { ...release, checksums: { ...release.checksums, 'linux-x64': '0'.repeat(64) } }
      expect(run({ release: mixed }).status).toBe(0)
      rmSync(runnerDir(), { recursive: true, force: true })
      const result = run({ release: mixed, label: 'mac-mini', platform: 'linux', arch: 'x64' }, { uname: ['Linux', 'x86_64'] })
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

  describe('the section for the limits', () => {
    it('runs after the registration and before the last words, and only when the registration worked', () => {
      const section = { title: 'Limits', script: `printf '%s\\n' 'applying limits' >> "$FAKE_LOG/limits.log"` }
      const worked = run({ limits: section })
      expect(worked.status).toBe(0)
      expect(logged('limits.log')).toBe('applying limits\n')
      expect(worked.stdout.indexOf('The runner is registered')).toBeGreaterThan(-1)
      rmSync(runnerDir(), { recursive: true, force: true })
      rmSync(join(log, 'limits.log'))
      const failed = run({ limits: section }, {}, { FAKE_CONFIG_FAIL: '1' })
      expect(failed.status).toBe(1)
      expect(logged('limits.log')).toBe('')
    })
  })
})
