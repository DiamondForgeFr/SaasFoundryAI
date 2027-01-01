import { contextOf, localPlatformOf, readPushRepository, readRepositoryFacts, readRequiredChecks, readVisibility, VISIBILITY_TIMEOUT_MS, type GhRunner, type GitRunner } from '../../../ci/repo-context'

// #1416 (FR-CIP-002) — what the constraints read about where the placement is read: the visibility of the repository, from GitHub, and the platform of
// this computer. GitHub and git are injected here, so no spec asks either anything: a repository that cannot be read is "not read", never an error, and
// the rule on fork pull requests reads that as public. The repository that is asked is the one the project pushes to, named by its push remote.

const answering =
  (stdout: string): GhRunner =>
  async () =>
    stdout
const failing =
  (error: Error): GhRunner =>
  async () => {
    throw error
  }
/** A git whose push remote is `url`, and whose configured URL is `configured` when `get-url` has nothing to say. */
const remote =
  (url: string | Error, configured: string | Error = url): GitRunner =>
  async (args) => {
    const answer = args[0] === 'remote' ? url : configured
    if (answer instanceof Error) throw answer
    return `${answer}\n`
  }
const PUSH_REMOTE = remote('https://github.com/acme/widgets.git')
const CWD = '/Users/me/project'

describe('readPushRepository', () => {
  it.each([
    ['https://github.com/acme/widgets.git', { host: 'github.com', owner: 'acme', repo: 'widgets' }],
    ['https://github.com/acme/widgets', { host: 'github.com', owner: 'acme', repo: 'widgets' }],
    ['git@github.com:acme/widgets.git', { host: 'github.com', owner: 'acme', repo: 'widgets' }],
    ['ssh://git@github.com/acme/widgets.git', { host: 'github.com', owner: 'acme', repo: 'widgets' }],
    ['https://github.com/acme/widgets/', { host: 'github.com', owner: 'acme', repo: 'widgets' }]
  ])('names the repository of %s', async (url, expected) => {
    expect(await readPushRepository(CWD, remote(url))).toEqual(expected)
  })

  it('asks for the push URL of origin first, and the configured URL when git has nothing to say', async () => {
    const git = jest.fn(async (args: string[]) => {
      if (args[0] === 'remote') throw new Error('error: No such remote')
      return 'git@github.com:acme/widgets.git\n'
    })
    expect(await readPushRepository(CWD, git)).toEqual({ host: 'github.com', owner: 'acme', repo: 'widgets' })
    expect(git.mock.calls.map(([args]) => args)).toEqual([
      ['remote', 'get-url', '--push', 'origin'],
      ['config', '--get', 'remote.origin.url']
    ])
  })

  it.each([
    ['a host that is not GitHub', 'https://git.example.com/acme/widgets.git'],
    ['a local path', '/Users/me/mirror.git'],
    ['nothing', ''],
    ['something that is not a URL', 'not a url']
  ])('is null for %s', async (_name, url) => {
    expect(await readPushRepository(CWD, remote(url))).toBeNull()
  })

  it('reads a GitHub Enterprise host only when GH_HOST names it', async () => {
    const git = remote('https://github.example.com/acme/widgets.git')
    expect(await readPushRepository(CWD, git, {})).toBeNull()
    expect(await readPushRepository(CWD, git, { GH_HOST: 'github.example.com' })).toEqual({ host: 'github.example.com', owner: 'acme', repo: 'widgets' })
  })

  it('is null, and never throws, when git has no origin or is not there', async () => {
    await expect(readPushRepository(CWD, remote(new Error('error: No such remote'), new Error('exit 1')))).resolves.toBeNull()
    await expect(readPushRepository(CWD, remote(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })))).resolves.toBeNull()
  })
})

