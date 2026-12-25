import { DEFAULT_MILESTONE_TIMEOUT_MS } from '../../../lines/milestones'
import {
  CREATE_USAGE,
  GATE_USAGE,
  LAND_USAGE,
  LINE_HELP,
  LINE_USAGE,
  MAX_TIMEOUT_SECONDS,
  MOVE_USAGE,
  SYNC_USAGE,
  parseCreateArgs,
  parseGateArgs,
  parseLandArgs,
  parseLineArgs,
  parseMoveArgs,
  parseSyncArgs
} from '../../../commands/workflow-line'

// #1433 (FR-LINES-002) — the arguments of `sf workflow line list`, before anything is read.

describe('parseLineArgs', () => {
  it('reads list with no option: a table, the network, no fetch, the default timeout', () => {
    expect(parseLineArgs(['list'])).toEqual({ ok: true, options: { json: false, network: true, fetch: false, timeoutSeconds: DEFAULT_MILESTONE_TIMEOUT_MS / 1000 } })
  })

  it('reads every option, in any order', () => {
    expect(parseLineArgs(['list', '--fetch', '--timeout', '30', '--json'])).toEqual({ ok: true, options: { json: true, network: true, fetch: true, timeoutSeconds: 30 } })
    expect(parseLineArgs(['list', '--no-network', '--json'])).toEqual({ ok: true, options: { json: true, network: false, fetch: false, timeoutSeconds: 15 } })
  })

  describe('--timeout', () => {
    it.each([
      [['list', '--timeout', '1'], 1],
      [['list', '--timeout=1'], 1],
      [['list', '--timeout', '45'], 45],
      [['list', '--timeout=600'], MAX_TIMEOUT_SECONDS],
      [['list', '--timeout', '0030'], 30]
    ])('reads %j as %i seconds', (args, seconds) => {
      expect(parseLineArgs(args)).toMatchObject({ ok: true, options: { timeoutSeconds: seconds } })
    })

    it.each([
      [['list', '--timeout'], 'nothing'],
      [['list', '--timeout', '0'], '"0"'],
      [['list', '--timeout', '601'], '"601"'],
      [['list', '--timeout', '10000'], '"10000"'],
      [['list', '--timeout', '12345'], '"12345"'],
      [['list', '--timeout', '1.5'], '"1.5"'],
      [['list', '--timeout', '-1'], '"-1"'],
      [['list', '--timeout', '1e3'], '"1e3"'],
      [['list', '--timeout', ' 5'], '" 5"'],
      [['list', '--timeout', ''], '""'],
      [['list', '--timeout=abc'], '"abc"'],
      [['list', '--timeout', '--json'], '"--json"']
    ])('refuses %j, and says what it got', (args, got) => {
      const parsed = parseLineArgs(args)

      expect(parsed).toMatchObject({ ok: false, usage: false })
      expect(parsed.ok ? '' : parsed.error).toBe(`--timeout takes a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}, got ${got}.`)
    })

    it('takes the next argument as the value: --timeout --json does not turn on --json', () => {
      expect(parseLineArgs(['list', '--timeout', '--json'])).toMatchObject({ ok: false })
    })

    it('has the last of two --timeout win', () => {
      expect(parseLineArgs(['list', '--timeout', '5', '--timeout=9'])).toMatchObject({ ok: true, options: { timeoutSeconds: 9 } })
    })
  })

  it('refuses --fetch with --no-network, without the usage', () => {
    expect(parseLineArgs(['list', '--fetch', '--no-network'])).toEqual({ ok: false, error: '--fetch reaches the network and --no-network forbids it: use one of them.', usage: false })
  })

  it.each([
    [['frobnicate'], 'Unknown subcommand for `sf workflow line`: frobnicate'],
    [['list', '--yaml'], 'Unknown option for `sf workflow line list`: --yaml'],
    [['list', 'extra'], 'Unexpected argument for `sf workflow line list`: extra']
  ])('refuses %j with its usage', (args, error) => {
    expect(parseLineArgs(args)).toEqual({ ok: false, error, usage: true })
  })
})

