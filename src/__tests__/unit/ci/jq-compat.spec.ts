import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { load } from 'js-yaml'

import { spawnSync } from '../../helpers/bounded-child'
import { assetFor, cachedBinaryPath, ensurePinnedJq, EXPECTED_VERSION_ENV, type Fetcher, JQ_PIN, type JqPin, jqSpecs, parseJqVersion, releaseUrl, runnerVerdict } from '../../../../scripts/jq-compat'

const ROOT = path.resolve(__dirname, '../../../..')

/** A fetcher that serves `bytes` (or an HTTP status) and counts its calls. */
function serving(bytes: Buffer | number): Fetcher & { calls: string[] } {
  const calls: string[] = []
  const fetcher = (async (url: string) => {
    calls.push(url)
    if (typeof bytes === 'number') return { ok: false, status: bytes, arrayBuffer: async () => new ArrayBuffer(0) }
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer }
  }) as Fetcher & { calls: string[] }
  fetcher.calls = calls
  return fetcher
}

function pinFor(bytes: Buffer): JqPin {
  return { version: '9.9.9', assets: { 'linux-x64': { name: 'jq-linux-amd64', sha256: createHash('sha256').update(bytes).digest('hex') } } }
}

describe('jq of the GitHub runner in the local CI (#1308)', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sf-jq-compat-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('pins a checksummed release for every platform the local CI and GitHub run on', () => {
    for (const [platform, arch] of [
      ['darwin', 'arm64'],
      ['darwin', 'x64'],
      ['linux', 'x64'],
      ['linux', 'arm64']
    ]) {
      const asset = assetFor(platform, arch)
      expect(asset).not.toBeNull()
      expect(asset?.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(assetFor('win32', 'x64')).toBeNull()
    expect(releaseUrl(JQ_PIN.assets['linux-x64'])).toBe(`https://github.com/jqlang/jq/releases/download/jq-${JQ_PIN.version}/jq-linux-amd64`)
  })

  it.each([
    ['jq-1.8.1', '1.8.1'],
    ['jq-1.7.1-apple\n', '1.7.1'],
    ['jq-1.7', '1.7'],
    ['jq version 1.6', null],
    ['', null]
  ])('reads the version of %j as %j', (output, version) => {
    expect(parseJqVersion(output)).toBe(version)
  })

  it('downloads the pinned release once, executable, into node_modules/.cache', async () => {
    const bytes = Buffer.from('#!/bin/sh\necho jq-9.9.9\n')
    const fetcher = serving(bytes)

    const binary = await ensurePinnedJq({ root, platform: 'linux', arch: 'x64', pin: pinFor(bytes), fetcher })
    const again = await ensurePinnedJq({ root, platform: 'linux', arch: 'x64', pin: pinFor(bytes), fetcher })

    expect(binary).toBe(cachedBinaryPath(root, pinFor(bytes)))
    expect(binary.startsWith(path.join(root, 'node_modules', '.cache'))).toBe(true)
    expect(again).toBe(binary)
    expect(fetcher.calls).toEqual(['https://github.com/jqlang/jq/releases/download/jq-9.9.9/jq-linux-amd64'])
    expect(statSync(binary).mode & 0o111).not.toBe(0)
  })

  it('refuses a download whose checksum is not the pinned one, and writes nothing', async () => {
    const pin = pinFor(Buffer.from('the real release'))

    await expect(ensurePinnedJq({ root, platform: 'linux', arch: 'x64', pin, fetcher: serving(Buffer.from('something else')) })).rejects.toThrow(/SHA-256 .* refusing to run it/)
    expect(existsSync(path.dirname(cachedBinaryPath(root, pin)))).toBe(false)
  })

  it('replaces a cached binary that no longer matches the checksum', async () => {
    const bytes = Buffer.from('#!/bin/sh\necho jq-9.9.9\n')
    const pin = pinFor(bytes)
    await ensurePinnedJq({ root, platform: 'linux', arch: 'x64', pin, fetcher: serving(bytes) })
    writeFileSync(cachedBinaryPath(root, pin), 'tampered')
    const fetcher = serving(bytes)

    await ensurePinnedJq({ root, platform: 'linux', arch: 'x64', pin, fetcher })

    expect(fetcher.calls).toHaveLength(1)
    expect(readFileSync(cachedBinaryPath(root, pin))).toEqual(bytes)
  })

  it('fails on a download error or a platform with no pinned release', async () => {
    await expect(ensurePinnedJq({ root, platform: 'linux', arch: 'x64', pin: pinFor(Buffer.from('x')), fetcher: serving(404) })).rejects.toThrow(/HTTP 404/)
    await expect(ensurePinnedJq({ root, platform: 'win32', arch: 'x64', fetcher: serving(Buffer.from('x')) })).rejects.toThrow(/SF_JQ_COMPAT_BIN/)
  })

  // The specs that would have caught #1305 under jq 1.8: the lane must keep selecting them.
  it('selects the specs that drive the workflow and board CLIs, the #1305 one included', () => {
    const specs = jqSpecs(ROOT)

    expect(specs).toEqual(expect.arrayContaining(['src/__tests__/unit/skill/github-projects-cli.ui-marker.spec.ts', 'src/__tests__/unit/skill/workflow-cli.ui-mockup-guard.spec.ts']))
    // The golden recording of the workflow scripts (#1575) names them in a comment only: it must stay in the lane
    expect(specs).toEqual(
      expect.arrayContaining(['arguments', 'guards', 'delivery', 'boards', 'edges', 'board-arguments'].map((part) => `src/__tests__/unit/skill/number-style.golden.${part}.spec.ts`))
    )
    expect(specs).not.toContain('src/__tests__/unit/ci/commit-scoped-validation.spec.ts')
    expect(specs.every((spec) => spec.startsWith('src/__tests__/unit/') && spec.endsWith('.spec.ts'))).toBe(true)
  })

  it('warns on GitHub when the runner no longer ships the pinned jq', () => {
    expect(runnerVerdict(JQ_PIN.version)).toEqual({ warning: false, message: expect.stringContaining(JQ_PIN.version) })
    expect(runnerVerdict('1.9.0')).toEqual({ warning: true, message: expect.stringMatching(/ships jq 1\.9\.0, but the local CI tests under jq/) })
    expect(runnerVerdict(null).warning).toBe(true)
  })

  it('runs in the local CI, and its pin is checked on the GitHub unit job', () => {
    const molten = JSON.parse(readFileSync(path.join(ROOT, '.molten/project.json'), 'utf8')) as { ci: { jobs: Array<{ name: string; run: string }> } }
    const workflow = load(readFileSync(path.join(ROOT, '.github/workflows/test.yml'), 'utf8')) as { jobs: Record<string, { steps?: Array<{ run?: string }> }> }
    const scripts = (JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts

    expect(scripts['test:jq-compat']).toBe('tsx scripts/jq-compat.ts')
    expect(molten.ci.jobs).toContainEqual(expect.objectContaining({ name: 'jq-compat', run: 'npm run test:jq-compat' }))
    expect((workflow.jobs.unit.steps ?? []).map((step) => step.run)).toContain('npm run test:jq-compat -- --check-runner')
  })

  // Only under `npm run test:jq-compat`, which puts the pinned jq first on the PATH.
  const inLane = process.env[EXPECTED_VERSION_ENV] ? it : it.skip

  inLane('finds the pinned jq first on the PATH', () => {
    const result = spawnSync('jq', ['--version'], { encoding: 'utf8' })

    expect(parseJqVersion(String(result.stdout))).toBe(process.env[EXPECTED_VERSION_ENV])
  })

  // The filter get-ui-validation used before #1305, on a comment with no text: jq 1.7 printed null, the GitHub runner failed.
  inLane('reproduces the GitHub failure of #1305', () => {
    const result = spawnSync('jq', ['-c', '[.[] | (.body // "") | split("\\n")[0] | rtrimstr("\\r")]'], { input: '[{"body": null}, {"body": ""}]', encoding: 'utf8' })

    expect(result.status).toBe(5)
    expect(String(result.stderr)).toMatch(/requires string inputs/)
  })
})
