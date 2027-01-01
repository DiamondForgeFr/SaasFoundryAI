import { execFileSync, spawnSync } from '../../helpers/bounded-child'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

const script = resolve(__dirname, '../../../../scripts/verify-release-tag.mjs')

/** The suite can run inside a git hook, which exports `GIT_*`, and under `npm test`: the fixtures inherit neither the git context nor a CI one. */
function cleanEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GIT_|GITHUB_|RELEASE_TAG$|npm_config_)/i.test(name)))
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

type NpmView = 'e404' | 'exists' | 'unreachable'

// #1401 — the identity step of publish-stable.yml, as a script that is run here on real git repositories (a bare origin and a checkout of
// the tag, as the workflow makes it) with a stub npm: no registry is read and nothing is published.
describe('scripts/verify-release-tag.mjs (#1401)', () => {
  let fixture: string
  let author: string
  let origin: string
  let output: string
  let npmCalls: string
  let checkouts: number

  beforeEach(() => {
    fixture = realpathSync(mkdtempSync(join(tmpdir(), 'sf-release-tag-')))
    author = join(fixture, 'author')
    origin = join(fixture, 'origin.git')
    output = join(fixture, 'github-output')
    npmCalls = join(fixture, 'npm-calls')
    checkouts = 0
    mkdirSync(author)
    git(fixture, 'init', '-q', '--bare', '-b', 'master', origin)
    git(author, 'init', '-q', '-b', 'master')
    git(author, 'config', 'user.email', 'tests@example.com')
    git(author, 'config', 'user.name', 'Tests')
    git(author, 'config', 'commit.gpgsign', 'false')
    git(author, 'config', 'tag.gpgsign', 'false')
    git(author, 'remote', 'add', 'origin', origin)
    writeFileSync(join(author, '.saasfoundry.json'), JSON.stringify({ workflow: { releaseBranch: 'master', branchNaming: { release: 'rc-{version}' } } }))
    setVersion('1.5.0')
    git(author, 'add', '.')
    git(author, 'commit', '-q', '-m', 'base')
    git(author, 'push', '-q', 'origin', 'master')

    const bin = join(fixture, 'bin')
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'npm'),
      [
        '#!/bin/sh',
        'printf "%s\\n" "$*" >> "$SF_TEST_NPM_CALLS"',
        'case "$SF_TEST_NPM" in',
        '  exists) echo "1.0.0"; exit 0 ;;',
        '  unreachable) echo "npm error code ENOTFOUND" >&2; echo "npm error network request to https://registry.example.invalid failed" >&2; exit 1 ;;',
        '  *) echo "npm error code E404" >&2; echo "npm error 404 No match found for version" >&2; exit 1 ;;',
        'esac',
        ''
      ].join('\n')
    )
    chmodSync(join(bin, 'npm'), 0o755)
  })

  afterEach(() => rmSync(fixture, { recursive: true, force: true }))

  function setVersion(version: string): void {
    writeFileSync(join(author, 'package.json'), JSON.stringify({ name: 'saasfoundryai-cli', version }))
  }

  /** Commits a version on a branch (made from master when it is new), tags it with an annotated tag when one is named, and pushes the branch and the tag to origin. */
  function release(branch: string, version: string, tag?: string): void {
    if (branch === 'master') git(author, 'checkout', '-q', 'master')
    else if (!git(author, 'branch', '--list', branch)) git(author, 'checkout', '-q', '-b', branch, 'master')
    else git(author, 'checkout', '-q', branch)
    setVersion(version)
    git(author, 'commit', '-q', '-am', `release ${version} on ${branch}`)
    if (tag) git(author, 'tag', '-a', '-m', tag, tag)
    git(author, 'push', '-q', 'origin', branch, ...(tag ? [tag] : []))
  }

  /** Runs the step the way the workflow does: from a checkout of the tag that holds no branch but that tag. `checkout` names a branch instead, to leave HEAD off the tag. */
  function verify(tag: string, options: { ref?: string; npm?: NpmView; checkout?: string } = {}) {
    const ci = join(fixture, `ci-${++checkouts}`)
    git(fixture, 'clone', '-q', '--single-branch', '--branch', options.checkout ?? tag, origin, ci)
    return spawnSync(process.execPath, [script], {
      cwd: ci,
      encoding: 'utf8',
      env: {
        ...cleanEnv(),
        PATH: `${join(fixture, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
        RELEASE_TAG: tag,
        GITHUB_REF: options.ref ?? `refs/tags/${tag}`,
        GITHUB_OUTPUT: output,
        SF_TEST_NPM: options.npm ?? 'e404',
        SF_TEST_NPM_CALLS: npmCalls
      }
    })
  }

  const written = (): string => {
    try {
      return readFileSync(output, 'utf8')
    } catch {
      return ''
    }
  }

  describe('a public tag', () => {
    it('publishes under latest from the release branch', () => {
      release('master', '1.6.0', 'v1.6.0')
      const run = verify('v1.6.0')

      expect(run.status).toBe(0)
      expect(written()).toBe('dist_tag=latest\n')
      expect(run.stdout).toContain('saasfoundryai-cli@1.6.0 is published under the "latest" dist-tag, from master, the release branch.')
      expect(readFileSync(npmCalls, 'utf8')).toBe('view saasfoundryai-cli@1.6.0 version\n')
    })

    it('is refused when its commit is not on the release branch', () => {
      release('feature/other', '1.6.0', 'v1.6.0')
      const run = verify('v1.6.0')

      expect(run.status).toBe(1)
      expect(run.stderr).toContain('v1.6.0 is not on master, the release branch: a public version is published from the release branch only.')
      expect(written()).toBe('')
    })
  })

  describe('a release candidate tag', () => {
    it('publishes under next from its rc branch, which the step fetches on its own', () => {
      release('rc-1.6.0', '1.6.0-1', 'v1.6.0-1')
      const run = verify('v1.6.0-1')

      expect(run.status).toBe(0)
      expect(written()).toBe('dist_tag=next\n')
      expect(run.stdout).toContain('saasfoundryai-cli@1.6.0-1 is published under the "next" dist-tag, from rc-1.6.0, the release branch of 1.6.0.')
      expect(readFileSync(npmCalls, 'utf8')).toBe('view saasfoundryai-cli@1.6.0-1 version\n')
    })

    it('takes the second candidate of the same branch, whose first candidate is behind it', () => {
      release('rc-1.6.0', '1.6.0-1', 'v1.6.0-1')
      release('rc-1.6.0', '1.6.0-2', 'v1.6.0-2')

      expect(verify('v1.6.0-1').status).toBe(0)
      expect(verify('v1.6.0-2').status).toBe(0)
      expect(written()).toBe('dist_tag=next\ndist_tag=next\n')
    })

    it('is refused when its commit is not on its rc branch', () => {
      release('rc-1.6.0', '1.6.0-1')
      release('feature/other', '1.6.0-1', 'v1.6.0-1')
      const run = verify('v1.6.0-1')

      expect(run.status).toBe(1)
      expect(run.stderr).toContain('v1.6.0-1 is not on rc-1.6.0, the release branch of 1.6.0: a release candidate is published from its rc branch only.')
      expect(written()).toBe('')
    })

    it('is refused when its rc branch is not on origin, or is the branch of another version', () => {
      release('rc-1.7.0', '1.6.0-1', 'v1.6.0-1')
      const run = verify('v1.6.0-1')

      expect(run.status).toBe(1)
      expect(run.stderr).toContain('Could not fetch rc-1.6.0 from origin')
      expect(run.stderr).toContain('Publish the tag before its branch is deleted, or cut the next candidate.')
      expect(written()).toBe('')
    })

    it('is refused before the registry is read when the tag is not on the branch', () => {
      release('feature/other', '1.6.0-1', 'v1.6.0-1')
      verify('v1.6.0-1')

      expect(() => readFileSync(npmCalls, 'utf8')).toThrow()
    })
  })

  it.each(['v1.0.0-beta', 'v1.6.0-beta.1', 'v1.6.0-rc.1', 'v1.6.0-0', 'v1.6.0-01', 'v1.6.0-1.2', 'v1.6.0-1-2', 'v1.6', 'v1.6.0.1', '1.6.0', 'rc-1.6.0', ''])(
    'refuses the tag "%s": it is neither vX.Y.Z nor vX.Y.Z-N',
    (tag) => {
      const run = spawnSync(process.execPath, [script], { cwd: fixture, encoding: 'utf8', env: { ...cleanEnv(), RELEASE_TAG: tag, GITHUB_REF: `refs/tags/${tag}`, GITHUB_OUTPUT: output } })

      expect(run.status).toBe(1)
      expect(run.stderr).toContain(`Only a public vX.Y.Z tag or a release candidate vX.Y.Z-N tag can be published: ${tag}`)
      expect(written()).toBe('')
    }
  )

  it('refuses a run that was not started from the tag', () => {
    release('rc-1.6.0', '1.6.0-1', 'v1.6.0-1')
    const run = verify('v1.6.0-1', { ref: 'refs/heads/rc-1.6.0' })

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('Run this workflow from v1.6.0-1, not from refs/heads/rc-1.6.0.')
    expect(written()).toBe('')
  })

  it('refuses a checkout whose HEAD is not the tag', () => {
    release('rc-1.6.0', '1.6.0-1', 'v1.6.0-1')
    setVersion('1.6.0-2')
    git(author, 'commit', '-q', '-am', 'a later commit')
    git(author, 'push', '-q', 'origin', 'rc-1.6.0')
    const run = verify('v1.6.0-1', { checkout: 'rc-1.6.0' })

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('HEAD is not the requested tag: v1.6.0-1')
    expect(written()).toBe('')
  })

  it('refuses a tag whose package.json holds another version', () => {
    release('rc-1.6.0', '1.6.0-2', 'v1.6.0-1')
    const run = verify('v1.6.0-1')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('package.json version 1.6.0-2 does not match v1.6.0-1')
    expect(written()).toBe('')
  })

  it('refuses a version that is already on npm, whatever its channel', () => {
    release('master', '1.6.0', 'v1.6.0')
    release('rc-1.6.0', '1.6.0-1', 'v1.6.0-1')

    for (const tag of ['v1.6.0', 'v1.6.0-1']) {
      const run = verify(tag, { npm: 'exists' })
      expect(run.status).toBe(1)
      expect(run.stderr).toContain(`saasfoundryai-cli@${tag.slice(1)} already exists; refusing to overwrite it.`)
    }
    expect(written()).toBe('')
  })

  it('stops with the error of npm when the registry answers anything but "not found"', () => {
    release('rc-1.6.0', '1.6.0-1', 'v1.6.0-1')
    const run = verify('v1.6.0-1', { npm: 'unreachable' })

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('npm error code ENOTFOUND')
    expect(run.stderr).not.toContain('already exists')
    expect(written()).toBe('')
  })

  it('refuses a release branch pattern it cannot read, so that a missing setting never opens the channel', () => {
    release('rc-1.6.0', '1.6.0-1')
    writeFileSync(join(author, '.saasfoundry.json'), JSON.stringify({ workflow: { releaseBranch: 'master' } }))
    git(author, 'commit', '-q', '-am', 'drop the release naming')
    git(author, 'tag', '-a', '-m', 'v1.6.0-1', 'v1.6.0-1')
    git(author, 'push', '-q', 'origin', 'rc-1.6.0', 'v1.6.0-1')
    const run = verify('v1.6.0-1')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('workflow.branchNaming.release must name the release branch with {version}')
    expect(written()).toBe('')
  })
})
