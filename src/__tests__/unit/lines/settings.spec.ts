import {
  DEFAULT_LINE_LAND,
  DEFAULT_LINE_SYNC,
  DEFAULT_MILESTONE_BRANCH,
  DEFAULT_RELEASE_BRANCH,
  DEFAULT_STREAM_BRANCH,
  LINE_LAND_MODES,
  LINE_SYNC_MODES,
  MILESTONE_BRANCH_PATTERN,
  STREAM_BRANCH_PATTERN,
  STREAM_NAME_PATTERN,
  isLineLandMode,
  isLineSyncMode,
  readLineSettings,
  readReleasePattern,
  streamBranch
} from '../../../lines/settings'

// #1432 (FR-LINES-001, AC-2) — a manifest without the line settings reads with the defaults, and a hand-edited value that
// does not hold falls back to its default and is reported: the CLI does not run the schema at run time.

const DEFAULTS = {
  sync: 'rebase',
  land: 'merge',
  streams: [],
  branchNaming: { milestone: 'milestone/{version}', stream: 'stream/{name}' }
}

const manifest = (workflow?: unknown) => ({ version: '1.6.0', structure: 'cli', projectName: 'p', ...(workflow === undefined ? {} : { workflow }) })

describe('the modes and the defaults', () => {
  it('name the two ways a line is updated and the two ways a milestone lands, and rebase and merge are the defaults', () => {
    expect(LINE_SYNC_MODES).toEqual(['rebase', 'merge'])
    expect(LINE_LAND_MODES).toEqual(['merge', 'rebase'])
    expect(DEFAULT_LINE_SYNC).toBe('rebase')
    expect(DEFAULT_LINE_LAND).toBe('merge')
    expect(DEFAULT_MILESTONE_BRANCH).toBe('milestone/{version}')
    expect(DEFAULT_STREAM_BRANCH).toBe('stream/{name}')
  })

  it('are accepted by their own guards, and nothing else is', () => {
    expect(LINE_SYNC_MODES.every(isLineSyncMode)).toBe(true)
    expect(LINE_LAND_MODES.every(isLineLandMode)).toBe(true)
    expect(isLineSyncMode('squash')).toBe(false)
    expect(isLineLandMode('Merge')).toBe(false)
    expect(isLineLandMode(undefined)).toBe(false)
  })

  it('give a default pattern that holds its own placeholder', () => {
    expect(MILESTONE_BRANCH_PATTERN.test(DEFAULT_MILESTONE_BRANCH)).toBe(true)
    expect(STREAM_BRANCH_PATTERN.test(DEFAULT_STREAM_BRANCH)).toBe(true)
  })
})

describe('readLineSettings — a manifest without the keys', () => {
  it.each([
    ['no workflow block', manifest()],
    ['a workflow block without the keys', manifest({ tool: 'github-projects', workingBranch: 'develop' })],
    ['an empty lines block', manifest({ tool: 'github-projects', lines: {} })],
    ['branch patterns that name no milestone or stream', manifest({ tool: 'github-projects', branchNaming: { feature: 'feature/{N}-{description}', release: 'rc-{version}' } })],
    ['a workflow block that is not an object', manifest('github-projects')],
    ['a manifest that is not an object', 'cli'],
    ['null', null]
  ])('reads %s with the defaults and no issue', (_name, value) => {
    expect(readLineSettings(value)).toEqual({ settings: DEFAULTS, issues: [] })
  })

  it('leaves the manifest as it was: nothing is written out', () => {
    const value = manifest({ tool: 'github-projects' })
    const before = JSON.stringify(value)
    readLineSettings(value)
    expect(JSON.stringify(value)).toBe(before)
  })
})

