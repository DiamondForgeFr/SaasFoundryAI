import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { KIT_TOKEN_VARIABLE, KitError, renderRunnerKit, type RunnerKitInput } from '../../../ci/machine/join-kit'
import { RUNNER_RELEASE, RUNNER_RELEASE_ASSETS, isRunnerRelease, type RunnerRelease } from '../../../ci/machine/runner-release'
import { spawnSync } from '../../helpers/bounded-child'

// #1420 (FR-CIP-006, UR-CIP-003) — the kit that registers a lent machine as a self-hosted runner of the repository. It is a shell script that the developer
// runs ON the machine: the CLI renders it and runs nothing. It is made only of validated values (the label, the repository, the runner version and its
// checksums), and the body of the script is the same for every machine, so that what is reviewed once is what runs everywhere. The registration token is never
// a value of the kit: the script reads it from an environment variable of the machine.

const HERE = __dirname
const FIXTURES = join(HERE, '../../fixtures/ci-machine-join')
const golden = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8')

const base: RunnerKitInput = { label: 'builder', platform: 'linux', arch: 'x64', repository: { owner: 'example', name: 'project' } }
const arm: RunnerKitInput = { ...base, label: 'builder-arm', arch: 'arm64' }
const limited: RunnerKitInput = { ...base, limited: true }
const render = (input: Partial<RunnerKitInput> = {}): string => renderRunnerKit({ ...base, ...input }).script

/** The hostile values that a label, a repository name or a version could hold if a manifest, a remote or a release table were hostile. */
const HOSTILE = [
  "'; touch /tmp/pwned; '",
  '$(touch /tmp/pwned)',
  '`touch /tmp/pwned`',
  'a b',
  'a\nb',
  'a\rb',
  '"quoted"',
  "it's",
  'back\\slash',
  'semi;colon',
  'amp&ersand',
  'pipe|pipe',
  'redir>file',
  'glob*',
  'brace{a,b}',
  'tilde~',
  'dollar$HOME',
  '\u202eevil',
  '\u2066isolate',
  'nul\u0000byte',
  'tab\tbyte',
  '-rf',
  '..',
  '.',
  '',
  'x'.repeat(300),
  'caf\u00e9'
]

