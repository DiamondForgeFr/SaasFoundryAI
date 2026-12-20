import { contextOf, localPlatformOf, readRepositoryFacts, readVisibility, VISIBILITY_TIMEOUT_MS, type GhRunner } from '../../../ci/repo-context'

// #1416 (FR-CIP-002) — what the constraints read about where the placement is read: the visibility of the repository, from GitHub, and the platform of
// this computer. GitHub is injected here, so no spec asks it anything: a repository that cannot be read is "not read", never an error, and the rule on
// fork pull requests reads that as public.

const answering =
  (stdout: string): GhRunner =>
  async () =>
    stdout
const failing =
  (error: Error): GhRunner =>
  async () => {
    throw error
  }

describe('readVisibility', () => {
  it.each(['public', 'private', 'internal'] as const)('reads %s from what GitHub answers', async (visibility) => {
    expect(await readVisibility('/Users/me/project', answering(`${visibility}\n`))).toBe(visibility)
  })

  it('asks GitHub for the visibility of the repository of the working directory, and nothing else', async () => {
    const gh = jest.fn(async () => 'public\n')
    await readVisibility('/Users/me/project', gh)
    expect(gh).toHaveBeenCalledTimes(1)
    expect(gh).toHaveBeenCalledWith(['api', 'repos/{owner}/{repo}', '--jq', '.visibility'])
  })

  it('accepts an answer with another case or surrounding space', async () => {
    expect(await readVisibility('/Users/me/project', answering('  Public  \r\n'))).toBe('public')
  })

  it.each([
    ['nothing', ''],
    ['null', 'null\n'],
    ['a word that is none of the three', 'secret\n'],
    ['an HTML error page', '<html>404</html>'],
    ['a sentence', 'the repository is public']
  ])('reads %s as not read', async (_name, stdout) => {
    expect(await readVisibility('/Users/me/project', answering(stdout))).toBeUndefined()
  })

  it.each([
    ['no remote on the repository', Object.assign(new Error('none of the git remotes configured for this repository point to a known GitHub host'), { code: 1 })],
    ['gh that is not installed', Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })],
    ['a repository that is not reachable (404)', Object.assign(new Error('gh: Not Found (HTTP 404)'), { code: 1 })],
    ['an answer that did not come in time', Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' })]
  ])('reads %s as not read, and never throws', async (_name, error) => {
    await expect(readVisibility('/Users/me/project', failing(error))).resolves.toBeUndefined()
  })

  it('gives GitHub ten seconds to answer, which a slow network must not exceed', () => {
    expect(VISIBILITY_TIMEOUT_MS).toBe(10_000)
  })
})

describe('localPlatformOf', () => {
  it.each([
    ['darwin', 'arm64', { platform: 'macos', arch: 'arm64' }],
    ['darwin', 'x64', { platform: 'macos', arch: 'x64' }],
    ['linux', 'x64', { platform: 'linux', arch: 'x64' }],
    ['linux', 'arm64', { platform: 'linux', arch: 'arm64' }],
    ['win32', 'x64', { platform: 'windows', arch: 'x64' }]
  ])('maps %s on %s as the manifest names it', (platform, arch, expected) => {
    expect(localPlatformOf(platform, arch)).toEqual(expected)
  })

  it('leaves the architecture out when it is not one the manifest names, and the whole platform when it is not one', () => {
    expect(localPlatformOf('linux', 'riscv64')).toEqual({ platform: 'linux' })
    expect(localPlatformOf('freebsd', 'x64')).toBeUndefined()
    expect(localPlatformOf('aix', 'ppc64')).toBeUndefined()
  })

  it('reads the computer it runs on when it is given nothing', () => {
    const own = localPlatformOf()
    if (own !== undefined) expect(['linux', 'macos', 'windows']).toContain(own.platform)
  })
})

describe('readRepositoryFacts', () => {
  it('carries the visibility GitHub answered, says so, and carries the platform of this computer', async () => {
    expect(await readRepositoryFacts({ cwd: '/Users/me/project', gh: answering('public\n'), platform: 'darwin', arch: 'arm64' })).toEqual({
      visibility: 'public',
      source: 'github',
      localPlatform: { platform: 'macos', arch: 'arm64' }
    })
  })

  it('says unknown when GitHub did not answer, with no visibility at all', async () => {
    const facts = await readRepositoryFacts({ cwd: '/Users/me/project', gh: failing(new Error('no remote')), platform: 'linux', arch: 'x64' })
    expect(facts).toEqual({ source: 'unknown', localPlatform: { platform: 'linux', arch: 'x64' } })
    expect('visibility' in facts).toBe(false)
  })

  it('carries no platform for a computer the manifest does not name', async () => {
    expect(await readRepositoryFacts({ cwd: '/Users/me/project', gh: answering('private'), platform: 'freebsd', arch: 'x64' })).toEqual({ visibility: 'private', source: 'github' })
  })
})

describe('contextOf', () => {
  it('hands the constraints the visibility and the platform, and nothing about where they came from', () => {
    expect(contextOf({ visibility: 'public', source: 'github', localPlatform: { platform: 'macos', arch: 'arm64' } })).toEqual({
      visibility: 'public',
      localPlatform: { platform: 'macos', arch: 'arm64' }
    })
    expect(contextOf({ source: 'unknown' })).toEqual({})
    expect(contextOf(undefined)).toEqual({})
  })
})