describe('readLineSettings — a manifest with the keys', () => {
  const full = manifest({
    tool: 'github-projects',
    branchNaming: { feature: 'feature/{N}-{description}', release: 'rc-{version}', milestone: 'ms/{version}', stream: 's-{name}' },
    lines: {
      sync: 'merge',
      land: 'rebase',
      streams: [
        { name: 'skylode', label: 'Skylode', milestones: ['Skylode 1', 'Skylode 2'] },
        { name: 'platform-2', label: 'Platform' }
      ]
    }
  })

  it('reads every recorded value', () => {
    expect(readLineSettings(full)).toEqual({
      settings: {
        sync: 'merge',
        land: 'rebase',
        streams: [
          { name: 'skylode', label: 'Skylode', milestones: ['Skylode 1', 'Skylode 2'] },
          { name: 'platform-2', label: 'Platform' }
        ],
        branchNaming: { milestone: 'ms/{version}', stream: 's-{name}' }
      },
      issues: []
    })
  })

  it('reads the keys one by one: a recorded sync keeps the default land', () => {
    const { settings, issues } = readLineSettings(manifest({ tool: 'none', lines: { sync: 'merge' } }))
    expect(settings).toEqual({ ...DEFAULTS, sync: 'merge' })
    expect(issues).toEqual([])
  })

  it('keeps a milestone title as the forge spells it', () => {
    const { settings } = readLineSettings(manifest({ tool: 'none', lines: { streams: [{ name: 'a', label: 'A', milestones: ['v1.6.0', 'Skylode 1', ' Spaced '] }] } }))
    expect(settings.streams[0].milestones).toEqual(['v1.6.0', 'Skylode 1', ' Spaced '])
  })

  it('returns a copy of the streams, without a key the reader does not know', () => {
    const entry = { name: 'a', label: 'A', owner: 'someone' }
    const { settings } = readLineSettings(manifest({ tool: 'none', lines: { streams: [entry] } }))
    expect(settings.streams).toEqual([{ name: 'a', label: 'A' }])
    expect(settings.streams[0]).not.toBe(entry)
  })

  it('ignores a key of the lines block a later release adds, which the schema is the one to refuse', () => {
    const { settings, issues } = readLineSettings(manifest({ tool: 'none', lines: { sync: 'merge', cadence: 'weekly' } }))
    expect(settings.sync).toBe('merge')
    expect(issues).toEqual([])
  })
})

