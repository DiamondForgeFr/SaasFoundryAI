import {
  FORGE_LIST_LIMIT,
  FORGE_PULL_FIELDS,
  findLandingPulls,
  listPullsInto,
  openLandingPullRequest,
  parseForgePulls,
  readDeletionRules,
  readPushRules,
  retargetPullRequest
} from '../../../lines/forge-pulls'
import type { GhApi, GithubRepository } from '../../../lines/protection'
import { forgeStub, forgeState, ghCalls, installOriginHook, pullRequestBase, seedPullRequest, seedRuleset, setForge, stubApi, githubOrigin, type ForgeStub } from '../../helpers/lines-forge-stub'
import { linesRepo } from '../../helpers/lines-git-fixture'

// #1439 — the one write of the lines to a pull request: its base branch. It is played on the stub forge (a `gh` that is a script), so that the arguments the
// code gives `gh` are the ones checked: the repository is explicit, and the base is read back from the forge, never taken from what `gh pr edit` said.

const REPOSITORY: GithubRepository = { host: 'github.com', owner: 'example', repo: 'lines' }

describe('retargetPullRequest (#1439)', () => {
  let stub: ForgeStub

  beforeEach(() => {
    stub = forgeStub()
    seedPullRequest(stub, { number: 50, baseRefName: 'milestone/1.7.0', headRefName: 'feature/42-thing', headRefOid: 'a'.repeat(40) })
  })
  afterEach(() => stub.cleanup())

  const retarget = (number: number, base: string, over: { forbidden?: string[]; gh?: GhApi } = {}) =>
    retargetPullRequest(number, base, { repository: REPOSITORY, gh: over.gh ?? stubApi(stub), ...(over.forbidden === undefined ? {} : { forbidden: over.forbidden }) })

  it('edits the base of an open pull request, and reads it back from the forge', async () => {
    expect(await retarget(50, 'milestone/1.8.0')).toEqual({ ok: true, changed: true, base: 'milestone/1.8.0' })
    expect(pullRequestBase(stub, 50)).toBe('milestone/1.8.0')
    expect(ghCalls(stub)).toEqual(['VIEW pr 50', 'EDIT pr 50', 'VIEW pr 50'])
  })

  it('names the repository of origin on every call, never the one gh would resolve from the checkout', async () => {
    const calls: string[][] = []
    const gh = stubApi(stub)
    await retarget(50, 'milestone/1.8.0', { gh: (args, input) => (calls.push(args), gh(args, input)) })
    expect(calls).toEqual([
      ['pr', 'view', '50', '--repo', 'example/lines', '--json', 'state,baseRefName,isCrossRepository'],
      ['pr', 'edit', '50', '--repo', 'example/lines', '--base', 'milestone/1.8.0'],
      ['pr', 'view', '50', '--repo', 'example/lines', '--json', 'state,baseRefName,isCrossRepository']
    ])
  })

  it('writes nothing when the pull request goes into that base already (a rerun)', async () => {
    expect(await retarget(50, 'milestone/1.7.0')).toEqual({ ok: true, changed: false, base: 'milestone/1.7.0' })
    expect(ghCalls(stub)).toEqual(['VIEW pr 50'])
  })

  it('does not report a retarget the forge did not take: only what the read-back confirms is done', async () => {
    setForge(stub, { fail: 'pr-edit-ignored' })
    const done = await retarget(50, 'milestone/1.8.0')
    expect(done).toMatchObject({ ok: false, kind: 'failed' })
    expect(done.ok === false && done.message).toBe('pull request #50 was asked to go to milestone/1.8.0, but the forge says its base is milestone/1.7.0.')
    expect(pullRequestBase(stub, 50)).toBe('milestone/1.7.0')
  })

  it.each([
    ['merged', 'MERGED'],
    ['closed', 'CLOSED']
  ] as const)('refuses a pull request that is %s, and changes nothing', async (word, state) => {
    seedPullRequest(stub, { number: 51, baseRefName: 'milestone/1.7.0', headRefName: 'feature/43-x', headRefOid: 'b'.repeat(40), state })
    const done = await retarget(51, 'milestone/1.8.0')
    expect(done).toEqual({ ok: false, kind: 'refused', message: `pull request #51 is ${word}, not open: its base is not changed.` })
    expect(ghCalls(stub)).toEqual(['VIEW pr 51'])
  })

  it('refuses a pull request that comes from a fork', async () => {
    seedPullRequest(stub, { number: 52, baseRefName: 'milestone/1.7.0', headRefName: 'feature/44-x', headRefOid: 'c'.repeat(40), isCrossRepository: true })
    expect(await retarget(52, 'milestone/1.8.0')).toMatchObject({ ok: false, kind: 'refused', message: 'pull request #52 comes from a fork: its base is not changed from here.' })
    expect(ghCalls(stub)).toEqual(['VIEW pr 52'])
  })

  it('refuses a base the caller forbids (the release branch), and a base that is not a plain branch name, before gh runs', async () => {
    expect(await retarget(50, 'master', { forbidden: ['master'] })).toEqual({ ok: false, kind: 'refused', message: 'master is the release branch: a pull request is never retargeted straight to it.' })
    for (const base of ['', '--base', '-x', 'a b', 'a..b', 'refs/heads/x', 'x\ny', '/x']) {
      expect(await retarget(50, base)).toMatchObject({ ok: false, kind: 'refused' })
    }
    expect(ghCalls(stub)).toEqual([])
  })

  it('refuses what is not the number of a pull request', async () => {
    for (const number of [0, -1, 1.5, Number.NaN]) expect(await retarget(number, 'milestone/1.8.0')).toMatchObject({ ok: false, kind: 'refused' })
    expect(ghCalls(stub)).toEqual([])
  })

  it('says the pull request could not be read, or edited, with the first line gh gave', async () => {
    expect(await retarget(99, 'milestone/1.8.0')).toMatchObject({
      ok: false,
      kind: 'failed',
      message: expect.stringContaining('pull request #99 could not be read: GraphQL: Could not resolve to a PullRequest')
    })
    setForge(stub, { fail: 'pr-edit' })
    expect(await retarget(50, 'milestone/1.8.0')).toMatchObject({ ok: false, kind: 'failed', message: expect.stringContaining('pull request #50 was not retargeted to milestone/1.8.0') })
    setForge(stub, { fail: 'pr-view' })
    expect(await retarget(50, 'milestone/1.8.0')).toMatchObject({ ok: false, kind: 'failed', message: expect.stringContaining('pull request #50 could not be read') })
  })

  it('says it was asked to retarget, and could not read the base back, when the second read fails', async () => {
    let views = 0
    const gh = stubApi(stub)
    const done = await retarget(50, 'milestone/1.8.0', {
      gh: async (args, input) => {
        if (args[1] === 'view' && (views += 1) === 2) throw new Error('the forge did not answer')
        return gh(args, input)
      }
    })
    expect(done).toEqual({ ok: false, kind: 'failed', message: 'pull request #50 was asked to go to milestone/1.8.0, but its base could not be read back: the forge did not answer' })
  })

  it('does not trust an answer that is not a pull request', async () => {
    for (const answer of ['', 'null', '[]', '{"state":"OPEN"}', '{"state":"OPEN","baseRefName":""}', 'not json']) {
      expect(await retarget(50, 'milestone/1.8.0', { gh: async () => answer })).toMatchObject({ ok: false, kind: 'failed', message: expect.stringContaining('could not be read') })
    }
  })

  it('redacts the credentials of an address that gh printed in its failure', async () => {
    const done = await retarget(50, 'milestone/1.8.0', {
      gh: async () => {
        throw new Error('fatal: unable to access https://user:secret-token@github.com/example/lines.git/')
      }
    })
    expect(done.ok === false && done.message).toContain('https://github.com/example/lines.git/')
    expect(done.ok === false && done.message).not.toContain('secret-token')
  })
})

