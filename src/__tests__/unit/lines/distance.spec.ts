import Ajv from 'ajv'
import childProcess from 'child_process'
import { readFileSync, rmSync } from 'fs'
import path from 'path'

import type { BranchPlace } from '../../../lines/branches'
import { lineBefore, lineRef, readDistance, withDistances } from '../../../lines/distance'
import { readLines, type Line, type LineKind, type LinesReport } from '../../../lines/resolve'
import { linesRepo, milestone, milestoneSource, milestonesRead, type LinesRepo } from '../../helpers/lines-git-fixture'

// #1442 (FR-LINES-011, FR-LINES-010) — how far a line is from the line before it, by content: the TypeScript twin of
// `content-behind`. A rebase or a cherry-pick gives a commit a new id and keeps its patch, so the count reads patches.

const schema = JSON.parse(readFileSync(path.resolve(__dirname, '../../../../schemas/lines.schema.json'), 'utf8'))
const validate = new Ajv({ allErrors: true, strict: false }).compile(schema)

const TRAIN = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28'))
const MANIFEST = { version: '1.6.0', structure: 'cli', projectName: 'p', workflow: { tool: 'github-projects', workingBranch: 'develop', branchNaming: { release: 'rc-{version}' } } }

const line = (kind: LineKind, branch: string, where: BranchPlace[] = ['local', 'origin']): Line => ({
  kind,
  branch,
  where,
  order: kind === 'stream' ? null : 0,
  confirmed: true,
  milestone: null,
  stream: null,
  ahead: null,
  behind: null
})

describe('lineRef', () => {
  it('reads a line as origin has it when it is there, whatever this clone has', () => {
    expect(lineRef({ branch: 'rc-1.6.0', where: ['local', 'origin'] })).toBe('refs/remotes/origin/rc-1.6.0')
    expect(lineRef({ branch: 'rc-1.6.0', where: ['origin'] })).toBe('refs/remotes/origin/rc-1.6.0')
  })

  it('reads a branch that only this clone has as this clone has it', () => {
    expect(lineRef({ branch: 'milestone/1.7.0', where: ['local'] })).toBe('refs/heads/milestone/1.7.0')
  })

  it('has no ref for a branch that exists nowhere', () => {
    expect(lineRef({ branch: 'develop', where: [] })).toBeNull()
  })
})

describe('lineBefore', () => {
  const lines = [line('release', 'rc-1.6.0'), line('working', 'develop'), line('milestone', 'milestone/1.7.0'), line('stream', 'stream/skylode')]

  it('is the line above it in the release order', () => {
    expect([0, 1, 2].map((index) => lineBefore(lines, index))).toEqual([null, 0, 1])
  })

  it('is the working branch for a stream, which is outside the release order', () => {
    expect(lineBefore(lines, 3)).toBe(1)
  })

  it('is none for the first line, whichever it is', () => {
    expect(lineBefore(lines.slice(1), 0)).toBeNull()
  })

  it('is none for a stream when there is no working line to name', () => {
    expect(lineBefore([line('stream', 'stream/skylode')], 0)).toBeNull()
  })
})

