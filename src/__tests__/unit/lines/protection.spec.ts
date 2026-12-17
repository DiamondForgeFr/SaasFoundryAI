import { existsSync, readFileSync } from 'fs'

import {
  applyProtection,
  classifyGhFailure,
  desiredRulesets,
  firstGithubRepository,
  MERGE_LINES_RULESET_NAME,
  parseGithubRemote,
  readProtection,
  RELEASE_RULESET_NAME,
  rulesetBody,
  type GithubRepository,
  type ProtectionInput
} from '../../../lines/protection'
import { readLineSettings } from '../../../lines/settings'
import { forgeStub, forgeState, ghCalls, seedRuleset, setForge, stubApi, type ForgeStub } from '../../helpers/lines-forge-stub'

// #1437 (FR-LINES-006, AC-4) — what protects a line: the release line refuses force pushes, a milestone line kept current with a rebase
// accepts `--force-with-lease`. Read and written through a `gh` that is a stub: no spec reaches GitHub.

const REPOSITORY: GithubRepository = { host: 'github.com', owner: 'example', repo: 'lines' }
const NON_FAST_FORWARD = { type: 'non_fast_forward' }

describe('parseGithubRemote', () => {
  it.each([
    ['https://github.com/example/lines.git', 'example', 'lines'],
    ['https://github.com/example/lines', 'example', 'lines'],
    ['https://github.com/example/lines/', 'example', 'lines'],
    ['https://user:token@github.com/example/lines.git', 'example', 'lines'],
    ['git@github.com:example/lines.git', 'example', 'lines'],
    ['ssh://git@github.com/example/lines.git', 'example', 'lines'],
    ['ssh://git@github.com:22/example/lines.git', 'example', 'lines'],
    ['git://github.com/example/lines.git', 'example', 'lines'],
    ['https://GitHub.com/Example/My.Repo-2.git', 'Example', 'My.Repo-2']
  ])('reads %s', (url, owner, repo) => {
    expect(parseGithubRemote(url, {})).toEqual({ host: 'github.com', owner, repo })
  })

  it.each([
    ['/Users/me/origin.git'],
    ['../origin.git'],
    ['https://gitlab.com/example/lines.git'],
    ['git@bitbucket.org:example/lines.git'],
    ['https://github.com/example'],
    ['https://github.com/example/lines/extra'],
    ['https://github.com/example/..'],
    ['https://github.com/ex ample/lines'],
    ['']
  ])('does not read %j: it is no repository of GitHub', (url) => {
    expect(parseGithubRemote(url, {})).toBeNull()
  })

  it('reads the host of GitHub Enterprise only when GH_HOST names it', () => {
    expect(parseGithubRemote('https://git.example.test/example/lines.git', {})).toBeNull()
    expect(parseGithubRemote('https://git.example.test/example/lines.git', { GH_HOST: 'git.example.test' })).toEqual({ host: 'git.example.test', owner: 'example', repo: 'lines' })
    expect(parseGithubRemote('git@Git.Example.test:example/lines.git', { GH_HOST: 'git.example.test' })).toMatchObject({ host: 'git.example.test' })
  })

  it('takes the first URL that names a repository', () => {
    expect(firstGithubRepository(['/Users/me/origin.git', 'https://github.com/example/lines.git'], {})).toEqual(REPOSITORY)
    expect(firstGithubRepository(['/Users/me/origin.git'], {})).toBeNull()
    expect(firstGithubRepository([], {})).toBeNull()
  })
})

