import { retargetPullRequest } from '../../../lines/forge-pulls'
import type { GhApi, GithubRepository } from '../../../lines/protection'
import { forgeStub, ghCalls, pullRequestBase, seedPullRequest, setForge, stubApi, type ForgeStub } from '../../helpers/lines-forge-stub'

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