describe('LINE_USAGE', () => {
  it('names every option on its first line, and says what --timeout bounds', () => {
    const [first] = LINE_USAGE.split('\n')

    expect(first).toBe('Usage: sf workflow line list [--json] [--no-network] [--fetch] [--timeout <s>]')
    expect(LINE_USAGE).toContain('--timeout    Seconds each call to the ticket tool may take, 1 to 600 (default 15)')
  })
})

// #1436 (FR-LINES-005) — the arguments of `sf workflow line gate`, before anything is read.
describe('parseGateArgs', () => {
  const defaults = { json: false, timeoutSeconds: DEFAULT_MILESTONE_TIMEOUT_MS / 1000 }

  it('reads an action alone: the default target, no release ticket, text, the default timeout', () => {
    expect(parseGateArgs(['freeze'])).toEqual({ ok: true, options: { action: 'freeze', ...defaults } })
    expect(parseGateArgs(['release'])).toEqual({ ok: true, options: { action: 'release', ...defaults } })
  })

  it('reads the version of a freeze, with or without a leading v, and the branch of a release', () => {
    expect(parseGateArgs(['freeze', '1.6.0'])).toMatchObject({ ok: true, options: { action: 'freeze', target: '1.6.0' } })
    expect(parseGateArgs(['freeze', 'v1.6.0'])).toMatchObject({ ok: true, options: { target: 'v1.6.0' } })
    expect(parseGateArgs(['release', 'rc-1.6.0'])).toMatchObject({ ok: true, options: { action: 'release', target: 'rc-1.6.0' } })
  })

  it('reads every option, in any order, the target among them', () => {
    expect(parseGateArgs(['release', 'rc-1.6.0', '--ticket', '42', '--json', '--timeout', '30'])).toEqual({
      ok: true,
      options: { action: 'release', target: 'rc-1.6.0', releaseTicket: '42', json: true, timeoutSeconds: 30 }
    })
    expect(parseGateArgs(['release', '--json', '--ticket=42', 'rc-1.6.0', '--timeout=30'])).toEqual({
      ok: true,
      options: { action: 'release', target: 'rc-1.6.0', releaseTicket: '42', json: true, timeoutSeconds: 30 }
    })
  })

  it('takes a Jira key for the release ticket', () => {
    expect(parseGateArgs(['release', '--ticket', 'ABC-12'])).toMatchObject({ ok: true, options: { releaseTicket: 'ABC-12' } })
  })

  it.each([
    [['freeze', '--ticket'], 'nothing'],
    [['freeze', '--ticket', '--json'], '"--json"'],
    [['freeze', '--ticket='], '""'],
    [['freeze', '--ticket', '1; rm -rf ~'], '"1; rm -rf ~"'],
    [['freeze', '--ticket', '$(id)'], '"$(id)"'],
    [['freeze', '--ticket', '#42'], '"#42"']
  ])('refuses %j for a release ticket that is not an identifier, and says what it got', (args, got) => {
    const parsed = parseGateArgs(args)

    expect(parsed).toMatchObject({ ok: false, usage: false })
    expect(parsed.ok ? '' : parsed.error).toBe(`--ticket takes the identifier of the release ticket (a GitHub number or a Jira key), got ${got}.`)
  })

  it.each([
    [['freeze', '--timeout'], 'nothing'],
    [['freeze', '--timeout', '0'], '"0"'],
    [['freeze', '--timeout', '601'], '"601"'],
    [['freeze', '--timeout=abc'], '"abc"']
  ])('refuses %j for a timeout that is out of bounds', (args, got) => {
    expect(parseGateArgs(args)).toEqual({ ok: false, error: `--timeout takes a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}, got ${got}.`, usage: false })
  })

  it.each([
    [[], 'Name what to gate: freeze or release.'],
    [['thaw'], 'Unknown action for `sf workflow line gate`: thaw'],
    [['--json'], 'Unknown action for `sf workflow line gate`: --json'],
    [['freeze', '--yaml'], 'Unknown option for `sf workflow line gate`: --yaml'],
    // the options of `list` that mean nothing to a gate: it always asks the ticket tool, and never fetches
    [['freeze', '--no-network'], 'Unknown option for `sf workflow line gate`: --no-network'],
    [['freeze', '--fetch'], 'Unknown option for `sf workflow line gate`: --fetch'],
    [['freeze', '1.6.0', '1.7.0'], 'Unexpected argument for `sf workflow line gate`: 1.7.0'],
    [['release', 'rc-1.6.0', 'extra'], 'Unexpected argument for `sf workflow line gate`: extra']
  ])('refuses %j with its usage', (args, error) => {
    expect(parseGateArgs(args)).toEqual({ ok: false, error, usage: true })
  })

  it('leaves `gate` to its own parser: `list` still has no such subcommand', () => {
    expect(parseLineArgs(['gate', 'freeze'])).toEqual({ ok: false, error: 'Unknown subcommand for `sf workflow line`: gate', usage: true })
  })
})

