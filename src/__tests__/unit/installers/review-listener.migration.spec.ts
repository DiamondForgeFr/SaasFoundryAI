import { existsSync } from 'fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { harnessInstallerMeta } from '../../../installers/harness.installer'
import { REVIEW_LISTENER_PATH, SHIPPED_TARGET_REVIEW_LISTENERS, harnessMigrations, moveReviewListenerToPullRequest } from '../../../installers/harness.migrations'
import type { SaaSFoundryManifest } from '../../../types'
import { hashFileContent } from '../../../utils'

const ROOT = resolve(__dirname, '../../../..')
const FIXTURES = resolve(ROOT, 'src/__tests__/fixtures/review-listener')
const TEMPLATE = resolve(ROOT, 'scaffolds/skills-templates/workflow/github/pr-review-sync.yml')
const SIDECAR = `${REVIEW_LISTENER_PATH}.saasfoundry.new`

const harnessManifest = (overrides: Partial<SaaSFoundryManifest> = {}): SaaSFoundryManifest => ({
  version: '1.5.0',
  generatedAt: '2026-12-08T00:00:00Z',
  structure: 'cli',
  projectName: 'acme',
  modules: { harness: { version: 6, managed: true } },
  workflow: { tool: 'github-projects' },
  fileHashes: {},
  ...overrides
})

const scaffoldManifest = (): SaaSFoundryManifest =>
  harnessManifest({
    structure: 'monorepo',
    modules: { email: { provider: 'none', version: 2 }, s3Setup: 'manual', dbSetup: 'manual', includeAnalytics: false, advancedSkills: [], harness: { version: 6, managed: true } }
  })

// #1409 — GitHub blocks pull_request_target in public repositories by default since 2026-12-02
describe('harness migration v6 → v7: move-review-listener-to-pull-request', () => {
  let dir: string
  let logSpy: jest.SpyInstance
  let template: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-review-listener-'))
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    template = await readFile(TEMPLATE, 'utf8')
  })

  afterEach(async () => {
    logSpy.mockRestore()
    await rm(dir, { recursive: true, force: true })
  })

  const listener = (path = REVIEW_LISTENER_PATH) => readFile(join(dir, path), 'utf8')
  const putListener = async (content: string) => {
    await mkdir(join(dir, '.github/workflows'), { recursive: true })
    await writeFile(join(dir, REVIEW_LISTENER_PATH), content)
  }
  const fixture = (release: string) => readFile(join(FIXTURES, `pr-review-sync.${release}.yml.fixture`), 'utf8')
  const output = () => logSpy.mock.calls.flat().join('\n')

  it('closes the harness chain at v7', () => {
    expect(harnessMigrations.at(-1)).toBe(moveReviewListenerToPullRequest)
    expect(moveReviewListenerToPullRequest).toMatchObject({ from: 6, to: 7, name: 'move-review-listener-to-pull-request' })
    expect(harnessInstallerMeta.currentVersion).toBe(7)
  })

  it('recognises the listeners releases 1.0.0 and 1.5.0 deposited, and never the one it writes', async () => {
    for (const release of ['v1.0.0', 'v1.5.0']) expect(SHIPPED_TARGET_REVIEW_LISTENERS).toContain(hashFileContent(await fixture(release)))
    expect(SHIPPED_TARGET_REVIEW_LISTENERS).not.toContain(hashFileContent(template))
    expect(template).not.toMatch(/^\s*pull_request_target:/m)
  })

  it.each(['v1.0.0', 'v1.5.0'])('replaces the unedited %s listener in place with the pull_request one, and a second run changes nothing', async (release) => {
    await putListener(await fixture(release))

    expect(await moveReviewListenerToPullRequest.preview!(dir, harnessManifest())).toEqual([expect.objectContaining({ action: 'update', source: REVIEW_LISTENER_PATH })])
    expect(await moveReviewListenerToPullRequest.up(dir, harnessManifest())).toBeUndefined()

    expect(await listener()).toBe(template)
    expect(existsSync(join(dir, SIDECAR))).toBe(false)
    expect(output()).toContain('pull_request_target in public repositories')

    logSpy.mockClear()
    await moveReviewListenerToPullRequest.up(dir, harnessManifest())
    expect(await listener()).toBe(template)
    expect(output()).toBe('')
    expect(await moveReviewListenerToPullRequest.preview!(dir, harnessManifest())).toEqual([])
  })

  it('keeps an edited listener that still uses pull_request_target and proposes the new one in a sidecar', async () => {
    const edited = `${await fixture('v1.5.0')}# our own step\n`
    await putListener(edited)

    expect(await moveReviewListenerToPullRequest.preview!(dir, harnessManifest())).toEqual([expect.objectContaining({ action: 'sidecar', target: SIDECAR })])
    await moveReviewListenerToPullRequest.up(dir, harnessManifest())

    expect(await listener()).toBe(edited)
    expect(await listener(SIDECAR)).toBe(template)
    expect(output()).toContain(`${REVIEW_LISTENER_PATH}.saasfoundry.new — merge it`)
  })

  it('leaves an edited listener that already moved off pull_request_target alone', async () => {
    const own = (await fixture('v1.5.0')).replace('pull_request_target:', 'pull_request:')
    await putListener(own)

    expect(await moveReviewListenerToPullRequest.preview!(dir, harnessManifest())).toEqual([])
    await moveReviewListenerToPullRequest.up(dir, harnessManifest())

    expect(await listener()).toBe(own)
    expect(existsSync(join(dir, SIDECAR))).toBe(false)
  })

  it('creates no listener in a project that has none', async () => {
    await moveReviewListenerToPullRequest.up(dir, harnessManifest())
    expect(existsSync(join(dir, '.github'))).toBe(false)

    await mkdir(join(dir, '.github/workflows'), { recursive: true })
    await moveReviewListenerToPullRequest.up(dir, harnessManifest())
    expect(existsSync(join(dir, REVIEW_LISTENER_PATH))).toBe(false)
  })

  it('leaves a generated project to the template refresh, which tracks its listener', async () => {
    const shipped = await fixture('v1.5.0')
    await putListener(shipped)

    expect(await moveReviewListenerToPullRequest.preview!(dir, scaffoldManifest())).toEqual([])
    await moveReviewListenerToPullRequest.up(dir, scaffoldManifest())

    expect(await listener()).toBe(shipped)
  })

  it('writes nothing through a linked workflows directory', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'sf-review-listener-outside-'))
    try {
      const shipped = await fixture('v1.5.0')
      await writeFile(join(outside, 'pr-review-sync.yml'), shipped)
      await mkdir(join(dir, '.github'), { recursive: true })
      await symlink(outside, join(dir, '.github/workflows'))

      expect(await moveReviewListenerToPullRequest.preview!(dir, harnessManifest())).toEqual([expect.objectContaining({ action: 'skip' })])
      await moveReviewListenerToPullRequest.up(dir, harnessManifest())

      expect(await readFile(join(outside, 'pr-review-sync.yml'), 'utf8')).toBe(shipped)
      expect(output()).toContain('a link is in its path')
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })
})
