import { execFileSync, spawnSync } from '../helpers/bounded-child'
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { appendRun, buildRunRecord, type RunInput } from '../../harness/delegation-ledger'

const ROOT = resolve(__dirname, '../../..')
// A commit hook exports GIT_* variables: a fixture repository must never inherit them.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
const T0 = Date.parse('2026-10-01T08:00:00.000Z')

describe('compiled sf agents routing and the adjusted route (#1035)', () => {
  let project: string
  let clock = 0
  const ledgerDir = () => join(project, '.git', 'saasfoundry')
  const layer = () => join(ledgerDir(), 'routing.json')
  /** The manifest, committed: a decision rests on what is committed. */
  const manifest = async (harness: Record<string, unknown> = { version: 4, agents: ['claude-code'] }) => {
    await writeFile(join(project, '.saasfoundry.json'), JSON.stringify({ version: 'test', projectName: 'routing-demo', structure: 'cli', modules: { harness } }, null, 2) + '\n')
    execFileSync('git', ['add', '.saasfoundry.json'], { cwd: project, env: cleanEnv })
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'manifest'], { cwd: project, env: cleanEnv })
  }
  const sf = (args: string[], options: { input?: string } = {}) =>
    spawnSync(process.execPath, [join(ROOT, 'bin/sf.js'), 'agents', ...args], { cwd: project, encoding: 'utf8', env: cleanEnv, ...options })
  /**
   * The history of a clone, written straight into the ledger file with the source the CLI is built from: a run
   * recorded through the CLI costs a process each, and these scenarios need dozens. The CLI is still what reads,
   * decides and answers in every scenario.
   */
  const seed = async (pattern: string, extra: Partial<RunInput> = {}) => {
    for (const symbol of pattern) {
      const outcome = symbol === 'f' ? 'fail' : 'pass'
      await appendRun(
        ledgerDir(),
        buildRunRecord({
          host: 'claude-code',
          provider: 'claude-code',
          tier: 'build',
          taskKind: 'multi-file-feature',
          model: 'claude-sonnet-5-5',
          effort: 'xhigh',
          outcome,
          tokens: { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0 },
          durationMs: 60_000,
          checks: ['type-check'],
          eventKey: `seed-${clock}`,
          at: new Date(T0 + clock++ * 60_000).toISOString(),
          ...extra
        })
      )
    }
  }
  const route = (...extra: string[]) => JSON.parse(sf(['route', '--task', 'multi-file-feature', '--provider', 'claude-code', '--json', ...extra]).stdout).routes[0]

  beforeEach(async () => {
    clock = 0
    project = await realpath(await mkdtemp(join(tmpdir(), 'sf-agents-routing-')))
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: project, env: cleanEnv })
    await manifest()
  })
  afterEach(async () => rm(project, { recursive: true, force: true }))

  it('moves a kind up after repeated failures, shows the move on the route, and shares it with promote', async () => {
    await seed('sssssssfff')
    expect(route('--no-trial')).toMatchObject({ tier: 'build', source: 'shipped' })

    const dry = sf(['routing', 'adjust', '--dry-run', '--json'])
    expect(dry.status).toBe(0)
    expect(JSON.parse(dry.stdout)).toMatchObject({
      adjustVersion: 2,
      dryRun: true,
      refused: null,
      applied: [expect.objectContaining({ kind: 'multi-file-feature', action: 'escalate', from: 'build', to: 'fix' })]
    })
    await expect(stat(layer())).rejects.toThrow()

    const adjusted = sf(['routing', 'adjust'])
    expect(adjusted.status).toBe(0)
    expect(adjusted.stdout).toContain('Escalated multi-file-feature (claude-code): build → fix. 3 failures in the last 10 rated runs (threshold 3 of 10).')
    expect(adjusted.stdout).toContain('not committed')
    expect(adjusted.stdout).toContain('differ from the effective routing')
    expect(route('--no-trial')).toMatchObject({
      tier: 'fix',
      source: 'auto',
      candidate: { model: 'opus' },
      trial: false,
      adjustment: { action: 'escalate', from: 'build', rule: '3 failures in the last 10 rated runs (threshold 3 of 10)' }
    })
    const text = sf(['route', '--task', 'multi-file-feature', '--provider', 'claude-code', '--no-trial'])
    expect(text.stdout).toContain('multi-file-feature → fix (auto) claude-code: opus, effort medium — escalate from build')

    const promoted = sf(['routing', 'promote', 'multi-file-feature', '--json'])
    expect(promoted.status).toBe(0)
    expect(JSON.parse(promoted.stdout)).toMatchObject({ promoteVersion: 1, promoted: [{ kind: 'multi-file-feature', tier: 'fix', providers: ['claude-code'] }], manifestChanged: true })
    expect(JSON.parse(await readFile(join(project, '.saasfoundry.json'), 'utf8')).modules.harness.routing).toEqual({ kinds: { 'multi-file-feature': { tier: 'fix' } } })
    expect(route('--no-trial')).toMatchObject({ tier: 'fix', source: 'project', adjustment: null })
  })

  // FR-AEX-018: a version the price table of this CLI does not list is priced as the newest listed one of its family, and everything that shows it says so
  it('prices a version the table does not list as an estimate, in the report, in the log line of the move and in sf status, without editing the ledger', async () => {
    const unlisted = 'claude-sonnet-5-7'
    const recent = Date.now() - 60 * 60_000
    for (const [index, symbol] of [...'sssssssfff'].entries()) {
      await appendRun(
        ledgerDir(),
        buildRunRecord({
          host: 'claude-code',
          provider: 'claude-code',
          tier: 'build',
          taskKind: 'multi-file-feature',
          model: unlisted,
          effort: 'xhigh',
          outcome: symbol === 'f' ? 'fail' : 'pass',
          tokens: { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0 },
          durationMs: 60_000,
          checks: ['type-check'],
          eventKey: `estimated-${index}`,
          at: new Date(recent + index * 60_000).toISOString()
        })
      )
    }
    const before = await readFile(join(ledgerDir(), 'delegations.jsonl'), 'utf8')
    expect(JSON.parse(before.split('\n')[0]).cost).toBeNull()

    const report = JSON.parse(sf(['routing', 'report', '--json']).stdout)
    expect(report.costs.estimated).toEqual([{ version: unlisted, pricedAs: 'claude-sonnet-5-6', family: 'sonnet', runs: 10, cost: '3.000000' }])
    expect(report.unpricedModels).toEqual([])
    expect(report.kinds[0].tiers[0].cost).toMatchObject({
      priced: 0,
      p95: null,
      estimated: { priced: 10, p95: '0.300000', versions: [{ model: unlisted, pricedAs: 'claude-sonnet-5-6', family: 'sonnet' }] }
    })
    expect(sf(['routing', 'report']).stdout).toContain(`Estimated: ${unlisted} priced as claude-sonnet-5-6 (sonnet), 10 runs, ~$3.`)

    const adjusted = sf(['routing', 'adjust'])
    expect(adjusted.status).toBe(0)
    expect(adjusted.stdout).toContain('Escalated multi-file-feature (claude-code): build → fix.')
    expect(adjusted.stdout).toContain(`estimated price, not a listed one: ${unlisted} priced as claude-sonnet-5-6 (sonnet)`)
    expect(JSON.parse(await readFile(layer(), 'utf8')).log[0].note).toContain(`${unlisted} priced as claude-sonnet-5-6 (sonnet)`)

    const statusText = spawnSync(process.execPath, [join(ROOT, 'bin/sf.js'), 'status', '--agent-friendly', '--no-network'], { cwd: project, encoding: 'utf8', env: cleanEnv }).stdout
    expect(statusText).toContain(`; estimated prices: ${unlisted} priced as claude-sonnet-5-6 (sonnet), 10 runs of the last 7 days`)

    // The line is what the hook wrote: the estimate is read, never stored
    expect(await readFile(join(ledgerDir(), 'delegations.jsonl'), 'utf8')).toBe(before)
  })

  it('reports per kind and tier and per ticket, undoes a move with reset, and shows it all in sf status', async () => {
    await seed('sssssssfff', { ticket: 1035, complexity: 'complex' })
    sf(['routing', 'adjust'])
    const json = sf(['routing', 'report', '--json'])
    expect(json.status).toBe(0)
    const report = JSON.parse(json.stdout)
    expect(report).toMatchObject({
      reportVersion: 3,
      ledger: { runs: 10, rated: 10, censored: 0 },
      kinds: [
        {
          kind: 'multi-file-feature',
          provider: 'claude-code',
          routedTier: 'fix',
          source: 'auto',
          tiers: [{ tier: 'build', runs: 10, successes: 7, failures: 3, successRate: 0.7, cost: { priced: 10, p95: '0.300000' }, durationMs: { p95: 60000 } }]
        }
      ],
      tickets: { byComplexity: [{ complexity: 'complex', tickets: 1, cost: { median: '3.000000' } }] },
      localAdjustments: [{ kind: 'multi-file-feature', provider: 'claude-code', tier: 'fix', from: 'build', action: 'escalate' }]
    })
    const text = sf(['routing', 'report']).stdout
    expect(text).toContain('Delegations recorded: 10 (10 rated, 0 censored)')
    expect(text).toMatch(/multi-file-feature\s+claude-code\s+build\s+10\s+70% of 10/)
    expect(text).toContain('Local adjustments, not promoted')

    const statusText = spawnSync(process.execPath, [join(ROOT, 'bin/sf.js'), 'status', '--agent-friendly', '--no-network'], { cwd: project, encoding: 'utf8', env: cleanEnv }).stdout
    expect(statusText).toMatch(/- routing: grid v\d+, 0 overrides; 1 local automatic adjustment not promoted \(multi-file-feature → fix for claude-code, escalate on/)

    const reset = sf(['routing', 'reset', 'multi-file-feature'])
    expect(reset.status).toBe(0)
    expect(reset.stdout).toContain('Reset multi-file-feature (claude-code): fix → build. The evidence starts over from now.')
    expect(route('--no-trial')).toMatchObject({ tier: 'build', source: 'shipped' })
    expect(JSON.parse(sf(['routing', 'reset', 'multi-file-feature', '--json']).stdout)).toMatchObject({ resetVersion: 1, kind: 'multi-file-feature', reset: [] })
    const unknown = sf(['routing', 'reset', 'deploy', '--json'])
    expect(unknown.status).toBe(1)
    expect(JSON.parse(unknown.stdout).error).toContain('Unknown task kind')
  })

  it('runs the adjustment after each captured delegation and says so, without ever failing the host', async () => {
    await seed('sssssssff')
    const issued = JSON.parse(sf(['route', '--task', 'multi-file-feature', '--provider', 'claude-code', '--ticket', '1035', '--record', '--no-trial', '--json']).stdout).routes[0]
    // The tier names a family (#1516): a run counts in the window of the version its host says answered, so the transcript names it, as Claude Code's does.
    // A stop whose transcript says no version is kept and counted in no window (#1517), which is what `missing.jsonl` would have meant here.
    const transcript = join(project, 'tenth.jsonl')
    await writeFile(transcript, await readFile(join(ROOT, 'src/__tests__/fixtures/delegation-capture/claude-subagent.jsonl'), 'utf8'))
    const payload = JSON.stringify({
      hook_event_name: 'SubagentStop',
      cwd: project,
      agent_id: 'tenth',
      agent_type: 'sf-build',
      agent_transcript_path: transcript,
      last_assistant_message: `SF-DELEGATION: fail route=${issued.routeId} checks=type-check`
    })
    const captured = sf(['outcome', 'capture', '--host', 'claude-code', '--json'], { input: payload })
    expect(captured.status).toBe(0)
    expect(captured.stderr).toContain('sf routing: Escalated multi-file-feature (claude-code): build → fix.')
    expect(JSON.parse(captured.stdout)).toMatchObject({ status: 'appended', adjustment: { applied: [expect.objectContaining({ action: 'escalate', to: 'fix' })] } })
    expect(route('--no-trial')).toMatchObject({ tier: 'fix', source: 'auto' })
  })

  it('answers the cheaper tier as a bounded trial and marks it, so the session records its outcome', async () => {
    await seed('sssssssss')
    expect(route()).toMatchObject({ tier: 'edit', trial: true, effectiveTier: 'build', candidate: { model: 'sonnet', effort: 'high' }, routeId: null })
    expect(route('--no-trial')).toMatchObject({ tier: 'build', trial: false })
    const text = sf(['route', '--task', 'multi-file-feature', '--provider', 'claude-code'])
    expect(text.stdout).toContain('multi-file-feature → edit (shipped, trial) claude-code')
    expect(text.stdout).toContain('trial of the tier below build')
  })

  // #1520, FR-AEX-020: the route says the effort is provisional and where small edits' Sonnet comes from, and a move made on the Haiku seed stays
  describe('the shipped allocation: Opus thinks, Sonnet executes (#1520)', () => {
    const scoped = (...extra: string[]) => sf(['route', '--task', 'scoped-edit', '--provider', 'claude-code', '--no-trial', ...extra])

    it('routes small edits to sonnet as the developer decision, and says the effort waits for the bench', () => {
      expect(scoped().stdout).toContain(
        'scoped-edit → edit (shipped) claude-code: sonnet, effort high (provisional, bench #934) — developer decision, not measured: Sonnet goes against the cheapest-within-5-points rule (NFR-AEX-004) until measured.'
      )
      expect(JSON.parse(scoped('--json').stdout).routes[0]).toMatchObject({ candidate: { model: 'sonnet', effort: 'high' }, evidence: { status: 'developer-decision', effortProvisional: '#934' } })
      // A measured family with a provisional effort says both
      expect(sf(['route', '--task', 'bug-fix', '--provider', 'claude-code']).stdout).toContain('opus, effort medium (provisional, bench #934) — measured on claude-opus-5-5: FrontierCode 1.1 Main')
      // Another host's effort is not provisional in this sense
      expect(sf(['route', '--task', 'scoped-edit', '--provider', 'codex']).stdout).not.toContain('bench')
    })

    it('names the kinds whose effort is provisional under the report table', async () => {
      await seed('ss')
      expect(JSON.parse(sf(['routing', 'report', '--json']).stdout).kinds[0]).toMatchObject({ kind: 'multi-file-feature', source: 'shipped', effortProvisional: '#934' })
      expect(sf(['routing', 'report']).stdout).toContain('Effort provisional until the replay bench (#934) measures it: multi-file-feature (claude-code).')
    })

    it('keeps a move made while the edit tier ran haiku, and says the failures behind it are of another candidate', async () => {
      const haiku = { version: 4, agents: ['claude-code'], routing: { tiers: { edit: { 'claude-code': { model: 'haiku', effort: 'high' } } } } }
      await manifest(haiku)
      await seed('fff', { taskKind: 'scoped-edit', tier: 'edit', model: 'claude-haiku-5-5', effort: 'high' })
      expect(sf(['routing', 'adjust']).stdout).toContain('Escalated scoped-edit (claude-code): edit → build.')
      expect(JSON.parse(scoped('--json').stdout).routes[0].adjustment).not.toHaveProperty('replaced')

      // The grid of this CLI: the edit tier names sonnet
      await manifest()
      const moved = JSON.parse(scoped('--json').stdout).routes[0]
      expect(moved).toMatchObject({
        tier: 'build',
        source: 'auto',
        candidate: { model: 'sonnet', effort: 'xhigh' },
        adjustment: { replaced: [{ tier: 'edit', was: 'claude-haiku-5-5/high', now: 'sonnet/high' }] }
      })
      expect(scoped().stdout).toContain('(edit ran claude-haiku-5-5/high then and runs sonnet/high now; sf agents routing reset scoped-edit undoes the move)')
      expect(sf(['routing', 'report']).stdout).toContain('Made on other candidates: edit ran claude-haiku-5-5/high then and runs sonnet/high now.')
      const adjusted = sf(['routing', 'adjust'])
      expect(adjusted.status).toBe(0)
      expect(sf(['routing', 'reset', 'scoped-edit']).stdout).toContain('Reset scoped-edit (claude-code): build → edit.')
      expect(JSON.parse(scoped('--json').stdout).routes[0]).toMatchObject({ tier: 'edit', source: 'shipped', adjustment: null })
    })
  })

  // #1516, AC-5: the route names the family; the version of the last run of it comes from this clone's ledger alone
  describe('the version the last run of a family resolved to (#1516)', () => {
    it('names the family alone while the clone has no run of it, in the line and in the JSON', () => {
      expect(route('--no-trial')).toMatchObject({ tier: 'build', candidate: { model: 'sonnet', effort: 'xhigh' } })
      expect(route('--no-trial')).not.toHaveProperty('lastVersion')
      const text = sf(['route', '--task', 'multi-file-feature', '--provider', 'claude-code', '--no-trial']).stdout
      expect(text).toContain('claude-code: sonnet, effort xhigh')
      // The only version in the line is the one the evidence was measured on (#1516), after the candidate
      const [candidate, evidence] = text.split(' — ')
      expect(candidate).not.toMatch(/claude-(opus|sonnet|haiku)-\d/)
      expect(evidence).toMatch(/^measured on claude-sonnet-5-5: /)
    })

    it('adds the version the last run resolved to, and follows a newer one', async () => {
      await seed('ss')
      expect(route('--no-trial')).toMatchObject({ tier: 'build', candidate: { model: 'sonnet' }, lastVersion: 'claude-sonnet-5-5' })
      expect(sf(['route', '--task', 'multi-file-feature', '--provider', 'claude-code', '--no-trial']).stdout).toContain('claude-code: sonnet (last run on claude-sonnet-5-5), effort xhigh')
      await seed('s', { model: 'claude-sonnet-5-6' })
      expect(route('--no-trial')).toMatchObject({ candidate: { model: 'sonnet' }, lastVersion: 'claude-sonnet-5-6' })
      // Another family never borrows it
      expect(JSON.parse(sf(['route', '--task', 'bug-fix', '--provider', 'claude-code', '--json']).stdout).routes[0]).not.toHaveProperty('lastVersion')
    })

    it('keeps the version out of the route of a tier the project pinned: that id is the version', async () => {
      await manifest({ version: 4, agents: ['claude-code'], routing: { tiers: { build: { 'claude-code': { model: 'claude-sonnet-5-5', effort: 'xhigh' } } } } })
      await seed('ss')
      expect(route('--no-trial')).toMatchObject({ tier: 'build', source: 'project', candidate: { model: 'claude-sonnet-5-5' } })
      expect(route('--no-trial')).not.toHaveProperty('lastVersion')
    })
  })

  describe('a route record, which the delegate echoes (Examine findings 4 and 12)', () => {
    it('prints the id of the route in the line and in the JSON, and reserves the trial it hands out', async () => {
      await seed('sssssssss')
      const first = sf(['route', '--task', 'multi-file-feature', '--provider', 'claude-code', '--ticket', '1035', '--complexity', 'complex', '--nature', 'user-facing', '--record'])
      expect(first.status).toBe(0)
      // `last run on` comes from the seeded runs of the build tier: the alias is the same, so the trial of edit shares it
      expect(first.stdout).toMatch(/multi-file-feature → edit \(shipped, trial\) claude-code: sonnet \(last run on claude-sonnet-5-5\), effort high — .* route=[0-9a-f]{20}\n$/)
      // The reservation is held: the next ask, before the first delegation is recorded, is the routed tier
      const second = JSON.parse(sf(['route', '--task', 'multi-file-feature', '--provider', 'claude-code', '--record', '--json']).stdout)
      expect(second).toMatchObject({ routeVersion: 2, routes: [{ tier: 'build', trial: false, routeId: expect.stringMatching(/^[0-9a-f]{20}$/), expiresAt: expect.any(String) }] })
      const entries = (await readFile(join(ledgerDir(), 'delegations.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(entries.filter((entry) => entry.type === 'route').map((entry) => [entry.tier, entry.trial, entry.ticket])).toEqual([
        ['edit', true, 1035],
        ['build', false, null]
      ])
    })

    it.each<[string, string[], string]>([
      ['a ticket without --record', ['--ticket', '5'], 'add --record'],
      ['a retry link without --record', ['--retry-of', 'a'.repeat(20)], 'add --record'],
      ['a complexity that does not exist', ['--record', '--complexity', 'huge'], '--complexity must be one of'],
      ['a retry link that names nothing', ['--record', '--retry-of', 'a'.repeat(20)], 'names no route or run'],
      ['a retry link that is not an id', ['--record', '--retry-of', 'abc'], '20 hex characters']
    ])('refuses %s', (_, extra, message) => {
      const result = sf(['route', '--task', 'tests', '--provider', 'claude-code', '--json', ...extra])
      expect(result.status).toBe(1)
      expect(JSON.parse(result.stdout).error).toContain(message)
    })

    it('needs the agent that will run the delegation when several are declared', async () => {
      await manifest({ version: 4, agents: ['claude-code', 'codex'] })
      const result = sf(['route', '--task', 'tests', '--record', '--json'])
      expect(result.status).toBe(1)
      expect(JSON.parse(result.stdout).error).toContain('pass --provider')
    })
  })

  it('never touches what the developer wrote, whatever the ledger says', async () => {
    await manifest({ version: 4, agents: ['claude-code'], routing: { kinds: { 'multi-file-feature': { tier: 'plan' } } } })
    await seed('ffff')
    const adjusted = JSON.parse(sf(['routing', 'adjust', '--json']).stdout)
    expect(adjusted.applied).toEqual([])
    expect(adjusted.held).toEqual([expect.objectContaining({ kind: 'multi-file-feature', hold: 'developer-override' })])
    expect(route()).toMatchObject({ tier: 'plan', source: 'project', trial: false })
  })

  it('can be switched off in the manifest: outcomes are still recorded', async () => {
    await manifest({ version: 4, agents: ['claude-code'], routing: { adjust: { enabled: false } } })
    await seed('sssssssfff')
    expect(sf(['routing', 'adjust']).stdout).toContain('No routing change')
    expect(route()).toMatchObject({ tier: 'build', source: 'shipped', trial: false })
  })

  it('keeps the route working when the clone history is damaged, and says what it could not read', async () => {
    await seed('s')
    await writeFile(layer(), '{ nope')
    const result = sf(['route', '--task', 'tests', '--provider', 'claude-code', '--json'])
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('the delegation history could not be read')
    expect(JSON.parse(result.stdout).routes[0]).toMatchObject({ tier: 'build', source: 'shipped' })
    // while the commands that write refuse to guess over it
    const adjust = sf(['routing', 'adjust', '--json'])
    expect(adjust.status).toBe(1)
    expect(JSON.parse(adjust.stdout).error).toContain('Invalid local routing')
  })

  // #1309: a worktree on a newer CLI wrote a ladder for a provider this CLI does not route (`ladders.kimi` on 1.2.0)
  it('keeps applying the moves it knows when a newer CLI wrote entries it does not, names them in one line, and keeps them', async () => {
    await seed('sssssssfff')
    expect(sf(['routing', 'adjust']).status).toBe(0)
    const written = JSON.parse(await readFile(layer(), 'utf8'))
    const future = { fix: { candidate: 'future-model/high', since: '2026-10-01T08:00:00.000Z', status: 'new' } }
    await writeFile(layer(), JSON.stringify({ ...written, ladders: { ...written.ladders, 'future-agent': future } }))
    const result = sf(['route', '--task', 'multi-file-feature', '--provider', 'claude-code', '--no-trial', '--json'])
    expect(result.status).toBe(0)
    expect(result.stderr).not.toContain('could not be read')
    expect(result.stderr).toContain('Notice: the local routing cache holds entries this CLI does not know (ladders.future-agent)')
    expect(result.stderr).not.toContain('delete the file')
    expect(JSON.parse(result.stdout).routes[0]).toMatchObject({ tier: 'fix', source: 'auto' })
    // the commands that write still work, and write the entry back
    const reset = sf(['routing', 'reset', 'multi-file-feature'])
    expect(reset.status).toBe(0)
    expect(JSON.parse(await readFile(layer(), 'utf8')).ladders['future-agent']).toEqual(future)
  })

  it('does nothing outside a Git checkout', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'sf-agents-routing-nogit-'))
    try {
      await writeFile(join(elsewhere, '.saasfoundry.json'), JSON.stringify({ version: 'test', projectName: 'x', structure: 'cli', modules: { harness: { version: 4 } } }))
      const adjust = spawnSync(process.execPath, [join(ROOT, 'bin/sf.js'), 'agents', 'routing', 'adjust', '--json'], { cwd: elsewhere, encoding: 'utf8', env: cleanEnv })
      expect(adjust.status).toBe(0)
      expect(JSON.parse(adjust.stdout)).toMatchObject({ applied: [], held: [] })
      const promote = spawnSync(process.execPath, [join(ROOT, 'bin/sf.js'), 'agents', 'routing', 'promote', '--json'], { cwd: elsewhere, encoding: 'utf8', env: cleanEnv })
      expect(promote.status).toBe(1)
      expect(JSON.parse(promote.stdout).error).toContain('Git directory of the clone')
    } finally {
      await rm(elsewhere, { recursive: true, force: true })
    }
  })
})