describe('the distance of a line from the line before it, on a repository', () => {
  let fixture: LinesRepo

  beforeEach(() => {
    fixture = linesRepo()
  })
  afterEach(() => fixture.cleanup())

  /** Commits `file` on `branch`, pushes it, and goes back to develop. */
  const commitOn = (branch: string, file: string): string => {
    fixture.repo.git(['checkout', branch])
    const sha = fixture.repo.commit(file)
    fixture.repo.git(['push', 'origin', branch])
    fixture.repo.git(['checkout', 'develop'])
    return sha
  }
  const cherryPickOnDevelop = (sha: string): void => {
    fixture.repo.git(['cherry-pick', sha])
    fixture.repo.git(['push', 'origin', 'develop'])
  }
  const read = async (over: Partial<Parameters<typeof readLines>[0]> = {}): Promise<LinesReport> => {
    const result = await readLines({ projectRoot: fixture.dir, manifest: MANIFEST, milestoneSource: milestoneSource(TRAIN), env: fixture.env, ...over })
    if (!result.ok) throw new Error(result.error)
    return result.report
  }
  const distances = (report: LinesReport) => report.lines.map((entry) => [entry.branch, entry.ahead, entry.behind])

  it('counts nothing for lines that are all at the same commit, and nothing for the first line', async () => {
    fixture.pushed('rc-1.6.0', 'milestone/1.7.0')

    expect(distances(await read())).toEqual([
      ['rc-1.6.0', null, null],
      ['develop', 0, 0],
      ['milestone/1.7.0', 0, 0]
    ])
  })

  it('counts a commit of the line before it that the line lacks as behind, and the line own commits as ahead', async () => {
    fixture.pushed('rc-1.6.0', 'milestone/1.7.0')
    commitOn('rc-1.6.0', 'hotfix.txt')
    commitOn('rc-1.6.0', 'second-hotfix.txt')
    commitOn('milestone/1.7.0', 'feature-a.txt')

    expect(distances(await read())).toEqual([
      ['rc-1.6.0', null, null],
      ['develop', 0, 2],
      // the milestone line is measured against develop, not against the release line two places above it
      ['milestone/1.7.0', 1, 0]
    ])
  })

  it('reads work by its content: a commit cherry-picked onto the line is not missing, whatever its new id', async () => {
    fixture.pushed('rc-1.6.0')
    const hotfix = commitOn('rc-1.6.0', 'hotfix.txt')
    commitOn('rc-1.6.0', 'second-hotfix.txt')
    // develop moves first, so that the cherry-pick has another parent and so another id than the commit it copies
    fixture.repo.commit('dev.txt')
    cherryPickOnDevelop(hotfix)
    // by commit id develop would be 2 behind and 2 ahead, which is what the plain count says
    expect(fixture.repo.git(['rev-list', '--left-right', '--count', 'origin/rc-1.6.0...origin/develop'])).toBe('2\t2')

    expect(distances(await read())).toEqual([
      ['rc-1.6.0', null, null],
      ['develop', 1, 1]
    ])
  })

  it('does not count a merge of the line before it as a commit of the line', async () => {
    fixture.pushed('rc-1.6.0')
    commitOn('rc-1.6.0', 'hotfix.txt')
    fixture.repo.git(['merge', '--no-ff', '-m', 'sync rc-1.6.0', 'origin/rc-1.6.0'])
    fixture.repo.git(['push', 'origin', 'develop'])

    expect(distances(await read())).toEqual([
      ['rc-1.6.0', null, null],
      ['develop', 0, 0]
    ])
  })

  it('measures a stream against the working branch, outside the release order', async () => {
    fixture.pushed('rc-1.6.0', 'stream/skylode')
    commitOn('rc-1.6.0', 'hotfix.txt')
    commitOn('stream/skylode', 'skylode.txt')
    fixture.repo.git(['checkout', 'develop'])
    fixture.repo.commit('dev.txt')
    fixture.repo.git(['push', 'origin', 'develop'])
    const manifest = { ...MANIFEST, workflow: { ...MANIFEST.workflow, lines: { streams: [{ name: 'skylode', label: 'Skylode' }] } } }

    const report = await read({ manifest })

    // the stream lacks the commit of develop, not the hotfix of the release line
    expect(distances(report)).toEqual([
      ['rc-1.6.0', null, null],
      ['develop', 1, 1],
      ['stream/skylode', 1, 1]
    ])
  })

  it('reads a line as origin has it, as of the last fetch, and never fetches', async () => {
    fixture.pushed('rc-1.6.0')
    commitOn('rc-1.6.0', 'hotfix.txt')
    // a commit only this clone has on develop is not what the line is for the others
    fixture.repo.commit('local-only.txt')

    expect(distances(await read())).toEqual([
      ['rc-1.6.0', null, null],
      ['develop', 0, 1]
    ])
  })

  it('reads a branch that only this clone has as this clone has it', async () => {
    fixture.pushed('rc-1.6.0')
    fixture.localOnly('milestone/1.7.0')
    fixture.repo.git(['checkout', 'milestone/1.7.0'])
    fixture.repo.commit('feature-a.txt')
    fixture.repo.git(['checkout', 'develop'])

    expect(distances(await read())).toEqual([
      ['rc-1.6.0', null, null],
      ['develop', 0, 0],
      ['milestone/1.7.0', 1, 0]
    ])
  })

  it('has no line before the working branch when there is no release line: it is the first', async () => {
    fixture.pushed('milestone/1.7.0')

    expect(distances(await read())).toEqual([
      ['develop', null, null],
      ['milestone/1.7.0', 0, 0]
    ])
  })

  it('leaves null a working branch that exists nowhere yet, and the line after it, which has no branch to be measured against', async () => {
    fixture.pushed('rc-1.6.0', 'milestone/1.7.0')

    const report = await read({ manifest: { ...MANIFEST, workflow: { ...MANIFEST.workflow, workingBranch: 'trunk' } } })

    expect(report.lines.find((entry) => entry.kind === 'working')?.where).toEqual([])
    expect(distances(report)).toEqual([
      ['rc-1.6.0', null, null],
      ['trunk', null, null],
      ['milestone/1.7.0', null, null]
    ])
  })

  it('says null when git cannot tell: a ref that is not there', async () => {
    expect(await readDistance(fixture.dir, 'refs/heads/develop', 'refs/heads/nope', fixture.env)).toBeNull()
    expect(await readDistance(fixture.dir, 'refs/heads/develop', 'refs/heads/develop', fixture.env)).toEqual({ ahead: 0, behind: 0 })
  })

  it('says null outside a repository rather than failing', async () => {
    expect(await readDistance(path.join(fixture.dir, '..'), 'refs/heads/develop', 'refs/heads/develop', fixture.env)).toBeNull()
  })

  it('reads one git call per pair of lines, and one more to know the history is whole', async () => {
    fixture.pushed('rc-1.6.0', 'milestone/1.7.0', 'stream/skylode')
    const manifest = { ...MANIFEST, workflow: { ...MANIFEST.workflow, lines: { streams: [{ name: 'skylode', label: 'Skylode' }] } } }
    const resolved = await read({ manifest })
    const spy = jest.spyOn(childProcess, 'execFile')
    try {
      await withDistances(fixture.dir, resolved.lines, fixture.env)
      const calls = spy.mock.calls.map(([, args]) => (args as string[])[0])
      // release (first line), working, milestone and stream: three lines have a line to be measured against
      expect(calls.filter((verb) => verb === 'rev-list')).toHaveLength(3)
      expect(calls).toHaveLength(4)
    } finally {
      spy.mockRestore()
    }
  })

  it('does not run git at all for a project whose only line is the working branch', async () => {
    const spy = jest.spyOn(childProcess, 'execFile')
    try {
      await withDistances(fixture.dir, [line('working', 'develop')], fixture.env)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  describe('in a shallow clone', () => {
    let shallow: string

    beforeEach(() => {
      shallow = `${fixture.dir}-shallow`
      fixture.pushed('rc-1.6.0')
      commitOn('rc-1.6.0', 'hotfix.txt')
      fixture.repo.git(['clone', '--quiet', '--depth', '1', '--no-single-branch', `file://${fixture.repo.originDir}`, shallow], fixture.dir)
    })
    afterEach(() => rmSync(shallow, { recursive: true, force: true }))

    it('leaves every distance null: a history cut short would make every count a lie', async () => {
      const lines = [line('release', 'rc-1.6.0', ['origin']), line('working', 'develop', ['origin'])]

      expect(await withDistances(fixture.dir, lines, fixture.env)).toEqual([lines[0], { ...lines[1], ahead: 0, behind: 1 }])
      expect(await withDistances(shallow, lines, fixture.env)).toEqual(lines)
    })
  })

  it('prints a report that the published schema accepts, with the counts, and after the trip through JSON', async () => {
    fixture.pushed('rc-1.6.0', 'milestone/1.7.0')
    commitOn('rc-1.6.0', 'hotfix.txt')

    const report = await read()

    expect(report.lines.map((entry) => entry.behind)).toEqual([null, 1, 0])
    const ok = validate(report)
    if (!ok) throw new Error(JSON.stringify(validate.errors, null, 2))
    expect(validate(JSON.parse(JSON.stringify(report)))).toBe(true)
  })

  it('keeps the fields of a line in the order of the contract', async () => {
    fixture.pushed('rc-1.6.0')

    for (const entry of (await read()).lines) expect(Object.keys(entry)).toEqual(['kind', 'branch', 'where', 'order', 'confirmed', 'milestone', 'stream', 'ahead', 'behind'])
  })

  it('still fills the distances with --no-network: git is local', async () => {
    fixture.pushed('rc-1.6.0')
    commitOn('rc-1.6.0', 'hotfix.txt')

    const report = await read({ network: false })

    expect(report.sources.milestones).toBe('offline')
    expect(distances(report)).toEqual([
      ['rc-1.6.0', null, null],
      ['develop', 0, 1]
    ])
  })
})
