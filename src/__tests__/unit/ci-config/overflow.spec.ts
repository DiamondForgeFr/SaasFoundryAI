import { CI_OVERFLOW_CONDITIONS, CI_OVERFLOW_GITHUB, CI_OVERFLOW_TARGET_MAX_LENGTH, CI_OVERFLOW_TARGET_PATTERN, readCiOverflow } from '../../../ci/overflow'
import { CI_MACHINE_LABEL_MAX_LENGTH, CI_MACHINE_LABEL_PATTERN } from '../../../ci/resources'

// #1456 (FR-CIP-001, AC-5) — a manifest without `ci.overflow` overflows nothing, and a hand-edited value that does not
// hold reads the same way and is reported: the CLI does not run the schema at run time, and a job must never go
// somewhere the developer did not mean. #1415 declares the machines: a target is `github` or the label of a machine that
// `ci.resources.machines` declares, and nothing else.

const manifest = (ci?: unknown) => ({ version: '1.6.0', structure: 'cli', projectName: 'p', ...(ci === undefined ? {} : { ci }) })
const overflow = (block: unknown) => manifest({ overflow: block })
const machine = (label: string) => ({ label, platform: 'macos', trusted: true })
/** An overflow to `to` with the machines labelled as given declared beside it. */
const lending = (labels: string[], to: unknown) => manifest({ resources: { machines: labels.map(machine) }, overflow: { to, when: 'loaded' } })

describe('the condition and the target', () => {
  it('names loaded as the one condition and github as the one built-in target', () => {
    expect(CI_OVERFLOW_CONDITIONS).toEqual(['loaded'])
    expect(CI_OVERFLOW_GITHUB).toBe('github')
  })

  it('holds a target to the shape of a machine label, which github has', () => {
    expect(CI_OVERFLOW_TARGET_PATTERN).toBe(CI_MACHINE_LABEL_PATTERN)
    for (const target of ['github', 'mac-mini', 'runner_2', 'A1', 'x', 'box10', '10-0-0-1']) expect(CI_OVERFLOW_TARGET_PATTERN.test(target)).toBe(true)
    for (const target of ['', ' ', 'mac mini', 'mac--mini', '-mac', 'mac-', '.mac', 'mac/mini', 'é', 'a\nb']) expect(CI_OVERFLOW_TARGET_PATTERN.test(target)).toBe(false)
  })

  it('never takes a target with a dot, so a host name or an address is no label: a label names a machine, it does not locate one', () => {
    for (const target of ['10.0.0.1', '192.168.1.20', '127.0.0.1', '1.2', 'build.box', 'ci.example.com', 'box.10', '10.box']) expect(CI_OVERFLOW_TARGET_PATTERN.test(target)).toBe(false)
  })

  it('never takes a target that is only digits', () => {
    for (const target of ['12345', '0', '7']) expect(CI_OVERFLOW_TARGET_PATTERN.test(target)).toBe(false)
  })

  it('holds a target to 32 characters', () => {
    expect(CI_OVERFLOW_TARGET_MAX_LENGTH).toBe(32)
    expect(CI_OVERFLOW_TARGET_MAX_LENGTH).toBe(CI_MACHINE_LABEL_MAX_LENGTH)
  })
})