describe('GATE_USAGE and LINE_HELP', () => {
  it('names every argument on its first line, and the exit codes', () => {
    const [first] = GATE_USAGE.split('\n')

    expect(first).toBe('Usage: sf workflow line gate <freeze|release> [<version|branch>] [--ticket <id>] [--json] [--timeout <s>]')
    expect(GATE_USAGE).toContain('Exit 0')
    expect(GATE_USAGE).toContain('Exit 2')
    expect(GATE_USAGE).toContain('Exit 1')
    expect(GATE_USAGE).toContain('It changes nothing.')
  })

  it('prints the usage of `list` first, as it always did, then the gate, the creation, the sync, the move and the landing', () => {
    expect(LINE_HELP.startsWith(LINE_USAGE)).toBe(true)
    expect(LINE_HELP).toBe(`${LINE_USAGE}\n\n${GATE_USAGE}\n\n${CREATE_USAGE}\n\n${SYNC_USAGE}\n\n${MOVE_USAGE}\n\n${LAND_USAGE}`)
  })
})

// #1437 (FR-LINES-006) — the arguments of `sf workflow line create`, before git or the ticket tool is asked anything.
describe('parseCreateArgs', () => {
  const defaults = { dryRun: false, timeoutSeconds: DEFAULT_MILESTONE_TIMEOUT_MS / 1000 }

  it('reads --milestone with a version, with or without a leading v, and with = or a space', () => {
    expect(parseCreateArgs(['--milestone', '1.8.0'])).toEqual({ ok: true, options: { request: { kind: 'milestone', version: '1.8.0' }, ...defaults } })
    expect(parseCreateArgs(['--milestone=v1.8.0'])).toEqual({ ok: true, options: { request: { kind: 'milestone', version: 'v1.8.0' }, ...defaults } })
  })

  it('reads --stream with a name, and --label when it is given', () => {
    expect(parseCreateArgs(['--stream', 'skylode'])).toEqual({ ok: true, options: { request: { kind: 'stream', name: 'skylode' }, ...defaults } })
    expect(parseCreateArgs(['--label', 'area: sky', '--stream=skylode'])).toEqual({ ok: true, options: { request: { kind: 'stream', name: 'skylode', label: 'area: sky' }, ...defaults } })
  })

  it('reads --freeze alone, with a version, and with the release ticket', () => {
    expect(parseCreateArgs(['--freeze'])).toEqual({ ok: true, options: { request: { kind: 'freeze' }, ...defaults } })
    expect(parseCreateArgs(['--freeze', '1.6.0'])).toEqual({ ok: true, options: { request: { kind: 'freeze', version: '1.6.0' }, ...defaults } })
    expect(parseCreateArgs(['1.6.0', '--ticket=1437', '--freeze'])).toEqual({ ok: true, options: { request: { kind: 'freeze', version: '1.6.0', releaseTicket: '1437' }, ...defaults } })
    expect(parseCreateArgs(['--freeze', '--ticket', 'ABC-12'])).toMatchObject({ ok: true, options: { request: { kind: 'freeze', releaseTicket: 'ABC-12' } } })
  })

  it('reads --dry-run and --timeout in any order', () => {
    expect(parseCreateArgs(['--dry-run', '--freeze', '--timeout', '30'])).toEqual({ ok: true, options: { request: { kind: 'freeze' }, dryRun: true, timeoutSeconds: 30 } })
    expect(parseCreateArgs(['--milestone', '1.8.0', '--timeout=600', '--dry-run'])).toMatchObject({ ok: true, options: { dryRun: true, timeoutSeconds: 600 } })
  })

  it.each([
    [[], 'Name what to create: --milestone <version>, --stream <name> or --freeze.'],
    [['--milestone', '1.8.0', '--stream', 'skylode'], '--milestone and --stream cannot be used together: create one line at a time.'],
    [['--freeze', '--milestone', '1.8.0'], '--freeze and --milestone cannot be used together: create one line at a time.'],
    [['--milestone', '1.8.0', '--milestone', '1.9.0'], '--milestone was given twice: create one line at a time.'],
    [['--milestone', '1.8.0', '1.9.0'], 'Unexpected argument for `sf workflow line create`: 1.9.0'],
    [['--stream', 'skylode', 'extra'], 'Unexpected argument for `sf workflow line create`: extra'],
    [['--freeze', '1.6.0', '1.7.0'], 'Unexpected argument for `sf workflow line create`: 1.7.0'],
    [['--yaml'], 'Unknown option for `sf workflow line create`: --yaml'],
    [['--milestone', '1.8.0', '--json'], 'Unknown option for `sf workflow line create`: --json'],
    [['--milestone', '1.8.0', '--no-protect'], 'Unknown option for `sf workflow line create`: --no-protect'],
    [['--milestone', '1.8.0', '--label', 'x'], '--label is for --stream only: it is the label the tickets of the stream carry.'],
    [['--freeze', '--label', 'x'], '--label is for --stream only: it is the label the tickets of the stream carry.'],
    [['--milestone', '1.8.0', '--ticket', '1'], '--ticket is for --freeze only: it is the release ticket that the milestone gate leaves out.'],
    [['--stream', 'skylode', '--ticket', '1'], '--ticket is for --freeze only: it is the release ticket that the milestone gate leaves out.']
  ])('refuses %j with its usage', (args, error) => {
    expect(parseCreateArgs(args)).toEqual({ ok: false, error, usage: true })
  })

  it.each([
    [['--milestone'], '--milestone takes a value, got nothing.'],
    [['--milestone', '--dry-run'], '--milestone takes a value, got nothing.'],
    [['--milestone='], '--milestone takes a value, got "".'],
    [['--stream'], '--stream takes a value, got nothing.'],
    [['--freeze', '--label'], '--label takes a value, got nothing.'],
    [['--milestone', 'next'], '"next" is not a version: name the version of the milestone, such as 1.8.0 or v1.8.0.'],
    [['--milestone', '1.8'], '"1.8" is not a version: name the version of the milestone, such as 1.8.0 or v1.8.0.'],
    [['--freeze', 'next'], '"next" is not a version: name the version to freeze, such as 1.6.0 or v1.6.0.'],
    [['--stream', 'Skylode'], '"Skylode" is not a stream name: use lower-case letters and digits, joined by one ".", "_" or "-", such as skylode or skylode-2.'],
    [['--stream', 'sky/lode'], '"sky/lode" is not a stream name: use lower-case letters and digits, joined by one ".", "_" or "-", such as skylode or skylode-2.'],
    [['--stream', 'skylode', '--label', 'a,b'], '"a,b" is not a label: a label holds no comma and no control character.'],
    [['--stream', 'skylode', '--label', 'x'.repeat(51)], `"${'x'.repeat(51)}" is not a label: a label holds at most 50 characters.`],
    [['--freeze', '--ticket', '$(id)'], '--ticket takes the identifier of the release ticket (a GitHub number or a Jira key), got "$(id)".'],
    [['--freeze', '--ticket'], '--ticket takes a value, got nothing.'],
    [['--freeze', '--timeout', '0'], '--timeout takes a whole number of seconds from 1 to 600, got "0".'],
    [['--freeze', '--timeout'], '--timeout takes a whole number of seconds from 1 to 600, got nothing.']
  ])('refuses %j, and says what it got, without the usage', (args, error) => {
    expect(parseCreateArgs(args)).toEqual({ ok: false, error, usage: false })
  })

  it('takes the next argument as the value, never the next option: --milestone --stream is no version', () => {
    expect(parseCreateArgs(['--milestone', '--stream', 'skylode'])).toEqual({ ok: false, error: '--milestone takes a value, got nothing.', usage: false })
  })
})

