import { judgeLanding, mergedPullOfLine, type LandingFacts, type LandingPull } from '../../../lines/land'

// #1440 (FR-LINES-009) — where a landing stands, from the facts git and the forge gave: no git and no forge here. Each answer is safe for what it lets the command do
// next: the line is deleted only when it landed, and a line that grew after its merge is never deleted.

const LINE = 'a'.repeat(40)
const WORK = 'b'.repeat(40)
const MERGE = 'c'.repeat(40)
const OLD_HEAD = 'd'.repeat(40)

const pull = (over: Partial<LandingPull> = {}): LandingPull => ({
  number: 200,
  title: 'chore: land milestone/1.7.0 on develop',
  draft: false,
  headSha: LINE,
  mergeSha: MERGE,
  url: 'https://github.com/example/lines/pull/200',
  ...over
})

/** The facts of a line that is on origin, ahead of the working branch (12 commits), which it holds: nothing was merged. */
const facts = (over: Partial<LandingFacts> = {}): LandingFacts => ({
  lineTip: LINE,
  workTip: WORK,
  contained: true,
  tipOnWorking: false,
  missing: 12,
  mergeCommit: null,
  open: null,
  merged: null,
  ...over
})

describe('judgeLanding', () => {
  describe('the line is on origin and not on the working branch yet', () => {
    it('prepares it: nothing to update when it holds the working branch, a landing pull request to open', () => {
      expect(judgeLanding(facts(), 'merge')).toEqual({ phase: 'prepare', update: false, open: null })
    })

    it('prepares an update when the working branch has commits the line does not hold', () => {
      expect(judgeLanding(facts({ contained: false }), 'merge')).toEqual({ phase: 'prepare', update: true, open: null })
    })

    it('carries the open landing pull request, so that none is opened twice', () => {
      expect(judgeLanding(facts({ open: pull({ draft: true, mergeSha: null }) }), 'rebase')).toMatchObject({ phase: 'prepare', open: { number: 200, draft: true } })
    })

    it('ignores a pull request that was merged with another head: the line was rewritten since, and lands again', () => {
      const merged = { pull: pull({ headSha: OLD_HEAD }), headInLine: false, onWorking: true, mergeParents: 2 }

      expect(judgeLanding(facts({ merged }), 'merge')).toMatchObject({ phase: 'prepare' })
    })

    it('cannot tell when git cannot say whether the line holds the working branch', () => {
      expect(judgeLanding(facts({ contained: null }), 'merge')).toMatchObject({ phase: 'unknown' })
    })

    it('prepares a line whose patches are all on the working branch with no merged pull request to say how they got there: cherry-picked by hand, it is not deleted', () => {
      expect(judgeLanding(facts({ missing: 0 }), 'merge')).toEqual({ phase: 'prepare', update: false, open: null })
    })

    it('does not update such a line even when it lacks commits of the working branch: a rebase would leave nothing of it, and no pull request could be opened', () => {
      expect(judgeLanding(facts({ missing: 0, contained: false }), 'rebase')).toEqual({ phase: 'prepare', update: false, open: null })
    })

    it('prepares it with its open landing pull request when its patches are all there and nothing was merged, so that the developer merges or closes it', () => {
      const open = pull({ draft: true, mergeSha: null })

      expect(judgeLanding(facts({ missing: 0, open }), 'merge')).toMatchObject({ phase: 'prepare', open: { number: 200 } })
    })
  })

  describe('the line is on the working branch', () => {
    it('by a merge commit that has its tip as its second parent', () => {
      const landed = judgeLanding(facts({ tipOnWorking: true, missing: 0, mergeCommit: MERGE }), 'merge')

      expect(landed).toEqual({ phase: 'landed', method: 'merge-commit', mergedBy: null, warnings: [] })
    })

    it('by a fast-forward: the working branch is the line, which says so when a pull request carried it', () => {
      const landed = judgeLanding(facts({ workTip: LINE, tipOnWorking: true, missing: 0, merged: { pull: pull({ mergeSha: LINE }), headInLine: true, onWorking: true, mergeParents: 1 } }), 'rebase')

      expect(landed).toMatchObject({ phase: 'landed', method: 'fast-forward', mergedBy: { number: 200 }, warnings: [] })
    })

    it('with nothing ahead of the working branch: already there, whatever the method', () => {
      expect(judgeLanding(facts({ tipOnWorking: true, missing: 0 }), 'merge')).toMatchObject({ phase: 'landed', method: 'already-on-working', warnings: [] })
    })

    it('by a rebase-merge: every patch of the line is there by content, with other commit ids', () => {
      const merged = { pull: pull(), headInLine: true, onWorking: true, mergeParents: 1 }

      expect(judgeLanding(facts({ missing: 0, merged }), 'rebase')).toMatchObject({ phase: 'landed', method: 'rebase', warnings: [] })
    })

    it('by a rebase-merge, and a commit pushed since that adds no patch: the merged pull request and the content say it landed', () => {
      const merged = { pull: pull({ headSha: OLD_HEAD }), headInLine: true, onWorking: true, mergeParents: 1 }

      expect(judgeLanding(facts({ missing: 0, merged }), 'rebase')).toMatchObject({ phase: 'landed', method: 'rebase', mergedBy: { number: 200 } })
    })

    it('by a squash: the pull request that was merged had this tip as its head, though no patch of the line is there one by one', () => {
      const merged = { pull: pull(), headInLine: true, onWorking: true, mergeParents: 1 }

      expect(judgeLanding(facts({ merged }), 'merge')).toMatchObject({ phase: 'landed', method: 'squash' })
    })

    it('by a merge commit the forge made: two parents, no second parent to compare', () => {
      const merged = { pull: pull(), headInLine: true, onWorking: true, mergeParents: 2 }

      expect(judgeLanding(facts({ merged }), 'merge')).toMatchObject({ phase: 'landed', method: 'merge-commit' })
    })

    it('is not landed when the merge commit of the pull request is not on the working branch (a merge that was reverted, a pull request merged elsewhere)', () => {
      const merged = { pull: pull(), headInLine: true, onWorking: false, mergeParents: 2 }

      expect(judgeLanding(facts({ merged }), 'merge')).toMatchObject({ phase: 'prepare' })
    })

    it('cannot tell when git cannot say whether the tip is on the working branch, or which commits it lacks', () => {
      expect(judgeLanding(facts({ tipOnWorking: null }), 'merge')).toMatchObject({ phase: 'unknown' })
      expect(judgeLanding(facts({ missing: null }), 'merge')).toMatchObject({ phase: 'unknown' })
    })
  })

  describe('a line that was landed another way than the configuration says is a warning, never a refusal', () => {
    const rebased = { pull: pull(), headInLine: true, onWorking: true, mergeParents: 1 }

    it('a squash under land: merge names what it costs', () => {
      const landed = judgeLanding(facts({ merged: rebased }), 'merge')

      expect(landed).toMatchObject({ phase: 'landed', method: 'squash' })
      expect(landed.phase === 'landed' ? landed.warnings : []).toEqual([expect.stringContaining('landed by a squash, and workflow.lines.land is merge')])
    })

    it('a rebase under land: merge says there is no merge commit to revert', () => {
      const landed = judgeLanding(facts({ missing: 0, merged: rebased }), 'merge')

      expect(landed.phase === 'landed' ? landed.warnings : []).toEqual([expect.stringContaining('landed by a rebase, and workflow.lines.land is merge')])
    })

    it('a merge commit under land: rebase says the history is not linear', () => {
      const landed = judgeLanding(facts({ tipOnWorking: true, missing: 0, mergeCommit: MERGE }), 'rebase')

      expect(landed.phase === 'landed' ? landed.warnings : []).toEqual([expect.stringContaining('landed with a merge commit, and workflow.lines.land is rebase')])
    })

    it('a squash under land: rebase says the commits are one', () => {
      const landed = judgeLanding(facts({ merged: rebased }), 'rebase')

      expect(landed.phase === 'landed' ? landed.warnings : []).toEqual([expect.stringContaining('landed by a squash, and workflow.lines.land is rebase')])
    })

    it('what the configuration says is not warned about', () => {
      expect(judgeLanding(facts({ tipOnWorking: true, missing: 0, mergeCommit: MERGE }), 'merge')).toMatchObject({ warnings: [] })
      expect(judgeLanding(facts({ missing: 0, merged: rebased }), 'rebase')).toMatchObject({ warnings: [] })
    })
  })

  describe('a line that grew after its landing pull request was merged', () => {
    it('is refused: deleting it would lose the commits pushed since', () => {
      const merged = { pull: pull({ headSha: OLD_HEAD }), headInLine: true, onWorking: true, mergeParents: 2 }

      expect(judgeLanding(facts({ merged }), 'merge')).toEqual({ phase: 'moved-after-merge', mergedBy: pull({ headSha: OLD_HEAD }) })
    })

    it('is not one when the line was rewritten since: its old head is not in it', () => {
      const merged = { pull: pull({ headSha: OLD_HEAD }), headInLine: false, onWorking: true, mergeParents: 2 }

      expect(judgeLanding(facts({ merged }), 'merge').phase).toBe('prepare')
    })
  })

  describe('the line is gone from origin', () => {
    const gone = (over: Partial<LandingFacts> = {}): LandingFacts => facts({ lineTip: null, contained: null, tipOnWorking: null, missing: null, ...over })

    it('and a merged landing pull request put it on the working branch: it landed', () => {
      const merged = { pull: pull(), headInLine: null, onWorking: true, mergeParents: 2 }

      expect(judgeLanding(gone({ merged }), 'merge')).toEqual({ phase: 'gone-landed', mergedBy: pull() })
    })

    it('and nothing says it landed: there is nothing to land', () => {
      expect(judgeLanding(gone(), 'merge')).toEqual({ phase: 'gone' })
    })

    it('and its pull request was merged elsewhere than on the working branch: nothing landed', () => {
      const merged = { pull: pull(), headInLine: null, onWorking: false, mergeParents: 2 }

      expect(judgeLanding(gone({ merged }), 'merge')).toEqual({ phase: 'gone' })
    })

    it('and a pull request that is only open is no landing', () => {
      expect(judgeLanding(gone({ open: pull({ mergeSha: null }) }), 'merge')).toEqual({ phase: 'gone' })
    })
  })
})