describe('readLineSettings — a value that does not hold', () => {
  const read = (workflow: unknown) => readLineSettings(manifest({ tool: 'none', ...(workflow as object) }))

  it.each([
    ['sync', 'squash'],
    ['sync', 'Rebase'],
    ['sync', ''],
    ['sync', 1],
    ['sync', null],
    ['land', 'fast-forward'],
    ['land', ['merge']]
  ])('falls back to the default of lines.%s for %p and says so', (key, value) => {
    const { settings, issues } = read({ lines: { [key]: value } })
    expect(settings).toEqual(DEFAULTS)
    expect(issues).toHaveLength(1)
    expect(issues[0].path).toBe(`workflow.lines.${key}`)
    expect(issues[0].issue).toContain(`workflow.lines.${key}`)
    expect(issues[0].issue).toContain('the default')
    expect(issues[0].remediation).toContain(`workflow.lines.${key}`)
  })

  it('names the values a mode accepts', () => {
    const { issues } = read({ lines: { sync: 'squash', land: 'squash' } })
    expect(issues.map((i) => i.issue)).toEqual([
      expect.stringContaining('"squash", which is not rebase or merge: the default (rebase) applies'),
      expect.stringContaining('"squash", which is not merge or rebase: the default (merge) applies')
    ])
  })

  it('keeps the valid keys next to an invalid one', () => {
    const { settings, issues } = read({ lines: { sync: 'squash', land: 'rebase' } })
    expect(settings.land).toBe('rebase')
    expect(settings.sync).toBe('rebase')
    expect(issues).toHaveLength(1)
  })

  it.each([
    ['a string', 'rebase'],
    ['a list', ['rebase']],
    ['null', null]
  ])('reads a lines block that is %s as the defaults and says so', (_name, lines) => {
    const { settings, issues } = read({ lines })
    expect(settings).toEqual(DEFAULTS)
    expect(issues.map((i) => i.path)).toEqual(['workflow.lines'])
  })

  it('reads a branchNaming that is not an object as the defaults and says so', () => {
    const { settings, issues } = read({ branchNaming: 'feature/{N}' })
    expect(settings).toEqual(DEFAULTS)
    expect(issues.map((i) => i.path)).toEqual(['workflow.branchNaming'])
  })

  it.each([
    ['milestone', 'milestone/version', '{version}'],
    ['milestone', 'milestone/{version}/{version}', '{version}'],
    ['milestone', 'milestone/{name}', '{version}'],
    ['milestone', 'milestone/{version}-{description}', '{version}'],
    ['milestone', 'milestone/ {version}', '{version}'],
    ['milestone', '', '{version}'],
    ['milestone', 7, '{version}'],
    ['stream', 'stream/name', '{name}'],
    ['stream', 'stream/{name}-{name}', '{name}'],
    ['stream', 'stream/{version}', '{name}'],
    ['stream', 'stream/{name', '{name}'],
    ['stream', null, '{name}']
  ])('falls back to the default of branchNaming.%s for %p and says so', (key, value, placeholder) => {
    const { settings, issues } = read({ branchNaming: { [key]: value } })
    expect(settings).toEqual(DEFAULTS)
    expect(issues).toHaveLength(1)
    expect(issues[0].path).toBe(`workflow.branchNaming.${key}`)
    expect(issues[0].issue).toContain(`exactly one ${placeholder}`)
    expect(issues[0].remediation).toContain(placeholder)
  })

  it('reads streams that are not a list as no stream, and says so', () => {
    const { settings, issues } = read({ lines: { streams: { name: 'a', label: 'A' } } })
    expect(settings.streams).toEqual([])
    expect(issues.map((i) => i.path)).toEqual(['workflow.lines.streams'])
  })

  it('drops a stream entry that is not an object, names no valid stream, or has no label, and keeps the others', () => {
    const { settings, issues } = read({
      lines: {
        streams: [
          'skylode',
          { name: 'Skylode', label: 'Capitalised' },
          { name: 'sky lode', label: 'Space' },
          { name: 'sky--lode', label: 'Double separator' },
          { name: '.lode', label: 'Leading separator' },
          { label: 'No name' },
          { name: 'no-label' },
          { name: 'blank-label', label: '   ' },
          { name: 'kept', label: 'Kept' }
        ]
      }
    })
    expect(settings.streams).toEqual([{ name: 'kept', label: 'Kept' }])
    expect(issues.map((i) => i.path)).toEqual([
      'workflow.lines.streams[0]',
      'workflow.lines.streams[1].name',
      'workflow.lines.streams[2].name',
      'workflow.lines.streams[3].name',
      'workflow.lines.streams[4].name',
      'workflow.lines.streams[5].name',
      'workflow.lines.streams[6].label',
      'workflow.lines.streams[7].label'
    ])
    for (const { issue } of issues) expect(issue).toContain('the entry is ignored')
  })

  it('keeps the first of two streams with the same name', () => {
    const { settings, issues } = read({
      lines: {
        streams: [
          { name: 'a', label: 'First' },
          { name: 'a', label: 'Second' }
        ]
      }
    })
    expect(settings.streams).toEqual([{ name: 'a', label: 'First' }])
    expect(issues.map((i) => i.path)).toEqual(['workflow.lines.streams[1].name'])
    expect(issues[0].issue).toContain('repeats the stream "a"')
  })

  it('does not let an ignored entry reserve its name', () => {
    const { settings } = read({
      lines: {
        streams: [{ name: 'a' }, { name: 'a', label: 'Valid' }]
      }
    })
    expect(settings.streams).toEqual([{ name: 'a', label: 'Valid' }])
  })

  it.each([
    ['a string', 'Skylode 1'],
    ['a list with a number', ['Skylode 1', 2]],
    ['a list with a blank title', ['Skylode 1', ' ']]
  ])('keeps a stream whose milestones are %s, without milestones, and says so', (_name, milestones) => {
    const { settings, issues } = read({ lines: { streams: [{ name: 'a', label: 'A', milestones }] } })
    expect(settings.streams).toEqual([{ name: 'a', label: 'A' }])
    expect(issues.map((i) => i.path)).toEqual(['workflow.lines.streams[0].milestones'])
  })

  it('reports every issue of a manifest, not only the first', () => {
    const { issues } = read({ lines: { sync: 'x', land: 'y', streams: 'z' }, branchNaming: { milestone: 'm', stream: 's' } })
    expect(issues.map((i) => i.path)).toEqual(['workflow.lines.sync', 'workflow.lines.land', 'workflow.lines.streams', 'workflow.branchNaming.milestone', 'workflow.branchNaming.stream'])
  })

  it('cuts a long value out of the message', () => {
    const { issues } = read({ lines: { sync: 'x'.repeat(500) } })
    expect(issues[0].issue.length).toBeLessThan(250)
    expect(issues[0].issue).toContain('...')
  })
})

describe('the stream name', () => {
  it.each(['skylode', 'a', 'platform-2', 'v1.6', 'a_b', 'a.b-c_d', '0'])('accepts %p', (name) => {
    expect(STREAM_NAME_PATTERN.test(name)).toBe(true)
  })

  it.each(['', 'Skylode', 'sky lode', 'sky/lode', '-a', 'a-', 'a--b', 'a..b', 'a._b', 'é', 'a:b', 'a~b'])('refuses %p', (name) => {
    expect(STREAM_NAME_PATTERN.test(name)).toBe(false)
  })
})