describe('CREATE_USAGE', () => {
  it('names every form on its first lines, and what --dry-run changes', () => {
    const lines = CREATE_USAGE.split('\n')

    expect(lines[0]).toBe('Usage: sf workflow line create --milestone <version> [--dry-run] [--timeout <s>]')
    expect(lines[1]).toBe('       sf workflow line create --stream <name> [--label <label>] [--dry-run] [--timeout <s>]')
    expect(lines[2]).toBe('       sf workflow line create --freeze [<version>] [--ticket <id>] [--dry-run] [--timeout <s>]')
    expect(CREATE_USAGE).toContain('nothing is pushed, protected, labelled or written')
    expect(CREATE_USAGE).toContain('Exit 0')
    expect(CREATE_USAGE).toContain('Exit 2')
    expect(CREATE_USAGE).toContain('Exit 1')
  })
})

// #1438 (FR-LINES-007) — the arguments of `sf workflow line sync`, before git, the ticket tool or the forge is asked anything.
describe('parseSyncArgs', () => {
  const defaults = { dryRun: false, timeoutSeconds: DEFAULT_MILESTONE_TIMEOUT_MS / 1000 }

  it('takes no argument at all: a sync keeps every line current', () => {
    expect(parseSyncArgs([])).toEqual({ ok: true, options: defaults })
  })

  it('reads --dry-run, and --timeout in both spellings, in any order', () => {
    expect(parseSyncArgs(['--dry-run'])).toEqual({ ok: true, options: { ...defaults, dryRun: true } })
    expect(parseSyncArgs(['--timeout', '30', '--dry-run'])).toEqual({ ok: true, options: { dryRun: true, timeoutSeconds: 30 } })
    expect(parseSyncArgs(['--dry-run', '--timeout=45'])).toEqual({ ok: true, options: { dryRun: true, timeoutSeconds: 45 } })
  })

  it.each([['0'], ['601'], ['ten'], ['1.5'], ['-3'], ['']])('refuses --timeout %j: it is a whole number of seconds from 1 to the maximum', (value) => {
    const parsed = parseSyncArgs(['--timeout', value])

    expect(parsed).toMatchObject({ ok: false, usage: false })
    expect(parsed.ok ? '' : parsed.error).toContain(`from 1 to ${MAX_TIMEOUT_SECONDS}`)
  })

  it('refuses --timeout with no value', () => {
    expect(parseSyncArgs(['--timeout'])).toMatchObject({ ok: false, usage: false })
    expect(parseSyncArgs(['--timeout', '--dry-run'])).toMatchObject({ ok: false, usage: false })
  })

  it('refuses an option it does not know, with the usage, and --force above all', () => {
    for (const option of ['--force', '--json', '--no-verify', '-f', '--dry-run=no']) {
      const parsed = parseSyncArgs([option])

      expect(parsed).toMatchObject({ ok: false, usage: true })
      expect(parsed.ok ? '' : parsed.error).toContain(`Unknown option for \`sf workflow line sync\`: ${option}`)
    }
  })

  it('refuses a line name: a sync keeps every line current, it is not asked about one', () => {
    const parsed = parseSyncArgs(['milestone/1.7.0'])

    expect(parsed).toMatchObject({ ok: false, usage: true })
    expect(parsed.ok ? '' : parsed.error).toContain('takes no line name')
  })
})