describe('the runner kit (#1420)', () => {
  describe('the shape of the script', () => {
    it('is a POSIX shell script that turns tracing off before anything else', () => {
      const lines = render().split('\n')
      expect(lines[0]).toBe('#!/bin/sh')
      const firstCommand = lines.find((line) => line !== '' && !line.startsWith('#'))
      // a run under `sh -x` would print the expansion of the token: nothing is traced from the first command on
      expect(firstCommand).toBe('set +x')
      expect(lines.findIndex((line) => line === 'set -eu')).toBeGreaterThan(lines.findIndex((line) => line === 'set +x'))
    })

    it('ends with a newline and holds no character that moves a terminal', () => {
      const script = render()
      expect(script.endsWith('\n')).toBe(true)
      expect(script).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/)
    })

    it('is accepted by sh -n for an x64 machine, an arm64 one, and one whose commitment has limits', () => {
      for (const input of [base, arm, limited]) {
        const run = spawnSync('/bin/sh', ['-n'], { input: render(input), encoding: 'utf8' })
        expect(run.error).toBeUndefined()
        expect(run.status).toBe(0)
        expect(run.stderr).toBe('')
      }
    })

    // ksh93 predefines aliases (`stop` is `kill -STOP`, and there are `type`, `r`, `history`...), and an alias is expanded before a function of the same name is
    // looked up: a kit that defined `stop` would send its messages to kill, and still fail, garbled
    it('names every function it defines with a prefix that no shell predefines, and calls only those', () => {
      const script = render()
      const defined = [...script.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)\(\) \{/gm)].map((match) => match[1])
      expect(defined).toEqual(expect.arrayContaining(['kit_say', 'kit_stop']))
      for (const name of defined) expect(name).toMatch(/^kit_/)
      expect(script).not.toMatch(/(^|[\s|&;)])(say|stop) +['"]/m)
    })

    it('matches the kit that was reviewed, with the limits of the commitment and without them', () => {
      expect(render(base)).toBe(golden('runner-kit-linux-x64.sh'))
      expect(render(limited)).toBe(golden('runner-kit-linux-x64-limited.sh'))
    })

    it('has a body that does not depend on the machine: only the lines that carry the values differ', () => {
      const a = render(base).split('\n')
      const b = render({ ...arm, label: 'builder-2', repository: { owner: 'other-org', name: 'other.repo' } }).split('\n')
      expect(a).toHaveLength(b.length)
      const differing = a.flatMap((line, index) => (line === b[index] ? [] : [index]))
      // the header comment names the label, and the variables carry the label, the owner, the name, the platform and the architecture: a handful of lines, in the first 40
      expect(differing.length).toBeGreaterThan(0)
      expect(differing.length).toBeLessThanOrEqual(10)
      expect(Math.max(...differing)).toBeLessThan(40)
    })
  })

  describe('what it is made of', () => {
    it('carries the label, the repository and the runner version as single-quoted values, and nothing else of the machine', () => {
      const script = render()
      expect(script).toContain("KIT_LABEL='builder'")
      expect(script).toContain("KIT_REPO_OWNER='example'")
      expect(script).toContain("KIT_REPO_NAME='project'")
      expect(script).toContain(`KIT_RUNNER_VERSION='${RUNNER_RELEASE.version}'`)
      // the system is Linux, for every machine: there is no value for it to carry (#1423)
      expect(script).not.toContain('KIT_WANT_OS')
      expect(script).toContain("KIT_WANT_ARCH='x64'")
      expect(render(arm)).toContain("KIT_WANT_ARCH='arm64'")
    })

    it('pins the checksum of every archive it may download, from the release the runner publishes', () => {
      const script = render()
      for (const [asset, sha] of Object.entries(RUNNER_RELEASE.checksums)) {
        expect(sha).toMatch(/^[0-9a-f]{64}$/)
        expect(script).toContain(`${asset}) printf '%s' '${sha}'`)
      }
      expect(Object.keys(RUNNER_RELEASE.checksums).sort()).toEqual([...RUNNER_RELEASE_ASSETS].sort())
    })

    it('names no address, no user, no alias, no path and no e-mail', () => {
      const script = render()
      expect(script).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)
      expect(script).not.toMatch(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)
      expect(script).not.toMatch(/\/(?:Users|home|root)\/[^\s]/)
      expect(script).not.toMatch(/ssh/i)
    })

    it('uses only https addresses, on github.com, for the one download and the repository', () => {
      const urls = render().match(/https?:\/\/[^\s'"]+/g) ?? []
      expect(urls.length).toBeGreaterThan(0)
      for (const url of urls) expect(url).toMatch(/^https:\/\/(?:github\.com|docs\.github\.com)\//)
      expect(render()).toContain('https://github.com/actions/runner/releases/download/v')
    })

    it('does not leave a machine to a pipe into a shell, an eval, a sudo or a root override', () => {
      for (const input of [base, limited]) {
        const code = render(input)
          .split('\n')
          .filter((line) => !line.trimStart().startsWith('#'))
          .join('\n')
        expect(code).not.toMatch(/\|\s*(?:sh|bash|zsh|dash|python|perl|ruby|node)\b/)
        expect(code).not.toMatch(/\b(?:eval|source)\b|(?:^|[\s;&|(])\.\s+\S/m)
        // `sudo` is only ever a word of the text the kit prints, in front of a command the developer runs: `./svc.sh`, or the second script when the commitment has limits
        expect(code).not.toMatch(/\bsudo\b(?!\s+(?:\.\/svc\.sh|sh <the limits script>))/)
        expect(code).not.toMatch(/\bsh\s+-c\b|\bbash\s+-c\b/)
        expect(code).not.toContain('RUNNER_ALLOW_RUNASROOT')
        // a lone pipe after curl on a line (`||` is the shell's "or", and stops the script)
        expect(code).not.toMatch(/\bcurl\b[^\n]*[^|]\|(?!\|)/)
      }
    })

    // #1423: the kit runs as an ordinary user. Everything that needs root is in a second script that the developer runs, so no line of the kit ever starts a program with sudo
    it('starts no program with sudo: the lines that name sudo only print it', () => {
      for (const input of [base, limited]) {
        const sudoLines = render(input)
          .split('\n')
          .filter((line) => !line.trimStart().startsWith('#') && /\bsudo\b/.test(line))
        expect(sudoLines.length).toBeGreaterThan(0)
        for (const line of sudoLines) expect(line.trimStart()).toMatch(/^kit_say /)
      }
    })
  })

  describe('the registration token', () => {
    const script = render()
    const code = script.split('\n').filter((line) => !line.trimStart().startsWith('#'))

    it('is read from an environment variable of the machine, which the kit names', () => {
      expect(KIT_TOKEN_VARIABLE).toBe('SF_RUNNER_TOKEN')
      expect(script).toContain('${SF_RUNNER_TOKEN:-}')
    })

    it('never reaches an argument: the runner reads it from its own environment, and the kit passes no --token', () => {
      expect(code.join('\n')).not.toMatch(/--token\b/)
      const registration = code.filter((line) => line.includes('./config.sh --unattended'))
      expect(registration).toHaveLength(1)
      expect(registration[0]).toMatch(/^\s*ACTIONS_RUNNER_INPUT_TOKEN="\$token" \.\/config\.sh --unattended --url "\$kit_repo_url" --name "\$KIT_LABEL" --labels "\$KIT_LABEL" \|\| kit_stop /)
    })

    it('is never written out: no line that prints, logs, exports or stores it expands it', () => {
      const expands = /\$\{?#?(?:token|SF_RUNNER_TOKEN)\b/
      const expanding = code.filter((line) => expands.test(line))
      expect(expanding.length).toBeGreaterThan(0)
      for (const line of expanding) {
        // the text a printing command is given, and the target of a redirection, come after the command word
        expect(line).not.toMatch(/\b(?:kit_say|kit_stop|say|stop|printf|echo|cat|tee|logger)\b[^\n]*\$\{?#?(?:token|SF_RUNNER_TOKEN)\b/)
        // `export` as a command (the word also appears in the text that tells the developer how to set the variable)
        expect(line).not.toMatch(/(?:^\s*|[;&|]\s*)export\b|>>?\s*\S|\bset\s+-x\b|\btrap\b|\beval\b/)
      }
    })

    it('is checked before anything is downloaded, and the checks never say what was found', () => {
      const text = code.join('\n')
      const check = text.indexOf('token=${SF_RUNNER_TOKEN:-}')
      expect(check).toBeGreaterThan(-1)
      expect(check).toBeLessThan(text.indexOf('curl'))
      expect(text).toMatch(/\*\[!A-Za-z0-9._~\+\/=-\]\*\) kit_stop (["'])[^$"']*\1 ;;/)
    })

    // L1 of the review: the variable is exported to every program started from the shell it was set in. The kit copies it, unsets the variable on the next line,
    // and does it before the first program it starts (`id`, `uname`, `curl`, `tar`, the runner): none of them is started with it
    it('is copied into a variable of the kit and unset at once, before the kit starts any program', () => {
      const lines = code
      const copy = lines.indexOf('token=${SF_RUNNER_TOKEN:-}')
      expect(copy).toBeGreaterThan(-1)
      expect(lines[copy - 1]).toBe('unset token')
      expect(lines[copy + 1]).toBe('unset SF_RUNNER_TOKEN')
      const firstProgram = lines.findIndex(
        (line) => /\$\(|\|\||\bcurl\b|\bid\b|\buname\b|\btar\b|\bmktemp\b|\benv\b|\bsed\b/.test(line) && !line.startsWith('kit_stop()') && !line.startsWith('kit_say()')
      )
      expect(firstProgram).toBeGreaterThan(copy + 1)
    })

    it('is dropped from the shell of the script once the runner is registered', () => {
      expect(code.join('\n')).toMatch(/^unset token$/m)
    })
  })

  // L2 of the review: the runner reads ACTIONS_RUNNER_INPUT_<NAME> variables as its own options (REPLACE, URL, LABELS, ...): one left in the environment changes
  // what the kit registers, so the kit stops, names it and never says its value
  describe('the options the runner reads from the environment', () => {
    const code = render()
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
    const text = code.join('\n')

    it('stops when any variable of the runner is set, before it reads the token, and says the name only', () => {
      // the runner matches the prefix whatever the case, so the kit does too: every letter of it is a bracket of both cases
      expect(text).toContain("kit_inputs=$(env | sed -n 's/^\\([Aa][Cc][Tt][Ii][Oo][Nn][Ss]_[Rr][Uu][Nn][Nn][Ee][Rr]_[Ii][Nn][Pp][Uu][Tt]_[A-Za-z0-9_]*\\)=.*$/\\1/p')")
      const check = text.indexOf('kit_inputs=$(env | sed -n')
      expect(check).toBeGreaterThan(-1)
      expect(check).toBeLessThan(text.indexOf('[ -n "$token" ]'))
      // what the message expands is the list of names that the check built (`$*` of its positional parameters), and nothing that holds a value
      expect(text).toMatch(/if \[ -n "\$kit_inputs" \]; then\n {2}set -- \$kit_inputs\n {2}kit_stop "[^"$]*: \$\*\.[^"$]*unset it[^"$]*"\nfi/)
    })

    it('registers with the options the script names, and no other: the registration line sets one variable of the runner, the token', () => {
      const registration = code.filter((line) => line.includes('./config.sh --unattended'))
      expect(registration).toHaveLength(1)
      expect(registration[0].match(/ACTIONS_RUNNER_INPUT_/g)).toHaveLength(1)
    })
  })

  // L6 of the review: where the pinned values come from, and how a bump verifies them
  describe('the pinned checksums, and how a new version is checked', () => {
    const source = readFileSync(join(HERE, '../../../ci/machine/runner-release.ts'), 'utf8')

    // the paragraph on its own: the word `digest` is in the paragraph on where the values come from too, so a match anywhere in the file proves nothing
    const bump = source.slice(source.indexOf('**How a bump is verified'), source.indexOf('*/'))

    it('says that the digest of each asset of the release, in the releases API of GitHub, is what a bump compares them with', () => {
      expect(bump).not.toBe('')
      expect(bump).toContain('`digest` field')
      expect(bump).toContain('gh api repos/actions/runner/releases/tags/v<version>')
      expect(bump).toContain('https://api.github.com/repos/actions/runner/releases/tags/v<version>')
    })

    it('says that the value is compared with the release notes and with an archive hashed by hand, and never copied from one place alone', () => {
      expect(bump).toContain('release notes')
      expect(bump).toContain('shasum -a 256')
      expect(bump).toMatch(/never copy a value from one place/i)
    })
  })

  describe('what it checks on the machine before it changes anything', () => {
    const text = render()
    const at = (needle: string) => text.indexOf(needle)

    it('refuses to run as root, before anything else is done', () => {
      expect(at('id -u')).toBeGreaterThan(-1)
      expect(at('id -u')).toBeLessThan(at('curl'))
      expect(text).toContain('do not run this as root')
    })

    it('refuses a machine that is not the one the label names (architecture), and a system that is not Linux', () => {
      expect(text).toContain('not the machine recorded under the label')
      expect(at('KIT_WANT_ARCH')).toBeGreaterThan(-1)
      // a Mac is no longer a runner (#1423): the kit stops on one and says where the machine goes
      expect(text).toContain('[ "$(uname -s)" = Linux ] || kit_stop')
      expect(text).toContain('a Mac or a Windows machine joins through an executor')
      expect(text).not.toContain('Darwin')
      expect(text).not.toContain('osx')
    })

    it('checks the download against the pinned checksum before it unpacks anything', () => {
      expect(at('kit_sha256_of')).toBeGreaterThan(-1)
      expect(at('"$kit_actual" = "$kit_expected"')).toBeGreaterThan(-1)
      expect(at('"$kit_actual" = "$kit_expected"')).toBeLessThan(at('tar -xzf'))
    })

    it('downloads over https only, from the release it names, and tells how to take the runner from the settings page instead', () => {
      expect(text).toContain("--proto '=https'")
      expect(text).toContain('Settings')
      expect(text).toContain('New self-hosted runner')
    })

    it('registers under the label, never replaces a runner, and leaves a folder that is already there alone', () => {
      expect(text).not.toMatch(/--replace\b/)
      expect(text).toContain('already there')
      expect(text).toContain('--name "$KIT_LABEL" --labels "$KIT_LABEL"')
    })
  })

  // M1 of the review: a runner stays registered with the repository, and keeps taking the jobs that name its label, until it is removed; on a repository that
  // goes public later it would run the code of any fork
  describe('how to remove the runner', () => {
    const script = render()

    it('says how, in the folder of the runner, with a removal token that expires, and how when the machine is out of reach', () => {
      expect(script).toContain('To remove this runner')
      expect(script).toContain('./config.sh remove')
      expect(script).toContain('svc.sh stop')
      expect(script).toContain('svc.sh uninstall')
      expect(script).toContain('Settings, Actions, Runners')
      expect(script).toContain('Force remove')
    })

    it('says to remove it before the repository is made public', () => {
      expect(script).toContain('Remove this runner BEFORE you make the repository public')
    })

    it('never runs the removal, and never takes a removal token as an argument or a value', () => {
      const code = script.split('\n').filter((line) => !line.trimStart().startsWith('#') && !line.trimStart().startsWith('kit_say '))
      expect(code.join('\n')).not.toMatch(/config\.sh remove|svc\.sh (?:stop|uninstall)/)
      expect(script).not.toMatch(/--token/)
    })
  })

  describe('what it says it does not do', () => {
    it('says that the caps and the priority are a second script, not this kit', () => {
      const script = render()
      expect(script).toContain('use sudo, install a service, or apply the caps and the priority of the commitment to the machine')
      expect(script).toContain('that is the second script that')
    })

    it('does not install the service: it names the commands, and says which one needs administrator rights', () => {
      const script = render()
      expect(script).toContain('sudo ./svc.sh install')
      expect(script).toContain('sudo ./svc.sh start')
      // the Mac form of the commands is gone with the Mac: every one of them needs sudo
      expect(script).not.toMatch(/\n\s+kit_say '  \.\/svc\.sh install'/)
    })

    // #1423: a runner whose commitment has caps or a priority must not take a job before they are applied, so the service starts capped: install, then the
    // limits script, then start. The kit says that order, and what happens when the second step is skipped or a reboot comes between the first and the second
    describe('a commitment that has limits (limited)', () => {
      const script = render(limited)
      const at = (needle: string) => script.indexOf(needle)

      it('names the three steps in the order that has the service start with the limits', () => {
        const install = at('1. sudo ./svc.sh install')
        const limits = at('2. sudo sh <the limits script>')
        const start = at('3. sudo ./svc.sh start')
        expect(install).toBeGreaterThan(-1)
        expect(limits).toBeGreaterThan(install)
        expect(start).toBeGreaterThan(limits)
      })

      it('says what happens when the second step is never run, or a reboot comes before it', () => {
        expect(script).toContain('Do not start the service before step 2')
        expect(script).toContain('a machine that restarts before step 2 starts the runner uncapped, and so does a step 2 that is never run')
        expect(script).toContain('sf ci machine verify $KIT_LABEL says what the service has')
      })

      it('does not offer the two-command form, which would start the service without the limits', () => {
        expect(script).not.toMatch(/kit_say '  sudo \.\/svc\.sh start'\n/)
        expect(render(base)).toContain("kit_say '  sudo ./svc.sh start'")
      })

      it('says for a commitment with no limit that none is applied', () => {
        expect(render(base)).toContain('has no cap and no priority, so no limit is applied to this machine')
      })
    })
  })

  describe('a value that does not hold is refused, never quoted into the script', () => {
    const attempt = (input: Partial<RunnerKitInput>) => () => renderRunnerKit({ ...base, ...input })

    it.each(HOSTILE)('refuses %j as a label', (value) => {
      expect(attempt({ label: value })).toThrow(KitError)
    })

    it.each(HOSTILE)('refuses %j as the owner of the repository', (value) => {
      expect(attempt({ repository: { owner: value, name: 'project' } })).toThrow(KitError)
    })

    // a name that starts with a dash is a name GitHub gives: it only ever follows a slash in an address, so it is not one of the hostile values here
    it.each(HOSTILE.filter((value) => value !== '-rf'))('refuses %j as the name of the repository', (value) => {
      expect(attempt({ repository: { owner: 'example', name: value } })).toThrow(KitError)
    })

    it('refuses a label that is not the shape of a machine label, though it is safe to quote', () => {
      for (const label of ['mac.mini', '12345', 'github', 'local', 'a'.repeat(33), '_mini', '-mini']) expect(attempt({ label })).toThrow(KitError)
    })

    // M2 of the review: `runs-on: [self-hosted, linux]` is satisfied by every Linux runner, so a machine registered under it could be sent work that is not its own
    it.each(['linux', 'Linux', 'self-hosted', 'macOS', 'windows', 'x64', 'x86', 'arm', 'arm64', 'ubuntu-latest', 'macos-15', 'Windows-2025', 'macos-latest', 'xcode-27'])(
      'refuses the label %s: GitHub gives it to runners, so it does not tell this machine from the others',
      (label) => {
        expect(attempt({ label })).toThrow(KitError)
        expect(attempt({ label })).toThrow(/GitHub gives to runners/)
      }
    )

    it.each(['linux-box', 'build-linux', 'mini-arm', 'ubuntu', 'macos_15', 'x64box', 'macos-mini', 'ubuntu-box', 'windows-laptop', 'ubuntu-24-04-arm'])(
      'renders the kit for %s, which merely starts like a name of GitHub',
      (label) => {
        expect(render({ label })).toContain(`KIT_LABEL='${label}'`)
      }
    )

    it('refuses a platform the kit does not cover (a Mac and a Windows machine join through an executor), and an architecture it does not know', () => {
      expect(attempt({ platform: 'macos' as never })).toThrow(KitError)
      expect(attempt({ platform: 'macos' as never })).toThrow(/joins through an executor/)
      expect(attempt({ platform: 'windows' as never })).toThrow(KitError)
      expect(attempt({ platform: 'plan9' as never })).toThrow(KitError)
      expect(attempt({ arch: 'riscv' as never })).toThrow(KitError)
    })

    it('refuses a release whose version, asset or checksum is not exactly what the runner publishes', () => {
      const release = (change: (copy: RunnerRelease) => void): RunnerRelease => {
        const copy = JSON.parse(JSON.stringify(RUNNER_RELEASE)) as RunnerRelease
        change(copy)
        return copy
      }
      const bad: RunnerRelease[] = [
        release((copy) => (copy.version = '2.339')),
        release((copy) => (copy.version = "2.339.1'; id; '")),
        release((copy) => (copy.version = 'latest')),
        release((copy) => (copy.checksums['linux-x64'] = 'abc')),
        release((copy) => (copy.checksums['linux-x64'] = `${'0'.repeat(63)}'`)),
        release((copy) => (copy.checksums['linux-arm64'] = 'G'.repeat(64))),
        release((copy) => delete (copy.checksums as Record<string, string>)['linux-arm64']),
        // a macOS archive is not one of the release any more: a Mac is no runner
        release((copy) => ((copy.checksums as Record<string, string>)['osx-x64'] = '0'.repeat(64))),
        release((copy) => ((copy.checksums as Record<string, string>)['linux-riscv'] = '0'.repeat(64)))
      ]
      for (const candidate of bad) {
        expect(isRunnerRelease(candidate)).toBe(false)
        expect(attempt({ release: candidate })).toThrow(KitError)
      }
      expect(isRunnerRelease(RUNNER_RELEASE)).toBe(true)
    })

    it('never says the value it refused', () => {
      // a value of one character is a letter or a dot of the sentence itself
      for (const value of HOSTILE.filter((candidate) => candidate.length > 1 && candidate.length < 50)) {
        try {
          renderRunnerKit({ ...base, label: value })
        } catch (error) {
          expect((error as Error).message).not.toContain(value)
        }
      }
    })

    it('never lets a hostile value through, whatever else it is: it is refused, or it is not in the script', () => {
      for (const value of HOSTILE.filter((candidate) => candidate !== '')) {
        try {
          const script = render({ label: value, repository: { owner: value, name: value } })
          expect(script).not.toContain(value)
        } catch (error) {
          expect(error).toBeInstanceOf(KitError)
        }
      }
    })
  })

  describe('the pinned runner release', () => {
    it('is a version and a checksum for each archive of Linux, as the runner publishes them (no archive of macOS: a Mac is no runner)', () => {
      expect(RUNNER_RELEASE.version).toMatch(/^\d+\.\d+\.\d+$/)
      expect([...RUNNER_RELEASE_ASSETS]).toEqual(['linux-x64', 'linux-arm64'])
      expect(new Set(Object.values(RUNNER_RELEASE.checksums)).size).toBe(2)
    })
  })

  describe('the kit has no section for the limits of the commitment', () => {
    it('holds no seam for one: the limits are a second script, rendered by limits.ts, and the kit only says in what order to run it', () => {
      expect(render(limited)).not.toContain('System limits')
      expect(render(limited)).not.toContain('systemctl')
      expect(render(limited)).not.toContain('CPUQuota')
      expect((limited as unknown as { limits?: unknown }).limits).toBeUndefined()
    })
  })
})
