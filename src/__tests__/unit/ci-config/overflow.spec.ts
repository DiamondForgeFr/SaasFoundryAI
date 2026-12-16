import { CI_OVERFLOW_CONDITIONS, CI_OVERFLOW_GITHUB, CI_OVERFLOW_TARGET_PATTERN, readCiOverflow } from '../../../ci/overflow'

// #1456 (FR-CIP-001, AC-5) — a manifest without `ci.overflow` overflows nothing, and a hand-edited value that does not
// hold reads the same way and is reported: the CLI does not run the schema at run time, and a job must never go
// somewhere the developer did not mean.

const manifest = (ci?: unknown) => ({ version: '1.6.0', structure: 'cli', projectName: 'p', ...(ci === undefined ? {} : { ci }) })
const overflow = (block: unknown) => manifest({ overflow: block })

describe('the condition and the target', () => {
  it('names loaded as the one condition and github as the one target of this release', () => {
    expect(CI_OVERFLOW_CONDITIONS).toEqual(['loaded'])
    expect(CI_OVERFLOW_GITHUB).toBe('github')
  })

  it('holds github as a target shape, with the machine labels #1415 declares', () => {
    for (const target of ['github', 'mac-mini', 'runner_2', 'build.box', 'A1', 'x']) expect(CI_OVERFLOW_TARGET_PATTERN.test(target)).toBe(true)
    for (const target of ['', ' ', 'mac mini', 'mac--mini', '-mac', 'mac-', '.mac', 'mac/mini', 'é', 'a\nb']) expect(CI_OVERFLOW_TARGET_PATTERN.test(target)).toBe(false)
  })
})

describe('readCiOverflow — a manifest that declares no overflow', () => {
  it.each([
    ['no ci block', manifest()],
    ['an empty ci block', manifest({})],
    ['a ci block with a key a later release adds', manifest({ resources: [] })],
    ['a manifest that is not an object', 'cli'],
    ['a manifest that is null', null],
    ['a manifest that is a list', []]
  ])('reads %s as nothing overflowing, with no issue', (_name, value) => {
    expect(readCiOverflow(value)).toEqual({ overflow: null, issues: [] })
  })

  it('leaves the manifest as it was: nothing is written out', () => {
    const value = manifest({ overflow: { to: 'github', when: 'loaded' } })
    const before = JSON.stringify(value)
    readCiOverflow(value)
    expect(JSON.stringify(value)).toBe(before)
  })
})

describe('readCiOverflow — the overflow this release accepts', () => {
  it('reads github when loaded', () => {
    expect(readCiOverflow(overflow({ to: 'github', when: 'loaded' }))).toEqual({ overflow: { to: 'github', when: 'loaded' }, issues: [] })
  })

  it('ignores a key of the overflow that a later release adds: the schema is the one to refuse it', () => {
    expect(readCiOverflow(overflow({ to: 'github', when: 'loaded', limit: 3 }))).toEqual({ overflow: { to: 'github', when: 'loaded' }, issues: [] })
  })

  it('returns a copy: the caller cannot change the manifest through it', () => {
    const value = overflow({ to: 'github', when: 'loaded' })
    const read = readCiOverflow(value).overflow
    expect(read).not.toBe((value as { ci: { overflow: unknown } }).ci.overflow)
  })
})

