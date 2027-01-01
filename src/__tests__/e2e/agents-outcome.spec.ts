import { execFileSync, spawnSync } from '../helpers/bounded-child'
import { mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const ROOT = resolve(__dirname, '../../..')
// A commit hook exports GIT_* variables: a fixture repository must never inherit them.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))

describe('compiled sf agents outcome record | mark (#1035)', () => {
  let project: string
  const ledger = () => join(project, '.git', 'saasfoundry', 'delegations.jsonl')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, env: cleanEnv, stdio: 'pipe' })
  const run = (...args: string[]) => spawnSync(process.execPath, [join(ROOT, 'bin/sf.js'), 'agents', 'outcome', ...args], { cwd: project, encoding: 'utf8', env: cleanEnv })
  const lines = async () =>
    (await readFile(ledger(), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))

  beforeEach(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'sf-agents-outcome-')))
    git('init', '-q', '-b', 'main')
    await writeFile(
      join(project, '.saasfoundry.json'),
      JSON.stringify({ version: 'test', projectName: 'outcome-demo', structure: 'cli', modules: { harness: { version: 4, agents: ['claude-code'] } } })
    )
    // A decision rests on what is committed
    git('add', '.saasfoundry.json')
    git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '-m', 'manifest')
  })
  afterEach(async () => rm(project, { recursive: true, force: true }))

  it('records an outcome in the Git directory of the clone, priced from the catalogue, readable only by its owner', async () => {
    const result = run(
      'record',
      '--provider',
      'claude-code',
      '--tier',
      'build',
      '--kind',
      'multi-file-feature',
      '--ticket',
      '1035',
      '--outcome',
      'pass',
      '--model',
      'claude-sonnet-5-5',
      '--input-tokens',
      '1000000',
      '--output-tokens',
      '100000',
      '--duration-ms',
      '60000',
      '--checks',
      'type-check,automated-tests',
      '--json'
    )
    expect(result.status).toBe(0)
    const output = JSON.parse(result.stdout)
    expect(output).toMatchObject({
      outcomeVersion: 1,
      status: 'appended',
      record: { taskKind: 'multi-file-feature', outcome: 'success', metering: 'complete', cost: { amount: '3.00000000', currency: 'USD' } }
    })
    expect(await lines()).toHaveLength(1)
    expect(((await stat(ledger())).mode & 0o777).toString(8)).toBe('600')
  })

  it('says what it recorded in plain text, and that an unmeasured outcome never counts as a success', () => {
    const measured = run('record', '--provider', 'codex', '--tier', 'edit', '--kind', 'scoped-edit', '--outcome', 'fail', '--model', 'gpt-6.1-sol', '--input-tokens', '10', '--output-tokens', '10')
    expect(measured.status).toBe(0)
    expect(measured.stdout).toContain('scoped-edit on codex edit, outcome validation-failed, unpriced model.')
    const unmeasured = run('record', '--provider', 'claude-code', '--tier', 'build', '--kind', 'tests')
    expect(unmeasured.stdout).toContain('outcome outcome-unknown')
    expect(unmeasured.stdout).toContain('censored and never counts as a success')
  })

  // #1518: the ledger never stores an estimate, but the report reads one from the tokens: the line says what the report will say
  it('says the report estimates the cost of a version the price table does not list, instead of calling it an unpriced model', async () => {
    const result = run(
      'record',
      '--provider',
      'claude-code',
      '--tier',
      'build',
      '--kind',
      'multi-file-feature',
      '--outcome',
      'pass',
      '--model',
      'claude-opus-5-7',
      '--input-tokens',
      '1000000',
      '--output-tokens',
      '100000'
    )
    expect(result.status).toBe(0)
    // No duration was given: the tokens are whole, and that decides the cost. 1M x 4.00 + 100K x 20.00, the price of claude-opus-5-6
    expect(result.stdout).toContain(
      'outcome success, no cost stored; the report estimates ~$6.00000000, claude-opus-5-7 priced as claude-opus-5-6 (opus) (the price table does not list claude-opus-5-7; the estimate is shown apart).'
    )
    expect(result.stdout).not.toContain('unpriced model')
    // The line of the ledger is what it was: no cost
    expect((await lines())[0]).toMatchObject({ cost: null })
  })

  it('says a version of another family than its tier is not estimated, and why, where the report leaves it unpriced', () => {
    const result = run(
      'record',
      '--provider',
      'claude-code',
      '--tier',
      'build',
      '--kind',
      'multi-file-feature',
      '--outcome',
      'pass',
      '--model',
      'claude-sonnet-5-7',
      '--input-tokens',
      '1000000',
      '--output-tokens',
      '100000',
      '--duration-ms',
      '60000'
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('unpriced model (claude-sonnet-5-7 is of the sonnet family, not the opus one its tier names, so the report does not estimate it')
    expect(result.stdout).not.toContain('estimates ~$')
  })

  it('marks a ticket after the fact: the success becomes a failure in the ledger folding, the run line is untouched', async () => {
    run('record', '--provider', 'claude-code', '--tier', 'build', '--kind', 'multi-file-feature', '--ticket', '1035', '--outcome', 'pass')
    const before = await readFile(ledger(), 'utf8')
    const marked = run('mark', '1035', 'human-defect', '--note', 'wrong default', '--json')
    expect(marked.status).toBe(0)
    expect(JSON.parse(marked.stdout)).toMatchObject({ outcomeVersion: 1, status: 'appended', matched: 1, signal: 'human-defect' })
    const after = await readFile(ledger(), 'utf8')
    expect(after.startsWith(before)).toBe(true)
    // The ticket is marked on the kind that delivered it
    expect((await lines())[1]).toMatchObject({ type: 'signal', signal: 'human-defect', target: { ticket: 1035, taskKind: 'multi-file-feature' } })
    expect(JSON.parse(marked.stdout).kind).toBe('multi-file-feature')
  })

  it('marks the kind that delivered the ticket, never the review that found the defect, unless asked to (Examine finding 7)', async () => {
    run('record', '--provider', 'claude-code', '--tier', 'fix', '--kind', 'review', '--ticket', '5', '--outcome', 'pass', '--checks', 'independent-review')
    run('record', '--provider', 'claude-code', '--tier', 'build', '--kind', 'tests', '--ticket', '5', '--outcome', 'pass')
    run('record', '--provider', 'claude-code', '--tier', 'build', '--kind', 'multi-file-feature', '--ticket', '5', '--outcome', 'pass')
    const marked = run('mark', '5', 'rework', '--json')
    expect(JSON.parse(marked.stdout)).toMatchObject({ matched: 1, kind: 'multi-file-feature' })
    const review = run('mark', '5', 'rework', '--kind', 'review', '--json')
    expect(JSON.parse(review.stdout)).toMatchObject({ matched: 1, kind: 'review' })
  })

  it('refuses to guess when a ticket has no delivery run: only a review is recorded', async () => {
    run('record', '--provider', 'claude-code', '--tier', 'fix', '--kind', 'review', '--ticket', '6', '--outcome', 'pass', '--checks', 'independent-review')
    const result = run('mark', '6', 'rework', '--json')
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout).error).toContain('No delivery run (multi-file-feature, scoped-edit, bug-fix, tests, terminal-ci)')
    expect(await lines()).toHaveLength(1)
  })

  it('records that a ticket changed status, for the report to time a ticket', async () => {
    const result = run('status-event', '1067', 'In progress', '--json')
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ outcomeVersion: 1, status: 'written', ticket: 1067, ticketStatus: 'in progress' })
    expect(await lines()).toEqual([expect.objectContaining({ type: 'status', ticket: 1067, status: 'in progress' })])
    expect(run('status-event', 'abc', 'Done', '--json').status).toBe(1)
  })

  it.each<[string, string[], string]>([
    ['an unknown task kind', ['record', '--provider', 'claude-code', '--tier', 'build', '--kind', 'deploy'], 'Unknown task kind'],
    ['an unrouted coding agent', ['record', '--provider', 'gemini-cli', '--tier', 'build'], 'provider'],
    ['a check outside the library codes', ['record', '--provider', 'claude-code', '--tier', 'build', '--checks', 'vibes'], 'checks'],
    ['a ticket that is not a number', ['record', '--provider', 'claude-code', '--tier', 'build', '--ticket', 'abc'], '--ticket must be a positive integer'],
    ['a signal that does not exist', ['mark', '1035', 'bad-vibes', '--kind', 'tests'], 'signal must be rework or human-defect'],
    ['a ticket without any recorded run', ['mark', '999', 'rework', '--kind', 'tests'], 'No delegation run is recorded for ticket #999'],
    ['a ticket whose delivery kind cannot be found', ['mark', '999', 'rework'], 'No delivery run']
  ])('fails closed on %s, with a JSON error and no ledger line', async (_, args, message) => {
    const result = run(...args, '--json')
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout).error).toContain(message)
    await expect(stat(ledger())).rejects.toThrow()
  })

  // #1575: a project whose tickets are named by a key
  describe('in key style', () => {
    const style = (ticketKey: unknown) =>
      writeFile(
        join(project, '.saasfoundry.json'),
        JSON.stringify({ version: 'test', projectName: 'outcome-demo', structure: 'cli', workflow: { tool: 'jira', ticketKey }, modules: { harness: { version: 4, agents: ['claude-code'] } } })
      )
    const record = (ticket: string) => run('record', '--provider', 'claude-code', '--tier', 'build', '--kind', 'tests', '--ticket', ticket, '--outcome', 'pass', '--json')

    it('records, marks and times a ticket by its key, and names it as it is', async () => {
      await style({ style: 'key', projectKey: 'PROJ' })
      expect(record('PROJ-7').status).toBe(0)
      expect(record('PROJ-70').status).toBe(0)
      const marked = run('mark', 'PROJ-7', 'rework')
      expect(marked.status).toBe(0)
      expect(marked.stdout).toContain('ticket PROJ-7 (tests)')
      expect(run('status-event', 'PROJ-7', 'Done').status).toBe(0)
      expect(await lines()).toEqual([
        expect.objectContaining({ type: 'run', ticket: 'PROJ-7' }),
        expect.objectContaining({ type: 'run', ticket: 'PROJ-70' }),
        expect.objectContaining({ type: 'signal', target: { ticket: 'PROJ-7', taskKind: 'tests' } }),
        expect.objectContaining({ type: 'status', ticket: 'PROJ-7' })
      ])
      const unknown = run('mark', 'PROJ-9', 'rework')
      expect(unknown.status).toBe(1)
      expect(unknown.stderr).toContain('is recorded for ticket PROJ-9.')
    })

    // A run of a kind that delivers more surely is there for the same digits under another project, and as a number: neither is this ticket
    it('marks the kind that delivered this very ticket, not one with the same digits', async () => {
      const recordKind = (ticket: string, kind: string) => run('record', '--provider', 'claude-code', '--tier', 'build', '--kind', kind, '--ticket', ticket, '--outcome', 'pass').status
      await style({ style: 'number' })
      expect(recordKind('7', 'multi-file-feature')).toBe(0)
      await style({ style: 'key', projectKey: 'OTHER' })
      expect(recordKind('OTHER-7', 'scoped-edit')).toBe(0)
      await style({ style: 'key', projectKey: 'PROJ' })
      expect(run('mark', 'PROJ-7', 'rework').stderr).toContain('is recorded for ticket PROJ-7.')
      expect(recordKind('PROJ-7', 'tests')).toBe(0)
      expect(JSON.parse(run('mark', 'PROJ-7', 'rework', '--json').stdout)).toMatchObject({ matched: 1, kind: 'tests' })
    })

    it('refuses a manifest that is a link to nothing with exit 2, and writes nothing', async () => {
      await rm(join(project, '.saasfoundry.json'))
      await symlink(join(project, 'gone.json'), join(project, '.saasfoundry.json'))
      const result = run('status-event', '12', 'Done', '--json')
      expect(result.status).toBe(2)
      expect(JSON.parse(result.stdout).error).toContain('.saasfoundry.json could not be read as a manifest')
      await expect(stat(ledger())).rejects.toThrow()
    })

    it.each(['7', 'OTHER-7', 'proj-7', 'PROJ-07'])('refuses %s with exit 1 on every command, and writes nothing', async (ticket) => {
      await style({ style: 'key', projectKey: 'PROJ' })
      for (const result of [record(ticket), run('mark', ticket, 'rework', '--kind', 'tests', '--json'), run('status-event', ticket, 'Done', '--json')]) {
        expect(result.status).toBe(1)
        expect(JSON.parse(result.stdout).error).toContain(`must be a ticket key such as PROJ-12, got "${ticket}"`)
      }
      await expect(stat(ledger())).rejects.toThrow()
    })

    it('refuses a style that does not hold with exit 2, and writes nothing', async () => {
      await style({ style: 'key', projectKey: 'proj' })
      for (const result of [record('7'), run('mark', 'PROJ-7', 'rework', '--json'), run('status-event', '7', 'Done', '--json')]) {
        expect(result.status).toBe(2)
        expect(JSON.parse(result.stdout).error).toContain('workflow.ticketKey.projectKey is not a project key')
      }
      await expect(stat(ledger())).rejects.toThrow()
    })
  })

  it('refuses outside a Git checkout: the ledger is kept in the Git directory of the clone', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'sf-agents-outcome-nogit-'))
    try {
      const result = spawnSync(process.execPath, [join(ROOT, 'bin/sf.js'), 'agents', 'outcome', 'record', '--provider', 'claude-code', '--tier', 'build', '--json'], {
        cwd: elsewhere,
        encoding: 'utf8',
        env: cleanEnv
      })
      expect(result.status).toBe(1)
      expect(JSON.parse(result.stdout).error).toContain('Git directory of the clone')
    } finally {
      await rm(elsewhere, { recursive: true, force: true })
    }
  })

  it('prices a model the project declared in routing.adjust.prices', async () => {
    await writeFile(
      join(project, '.saasfoundry.json'),
      JSON.stringify({
        version: 'test',
        projectName: 'outcome-demo',
        structure: 'cli',
        modules: { harness: { version: 4, agents: ['codex'], routing: { adjust: { prices: { 'gpt-6.1-sol': { input: '0.30', output: '1.20' } } } } } }
      })
    )
    const result = run(
      'record',
      '--provider',
      'codex',
      '--tier',
      'build',
      '--kind',
      'tests',
      '--model',
      'gpt-6.1-sol',
      '--input-tokens',
      '100000',
      '--output-tokens',
      '20000',
      '--outcome',
      'pass',
      '--json'
    )
    expect(JSON.parse(result.stdout).record.cost).toEqual({ amount: '0.05400000', currency: 'USD' })
  })

  describe('capture, run by the host hooks with the payload on stdin', () => {
    const FIXTURES = join(ROOT, 'src/__tests__/fixtures/delegation-capture')
    const capture = (host: string, input: string, ...extra: string[]) =>
      spawnSync(process.execPath, [join(ROOT, 'bin/sf.js'), 'agents', 'outcome', 'capture', '--host', host, ...extra], { cwd: project, encoding: 'utf8', env: cleanEnv, input })
    /** The route the session gets from `sf agents route --record`, whose id the delegate echoes. */
    const routeId = (kind: string, provider: string) => {
      const result = spawnSync(process.execPath, [join(ROOT, 'bin/sf.js'), 'agents', 'route', '--task', kind, '--provider', provider, '--ticket', '1035', '--record', '--no-trial', '--json'], {
        cwd: project,
        encoding: 'utf8',
        env: cleanEnv
      })
      return JSON.parse(result.stdout).routes[0].routeId as string
    }
    const payload = async (name: string, transcript: string, route: string) =>
      (await readFile(join(FIXTURES, name), 'utf8')).replaceAll('__CWD__', project).replaceAll('__TRANSCRIPT__', transcript).replaceAll('__ROUTE__', route)

    it('records a Claude Code SubagentStop silently, so the hook adds nothing to the agent output', async () => {
      const route = routeId('multi-file-feature', 'claude-code')
      const result = capture('claude-code', await payload('claude-subagent-stop.json', join(FIXTURES, 'claude-subagent.jsonl'), route))
      expect(result.status).toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe('')
      const written = await lines()
      expect(written.map((line) => line.type)).toEqual(['route', 'run'])
      expect(written[1]).toMatchObject({ type: 'run', host: 'claude-code', tier: 'build', route, ticket: 1035, taskKind: 'multi-file-feature', outcome: 'success', cost: { amount: '0.01174000' } })
    })

    // The hook output reaches the host (#1105): a stop without the closing line is answered with a block, exactly one JSON object on stdout.
    describe('a delegate that ended without its line', () => {
      const noLine = (route?: string) => payload('claude-subagent-stop-no-line.json', join(FIXTURES, 'claude-subagent.jsonl'), route ?? 'f'.repeat(20))

      it('prints exactly one JSON object, the block decision, and exits 0', async () => {
        const result = capture('claude-code', await noLine())
        expect(result.status).toBe(0)
        expect(result.stderr).toBe('')
        expect(result.stdout.endsWith('\n')).toBe(true)
        const printed = JSON.parse(result.stdout)
        expect(Object.keys(printed)).toEqual(['decision', 'reason'])
        expect(printed.decision).toBe('block')
        expect(printed.reason).toContain('SF-DELEGATION: <pass|fail> route=')
        // The stop is recorded with the question it asked
        expect((await lines())[0]).toMatchObject({ type: 'run', outcome: 'outcome-unknown', evidenceRefs: expect.arrayContaining(['no-sf-delegation-line', 'asked-for-sf-delegation-line']) })
      })

      it('asks once: the same stop seen again, and the stop that comes after the answer, print nothing', async () => {
        expect(capture('claude-code', await noLine()).stdout).not.toBe('')
        expect(capture('claude-code', await noLine()).stdout).toBe('')
        const route = routeId('multi-file-feature', 'claude-code')
        const answered = await payload('claude-subagent-stop.json', join(FIXTURES, 'claude-subagent.jsonl'), route)
        const result = capture('claude-code', answered)
        expect(result.status).toBe(0)
        expect(result.stdout).toBe('')
      })

      it('puts the decision in the versioned result on request, and still prints no second object', async () => {
        const result = capture('claude-code', await noLine(), '--json')
        expect(result.status).toBe(0)
        expect(JSON.parse(result.stdout)).toMatchObject({ outcomeVersion: 1, status: 'appended', decision: { decision: 'block', reason: expect.stringContaining('no SF-DELEGATION line') } })
      })

      it('asks a Codex delegate the same way', async () => {
        const text = (await readFile(join(FIXTURES, 'codex-subagent-stop-no-line.json'), 'utf8')).replaceAll('__CWD__', project).replaceAll('__TRANSCRIPT__', join(FIXTURES, 'codex-rollout.jsonl'))
        const result = capture('codex', text)
        expect(result.status).toBe(0)
        expect(JSON.parse(result.stdout)).toMatchObject({ decision: 'block' })
      })
    })

    it('records a Codex SubagentStop and prints the versioned result on request', async () => {
      const route = routeId('tests', 'codex')
      const result = capture('codex', await payload('codex-subagent-stop.json', join(FIXTURES, 'codex-rollout.jsonl'), route), '--json')
      expect(result.status).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({ outcomeVersion: 1, host: 'codex', status: 'appended', record: { provider: 'codex', taskKind: 'tests', metering: 'complete' } })
      // What the adjustment decided is printed, but the layer and the state it read are not
      expect(JSON.parse(result.stdout).project).toBeUndefined()
      expect(JSON.parse(result.stdout).state).toBeUndefined()
    })

    it('records a run with no route as censored: the delegate cannot name its own kind', async () => {
      const result = capture('claude-code', await payload('claude-subagent-stop.json', join(FIXTURES, 'claude-subagent.jsonl'), 'e'.repeat(20)))
      expect(result.status).toBe(0)
      expect((await lines())[0]).toMatchObject({ type: 'run', taskKind: null, ticket: null })
    })

    it('answers an event that is not a delegation with nothing and exit 0', async () => {
      const result = capture('claude-code', JSON.stringify({ hook_event_name: 'SessionStart', cwd: project }), '--json')
      expect(result.status).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({ status: 'ignored', reason: expect.stringContaining('not a delegation event') })
      await expect(stat(ledger())).rejects.toThrow()
    })

    it('never fails the host on a payload it cannot read: it says so on stderr and exits 0', () => {
      const result = capture('claude-code', 'not json at all')
      expect(result.status).toBe(0)
      expect(result.stderr).toContain('sf agents outcome capture: capture failed')
    })

    // The host hooks discard stderr: a failure that left no other trace would be invisible (#1105).
    describe('the capture error log', () => {
      const errorLog = () => join(project, '.git', 'saasfoundry', 'capture-errors.jsonl')
      const logged = async () =>
        (await readFile(errorLog(), 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))

      it('keeps a line for a payload it cannot read, prints nothing on stdout, and keeps the payload out of the log', async () => {
        const result = capture('claude-code', 'this is not json, last_assistant_message: secret')
        expect(result.status).toBe(0)
        expect(result.stdout).toBe('')
        const [entry] = await logged()
        expect(entry).toMatchObject({ v: 1, host: 'claude-code', event: 'unknown', stage: 'payload', message: 'the hook payload is not valid JSON' })
        expect(JSON.stringify(entry)).not.toContain('secret')
      })

      it('names the hook event of a payload that read, and logs a payload that is not an object', async () => {
        expect(capture('codex', '"just a string"').status).toBe(0)
        expect((await logged())[0]).toMatchObject({ host: 'codex', stage: 'ignored', message: 'the payload is not a JSON object' })
      })

      it('logs a tier the project never declared, and nothing for an event that is simply not a delegation', async () => {
        expect(capture('claude-code', JSON.stringify({ hook_event_name: 'SessionStart', cwd: project })).status).toBe(0)
        expect(capture('claude-code', JSON.stringify({ hook_event_name: 'SubagentStop', agent_type: 'Explore', cwd: project })).status).toBe(0)
        await expect(stat(errorLog())).rejects.toThrow()
        expect(capture('claude-code', JSON.stringify({ hook_event_name: 'SubagentStop', agent_type: 'sf-nowhere', cwd: project })).status).toBe(0)
        expect(await logged()).toEqual([expect.objectContaining({ event: 'SubagentStop', stage: 'ignored', message: 'tier nowhere is not declared for claude-code' })])
      })
    })

    it('fails only on a host it does not know', () => {
      const result = capture('gemini-cli', '{}')
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('--host must be claude-code or codex')
    })
  })

  it('fails closed on an invalid adjust block instead of recording over it', async () => {
    await writeFile(
      join(project, '.saasfoundry.json'),
      JSON.stringify({ version: 'test', projectName: 'outcome-demo', structure: 'cli', modules: { harness: { version: 4, routing: { adjust: { window: 1 } } } } })
    )
    const result = run('record', '--provider', 'claude-code', '--tier', 'build', '--json')
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout).error).toContain('Invalid modules.harness.routing')
  })
})
