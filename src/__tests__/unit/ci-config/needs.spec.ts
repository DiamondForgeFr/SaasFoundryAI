import { CI_NEEDS_KEYS, kindsWithNeeds, readCiNeeds } from '../../../ci/needs'

// #1416 (FR-CIP-002) — what each kind of work needs of the resource it runs on. A manifest that declares none needs nothing, and a hand-edited value
// that does not hold is reported (it makes `sf workflow validate` fail and blocks `sf ci policy set`), never thrown, and never read as looser than
// it was written: the CLI does not run the schema at run time.

const manifest = (ci?: unknown) => ({ version: '1.6.0', structure: 'cli', projectName: 'p', ...(ci === undefined ? {} : { ci }) })
const needs = (block: unknown) => manifest({ needs: block })

describe('readCiNeeds — a manifest that declares no need', () => {
  it.each([
    ['no ci block', manifest()],
    ['an empty ci block', manifest({})],
    ['a ci block that records only resources', manifest({ resources: { github: {} } })],
    ['a ci block that is not an object', manifest('github')],
    ['a manifest that is not an object', 'cli'],
    ['a manifest that is null', null],
    ['a manifest that is a list', []]
  ])('reads %s as no kind needing anything, with no issue', (_name, value) => {
    expect(readCiNeeds(value)).toEqual({ needs: {}, issues: [] })
  })

  it('names the three keys of a need, and nothing else', () => {
    expect(CI_NEEDS_KEYS).toEqual(['secrets', 'platform', 'arch'])
  })

  it('leaves the manifest as it was', () => {
    const value = needs({ release: { secrets: true, platform: 'macos' } })
    const before = JSON.stringify(value)
    readCiNeeds(value)
    expect(JSON.stringify(value)).toBe(before)
  })
})

describe('readCiNeeds — what a manifest declares', () => {
  it('reads the needs of each kind, in whatever order they are written', () => {
    const reading = readCiNeeds(needs({ release: { secrets: true, platform: 'macos', arch: 'arm64' }, nightly: { platform: 'linux' }, agentTests: { secrets: false } }))
    expect(reading.issues).toEqual([])
    expect(reading.needs).toEqual({ release: { secrets: true, platform: 'macos', arch: 'arm64' }, nightly: { platform: 'linux' }, agentTests: { secrets: false } })
    expect(kindsWithNeeds(reading.needs)).toEqual(['agentTests', 'nightly', 'release'])
  })

  it('reads a kind that declares an empty need as needing nothing, and keeps it out of the list', () => {
    const reading = readCiNeeds(needs({ release: {} }))
    expect(reading).toEqual({ needs: {}, issues: [] })
    expect(kindsWithNeeds(reading.needs)).toEqual([])
  })

  it.each(['linux', 'macos', 'windows'])('takes the platform %s', (platform) => {
    expect(readCiNeeds(needs({ release: { platform } })).needs).toEqual({ release: { platform } })
  })

  it.each(['x64', 'arm64'])('takes the architecture %s', (arch) => {
    expect(readCiNeeds(needs({ release: { arch } })).needs).toEqual({ release: { arch } })
  })
})