// #1440 — what `line land` asks of the forge: the pull requests of a line (every state), the landing pull request it opens as a draft, and the rules that apply to the
// line. Played on the stub forge, so that the arguments the code gives `gh` are the ones checked: the repository is explicit, and nothing reaches a merge endpoint.

const OID = (letter: string): string => letter.repeat(40)
const pullOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  number: 7,
  title: 'a pull request',
  state: 'OPEN',
  isDraft: false,
  isCrossRepository: false,
  headRefName: 'feature/1-x',
  baseRefName: 'milestone/1.7.0',
  headRefOid: OID('a'),
  mergeCommit: null,
  url: 'https://github.com/example/lines/pull/7',
  ...over
})

describe('parseForgePulls (#1440)', () => {
  it('reads what gh pr list prints with the fields it was asked for', () => {
    const parsed = parseForgePulls(JSON.stringify([pullOf(), pullOf({ number: 8, state: 'MERGED', isDraft: true, mergeCommit: { oid: OID('b') }, url: undefined })]))

    expect(parsed).toEqual({
      ok: true,
      value: [
        {
          number: 7,
          title: 'a pull request',
          state: 'OPEN',
          draft: false,
          crossRepository: false,
          head: 'feature/1-x',
          base: 'milestone/1.7.0',
          headSha: OID('a'),
          mergeSha: null,
          url: 'https://github.com/example/lines/pull/7'
        },
        { number: 8, title: 'a pull request', state: 'MERGED', draft: true, crossRepository: false, head: 'feature/1-x', base: 'milestone/1.7.0', headSha: OID('a'), mergeSha: OID('b'), url: '' }
      ]
    })
  })

  it('asks for the merge commit among its fields', () => {
    expect(FORGE_PULL_FIELDS.split(',')).toEqual(expect.arrayContaining(['number', 'state', 'isDraft', 'headRefOid', 'mergeCommit', 'baseRefName', 'headRefName', 'isCrossRepository']))
  })

  it.each([
    ['not json', 'is not JSON'],
    ['{}', 'is not a JSON array'],
    ['[1]', 'is not an object'],
    [JSON.stringify([pullOf({ number: 0 })]), 'has no number'],
    [JSON.stringify([pullOf({ title: null })]), 'has no title'],
    [JSON.stringify([pullOf({ state: 'DRAFT' })]), 'has no state'],
    [JSON.stringify([pullOf({ isDraft: 'no' })]), 'does not say whether it is a draft'],
    [JSON.stringify([pullOf({ isCrossRepository: undefined })]), 'does not say whether its head is in a fork'],
    [JSON.stringify([pullOf({ headRefName: '' })]), 'has no head branch'],
    [JSON.stringify([pullOf({ baseRefName: 3 })]), 'has no base branch'],
    [JSON.stringify([pullOf({ headRefOid: 'abc' })]), 'has no head commit'],
    [JSON.stringify([pullOf({ mergeCommit: { oid: 'abc' } })]), 'has a merge commit that is not a commit'],
    [JSON.stringify([pullOf({ state: 'MERGED' })]), 'is merged and names no merge commit']
  ])('does not trust %s: it is a failure, with what is wrong', (output, detail) => {
    const parsed = parseForgePulls(output)

    expect(parsed.ok).toBe(false)
    expect(parsed.ok ? '' : parsed.detail).toContain(detail)
  })
})