describe('mergedPullOfLine: the merged pull request that landed this line, not an earlier line of the same name', () => {
  const OLDER = 'e'.repeat(40)
  const inside = new Set<string>()
  /** `isAncestor(older, newer)`: the merge commits that were put in `inside` are ancestors of the tip, whatever the tip. */
  const ancestorOf = (older: string): boolean | null => inside.has(older)

  beforeEach(() => inside.clear())

  it('keeps the newest merged pull request when its merge commit is not in the line: the line is the one that was merged, and may have grown since', () => {
    expect(mergedPullOfLine([pull({ number: 9, mergeSha: MERGE })], LINE, ancestorOf)).toMatchObject({ number: 9 })
  })

  it('drops a pull request whose merge commit is inside the line: it landed an earlier line of that name, which was cut again from the working branch', () => {
    inside.add(MERGE)

    expect(mergedPullOfLine([pull({ mergeSha: MERGE })], LINE, ancestorOf)).toBeNull()
  })

  it('goes on to the next pull request when the newest is an earlier line', () => {
    inside.add(MERGE)

    expect(mergedPullOfLine([pull({ number: 9, mergeSha: MERGE }), pull({ number: 7, mergeSha: OLDER })], LINE, ancestorOf)).toMatchObject({ number: 7 })
  })

  it('drops the pull request when its merge commit is the tip of the line but its head was something else: a line cut from the working branch with nothing on it yet', () => {
    expect(mergedPullOfLine([pull({ headSha: OLD_HEAD, mergeSha: LINE })], LINE, ancestorOf)).toBeNull()
  })

  it('keeps it when its merge commit and its head are the tip of the line: the fast-forward that made the working branch the line', () => {
    expect(mergedPullOfLine([pull({ headSha: LINE, mergeSha: LINE })], LINE, ancestorOf)).toMatchObject({ number: 200 })
  })

  it('keeps it when git cannot tell: the answers that refuse are the safe ones', () => {
    expect(mergedPullOfLine([pull()], LINE, () => null)).toMatchObject({ number: 200 })
  })

  it('keeps the newest one when the line has no tip to compare with (gone from origin, never cut here), and skips what was not merged', () => {
    expect(mergedPullOfLine([pull({ number: 9, mergeSha: null }), pull({ number: 7 })], null, ancestorOf)).toMatchObject({ number: 7 })
    expect(mergedPullOfLine([], null, ancestorOf)).toBeNull()
  })
})