describe('readCiNeeds — a value that does not hold', () => {
  it.each([
    ['a string', 'secrets'],
    ['a list', []],
    ['null', null],
    ['a number', 3]
  ])('reports needs that is %s, and reads no kind as needing anything', (_name, block) => {
    const reading = readCiNeeds(needs(block))
    expect(reading.needs).toEqual({})
    expect(reading.issues).toHaveLength(1)
    expect(reading.issues[0]).toMatchObject({ path: 'ci.needs', issue: expect.stringContaining('which is not an object') })
    expect(reading.issues[0].kind).toBeUndefined()
  })

  it('reports a kind that is not one, and ignores it', () => {
    const reading = readCiNeeds(needs({ release: { secrets: true }, releases: { secrets: true } }))
    expect(reading.needs).toEqual({ release: { secrets: true } })
    expect(reading.issues).toEqual([expect.objectContaining({ path: 'ci.needs.releases', issue: 'ci.needs."releases" is not a kind of work (agentTests, prReady, nightly, release): it is ignored.' })])
  })

  it.each([
    ['a string', 'secrets'],
    ['a list', ['secrets']],
    ['null', null],
    ['true', true]
  ])('reports the need of a kind that is %s, and reads that kind as needing nothing', (_name, value) => {
    const reading = readCiNeeds(needs({ release: value, nightly: { platform: 'linux' } }))
    expect(reading.needs).toEqual({ nightly: { platform: 'linux' } })
    expect(reading.issues).toEqual([expect.objectContaining({ path: 'ci.needs.release', issue: expect.stringContaining('which is not an object') })])
  })

  it.each([
    ['secrets', 'yes', 'ci.needs.release.secrets is "yes", which is not true or false: it is left out.'],
    ['secrets', 1, 'ci.needs.release.secrets is 1, which is not true or false'],
    ['platform', 'freebsd', 'ci.needs.release.platform is "freebsd", which is not linux, macos or windows'],
    ['platform', 'MacOS', 'which is not linux, macos or windows'],
    ['platform', ['macos'], 'which is not linux, macos or windows'],
    ['arch', 'arm', 'ci.needs.release.arch is "arm", which is not x64 or arm64']
  ])('reports a %s that is %p, leaves it out and keeps the keys that hold', (key, value, text) => {
    const reading = readCiNeeds(needs({ release: { secrets: true, platform: 'macos', arch: 'x64', [key]: value } }))
    expect(reading.issues).toEqual([expect.objectContaining({ path: `ci.needs.release.${key}`, issue: expect.stringContaining(text) })])
    const expected: Record<string, unknown> = { secrets: true, platform: 'macos', arch: 'x64' }
    delete expected[key]
    expect(reading.needs).toEqual({ release: expected })
  })

  it('never reads a need as looser than it was written: a secrets need with a bad platform still needs secrets', () => {
    expect(readCiNeeds(needs({ release: { secrets: true, platform: 'solaris' } })).needs).toEqual({ release: { secrets: true } })
  })

  it('reports a key a need does not hold by its name, never its value, and reads the need without it', () => {
    const reading = readCiNeeds(needs({ release: { secrets: true, host: '10.0.0.5', token: 'SECRET' } }))
    expect(reading.needs).toEqual({ release: { secrets: true } })
    expect(reading.issues.map((issue) => issue.path)).toEqual(['ci.needs.release.host', 'ci.needs.release.token'])
    expect(JSON.stringify(reading.issues)).not.toContain('10.0.0.5')
    expect(JSON.stringify(reading.issues)).not.toContain('SECRET')
    expect(reading.issues[0].issue).toBe('ci.needs.release carries "host", which the manifest never holds (a need says whether a kind uses secrets and which platform it runs on): the key is ignored.')
    // the remediation about reaching a machine is for a machine, not for a need
    expect(reading.issues[0].remediation).toBe('Remove "host" from ci.needs.release in .saasfoundry.json.')
  })

  it('keeps a control character of a hand-typed key out of the message', () => {
    const reading = readCiNeeds(needs({ release: { 'a\nb‮': true } }))
    expect(reading.issues).toHaveLength(1)
    expect(reading.issues[0].issue).not.toMatch(/[\n‮]/)
    expect(reading.issues[0].path).not.toMatch(/[\n‮]/)
  })

  it('never throws on what a hand edit can leave in the file', () => {
    for (const value of [
      undefined,
      0,
      '',
      true,
      { ci: 'x' },
      { ci: { needs: 3 } },
      { ci: { needs: { release: 3 } } },
      { ci: { needs: { release: { secrets: {}, platform: [], arch: null } } } },
      { ci: { needs: { __proto__: { secrets: true }, constructor: { secrets: true } } } },
      { ci: { needs: JSON.parse('{"__proto__": {"release": {"secrets": true}}}') } }
    ]) {
      expect(() => readCiNeeds(value)).not.toThrow()
    }
  })

  it('never pollutes an object through a key named __proto__', () => {
    readCiNeeds(needs(JSON.parse('{"__proto__": {"polluted": true}, "release": {"__proto__": {"polluted": true}}}')))
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})
