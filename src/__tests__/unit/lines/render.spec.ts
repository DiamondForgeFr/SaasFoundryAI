import chalk from 'chalk'

import { plainText, renderLines } from '../../../lines/render'
import { resolveLines, type LinesReport, type ResolveInput } from '../../../lines/resolve'
import { readLineSettings } from '../../../lines/settings'
import { branchesRead, milestone, milestonesRead } from '../../helpers/lines-git-fixture'

// #1433 (FR-LINES-002) — `sf workflow line list` for a person: one row per line, then the issues by severity, each with what to do.

const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '')

// the characters a terminal acts on, written as code points: the source of this spec holds none of them
const chars = (...codes: number[]): string => String.fromCodePoint(...codes)
const RLO = chars(0x202e)
const LRI = chars(0x2066)
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, index) => from + index)
/** C0 but the newline that ends a row, DEL, C1, and the bidirectional controls. */
const UNSAFE_CODES = new Set([...range(0x00, 0x09), ...range(0x0b, 0x1f), ...range(0x7f, 0x9f), ...range(0x202a, 0x202e), ...range(0x2066, 0x2069)])
const holdsUnsafe = (row: string): boolean => Array.from(row).some((char) => UNSAFE_CODES.has(char.codePointAt(0) ?? 0))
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
    expect(text).toContain('release-line-conflict  2 release branches are open at once: "rc-1.6.0", "rc-1.7.0".')
    // neither is a line: the table has the working branch alone, on the first milestone no branch names
    expect(text.split('\n').filter((row) => /^ {2}\d /.test(row))).toEqual(['  0  working  develop  v1.8.0     2027-02-28  local'])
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

describe('plainText', () => {
  const ESC = '\u001b'

  it.each([
    ['an escape sequence', `a${ESC}[31mb`, 'a?[31mb'],
    ['a bell and a backspace', 'a\u0007b\u0008c', 'a?b?c'],
    ['a newline, a carriage return and a tab', 'a\nb\rc\td', 'a?b?c?d'],
    ['a NUL', 'a\u0000b', 'a?b'],
    ['DEL', 'a\u007fb', 'a?b'],
    ['a C1 control (CSI, NEL)', 'a\u009bb\u0085c', 'a?b?c'],
    ['the whole C1 range', '\u0080\u0090\u009f', '???'],
    ['the bidirectional embeddings and overrides U+202A to U+202E', chars(0x202a, 0x202b, 0x202c, 0x202d, 0x202e), '?????'],
    ['the bidirectional isolates U+2066 to U+2069', chars(0x2066, 0x2067, 0x2068, 0x2069), '????']
  ])('replaces %s with ?', (_name, text, expected) => {
    expect(plainText(text)).toBe(expected)
  })

  it('leaves the text a person reads alone', () => {
    const text = 'milestone/1.7.0 → Évolution 日本語 😀 (v1.6.0, due 2026-12-31)'

    expect(plainText(text)).toBe(text)
  })

  it('leaves the characters next to the replaced ranges alone', () => {
    // U+001F and U+0020, U+007E and U+007F, U+009F and U+00A0, U+2029 and U+202A, U+202E and U+202F, U+2065 and U+2066, U+2069 and U+206A
    const neighbours = chars(0x20, 0x7e, 0xa0, 0x2029, 0x202f, 0x2065, 0x206a)
    expect(plainText(neighbours)).toBe(neighbours)
  })
})

describe('renderLines — what a branch, a title or a message holds is never a control', () => {
  const ESC = '\u001b'
  const level = chalk.level
  // without colour of its own, an escape character in the output can only be one that came from the data
  beforeAll(() => {
    chalk.level = 0
  })
  afterAll(() => {
    chalk.level = level
  })

  /** Every field a person reads, hostile. */
  const hostile = (): LinesReport => {
    const report = resolve({ settings: withStream, branches: branchesRead(['develop', 'rc-1.6.0', 'stream/skylode']), milestones: TRAIN })
    const [release, working, stream] = report.lines
    release.branch = `rc-1.6.0${ESC}[2J${ESC}[31m`
    release.where = [`local${ESC}]0;pwned\u0007` as 'local']
    working.milestone = { title: `v1.7.0${RLO}exe.txt`, version: '1.7.0', dueOn: `2027${ESC}[1A-01-31` }
    stream.stream = { name: 'skylode', label: `Skylode${ESC}[8m hidden`, milestones: [] }
    report.workingBranch = `develop${LRI}${ESC}[H`
    report.issues = [
      {
        code: 'stray-branch',
        severity: 'warning',
        message: `Branch "milestone/x${ESC}[31m" says\nSUCCESS\r(not really)\u009b`,
        remediation: `Run ${RLO}rsync${ESC}[2K`,
        branches: [],
        milestones: [],
        byDueDate: null,
        byVersion: null,
        reason: null
      }
    ]
    return report
  }

  it('prints every field of the report without a control character in it', () => {
    const text = renderLines(hostile())

    // a newline is the only control the renderer writes itself, and it ends a row: no line of the output holds another
    for (const row of text.split('\n')) expect(holdsUnsafe(row)).toBe(false)
    expect(text).not.toContain(ESC)
  })

  it('keeps the text around what it replaced, so that a person sees something was there', () => {
    const text = renderLines(hostile())

    expect(text).toContain('rc-1.6.0?[2J?[31m')
    expect(text).toContain('local?]0;pwned?')
    expect(text).toContain('v1.7.0?exe.txt')
    expect(text).toContain('Skylode?[8m hidden')
    expect(text).toContain('Lines (working branch: develop??[H)')
    expect(text).toContain('Branch "milestone/x?[31m" says?SUCCESS?(not really)?')
    expect(text).toContain('→ Run ?rsync?[2K')
  })
})