describe('desiredRulesets', () => {
  it('turns the branch patterns into ref patterns: one ruleset for the release line, one for the milestone and stream lines', () => {
    const result = desiredRulesets(readLineSettings({}).settings, 'rc-{version}')

    expect(result).toEqual({
      ok: true,
      release: { name: RELEASE_RULESET_NAME, kind: 'release', include: ['refs/heads/rc-*'], rules: ['non_fast_forward'] },
      mergeLines: { name: MERGE_LINES_RULESET_NAME, kind: 'merge-lines', include: ['refs/heads/milestone/*', 'refs/heads/stream/*'], rules: ['non_fast_forward'] }
    })
  })

  it('follows the patterns of the manifest', () => {
    const settings = readLineSettings({ workflow: { branchNaming: { milestone: 'lines/m-{version}', stream: 'work/{name}' } } }).settings

    expect(desiredRulesets(settings, 'release/{version}')).toMatchObject({
      ok: true,
      release: { include: ['refs/heads/release/*'] },
      mergeLines: { include: ['refs/heads/lines/m-*', 'refs/heads/work/*'] }
    })
  })

  it.each([['rc*-{version}'], ['rc?{version}'], ['rc[1]-{version}'], ['rc\\{version}']])('refuses the release pattern %s: a glob character would be read by the forge', (pattern) => {
    expect(desiredRulesets(readLineSettings({}).settings, pattern)).toMatchObject({ ok: false, error: expect.stringContaining('workflow.branchNaming.release') })
  })

  it('refuses a stream pattern that holds a glob character', () => {
    const settings = readLineSettings({ workflow: { branchNaming: { stream: 'st*/{name}' } } }).settings

    expect(desiredRulesets(settings, 'rc-{version}')).toMatchObject({ ok: false, error: expect.stringContaining('workflow.branchNaming.stream') })
  })

  it('writes a body that names nobody who may bypass it', () => {
    const result = desiredRulesets(readLineSettings({}).settings, 'rc-{version}')

    expect(result.ok && rulesetBody(result.release)).toEqual({
      name: 'SaaSFoundry lines: release',
      target: 'branch',
      enforcement: 'active',
      conditions: { ref_name: { include: ['refs/heads/rc-*'], exclude: [] } },
      rules: [{ type: 'non_fast_forward' }],
      bypass_actors: []
    })
  })
})

describe('classifyGhFailure', () => {
  it.each([
    ['gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)', 'plan'],
    ['gh: Must have admin rights to Repository. (HTTP 403)', 'admin'],
    ['gh: Resource not accessible by personal access token (HTTP 403)', 'admin'],
    ['gh: Bad credentials (HTTP 401)', 'auth'],
    ['To get started with GitHub CLI, please run: gh auth login', 'auth'],
    ['gh is not installed or not on the PATH', 'missing'],
    ['gh: Not Found (HTTP 404)', 'other']
  ])('reads %j as %s', (message, kind) => {
    expect(classifyGhFailure(message).kind).toBe(kind)
  })
})

