import { DEFAULT_MILESTONE_TIMEOUT_MS } from '../../../lines/milestones'
import { LINE_USAGE, MAX_TIMEOUT_SECONDS, parseLineArgs } from '../../../commands/workflow-line'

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