describe('SYNC_USAGE', () => {
  it('names its options, what --dry-run changes, the rule that it never forces, and the three exit codes', () => {
    expect(SYNC_USAGE.split('\n')[0]).toBe('Usage: sf workflow line sync [--dry-run] [--timeout <s>]')
    expect(SYNC_USAGE).toContain('nothing is rebased, merged or pushed')
    expect(SYNC_USAGE).toContain('never written')
    expect(SYNC_USAGE).toContain('--force-with-lease, never --force')
    expect(SYNC_USAGE).toContain('Exit 0')
    expect(SYNC_USAGE).toContain('Exit 2')
    expect(SYNC_USAGE).toContain('Exit 1')
  })
})

// #1439 (FR-LINES-008) — the arguments of `sf workflow line move`, before git, the ticket tool or the forge is asked anything.
describe('parseMoveArgs', () => {
  const defaults = { dryRun: false, timeoutSeconds: DEFAULT_MILESTONE_TIMEOUT_MS / 1000 }

  it('reads the ticket and the version, with the version as it was typed', () => {
    expect(parseMoveArgs(['1439', '1.8.0'])).toEqual({ ok: true, options: { ticket: '1439', milestone: '1.8.0', ...defaults } })
    expect(parseMoveArgs(['42', 'v1.7.0-rc.1'])).toEqual({ ok: true, options: { ticket: '42', milestone: 'v1.7.0-rc.1', ...defaults } })
  })

  it('reads --dry-run, and --timeout in both spellings, before, between and after the operands', () => {
    expect(parseMoveArgs(['--dry-run', '1439', '1.8.0'])).toMatchObject({ ok: true, options: { dryRun: true } })
    expect(parseMoveArgs(['1439', '--timeout', '30', '1.8.0'])).toMatchObject({ ok: true, options: { ticket: '1439', milestone: '1.8.0', timeoutSeconds: 30 } })
    expect(parseMoveArgs(['1439', '1.8.0', '--timeout=45', '--dry-run'])).toMatchObject({ ok: true, options: { dryRun: true, timeoutSeconds: 45 } })
  })

  it.each([['0'], ['601'], ['ten'], ['1.5'], ['-3'], ['']])('refuses --timeout %j: it is a whole number of seconds from 1 to the maximum', (value) => {
    const parsed = parseMoveArgs(['1439', '1.8.0', '--timeout', value])

    expect(parsed).toMatchObject({ ok: false, usage: false })
    expect(parsed.ok ? '' : parsed.error).toContain(`from 1 to ${MAX_TIMEOUT_SECONDS}`)
  })

  it('refuses a missing operand with the usage, and a third one', () => {
    for (const args of [[], ['1439'], ['--dry-run'], ['1439', '--dry-run']]) {
      const parsed = parseMoveArgs(args)

      expect(parsed).toMatchObject({ ok: false, usage: true })
      expect(parsed.ok ? '' : parsed.error).toContain('Name the ticket and the milestone it moves to')
    }
    const third = parseMoveArgs(['1439', '1.8.0', 'extra'])
    expect(third).toMatchObject({ ok: false, usage: true })
    expect(third.ok ? '' : third.error).toContain('Unexpected argument for `sf workflow line move`: extra')
  })

  it('refuses an option it does not know, with the usage, and --force above all', () => {
    for (const option of ['--force', '--json', '--no-verify', '-f', '--dry-run=no']) {
      const parsed = parseMoveArgs(['1439', '1.8.0', option])

      expect(parsed).toMatchObject({ ok: false, usage: true })
      expect(parsed.ok ? '' : parsed.error).toContain(`Unknown option for \`sf workflow line move\`: ${option}`)
    }
  })

  it.each([['#1439'], ['0'], ['01439'], ['abc'], ['1439.5'], ['1234567890'], ['1439/../x']])('refuses %j as a ticket: it is the number of an issue', (ticket) => {
    const parsed = parseMoveArgs([ticket, '1.8.0'])

    expect(parsed).toMatchObject({ ok: false, usage: false })
    expect(parsed.ok ? '' : parsed.error).toContain('is not the number of a ticket')
  })

  it.each([['next'], ['1.8'], ['v'], ['milestone/1.8.0'], ['1.8.0 --force']])('refuses %j as a milestone: it is a version', (milestone) => {
    const parsed = parseMoveArgs(['1439', milestone])

    expect(parsed).toMatchObject({ ok: false, usage: false })
    expect(parsed.ok ? '' : parsed.error).toContain('is not a version')
  })
})

