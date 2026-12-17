import { spawnSync } from '../../helpers/bounded-child'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(__dirname, '../../../..')
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8')
const json = <T>(path: string): T => JSON.parse(read(path)) as T

const stableInstallSurfaces = [
  'README.md',
  'docs/getting-started/installation.md',
  'docs/getting-started/quick-start.md',
  'docs/getting-started/setup-paths.md',
  'docs/fr/getting-started/installation.md',
  'docs/fr/getting-started/quick-start.md',
  'docs/fr/getting-started/setup-paths.md'
]

const stableVersionSurfaces = ['README.md', 'docs/.vitepress/config/navigation.ts', 'docs/guide/project-structure.md', 'docs/fr/guide/project-structure.md']

// The contract follows the version being released rather than pinning 1.0.0, which every later release had to rewrite (#953)
const version = json<{ version: string }>('package.json').version
const changelogDate = (path: string): string => read(path).match(new RegExp(`## \\[${version.replace(/\./g, '\\.')}\\] - (\\d{4}-\\d{2}-\\d{2})`))?.[1] ?? 'missing'

// ...and the channel of that version (#1401): a public X.Y.Z goes to `latest`, a release candidate X.Y.Z-N to `next`
const isCandidate = /^\d+\.\d+\.\d+-[1-9]\d*$/.test(version)
const distTag = isCandidate ? 'next' : 'latest'

describe('stable release contract (#488)', () => {
  it('keeps package, lockfile and project manifest on the same version, a public one or a release candidate', () => {
    const packageJson = json<{ name: string; version: string }>('package.json')
    const lockfile = json<{ version: string; packages: Record<string, { version?: string }> }>('package-lock.json')
    const manifest = json<{ version: string }>('.saasfoundry.json')

    expect(packageJson.name).toBe('saasfoundryai-cli')
    expect(packageJson.version).toMatch(/^\d+\.\d+\.\d+(-[1-9]\d*)?$/)
    expect(lockfile.version).toBe(packageJson.version)
    expect(lockfile.packages['']?.version).toBe(packageJson.version)
    expect(manifest.version).toBe(packageJson.version)
    expect(packageJson.version).not.toContain('-beta')
  })

  it.each(stableInstallSurfaces)('uses the stable package on %s', (path) => {
    const content = read(path)
    expect(content).not.toContain('saasfoundryai-cli@beta')
    expect(content).toContain('saasfoundryai-cli')
  })

  it.each(stableVersionSurfaces)('labels the stable version on %s', (path) => {
    const content = read(path)
    expect(content).toContain(version)
    expect(content).not.toContain(`${version}-beta`)
  })

  it.each([
    ['docs/changelog.md', '## [Unreleased]'],
    ['docs/fr/changelog.md', '## [Non publié]']
  ])('promotes the shipped changelog while preserving an empty next-release section in %s', (path, unreleased) => {
    const release = `## [${version}] - ${changelogDate(path)}`
    const content = read(path)
    const start = content.indexOf(unreleased) + unreleased.length
    const end = content.indexOf(release)

    expect(start).toBeGreaterThan(unreleased.length - 1)
    expect(end).toBeGreaterThan(start)
    expect(content.slice(start, end).trim()).toBe('')
  })

  it('uploads the actual VitePress output directory', () => {
    const workflow = read('.github/workflows/deploy-docs.yml')
    expect(workflow).toContain('path: docs-dist')
    expect(workflow).not.toContain('path: docs/.vitepress/dist')

    for (const path of ['docs/GITHUB-PAGES-SETUP.md', 'docs/fr/GITHUB-PAGES-SETUP.md']) {
      expect(read(path)).toContain('docs-dist')
      expect(read(path)).not.toContain('docs/.vitepress/dist')
    }
  })

  it('publishes only through the protected provenance workflow', () => {
    const packageJson = json<{ scripts: Record<string, string> }>('package.json')
    const workflow = read('.github/workflows/publish-stable.yml')
    const guard = read('scripts/verify-publish-context.js')
    const tagVerifier = read('scripts/verify-release-tag.mjs')

    expect(packageJson.scripts['publish:beta']).toBeUndefined()
    expect(packageJson.scripts['publish:latest']).toBeUndefined()
    expect(packageJson.scripts.prepublishOnly).toContain('verify-publish-context.js')
    expect(workflow).toContain('environment: npm-production')
    expect(workflow).toContain('id-token: write')
    // #1401 — the channel comes from the tag, through the identity step; the guard below repeats it for the version
    expect(workflow).toContain('npm publish --provenance --access public --tag "$DIST_TAG"')
    expect(workflow).toContain('node scripts/verify-release-tag.mjs')
    // #904 — trusted publishing (OIDC) replaced the stored granular token
    expect(workflow).not.toContain('NPM_TOKEN')
    expect(tagVerifier).toContain('refs/tags/${tag}')
    expect(tagVerifier).toContain("'tag', '--points-at', 'HEAD'")
    expect(tagVerifier).toContain('already exists; refusing to overwrite it')
    expect(guard).toContain("process.env.GITHUB_ACTIONS !== 'true'")
    expect(guard).toContain('refs/tags/v${version}')
    expect(guard).toContain('process.env.npm_config_tag')
  })

  // Every channel and every refusal is covered on fake versions in publish-guard.spec.ts; this one runs the guard on the version being released
  it('rejects local publication and accepts only the matching tag context, under the dist-tag of the version', () => {
    const script = resolve(root, 'scripts/verify-publish-context.js')
    const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(npm_config_tag|GITHUB_)/i.test(name)))
    const run = (env: Record<string, string>) => spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...clean, ...env } })
    const tagged = {
      GITHUB_ACTIONS: 'true',
      GITHUB_REF: `refs/tags/v${version}`,
      GITHUB_WORKFLOW_REF: `example/repo/.github/workflows/publish-stable.yml@refs/tags/v${version}`
    }

    const local = run({ GITHUB_ACTIONS: '', GITHUB_REF: '' })
    const accepted = run({ ...tagged, npm_config_tag: distTag })
    const wrongTag = run({ ...tagged, npm_config_tag: isCandidate ? 'latest' : 'next' })

    expect(local.status).toBe(1)
    expect(local.stderr).toContain('publication must run in GitHub Actions')
    expect(accepted.status).toBe(0)
    expect(accepted.stdout).toContain(`Verified protected publish context for v${version} (dist-tag ${distTag})`)
    expect(wrongTag.status).toBe(1)
    expect(wrongTag.stderr).toContain(`publishes under the "${distTag}" dist-tag`)
  })
})
