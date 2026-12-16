import { branchPatternGlob, lineBranchGlobs } from '../../../lines/ci-branches'

// #1434 (FR-LINES-003, AC-4) — the workflows CI runs from name the branches of the lines, derived from the branch patterns of
// the manifest, so a pull request into a line runs the checks the project requires.

describe('branchPatternGlob', () => {
  it.each([
    ['milestone/{version}', 'milestone/**'],
    ['stream/{name}', 'stream/**'],
    ['rc-{version}', 'rc-*'],
    ['release/{version}', 'release/**'],
    ['line-{name}-work', 'line-*-work'],
    ['lines/{version}/work', 'lines/**/work']
  ])('turns %s into %s', (pattern, glob) => {
    expect(branchPatternGlob(pattern)).toBe(glob)
  })

  it('keeps a character the filter reads as a wildcard literal, so it matches the branches the pattern names and no others', () => {
    expect(branchPatternGlob('team+a/{name}')).toBe('team\\+a/**')
    expect(branchPatternGlob('[x]-{version}')).toBe('\\[x\\]-*')
    expect(branchPatternGlob('!hot/{version}')).toBe('\\!hot/**')
  })

  it('refuses a pattern without a placeholder', () => {
    expect(() => branchPatternGlob('milestone')).toThrow('must hold one {version} or {name}')
  })
})

describe('lineBranchGlobs', () => {
  it('names the release, milestone and stream lines of the defaults when the manifest says nothing', () => {
    expect(lineBranchGlobs(undefined)).toEqual(['rc-*', 'milestone/**', 'stream/**'])
    expect(lineBranchGlobs({})).toEqual(['rc-*', 'milestone/**', 'stream/**'])
    expect(lineBranchGlobs({ branchNaming: { feature: 'feature/{id}-{slug}' } })).toEqual(['rc-*', 'milestone/**', 'stream/**'])
  })

  it('follows the patterns the manifest declares', () => {
    const workflow = { branchNaming: { release: 'release/{version}', milestone: 'lines/{version}', stream: 'work/{name}' } }
    expect(lineBranchGlobs(workflow)).toEqual(['release/**', 'lines/**', 'work/**'])
  })

  it('reads a pattern that does not hold as its default, like every other reader of the line settings', () => {
    const workflow = { branchNaming: { release: 'no-placeholder', milestone: 'milestone/{name}', stream: 'stream/{version}' } }
    expect(lineBranchGlobs(workflow)).toEqual(['rc-*', 'milestone/**', 'stream/**'])
    expect(lineBranchGlobs('not an object')).toEqual(['rc-*', 'milestone/**', 'stream/**'])
  })

  it('does not repeat a glob two kinds of line share', () => {
    const workflow = { branchNaming: { release: 'lines/{version}', milestone: 'lines/{version}', stream: 'lines/{name}' } }
    expect(lineBranchGlobs(workflow)).toEqual(['lines/**'])
  })
})