describe('the pull requests of a line (#1440)', () => {
  let stub: ForgeStub

  beforeEach(() => {
    stub = forgeStub()
    seedPullRequest(stub, { number: 11, baseRefName: 'milestone/1.7.0', headRefName: 'feature/1501-x', headRefOid: OID('a') })
    seedPullRequest(stub, { number: 12, baseRefName: 'milestone/1.7.0', headRefName: 'feature/1502-y', headRefOid: OID('b'), state: 'MERGED', mergeCommit: { oid: OID('c') } })
    seedPullRequest(stub, { number: 13, baseRefName: 'milestone/1.8.0', headRefName: 'feature/1503-z', headRefOid: OID('d') })
    seedPullRequest(stub, { number: 20, baseRefName: 'develop', headRefName: 'milestone/1.7.0', headRefOid: OID('e'), state: 'CLOSED' })
    seedPullRequest(stub, { number: 21, baseRefName: 'develop', headRefName: 'milestone/1.7.0', headRefOid: OID('f'), state: 'MERGED', mergeCommit: { oid: OID('1') } })
    seedPullRequest(stub, { number: 22, baseRefName: 'develop', headRefName: 'milestone/1.7.0', headRefOid: OID('2'), isCrossRepository: true })
  })
  afterEach(() => stub.cleanup())

  describe('listPullsInto', () => {
    it('lists the open pull requests whose base is the line, and no other', async () => {
      const listed = await listPullsInto('milestone/1.7.0', { repository: REPOSITORY, gh: stubApi(stub) })

      expect(listed.ok && listed.value.map((pull) => pull.number)).toEqual([11])
    })

    it('names the repository of origin, the state and the base, so that gh never resolves them from the checkout', async () => {
      const calls: string[][] = []
      const gh = stubApi(stub)

      await listPullsInto('milestone/1.7.0', { repository: REPOSITORY, gh: (args, input) => (calls.push(args), gh(args, input)) })

      expect(calls).toEqual([['pr', 'list', '--repo', 'example/lines', '--state', 'open', '--base', 'milestone/1.7.0', '--limit', String(FORGE_LIST_LIMIT + 1), '--json', FORGE_PULL_FIELDS]])
    })

    it('refuses a base that is not a plain branch name, before gh runs', async () => {
      for (const base of ['', '--base', 'a b', 'a..b']) expect(await listPullsInto(base, { repository: REPOSITORY, gh: stubApi(stub) })).toMatchObject({ ok: false })
      expect(ghCalls(stub)).toEqual([])
    })

    it('is a failure, with the words of the forge, when the forge refuses', async () => {
      setForge(stub, { fail: 'pr-list' })

      const listed = await listPullsInto('milestone/1.7.0', { repository: REPOSITORY, gh: stubApi(stub) })

      expect(listed.ok).toBe(false)
      expect(listed.ok ? '' : listed.detail).toContain('Resource not accessible')
    })

    it('counts a list that reached its limit as unknown: what is cut is not known to be absent', async () => {
      const full = Array.from({ length: FORGE_LIST_LIMIT + 1 }, (_, index) => pullOf({ number: index + 1 }))

      const listed = await listPullsInto('milestone/1.7.0', { repository: REPOSITORY, gh: async () => JSON.stringify(full) })

      expect(listed).toEqual({ ok: false, detail: `more than ${FORGE_LIST_LIMIT} pull requests answer, and the list is cut` })
    })

    it('does not trust an answer that is not the list', async () => {
      expect(await listPullsInto('milestone/1.7.0', { repository: REPOSITORY, gh: async () => 'null' })).toMatchObject({ ok: false })
    })
  })

  describe('findLandingPulls', () => {
    it('finds the pull requests from the line into the working branch, in every state, newest first, and leaves out a fork', async () => {
      const found = await findLandingPulls('milestone/1.7.0', 'develop', { repository: REPOSITORY, gh: stubApi(stub) })

      expect(found.ok && found.value.map((pull) => [pull.number, pull.state, pull.mergeSha])).toEqual([
        [21, 'MERGED', OID('1')],
        [20, 'CLOSED', null]
      ])
    })

    it('asks for every state, from the head and into the base, in the repository of origin', async () => {
      const calls: string[][] = []
      const gh = stubApi(stub)

      await findLandingPulls('milestone/1.7.0', 'develop', { repository: REPOSITORY, gh: (args, input) => (calls.push(args), gh(args, input)) })

      expect(calls).toEqual([
        ['pr', 'list', '--repo', 'example/lines', '--state', 'all', '--head', 'milestone/1.7.0', '--base', 'develop', '--limit', String(FORGE_LIST_LIMIT + 1), '--json', FORGE_PULL_FIELDS]
      ])
    })

    it('finds none for a line nobody opened a pull request for', async () => {
      expect(await findLandingPulls('milestone/1.9.0', 'develop', { repository: REPOSITORY, gh: stubApi(stub) })).toEqual({ ok: true, value: [] })
    })

    it('refuses a branch that is not a plain branch name, before gh runs', async () => {
      expect(await findLandingPulls('--head', 'develop', { repository: REPOSITORY, gh: stubApi(stub) })).toMatchObject({ ok: false })
      expect(await findLandingPulls('milestone/1.7.0', 'a b', { repository: REPOSITORY, gh: stubApi(stub) })).toMatchObject({ ok: false })
      expect(ghCalls(stub)).toEqual([])
    })
  })
})