describe('readCiOverflow — a value that does not hold', () => {
  const unusable = (value: unknown) => {
    const reading = readCiOverflow(value)
    expect(reading.overflow).toBeNull()
    return reading.issues
  }

  it.each([
    ['ci that is a string', manifest('github'), 'ci', 'ci is "github", which is not an object'],
    ['ci that is a list', manifest([]), 'ci', 'ci is [], which is not an object'],
    ['ci that is null', manifest(null), 'ci', 'ci is null, which is not an object'],
    ['an overflow that is a string', overflow('github'), 'ci.overflow', 'ci.overflow is "github", which is not an object'],
    ['an overflow that is a list', overflow(['github']), 'ci.overflow', 'ci.overflow is ["github"], which is not an object'],
    ['an overflow that is null', overflow(null), 'ci.overflow', 'ci.overflow is null, which is not an object']
  ])('refuses %s, once, and keeps every job on this computer', (_name, value, path, text) => {
    const issues = unusable(value)
    expect(issues).toHaveLength(1)
    expect(issues[0].path).toBe(path)
    expect(issues[0].issue).toContain(text)
    expect(issues[0].issue).toContain('nothing overflows, every job stays on this computer')
    expect(issues[0].remediation).toContain('.saasfoundry.json')
  })

  it('refuses a missing target', () => {
    const issues = unusable(overflow({ when: 'loaded' }))
    expect(issues).toEqual([expect.objectContaining({ path: 'ci.overflow.to', issue: expect.stringContaining('ci.overflow.to is missing') })])
    expect(issues[0].remediation).toBe('Set ci.overflow.to to github in .saasfoundry.json, or remove ci.overflow.')
  })

  it.each([
    ['a number', 7],
    ['a boolean', true],
    ['an empty string', ''],
    ['a string with a space', 'git hub'],
    ['a string with a slash', 'org/runner'],
    ['a list', ['github']],
    ['null', null]
  ])('refuses a target that is %s: it is neither github nor a machine label', (_name, to) => {
    const issues = unusable(overflow({ to, when: 'loaded' }))
    expect(issues).toHaveLength(1)
    expect(issues[0].path).toBe('ci.overflow.to')
    expect(issues[0].issue).toContain('which is not github or a machine label')
  })

  // AC-5, literally: the only target before ci.resources exists is github
  it.each(['mac-mini', 'runner_2', 'build.box', 'GitHub', 'GITHUB', 'github-2'])('refuses the machine label %s: no machine is declared until #1415', (to) => {
    const issues = unusable(overflow({ to, when: 'loaded' }))
    expect(issues).toHaveLength(1)
    expect(issues[0].path).toBe('ci.overflow.to')
    expect(issues[0].issue).toContain(`ci.overflow.to is "${to}", which names a machine, and no machine is declared (ci.resources comes with #1415)`)
    expect(issues[0].issue).toContain('the only target accepted is github')
    expect(issues[0].remediation).toBe('Set ci.overflow.to to github in .saasfoundry.json, or remove ci.overflow.')
  })

  it('refuses a missing condition', () => {
    const issues = unusable(overflow({ to: 'github' }))
    expect(issues).toEqual([expect.objectContaining({ path: 'ci.overflow.when', issue: expect.stringContaining('ci.overflow.when is missing') })])
    expect(issues[0].remediation).toBe('Set ci.overflow.when to loaded in .saasfoundry.json, or remove ci.overflow.')
  })

  it.each([
    ['another word', 'always'],
    ['another case', 'Loaded'],
    ['a boolean', true],
    ['a number', 1],
    ['a list', ['loaded']],
    ['null', null]
  ])('refuses a condition that is %s', (_name, when) => {
    const issues = unusable(overflow({ to: 'github', when }))
    expect(issues).toHaveLength(1)
    expect(issues[0].path).toBe('ci.overflow.when')
    expect(issues[0].issue).toContain('which is not loaded')
  })

  it('names the target and the condition when both fail, and reads none of the block: it is never half used', () => {
    const issues = unusable(overflow({ to: 'mac-mini', when: 'always' }))
    expect(issues.map((issue) => issue.path)).toEqual(['ci.overflow.to', 'ci.overflow.when'])
  })

  it('cuts a value that would flood the message, and keeps a control character out of it', () => {
    const [issue] = unusable(overflow({ to: `\u001b[31m${'x'.repeat(200)}`, when: 'loaded' }))
    expect(issue.issue.length).toBeLessThan(300)
    expect(issue.issue).not.toMatch(/[\u0000-\u001f]/)
  })

  it('never throws on what a hand edit can leave in the file', () => {
    for (const value of [undefined, 0, '', true, { ci: { overflow: { to: { to: 'github' }, when: {} } } }]) {
      expect(() => readCiOverflow(value)).not.toThrow()
    }
  })
})
