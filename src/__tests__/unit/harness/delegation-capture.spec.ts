import { execFile } from 'child_process'
import { appendFile, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { promisify } from 'util'

import { CHECKS } from '../../../execution/calibration'
import {
  ASKED_FOR_LINE_REF,
  BACKGROUND_WORK_REF,
  captureHostEvent,
  missingLineReason,
  parseDelegationLine,
  readTranscriptSlice,
  routesInBrief,
  summarizeClaudeLines,
  summarizeClaudeTranscript,
  summarizeCodexLines,
  summarizeCodexTranscript,
  type HookDecision
} from '../../../harness/delegation-capture'
import { agentToken, buildRouteRecord, buildSignalRecord, isLeftoverHandBack, readLedger, reportsNoVersion, transact, VERSION_UNKNOWN_REF } from '../../../harness/delegation-ledger'
import { issueRoutes, loadRoutingState, runAdjustment } from '../../../harness/routing-runtime'
import { recordSharedBlocker } from '../../../harness/shared-blockers'
import { cpuMs } from '../../helpers/machine-time'

// The capture, on the ladder the mechanism specs share (frozen-grid.ts): what a run of a tier is priced as follows the family the tier names
jest.mock('../../../harness/routing-grid.json', () => jest.requireActual('../../helpers/frozen-grid').frozenGrid())

const exec = promisify(execFile)
// A commit hook exports GIT_* variables: a fixture repository must never inherit them.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
const FIXTURES = join(__dirname, '../../fixtures/delegation-capture')
const LIVE = join(FIXTURES, 'live')
const fixture = (name: string, directory = FIXTURES) => readFile(join(directory, name), 'utf8')
const NOW = () => new Date('2026-10-20T08:05:00.000Z')

describe('the delegate line (#1035)', () => {
  it('reads the verdict, the route and the checks it gives', () => {
    expect(parseDelegationLine('Done.\n\nSF-DELEGATION: pass route=0123456789abcdef0123 checks=type-check,automated-tests')).toEqual({
      verdict: 'pass',
      route: '0123456789abcdef0123',
      checks: ['type-check', 'automated-tests'],
      ignored: []
    })
  })

  // A turn that ends while the delegate's own background job runs is not the end of the delegation (#1241)
  it('reads a pending line: the route it names, and no verdict', () => {
    expect(parseDelegationLine('The suite runs.\nSF-DELEGATION: pending route=0123456789abcdef0123')).toEqual({ verdict: 'pending', route: '0123456789abcdef0123', checks: [], ignored: [] })
    expect(parseDelegationLine('SF-DELEGATION: pendingx route=0123456789abcdef0123')).toBeUndefined()
  })

  // The affected tests a delegate ran while it worked are a real check, next to the full suites (#1157)
  it('accepts affected-tests as a check code, next to automated-tests', () => {
    expect(parseDelegationLine('Done.\n\nSF-DELEGATION: pass route=0123456789abcdef0123 checks=affected-tests,automated-tests')).toEqual({
      verdict: 'pass',
      route: '0123456789abcdef0123',
      checks: ['affected-tests', 'automated-tests'],
      ignored: []
    })
    expect(CHECKS).toContain('affected-tests')
  })

  it('reads a claim of kind, ticket or trial as noise: it is reported as ignored, never believed', () => {
    expect(parseDelegationLine('SF-DELEGATION: pass route=0123456789abcdef0123 kind=review ticket=1 trial=yes checks=type-check')).toEqual({
      verdict: 'pass',
      route: '0123456789abcdef0123',
      checks: ['type-check'],
      ignored: ['kind', 'ticket', 'trial']
    })
  })

  // A delegate stopped only by a shared blocker names its ticket (#1524): an older CLI reads the same line and ignores the field
  it('reads the ticket of the shared blocker a delegate names, with or without the hash', () => {
    expect(parseDelegationLine('SF-DELEGATION: fail route=0123456789abcdef0123 checks=type-check blocker=1541')).toEqual({
      verdict: 'fail',
      route: '0123456789abcdef0123',
      checks: ['type-check'],
      ignored: [],
      blocker: 1541
    })
    expect(parseDelegationLine('SF-DELEGATION: fail checks=none blocker=#1541.')).toMatchObject({ blocker: 1541 })
    for (const value of ['', 'none', '0', '-4', '1.5', '12345678901']) expect(parseDelegationLine(`SF-DELEGATION: fail blocker=${value}`)).not.toHaveProperty('blocker')
    expect(parseDelegationLine('SF-DELEGATION: fail checks=none')).not.toHaveProperty('blocker')
  })

  it('takes the last line when the message quotes an earlier one', () => {
    const message = 'The contract says `SF-DELEGATION: pass checks=type-check`.\nSF-DELEGATION: fail route=0123456789abcdef0123 checks=none'
    expect(parseDelegationLine(message)).toMatchObject({ verdict: 'fail', checks: [] })
  })

  it('survives the markdown a model puts around it', () => {
    expect(parseDelegationLine('**SF-DELEGATION: pass checks=automated-tests**')).toMatchObject({ verdict: 'pass', checks: ['automated-tests'] })
    expect(parseDelegationLine('- `SF-DELEGATION: fail checks=none`')).toMatchObject({ verdict: 'fail' })
  })

  it('keeps a value it does not understand as unknown instead of refusing the line', () => {
    expect(parseDelegationLine('SF-DELEGATION: pass route=xyz checks=vibes,type-check owner=me')).toEqual({ verdict: 'pass', route: null, checks: ['type-check'], ignored: ['owner'] })
  })

  it.each([
    ['no line', 'I am done.'],
    ['no verdict', 'SF-DELEGATION: route=0123456789abcdef0123'],
    ['a verdict that is not pass or fail', 'SF-DELEGATION: maybe'],
    ['the line in the middle of a sentence', 'Please end with SF-DELEGATION: pass'],
    ['a line followed by more text: it is not the closing line', 'SF-DELEGATION: pass checks=type-check\nAnd one more thing.'],
    ['a quoted line', '> SF-DELEGATION: pass checks=type-check'],
    ['a line inside a code fence', 'Example:\n```\nSF-DELEGATION: pass checks=type-check\n```'],
    ['something that is not text', undefined]
  ])('finds nothing in %s', (_, message) => {
    expect(parseDelegationLine(message)).toBeUndefined()
  })

  it('finds the line after a code fence has been closed', () => {
    expect(parseDelegationLine('```\nSF-DELEGATION: fail\n```\n\nSF-DELEGATION: pass checks=type-check\n\n')).toMatchObject({ verdict: 'pass' })
  })

  // R3: a window cut inside a code block reads open as closed and closed as open.
  describe('follows the code fences from the start of the message, however long a block is (R3)', () => {
    const diff = Array.from({ length: 600 }, (_, index) => `+  line ${index} of a long diff, long enough to push the closing line well out of any fixed window`).join('\n')
    const line = 'SF-DELEGATION: pass route=0123456789abcdef0123 checks=type-check'

    it('finds the line after a code block of more than 8 KB', () => {
      const message = `Done.\n\n\`\`\`diff\n${diff}\n\`\`\`\n\n${line}`
      expect(message.length).toBeGreaterThan(4 * 8 * 1024)
      expect(parseDelegationLine(message)).toMatchObject({ verdict: 'pass', route: '0123456789abcdef0123', checks: ['type-check'] })
    })

    it('still takes a line written inside a block that long as an example, not as the verdict', () => {
      expect(parseDelegationLine(`\`\`\`diff\n${diff}\n${line}\n\`\`\``)).toBeUndefined()
      expect(parseDelegationLine(`\`\`\`diff\n${diff}\n${line}`)).toBeUndefined()
    })

    it('closes a block only with the same mark at least as long: a shorter fence or the other mark is part of the block', () => {
      expect(parseDelegationLine(`~~~\n\`\`\`\n${line}\n~~~\n${line}`)).toMatchObject({ verdict: 'pass' })
      expect(parseDelegationLine(`~~~\n\`\`\`\n${line}`)).toBeUndefined()
      expect(parseDelegationLine(`\`\`\`\`md\n\`\`\`\n${line}\n\`\`\`\`\n${line}`)).toMatchObject({ verdict: 'pass' })
      expect(parseDelegationLine(`\`\`\`\`md\n\`\`\`\n${line}`)).toBeUndefined()
    })

    it('does not take a line of inline code with three backticks for a fence, and reads a message with Windows line endings', () => {
      expect(parseDelegationLine(`Run \`\`\`sf\`\`\` now.\r\n${line}\r\n`)).toMatchObject({ verdict: 'pass' })
    })

    it('reads a message of several megabytes in one linear pass', () => {
      const big = `\`\`\`\n${'x'.repeat(40)}\n`.repeat(50_000)
      const spent = cpuMs(() => expect(parseDelegationLine(`${big}\`\`\`\n${line}`)).toBeUndefined())
      expect(spent).toBeLessThan(2_000)
    })
  })

  it('reads a long message in linear time, whatever the blank lines before the line', () => {
    const message = `${'\n'.repeat(400_000)}SF-DELEGATION: pass checks=type-check${'\n'.repeat(1_000)}`
    const spent = cpuMs(() => {
      expect(parseDelegationLine(message)).toMatchObject({ verdict: 'pass' })
      expect(parseDelegationLine('a'.repeat(300_000))).toBeUndefined()
    })
    expect(spent).toBeLessThan(1_000)
  })
})

describe('transcripts (#1035)', () => {
  it('sums a Claude Code subagent transcript over its distinct API calls, not its streamed lines', async () => {
    const summary = summarizeClaudeTranscript(await fixture('claude-subagent.jsonl'))
    expect(summary).toMatchObject({ tokens: { input: 10, output: 850, cacheRead: 2200, cacheWrite: 1200 }, count: 4, model: 'claude-sonnet-5-5', activeMs: 200_000 })
    expect(summary.calls).toHaveLength(4)
  })

  it('counts the active time of a transcript, not the span: a long wait between two events is capped', () => {
    const lines = [
      '{"type":"user","timestamp":"2026-10-20T08:00:00.000Z"}',
      '{"type":"user","timestamp":"2026-10-20T08:00:09.000Z"}',
      '{"type":"user","timestamp":"2026-10-21T08:00:09.000Z"}',
      '{"type":"user","timestamp":"2026-10-21T08:00:19.000Z"}'
    ]
    // 9 s, then a day of waiting capped at 5 minutes, then 10 s
    expect(summarizeClaudeLines(lines).activeMs).toBe(9_000 + 300_000 + 10_000)
  })

  it('knows nothing from a transcript without usage, and keeps the active time it can see', () => {
    const text = '{"type":"user","timestamp":"2026-10-20T08:00:00.000Z"}\n{"type":"user","timestamp":"2026-10-20T08:00:09.000Z"}\n{torn'
    expect(summarizeClaudeTranscript(text)).toEqual({ count: 0, activeMs: 9000 })
    expect(summarizeClaudeTranscript('')).toEqual({ count: 0 })
  })

  it('parses only the lines that carry a usage', () => {
    const parse = jest.spyOn(JSON, 'parse')
    try {
      const filler = Array.from({ length: 500 }, (_, index) => `{"type":"attachment","timestamp":"2026-10-20T08:00:${String(index % 60).padStart(2, '0')}.000Z","blob":"x"}`)
      summarizeClaudeLines([...filler, '{"type":"assistant","message":{"id":"m","model":"claude-sonnet-5-5","usage":{"input_tokens":1,"output_tokens":2}}}'])
      expect(parse).toHaveBeenCalledTimes(1)
    } finally {
      parse.mockRestore()
    }
  })

  it('reads the last cumulative token report of a Codex rollout, with the cached input priced apart', async () => {
    expect(summarizeCodexTranscript(await fixture('codex-rollout.jsonl'))).toEqual({
      tokens: { input: 5000, output: 1500, cacheRead: 15000, cacheWrite: 0 },
      count: 2,
      model: 'gpt-6.1-sol',
      activeMs: 91_000
    })
  })

  it('bills a resumed Codex agent for its own turns only: the cumulative report minus what its earlier stops counted', async () => {
    const text = await fixture('codex-rollout.jsonl')
    expect(summarizeCodexTranscript(text, { input: 1000, output: 500, cacheRead: 5000, cacheWrite: 0 }).tokens).toEqual({ input: 4000, output: 1000, cacheRead: 10000, cacheWrite: 0 })
    expect(summarizeCodexLines(text.split('\n'), { input: 99999, output: 99999, cacheRead: 99999, cacheWrite: 99999 }).tokens).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  })

  it('reports no tokens for a Codex rollout that never counted them', () => {
    expect(summarizeCodexTranscript('{"timestamp":"2026-10-20T09:00:00.000Z","type":"session_meta","payload":{}}\n')).toEqual({ count: 0 })
  })

  describe('reading a transcript by slices', () => {
    let directory: string
    beforeEach(async () => {
      directory = await realpath(await mkdtemp(join(tmpdir(), 'sf-slices-')))
    })
    afterEach(async () => rm(directory, { recursive: true, force: true }))

    it('returns only the complete lines written since the offset, and says where to continue', async () => {
      const path = join(directory, 't.jsonl')
      await writeFile(path, '{"a":1}\n{"b":2}\n{"c":')
      const first = await readTranscriptSlice(path)
      expect(first).toEqual({ lines: ['{"a":1}', '{"b":2}'], from: 0, to: 16, truncated: false })
      await appendFile(path, '3}\n{"d":4}\n')
      const next = await readTranscriptSlice(path, first!.to)
      expect(next).toEqual({ lines: ['{"c":3}', '{"d":4}'], from: 16, to: 32, truncated: false })
      expect(await readTranscriptSlice(path, next!.to)).toEqual({ lines: [], from: 32, to: 32, truncated: false })
    })

    it('counts a last line without a newline when it is a whole JSON value', async () => {
      const path = join(directory, 't.jsonl')
      await writeFile(path, '{"a":1}\n{"b":2}')
      expect((await readTranscriptSlice(path))?.lines).toEqual(['{"a":1}', '{"b":2}'])
    })

    it('starts over when the file is shorter than the offset: it is not the transcript the offset belongs to', async () => {
      const path = join(directory, 't.jsonl')
      await writeFile(path, '{"a":1}\n{"b":2}\n')
      await truncate(path, 8)
      expect(await readTranscriptSlice(path, 100)).toEqual({ lines: ['{"a":1}'], from: 0, to: 8, truncated: false })
    })

    it('refuses a link, a relative path and a path that is not text', async () => {
      const path = join(directory, 't.jsonl')
      await writeFile(path, '{"a":1}\n')
      await symlink(path, join(directory, 'link.jsonl'))
      expect(await readTranscriptSlice(join(directory, 'link.jsonl'))).toBeUndefined()
      expect(await readTranscriptSlice('relative/t.jsonl')).toBeUndefined()
      expect(await readTranscriptSlice(undefined)).toBeUndefined()
      expect(await readTranscriptSlice(join(directory, 'missing.jsonl'))).toBeUndefined()
    })
  })

  describe('real payloads captured from the hosts', () => {
    it('sums the real Claude Code subagent transcript: four API calls of one model, streamed over eight lines', async () => {
      const summary = summarizeClaudeTranscript(await fixture('claude-subagent-transcript.jsonl', LIVE))
      expect(summary.count).toBe(4)
      expect(summary.model).toBe('claude-haiku-5-5')
      expect(summary.tokens).toEqual({ input: 10, output: 1676, cacheRead: 79_746, cacheWrite: 29_096 })
      expect(summary.activeMs).toBe(15_899)
    })

    it('reads the real Codex rollout: the subagent model, and its cumulative usage with the cached input apart', async () => {
      const summary = summarizeCodexTranscript(await fixture('codex-subagent-rollout.jsonl', LIVE))
      expect(summary.model).toBe('gpt-6.1-sol')
      expect(summary.tokens).toEqual({ input: 32_709, output: 135, cacheRead: 32_256, cacheWrite: 0 })
      expect(summary.count).toBe(2)
    })
  })
})

describe('capturing a host event (#1035)', () => {
  let root: string
  let transcripts: string
  const ledgerDir = () => join(root, '.git', 'saasfoundry')
  const git = async (...args: string[]) => (await exec('git', args, { cwd: root, env: cleanEnv })).stdout.trim()
  /** The manifest of the project, committed: the prices and the overrides a capture applies are the committed ones. */
  const manifest = async (harness: Record<string, unknown> = { version: 4, agents: ['claude-code', 'codex'] }) => {
    await writeFile(join(root, '.saasfoundry.json'), JSON.stringify({ version: 'test', projectName: 'capture-demo', structure: 'cli', modules: { harness } }))
    await git('add', '.saasfoundry.json')
    await git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'manifest')
  }
  /** A route as `sf agents route --record` issues it; the delegate echoes its id. */
  const issue = async (overrides: Partial<Parameters<typeof buildRouteRecord>[0]> & { id?: string } = {}) => {
    const { id, ...input } = overrides
    const route = {
      ...buildRouteRecord({ taskKind: 'multi-file-feature', provider: 'claude-code', tier: 'build', trial: false, ticket: 1035, complexity: 'complex', nature: 'user-facing', now: NOW(), ...input }),
      ...(id ? { id } : {})
    }
    await transact(ledgerDir(), ({ append }) => append(route))
    return route
  }
  const payload = async (name: string, transcript: string | undefined, extra: Record<string, unknown> = {}, route?: string, directory = FIXTURES) => {
    const text = (await fixture(name, directory))
      .replaceAll('__CWD__', root)
      .replaceAll('__TRANSCRIPT__', transcript ?? join(transcripts, 'absent.jsonl'))
      .replaceAll('__ROUTE__', route ?? 'f'.repeat(20))
    return { ...JSON.parse(text), ...extra }
  }
  const claudeTranscript = async () => {
    const path = join(transcripts, 'claude.jsonl')
    await copyFile(join(FIXTURES, 'claude-subagent.jsonl'), path)
    return path
  }
  const ledger = async () => readLedger(ledgerDir())

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'sf-capture-')))
    transcripts = await realpath(await mkdtemp(join(tmpdir(), 'sf-capture-transcripts-')))
    await git('init', '-q', '-b', 'main')
    await manifest()
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(transcripts, { recursive: true, force: true })
  })

  describe('Claude Code', () => {
    it('records one run from a SubagentStop: tier from the agent, usage from the transcript, kind and ticket from the route record, outcome from the delegate line', async () => {
      const route = await issue()
      const result = await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', await claudeTranscript(), {}, route.id), { now: NOW })
      expect(result.status).toBe('appended')
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({
        host: 'claude-code',
        provider: 'claude-code',
        tier: 'build',
        route: route.id,
        ticket: 1035,
        taskKind: 'multi-file-feature',
        complexity: 'complex',
        nature: 'user-facing',
        candidate: { model: 'claude-sonnet-5-5', effort: 'xhigh' },
        trial: false,
        durationMs: 200_000,
        tokens: { input: 10, output: 850, cacheRead: 2200, cacheWrite: 1200 },
        cost: { amount: '0.01174000', currency: 'USD' },
        metering: 'complete',
        outcome: 'success',
        checks: ['type-check', 'automated-tests'],
        at: NOW().toISOString(),
        censored: false,
        decisive: true
      })
      expect(run.agentId).toBe(agentToken('a1b2c3'))
      expect(run.agentId).toMatch(/^[0-9a-f]{16}$/)
    })

    it('does not believe what the delegate says about its own kind, ticket or trial: the route record decides', async () => {
      const route = await issue({ taskKind: 'tests', ticket: 7, trial: false })
      const lie = 'SF-DELEGATION: pass route=ROUTE kind=exploration ticket=999 trial=yes checks=type-check'.replace('ROUTE', route.id)
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { last_assistant_message: lie }, route.id), { now: NOW })
      expect((await ledger()).runs[0]).toMatchObject({ taskKind: 'tests', ticket: 7, trial: false })
    })

    it('takes the trial flag and the retry link from the route record', async () => {
      const first = await issue({ tier: 'edit' })
      const retry = await issue({ tier: 'build', trial: true, retryOf: first.id })
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, {}, retry.id), { now: NOW })
      expect((await ledger()).runs[0]).toMatchObject({ trial: true, retryOf: first.id })
    })

    it.each<[string, (route: Awaited<ReturnType<typeof issue>>) => Promise<string>, string]>([
      ['no route id in the delegate line', async () => 'SF-DELEGATION: pass checks=type-check', 'no-route'],
      ['a route id that the ledger does not know', async () => `SF-DELEGATION: pass route=${'e'.repeat(20)} checks=type-check`, 'unknown-route']
    ])('censors a run with %s, and keeps it', async (_, line, reason) => {
      const route = await issue()
      const message = await line(route)
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { last_assistant_message: message }), { now: NOW })
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({ taskKind: null, ticket: null, trial: false, censored: true, decisive: false, outcome: 'success' })
      expect(run.evidenceRefs).toContain(reason)
    })

    it('censors a run whose route was issued for another tier, another agent, or an agent that already used it', async () => {
      const other = await issue({ tier: 'fix' })
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, {}, other.id), { now: NOW })
      expect((await ledger()).runs[0]).toMatchObject({ taskKind: null, censored: true })
      expect((await ledger()).runs[0].evidenceRefs).toContain('route-tier-mismatch')

      const codex = await issue({ provider: 'codex' })
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { agent_id: 'second' }, codex.id), { now: NOW })
      expect((await ledger()).runs.find((run) => run.agentId === agentToken('second'))?.evidenceRefs).toContain('route-provider-mismatch')

      const mine = await issue()
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { agent_id: 'third' }, mine.id), { now: NOW })
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { agent_id: 'fourth' }, mine.id), { now: NOW })
      const byAgent = new Map((await ledger()).runs.map((run) => [run.agentId, run]))
      expect(byAgent.get(agentToken('third'))).toMatchObject({ taskKind: 'multi-file-feature', censored: false })
      expect(byAgent.get(agentToken('fourth'))).toMatchObject({ taskKind: null, censored: true })
      expect(byAgent.get(agentToken('fourth'))?.evidenceRefs).toContain('route-used-by-another-agent')
    })

    // R5: a first stop on a route nobody used, after its reservation lapsed, would land as a trial outside the share that was counted.
    it('censors a first stop that lands after the reservation of its route lapsed, and accepts one inside it (R5)', async () => {
      const day = 86_400_000
      const lapsed = await issue({ now: new Date(NOW().getTime() - 8 * day) })
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { agent_id: 'late' }, lapsed.id), { now: NOW })
      const inside = await issue({ now: new Date(NOW().getTime() - 6 * day), trial: true })
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { agent_id: 'inside' }, inside.id), { now: NOW })
      const byAgent = new Map((await ledger()).runs.map((run) => [run.agentId, run]))
      expect(byAgent.get(agentToken('late'))).toMatchObject({ taskKind: null, trial: false, censored: true, route: lapsed.id })
      expect(byAgent.get(agentToken('late'))?.evidenceRefs).toContain('route-expired')
      expect(byAgent.get(agentToken('inside'))).toMatchObject({ taskKind: 'multi-file-feature', trial: true, censored: false })
    })

    it('never expires the route of an agent that already used it: a hand-back days later is still its delegation (R5)', async () => {
      const route = await issue()
      const path = join(transcripts, 'claude.jsonl')
      const lines = (await fixture('claude-subagent.jsonl')).trim().split('\n')
      await writeFile(path, `${lines.slice(0, 6).join('\n')}\n`)
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', path, {}, route.id), { now: NOW })
      await appendFile(path, `${lines.slice(6).join('\n')}\n`)
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', path, {}, route.id), { now: () => new Date(NOW().getTime() + 9 * 86_400_000) })
      const { runs } = await ledger()
      expect(runs).toHaveLength(2)
      expect(runs[1]).toMatchObject({ taskKind: 'multi-file-feature', ticket: 1035, continues: runs[0].id, censored: false })
      expect(runs[1].evidenceRefs).not.toContain('route-expired')
    })

    // R4, from the other side: the route a retry gets is the one the capture accepts for the stronger tier.
    it('attributes the retry of a failed delegation to the stronger tier its route was issued for, and marks the first run as not having done the job (R4)', async () => {
      const first = await issue({ tier: 'edit', taskKind: 'scoped-edit' })
      await captureHostEvent(
        'claude-code',
        await payload(
          'claude-subagent-stop.json',
          undefined,
          { agent_type: 'sf-edit', agent_id: 'cheap', last_assistant_message: `SF-DELEGATION: fail route=${first.id} checks=type-check` },
          first.id
        ),
        { now: NOW }
      )
      const failed = (await ledger()).runs.find((run) => run.tier === 'edit')!
      const [retry] = await issueRoutes(await loadRoutingState(root), 'scoped-edit', ['claude-code'], { record: true, trial: false, retryOf: failed.id, now: NOW() })
      expect(retry.tier).toBe('build')
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { agent_type: 'sf-build', agent_id: 'strong' }, retry.routeId!), {
        now: () => new Date(NOW().getTime() + 60_000)
      })
      const { runs } = await ledger()
      const stronger = runs.find((run) => run.tier === 'build')!
      expect(stronger).toMatchObject({ taskKind: 'scoped-edit', trial: false, retryOf: failed.id, censored: false })
      expect(stronger.evidenceRefs).not.toContain('route-tier-mismatch')
      expect(runs.find((run) => run.tier === 'edit')).toMatchObject({ escalated: true, effectiveOutcome: 'validation-failed' })
    })

    it('records the duration the host measured for the call and the model it resolved, whichever event arrives first', async () => {
      const route = await issue()
      const stop = await payload('claude-subagent-stop.json', await claudeTranscript(), {}, route.id)
      const tool = await payload('claude-post-tool-use.json', undefined)
      for (const order of [
        [tool, stop],
        [stop, tool]
      ]) {
        await rm(ledgerDir(), { recursive: true, force: true })
        await mkdir(ledgerDir(), { recursive: true })
        await transact(ledgerDir(), ({ append }) => append(route))
        for (const event of order) await captureHostEvent('claude-code', event, { now: NOW })
        const { runs } = await ledger()
        expect(runs).toHaveLength(1)
        expect(runs[0]).toMatchObject({
          taskKind: 'multi-file-feature',
          outcome: 'success',
          tokens: { output: 850 },
          durationMs: 201_500,
          countedDurationMs: 201_500,
          candidate: { model: 'claude-sonnet-5-5' }
        })
        expect(runs[0].cost).not.toBeNull()
      }
    })

    it('reads a tool result that says the agent failed as an execution failure when the agent gave no verdict, and not otherwise', async () => {
      const route = await issue()
      const failed = await payload('claude-post-tool-use.json', undefined, { tool_response: { status: 'failed', agentId: 'a1b2c3', totalDurationMs: 5000 } })
      await captureHostEvent('claude-code', failed, { now: NOW })
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', await claudeTranscript(), { last_assistant_message: 'It broke.' }, route.id), { now: NOW })
      expect((await ledger()).runs[0]).toMatchObject({ outcome: 'execution-failed', effectiveOutcome: 'execution-failed' })
    })

    it('reads a killed or cancelled tool result as censored, not as a failure', async () => {
      const route = await issue()
      await captureHostEvent('claude-code', await payload('claude-post-tool-use.json', undefined, { tool_response: { status: 'killed', agentId: 'a1b2c3' } }), { now: NOW })
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { last_assistant_message: 'Stopped.' }, route.id), { now: NOW })
      expect((await ledger()).runs[0]).toMatchObject({ outcome: 'cancelled', censored: true })
    })

    it('ignores a background launch: the stop carries the result', async () => {
      const result = await captureHostEvent('claude-code', await payload('claude-post-tool-use.json', undefined, { tool_response: { status: 'async_launched', agentId: 'a1b2c3' } }), { now: NOW })
      expect(result).toEqual({ status: 'ignored', reason: 'a background launch: the agent stop carries the result' })
      expect((await ledger()).runs).toHaveLength(0)
    })

    it('records the usage as unknown, and still keeps the run, when the transcript cannot be read', async () => {
      const route = await issue()
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', join(transcripts, 'missing.jsonl'), {}, route.id), { now: NOW })
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({ tokens: null, cost: null, durationMs: null, metering: 'unknown', outcome: 'success', taskKind: 'multi-file-feature' })
      // The model is the configured one, the family the tier names (#1516): the transcript is the only place the observed version would come from.
      expect(run.candidate).toEqual({ model: 'sonnet', effort: 'xhigh' })
      expect(run.evidenceRefs).toContain(VERSION_UNKNOWN_REF)
    })

    it('does not follow a transcript path that is a link', async () => {
      const route = await issue()
      const real = await claudeTranscript()
      const link = join(transcripts, 'link.jsonl')
      await symlink(real, link)
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', link, {}, route.id), { now: NOW })
      expect((await ledger()).runs[0].tokens).toBeNull()
    })

    it('never counts a delegate that did not say what it did as a success, and censors it', async () => {
      const route = await issue()
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', await claudeTranscript(), { last_assistant_message: 'All done, I think.' }, route.id), { now: NOW })
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({ outcome: 'outcome-unknown', censored: true, effectiveOutcome: 'outcome-unknown' })
      expect(run.evidenceRefs).toContain('no-sf-delegation-line')
    })

    it.each([
      ['names no check', 'checks=none'],
      ['names only a self-review', 'checks=self-review'],
      ['writes its checks in free text, as the real delegates did before the prompt listed the codes', 'checks=cat-read-back-of-hello.txt']
    ])('does not trust a pass that %s: it is unknown', async (_, checks) => {
      const route = await issue()
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { last_assistant_message: `SF-DELEGATION: pass route=${route.id} ${checks}` }, route.id), {
        now: NOW
      })
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({ outcome: 'outcome-unknown', censored: true })
      expect(run.evidenceRefs).toContain('pass-without-check')
    })

    // #1524, AC-4: the outcome of a delegation blocked by a shared blocker is not a failure, when the claim can be checked
    describe('a failure a delegate says a shared blocker caused', () => {
      const filed = (extra: object = {}) => recordSharedBlocker(ledgerDir(), { ticket: 1541, pullRequest: 12, verdict: 'shared', delivers: [1035], at: NOW().toISOString(), ...extra })
      const stop = async (verdict: string, blocker: string, extra: Partial<Parameters<typeof buildRouteRecord>[0]> = {}) => {
        const route = await issue(extra)
        const message = `Blocked.\nSF-DELEGATION: ${verdict} route=${route.id} checks=type-check ${blocker}`
        await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { last_assistant_message: message }, route.id), { now: NOW })
        return (await ledger()).runs[0]
      }

      it('is censored, never a failure, when this clone filed that ticket for a pull request of the delegation', async () => {
        await filed()
        const run = await stop('fail', 'blocker=1541')
        expect(run).toMatchObject({ outcome: 'outcome-unknown', effectiveOutcome: 'outcome-unknown', censored: true, decisive: false })
        expect(run.evidenceRefs).toContain('shared-blocker:1541')
      })

      it.each([
        ['the ticket was never filed', {}, 'blocker=1542', 'not-filed'],
        ['the filing was for another ticket', { delivers: [999] }, 'blocker=1541', 'other-delivery'],
        ['the pull request has advisories of its own', { verdict: 'split' }, 'blocker=1541', 'own-advisories'],
        ['the filing is older than the route', { at: '2026-10-19T08:00:00.000Z' }, 'blocker=1541', 'before-route']
      ])('stays a failure when %s, and keeps the reason', async (_what, extra, claim, fault) => {
        await filed(extra)
        const run = await stop('fail', claim)
        expect(run).toMatchObject({ outcome: 'validation-failed', censored: false })
        expect(run.evidenceRefs).toContain(`shared-blocker-unverified:${claim.split('=')[1]}:${fault}`)
      })

      it('stays a failure without a route that says which ticket the delegation serves', async () => {
        await filed()
        await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { last_assistant_message: 'SF-DELEGATION: fail checks=none blocker=1541' }), { now: NOW })
        const [run] = (await ledger()).runs
        expect(run).toMatchObject({ outcome: 'validation-failed', censored: true })
        expect(run.evidenceRefs).toContain('shared-blocker-unverified:1541:no-delegation-ticket')
      })

      // #1579: a blocker is filed under the key of its ticket where tickets are keys
      it('is censored too when the two tickets are keys', async () => {
        await filed({ ticket: 'PROJ-1541', delivers: ['PROJ-1035'] })
        const run = await stop('fail', 'blocker=PROJ-1541', { ticket: 'PROJ-1035' })
        expect(run).toMatchObject({ ticket: 'PROJ-1035', outcome: 'outcome-unknown', censored: true })
        expect(run.evidenceRefs).toContain('shared-blocker:PROJ-1541')
      })

      it('stays a failure when the claim names the number of a key', async () => {
        await filed({ ticket: 'PROJ-1541', delivers: ['PROJ-1035'] })
        const run = await stop('fail', 'blocker=1541', { ticket: 'PROJ-1035' })
        expect(run).toMatchObject({ ticket: 'PROJ-1035', outcome: 'validation-failed', censored: false })
        expect(run.evidenceRefs).toContain('shared-blocker-unverified:1541:not-filed')
      })

      it('leaves a pass as it is, claim or not', async () => {
        await filed()
        const run = await stop('pass', 'blocker=1541')
        expect(run).toMatchObject({ outcome: 'success', censored: false })
        expect(run.evidenceRefs.some((ref) => ref.startsWith('shared-blocker'))).toBe(false)
      })

      it('counts as a failure again once the session says the delegate has to be reworked', async () => {
        await filed()
        await stop('fail', 'blocker=1541')
        await transact(ledgerDir(), ({ append }) => append(buildSignalRecord({ target: { ticket: 1035, taskKind: null }, signal: 'rework', at: '2026-10-20T09:00:00.000Z' })))
        expect((await ledger()).runs[0]).toMatchObject({ effectiveOutcome: 'validation-failed', censored: false })
      })
    })

    it('records a declared failure as a failed validation', async () => {
      const route = await issue()
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { last_assistant_message: `SF-DELEGATION: fail route=${route.id} checks=type-check` }, route.id), {
        now: NOW
      })
      expect((await ledger()).runs[0]).toMatchObject({ outcome: 'validation-failed', censored: false })
    })

    it('prices from the project declaration when the catalogue does not know the model', async () => {
      await manifest({ version: 4, agents: ['claude-code'], routing: { adjust: { prices: { 'claude-sonnet-5-5': { input: '1', output: '1' } } } } })
      const route = await issue()
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', await claudeTranscript(), {}, route.id), { now: NOW })
      // 10 input + 850 output at $1 per million, 2200 cache reads at a tenth and 1200 cache writes at 1.25 times the declared input
      expect((await ledger()).runs[0].cost).toEqual({ amount: '0.00258000', currency: 'USD' })
    })

    it('prices a model with a long-prompt rate call by call from the transcript, and a model that cannot be priced without the calls stays unpriced', async () => {
      const route = await issue({ tier: 'edit' })
      const path = join(transcripts, 'haiku.jsonl')
      const call = (id: string, input: number, output: number) =>
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-10-20T08:00:01.000Z',
          message: { id, model: 'claude-haiku-5-5', usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
        })
      await writeFile(path, `${call('m1', 1_000, 500)}\n${call('m2', 150_000, 500)}\n`)
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', path, { agent_type: 'sf-edit' }, route.id), { now: NOW })
      expect((await ledger()).runs[0]).toMatchObject({ cost: { amount: '0.07660000', currency: 'USD' }, metering: 'partial' })
    })
  })

  // FR-AEX-017: a run is about the version the host says answered, as an Anthropic id; without one it is counted in no window
  describe('the version a run ran (#1517)', () => {
    const ALIAS_TIERS = { version: 4, agents: ['claude-code'], routing: { tiers: { build: { 'claude-code': { model: 'sonnet', effort: 'xhigh' } } } } }
    /** A project that pins the version of its build tier on purpose (#1516, AC-4): the shipped grid names the family. */
    const PINNED_BUILD = { version: 4, agents: ['claude-code'], routing: { tiers: { build: { 'claude-code': { model: 'claude-sonnet-5-5', effort: 'xhigh' } } } } }
    /** The transcript of the fixture, as another model answered it; `null`: a host that wrote no model at all. */
    const transcriptOf = async (model: string | null) => {
      const path = join(transcripts, 'versioned.jsonl')
      const text = await fixture('claude-subagent.jsonl')
      await writeFile(path, model === null ? text.replaceAll('"model":"claude-sonnet-5-5",', '') : text.replaceAll('claude-sonnet-5-5', model))
      return path
    }
    const capture = async (model: string | null, extra: Record<string, unknown> = {}) => {
      const route = await issue()
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', await transcriptOf(model), extra, route.id), { now: NOW })
      return (await ledger()).runs[0]
    }
    const toolResult = async (resolvedModel: string) =>
      payload('claude-post-tool-use.json', undefined, { tool_response: { status: 'completed', agentId: 'a1b2c3', totalDurationMs: 201500, resolvedModel } })

    it('stores the version the host reports, a tier that names its family or a version alike', async () => {
      const pinned = await capture('claude-sonnet-5-6')
      expect(pinned.candidate).toEqual({ model: 'claude-sonnet-5-6', effort: 'xhigh' })
      expect(pinned.evidenceRefs).not.toContain(VERSION_UNKNOWN_REF)
      expect(reportsNoVersion(pinned)).toBe(false)

      await rm(ledgerDir(), { recursive: true, force: true })
      await mkdir(ledgerDir(), { recursive: true })
      await manifest(ALIAS_TIERS)
      const alias = await capture('claude-sonnet-5-6')
      expect(alias.candidate).toEqual({ model: 'claude-sonnet-5-6', effort: 'xhigh' })
      expect(reportsNoVersion(alias)).toBe(false)
    })

    it.each([
      ['a global cross-region profile', 'global.anthropic.claude-sonnet-5-6-v1:0', 'claude-sonnet-5-6'],
      ['a regional profile with a dated snapshot', 'us.anthropic.claude-sonnet-5-6-20261201-v1:0', 'claude-sonnet-5-6-20261201'],
      ['a Vertex id', 'claude-sonnet-5-6@20261201', 'claude-sonnet-5-6-20261201']
    ])('stores %s as the Anthropic id it names', async (_, reported, stored) => {
      const run = await capture(reported)
      expect(run.candidate.model).toBe(stored)
      expect(run.evidenceRefs).not.toContain(VERSION_UNKNOWN_REF)
    })

    it('marks a run whose host named no version of a tier that names its family: it keeps the alias and counts in no window', async () => {
      await manifest(ALIAS_TIERS)
      const run = await capture(null)
      expect(run.candidate).toEqual({ model: 'sonnet', effort: 'xhigh' })
      expect(run.evidenceRefs).toContain(VERSION_UNKNOWN_REF)
      expect(reportsNoVersion(run)).toBe(true)
      // The mark is an evidence ref like any other: the run is the line it always was, only its list carries one more word
      expect(run).toMatchObject({ taskKind: 'multi-file-feature', outcome: 'success', censored: false, decisive: true })
    })

    it('marks a run whose host reported an ARN: no version can be read from it', async () => {
      await manifest(ALIAS_TIERS)
      const arn = await capture('arn:aws:bedrock:us-east-1:123456789012:inference-profile/abcdef123')
      expect(arn.candidate.model).toBe('sonnet')
      expect(arn.evidenceRefs).toContain(VERSION_UNKNOWN_REF)
    })

    it('keeps the pinned id of a tier that pins one and whose host reported an ARN, next to the mark: it is that version no longer', async () => {
      await manifest(PINNED_BUILD)
      const run = await capture('arn:aws:bedrock:us-east-1:123456789012:inference-profile/abcdef123')
      expect(run.candidate.model).toBe('claude-sonnet-5-5')
      expect(run.evidenceRefs).toContain(VERSION_UNKNOWN_REF)
      expect(reportsNoVersion(run)).toBe(true)
    })

    it('records a placeholder a host puts where no model answered as no version', async () => {
      await manifest(ALIAS_TIERS)
      const run = await capture('<synthetic>')
      expect(run.candidate.model).toBe('sonnet')
      expect(run.evidenceRefs).toContain(VERSION_UNKNOWN_REF)
    })

    it('does not mark a run of a tier that pins a version when the host said nothing: it was that version, as it has always been taken', async () => {
      await manifest(PINNED_BUILD)
      const run = await capture(null)
      expect(run.candidate).toEqual({ model: 'claude-sonnet-5-5', effort: 'xhigh' })
      expect(run.evidenceRefs).not.toContain(VERSION_UNKNOWN_REF)
      expect(reportsNoVersion(run)).toBe(false)
    })

    it('stores the Anthropic id a tier that pins a cloud id stands for when the host said nothing: the same key its statistics are read under', async () => {
      await manifest({ version: 4, agents: ['claude-code'], routing: { tiers: { build: { 'claude-code': { model: 'us.anthropic.claude-sonnet-5-5-v1:0', effort: 'xhigh' } } } } })
      const run = await capture(null)
      expect(run.candidate).toEqual({ model: 'claude-sonnet-5-5', effort: 'xhigh' })
      expect(reportsNoVersion(run)).toBe(false)
    })

    it('marks a run whose transcript cannot be read and whose tier names its family, and never one of a tier that pins a version', async () => {
      await manifest(ALIAS_TIERS)
      const route = await issue()
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', join(transcripts, 'missing.jsonl'), {}, route.id), { now: NOW })
      expect((await ledger()).runs[0]).toMatchObject({ candidate: { model: 'sonnet' }, tokens: null })
      expect((await ledger()).runs[0].evidenceRefs).toContain(VERSION_UNKNOWN_REF)
    })

    describe.each([
      ['the tool result first', (stop: unknown, tool: unknown) => [tool, stop]],
      ['the stop first', (stop: unknown, tool: unknown) => [stop, tool]]
    ])('the model the tool result resolved, with %s', (_, order) => {
      it('gives a run its version when its stop reported none, whichever event arrives first', async () => {
        await manifest(ALIAS_TIERS)
        const route = await issue()
        const stop = await payload('claude-subagent-stop.json', await transcriptOf(null), {}, route.id)
        for (const event of order(stop, await toolResult('global.anthropic.claude-sonnet-5-6-v1:0'))) await captureHostEvent('claude-code', event as Record<string, unknown>, { now: NOW })
        const { runs } = await ledger()
        expect(runs).toHaveLength(1)
        expect(runs[0].candidate.model).toBe('claude-sonnet-5-6')
        expect(runs[0].evidenceRefs).not.toContain(VERSION_UNKNOWN_REF)
        expect(reportsNoVersion(runs[0])).toBe(false)
      })

      it('leaves the run without a version when the tool result names none either', async () => {
        await manifest(ALIAS_TIERS)
        const route = await issue()
        const stop = await payload('claude-subagent-stop.json', await transcriptOf(null), {}, route.id)
        for (const event of order(stop, await toolResult('arn:aws:bedrock:us-east-1:123456789012:inference-profile/abcdef123')))
          await captureHostEvent('claude-code', event as Record<string, unknown>, { now: NOW })
        const { runs } = await ledger()
        expect(runs[0].candidate.model).toBe('sonnet')
        expect(reportsNoVersion(runs[0])).toBe(true)
      })

      it('does not overrule the version the stop itself reported', async () => {
        const route = await issue()
        const stop = await payload('claude-subagent-stop.json', await transcriptOf('claude-sonnet-5-5'), {}, route.id)
        for (const event of order(stop, await toolResult('claude-sonnet-5-6'))) await captureHostEvent('claude-code', event as Record<string, unknown>, { now: NOW })
        expect((await ledger()).runs[0].candidate.model).toBe('claude-sonnet-5-5')
      })
    })

    it('appends, and rewrites nothing: the lines already in the ledger are the lines they were, and a run with no version has the keys of any other', async () => {
      const file = join(ledgerDir(), 'delegations.jsonl')
      const first = await capture('claude-sonnet-5-5')
      const before = await readFile(file, 'utf8')
      await manifest(ALIAS_TIERS)
      const route = await issue()
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', await transcriptOf(null), { agent_id: 'second' }, route.id), { now: NOW })
      const after = await readFile(file, 'utf8')
      expect(after.startsWith(before)).toBe(true)
      const lines = after
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      const runs = lines.filter((line) => line.type === 'run')
      expect(runs).toHaveLength(2)
      expect(Object.keys(runs[1]).sort()).toEqual(Object.keys(runs[0]).sort())
      expect(first.id).toBe(runs[0].id)
    })
  })

  describe('an agent that is resumed (Examine finding 1)', () => {
    it('records every stop of the agent as a run of its own, from the real payloads of the host', async () => {
      const route = await issue({ id: 'aaaaaaaaaaaaaaaaaaaa', tier: 'edit', taskKind: 'scoped-edit' })
      const transcript = join(transcripts, 'agent.jsonl')
      const lines = (await fixture('claude-subagent-transcript.jsonl', LIVE)).trim().split('\n')
      // The first stop saw the first eight lines; the host wrote five more when it resumed the agent.
      await writeFile(transcript, `${lines.slice(0, 8).join('\n')}\n`)
      const first = await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', transcript, {}, route.id, LIVE), { now: NOW })
      expect(first.status).toBe('appended')
      await appendFile(transcript, `${lines.slice(8).join('\n')}\n`)
      const second = await captureHostEvent('claude-code', await payload('claude-subagent-stop-resumed.json', transcript, {}, route.id, LIVE), { now: () => new Date('2026-10-20T08:30:00.000Z') })
      expect(second.status).toBe('appended')
      const { runs } = await ledger()
      expect(runs).toHaveLength(2)
      const [early, last] = runs
      expect(last.continues).toBe(early.id)
      expect(early.segment?.to).toBe(last.segment?.from)
      expect(early.agentId).toBe(last.agentId)
      expect(early).toMatchObject({ tier: 'edit', superseded: true, censored: true })
      // Together the two stops are the whole transcript: what the second counted is only what the host wrote after the first.
      const whole = summarizeClaudeLines(lines)
      const parts = [early, last].reduce((sum, run) => sum + run.tokens!.output, 0)
      expect(parts).toBe(whole.tokens!.output)
      expect(last).toMatchObject({ superseded: false, chainSegments: 2 })
      expect(last.countedDurationMs).toBe(early.durationMs! + last.durationMs!)
      // The model of the real run was the cheap one, so it is priced as such, per call.
      expect(last.candidate.model).toBe('claude-haiku-5-5')
      expect(last.countedCost).not.toBeNull()
    })

    it('counts a stop seen twice once: the transcript has nothing the agent last segment did not already count', async () => {
      const route = await issue()
      const stop = await payload('claude-subagent-stop.json', await claudeTranscript(), {}, route.id)
      expect((await captureHostEvent('claude-code', stop, { now: NOW })).status).toBe('appended')
      expect((await captureHostEvent('claude-code', stop, { now: NOW })).status).toBe('replayed')
      expect((await ledger()).runs).toHaveLength(1)
    })
  })

  describe('real payloads of the hosts (Examine finding 30)', () => {
    it('captures the real Claude Code SubagentStop and PostToolUse: the tool result joins the stop by the agent id', async () => {
      const route = await issue({ id: 'aaaaaaaaaaaaaaaaaaaa', tier: 'edit', taskKind: 'scoped-edit' })
      const transcript = join(transcripts, 'agent.jsonl')
      const lines = (await fixture('claude-subagent-transcript.jsonl', LIVE)).trim().split('\n')
      await writeFile(transcript, `${lines.slice(0, 8).join('\n')}\n`)
      const stop = await payload('claude-subagent-stop.json', transcript, { last_assistant_message: 'Done.\nSF-DELEGATION: pass route=aaaaaaaaaaaaaaaaaaaa checks=automated-tests' }, route.id, LIVE)
      const tool = await payload('claude-post-tool-use.json', undefined, {}, undefined, LIVE)
      expect(stop.agent_id).toBe(tool.tool_response.agentId)
      await captureHostEvent('claude-code', stop, { now: NOW })
      await captureHostEvent('claude-code', tool, { now: NOW })
      const { runs } = await ledger()
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({ tier: 'edit', taskKind: 'scoped-edit', outcome: 'success', durationMs: 7_806, candidate: { model: 'claude-haiku-5-5', effort: 'high' } })
    })

    it('records the real delegate line as unknown: it wrote its checks in free text, which is why the prompt lists the codes', async () => {
      const route = await issue({ id: 'aaaaaaaaaaaaaaaaaaaa', tier: 'edit', taskKind: 'scoped-edit' })
      await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, {}, route.id, LIVE), { now: NOW })
      expect((await ledger()).runs[0]).toMatchObject({ outcome: 'outcome-unknown', censored: true })
    })

    it('captures the real Codex SubagentStop: agent type, agent id and rollout fields are the ones the capture reads', async () => {
      const route = await issue({ id: 'aaaaaaaaaaaaaaaaaaaa', provider: 'codex', tier: 'edit', taskKind: 'scoped-edit' })
      const rollout = join(transcripts, 'rollout.jsonl')
      await copyFile(join(LIVE, 'codex-subagent-rollout.jsonl'), rollout)
      const stop = await payload(
        'codex-subagent-stop.json',
        rollout,
        { last_assistant_message: 'Created hello.txt.\nSF-DELEGATION: pass route=aaaaaaaaaaaaaaaaaaaa checks=automated-tests' },
        route.id,
        LIVE
      )
      expect(stop).toMatchObject({ hook_event_name: 'SubagentStop', agent_type: 'sf-edit', model: 'gpt-6.1-sol' })
      await captureHostEvent('codex', stop, { now: NOW })
      expect((await ledger()).runs[0]).toMatchObject({
        host: 'codex',
        provider: 'codex',
        tier: 'edit',
        taskKind: 'scoped-edit',
        agentId: agentToken('01a15f3c-94fb-7981-94c0-8583d7bca7f6'),
        candidate: { model: 'gpt-6.1-sol' },
        tokens: { input: 32_709, output: 135, cacheRead: 32_256, cacheWrite: 0 },
        cost: null,
        outcome: 'success'
      })
    })
  })

  describe('evidence that must not be lost', () => {
    it('keeps the run, against the shipped grid and marked, when the manifest routing cannot be read', async () => {
      const route = await issue()
      await manifest({ version: 4, agents: ['claude-code'], routing: { kinds: { tests: { tier: 'nowhere' } } } })
      const result = await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', await claudeTranscript(), {}, route.id), { now: NOW })
      expect(result.status).toBe('appended')
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({ tier: 'build', taskKind: 'multi-file-feature', outcome: 'success', cost: { amount: '0.01174000' } })
      expect(run.evidenceRefs).toContain('routing-unreadable')
      await writeFile(join(root, '.saasfoundry.json'), '{ nope')
      expect((await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { agent_id: 'second' }), { now: NOW })).status).toBe('appended')
    })

    it('hashes every agent id instead of recording it, whatever it looks like', async () => {
      for (const odd of ['/Users/me/.claude/projects/p/api_key=abcdefabcdef\nnext', 'token:abc', 'a1b2c3']) {
        await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { agent_id: odd }), { now: NOW })
      }
      const { runs } = await ledger()
      expect(runs).toHaveLength(3)
      for (const run of runs) {
        expect(run.agentId).toMatch(/^[0-9a-f]{16}$/)
        expect(run.eventKey).toMatch(/^claude-code:[0-9a-f]{16}:|^claude-code:/)
        expect(run.evidenceRefs[0]).toMatch(/^agent:[0-9a-f]{16}$/)
        expect(JSON.stringify(run)).not.toMatch(/api_key|token:abc|a1b2c3|Users/)
      }
    })
  })

  describe('Codex', () => {
    const rollout = async () => {
      const path = join(transcripts, 'rollout.jsonl')
      await copyFile(join(FIXTURES, 'codex-rollout.jsonl'), path)
      return path
    }

    it('records a run with its usage when the rollout is parsable, unpriced until the project declares a rate', async () => {
      const route = await issue({ provider: 'codex', taskKind: 'tests', ticket: 1035 })
      await captureHostEvent('codex', await payload('codex-subagent-stop.json', await rollout(), {}, route.id), { now: NOW })
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({
        host: 'codex',
        provider: 'codex',
        tier: 'build',
        taskKind: 'tests',
        candidate: { model: 'gpt-6.1-sol', effort: 'medium' },
        tokens: { input: 5000, output: 1500, cacheRead: 15000, cacheWrite: 0 },
        durationMs: 91_000,
        cost: null,
        metering: 'complete',
        outcome: 'success'
      })
    })

    it('prices the run once the project declares the rate', async () => {
      await manifest({ version: 4, agents: ['codex'], routing: { adjust: { prices: { 'gpt-6.1-sol': { input: '0.30', output: '1.20', cacheRead: '0.03' } } } } })
      const route = await issue({ provider: 'codex', taskKind: 'tests' })
      await captureHostEvent('codex', await payload('codex-subagent-stop.json', await rollout(), {}, route.id), { now: NOW })
      // 5000 x 0.30 + 1500 x 1.20 + 15000 x 0.03 per million
      expect((await ledger()).runs[0].cost).toEqual({ amount: '0.00375000', currency: 'USD' })
    })

    it('keeps the run with unknown usage when there is no parsable rollout', async () => {
      const route = await issue({ provider: 'codex', taskKind: 'tests' })
      await captureHostEvent('codex', await payload('codex-subagent-stop.json', join(transcripts, 'missing.jsonl'), {}, route.id), { now: NOW })
      expect((await ledger()).runs[0]).toMatchObject({ tokens: null, metering: 'unknown', outcome: 'success' })
    })

    it('bills a resumed agent for the turns written after its previous stop', async () => {
      const route = await issue({ provider: 'codex', taskKind: 'tests' })
      const path = join(transcripts, 'rollout.jsonl')
      const lines = (await fixture('codex-rollout.jsonl')).trim().split('\n')
      // The first stop saw the report after the first turn; the second turn came when the agent was resumed.
      await writeFile(path, `${lines.slice(0, 3).join('\n')}\n`)
      await captureHostEvent('codex', await payload('codex-subagent-stop.json', path, {}, route.id), { now: NOW })
      await appendFile(path, `${lines.slice(3).join('\n')}\n`)
      await captureHostEvent('codex', await payload('codex-subagent-stop.json', path, {}, route.id), { now: () => new Date('2026-10-20T08:30:00.000Z') })
      const { runs } = await ledger()
      expect(runs.map((run) => run.tokens)).toEqual([
        { input: 2000, output: 600, cacheRead: 6000, cacheWrite: 0 },
        { input: 3000, output: 900, cacheRead: 9000, cacheWrite: 0 }
      ])
    })
  })

  // A delegate that ends without its closing line is asked for it once, while it is still running (#1105).
  describe('a delegate that ended without its line (#1105)', () => {
    const decisionOf = (result: unknown) => (result as { decision?: HookDecision }).decision
    /** A transcript fixture whose brief names `route`, written where the payload points. */
    const briefed = async (name: string, route: string, file = 'agent.jsonl') => {
      const path = join(transcripts, file)
      await writeFile(path, (await fixture(name)).replaceAll('__ROUTE__', route))
      return path
    }

    it('blocks the stop once, records it with the question it asked, and reads nothing as a verdict', async () => {
      const result = await captureHostEvent('claude-code', await payload('claude-subagent-stop-no-line.json', await claudeTranscript()), { now: NOW })
      expect(result.status).toBe('appended')
      expect(decisionOf(result)).toEqual({ decision: 'block', reason: expect.stringContaining('has no SF-DELEGATION line') })
      const reason = decisionOf(result)!.reason
      expect(reason).toContain('Do not redo any work')
      expect(reason).toContain('SF-DELEGATION: <pass|fail> route=')
      for (const code of CHECKS) expect(reason).toContain(code)
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({ outcome: 'outcome-unknown', censored: true, route: null })
      expect(run.evidenceRefs).toEqual(expect.arrayContaining(['no-sf-delegation-line', ASKED_FOR_LINE_REF]))
    })

    it('gives the exact line to write when the brief names the route of this delegation, and uses it for the suggestion only', async () => {
      const route = await issue()
      const result = await captureHostEvent('claude-code', await payload('claude-subagent-stop-no-line.json', await briefed('claude-subagent-brief.jsonl', route.id)), { now: NOW })
      expect(decisionOf(result)!.reason).toContain(`SF-DELEGATION: <pass|fail> route=${route.id} checks=<codes>`)
      // The run is attributed from the line the delegate writes, not from what the brief said.
      expect((await ledger()).runs[0]).toMatchObject({ route: null, taskKind: null, ticket: null })
    })

    it('does not suggest an id the brief only printed in a tool result, or one this agent could not use', async () => {
      const other = await issue({ tier: 'fix' })
      const wrongTier = await captureHostEvent('claude-code', await payload('claude-subagent-stop-no-line.json', await briefed('claude-subagent-brief.jsonl', other.id)), { now: NOW })
      expect(decisionOf(wrongTier)!.reason).toContain('route=<the id from your brief, if it gave one>')
      expect(decisionOf(wrongTier)!.reason).not.toContain(other.id)
      // `eeee...` is printed by a tool result of the brief fixture: it is not a brief
      const unknown = await captureHostEvent(
        'claude-code',
        await payload('claude-subagent-stop-no-line.json', await briefed('claude-subagent-brief.jsonl', 'f'.repeat(20), 'unknown.jsonl'), { agent_id: 'other' }),
        { now: NOW }
      )
      expect(decisionOf(unknown)!.reason).toContain('route=<the id from your brief, if it gave one>')
    })

    it('says where to find the id when the brief gave none', async () => {
      const result = await captureHostEvent('claude-code', await payload('claude-subagent-stop-no-line.json', undefined), { now: NOW })
      expect(decisionOf(result)!.reason).toContain('route=<the id from your brief, if it gave one>')
    })

    it('asks a Codex delegate the same way, with the id from the user message of its rollout', async () => {
      const route = await issue({ provider: 'codex' })
      const rollout = await briefed('codex-rollout-brief.jsonl', route.id, 'rollout.jsonl')
      const result = await captureHostEvent('codex', await payload('codex-subagent-stop-no-line.json', rollout), { now: NOW })
      expect(decisionOf(result)).toEqual({ decision: 'block', reason: expect.stringContaining(`route=${route.id} checks=<codes>`) })
      expect((await ledger()).runs[0]).toMatchObject({ host: 'codex', provider: 'codex', outcome: 'outcome-unknown' })
      expect((await ledger()).runs[0].evidenceRefs).toContain(ASKED_FOR_LINE_REF)
    })

    describe('never blocks', () => {
      it('a delegate that wrote its line, whatever it says', async () => {
        const route = await issue()
        const result = await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', await claudeTranscript(), {}, route.id), { now: NOW })
        expect(result.status).toBe('appended')
        expect(decisionOf(result)).toBeUndefined()
        expect((await ledger()).runs[0].evidenceRefs).not.toContain(ASKED_FOR_LINE_REF)
      })

      it('a pass that names no check: the line is there, the check is not, and asking again would not change that', async () => {
        const route = await issue()
        const message = `SF-DELEGATION: pass route=${route.id} checks=self-review`
        const result = await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, { last_assistant_message: message }, route.id), { now: NOW })
        expect(decisionOf(result)).toBeUndefined()
        expect((await ledger()).runs[0].evidenceRefs).toEqual(expect.arrayContaining(['pass-without-check']))
      })

      it('the result of the delegation tool, which is not the stop of an agent', async () => {
        const result = await captureHostEvent('claude-code', await payload('claude-post-tool-use.json', undefined), { now: NOW })
        expect(result.status).toBe('detail')
        expect(decisionOf(result)).toBeUndefined()
      })

      it.each<[string, Record<string, unknown>]>([
        ['an agent that is not a routed sf-<tier> agent', { agent_type: 'Explore' }],
        ['a tier the project never declared for the host', { agent_type: 'sf-nowhere' }]
      ])('%s', async (_, extra) => {
        const result = await captureHostEvent('claude-code', await payload('claude-subagent-stop-no-line.json', undefined, extra), { now: NOW })
        expect(result.status).toBe('ignored')
        expect(decisionOf(result)).toBeUndefined()
      })

      it('a stop the host says it is already continuing because of a stop hook, which is still recorded', async () => {
        const result = await captureHostEvent('claude-code', await payload('claude-subagent-stop-hook-active.json', await claudeTranscript()), { now: NOW })
        expect(result.status).toBe('appended')
        expect(decisionOf(result)).toBeUndefined()
        expect((await ledger()).runs[0].evidenceRefs).toEqual(expect.arrayContaining(['no-sf-delegation-line']))
        expect((await ledger()).runs[0].evidenceRefs).not.toContain(ASKED_FOR_LINE_REF)
      })

      it.each([
        ['an empty message', ''],
        ['a message that is only white space', ' \n '],
        ['no message at all', undefined]
      ])('an agent that ended with %s: it did not get to answer', async (_, message) => {
        const result = await captureHostEvent('claude-code', await payload('claude-subagent-stop-no-line.json', undefined, { last_assistant_message: message }), { now: NOW })
        expect(result.status).toBe('appended')
        expect(decisionOf(result)).toBeUndefined()
      })

      it('twice, even when the host does not say it is continuing: the earlier segment of the agent carries the question', async () => {
        const path = join(transcripts, 'agent.jsonl')
        const lines = (await fixture('claude-subagent.jsonl')).trim().split('\n')
        await writeFile(path, `${lines.slice(0, 6).join('\n')}\n`)
        const first = await captureHostEvent('claude-code', await payload('claude-subagent-stop-no-line.json', path), { now: NOW })
        expect(decisionOf(first)).toBeDefined()
        await appendFile(path, `${lines.slice(6).join('\n')}\n`)
        // the flag is false on purpose: a host that forgot to set it must not make the question loop
        const second = await captureHostEvent('claude-code', await payload('claude-subagent-stop-no-line.json', path, { stop_hook_active: false }), { now: () => new Date(NOW().getTime() + 60_000) })
        expect(second.status).toBe('appended')
        expect(decisionOf(second)).toBeUndefined()
        const { runs } = await ledger()
        expect(runs[0].evidenceRefs).toContain(ASKED_FOR_LINE_REF)
        expect(runs[1].evidenceRefs).not.toContain(ASKED_FOR_LINE_REF)
      })

      it('the same stop seen again once it was asked', async () => {
        const stop = await payload('claude-subagent-stop-no-line.json', await claudeTranscript())
        expect(decisionOf(await captureHostEvent('claude-code', stop, { now: NOW }))).toBeDefined()
        const again = await captureHostEvent('claude-code', stop, { now: NOW })
        expect(again.status).toBe('replayed')
        expect(decisionOf(again)).toBeUndefined()
      })
    })

    it('asks on the replay of a stop that another hook recorded without asking (a copy of the first release command, edited by hand)', async () => {
      const transcript = await claudeTranscript()
      // The other hook never asks: its stop reads as one the host was already continuing
      await captureHostEvent('claude-code', await payload('claude-subagent-stop-hook-active.json', transcript), { now: NOW })
      const asked = await captureHostEvent('claude-code', await payload('claude-subagent-stop-no-line.json', transcript), { now: NOW })
      expect(asked.status).toBe('replayed')
      expect(decisionOf(asked)).toEqual({ decision: 'block', reason: expect.stringContaining('has no SF-DELEGATION line') })
      expect((await ledger()).runs).toHaveLength(1)
    })

    it('folds a stop that was asked and the stop that answered into one delegation: the verdict and route of the answer, the cost of both', async () => {
      const route = await issue()
      const path = join(transcripts, 'agent.jsonl')
      const lines = (await fixture('claude-subagent.jsonl')).trim().split('\n')
      await writeFile(path, `${lines.slice(0, 6).join('\n')}\n`)
      const first = await captureHostEvent('claude-code', await payload('claude-subagent-stop-no-line.json', path), { now: NOW })
      expect(decisionOf(first)).toBeDefined()
      await appendFile(path, `${lines.slice(6).join('\n')}\n`)
      const answer = await payload(
        'claude-subagent-stop.json',
        path,
        { stop_hook_active: true, last_assistant_message: `SF-DELEGATION: pass route=${route.id} checks=type-check,automated-tests` },
        route.id
      )
      const second = await captureHostEvent('claude-code', answer, { now: () => new Date(NOW().getTime() + 60_000) })
      expect(second.status).toBe('appended')
      const { runs } = await ledger()
      expect(runs).toHaveLength(2)
      const [early, last] = runs
      expect(last.continues).toBe(early.id)
      expect(early).toMatchObject({ superseded: true, censored: true, route: null })
      expect(last).toMatchObject({
        superseded: false,
        chainSegments: 2,
        outcome: 'success',
        effectiveOutcome: 'success',
        route: route.id,
        ticket: 1035,
        taskKind: 'multi-file-feature',
        censored: false,
        decisive: true
      })
      // The segments are the whole transcript, and the delegation costs what both of them did
      expect(early.cost).not.toBeNull()
      expect(last.cost).not.toBeNull()
      expect(Number(last.countedCost!.amount)).toBeCloseTo(Number(early.cost!.amount) + Number(last.cost!.amount), 8)
      expect(last.countedDurationMs).toBe(early.durationMs! + last.durationMs!)
    })

    describe('the route ids a brief gives', () => {
      const claude = (content: unknown, type = 'user') => JSON.stringify({ type, message: { role: type === 'user' ? 'user' : 'assistant', content } })
      const a = 'a'.repeat(20)
      const b = 'b'.repeat(20)

      it('reads the user prompts of a Claude Code transcript, as text or as blocks, and skips tool results and the assistant', () => {
        expect(
          routesInBrief([
            claude(`brief route=${a}`),
            claude([{ type: 'tool_result', tool_use_id: 't', content: `route=${b}` }]),
            claude([{ type: 'text', text: `hand-back route=${b}` }]),
            claude(`I will use route=${'c'.repeat(20)}`, 'assistant'),
            'not json route=dddddddddddddddddddd'
          ])
        ).toEqual([a, b])
      })

      it('reads the user messages of a Codex rollout, as a response item and as an event, once each', () => {
        const item = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `route=${a}` }] } })
        const event = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: `route=${a} and route=${b}` } })
        const assistant = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `route=${'c'.repeat(20)}` }] } })
        expect(routesInBrief([item, event, assistant])).toEqual([a, b])
      })

      it('takes an id of exactly 20 hexadecimal characters, standing alone', () => {
        expect(routesInBrief([claude(`route=${'a'.repeat(19)} route=${'a'.repeat(21)} xroute=${b} route=${'g'.repeat(20)}`)])).toEqual([])
      })
    })

    it('words the instruction without a route as a pointer to the brief, and with one as the exact line', () => {
      expect(missingLineReason(null)).toContain('route=<the id from your brief, if it gave one> checks=<codes>')
      expect(missingLineReason('0123456789abcdef0123')).toContain('SF-DELEGATION: <pass|fail> route=0123456789abcdef0123 checks=<codes>')
      expect(missingLineReason(null).split('\n')).toHaveLength(3)
      // #1524: the answer of a blocked delegate has to carry the ticket, or its block counts as its failure
      expect(missingLineReason(null)).toContain('add blocker=<ticket> after them only when a shared blocker alone kept you from your check')
    })
  })

  // A delegate that ends a turn while its own background work runs is woken again when that work reports (#1241).
  describe('an interim stop: background work of the delegate still running (#1241)', () => {
    const decisionOf = (result: unknown) => (result as { decision?: HookDecision }).decision
    const at = (minutes: number) => () => new Date(NOW().getTime() + minutes * 60_000)
    /** The transcript of a delegate that started `molten ci run` in the background and armed a monitor on it. */
    const backgroundTranscript = async (route: string, file = 'background.jsonl') => {
      const path = join(transcripts, file)
      await writeFile(path, (await fixture('claude-subagent-background.jsonl')).replaceAll('__ROUTE__', route))
      return path
    }
    const fixRoute = () => issue({ taskKind: 'bug-fix', tier: 'fix', ticket: 1241, complexity: 'bug' })

    it('records no outcome for a fail written while its own job still runs, asks nothing, and the routing reads nothing', async () => {
      const route = await fixRoute()
      const result = await captureHostEvent('claude-code', await payload('claude-subagent-stop-interim.json', await backgroundTranscript(route.id), {}, route.id), { now: NOW })
      expect(result.status).toBe('appended')
      expect(decisionOf(result)).toBeUndefined()
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({ outcome: 'outcome-unknown', effectiveOutcome: 'outcome-unknown', interim: true, censored: true, decisive: false, checks: [] })
      // The run stays attributed (its cost belongs to the delegation), and the verdict it wrote is kept as a fact only.
      expect(run).toMatchObject({ route: route.id, taskKind: 'bug-fix', ticket: 1241 })
      expect(run.evidenceRefs).toEqual(expect.arrayContaining(['interim-stop', 'background-work-running', 'interim-verdict-fail']))
      expect(run.evidenceRefs).not.toContain('no-sf-delegation-line')
      expect(run.cost).not.toBeNull()
    })

    // #1449: the #1433 agent said pass with its monitor on `molten ci run` still armed, and stayed alive for hours.
    it('flags a pass handed back while a monitor the agent armed still runs, and asks nothing of it', async () => {
      const route = await fixRoute()
      const tasks = [
        { id: 'a1b2c3', type: 'subagent', status: 'running' },
        { id: 'bjob00001', type: 'shell', status: 'completed' },
        { id: 'bmon00001', type: 'monitor', status: 'running' },
        { id: 'bother001', type: 'shell', status: 'running' }
      ]
      const handBack = { background_tasks: tasks, last_assistant_message: `Done, PR is a draft.\n\nSF-DELEGATION: pass route=${route.id} checks=automated-tests` }
      const result = await captureHostEvent('claude-code', await payload('claude-subagent-stop-interim.json', await backgroundTranscript(route.id), handBack, route.id), { now: NOW })
      expect(decisionOf(result)).toBeUndefined()
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({ interim: true, outcome: 'outcome-unknown', effectiveOutcome: 'outcome-unknown', decisive: false, route: route.id })
      expect(run.evidenceRefs).toEqual(expect.arrayContaining([BACKGROUND_WORK_REF, 'interim-verdict-pass']))
      expect(isLeftoverHandBack(run)).toBe(true)
    })

    it('flags no leftover when the jobs the agent started have all ended by its hand-back', async () => {
      const route = await fixRoute()
      const tasks = [
        { id: 'a1b2c3', type: 'subagent', status: 'running' },
        { id: 'bjob00001', type: 'shell', status: 'completed' },
        { id: 'bmon00001', type: 'monitor', status: 'killed' },
        { id: 'bother001', type: 'shell', status: 'running' }
      ]
      const handBack = { background_tasks: tasks, last_assistant_message: `SF-DELEGATION: pass route=${route.id} checks=automated-tests` }
      await captureHostEvent('claude-code', await payload('claude-subagent-stop-interim.json', await backgroundTranscript(route.id), handBack, route.id), { now: NOW })
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({ interim: false, effectiveOutcome: 'success', decisive: true })
      expect(isLeftoverHandBack(run)).toBe(false)
    })

    it('cannot flag a leftover on a host whose stop lists no tasks: the verdict counts as given (a documented limit)', async () => {
      const route = await issue({ provider: 'codex', taskKind: 'bug-fix', tier: 'fix' })
      await captureHostEvent(
        'codex',
        await payload('codex-subagent-stop.json', undefined, { agent_type: 'sf-fix', last_assistant_message: `SF-DELEGATION: pass route=${route.id} checks=automated-tests` }),
        {
          now: NOW
        }
      )
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({ host: 'codex', interim: false, effectiveOutcome: 'success' })
      expect(isLeftoverHandBack(run)).toBe(false)
    })

    it('counts only the final stop: the interim one is folded into the delegation, its cost added', async () => {
      const route = await fixRoute()
      const path = await backgroundTranscript(route.id)
      await captureHostEvent('claude-code', await payload('claude-subagent-stop-interim.json', path, {}, route.id), { now: NOW })
      // The pipeline reported, the host woke the agent, and it closed with its verdict.
      const done = [
        {
          type: 'attachment',
          agentId: 'a1b2c3',
          timestamp: '2026-10-20T08:09:00.000Z',
          attachment: { type: 'queued_command', prompt: '<task-notification>\n<task-id>bjob00001</task-id>\n<status>completed</status>\n</task-notification>' }
        },
        {
          type: 'assistant',
          agentId: 'a1b2c3',
          timestamp: '2026-10-20T08:09:30.000Z',
          message: {
            id: 'msg_D',
            model: 'claude-opus-5-5',
            role: 'assistant',
            content: [{ type: 'text', text: 'Green.' }],
            usage: { input_tokens: 4, output_tokens: 30, cache_read_input_tokens: 1700, cache_creation_input_tokens: 10 }
          }
        }
      ]
      await appendFile(path, `${done.map((line) => JSON.stringify(line)).join('\n')}\n`)
      const final = await payload(
        'claude-subagent-stop-interim.json',
        path,
        {
          background_tasks: [
            { id: 'a1b2c3', type: 'subagent', status: 'running' },
            { id: 'bjob00001', type: 'shell', status: 'completed' }
          ],
          last_assistant_message: `Green.\nSF-DELEGATION: pass route=${route.id} checks=automated-tests`
        },
        route.id
      )
      const second = await captureHostEvent('claude-code', final, { now: at(10) })
      expect(second.status).toBe('appended')
      const { runs } = await ledger()
      expect(runs).toHaveLength(2)
      const [interim, last] = runs
      expect(interim).toMatchObject({ superseded: true, censored: true })
      expect(last).toMatchObject({ interim: false, chainSegments: 2, effectiveOutcome: 'success', censored: false, decisive: true, taskKind: 'bug-fix' })
      expect(Number(last.countedCost!.amount)).toBeCloseTo(Number(interim.cost!.amount) + Number(last.cost!.amount), 8)
    })

    it('takes no verdict from a later stop while that one is interim too: an earlier verdict of the agent does not count meanwhile', async () => {
      const route = await fixRoute()
      const path = await backgroundTranscript(route.id)
      const answered = await payload(
        'claude-subagent-stop-interim.json',
        path,
        { background_tasks: [], last_assistant_message: `SF-DELEGATION: pass route=${route.id} checks=automated-tests` },
        route.id
      )
      await captureHostEvent('claude-code', answered, { now: NOW })
      expect((await ledger()).runs[0]).toMatchObject({ effectiveOutcome: 'success', decisive: true })
      // Handed back, the agent starts another job and its turn ends while it runs.
      await appendFile(
        path,
        `${JSON.stringify({ type: 'assistant', agentId: 'a1b2c3', timestamp: '2026-10-20T08:20:00.000Z', message: { id: 'msg_E', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'Rerunning.' }], usage: { input_tokens: 1, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })}\n`
      )
      await captureHostEvent('claude-code', await payload('claude-subagent-stop-interim.json', path, { last_assistant_message: 'Rerunning the suite.' }, route.id), { now: at(20) })
      const { runs } = await ledger()
      expect(runs[1]).toMatchObject({ interim: true, effectiveOutcome: 'outcome-unknown', censored: true, decisive: false })
      expect(runs[0]).toMatchObject({ superseded: true, decisive: false })
    })

    it("does not take another delegate's job, or the stopping agent itself, for its own work", async () => {
      const route = await fixRoute()
      const tasks = [
        { id: 'a1b2c3', type: 'subagent', status: 'running' },
        { id: 'bother001', type: 'shell', status: 'running' },
        // launched by this agent, but finished
        { id: 'bjob00001', type: 'shell', status: 'completed' },
        // a task id its transcript gave to something that is not background work
        { id: 'btodo0001', type: 'shell', status: 'running' }
      ]
      await captureHostEvent('claude-code', await payload('claude-subagent-stop-interim.json', await backgroundTranscript(route.id), { background_tasks: tasks }, route.id), { now: NOW })
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({ interim: false, outcome: 'validation-failed', decisive: true })
      expect(run.evidenceRefs).not.toContain('interim-stop')
    })

    it('reads a pending line as interim on a host that lists no tasks (Codex, an older Claude Code), and asks nothing', async () => {
      const route = await issue({ provider: 'codex', taskKind: 'bug-fix', tier: 'fix' })
      const result = await captureHostEvent(
        'codex',
        await payload('codex-subagent-stop.json', undefined, { agent_type: 'sf-fix', last_assistant_message: `Waiting for the suite.\nSF-DELEGATION: pending route=${route.id}` }),
        { now: NOW }
      )
      expect(decisionOf(result)).toBeUndefined()
      const [run] = (await ledger()).runs
      expect(run).toMatchObject({ host: 'codex', interim: true, outcome: 'outcome-unknown', route: route.id, decisive: false })
      expect(run.evidenceRefs).toContain('interim-stop')
      expect(run.evidenceRefs).not.toContain('background-work-running')
    })

    it('does not ask a delegate whose turn ended without a line while its own job runs: the final stop will carry it', async () => {
      const route = await fixRoute()
      const result = await captureHostEvent(
        'claude-code',
        await payload('claude-subagent-stop-interim.json', await backgroundTranscript(route.id), { last_assistant_message: 'Waiting for the pipeline.' }, route.id),
        {
          now: NOW
        }
      )
      expect(decisionOf(result)).toBeUndefined()
      expect((await ledger()).runs[0].evidenceRefs).toEqual(expect.arrayContaining(['interim-stop', 'background-work-running']))
    })

    // 2026-11-13: seven passing bug-fix delegations, then three that stopped while `molten ci run` was still running.
    describe('the escalation of 2026-11-13, replayed', () => {
      const replay = async (backgroundTasks: unknown[] | undefined) => {
        for (let index = 0; index < 7; index++) {
          const route = await fixRoute()
          const extra = { agent_id: `done-${index}`, agent_type: 'sf-fix', last_assistant_message: `SF-DELEGATION: pass route=${route.id} checks=automated-tests` }
          await captureHostEvent('claude-code', await payload('claude-subagent-stop.json', undefined, extra, route.id), { now: at(index) })
        }
        for (let index = 0; index < 3; index++) {
          const route = await fixRoute()
          const path = await backgroundTranscript(route.id, `interim-${index}.jsonl`)
          const extra = { agent_id: `interim-${index}`, ...(backgroundTasks === undefined ? {} : { background_tasks: backgroundTasks }) }
          await captureHostEvent('claude-code', await payload('claude-subagent-stop-interim.json', path, extra, route.id), { now: at(10 + index) })
        }
        const decisions = (await runAdjustment(root, { dryRun: true, now: at(20)() })).decisions
        return decisions.find((decision) => decision.kind === 'bug-fix' && decision.provider === 'claude-code')
      }

      it('holds the kind on its tier: the three interim stops carry no failure', async () => {
        const decision = await replay([{ id: 'bjob00001', type: 'shell', status: 'running' }])
        expect(decision).toMatchObject({ action: 'hold', from: 'fix' })
        const { runs } = await ledger()
        expect(runs.filter((run) => run.decisive)).toHaveLength(7)
        expect(runs.filter((run) => run.interim)).toHaveLength(3)
      })

      it('escalated when the same stops were read as final, which is what the capture did before (control)', async () => {
        const decision = await replay([])
        expect(decision).toMatchObject({ action: 'escalate', from: 'fix', to: 'plan' })
        // The seven passing stops carry no transcript: their host named no version, so they sit in no window (#1517), and the three failures
        // are all the window of the version in use holds. The decision is the one the pinned grid took, on ten rated runs.
        expect(decision!.reason).toContain('3 failures in the last 3 rated runs (threshold 3 of 10)')
      })
    })
  })

  describe('what is not a delegation', () => {
    it.each<[string, unknown, string]>([
      ['a payload that is not an object', 'text', 'not a JSON object'],
      ['another hook event', { hook_event_name: 'SessionStart' }, 'is not a delegation event'],
      ['a tool that is not the delegation tool', { hook_event_name: 'PostToolUse', tool_name: 'Bash' }, 'is not a delegation event'],
      ['an agent that is not routed', { hook_event_name: 'SubagentStop', agent_type: 'Explore' }, 'not a routed sf-<tier> agent']
    ])('ignores %s', async (_, body, reason) => {
      const result = await captureHostEvent('claude-code', body, { now: NOW })
      expect(result.status).toBe('ignored')
      expect((result as { reason: string }).reason).toContain(reason)
    })

    it('ignores a tier the project never declared for the host', async () => {
      const result = await captureHostEvent('claude-code', { hook_event_name: 'SubagentStop', agent_type: 'sf-nowhere', cwd: root }, { now: NOW })
      expect(result).toEqual({ status: 'ignored', reason: 'tier nowhere is not declared for claude-code', abnormal: true })
    })

    it('ignores an event outside a Git checkout, which has no clone to keep a ledger in', async () => {
      const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'sf-capture-nogit-')))
      try {
        const result = await captureHostEvent('claude-code', { hook_event_name: 'SubagentStop', agent_type: 'sf-build', cwd: elsewhere }, { now: NOW, root: elsewhere })
        expect(result.status).toBe('ignored')
      } finally {
        await rm(elsewhere, { recursive: true, force: true })
      }
    })

    it('finds the project from a subdirectory the agent stood in', async () => {
      const route = await issue()
      await mkdir(join(root, 'src', 'deep'), { recursive: true })
      const stop = await payload('claude-subagent-stop.json', undefined, { cwd: join(root, 'src', 'deep') }, route.id)
      expect((await captureHostEvent('claude-code', stop, { now: NOW })).status).toBe('appended')
    })
  })
})