describe('readVisibility', () => {
  it.each(['public', 'private', 'internal'] as const)('reads %s from what GitHub answers', async (visibility) => {
    expect(await readVisibility(CWD, answering(`${visibility}\n`), PUSH_REMOTE)).toBe(visibility)
  })

  it('asks GitHub for the repository the project pushes to, by its name, and nothing else', async () => {
    const gh = jest.fn(async () => 'public\n')
    await readVisibility(CWD, gh, PUSH_REMOTE)
    expect(gh).toHaveBeenCalledTimes(1)
    expect(gh).toHaveBeenCalledWith(['api', '--hostname', 'github.com', 'repos/acme/widgets', '--jq', '.visibility'])
  })

  it('never leaves the choice of the repository to gh: the placeholder resolves through gh repo set-default, which in a fork can name the upstream', async () => {
    const gh = jest.fn<Promise<string>, [string[]]>(async () => 'private\n')
    await readVisibility(CWD, gh, remote('git@github.com:me/widgets.git'))
    expect(JSON.stringify(gh.mock.calls)).not.toContain('{owner}')
    expect(gh.mock.calls[0][0]).toContain('repos/me/widgets')
  })

  it('asks the host of the push remote, which an Enterprise project names', async () => {
    const gh = jest.fn(async () => 'internal\n')
    await readVisibility(CWD, gh, remote('https://github.example.com/acme/widgets.git'), { GH_HOST: 'github.example.com' })
    expect(gh).toHaveBeenCalledWith(['api', '--hostname', 'github.example.com', 'repos/acme/widgets', '--jq', '.visibility'])
  })

  it.each([
    ['a push remote that is not GitHub', remote('https://git.example.com/acme/widgets.git')],
    ['no origin', remote(new Error('error: No such remote'), new Error('exit 1'))],
    ['git that is not installed', remote(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }))]
  ])('asks nobody, and says not read, for %s', async (_name, git) => {
    const gh = jest.fn(async () => 'public\n')
    expect(await readVisibility(CWD, gh, git)).toBeUndefined()
    expect(gh).not.toHaveBeenCalled()
  })

  it('accepts an answer with another case or surrounding space', async () => {
    expect(await readVisibility(CWD, answering('  Public  \r\n'), PUSH_REMOTE)).toBe('public')
  })

  it.each([
    ['nothing', ''],
    ['null', 'null\n'],
    ['a word that is none of the three', 'secret\n'],
    ['an HTML error page', '<html>404</html>'],
    ['a sentence', 'the repository is public']
  ])('reads %s as not read', async (_name, stdout) => {
    expect(await readVisibility(CWD, answering(stdout), PUSH_REMOTE)).toBeUndefined()
  })

  it.each([
    ['a repository that is not reachable (404)', Object.assign(new Error('gh: Not Found (HTTP 404)'), { code: 1 })],
    ['gh that is not installed', Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })],
    ['a token that is not allowed', Object.assign(new Error('gh: Resource not accessible (HTTP 403)'), { code: 1 })],
    ['an answer that did not come in time', Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' })]
  ])('reads %s as not read, and never throws', async (_name, error) => {
    await expect(readVisibility(CWD, failing(error), PUSH_REMOTE)).resolves.toBeUndefined()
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
    expect(await readRepositoryFacts({ cwd: CWD, gh: answering('public\n'), git: PUSH_REMOTE, platform: 'darwin', arch: 'arm64' })).toEqual({
      visibility: 'public',
      source: 'github',
      localPlatform: { platform: 'macos', arch: 'arm64' }
    })
  })

  it('says unknown when GitHub did not answer, with no visibility at all', async () => {
    const facts = await readRepositoryFacts({ cwd: CWD, gh: failing(new Error('no access')), git: PUSH_REMOTE, platform: 'linux', arch: 'x64' })
    expect(facts).toEqual({ source: 'unknown', localPlatform: { platform: 'linux', arch: 'x64' } })
    expect('visibility' in facts).toBe(false)
  })

  it('says unknown, and asks GitHub nothing, when the push remote is not a GitHub repository', async () => {
    const gh = jest.fn(async () => 'public\n')
    const facts = await readRepositoryFacts({ cwd: CWD, gh, git: remote('https://git.example.com/acme/widgets.git'), platform: 'linux', arch: 'x64' })
    expect(facts.source).toBe('unknown')
    expect(gh).not.toHaveBeenCalled()
  })

  it('carries no platform for a computer the manifest does not name', async () => {
    expect(await readRepositoryFacts({ cwd: CWD, gh: answering('private'), git: PUSH_REMOTE, platform: 'freebsd', arch: 'x64' })).toEqual({ visibility: 'private', source: 'github' })
  })

  // #1420 (L3 of the review): a caller that has already read the push remote asks the visibility of that repository, and does not read the remote again, so that
  // the repository it asked about is the one it goes on to use even if the remote changes in between
  describe('for a repository the caller has already read', () => {
    const REPOSITORY = { host: 'github.com', owner: 'acme', repo: 'widgets' }

    it('asks GitHub about that repository, by its name, and reads no remote', async () => {
      const git = jest.fn(remote('https://github.com/someone-else/elsewhere.git'))
      const asked: string[][] = []
      const gh = async (args: string[]) => {
        asked.push(args)
        return 'private\n'
      }
      const facts = await readRepositoryFacts({ cwd: CWD, repository: REPOSITORY, gh, git, platform: 'linux', arch: 'x64' })
      expect(facts).toEqual({ visibility: 'private', source: 'github', localPlatform: { platform: 'linux', arch: 'x64' } })
      expect(git).not.toHaveBeenCalled()
      expect(asked).toEqual([['api', '--hostname', 'github.com', 'repos/acme/widgets', '--jq', '.visibility']])
    })

    it('asks nothing, and reads no remote, for a remote that is no GitHub repository (null)', async () => {
      const git = jest.fn(remote('https://github.com/acme/widgets.git'))
      const gh = jest.fn(async () => 'public\n')
      const facts = await readRepositoryFacts({ cwd: CWD, repository: null, gh, git, platform: 'linux', arch: 'x64' })
      expect(facts).toEqual({ source: 'unknown', localPlatform: { platform: 'linux', arch: 'x64' } })
      expect(git).not.toHaveBeenCalled()
      expect(gh).not.toHaveBeenCalled()
    })

    it('says unknown when GitHub did not answer, as it does for the repository it reads itself', async () => {
      expect((await readRepositoryFacts({ cwd: CWD, repository: REPOSITORY, gh: failing(new Error('no access')), git: PUSH_REMOTE, platform: 'linux', arch: 'x64' })).source).toBe('unknown')
    })

    it('reads the remote itself when it is given no repository, as before', async () => {
      const git = jest.fn(PUSH_REMOTE)
      expect((await readRepositoryFacts({ cwd: CWD, gh: answering('public'), git, platform: 'linux', arch: 'x64' })).visibility).toBe('public')
      expect(git).toHaveBeenCalled()
    })
  })
})

