import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

import { installFakeSsh, type FakeSsh } from '../helpers/fake-ssh'
import { spawnSync } from '../helpers/bounded-child'
import { sandboxGitEnv } from '../helpers/pushed-git-sandbox'

const CLI = resolve(__dirname, '../../../bin/sf.js')
const CANARY = 'AAAACANARYTOKEN0123456789'
const ORIGIN = 'https://github.com/example/project.git'
const POSIX = process.platform !== 'win32'

// #1420 (FR-CIP-006) — `sf ci machine join` through the compiled CLI, in a child with no terminal on either end: what a coding agent and a script see. `gh` is a
// stand-in first on the PATH that answers the visibility of the repository from a file of the spec and logs what it was asked, and `ssh` is the stand-in of the
// other e2e spec, which logs every call: the command must ask GitHub nothing but the visibility, and connect to nothing. No real GitHub, no real machine and no
// real runner is reached, and no token is ever given or read.
const describeOnPosix = POSIX ? describe : describe.skip

describeOnPosix('sf ci machine join through the compiled CLI (#1420)', () => {
  let dir: string
  let project: string
  let fake: FakeSsh
  let ghBin: string

  const COMMITMENT = { maxCores: 2, maxMemoryGb: 4, windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }] }
  const MACHINE = { label: 'build-box', platform: 'linux', arch: 'x64', trusted: false, commitment: COMMITMENT }

  function writeManifest(machines: unknown[]) {
    writeFileSync(
      join(project, '.saasfoundry.json'),
      `${JSON.stringify(
        {
          version: '1.6.0',
          manifestVersion: 5,
          generatedAt: '2026-01-01T00:00:00.000Z',
          structure: 'cli',
          projectName: 'shop',
          workflow: { tool: 'none', workingBranch: 'develop' },
          ci: { resources: { github: {}, local: {}, machines } }
        },
        null,
        2
      )}\n`
    )
  }

  /** What the stand-in `gh` answers for the visibility: `private`, `public`, an answer that is none of them, or `fail` for an exit 1. */
  function visibility(answer: string) {
    writeFileSync(join(dir, 'gh-visibility'), answer)
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'sf-ci-join-e2e-')))
    project = join(dir, 'project')
    mkdirSync(project)
    spawnSync('git', ['init', '-q'], { cwd: project, env: sandboxGitEnv() })
    spawnSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: project, env: sandboxGitEnv() })
    writeManifest([MACHINE])
    fake = installFakeSsh(dir, { scenario: 'linux-vps' })
    ghBin = join(dir, 'fake-gh-bin')
    mkdirSync(ghBin)
    const shim = join(ghBin, 'gh')
    writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(dir, 'gh.log')}"\nanswer=$(cat "${join(dir, 'gh-visibility')}")\n[ "$answer" != fail ] || exit 1\nprintf '%s\\n' "$answer"\n`)
    chmodSync(shim, 0o755)
    visibility('private')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const base = fake.env()
    return { ...base, PATH: `${ghBin}${delimiter}${base.PATH ?? ''}`, ...extra }
  }
  const sf = (args: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, [CLI, 'ci', 'machine', 'join', ...args], { cwd: project, encoding: 'utf8', env: env(extra) })
  const manifest = () => readFileSync(join(project, '.saasfoundry.json'), 'utf8')
  const machines = () => (JSON.parse(manifest()).ci.resources.machines ?? []) as Array<Record<string, unknown>>
  const ghCalls = () => (existsSync(join(dir, 'gh.log')) ? readFileSync(join(dir, 'gh.log'), 'utf8').split('\n').filter(Boolean) : [])
  const everythingSaid = (run: { stdout: string; stderr: string }) => `${run.stdout}\n${run.stderr}`

  describe('--as runner', () => {
    it('prints the change and the kit, writes nothing under --dry-run, asks GitHub only for the visibility, and connects to nothing', () => {
      const before = manifest()
      const run = sf(['build-box', '--as', 'runner', '--dry-run'])

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('build-box joins the CI as a self-hosted runner of this repository')
      expect(run.stdout).toContain('-----8<----- the kit')
      expect(run.stdout).toContain('#!/bin/sh')
      expect(run.stdout).toContain('The kit uses no sudo and installs no service')
      expect(run.stdout).toContain('-----8<----- the limits script')
      expect(manifest()).toBe(before)
      // GitHub is asked for the visibility of the repository, read-only, and nothing else; ssh is never started
      expect(ghCalls()).toEqual(['api --hostname github.com repos/example/project --jq .visibility'])
      expect(fake.calls()).toEqual([])
    })

    it('renders a kit that is valid shell, as the one thing the developer runs, and that holds the repository and the label', () => {
      const run = sf(['build-box', '--as', 'runner', '--dry-run', '--json'])
      expect(run.status).toBe(0)
      const kit = JSON.parse(run.stdout).kit.script as string
      expect(kit.startsWith('#!/bin/sh\n')).toBe(true)
      expect(kit).toContain("KIT_LABEL='build-box'")
      expect(kit).toContain("KIT_REPO_OWNER='example'")
      expect(kit).toContain("KIT_REPO_NAME='project'")
      expect(kit).toContain('SF_RUNNER_TOKEN')
      expect(kit).not.toMatch(/--token/)
      const syntax = spawnSync('/bin/sh', ['-n'], { input: kit, encoding: 'utf8' })
      expect(syntax.status).toBe(0)
    })

    // #1423: a Linux runner gets a second script, as valid shell as the kit, that holds the directives of the commitment and no token
    it('renders the limits script of the commitment as valid shell too, and neither script holds a token or reaches the network', () => {
      const run = sf(['build-box', '--as', 'runner', '--dry-run', '--json'])
      expect(run.status).toBe(0)
      const json = JSON.parse(run.stdout)
      const script = json.limits.script as string
      expect(script.startsWith('#!/bin/sh\n')).toBe(true)
      expect(script).toContain('CPUQuota=200%')
      expect(script).toContain('MemoryMax=4096M')
      expect(script).toContain("SF_UNIT='actions.runner.example-project.build-box.service'")
      const syntax = spawnSync('/bin/sh', ['-n'], { input: script, encoding: 'utf8' })
      expect(syntax.status).toBe(0)
      expect(script).not.toContain('SF_RUNNER_TOKEN')
      expect(script).not.toMatch(/\b(curl|wget|ssh)\b/)
    })

    // #1423 (D2, D10): a Mac and a Windows machine join only through an executor, and the command refuses a runner there before it renders a kit
    it.each([
      ['macos', 'arm64', 'a Mac cannot be held to the cores and the memory its owner commits'],
      ['windows', 'x64', 'a Windows machine cannot be held to the cores and the memory its owner commits']
    ])('refuses a %s machine for a runner (exit 2), before a kit, and still joins it to an executor', (platform, arch, words) => {
      writeManifest([{ label: 'other-box', platform, arch, trusted: false, commitment: COMMITMENT }])
      const before = manifest()
      const refused = sf(['other-box', '--as', 'runner', '--yes'])
      expect(refused.status).toBe(2)
      expect(refused.stderr).toContain(words)
      expect(refused.stderr).toContain('sf ci machine join other-box --as executor')
      expect(refused.stdout).not.toContain('#!/bin/sh')
      expect(manifest()).toBe(before)
      // nothing was asked of GitHub, and nothing was reached over SSH
      expect(ghCalls()).toEqual([])
      expect(fake.calls()).toEqual([])
      const joined = sf(['other-box', '--as', 'executor', '--yes'])
      expect(joined.status).toBe(0)
      expect(machines()[0].via).toBe('executor')
    })

    it('records via: runner once --yes validates it, and nothing else of the manifest, and prints the kit', () => {
      const before = JSON.parse(manifest())
      const run = sf(['build-box', '--as', 'runner', '--yes'])

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('Recorded in .saasfoundry.json: build-box is driven as a self-hosted runner.')
      expect(run.stdout).toContain('-----8<----- the kit')
      expect(machines()).toEqual([{ ...MACHINE, via: 'runner' }])
      const after = JSON.parse(manifest())
      expect({ ...after, ci: undefined }).toEqual({ ...before, ci: undefined })
      expect(after.ci.policy).toBeUndefined()
      expect(after.ci.placement).toBeUndefined()
      // a second run finds it as shown: exit 0, nothing written, the kit again
      const again = sf(['build-box', '--as', 'runner', '--yes'])
      expect(again.status).toBe(0)
      expect(again.stdout).toContain('Writes nothing in .saasfoundry.json: it is recorded as shown.')
      expect(again.stdout).toContain('-----8<----- the kit')
    })

    it('refuses (exit 2) with no validation: no terminal, no --yes; the preview and the kit are printed, nothing is written', () => {
      const before = manifest()
      const run = sf(['build-box', '--as', 'runner'])

      expect(run.status).toBe(2)
      expect(run.stdout).toContain('-----8<----- the kit')
      expect(run.stderr).toMatch(/--yes/)
      expect(manifest()).toBe(before)
    })

    it('refuses with --json too, as JSON, and never asks', () => {
      const run = sf(['build-box', '--as', 'runner', '--json'])

      expect(run.status).toBe(2)
      expect(JSON.parse(run.stdout)).toMatchObject({ joinVersion: 1, as: 'runner', written: false, refused: true, reason: 'unvalidated' })
    })

    it.each([
      ['no flag', []],
      ['--yes', ['--yes']],
      ['--dry-run', ['--dry-run']],
      ['--yes --dry-run --json', ['--yes', '--dry-run', '--json']]
    ])('refuses (exit 2) a public repository with %s, in the words of sf ci generate, and renders and writes nothing', (_name, flags) => {
      visibility('public')
      const before = manifest()
      const run = sf(['build-box', '--as', 'runner', ...flags])

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('build-box is a self-hosted runner and the repository is public: a pull request from a fork runs the workflow file it carries')
      expect(run.stderr).toContain('No option lifts it')
      expect(everythingSaid(run)).not.toContain('#!/bin/sh')
      expect(manifest()).toBe(before)
    })

    it.each([
      ['gh fails', 'fail'],
      ['gh answers something that is no visibility', 'secret']
    ])('refuses (exit 2) when the visibility cannot be read (%s): it is treated as public', (_name, answer) => {
      visibility(answer)
      const before = manifest()
      const run = sf(['build-box', '--as', 'runner', '--yes'])

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('the visibility of the repository could not be read, so it is treated as public')
      expect(everythingSaid(run)).not.toContain('#!/bin/sh')
      expect(manifest()).toBe(before)
    })

    it('refuses a repository whose push remote is not one of github.com (exit 2), before it asks GitHub anything: the remote is read once, and first', () => {
      spawnSync('git', ['remote', 'set-url', 'origin', 'https://git.example.com/example/project.git'], { cwd: project, env: sandboxGitEnv() })
      const run = sf(['build-box', '--as', 'runner', '--yes'])

      expect(run.status).toBe(2)
      expect(everythingSaid(run)).not.toContain('#!/bin/sh')
      expect(machines()[0].via).toBeUndefined()
      expect(ghCalls()).toEqual([])
    })

    // M2 of the review: `[self-hosted, linux]` is satisfied by every Linux runner. The refusal is about the label, so nothing is asked of GitHub before it
    it('refuses a machine under a label that GitHub gives to runners (exit 2), asks GitHub nothing and writes nothing, and joins it to an executor', () => {
      writeManifest([{ ...MACHINE, label: 'linux', platform: 'linux', arch: 'x64' }])
      const before = manifest()
      const run = sf(['linux', '--as', 'runner', '--yes'])

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('the label linux is one that GitHub gives to every self-hosted runner')
      expect(run.stderr).toContain('sf ci machine join linux --as executor')
      expect(everythingSaid(run)).not.toContain('#!/bin/sh')
      expect(manifest()).toBe(before)
      expect(ghCalls()).toEqual([])

      expect(sf(['linux', '--as', 'executor', '--yes']).status).toBe(0)
      expect(machines()[0].via).toBe('executor')
    })

    it('says in the preview and in the JSON to remove the runner before the repository goes public', () => {
      const run = sf(['build-box', '--as', 'runner', '--dry-run', '--json'])
      expect(run.status).toBe(0)
      expect((JSON.parse(run.stdout).notes as string[]).join('\n')).toContain('BEFORE you make the repository public')
      expect(JSON.parse(run.stdout).kit.script).toContain('Remove this runner BEFORE you make the repository public')
    })

    it('refuses a Windows machine for a runner (exit 2) and joins it to an executor', () => {
      writeManifest([{ label: 'win-box', platform: 'windows', trusted: false, commitment: { maxCores: 2 } }])
      const run = sf(['win-box', '--as', 'runner', '--yes'])
      expect(run.status).toBe(2)
      expect(run.stderr).toContain('Windows machine')
      expect(sf(['win-box', '--as', 'executor', '--yes']).status).toBe(0)
      expect(machines()[0].via).toBe('executor')
    })
  })

  describe('--as executor', () => {
    it('records via: executor, says what to declare, asks GitHub nothing and connects to nothing', () => {
      const run = sf(['build-box', '--as', 'executor', '--yes'])

      expect(run.status).toBe(0)
      expect(machines()).toEqual([{ ...MACHINE, via: 'executor' }])
      expect(run.stdout).toContain('Nothing is installed or run on build-box, and this command connects to nothing.')
      expect(run.stdout).toContain('Declare the machine in your executor, under the same label.')
      expect(run.stdout).not.toContain('#!/bin/sh')
      expect(ghCalls()).toEqual([])
      expect(fake.calls()).toEqual([])
    })

    it('is not refused for a public repository, which no code of a fork reaches through it', () => {
      visibility('public')
      expect(sf(['build-box', '--as', 'executor', '--yes']).status).toBe(0)
    })

    // M1 of the review: the runner the kit registered is still registered on GitHub, and takes the jobs that name its label until somebody removes it
    it('says how to remove the runner of a machine that was recorded as one, and to do it before the repository goes public, and removes nothing itself', () => {
      writeManifest([{ ...MACHINE, via: 'runner' }])
      const run = sf(['build-box', '--as', 'executor', '--yes'])

      expect(run.status).toBe(0)
      expect(machines()[0].via).toBe('executor')
      expect(run.stdout).toContain('build-box was recorded as a self-hosted runner')
      expect(run.stdout).toContain('./config.sh remove')
      expect(run.stdout).toContain('Remove it BEFORE you make the repository public')
      expect(run.stdout).toContain('The runner of build-box is not removed')
      expect(ghCalls()).toEqual([])
      expect(fake.calls()).toEqual([])
    })
  })

  describe('a machine that has no commitment', () => {
    it('is refused (exit 2) with the command that records it, for a machine with none and for a label nobody recorded', () => {
      writeManifest([{ label: 'build-box', platform: 'linux', arch: 'x64', trusted: false }])
      const before = manifest()
      const none = sf(['build-box', '--as', 'runner', '--yes'])
      expect(none.status).toBe(2)
      expect(none.stderr).toContain('build-box has no commitment recorded')
      expect(none.stderr).toContain('sf ci machine commit build-box')

      const typed = 'ghp_ThisLooksLikeSecret0123456'
      const unknown = sf([typed, '--as', 'runner', '--yes'])
      expect(unknown.status).toBe(2)
      expect(unknown.stderr).toContain('sf ci machine commit <label>')
      expect(everythingSaid(unknown)).not.toContain(typed)
      expect(manifest()).toBe(before)
      expect(ghCalls()).toEqual([])
    })
  })

  describe('the registration token', () => {
    it.each([
      ['--token=<value>', (token: string) => ['build-box', '--as', 'runner', `--token=${token}`, '--yes']],
      ['--token <value>', (token: string) => ['build-box', '--as', 'runner', '--token', token, '--yes']],
      ['--registration-token=<value>', (token: string) => ['build-box', '--as', 'runner', `--registration-token=${token}`, '--dry-run']],
      ['--registration-token <value>', (token: string) => ['build-box', '--registration-token', token, '--as', 'runner']],
      ['a second word after the label', (token: string) => ['build-box', token, '--as', 'runner', '--yes']],
      ['an option nobody declared, with the token as its value', (token: string) => ['build-box', '--as', 'runner', `--pat=${token}`, '--yes']],
      ['an option nobody declared, with the token apart', (token: string) => ['build-box', '--as', 'runner', '--pat', token, '--yes']],
      ['--as with the token as its value', (token: string) => ['build-box', '--as', token, '--yes']]
    ])('is refused (exit 1) as %s, never said back, never read, and nothing is written, asked or rendered', (_name, args) => {
      const before = manifest()
      const run = sf(args(CANARY))

      expect(run.status).toBe(1)
      expect(everythingSaid(run)).not.toContain(CANARY)
      expect(manifest()).toBe(before)
      expect(everythingSaid(run)).not.toContain('#!/bin/sh')
      expect(ghCalls().join('\n')).not.toContain(CANARY)
      expect(fake.calls()).toEqual([])
    })

    it('says, for a token passed as an option, where it goes instead: the environment of the machine, in the kit', () => {
      const run = sf(['build-box', '--as', 'runner', `--token=${CANARY}`])
      expect(run.stderr).toContain('a registration token is never an argument of this command')
      expect(run.stderr).toContain('SF_RUNNER_TOKEN')
    })

    it('is never read from the environment of the CLI, said, put in JSON or recorded, whichever variable holds one', () => {
      const secrets = { SF_RUNNER_TOKEN: CANARY, GH_TOKEN: CANARY, GITHUB_TOKEN: CANARY, ACTIONS_RUNNER_INPUT_TOKEN: CANARY, RUNNER_TOKEN: CANARY }
      for (const flags of [['--dry-run'], ['--dry-run', '--json'], ['--yes'], ['--yes', '--json'], ['--help']]) {
        const run = sf(['build-box', '--as', 'runner', ...flags], secrets)
        expect(everythingSaid(run)).not.toContain(CANARY)
        expect(manifest()).not.toContain(CANARY)
        expect(ghCalls().join('\n')).not.toContain(CANARY)
      }
    })

    it('is not an option the help lists, and the help says where the token goes', () => {
      const run = sf(['--help'])
      expect(run.status).toBe(0)
      expect(run.stdout).toContain('--as <how>')
      expect(run.stdout).toContain('SF_RUNNER_TOKEN')
      expect(run.stdout).not.toMatch(/--token|--registration-token/)
    })
  })

  describe('what it keeps out of its output', () => {
    it('says no address, user, path of this computer, host name or SSH alias, and no character that moves a terminal', () => {
      for (const args of [
        ['build-box', '--as', 'runner', '--dry-run'],
        ['build-box', '--as', 'executor', '--dry-run'],
        ['build-box', '--as', 'runner', '--dry-run', '--json']
      ]) {
        const run = sf(args)
        const text = everythingSaid(run)
        expect(text).not.toContain(dir)
        expect(text).not.toContain(process.env.HOME ?? '\u0000no-home')
        expect(text).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/)
        expect(text).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/)
        // a script may hold a line break, a tab and a character that is not one for a terminal; never an escape, a control or a bidirectional character
        expect(text).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/)
      }
    })
  })
})
