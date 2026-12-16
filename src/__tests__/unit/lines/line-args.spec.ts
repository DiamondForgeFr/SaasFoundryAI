import { DEFAULT_MILESTONE_TIMEOUT_MS } from '../../../lines/milestones'
import { GATE_USAGE, LINE_HELP, LINE_USAGE, MAX_TIMEOUT_SECONDS, parseGateArgs, parseLineArgs } from '../../../commands/workflow-line'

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

  it('prints the usage of `list` first, as it always did, and the gate after it', () => {
    expect(LINE_HELP.startsWith(LINE_USAGE)).toBe(true)
    expect(LINE_HELP.endsWith(GATE_USAGE)).toBe(true)
  })
})