// #1423 — the checks the branches the pull requests go to require, from the rulesets and the branch protection of the repository the project pushes to
describe('readRequiredChecks', () => {
  /** A GitHub that answers each read by what its path says: the rules of a branch, or its classic protection. */
  const github = (answers: { rules?: string | Error; classic?: string | Error }): jest.Mock<Promise<string>, [string[]]> =>
    jest.fn(async (args: string[]) => {
      const answer = args.some((arg) => arg.includes('/rules/branches/')) ? (answers.rules ?? '') : (answers.classic ?? '')
      if (answer instanceof Error) throw answer
      return answer
    })

  it('asks the repository the project pushes to, by its owner and its name, for the rules and the protection of each branch', async () => {
    const gh = github({ rules: 'CI / Required gate\n', classic: '' })
    expect(await readRequiredChecks({ cwd: CWD, branches: ['develop', 'master'], gh, git: PUSH_REMOTE })).toEqual(['CI / Required gate'])
    const asked = gh.mock.calls.map(([args]) => args.join(' '))
    expect(asked).toHaveLength(4)
    expect(asked[0]).toContain('api --hostname github.com --paginate repos/acme/widgets/rules/branches/develop?per_page=100')
    expect(asked[1]).toContain('api --hostname github.com repos/acme/widgets/branches/develop')
    expect(asked[2]).toContain('repos/acme/widgets/rules/branches/master?per_page=100')
    expect(asked[3]).toContain('repos/acme/widgets/branches/master')
    for (const line of asked) expect(line).not.toContain('{owner}')
  })

  it('encodes a branch name that holds a slash', async () => {
    const gh = github({})
    await readRequiredChecks({ cwd: CWD, branches: ['release/1.6'], gh, git: PUSH_REMOTE })
    expect(gh.mock.calls[0][0].join(' ')).toContain('rules/branches/release%2F1.6?per_page=100')
  })

  it('gives each name once, from the rules and from the classic protection of every branch', async () => {
    const gh = github({ rules: 'CI / Required gate\nCI / Impact validation\n', classic: 'CI / Required gate\n  build  \n\n' })
    expect((await readRequiredChecks({ cwd: CWD, branches: ['develop', 'master'], gh, git: PUSH_REMOTE }))?.sort()).toEqual(['CI / Impact validation', 'CI / Required gate', 'build'])
  })

  it('gives an empty list for branches that require nothing: that is an answer', async () => {
    expect(await readRequiredChecks({ cwd: CWD, branches: ['develop'], gh: github({}), git: PUSH_REMOTE })).toEqual([])
  })

  it.each([
    ['a rules read that fails', { rules: new Error('HTTP 403') }],
    ['a protection read that fails', { classic: new Error('HTTP 404: Branch not found') }]
  ])('is undefined, and never throws, for %s: a list that misses a branch says nothing', async (_name, answers) => {
    expect(await readRequiredChecks({ cwd: CWD, branches: ['develop', 'master'], gh: github(answers), git: PUSH_REMOTE })).toBeUndefined()
  })

  it('asks nothing, and gives undefined, when the push remote is not a GitHub repository', async () => {
    const gh = github({})
    expect(await readRequiredChecks({ cwd: CWD, branches: ['develop'], gh, git: remote('https://git.example.com/acme/widgets.git') })).toBeUndefined()
    expect(gh).not.toHaveBeenCalled()
  })
})

describe('contextOf', () => {
  it('hands the constraints the visibility and the platform, and says that the visibility was asked', () => {
    expect(contextOf({ visibility: 'public', source: 'github', localPlatform: { platform: 'macos', arch: 'arm64' } })).toEqual({
      visibility: 'public',
      visibilityAsked: true,
      localPlatform: { platform: 'macos', arch: 'arm64' }
    })
  })

  it('says it was asked when GitHub did not answer, which the fork rule reads as public, and nothing when nobody asked', () => {
    expect(contextOf({ source: 'unknown' })).toEqual({ visibilityAsked: true })
    expect(contextOf(undefined)).toEqual({})
  })
})