describe('openLandingPullRequest (#1440)', () => {
  let stub: ForgeStub
  let fixture: ReturnType<typeof linesRepo>

  beforeEach(() => {
    fixture = linesRepo()
    stub = forgeStub()
    githubOrigin(fixture.repo.git, fixture.repo.originDir)
    fixture.pushed('milestone/1.7.0')
    installOriginHook(stub, fixture.repo.originDir)
  })
  afterEach(() => {
    stub.cleanup()
    fixture.cleanup()
  })

  const text = { line: 'milestone/1.7.0', working: 'develop', title: 'chore: land milestone/1.7.0 on develop', body: 'Lands the line.' }

  it('opens a draft through the REST API of the repository of origin, with the body it was given, and answers what the forge answered', async () => {
    const calls: Array<{ args: string[]; input: string | undefined }> = []
    const gh = stubApi(stub)

    const opened = await openLandingPullRequest(text, { repository: REPOSITORY, gh: (args, input) => (calls.push({ args, input }), gh(args, input)) })

    expect(opened).toEqual({ ok: true, number: 200, url: 'https://github.com/example/lines/pull/200', draft: true })
    expect(calls).toHaveLength(1)
    expect(calls[0].args).toEqual(['api', '--hostname', 'github.com', '--method', 'POST', 'repos/example/lines/pulls', '--input', '-'])
    expect(JSON.parse(calls[0].input ?? '')).toEqual({ title: text.title, head: 'milestone/1.7.0', base: 'develop', body: text.body, draft: true })
    expect(forgeState(stub).pullRequests?.[0]).toMatchObject({ number: 200, headRefName: 'milestone/1.7.0', baseRefName: 'develop', isDraft: true, state: 'OPEN' })
  })

  it('reaches no merge endpoint: the only write is the creation of the pull request', async () => {
    await openLandingPullRequest(text, { repository: REPOSITORY, gh: stubApi(stub) })

    expect(ghCalls(stub)).toEqual(['POST repos/example/lines/pulls'])
  })

  it('reports a pull request the forge refused, with its words, and one it answered nothing sensible for', async () => {
    setForge(stub, { fail: 'pr-create' })
    const refused = await openLandingPullRequest(text, { repository: REPOSITORY, gh: stubApi(stub) })
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining('the pull request was not opened') })

    for (const answer of ['', 'not json', '[]', '{}', '{"number":0}', '{"number":"7"}']) {
      const odd = await openLandingPullRequest(text, { repository: REPOSITORY, gh: async () => answer })
      expect(odd).toMatchObject({ ok: false, message: expect.stringContaining('not a pull request') })
    }
  })

  it('refuses a branch that is not a plain branch name, before gh runs', async () => {
    expect(await openLandingPullRequest({ ...text, line: '--head' }, { repository: REPOSITORY, gh: stubApi(stub) })).toMatchObject({ ok: false })
    expect(await openLandingPullRequest({ ...text, working: 'a b' }, { repository: REPOSITORY, gh: stubApi(stub) })).toMatchObject({ ok: false })
    expect(ghCalls(stub)).toEqual([])
  })
})