describe('readCiOverflow — a manifest that declares no overflow', () => {
  it.each([
    ['no ci block', manifest()],
    ['an empty ci block', manifest({})],
    // (the key itself is reported by readCiPlacement, the reader of the whole block)
    ['a ci block with a key a later release adds', manifest({ futureKey: [] })],
    ['a ci block that declares only resources', manifest({ resources: { machines: [machine('mac-mini')] } })],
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
  it('reads github when loaded, whether or not machines are declared', () => {
    expect(readCiOverflow(overflow({ to: 'github', when: 'loaded' }))).toEqual({ overflow: { to: 'github', when: 'loaded' }, issues: [] })
    expect(readCiOverflow(lending(['mac-mini'], 'github'))).toEqual({ overflow: { to: 'github', when: 'loaded' }, issues: [] })
  })

  // AC-5: a target is github or a declared resource
  it.each(['mac-mini', 'runner_2', 'box10', 'a'.repeat(32), 'github-2'])('reads the machine %s when ci.resources.machines declares it', (label) => {
    expect(readCiOverflow(lending([label, 'other'], label))).toEqual({ overflow: { to: label, when: 'loaded' }, issues: [] })
  })

  // #1479: a key the overflow never holds used to be ignored, and `sf ci policy set` wrote it back with the placement
  it('reports a key of the overflow that it never holds, by its name and never its value, and still reads to and when', () => {
    const reading = readCiOverflow(overflow({ to: 'github', when: 'loaded', host: 'SECRET' }))
    expect(reading.overflow).toEqual({ to: 'github', when: 'loaded' })
    expect(reading.issues).toHaveLength(1)
    expect(reading.issues[0]).toMatchObject({ path: 'ci.overflow.host', kind: 'key' })
    expect(reading.issues[0].issue).toBe(
      'ci.overflow carries "host", which the manifest never holds (an overflow names where the jobs may go and when, it does not locate or unlock a machine): the key is ignored.'
    )
    expect(JSON.stringify(reading.issues)).not.toContain('SECRET')
  })

  it('reports a key it never holds beside an overflow that does not hold, before the issue that makes it unusable', () => {
    const reading = readCiOverflow(overflow({ to: 'nowhere', when: 'loaded', limit: 3 }))
    expect(reading.overflow).toBeNull()
    expect(reading.issues.map((issue) => issue.path)).toEqual(['ci.overflow.limit', 'ci.overflow.to'])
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

  // AC-5, literally: a target that is not a declared resource is refused
  describe('a target that is not a declared resource', () => {
    it.each(['mac-mini', 'runner_2', 'github-2', 'a'.repeat(32)])('refuses the machine label %s when no machine is declared', (to) => {
      const issues = unusable(overflow({ to, when: 'loaded' }))
      expect(issues).toHaveLength(1)
      expect(issues[0].path).toBe('ci.overflow.to')
      expect(issues[0].issue).toContain(`ci.overflow.to is "${to}", which names a machine, and no machine is declared in ci.resources.machines: the only target accepted is github`)
      expect(issues[0].issue).toContain('nothing overflows, every job stays on this computer')
      expect(issues[0].remediation).toBe('Set ci.overflow.to to github in .saasfoundry.json, or remove ci.overflow.')
    })

    it('refuses a machine that another is declared instead of, and names the declared ones', () => {
      const issues = unusable(lending(['mac-mini', 'linux-box'], 'gpu-box'))
      expect(issues).toHaveLength(1)
      expect(issues[0].issue).toContain('ci.overflow.to is "gpu-box", which names a machine that ci.resources.machines does not declare (declared: mac-mini, linux-box)')
      expect(issues[0].issue).toContain('the targets accepted are github, mac-mini or linux-box')
      expect(issues[0].remediation).toBe('Set ci.overflow.to to github, mac-mini or linux-box in .saasfoundry.json, or remove ci.overflow.')
    })

    it.each(['local', 'Local', 'LOCAL'])('refuses %s: it is this computer, and the overflow goes away from it', (to) => {
      const issues = unusable(lending(['mac-mini'], to))
      expect(issues).toHaveLength(1)
      expect(issues[0].issue).toContain(`ci.overflow.to is "${to}", which is this computer: the overflow goes away from it, to github or mac-mini`)
      expect(issues[0].remediation).toBe('Set ci.overflow.to to github or mac-mini in .saasfoundry.json, or remove ci.overflow.')
    })

    it('says did you mean for a label that differs from a declared one by its case only', () => {
      const issues = unusable(lending(['mac-mini'], 'Mac-Mini'))
      expect(issues).toHaveLength(1)
      expect(issues[0].issue).toContain('ci.overflow.to is "Mac-Mini", did you mean mac-mini (a machine label is written as declared)')
    })

    it('refuses a machine whose declaration does not hold: the resources reader drops it, and the target names nothing declared', () => {
      const value = manifest({ resources: { machines: [{ label: 'mac-mini', trusted: true }] }, overflow: { to: 'mac-mini', when: 'loaded' } })
      const issues = unusable(value)
      expect(issues).toHaveLength(1)
      expect(issues[0].issue).toContain('which names a machine, and no machine is declared in ci.resources.machines')
    })
  })

  it.each(['GitHub', 'GITHUB', 'Github', 'gitHub'])('says did you mean github for %s, which differs from it by its case only', (to) => {
    const issues = unusable(overflow({ to, when: 'loaded' }))
    expect(issues).toHaveLength(1)
    expect(issues[0].path).toBe('ci.overflow.to')
    expect(issues[0].issue).toContain(`ci.overflow.to is "${to}", did you mean github (the target is written in lowercase)`)
    expect(issues[0].issue).not.toContain('names a machine')
    expect(issues[0].issue).toContain('nothing overflows, every job stays on this computer')
    expect(issues[0].remediation).toBe('Set ci.overflow.to to github in .saasfoundry.json, or remove ci.overflow.')
  })

  it.each([
    ['an IPv4 address', '192.168.1.20'],
    ['a loopback address', '127.0.0.1'],
    ['a host name', 'build-box.example.com'],
    ['a name with a dot', 'build.box'],
    ['only digits', '12345'],
    ['33 characters', 'a'.repeat(33)]
  ])('refuses a target that is %s: it is no machine label, and says what a label is', (_name, to) => {
    const issues = unusable(overflow({ to, when: 'loaded' }))
    expect(issues).toHaveLength(1)
    expect(issues[0].path).toBe('ci.overflow.to')
    expect(issues[0].issue).toContain('which is not github or a machine label (at most 32 letters and digits, joined by one "_" or "-", and not only digits)')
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

  // JSON.stringify escapes the C0 controls only: DEL, the C1 controls and the bidirectional overrides reach the terminal
  // unless the message drops them (the same `plainText` as `sf workflow line list`)
  it.each([
    ['DEL', '\u007f'],
    ['a C1 control (CSI)', '\u009b'],
    ['a right-to-left override', '‮'],
    ['a left-to-right isolate', '⁦'],
    ['a pop directional isolate', '⁩']
  ])('keeps %s out of the message, in a target and in a condition', (_name, character) => {
    const issues = unusable(overflow({ to: `mac${character}mini`, when: `lo${character}aded` }))
    expect(issues).toHaveLength(2)
    for (const { issue } of issues) {
      expect(issue).not.toContain(character)
      expect(issue).toContain('?')
    }
  })

  it('cuts by characters: an emoji at the cut is not split in two', () => {
    const [issue] = unusable(overflow({ to: `${'x'.repeat(55)}😀😀😀😀😀`, when: 'loaded' }))
    expect(issue.issue).toContain(`${'x'.repeat(55)}😀...,`)
    expect(issue.issue).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/)
    expect(issue.issue).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/)
  })

  it('never throws on what a hand edit can leave in the file', () => {
    for (const value of [undefined, 0, '', true, { ci: { overflow: { to: { to: 'github' }, when: {} } } }, { ci: { resources: 7, overflow: { to: 'x', when: 'loaded' } } }]) {
      expect(() => readCiOverflow(value)).not.toThrow()
    }
  })
})
