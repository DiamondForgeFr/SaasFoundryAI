import { lineBranchReaderFor } from '../../../lines/line-branches'
import { resolveLines } from '../../../lines/resolve'
import { protectedRefusalOf, rewritePolicyFor, rewriteRefusalOf } from '../../../lines/rewrite'
import { protectedRefusalOf as protectedRefusalOfPolicy, rewritePolicyFor as rewritePolicyOfPolicy } from '../../../lines/rewrite-policy'
import { captureFromBranch as captureFromBranchOfSettings, readLineSettings, readReleasePattern, workingBranchOf } from '../../../lines/settings'
import { captureFromBranch } from '../../../lines/branches'
import { branchesRead, milestone, milestonesRead } from '../../helpers/lines-git-fixture'

// #1473 — the guard hook has to know which branch names are lines, and reads it from the manifest alone: no git, no milestone, no forge. It is a superset of
// what `resolveLines` reports (a line is a branch that matches a pattern and whose version is an open milestone), and the deny-list is the one `line sync` refuses.

describe('lineBranchReaderFor', () => {
  const MANIFEST = {
    workflow: {
      workingBranch: 'develop',
      prTargetBranch: 'develop',
      releaseBranch: 'master',
      lines: { streams: [{ name: 'skylode', label: 'Skylode' }] }
    }
  }
  const reader = lineBranchReaderFor(MANIFEST)

  it('reads a milestone line, a stream line and a release line by the patterns of the manifest', () => {
    expect(reader('milestone/1.7.0')).toEqual({ kind: 'milestone', what: 'a milestone line' })
    expect(reader('stream/skylode')).toEqual({ kind: 'stream', what: 'a stream line' })
    expect(reader('rc-1.6.0')).toEqual({ kind: 'release', what: 'a release line' })
  })

  it('reads the branches that are never rewritten, with what they are', () => {
    expect(reader('develop')).toEqual({ kind: 'protected', what: 'the working branch' })
    expect(reader('master')).toEqual({ kind: 'protected', what: 'the release branch (workflow.releaseBranch)' })
    expect(reader('main')).toEqual({ kind: 'protected', what: 'a trunk branch' })
    expect(reader('trunk')).toEqual({ kind: 'protected', what: 'a trunk branch' })
  })

  it('reads a stream the manifest does not declare as a stream line: a branch another clone created, or a manifest this worktree has not got yet', () => {
    expect(reader('stream/ghost')).toEqual({ kind: 'stream', what: 'a stream line' })
  })

  it('reads no line in a ticket branch, a person branch, or a name that only holds one', () => {
    for (const branch of [
      'feature/1473-x',
      'fix/1473-y',
      'feature/milestone-1.7.0',
      'hotfix/rc-1.7.0',
      'milestone',
      'milestone/',
      'stream/',
      'arc-1.7.0',
      'milestones/1.7.0',
      'xmilestone/1.7.0',
      'dependabot/x'
    ]) {
      expect({ branch, line: reader(branch) }).toEqual({ branch, line: undefined })
    }
  })

  it('reads the patterns a project chose, and the defaults besides them: a manifest edited in the worktree of an agent lifts nothing', () => {
    const own = lineBranchReaderFor({
      workflow: {
        workingBranch: 'integration',
        prTargetBranch: 'staging',
        releaseBranch: 'production',
        branchNaming: { milestone: 'train/{version}', stream: 'team-{name}', release: 'ship-{version}' }
      }
    })
    expect(own('train/1.7.0')?.kind).toBe('milestone')
    expect(own('team-skylode')?.kind).toBe('stream')
    expect(own('ship-1.7.0')?.kind).toBe('release')
    expect(own('integration')?.kind).toBe('protected')
    expect(own('staging')?.kind).toBe('protected')
    expect(own('production')?.kind).toBe('protected')
    expect(own('milestone/1.7.0')?.kind).toBe('milestone')
    expect(own('stream/skylode')?.kind).toBe('stream')
    // `rc-` is a release line for every project of the tool, whatever its pattern says
    expect(own('rc-1.7.0')?.kind).toBe('release')
    expect(own('feature/1473-x')).toBeUndefined()
  })

  it('keeps the default lines and the trunk names when the manifest renames them away', () => {
    const edited = lineBranchReaderFor({ workflow: { workingBranch: 'zzz', releaseBranch: 'yyy', branchNaming: { milestone: 'x/{version}', stream: 'y-{name}', release: 'z-{version}' } } })
    for (const branch of ['milestone/1.7.0', 'stream/skylode', 'rc-1.7.0', 'develop', 'master', 'main', 'trunk']) expect({ branch, line: edited(branch) !== undefined }).toEqual({ branch, line: true })
  })

  it('falls back to the defaults for a manifest that is missing, empty, or has a key of the wrong type', () => {
    for (const manifest of [undefined, null, {}, 'x', [], { workflow: 3 }, { workflow: { branchNaming: 'x', lines: 'y' } }]) {
      const read = lineBranchReaderFor(manifest)
      expect({ manifest, milestone: read('milestone/1.7.0')?.kind, stream: read('stream/x')?.kind, release: read('rc-1.7.0')?.kind, working: read('develop')?.kind }).toEqual({
        manifest,
        milestone: 'milestone',
        stream: 'stream',
        release: 'release',
        working: 'protected'
      })
    }
  })

  it('names the working branch the manifest names, and keeps the trunk names whatever it says', () => {
    const own = lineBranchReaderFor({ workflow: { workingBranch: 'next' } })
    expect(own('next')?.what).toBe('the working branch')
    expect(own('develop')?.what).toBe('a trunk branch')
  })

  it('does not read the default branch of origin, which takes a git call: the working, release and trunk names stand for it', () => {
    expect(reader('some-default-branch')).toBeUndefined()
  })
})