describe('streamBranch', () => {
  it('fills the one {name} of the pattern', () => {
    expect(streamBranch(DEFAULT_STREAM_BRANCH, 'skylode')).toBe('stream/skylode')
    expect(streamBranch('team/{name}/line', 'a.b-c')).toBe('team/a.b-c/line')
    expect(streamBranch('{name}', 'a')).toBe('a')
  })

  it('is the branch of every stream the reader returns', () => {
    const { settings } = readLineSettings(
      manifest({
        tool: 'none',
        lines: {
          streams: [
            { name: 'skylode', label: 'S' },
            { name: 'platform-2', label: 'P' }
          ]
        }
      })
    )
    expect(settings.streams.map((stream) => streamBranch(settings.branchNaming.stream, stream.name))).toEqual(['stream/skylode', 'stream/platform-2'])
  })

  it('refuses a pattern with no {name}, two, or another placeholder, which the reader never returns', () => {
    expect(() => streamBranch('stream/x', 'a')).toThrow('exactly one {name}')
    expect(() => streamBranch('stream/{name}/{name}', 'a')).toThrow('exactly one {name}')
    expect(() => streamBranch('stream/{version}', 'a')).toThrow('exactly one {name}')
    expect(() => streamBranch('stream/{name}-{N}', 'a')).toThrow('exactly one {name}')
  })

  it('refuses a name that is not a stream name, so that no ref is built from it', () => {
    expect(() => streamBranch(DEFAULT_STREAM_BRANCH, 'Sky lode')).toThrow('Invalid stream name')
    expect(() => streamBranch(DEFAULT_STREAM_BRANCH, '')).toThrow('Invalid stream name')
    expect(() => streamBranch(DEFAULT_STREAM_BRANCH, '../x')).toThrow('Invalid stream name')
  })
})

// #1433 (FR-LINES-002) — the release pattern is the one key of the branch naming that the manifest always carried and nothing checked

describe('readReleasePattern', () => {
  const naming = (branchNaming: unknown) => manifest({ tool: 'none', branchNaming })

  it('names rc-{version} as the default, and it holds its own placeholder', () => {
    expect(DEFAULT_RELEASE_BRANCH).toBe('rc-{version}')
    expect(MILESTONE_BRANCH_PATTERN.test(DEFAULT_RELEASE_BRANCH)).toBe(true)
  })

  it.each([
    ['no workflow block', manifest()],
    ['a workflow block without a branchNaming', manifest({ tool: 'none' })],
    ['a branchNaming without a release', naming({ feature: 'feature/{N}-{description}' })],
    ['a branchNaming that is not an object (reported by readLineSettings)', naming('rc-{version}')],
    ['a manifest that is not an object', 'cli'],
    ['null', null]
  ])('reads %s with the default and no issue', (_name, value) => {
    expect(readReleasePattern(value)).toEqual({ pattern: 'rc-{version}', issues: [] })
  })

  it.each(['rc-{version}', 'release/{version}', '{version}-line', 'v{version}'])('keeps the pattern %s the manifest holds', (release) => {
    expect(readReleasePattern(naming({ release }))).toEqual({ pattern: release, issues: [] })
  })

  it.each(['rc-version', 'rc-{version}/{version}', 'rc-{name}', 'rc-{version}-{N}', 'rc- {version}', '', 7, null])('falls back to the default for %p and says so', (release) => {
    const { pattern, issues } = readReleasePattern(naming({ release }))
    expect(pattern).toBe('rc-{version}')
    expect(issues).toHaveLength(1)
    expect(issues[0].path).toBe('workflow.branchNaming.release')
    expect(issues[0].issue).toContain('exactly one {version}')
    expect(issues[0].issue).toContain('the default (rc-{version}) applies')
    expect(issues[0].remediation).toContain('{version}')
  })

  it('does not repeat the issue of a branchNaming that is not an object: readLineSettings reports it', () => {
    expect(readLineSettings(naming('rc-{version}')).issues.map((i) => i.path)).toEqual(['workflow.branchNaming'])
    expect(readReleasePattern(naming('rc-{version}')).issues).toEqual([])
  })

  it('leaves the manifest as it was', () => {
    const value = naming({ release: 'rc-{version}' })
    const before = JSON.stringify(value)
    readReleasePattern(value)
    expect(JSON.stringify(value)).toBe(before)
  })
})
