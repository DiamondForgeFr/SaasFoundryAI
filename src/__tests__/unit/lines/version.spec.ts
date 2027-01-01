import { compareVersions, parseVersion, parseVersionTitle, type Version } from '../../../lines/version'

// #1433 (FR-LINES-002) — a milestone title and a branch name name a release only when they hold a strict semver, with one
// leading `v` tolerated. Everything else (`next`, `1.6`, `vv1.6.0`) is not a release: the resolver reports it as stray.

const must = (text: string): Version => {
  const version = parseVersionTitle(text)
  if (version === null) throw new Error(`${text} is not a version`)
  return version
}

describe('parseVersionTitle', () => {
  it.each([
    ['1.6.0', '1.6.0'],
    ['v1.6.0', '1.6.0'],
    ['V1.6.0', '1.6.0'],
    ['v10.20.30', '10.20.30'],
    ['v1.6.0-rc.1', '1.6.0-rc.1'],
    ['1.0.0-alpha-1.0', '1.0.0-alpha-1.0'],
    ['v1.6.0+build.7', '1.6.0'],
    ['1.6.0-rc.1+build', '1.6.0-rc.1']
  ])('reads %s as the version %s, without the v and without build metadata', (title, text) => {
    expect(parseVersionTitle(title)?.text).toBe(text)
  })

  it('gives the parts of a version', () => {
    expect(parseVersionTitle('v1.7.3-beta.2')).toEqual({ text: '1.7.3-beta.2', major: 1, minor: 7, patch: 3, prerelease: ['beta', '2'] })
    expect(parseVersionTitle('2.0.0')?.prerelease).toEqual([])
  })

  it.each([
    'next',
    'latest',
    '',
    'v',
    '1',
    '1.6',
    'v1.6',
    '1.6.0.1',
    'vv1.6.0',
    ' v1.6.0',
    'v1.6.0 ',
    'v 1.6.0',
    '01.6.0',
    '1.06.0',
    '1.6.0-',
    '1.6.0-01',
    '1.6.0-rc..1',
    '1.6.0+',
    'release-1.6.0',
    'rc-1.6.0'
  ])('refuses %p: it is not a version', (title) => {
    expect(parseVersionTitle(title)).toBeNull()
  })

  it('refuses a number that is not a safe integer', () => {
    expect(parseVersionTitle('1.6.99999999999999999999')).toBeNull()
  })

  it('tolerates a v only in parseVersionTitle: parseVersion is strict', () => {
    expect(parseVersion('1.6.0')?.text).toBe('1.6.0')
    expect(parseVersion('v1.6.0')).toBeNull()
  })
})

describe('compareVersions', () => {
  it('orders by major, then minor, then patch, as numbers', () => {
    const sorted = ['1.10.0', '1.2.0', '2.0.0', '1.2.10', '1.2.9', '0.9.9'].map(must).sort(compareVersions)
    expect(sorted.map((version) => version.text)).toEqual(['0.9.9', '1.2.0', '1.2.9', '1.2.10', '1.10.0', '2.0.0'])
  })

  it('puts a prerelease before its release', () => {
    expect(compareVersions(must('1.6.0-rc.1'), must('1.6.0'))).toBeLessThan(0)
    expect(compareVersions(must('1.6.0'), must('1.6.0-rc.1'))).toBeGreaterThan(0)
  })

  it('follows the precedence of the semver specification among prereleases', () => {
    // the example chain of https://semver.org/#spec-item-11
    const chain = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0']
    const shuffled = [...chain].reverse().map(must).sort(compareVersions)
    expect(shuffled.map((version) => version.text)).toEqual(chain)
  })

  it('takes two spellings of one version for equal', () => {
    expect(compareVersions(must('v1.6.0'), must('1.6.0+other'))).toBe(0)
    expect(compareVersions(must('1.6.0-rc.1'), must('V1.6.0-rc.1'))).toBe(0)
  })
})