describe('every line `resolveLines` reports is one the guard hook knows', () => {
  const train = milestonesRead(
    milestone('v1.6.0', '2026-12-31'),
    milestone('v1.7.0', '2027-03-01'),
    milestone('v1.8.0', '2027-02-01'),
    milestone('v1.5.0', '2026-11-27', 'closed'),
    milestone('Skylode 1')
  )
  const manifests: Array<[string, unknown]> = [
    [
      'the defaults',
      {
        workflow: {
          workingBranch: 'develop',
          releaseBranch: 'master',
          lines: {
            streams: [
              { name: 'skylode', label: 'Skylode', milestones: ['Skylode 1'] },
              { name: 'platform', label: 'Platform' }
            ]
          }
        }
      }
    ],
    [
      'the patterns of a project',
      {
        workflow: {
          workingBranch: 'develop',
          releaseBranch: 'master',
          branchNaming: { milestone: 'train/{version}', stream: 'team-{name}', release: 'ship-{version}' },
          lines: { streams: [{ name: 'skylode', label: 'Skylode' }] }
        }
      }
    ],
    ['a working branch that is not develop', { workflow: { workingBranch: 'integration', prTargetBranch: 'integration', releaseBranch: 'production' } }]
  ]

  it.each(manifests)('with %s', (_name, manifest) => {
    const settings = readLineSettings(manifest).settings
    const releasePattern = readReleasePattern(manifest).pattern
    const workingBranch = workingBranchOf(manifest)
    const names = [
      workingBranch,
      'rc-1.6.0',
      'ship-1.6.0',
      'milestone/1.7.0',
      'milestone/1.8.0',
      'train/1.7.0',
      'train/1.8.0',
      'stream/skylode',
      'stream/platform',
      'team-skylode',
      'team-platform',
      'production',
      'feature/1473-x'
    ]
    const report = resolveLines({ workingBranch, settings, releasePattern, branches: branchesRead(names), milestones: train })
    const read = lineBranchReaderFor(manifest)
    const lines = report.lines.map((line) => line.branch)
    expect(lines.length).toBeGreaterThan(2)
    for (const branch of lines) expect({ branch, read: read(branch)?.kind }).toEqual({ branch, read: expect.stringMatching(/^(milestone|stream|release|protected)$/) })
    // and a ticket branch is none of them
    expect(lines).not.toContain('feature/1473-x')
    expect(read('feature/1473-x')).toBeUndefined()
  })
})

describe('the deny-list moved out of the git engine (#1473)', () => {
  const manifest = { workflow: { workingBranch: 'develop', prTargetBranch: 'staging', releaseBranch: 'master' } }
  const policy = rewritePolicyFor(manifest, { defaultBranch: 'origin-default', rewritable: ['milestone/1.7.0'] })

  it('is exported from the engine as it always was, and is the one the guard hook reads', () => {
    expect(rewritePolicyFor).toBe(rewritePolicyOfPolicy)
    expect(protectedRefusalOf).toBe(protectedRefusalOfPolicy)
    expect(captureFromBranch).toBe(captureFromBranchOfSettings)
  })

  it('reads the policy of the manifest', () => {
    expect(policy).toEqual({
      workingBranch: 'develop',
      prTargetBranch: 'staging',
      releaseBranch: 'master',
      releasePattern: 'rc-{version}',
      defaultBranch: 'origin-default',
      rewritable: new Set(['milestone/1.7.0'])
    })
  })

  it('says what a protected branch is, and whether it is a release line', () => {
    expect(protectedRefusalOf('develop', policy)).toMatchObject({ code: 'protected', what: 'the working branch', release: false })
    expect(protectedRefusalOf('staging', policy)).toMatchObject({ what: 'the branch pull requests go into (workflow.prTargetBranch)', release: false })
    expect(protectedRefusalOf('master', policy)).toMatchObject({ what: 'the release branch (workflow.releaseBranch)', release: false })
    expect(protectedRefusalOf('origin-default', policy)).toMatchObject({ what: 'the default branch of origin', release: false })
    expect(protectedRefusalOf('main', policy)).toMatchObject({ what: 'a trunk branch', release: false })
    expect(protectedRefusalOf('rc-1.7.0', policy)).toMatchObject({ what: 'a release line', release: true })
    expect(protectedRefusalOf('milestone/1.7.0', policy)).toBeNull()
    expect(protectedRefusalOf('feature/1473-x', policy)).toBeNull()
  })

  it('leaves the refusals of `line sync` as they were, message by message', () => {
    expect(rewriteRefusalOf('develop', policy)).toEqual({ code: 'protected', message: 'develop is the working branch: a line sync never rewrites it.' })
    expect(rewriteRefusalOf('main', policy)).toEqual({ code: 'protected', message: 'main is a trunk branch: a line sync never rewrites it.' })
    expect(rewriteRefusalOf('rc-1.7.0', policy)).toEqual({ code: 'protected', message: 'rc-1.7.0 is a release line: it is never force-pushed.' })
    expect(rewriteRefusalOf('feature/x', policy)).toEqual({ code: 'not-rewritable', message: expect.stringContaining('feature/x is neither a milestone or stream line') })
    expect(rewriteRefusalOf('-x', policy)).toEqual({ code: 'invalid-name', message: expect.stringContaining('is not a branch name a rewrite may push to') })
    expect(rewriteRefusalOf('milestone/1.7.0', policy)).toBeNull()
  })
})
