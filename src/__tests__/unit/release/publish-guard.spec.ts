import { spawnSync } from '../../helpers/bounded-child'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(__dirname, '../../../..')
const workflowRef = (tag: string): string => `example/repo/.github/workflows/publish-stable.yml@refs/tags/${tag}`

// #1401 — the prepublishOnly guard repeats the channel rule that the workflow derives from the tag: a public version goes to
// `latest`, a release candidate to `next`, whatever the repository's own version is, so each case runs on a copy with its own package.json.
describe('scripts/verify-publish-context.js (#1401)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sf-publish-guard-'))
    mkdirSync(join(dir, 'scripts'))
    copyFileSync(resolve(root, 'scripts/verify-publish-context.js'), join(dir, 'scripts/verify-publish-context.js'))
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  /** Runs the guard on a package of this version. `npm test` can export `npm_config_tag` and `GITHUB_*`, so the run starts from a clean environment. */
  function guard(version: string, env: Record<string, string> = {}) {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'saasfoundryai-cli', version }))
    const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(npm_config_tag|GITHUB_)/i.test(name)))
    return spawnSync(process.execPath, [join(dir, 'scripts/verify-publish-context.js')], { encoding: 'utf8', env: { ...clean, ...env } })
  }

  /** The environment of the publish job for a tag: the Actions flag, the tag ref, the workflow, and the dist-tag npm exports. */
  const ci = (tag: string, distTag?: string): Record<string, string> => ({
    GITHUB_ACTIONS: 'true',
    GITHUB_REF: `refs/tags/${tag}`,
    GITHUB_WORKFLOW_REF: workflowRef(tag),
    ...(distTag === undefined ? {} : { npm_config_tag: distTag })
  })

  it('refuses a local publication, whatever the version and the dist-tag', () => {
    for (const [version, distTag] of [
      ['1.6.0', 'latest'],
      ['1.6.0-1', 'next']
    ]) {
      const run = guard(version, { npm_config_tag: distTag })
      expect(run.status).toBe(1)
      expect(run.stderr).toContain('publication must run in GitHub Actions')
      expect(run.stderr).toContain(`GITHUB_REF must be refs/tags/v${version}`)
    }
  })

  describe('a public version', () => {
    it('is published under latest, named or by default', () => {
      for (const distTag of ['latest', undefined]) {
        const run = guard('1.6.0', ci('v1.6.0', distTag))
        expect(run.status).toBe(0)
        expect(run.stdout).toContain('Verified protected publish context for v1.6.0 (dist-tag latest).')
      }
    })

    it('is refused under next or any other dist-tag', () => {
      for (const distTag of ['next', 'beta']) {
        const run = guard('1.6.0', ci('v1.6.0', distTag))
        expect(run.status).toBe(1)
        expect(run.stderr).toContain(`it publishes under the "latest" dist-tag, not "${distTag}"`)
      }
    })
  })

  describe('a release candidate', () => {
    it('is published under next', () => {
      const run = guard('1.6.0-1', ci('v1.6.0-1', 'next'))
      expect(run.status).toBe(0)
      expect(run.stdout).toContain('Verified protected publish context for v1.6.0-1 (dist-tag next).')
    })

    it('never reaches latest: refused under latest, and under the default dist-tag that npm reads as latest', () => {
      for (const distTag of ['latest', undefined, '']) {
        const run = guard('1.6.0-1', ci('v1.6.0-1', distTag))
        expect(run.status).toBe(1)
        expect(run.stderr).toContain('it publishes under the "next" dist-tag, not "latest"')
      }
    })
  })

  it.each(['1.6.0-beta', '1.6.0-rc.1', '1.6.0-0', '1.6.0-01', '1.6.0-1.2', '1.6.0-1+build', '1.6'])('refuses the version %s: it is no public release and no candidate', (version) => {
    for (const distTag of ['latest', 'next']) {
      const run = guard(version, ci(`v${version}`, distTag))
      expect(run.status).toBe(1)
      expect(run.stderr).toContain(`version ${version} is neither a public X.Y.Z nor a release candidate X.Y.Z-N`)
    }
  })

  it('refuses a tag that is not the version of package.json', () => {
    const run = guard('1.6.0-1', { ...ci('v1.6.0-2', 'next') })
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('GITHUB_REF must be refs/tags/v1.6.0-1')
    expect(guard('1.6.0-1', { ...ci('v1.6.0-1', 'next'), GITHUB_REF: 'refs/heads/rc-1.6.0' }).status).toBe(1)
    expect(guard('1.6.0', { ...ci('v1.6.0', 'latest'), GITHUB_REF: 'refs/tags/v1.6.0-1' }).status).toBe(1)
  })

  it('refuses a run of another workflow, and a run that names none', () => {
    const other = guard('1.6.0-1', { ...ci('v1.6.0-1', 'next'), GITHUB_WORKFLOW_REF: 'example/repo/.github/workflows/test.yml@refs/tags/v1.6.0-1' })
    expect(other.status).toBe(1)
    expect(other.stderr).toContain('GITHUB_WORKFLOW_REF must name .github/workflows/publish-stable.yml')

    const withoutWorkflow = ci('v1.6.0-1', 'next')
    delete withoutWorkflow.GITHUB_WORKFLOW_REF
    expect(guard('1.6.0-1', withoutWorkflow).status).toBe(1)
  })
})
