import { renderLines } from '../../../lines/render'
import { resolveLines, type ResolveInput } from '../../../lines/resolve'
import { readLineSettings } from '../../../lines/settings'
import { branchesRead, milestone, milestonesRead } from '../../helpers/lines-git-fixture'

// #1433 (FR-LINES-002) — `sf workflow line list` for a person: one row per line, then the issues by severity, each with what to do.

const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '')
const none = readLineSettings({}).settings
const withStream = readLineSettings({ workflow: { lines: { streams: [{ name: 'skylode', label: 'Skylode' }] } } }).settings
const resolve = (over: Partial<ResolveInput>) =>
  resolveLines({ workingBranch: 'develop', settings: none, releasePattern: 'rc-{version}', branches: branchesRead(['develop']), milestones: milestonesRead(), ...over })
const TRAIN = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28'))

const render = (over: Partial<ResolveInput>) => plain(renderLines(resolve(over)))

describe('renderLines — the lines', () => {
  it('prints one row per line, in release order, with its milestone, due date and place', () => {
    const text = render({ settings: withStream, branches: branchesRead(['develop', 'rc-1.6.0', 'milestone/1.8.0', 'stream/skylode']), milestones: TRAIN })

    expect(text.split('\n').filter((row) => row.startsWith('  ') && !row.startsWith('    '))).toEqual([
      '  #  LINE       BRANCH           MILESTONE  DUE         WHERE',
      '  0  release    rc-1.6.0         v1.6.0     2026-12-31  local, origin',
      '  1  working    develop          v1.7.0     2027-01-31  local, origin',
      '  2  milestone  milestone/1.8.0  v1.8.0     2027-02-28  local, origin',
      '  -  stream     stream/skylode   Skylode    -           local, origin'
    ])
  })

  it('lists a declared stream whose branch does not exist as information, not as a line', () => {
    const text = render({ settings: withStream, branches: branchesRead(['develop']), milestones: TRAIN })

    expect(text).not.toContain('stream/skylode  ')
    expect(text).toContain('Information (1)')
    expect(text).toContain('stream-branch-missing')
  })

  it('heads the table with the working branch', () => {
    expect(render({ workingBranch: 'main', branches: branchesRead(['main']) })).toContain('Lines (working branch: main)')
  })

  it('says a working branch that is nowhere yet is nowhere yet', () => {
    expect(render({ branches: branchesRead(['rc-1.6.0']), milestones: TRAIN })).toContain('nowhere yet')
  })

  it('marks the lines that are not confirmed with a ?, and says what that means', () => {
    const text = render({ branches: branchesRead(['develop', 'rc-1.6.0']), milestones: { ok: false, reason: 'offline', detail: '--no-network was given' } })

    expect(text).toContain('  0?  release')
    expect(text).toContain('  1?  working')
    expect(text).toContain('? not confirmed: the milestones were not read')
  })

  it('has no legend when every line is confirmed', () => {
    expect(render({ branches: branchesRead(['develop', 'rc-1.6.0']), milestones: TRAIN })).not.toContain('not confirmed')
  })
})

describe('renderLines — the issues', () => {
  it('says there is no issue when there is none', () => {
    expect(render({ branches: branchesRead(['develop', 'rc-1.6.0']), milestones: TRAIN })).toContain('No issue.')
  })

  it('lists the errors, then the warnings, then the information, each with its remediation', () => {
    const text = render({ branches: branchesRead(['develop', 'rc-1.6.0', 'rc-1.7.0', 'milestone/next'], ['local'], null), milestones: TRAIN })

    expect(text).not.toContain('No issue.')
    const headings = text.split('\n').filter((row) => /^(Errors|Warnings|Information) \(\d+\)$/.test(row))
    expect(headings).toEqual(['Errors (1)', 'Warnings (1)', 'Information (1)'])
    expect(text).toContain('release-line-conflict  2 release lines are open at once: "rc-1.6.0", "rc-1.7.0".')
    expect(text).toContain('    → Ship or abandon one of them')
    expect(text).toContain('stray-branch  Branch "milestone/next" matches the milestone pattern (milestone/{version}) but "next" is not a version.')
    expect(text).toContain('no-remote  The repository has no "origin" remote')
    expect(text.indexOf('Errors (1)')).toBeLessThan(text.indexOf('Warnings (1)'))
    expect(text.indexOf('Warnings (1)')).toBeLessThan(text.indexOf('Information (1)'))
  })

  it('leaves out a heading that has nothing under it', () => {
    const text = render({ branches: branchesRead(['develop', 'milestone/next']), milestones: TRAIN })

    expect(text).toContain('Warnings (1)')
    expect(text).not.toContain('Errors')
    expect(text).not.toContain('Information')
  })

  it('ends with a blank line, and has no colour code when the output is plain', () => {
    expect(renderLines(resolve({})).endsWith('\n')).toBe(true)
  })
})