// #1575 — the ticket of a project that names its tickets by a key.
describe('a ticket in key style', () => {
  const key = { style: 'key', projectKey: 'PROJ' } as const
  const refused = ['12', '#12', '#PROJ-12', 'proj-12', 'PROJ-0', 'PROJ-012', 'OTHER-12', 'PROJ-12/../x', 'PROJ-12; rm']

  it('is a key of the project for move and land', () => {
    expect(parseMoveArgs(['PROJ-12', '1.8.0'], key)).toMatchObject({ ok: true, options: { ticket: 'PROJ-12', milestone: '1.8.0' } })
    expect(parseLandArgs(['1.7.0', '--ticket', 'PROJ-12'], key)).toMatchObject({ ok: true, options: { ticket: 'PROJ-12' } })
  })

  it.each(refused)('is not %j, for move nor for land, and the error says the form it expects', (ticket) => {
    expect(parseMoveArgs([ticket, '1.8.0'], key)).toEqual({ ok: false, error: `${JSON.stringify(ticket)} is not a ticket key such as PROJ-12.`, usage: false })
    expect(parseLandArgs(['1.7.0', '--ticket', ticket], key)).toEqual({ ok: false, error: `--ticket takes a ticket key such as PROJ-12, got ${JSON.stringify(ticket)}.`, usage: false })
  })

  it('is refused in number style, with the messages of today', () => {
    expect(parseMoveArgs(['PROJ-12', '1.8.0'])).toEqual({ ok: false, error: '"PROJ-12" is not the number of a ticket: name it by its number, such as 1439.', usage: false })
    expect(parseLandArgs(['1.7.0', '--ticket', 'PROJ-12'])).toEqual({ ok: false, error: '--ticket takes the number of a ticket, such as 1440, got "PROJ-12".', usage: false })
  })
})