describe('protection of a line', () => {
  let stub: ForgeStub

  beforeEach(() => {
    stub = forgeStub()
  })
  afterEach(() => stub.cleanup())

  type Over = Partial<ProtectionInput> & { manifest?: unknown }
  const input = (over: Over = {}): ProtectionInput => {
    const { manifest, ...rest } = over
    return {
      api: stubApi(stub),
      repository: REPOSITORY,
      branch: 'rc-1.6.0',
      kind: 'release',
      settings: readLineSettings(manifest ?? {}).settings,
      releasePattern: 'rc-{version}',
      workingBranch: 'develop',
      ...rest
    }
  }
  const names = () => forgeState(stub).rulesets.map((ruleset) => ruleset.name)
  const writes = () => ghCalls(stub).filter((call) => !call.startsWith('GET '))

  describe('AC-4: the release line refuses force pushes', () => {
    it('creates the ruleset of the release line, and verifies that the branch is refused', async () => {
      const plan = await readProtection(input())

      expect(plan).toMatchObject({ expectation: 'refuses', admin: 'yes', blockedBy: [], stuck: null, blocking: null, unsupported: null })
      expect(plan.actions).toEqual([{ type: 'create', name: RELEASE_RULESET_NAME, id: null, body: expect.any(Object), call: 'POST repos/example/lines/rulesets' }])
      expect(plan.lines[0]).toEqual({ subject: 'rc-1.6.0', text: 'must refuse force pushes', detail: 'ruleset "SaaSFoundry lines: release" is created (refs/heads/rc-*)' })
      expect(writes()).toEqual([])

      const outcome = await applyProtection(input(), plan)

      expect(outcome).toMatchObject({ state: 'applied', detail: 'the branch refuses force pushes', failure: null })
      expect(forgeState(stub).rulesets).toEqual([
        expect.objectContaining({
          name: 'SaaSFoundry lines: release',
          target: 'branch',
          enforcement: 'active',
          conditions: { ref_name: { include: ['refs/heads/rc-*'], exclude: [] } },
          rules: [{ type: 'non_fast_forward' }],
          bypass_actors: []
        })
      ])
      expect(writes()).toEqual(['POST repos/example/lines/rulesets'])
    })

    it('puts the permission and the rulesets before the write, and the check after it', async () => {
      await applyProtection(input(), await readProtection(input()))

      const calls = ghCalls(stub)
      expect(calls[0]).toBe('GET repos/example/lines')
      expect(calls.indexOf('POST repos/example/lines/rulesets')).toBeGreaterThan(calls.findIndex((call) => call.includes('/rules/branches/rc-1.6.0')))
      expect(calls[calls.length - 1]).toBe('GET repos/example/lines/rules/branches/rc-1.6.0')
    })

    it('names the repository in every call, never the {owner}/{repo} that gh would resolve itself', async () => {
      await applyProtection(input(), await readProtection(input()))

      expect(ghCalls(stub).every((call) => call.split(' ')[1].startsWith('repos/example/lines'))).toBe(true)
      expect(ghCalls(stub).join('\n')).not.toContain('{owner}')
    })

    it('is idempotent: a second run finds the ruleset and the rule, and writes nothing', async () => {
      await applyProtection(input(), await readProtection(input()))
      const before = forgeState(stub).rulesets.length
      const calls = ghCalls(stub).length

      const plan = await readProtection(input())
      const outcome = await applyProtection(input(), plan)

      expect(plan.actions).toEqual([])
      expect(plan.lines[0].detail).toBe('ruleset "SaaSFoundry lines: release" already applies')
      expect(outcome).toMatchObject({ state: 'already', detail: 'the branch already refuses force pushes' })
      expect(forgeState(stub).rulesets).toHaveLength(before)
      expect(
        ghCalls(stub)
          .slice(calls)
          .filter((call) => !call.startsWith('GET '))
      ).toEqual([])
    })

    it('does not create a second ruleset when a rule that is not ours already refuses the branch', async () => {
      seedRuleset(stub, { name: 'Release branches', conditions: { ref_name: { include: ['refs/heads/rc-*'] } }, rules: [NON_FAST_FORWARD] })

      const plan = await readProtection(input())
      const outcome = await applyProtection(input(), plan)

      expect(plan.actions).toEqual([])
      expect(outcome.state).toBe('already')
      expect(names()).toEqual(['Release branches'])
    })

    it('brings our ruleset up to date when an administrator turned it off, and keeps what they added', async () => {
      const bypass = [{ actor_id: 5, actor_type: 'Team', bypass_mode: 'always' }]
      const id = seedRuleset(stub, {
        name: RELEASE_RULESET_NAME,
        enforcement: 'disabled',
        conditions: { ref_name: { include: ['refs/heads/rc-*', 'refs/heads/hotfix-*'], exclude: ['refs/heads/rc-old'] } },
        rules: [{ type: 'deletion' }],
        bypass_actors: bypass
      })

      const plan = await readProtection(input())
      const outcome = await applyProtection(input(), plan)

      expect(plan.actions).toMatchObject([{ type: 'update', id, call: `PUT repos/example/lines/rulesets/${id}` }])
      expect(outcome.state).toBe('applied')
      expect(forgeState(stub).rulesets).toEqual([
        expect.objectContaining({
          id,
          enforcement: 'active',
          conditions: { ref_name: { include: ['refs/heads/rc-*', 'refs/heads/hotfix-*'], exclude: ['refs/heads/rc-old'] } },
          rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }],
          bypass_actors: bypass
        })
      ])
    })

    it('never touches a ruleset that is not ours, even one of the same kind', async () => {
      const id = seedRuleset(stub, { name: 'Somebody else', conditions: { ref_name: { include: ['refs/heads/master'] } }, rules: [NON_FAST_FORWARD, { type: 'deletion' }] })

      await applyProtection(input(), await readProtection(input()))

      expect(forgeState(stub).rulesets.find((ruleset) => ruleset.id === id)).toMatchObject({ name: 'Somebody else', rules: [NON_FAST_FORWARD, { type: 'deletion' }] })
      expect(names()).toEqual(['Somebody else', RELEASE_RULESET_NAME])
      expect(writes().every((call) => !call.includes(`/rulesets/${id}`))).toBe(true)
    })

    it('says that our ruleset does not apply to the branch when an exclusion keeps it out, and writes nothing', async () => {
      seedRuleset(stub, { name: RELEASE_RULESET_NAME, conditions: { ref_name: { include: ['refs/heads/rc-*'], exclude: ['refs/heads/rc-1.6.0'] } }, rules: [NON_FAST_FORWARD] })

      const plan = await readProtection(input())
      const outcome = await applyProtection(input(), plan)

      expect(plan.stuck).toContain('does not apply to rc-1.6.0')
      expect(outcome).toMatchObject({ state: 'failed', failure: { commands: [] } })
      expect(writes()).toEqual([])
    })
  })

  describe('without the permission: never silent, and a rerun finishes it', () => {
    it('writes nothing, says why, and prints the command an administrator runs with the ruleset in a file', async () => {
      setForge(stub, { admin: false })

      const plan = await readProtection(input())
      const outcome = await applyProtection(input(), plan)

      expect(plan.admin).toBe('no')
      expect(outcome.state).toBe('failed')
      expect(outcome.failure?.reason).toContain('has no admin permission')
      expect(writes()).toEqual([])
      const file = outcome.failure?.file ?? ''
      expect(outcome.failure?.commands).toEqual([`gh api --hostname github.com --method POST repos/example/lines/rulesets --input ${file}`])
      expect(existsSync(file)).toBe(true)
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ name: RELEASE_RULESET_NAME, rules: [{ type: 'non_fast_forward' }] })
    })

    it('completes on a rerun with an administrator: the ruleset is created, and nothing else is', async () => {
      setForge(stub, { admin: false })
      await applyProtection(input(), await readProtection(input()))

      setForge(stub, { admin: true })
      const outcome = await applyProtection(input(), await readProtection(input()))

      expect(outcome.state).toBe('applied')
      expect(names()).toEqual([RELEASE_RULESET_NAME])
    })

    it('says that the plan of the repository has no rulesets when the forge answers so to the write', async () => {
      setForge(stub, { fail: 'plan' })

      const outcome = await applyProtection(input(), await readProtection(input()))

      expect(outcome.state).toBe('failed')
      expect(outcome.failure?.reason).toContain('GitHub Pro, Team or Enterprise')
      expect(outcome.failure?.commands).toHaveLength(1)
    })

    it('says so when a token that looks like an administrator is refused by the forge all the same', async () => {
      setForge(stub, { fail: 'admin' })

      const outcome = await applyProtection(input(), await readProtection(input()))

      expect(outcome.state).toBe('failed')
      expect(outcome.failure?.reason).toContain('no permission to change the rulesets')
    })

    it('says so, with the rule to apply by hand, when the rulesets cannot even be listed (a plan with none)', async () => {
      setForge(stub, { fail: 'read-plan' })

      const plan = await readProtection(input())
      const outcome = await applyProtection(input(), plan)

      expect(plan.readError?.kind).toBe('plan')
      expect(outcome).toMatchObject({ state: 'failed' })
      expect(outcome.failure?.reason).toContain('GitHub Pro, Team or Enterprise')
      expect(outcome.failure?.reason).toContain('refuse force pushes (non-fast-forward updates) on rc-1.6.0')
      expect(writes()).toEqual([])
    })

    it('does not call it verified when the rules of the branch cannot be read afterwards', async () => {
      setForge(stub, { fail: 'read-rules' })

      const plan = await readProtection(input())
      const outcome = await applyProtection(input(), plan)

      expect(plan.warnings.join('\n')).toContain('could not be read')
      expect(outcome).toMatchObject({ state: 'applied', warnings: [expect.stringContaining('could not be read after the change')] })
    })
  })

  describe('milestone and stream lines', () => {
    const milestone = (over: Over = {}) => input({ branch: 'milestone/1.8.0', kind: 'milestone', ...over })

    it('sync rebase: accepts --force-with-lease, and creates nothing', async () => {
      const plan = await readProtection(milestone())
      const outcome = await applyProtection(milestone(), plan)

      expect(plan.expectation).toBe('accepts')
      expect(plan.actions).toEqual([])
      expect(plan.lines[0]).toEqual({ subject: 'milestone/1.8.0', text: 'accepts --force-with-lease (sync: rebase)', detail: 'no ruleset refuses it (classic branch protection is not read)' })
      expect(outcome).toMatchObject({ state: 'ok', detail: 'no rule refuses force pushes on the branch' })
      expect(names()).toEqual([])
    })

    it('sync rebase: reports a rule that is not ours by name, with the pattern to exclude, and never edits it', async () => {
      const id = seedRuleset(stub, { name: 'Protect every branch', conditions: { ref_name: { include: ['refs/heads/**'] } }, rules: [NON_FAST_FORWARD] })

      const plan = await readProtection(milestone())
      const outcome = await applyProtection(milestone(), plan)

      expect(plan.blockedBy).toEqual([{ id, name: 'Protect every branch', sourceType: 'Repository', source: 'example/lines' }])
      expect(plan.lines[0].text).toBe('refuses force pushes')
      expect(plan.lines[0].detail).toContain('blocked by ruleset "Protect every branch" (id 100, repository): exclude milestone/* from it')
      expect(outcome).toMatchObject({ state: 'blocked-by', failure: { reason: 'a ruleset that is not ours refuses force pushes on the line' } })
      expect(outcome.detail).toContain('does not accept --force-with-lease')
      expect(writes()).toEqual([])
    })

    it('sync rebase: names the stream pattern to exclude for a stream line', async () => {
      seedRuleset(stub, { name: 'Protect every branch', conditions: { ref_name: { include: ['refs/heads/**'] } }, rules: [NON_FAST_FORWARD] })

      const plan = await readProtection(milestone({ branch: 'stream/skylode', kind: 'stream' }))

      expect(plan.lines[0].detail).toContain('exclude stream/* from it')
    })

    it('sync rebase: deletes our own merge-era ruleset, which is the only way protection is loosened', async () => {
      const id = seedRuleset(stub, {
        name: MERGE_LINES_RULESET_NAME,
        conditions: { ref_name: { include: ['refs/heads/milestone/*', 'refs/heads/stream/*'] } },
        rules: [NON_FAST_FORWARD]
      })

      const plan = await readProtection(milestone())
      const outcome = await applyProtection(milestone(), plan)

      expect(plan.actions).toMatchObject([{ type: 'delete', id, call: `DELETE repos/example/lines/rulesets/${id}` }])
      expect(plan.lines[0].detail).toContain('is ours, left from sync: merge, and is deleted')
      expect(outcome.state).toBe('applied')
      expect(outcome.detail).toBe('the branch accepts --force-with-lease')
      expect(names()).toEqual([])
    })

    it('sync rebase: deletes ours and still reports a foreign rule that refuses', async () => {
      seedRuleset(stub, { name: MERGE_LINES_RULESET_NAME, conditions: { ref_name: { include: ['refs/heads/milestone/*'] } }, rules: [NON_FAST_FORWARD] })
      seedRuleset(stub, { name: 'Protect every branch', conditions: { ref_name: { include: ['refs/heads/**'] } }, rules: [NON_FAST_FORWARD] })

      const outcome = await applyProtection(milestone(), await readProtection(milestone()))

      expect(outcome.state).toBe('blocked-by')
      expect(names()).toEqual(['Protect every branch'])
    })

    it('sync rebase, without admin: does not delete, and prints the command of the administrator', async () => {
      seedRuleset(stub, { name: MERGE_LINES_RULESET_NAME, conditions: { ref_name: { include: ['refs/heads/milestone/*'] } }, rules: [NON_FAST_FORWARD] })
      setForge(stub, { admin: false })

      const outcome = await applyProtection(milestone(), await readProtection(milestone()))

      expect(outcome.state).toBe('failed')
      expect(outcome.failure?.commands).toEqual(['gh api --hostname github.com --method DELETE repos/example/lines/rulesets/100'])
      expect(outcome.failure?.file).toBeNull()
      expect(names()).toEqual([MERGE_LINES_RULESET_NAME])
    })

    it('sync merge: creates the ruleset of the milestone and stream lines, and verifies it', async () => {
      const merge = { manifest: { workflow: { lines: { sync: 'merge' } } } }
      const plan = await readProtection(milestone(merge))
      const outcome = await applyProtection(milestone(merge), plan)

      expect(plan.expectation).toBe('refuses')
      expect(plan.actions).toMatchObject([{ type: 'create', name: MERGE_LINES_RULESET_NAME }])
      expect(outcome.state).toBe('applied')
      expect(forgeState(stub).rulesets[0]?.conditions.ref_name?.include).toEqual(['refs/heads/milestone/*', 'refs/heads/stream/*'])
      // a second run writes nothing
      const second = await applyProtection(milestone(merge), await readProtection(milestone(merge)))
      expect(second.state).toBe('already')
      expect(names()).toEqual([MERGE_LINES_RULESET_NAME])
    })

    it('says, for a line that is not the release line, where the release line stands: read only', async () => {
      const without = await readProtection(milestone())

      expect(without.lines[1]).toEqual({
        subject: 'rc-*',
        text: 'is not protected by us yet',
        detail: 'not protected yet: ruleset "SaaSFoundry lines: release" is set when a release is frozen (sf workflow line create --freeze)'
      })

      seedRuleset(stub, { name: RELEASE_RULESET_NAME, conditions: { ref_name: { include: ['refs/heads/rc-*'] } }, rules: [NON_FAST_FORWARD] })
      const withIt = await readProtection(milestone())

      expect(withIt.lines[1]).toMatchObject({ subject: 'rc-*', text: 'refuses force pushes' })
      expect(withIt.actions).toEqual([])
    })
  })

  describe('the working branch: read only, never created', () => {
    it('is protected when a rule asks for a pull request, and never written', async () => {
      seedRuleset(stub, { name: 'Develop', conditions: { ref_name: { include: ['refs/heads/develop'] } }, rules: [{ type: 'pull_request' }, NON_FAST_FORWARD] })

      const plan = await readProtection(input())

      expect(plan.lines[plan.lines.length - 1]).toEqual({ subject: 'develop', text: 'protected', detail: 'read only, never changed here' })
      expect(plan.warnings).toEqual([])
    })

    it('is a warning when nothing protects it, and never a failure', async () => {
      const plan = await readProtection(input())
      const outcome = await applyProtection(input(), plan)

      expect(plan.lines[plan.lines.length - 1]).toMatchObject({ subject: 'develop', text: 'unprotected' })
      expect(plan.warnings[0]).toContain('"develop" is not protected')
      expect(plan.warnings[0]).toContain('never creates that protection')
      expect(outcome.state).toBe('applied')
      expect(names()).toEqual([RELEASE_RULESET_NAME])
    })

    it('is "unknown" when the forge does not say, and the plan goes on', async () => {
      setForge(stub, { fail: 'read-rules' })

      const plan = await readProtection(input())

      expect(plan.lines[plan.lines.length - 1]).toMatchObject({ subject: 'develop', text: 'protection unknown' })
    })
  })

  describe('what it cannot do', () => {
    it('says that origin is not on GitHub, with the rule to apply by hand, and calls nothing', async () => {
      const plan = await readProtection(input({ repository: null }))
      const outcome = await applyProtection(input({ repository: null }), plan)

      expect(plan.unsupported).toBe(
        'origin is not a GitHub repository this command can read, so it cannot protect the line: refuse force pushes (non-fast-forward updates) on rc-1.6.0, with a repository ruleset or a branch protection rule.'
      )
      expect(outcome).toMatchObject({ state: 'unsupported', failure: null })
      expect(ghCalls(stub)).toEqual([])
    })

    it('refuses before anything is changed when a pattern of the project holds a glob character', async () => {
      const plan = await readProtection(input({ releasePattern: 'rc*{version}' }))

      expect(plan.blocking).toContain('workflow.branchNaming.release')
      expect(ghCalls(stub)).toEqual([])
    })
  })
})