describe('readDeletionRules (#1440)', () => {
  let stub: ForgeStub
  beforeEach(() => {
    stub = forgeStub()
  })
  afterEach(() => stub.cleanup())

  it('finds the rules that forbid deleting the branch, and no other, with where they come from', async () => {
    const id = seedRuleset(stub, { name: 'keep', conditions: { ref_name: { include: ['refs/heads/milestone/*'] } }, rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }] })
    seedRuleset(stub, { name: 'elsewhere', conditions: { ref_name: { include: ['refs/heads/release/*'] } }, rules: [{ type: 'deletion' }] })

    const read = await readDeletionRules('milestone/1.7.0', { repository: REPOSITORY, gh: stubApi(stub) })

    expect(read).toEqual({ ok: true, value: [{ rulesetId: id, source: 'example/lines' }] })
    expect(ghCalls(stub)).toEqual(['GET repos/example/lines/rules/branches/milestone%2F1.7.0'])
  })

  it('finds none when nothing forbids it', async () => {
    expect(await readDeletionRules('milestone/1.7.0', { repository: REPOSITORY, gh: stubApi(stub) })).toEqual({ ok: true, value: [] })
  })

  it('is a failure when the forge cannot answer, and for an answer that is not a list', async () => {
    setForge(stub, { fail: 'read-rules' })
    expect(await readDeletionRules('milestone/1.7.0', { repository: REPOSITORY, gh: stubApi(stub) })).toMatchObject({ ok: false })
    for (const answer of ['not json', '{}', 'null']) expect(await readDeletionRules('milestone/1.7.0', { repository: REPOSITORY, gh: async () => answer })).toMatchObject({ ok: false })
  })

  it('refuses a branch that is not a plain branch name, before gh runs', async () => {
    expect(await readDeletionRules('a b', { repository: REPOSITORY, gh: stubApi(stub) })).toMatchObject({ ok: false })
    expect(ghCalls(stub)).toEqual([])
  })
})

