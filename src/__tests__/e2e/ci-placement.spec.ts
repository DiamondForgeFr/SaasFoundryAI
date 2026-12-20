import { spawnSync } from '../helpers/bounded-child'
import { readFileSync } from 'fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { delimiter, join, resolve } from 'path'
import Ajv from 'ajv'
import addFormats from 'ajv-formats'

const CLI_ROOT = resolve(__dirname, '../../..')
const schema = JSON.parse(readFileSync(join(CLI_ROOT, 'schemas/saasfoundry-manifest.schema.json'), 'utf8'))
const ajv = new Ajv({ allErrors: true, strict: false })
addFormats(ajv)
const validate = ajv.compile(schema)

const DEFAULT_CI = {
  resources: { github: {}, local: {} },
  policy: { mode: 'fixed' },
  placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' }
}

// #1415 (FR-CIP-001) — `sf ci placement`, `sf ci resources list` and `sf ci policy set` through the compiled CLI, in a child with no terminal on either end:
// what a coding agent and a script see. The command that writes shows the placement first, and writes only on the validation it was given.
describe('sf ci placement, resources and policy through the compiled CLI (#1415)', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sf-ci-placement-'))
    spawnSync('git', ['init', '-q'], { cwd: tempDir, encoding: 'utf8' })
    await writeManifest({ ci: DEFAULT_CI })
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  const manifestPath = () => join(tempDir, '.saasfoundry.json')
  const writeManifest = (extra: Record<string, unknown>) =>
    writeFile(manifestPath(), `${JSON.stringify({ version: '1.0.0', generatedAt: '2026-01-01T00:00:00.000Z', structure: 'cli', projectName: 'external', manifestVersion: 5, ...extra }, null, 2)}\n`)
  const manifest = async () => JSON.parse(await readFile(manifestPath(), 'utf8'))
  const ci = (...args: string[]) => spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'ci', ...args], { cwd: tempDir, encoding: 'utf8', env: { ...process.env, SF_SKILL_NO_WARN: '1' } })

  describe('sf ci placement', () => {
    it('says where each kind of work runs and why, and exits 0', () => {
      const run = ci('placement')

      expect(run.status).toBe(0)
      expect(run.stdout).toMatch(/agent tests while coding\s+local/)
      expect(run.stdout).toMatch(/pull-request-ready check\s+local/)
      expect(run.stdout).toMatch(/nightly full suites\s+github/)
      expect(run.stdout).toMatch(/release builds\s+github/)
    })

    it('gives the same as a versioned object with --json', () => {
      const run = ci('placement', '--json')

      expect(run.status).toBe(0)
      const view = JSON.parse(run.stdout)
      expect(view.placementVersion).toBe(1)
      expect(view.issues).toEqual([])
    })

    it('reads the default of a project that records nothing, and exits 0', async () => {
      await writeManifest({})

      const run = ci('placement')

      expect(run.status).toBe(0)
      expect(run.stdout).toMatch(/nightly full suites\s+github/)
    })

    it('prints what does not hold with its remediation, reads the default, and still exits 0', async () => {
      await writeManifest({ ci: { placement: { prReady: 'mac-mini' } } })

      const run = ci('placement')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('ci.placement.prReady is "mac-mini", which is not a declared resource')
      expect(run.stdout).toMatch(/pull-request-ready check\s+local/)
    })

    it('stops with exit 1 when the manifest is not JSON, and does not read a default from nothing', async () => {
      await writeFile(manifestPath(), '{ not json')

      const run = ci('placement')

      expect(run.status).toBe(1)
      expect(run.stderr).toContain('.saasfoundry.json is not valid JSON')
    })

    it('stops with exit 1 when the checkout has no manifest', async () => {
      await rm(manifestPath())

      const run = ci('placement')

      expect(run.status).toBe(1)
      expect(run.stderr).toContain('there is no .saasfoundry.json in this checkout')
    })
  })

  describe('sf ci resources list', () => {
    it('lists GitHub and this computer, and says that no machine is lent', () => {
      const run = ci('resources', 'list')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('github')
      expect(run.stdout).toContain('local')
      expect(run.stdout).toContain('No machine is lent to the CI.')
    })

    it('lists a declared machine with what it commits, as a versioned object with --json, and never an address', async () => {
      await writeManifest({
        ci: { ...DEFAULT_CI, resources: { github: { plan: 'free' }, local: {}, machines: [{ label: 'mac-mini', platform: 'macos', arch: 'arm64', trusted: true, commitment: { maxCores: 4 } }] } }
      })

      const run = ci('resources', 'list', '--json')

      expect(run.status).toBe(0)
      const view = JSON.parse(run.stdout)
      expect(view.resourcesVersion).toBe(1)
      expect(JSON.stringify(view)).toContain('mac-mini')
      expect(run.stdout).not.toMatch(/https?:|ssh|@/)
    })
  })

  describe('sf ci policy set', () => {
    it('shows the placement, writes nothing and exits 2 with no --yes and no terminal', async () => {
      const before = await readFile(manifestPath(), 'utf8')

      const run = ci('policy', 'set', 'fixed', 'github')

      expect(run.status).toBe(2)
      expect(run.stdout).toContain('Policy: fixed on github')
      expect(run.stdout).toMatch(/agent tests while coding\s+local\s+-> github/)
      expect(run.stderr).toContain('the developer validates the placement above')
      expect(await readFile(manifestPath(), 'utf8')).toBe(before)
    })

    it('shows the placement and writes nothing with --dry-run, even with --yes', async () => {
      const before = await readFile(manifestPath(), 'utf8')

      const run = ci('policy', 'set', 'fixed', 'github', '--dry-run', '--yes')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('Policy: fixed on github')
      expect(await readFile(manifestPath(), 'utf8')).toBe(before)
    })

    it('writes the policy and the placement with --yes, keeps every other key, and the manifest still validates against the schema', async () => {
      const run = ci('policy', 'set', 'fixed', 'github', '--yes')

      expect(run.status).toBe(0)
      const written = await manifest()
      expect(written.ci.policy).toEqual({ mode: 'fixed', resource: 'github' })
      expect(written.ci.placement).toEqual({ agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' })
      expect(written.ci.resources).toEqual(DEFAULT_CI.resources)
      expect(written.projectName).toBe('external')
      expect(written.manifestVersion).toBe(5)
      expect(validate(written)).toBe(true)
    })

    it('is then what sf ci placement reports, as chosen by the policy', async () => {
      ci('policy', 'set', 'fixed', 'github', '--yes')

      const run = ci('placement')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('policy: fixed on github')
    })

    it('keeps the overflow a project declared', async () => {
      await writeManifest({ ci: { ...DEFAULT_CI, overflow: { to: 'github', when: 'loaded' } } })

      const run = ci('policy', 'set', 'fixed', 'github', '--yes')

      expect(run.status).toBe(0)
      expect((await manifest()).ci.overflow).toEqual({ to: 'github', when: 'loaded' })
    })

    it('has nothing to write on a second run, and says so', async () => {
      ci('policy', 'set', 'fixed', 'github', '--yes')
      const first = await readFile(manifestPath(), 'utf8')

      const run = ci('policy', 'set', 'fixed', 'github', '--yes')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('Already the placement')
      expect(await readFile(manifestPath(), 'utf8')).toBe(first)
    })

    it('puts the work on a machine that ci.resources declares', async () => {
      await writeManifest({ ci: { ...DEFAULT_CI, resources: { github: {}, local: {}, machines: [{ label: 'mac-mini', platform: 'macos', trusted: true }] } } })

      const run = ci('policy', 'set', 'fixed', 'mac-mini', '--yes')

      expect(run.status).toBe(0)
      expect((await manifest()).ci.placement).toEqual({ agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-mini' })
    })

    it('refuses with exit 2 a resource that is not declared, and writes nothing', async () => {
      const before = await readFile(manifestPath(), 'utf8')

      const run = ci('policy', 'set', 'fixed', 'mac-mini', '--yes')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('mac-mini is not a declared resource')
      expect(await readFile(manifestPath(), 'utf8')).toBe(before)
    })

    it.each([
      ['auto', 'github'],
      ['sometimes', 'github'],
      ['fixed', undefined]
    ])('refuses with exit 2 the mode %s with the resource %s, and writes nothing', async (mode, resource) => {
      const before = await readFile(manifestPath(), 'utf8')

      const run = ci('policy', 'set', mode, ...(resource ? [resource] : []), '--yes')

      expect(run.status).toBe(2)
      expect(await readFile(manifestPath(), 'utf8')).toBe(before)
    })

    it('refuses with exit 2 a ci block that does not hold, and writes nothing', async () => {
      await writeManifest({ ci: { resources: { machines: 'mac-mini' } } })
      const before = await readFile(manifestPath(), 'utf8')

      const run = ci('policy', 'set', 'fixed', 'github', '--yes')

      expect(run.status).toBe(2)
      expect(await readFile(manifestPath(), 'utf8')).toBe(before)
    })

    // AC-4, the case the review of #1477 reproduced against the build: an address or a credential beside the resources
    it.each([
      ['local', { local: { host: '10.0.0.5' } }, 'ci.resources.local carries "host"', 1],
      ['github', { github: { token: '10.0.0.5' } }, 'ci.resources.github carries "token"', 1],
      ['a commitment', { machines: [{ label: 'mac-mini', platform: 'macos', trusted: true, commitment: { sshHost: '10.0.0.5', password: '10.0.0.5' } }] }, 'carries "sshHost"', 2]
    ])('refuses with exit 2 a key beside %s that the manifest never holds, names it, never echoes its value, and writes nothing', async (_where, resources, expected, count) => {
      await writeManifest({ ci: { resources } })
      const before = await readFile(manifestPath(), 'utf8')

      const run = ci('policy', 'set', 'fixed', 'github', '--yes')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain(expected)
      expect(run.stdout + run.stderr).not.toContain('10.0.0.5')
      expect(await readFile(manifestPath(), 'utf8')).toBe(before)

      const placement = ci('placement', '--json')
      expect(placement.status).toBe(0)
      expect(JSON.parse(placement.stdout).issues).toHaveLength(count)
      expect(placement.stdout).not.toContain('10.0.0.5')
    })

    // #1479: the same refusal for a key of ci itself, of the policy and of the overflow, which the command would otherwise write back as recorded
    it('refuses with exit 2 a key that ci, its policy or its overflow never holds, names each, never echoes a value, and writes nothing', async () => {
      await writeManifest({ ci: { ...DEFAULT_CI, token: '10.0.0.5', policy: { mode: 'fixed', host: '10.0.0.5' }, overflow: { to: 'github', when: 'loaded', host: '10.0.0.5' } } })
      const before = await readFile(manifestPath(), 'utf8')

      const run = ci('policy', 'set', 'fixed', 'github', '--yes')

      expect(run.status).toBe(2)
      for (const expected of ['ci carries "token"', 'ci.policy carries "host"', 'ci.overflow carries "host"']) expect(run.stderr).toContain(expected)
      expect(run.stdout + run.stderr).not.toContain('10.0.0.5')
      expect(await readFile(manifestPath(), 'utf8')).toBe(before)
    })

    it('stops with exit 1 when the checkout has no manifest', async () => {
      await rm(manifestPath())

      const run = ci('policy', 'set', 'fixed', 'github', '--yes')

      expect(run.status).toBe(1)
    })

    it('refuses --json without --yes with exit 2, after printing the preview as refused, and writes nothing', async () => {
      const before = await readFile(manifestPath(), 'utf8')

      const run = ci('policy', 'set', 'fixed', 'github', '--json')

      expect(run.status).toBe(2)
      expect(JSON.parse(run.stdout)).toMatchObject({ policyVersion: 1, written: false, refused: true })
      expect(await readFile(manifestPath(), 'utf8')).toBe(before)
    })

    it('gives a versioned object with --json and --dry-run', () => {
      const run = ci('policy', 'set', 'fixed', 'github', '--dry-run', '--json')

      expect(run.status).toBe(0)
      expect(JSON.parse(run.stdout)).toMatchObject({ policyVersion: 1, written: false })
    })
  })

  // #1416 (FR-CIP-002) — the hard constraints through the compiled CLI. The visibility of the repository comes from GitHub, so a `gh` that answers (or that
  // does not) is put first on the PATH of the child: no spec asks GitHub anything, and nothing here depends on the account of whoever runs it.
  describe('the hard constraints (#1416)', () => {
    // the repository is the one the project pushes to: the shim records what it was asked, and the fake remote names a repository that does not exist
    beforeEach(() => {
      spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd: tempDir, encoding: 'utf8' })
    })
    const shim = async (body: string) => {
      const dir = join(tempDir, 'shim')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'gh'), `#!/bin/sh\necho "$@" > "$(dirname "$0")/asked.txt"\n${body}\n`, { mode: 0o755 })
      return dir
    }
    const asked = () => readFile(join(tempDir, 'shim', 'asked.txt'), 'utf8')
    const withGh = async (body: string, ...args: string[]) => {
      const dir = await shim(body)
      return spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'ci', ...args], {
        cwd: tempDir,
        encoding: 'utf8',
        env: { ...process.env, SF_SKILL_NO_WARN: '1', PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` }
      })
    }
    const answering = (visibility: string) => `echo ${visibility}`
    const unreachable = 'echo "none of the git remotes configured for this repository point to a known GitHub host" >&2\nexit 1'
    const machines = [
      { label: 'mac-mini', platform: 'macos', arch: 'arm64', trusted: false },
      { label: 'mac-studio', platform: 'macos', arch: 'arm64', trusted: true }
    ]
    const signing = { release: { secrets: true, platform: 'macos' } }
    const withNeeds = (extra: Record<string, unknown> = {}) => ({ ci: { ...DEFAULT_CI, resources: { github: {}, local: {}, machines }, needs: signing, ...extra } })

    // AC-1
    it('puts the pull requests from a fork of a public repository on GitHub, and says what it read', async () => {
      const run = await withGh(answering('public'), 'placement')

      expect(run.status).toBe(0)
      expect(run.stdout).toMatch(/from a fork\s+github\s+constraint: fork-pr-public: a pull request from a fork of a public repository/)
      expect(run.stdout).toContain('Repository: public (read from GitHub)')
    })

    it('asks GitHub about the repository the project pushes to, by its name, never through the placeholder gh resolves with its own default', async () => {
      const run = await withGh(answering('public'), 'placement')

      expect(run.status).toBe(0)
      expect((await asked()).trim()).toBe('api --hostname github.com repos/acme/widgets --jq .visibility')
    })

    it('asks nobody, and treats the repository as public, when the push remote is not a GitHub repository', async () => {
      spawnSync('git', ['remote', 'set-url', 'origin', 'https://git.example.com/acme/widgets.git'], { cwd: tempDir, encoding: 'utf8' })

      const run = await withGh(answering('private'), 'placement')

      expect(run.status).toBe(0)
      await expect(asked()).rejects.toThrow()
      expect(run.stdout).toContain('Repository: visibility not read')
      expect(run.stdout).toMatch(/from a fork\s+github/)
    })

    it('shows no fork row on a private repository', async () => {
      const run = await withGh(answering('private'), 'placement')

      expect(run.status).toBe(0)
      expect(run.stdout).not.toContain('from a fork')
      expect(run.stdout).toContain('Repository: private (read from GitHub)')
    })

    it('treats a repository it cannot read as public, says so, and still exits 0', async () => {
      const run = await withGh(unreachable, 'placement', '--json')

      expect(run.status).toBe(0)
      const view = JSON.parse(run.stdout)
      expect(view.context).toMatchObject({ visibilitySource: 'unknown' })
      expect(view.forkPullRequests).toMatchObject({ resource: 'github', reason: { type: 'constraint' } })
      expect(view.forkPullRequests.reason.detail).toContain('visibility not read: treated as public')
    })

    it('says in the issues, as a state issue, that the pull requests from a fork of a public repository have nowhere to run when the check needs secrets and GitHub does not keep them', async () => {
      await writeManifest({
        ci: { ...DEFAULT_CI, resources: { github: {}, local: {}, machines }, needs: { prReady: { secrets: true } }, placement: { ...DEFAULT_CI.placement, prReady: 'mac-studio' } }
      })

      const run = await withGh(answering('public'), 'placement', '--json')

      expect(run.status).toBe(0)
      const view = JSON.parse(run.stdout)
      expect(view.forkPullRequests).toMatchObject({ resource: null, reason: { type: 'unplaced' } })
      expect(view.issues).toEqual([expect.objectContaining({ path: 'ci.placement.forkPullRequests', kind: 'state', issue: expect.stringContaining('Pull requests from a fork cannot be placed') })])
    })

    // AC-2
    it('moves a release that signs to the trusted machine of the platform, and names the constraint, before it writes anything', async () => {
      await writeManifest(withNeeds())
      const before = await readFile(manifestPath(), 'utf8')

      const run = await withGh(answering('private'), 'policy', 'set', 'fixed', 'mac-mini', '--dry-run')

      expect(run.status).toBe(0)
      expect(run.stdout).toMatch(/release builds\s+mac-studio\s+\(.*constraint: secrets-trusted: this work needs secrets, and mac-mini is not trusted; moved from mac-mini\)/)
      expect(await readFile(manifestPath(), 'utf8')).toBe(before)
    })

    it('writes the placement as resolved, and the manifest still validates against the schema with the needs and the trust of GitHub', async () => {
      await writeManifest(withNeeds({ resources: { github: { plan: 'free', trusted: false }, local: {}, machines } }))

      const run = await withGh(answering('private'), 'policy', 'set', 'fixed', 'mac-mini', '--yes')

      expect(run.status).toBe(0)
      const written = await manifest()
      expect(written.ci.placement).toEqual({ agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-studio' })
      expect(written.ci.needs).toEqual(signing)
      expect(JSON.stringify(written)).not.toContain('fork')
      expect(validate(written)).toBe(true)
    })

    it('keeps a release that signs on GitHub when the project says GitHub keeps its secrets', async () => {
      await writeManifest(withNeeds({ resources: { github: { trusted: true }, local: {}, machines } }))

      const run = await withGh(answering('private'), 'policy', 'set', 'fixed', 'github', '--yes')

      expect(run.status).toBe(0)
      expect((await manifest()).ci.placement.release).toBe('github')
    })

    it('refuses with exit 2, after the preview, a policy that leaves a kind no resource, writes nothing, and says what to declare', async () => {
      await writeManifest({ ci: { ...DEFAULT_CI, needs: signing } })
      const before = await readFile(manifestPath(), 'utf8')

      const run = await withGh(answering('private'), 'policy', 'set', 'fixed', 'github', '--yes')

      expect(run.status).toBe(2)
      expect(run.stdout).toMatch(/release builds\s+none\s+\(.*unplaced: secrets-trusted:/)
      expect(run.stderr).toContain('release builds cannot be placed')
      expect(run.stderr).toContain('Declare a trusted macos machine in ci.resources.machines, or set ci.resources.github.trusted to true')
      expect(await readFile(manifestPath(), 'utf8')).toBe(before)
    })

    it('refuses it as JSON too, with the kinds that cannot be placed, and prints nothing else', async () => {
      await writeManifest({ ci: { ...DEFAULT_CI, needs: signing } })

      const run = await withGh(answering('private'), 'policy', 'set', 'fixed', 'github', '--dry-run', '--json')

      expect(run.status).toBe(2)
      expect(JSON.parse(run.stdout)).toMatchObject({ policyVersion: 1, written: false, refused: true, unplaced: ['release'] })
    })

    // AC-3
    it('names the constraint that moved a kind on every read of the placement it recorded, and reports no issue', async () => {
      await writeManifest(withNeeds({ placement: { agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-studio' }, policy: { mode: 'fixed', resource: 'mac-mini' } }))

      const run = await withGh(answering('private'), 'placement', '--json')

      expect(run.status).toBe(0)
      const view = JSON.parse(run.stdout)
      expect(view.issues).toEqual([])
      expect(view.kinds.find((kind: { kind: string }) => kind.kind === 'release')).toMatchObject({
        resource: 'mac-studio',
        reason: { type: 'constraint', detail: 'secrets-trusted: this work needs secrets, and mac-mini is not trusted; moved from mac-mini' }
      })
    })

    it('reports a recorded kind that no longer meets the constraints, and shows where they put it now', async () => {
      await writeManifest(withNeeds({ placement: { agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-mini' }, policy: { mode: 'fixed', resource: 'mac-mini' } }))

      const run = await withGh(answering('private'), 'placement')

      expect(run.status).toBe(0)
      expect(run.stdout).toMatch(/release builds\s+mac-studio/)
      expect(run.stdout).toContain('ci.placement.release is "mac-mini", which is not what fixed on mac-mini gives now (mac-studio)')
    })
  })
})
