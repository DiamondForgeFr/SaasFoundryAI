import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setCiNeeds, type NeedsSetOptions } from '../../../ci/needs-set'
import { CiPlacementError } from '../../../ci/placement-record'
import { setCiPolicy, type PolicySetDeps, type PolicySetOptions } from '../../../ci/policy-set'

// #1425 — `sf ci policy set-needs` records what a kind of work needs (secrets, a platform) and whether GitHub keeps the secrets, the two facts the hard constraints read
// and that no command wrote: without them, `sf ci policy set fixed <untrusted machine>` moved the release builds there without a word. Same terms as `policy set`:
// previewed, validated by the developer (`--yes` or a prompt), locked against a manifest that changed, and `--json` never asks. `policy set` warns when a kind moves to
// a machine that is not trusted with secrets while nothing says whether it needs them.

const base = { version: '1.5.0', project: { name: 'app' }, manifestVersion: 5 }
const DEFAULT_CI = {
  resources: { github: {}, local: {} },
  policy: { mode: 'fixed' },
  placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' }
}
const BOX = { label: 'box', platform: 'linux', trusted: false }
const WITH_BOX = { ...DEFAULT_CI, resources: { ...DEFAULT_CI.resources, machines: [BOX] } }

describe('sf ci policy set-needs (#1425)', () => {
  let root: string
  let output: string[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-ci-needs-'))
    output = []
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const manifestPath = () => join(root, '.saasfoundry.json')
  const writeManifest = (value: unknown) => writeFile(manifestPath(), `${JSON.stringify(value, null, 2)}\n`)
  const manifestText = () => readFile(manifestPath(), 'utf8')
  const ciNow = async () => (JSON.parse(await manifestText()) as { ci?: Record<string, unknown> }).ci

  const deps = (interactive = false, answer = true): PolicySetDeps & { asked: string[] } => {
    const asked: string[] = []
    return {
      interactive,
      asked,
      confirm: async (message) => {
        asked.push(message)
        return answer
      },
      out: (text) => output.push(text),
      err: () => undefined
    }
  }
  const needs = (kind: string | undefined, options: NeedsSetOptions, dependencies = deps()) => setCiNeeds({ root, kind, options }, dependencies)
  const policy = (resource: string, options: PolicySetOptions) => setCiPolicy({ root, mode: 'fixed', resource, options }, deps())
  const refusal = async (promise: Promise<unknown>): Promise<CiPlacementError> => {
    const error = await promise.then(
      () => undefined,
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(CiPlacementError)
    return error as CiPlacementError
  }

  it('shows the need and where the work then runs, and writes nothing on a dry run', async () => {
    await writeManifest({ ...base, ci: WITH_BOX })
    const before = await manifestText()
    expect(await needs('release', { secrets: true, dryRun: true })).toBe('previewed')
    const text = output.join('\n')
    expect(text).toContain('release builds')
    expect(text).toContain('secrets   not recorded -> yes')
    expect(text).toContain('Writes ci.needs in .saasfoundry.json')
    expect(await manifestText()).toBe(before)
  })

  it('records it on --yes, and nothing else of the manifest', async () => {
    await writeManifest({ ...base, ci: WITH_BOX })
    expect(await needs('release', { secrets: true, platform: 'linux', yes: true })).toBe('written')
    expect(await ciNow()).toEqual({ ...WITH_BOX, needs: { release: { secrets: true, platform: 'linux' } } })
  })

  it('records an answer of no, so that it is known that the question was asked', async () => {
    await writeManifest({ ...base, ci: WITH_BOX })
    await needs('nightly', { secrets: false, yes: true })
    expect((await ciNow())?.needs).toEqual({ nightly: { secrets: false } })
  })

  it('records GitHub as trusted with the secrets, without a kind', async () => {
    await writeManifest({ ...base, ci: WITH_BOX })
    await needs(undefined, { githubTrusted: true, yes: true })
    expect((await ciNow())?.resources).toEqual({ ...WITH_BOX.resources, github: { trusted: true } })
  })

  it('keeps the other needs, and --platform any takes the platform away', async () => {
    await writeManifest({ ...base, ci: { ...WITH_BOX, needs: { release: { secrets: true, platform: 'macos' } } } })
    await needs('release', { platform: 'any', yes: true })
    expect((await ciNow())?.needs).toEqual({ release: { secrets: true } })
  })

  // GitHub is not trusted when nothing records it: saying so changes nothing, and nothing is written
  it.each([
    ['nothing records the trust', { ...base, ci: WITH_BOX }],
    ['the project has no ci block', base]
  ])('writes nothing on --no-github-trusted when %s, and says that nothing changes', async (_name, manifest) => {
    await writeManifest(manifest)
    const before = await manifestText()
    expect(await needs(undefined, { githubTrusted: false, yes: true })).toBe('unchanged')
    const text = output.join('\n')
    expect(text).toContain('GitHub trusted with the secrets of the jobs: no (unchanged)')
    expect(text).toContain('Nothing changes: nothing to write.')
    expect(text).not.toContain('Writes ')
    expect(await manifestText()).toBe(before)
  })

  it('writes the need alone when the trust given with it changes nothing', async () => {
    await writeManifest({ ...base, ci: WITH_BOX })
    await needs('release', { secrets: true, githubTrusted: false, yes: true })
    expect(output.join('\n')).toContain('Writes ci.needs in .saasfoundry.json, and records no placement.')
    expect(await ciNow()).toEqual({ ...WITH_BOX, needs: { release: { secrets: true } } })
  })

  it('takes a recorded trust back on --no-github-trusted', async () => {
    await writeManifest({ ...base, ci: { ...WITH_BOX, resources: { ...WITH_BOX.resources, github: { trusted: true } } } })
    await needs(undefined, { githubTrusted: false, yes: true })
    expect(output.join('\n')).toContain('Writes ci.resources.github.trusted in .saasfoundry.json')
    expect((await ciNow())?.resources).toEqual({ ...WITH_BOX.resources, github: { trusted: false } })
  })

  // an architecture was recorded for the platform it stands beside: it says nothing about another one
  it('drops the architecture recorded for the former platform when the platform changes', async () => {
    await writeManifest({ ...base, ci: { ...WITH_BOX, needs: { release: { platform: 'linux', arch: 'arm64' } } } })
    await needs('release', { platform: 'macos', yes: true })
    expect(output.join('\n')).toContain('platform  linux arm64 -> macos')
    expect((await ciNow())?.needs).toEqual({ release: { platform: 'macos' } })
  })

  it('keeps the architecture when the platform is the same', async () => {
    await writeManifest({ ...base, ci: { ...WITH_BOX, needs: { release: { platform: 'linux', arch: 'arm64' } } } })
    expect(await needs('release', { platform: 'linux', yes: true })).toBe('unchanged')
    await needs('release', { platform: 'linux', secrets: true, yes: true })
    expect((await ciNow())?.needs).toEqual({ release: { platform: 'linux', arch: 'arm64', secrets: true } })
  })

  it('writes a project that has no ci block yet with the need alone', async () => {
    await writeManifest(base)
    await needs('release', { secrets: true, yes: true })
    expect(await ciNow()).toEqual({ needs: { release: { secrets: true } } })
  })

  it('says that a placement the need no longer allows is to be recorded again, and records no placement', async () => {
    await writeManifest({ ...base, ci: { ...WITH_BOX, policy: { mode: 'fixed', resource: 'box' }, placement: { agentTests: 'box', prReady: 'box', nightly: 'box', release: 'box' } } })
    await needs('release', { secrets: true, dryRun: true })
    expect(output.join('\n')).toContain('sf ci policy set fixed')
  })

  it('refuses without a validation, with exit 2, and asks at a terminal', async () => {
    await writeManifest({ ...base, ci: WITH_BOX })
    const before = await manifestText()
    expect((await refusal(needs('release', { secrets: true }))).exitCode).toBe(2)
    expect((await refusal(needs('release', { secrets: true, json: true }, deps(true)))).exitCode).toBe(2)
    const no = deps(true, false)
    expect(await needs('release', { secrets: true }, no)).toBe('declined')
    expect(no.asked).toHaveLength(1)
    expect(await manifestText()).toBe(before)
  })

  it.each([
    ['a kind it does not know', 'tokens-123', { secrets: true }],
    ['a platform it does not know', 'release', { platform: 'beos' }],
    ['secrets with no kind', undefined, { secrets: true }],
    ['a kind with nothing to record', 'release', {}],
    ['nothing at all', undefined, {}]
  ])('refuses %s with exit 1, and never says it back', async (_name, kind, options) => {
    await writeManifest({ ...base, ci: WITH_BOX })
    const error = await refusal(needs(kind as string | undefined, { ...(options as NeedsSetOptions), yes: true }))
    expect(error.exitCode).toBe(1)
    expect(`${error.message} ${error.remediation}`).not.toContain('tokens-123')
  })

  it('writes nothing when the block changed since the preview', async () => {
    await writeManifest({ ...base, ci: WITH_BOX })
    const changing = deps(true)
    changing.confirm = async () => {
      await writeManifest({ ...base, ci: { ...WITH_BOX, overflow: { to: 'github', when: 'loaded' } } })
      return true
    }
    const error = await refusal(needs('release', { secrets: true }, changing))
    expect(error.exitCode).toBe(1)
    expect(error.remediation).toContain('sf ci policy set-needs')
    expect((await ciNow())?.needs).toBeUndefined()
  })

  it('has a versioned JSON of the need, of GitHub and of where each kind then runs', async () => {
    await writeManifest({ ...base, ci: WITH_BOX })
    await needs('release', { secrets: true, githubTrusted: true, dryRun: true, json: true })
    expect(JSON.parse(output.join('\n'))).toMatchObject({
      needsVersion: 1,
      kind: 'release',
      need: { before: {}, after: { secrets: true } },
      githubTrusted: { before: false, after: true },
      placement: expect.arrayContaining([expect.objectContaining({ kind: 'release', to: 'github' })]),
      written: false
    })
  })

  describe('sf ci policy set, when a kind moves to a machine not trusted with secrets', () => {
    it('warns of each kind nothing says needs secrets or not, in the text and in the JSON', async () => {
      await writeManifest({ ...base, ci: WITH_BOX })
      await policy('box', { dryRun: true })
      expect(output.join('\n')).toContain('Nothing says whether these kinds need secrets')
      expect(output.join('\n')).toMatch(/release builds +-> box +sf ci policy set-needs release --secrets \(or --no-secrets\)/)
      output = []
      await policy('box', { dryRun: true, json: true })
      expect((JSON.parse(output.join('\n')) as { secretsUnanswered?: string[] }).secretsUnanswered).toEqual(['agentTests', 'prReady', 'nightly', 'release'])
    })

    it('says nothing once each kind has an answer, or when the machine is trusted', async () => {
      await writeManifest({ ...base, ci: { ...WITH_BOX, needs: { agentTests: { secrets: false }, prReady: { secrets: false }, nightly: { secrets: false }, release: { secrets: false } } } })
      await policy('box', { dryRun: true, json: true })
      expect(JSON.parse(output.join('\n'))).not.toHaveProperty('secretsUnanswered')
      output = []
      await writeManifest({ ...base, ci: { ...DEFAULT_CI, resources: { ...DEFAULT_CI.resources, machines: [{ ...BOX, trusted: true }] } } })
      await policy('box', { dryRun: true })
      expect(output.join('\n')).not.toContain('Nothing says whether')
    })
  })
})