describe('readPushRules (#1440)', () => {
  let stub: ForgeStub
  beforeEach(() => {
    stub = forgeStub()
  })
  afterEach(() => stub.cleanup())

  it('finds the rules that refuse a push that only adds commits, with their kind and where they come from, and none that only refuse a force push or a deletion', async () => {
    const id = seedRuleset(stub, {
      name: 'locked',
      conditions: { ref_name: { include: ['refs/heads/milestone/*'] } },
      rules: [{ type: 'update' }, { type: 'pull_request' }, { type: 'required_linear_history' }, { type: 'non_fast_forward' }, { type: 'deletion' }]
    })
    seedRuleset(stub, { name: 'elsewhere', conditions: { ref_name: { include: ['refs/heads/release/*'] } }, rules: [{ type: 'update' }] })

    const read = await readPushRules('milestone/1.7.0', { repository: REPOSITORY, gh: stubApi(stub) })

    expect(read).toEqual({
      ok: true,
      value: [
        { type: 'update', rulesetId: id, source: 'example/lines' },
        { type: 'pull_request', rulesetId: id, source: 'example/lines' },
        { type: 'required_linear_history', rulesetId: id, source: 'example/lines' }
      ]
    })
    expect(ghCalls(stub)).toEqual(['GET repos/example/lines/rules/branches/milestone%2F1.7.0'])
  })

  it('finds none for a rule that refuses force pushes only: a merge commit pushed on top of the line is accepted', async () => {
    seedRuleset(stub, { name: 'no force', conditions: { ref_name: { include: ['refs/heads/milestone/*'] } }, rules: [{ type: 'non_fast_forward' }] })

    expect(await readPushRules('milestone/1.7.0', { repository: REPOSITORY, gh: stubApi(stub) })).toEqual({ ok: true, value: [] })
  })

  it('is a failure when the forge cannot answer, and a branch that is not a plain branch name is refused before gh runs', async () => {
    setForge(stub, { fail: 'read-rules' })
    expect(await readPushRules('milestone/1.7.0', { repository: REPOSITORY, gh: stubApi(stub) })).toMatchObject({ ok: false })
    expect(await readPushRules('a b', { repository: REPOSITORY, gh: stubApi(stub) })).toMatchObject({ ok: false })
  })
})