describe('MOVE_USAGE', () => {
  it('names its operands and options, what --dry-run changes, the rule that it never rewrites a branch, and the three exit codes', () => {
    expect(MOVE_USAGE.split('\n')[0]).toBe('Usage: sf workflow line move <ticket> <milestone> [--dry-run] [--timeout <s>]')
    expect(MOVE_USAGE).toContain('nothing is retargeted, pushed, opened or written')
    expect(MOVE_USAGE).toContain('never rewrites a branch')
    expect(MOVE_USAGE).toContain('Exit 0')
    expect(MOVE_USAGE).toContain('Exit 2')
    expect(MOVE_USAGE).toContain('Exit 1')
  })

  it('is part of the help of the line command, before the landing', () => {
    expect(LINE_HELP.endsWith(`${MOVE_USAGE}\n\n${LAND_USAGE}`)).toBe(true)
    expect(LINE_HELP).toContain(SYNC_USAGE)
  })
})

// #1440 (FR-LINES-009) — the arguments of `sf workflow line land`, before git or the ticket tool is asked anything.

describe('parseLandArgs', () => {
  const defaults = { dryRun: false, timeoutSeconds: DEFAULT_MILESTONE_TIMEOUT_MS / 1000 }

  it.each([['1.7.0'], ['v1.7.0'], ['1.7.0-rc.1']])('reads the version %s as a milestone line', (version) => {
    expect(parseLandArgs([version])).toEqual({ ok: true, options: { request: { kind: 'milestone', version }, ...defaults } })
  })

  it('reads a branch name as the branch of a line, whatever its pattern', () => {
    expect(parseLandArgs(['milestone/1.7.0'])).toEqual({ ok: true, options: { request: { kind: 'branch', branch: 'milestone/1.7.0' }, ...defaults } })
    expect(parseLandArgs(['rc-1.6.0'])).toMatchObject({ ok: true, options: { request: { kind: 'branch', branch: 'rc-1.6.0' } } })
    expect(parseLandArgs(['stream/skylode'])).toMatchObject({ ok: true, options: { request: { kind: 'branch', branch: 'stream/skylode' } } })
  })

  it('reads --stream <name>, with the equals sign too', () => {
    expect(parseLandArgs(['--stream', 'skylode'])).toEqual({ ok: true, options: { request: { kind: 'stream', name: 'skylode' }, ...defaults } })
    expect(parseLandArgs(['--stream=skylode-2'])).toMatchObject({ ok: true, options: { request: { kind: 'stream', name: 'skylode-2' } } })
  })

  it('reads --dry-run, --timeout and --ticket in any order', () => {
    expect(parseLandArgs(['--dry-run', '1.7.0'])).toMatchObject({ ok: true, options: { dryRun: true } })
    expect(parseLandArgs(['1.7.0', '--timeout', '30', '--ticket', '1440'])).toMatchObject({ ok: true, options: { timeoutSeconds: 30, ticket: '1440' } })
    expect(parseLandArgs(['--ticket=1440', '--timeout=45', '--stream', 'skylode', '--dry-run'])).toEqual({
      ok: true,
      options: { request: { kind: 'stream', name: 'skylode' }, ticket: '1440', dryRun: true, timeoutSeconds: 45 }
    })
  })

  it.each([['0'], ['601'], ['1.5'], ['abc'], ['']])('refuses --timeout %p', (value) => {
    const parsed = parseLandArgs(['1.7.0', '--timeout', value])
    expect(parsed).toMatchObject({ ok: false, usage: false })
    expect(parsed.ok ? '' : parsed.error).toContain(`from 1 to ${MAX_TIMEOUT_SECONDS}`)
  })

  it('refuses no line, two lines, a line and --stream, and --stream twice, with the usage', () => {
    expect(parseLandArgs([])).toMatchObject({ ok: false, usage: true, error: expect.stringContaining('Name the line to land') })
    expect(parseLandArgs(['1.7.0', '1.8.0'])).toMatchObject({ ok: false, usage: true, error: 'Unexpected argument for `sf workflow line land`: 1.8.0' })
    expect(parseLandArgs(['1.7.0', '--stream', 'skylode'])).toMatchObject({ ok: false, usage: true, error: expect.stringContaining('--stream names the line') })
    expect(parseLandArgs(['--stream', 'a', '--stream', 'b'])).toMatchObject({ ok: false, usage: true })
  })

  it('refuses an option it does not know, whatever looks like a force', () => {
    for (const option of ['--force', '-f', '--delete', '--merge', '--yes']) {
      expect(parseLandArgs(['1.7.0', option])).toMatchObject({ ok: false, usage: true, error: `Unknown option for \`sf workflow line land\`: ${option}` })
    }
  })

  it('refuses a ticket that is no number, a stream name that is no name, and a line that is neither a version nor a branch name', () => {
    for (const ticket of ['abc', '0', '01', '12 3', '1440; rm']) {
      expect(parseLandArgs(['1.7.0', '--ticket', ticket])).toMatchObject({ ok: false, error: expect.stringContaining('--ticket takes the number of a ticket') })
    }
    for (const name of ['Skylode', 'a b', '-x', 'x/y']) expect(parseLandArgs(['--stream', name])).toMatchObject({ ok: false })
    for (const target of ['a b', '-x', 'a..b', 'x\ny', '/x']) expect(parseLandArgs([target])).toMatchObject({ ok: false })
  })

  it('refuses an option that needs a value and has none', () => {
    for (const option of ['--timeout', '--ticket', '--stream']) expect(parseLandArgs(['1.7.0', option])).toMatchObject({ ok: false })
  })
})

describe('LAND_USAGE', () => {
  it('names its operands and options, that nothing here merges, what --dry-run changes, and the three exit codes', () => {
    expect(LAND_USAGE.split('\n')[0]).toBe('Usage: sf workflow line land <version|branch> [--ticket <id>] [--dry-run] [--timeout <s>]')
    expect(LAND_USAGE).toContain('sf workflow line land --stream <name>')
    expect(LAND_USAGE).toContain('never merges')
    expect(LAND_USAGE).toContain('nothing is rebased, pushed, opened, retargeted or deleted')
    expect(LAND_USAGE).toContain('Exit 0')
    expect(LAND_USAGE).toContain('Exit 2')
    expect(LAND_USAGE).toContain('Exit 1')
  })
})
