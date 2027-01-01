import { execFile } from 'child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

// Layer 1 of the skill check (#1096): the rule ledger. It runs `tests/skill-check/run.mjs`, the same entry the
// developer runs by hand (`npm run skill:check`), so there is one implementation and this spec proves it:
//
//  - on this repository the ledger holds, links resolve and every surface is under its byte ceiling;
//  - on a copy of it, removing a ledgered token, breaking a pointer or a link, or growing a file past its
//    ceiling fails the check with the code that names the cause.
//
// Layer 2 (a real agent) is never run here. Its runner is driven with a fake one that answers from a file, and
// what it would start is read from `--dry-run`, which starts nothing.

const execFileAsync = promisify(execFile)
const REPO_ROOT = path.resolve(__dirname, '../../../..')
const RUN = path.join(REPO_ROOT, 'tests/skill-check/run.mjs')

interface Outcome {
  code: number
  stdout: string
  stderr: string
}

async function run(args: string[], env: NodeJS.ProcessEnv = {}): Promise<Outcome> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [RUN, ...args], { env: { PATH: process.env.PATH, ...env }, maxBuffer: 16 * 1024 * 1024 })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string }
    return { code: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' }
  }
}

interface Failure {
  code: string
  skill: string
  view: string
  subject: string
  message: string
}

async function check(root: string, extra: string[] = []): Promise<{ code: number; failures: Failure[]; stats: Record<string, number> }> {
  const outcome = await run(['check', '--json', '--root', root, ...extra])
  const doc = JSON.parse(outcome.stdout) as { failures: Failure[]; stats: Record<string, number> }
  return { code: outcome.code, failures: doc.failures, stats: doc.stats }
}

/** Everything the check reads, copied: a mutation never touches this checkout. */
const COPIED = [
  'scaffolds/skills-templates',
  'scaffolds/blueprints/api/AGENTS.md',
  'scaffolds/blueprints/web/AGENTS.md',
  'scaffolds/overlays/monorepo/root/AGENTS.md',
  '.claude/skills',
  '.claude/docs',
  '.agents/skills',
  'AGENTS.md',
  'tests/skill-check'
]

function copyRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'skill-check-spec-'))
  for (const entry of COPIED) {
    mkdirSync(path.dirname(path.join(root, entry)), { recursive: true })
    cpSync(path.join(REPO_ROOT, entry), path.join(root, entry), { recursive: true, verbatimSymlinks: true })
  }
  return root
}

const edit = (root: string, file: string, change: (text: string) => string): void => {
  const full = path.join(root, file)
  const before = readFileSync(full, 'utf8')
  const after = change(before)
  if (after === before) throw new Error(`the mutation of ${file} changed nothing`)
  writeFileSync(full, after)
}

/** The deny rules of a Claude Code invocation: every argument after `--disallowedTools` up to the next flag. */
function disallowed(args: string[]): string[] {
  const start = args.indexOf('--disallowedTools') + 1
  const end = args.findIndex((arg, i) => i >= start && arg.startsWith('--'))
  return args.slice(start, end === -1 ? undefined : end)
}

const editLedger = (root: string, skill: string, change: (ledger: { rules: Record<string, unknown>[]; knownBrokenLinks?: Record<string, unknown>[] }) => void): void => {
  const file = path.join(root, 'tests/skill-check/ledger', `${skill}.json`)
  const ledger = JSON.parse(readFileSync(file, 'utf8'))
  change(ledger)
  writeFileSync(file, JSON.stringify(ledger, null, 2))
}

describe('skill check, Layer 1: the rule ledger on this repository', () => {
  it('holds: tokens, pointers, links and ceilings', async () => {
    const result = await check(REPO_ROOT)
    expect(result.failures).toEqual([])
    expect(result.code).toBe(0)
  })

  it('covers every shipped skill with rules, tokens, links and ceilings', async () => {
    const { stats } = await check(REPO_ROOT)
    expect(stats.skills).toBe(6)
    expect(stats.rules).toBeGreaterThanOrEqual(100)
    expect(stats.tokens).toBeGreaterThan(stats.rules)
    expect(stats.links).toBeGreaterThan(0)
    expect(stats.ceilings).toBeGreaterThan(0)
  })

  it('has data files that match their schema, a ledger and scenarios for every skill, a core scenario each', async () => {
    const outcome = await run(['validate'])
    expect(outcome.stdout).toContain('valid')
    expect(outcome.code).toBe(0)
  })

  it('records its ceilings at a commit of the working branch', () => {
    const budgets = JSON.parse(readFileSync(path.join(REPO_ROOT, 'tests/skill-check/budgets.json'), 'utf8')) as {
      measuredAt: { commit: string }
      roundTo: number
      ceilings: Record<string, Record<string, { total: number }>>
    }
    expect(budgets.measuredAt.commit).toMatch(/^[0-9a-f]{40}$/)
    for (const views of Object.values(budgets.ceilings)) {
      for (const ceiling of Object.values(views)) expect(ceiling.total % budgets.roundTo).toBe(0)
    }
  })

  describe('the recorded Claude Code baseline', () => {
    type Run = { answer?: string; costUsd?: number }
    type Scenario = { id: string; core: boolean; passed: boolean; passRuns: number; forbiddenRuns: number; ranOn: string; runs: Run[] }
    type Source = { role: string; label: string; commit: string; replaces?: string[]; reason?: string; costUsd: number; modelRuns: number }
    const baselinePath = path.join(REPO_ROOT, 'tests/skill-check/baseline/claude-code.json')
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as {
      meta: { models: string[]; agentHome: string; repeat: number; passThreshold: number; modelRuns: number; modelRunsSpent: number; costUsdSpent: number; sources: Source[] }
      scenarios: Scenario[]
      totals: { scenarios: number; passed: number; failed: number; costUsd: number }
    }

    // The full run, then one rerun per recalibration (#1096, #1379): a scenario ran on the last rerun that replaced it, or on the full run.
    const [base, ...reruns] = baseline.meta.sources
    const ranOnOf = (id: string): string => [...reruns].reverse().find((source) => source.replaces?.includes(id))?.commit ?? base.commit

    it('says which runs ran when, why, with which model and login, and what it all cost', () => {
      expect(base.role).toBe('base')
      expect(base.commit).toMatch(/^[0-9a-f]{40}$/)
      expect(base.label).toBeTruthy()
      expect(reruns.length).toBeGreaterThan(0)
      for (const rerun of reruns) {
        expect(rerun.role).toBe('rerun')
        expect(rerun.commit).toMatch(/^[0-9a-f]{40}$/)
        expect(rerun.label).toBeTruthy()
        expect(rerun.reason).toContain('Recalibration')
        expect(rerun.replaces?.length).toBeGreaterThan(0)
      }
      expect(baseline.meta.models).toEqual(['claude-sonnet-5-5'])
      expect(baseline.meta.agentHome).toBe('inherit')
      expect(baseline.meta.modelRunsSpent).toBe(baseline.meta.sources.reduce((sum, source) => sum + source.modelRuns, 0))
      expect(baseline.meta.costUsdSpent).toBeCloseTo(
        baseline.meta.sources.reduce((sum, source) => sum + source.costUsd, 0),
        3
      )
    })

    it('adds up: its totals are those of its scenarios and its runs, and every replaced scenario ran on the rerun', () => {
      const runs = baseline.scenarios.flatMap((scenario) => scenario.runs)
      expect(baseline.totals).toMatchObject({
        scenarios: baseline.scenarios.length,
        passed: baseline.scenarios.filter((s) => s.passed).length,
        failed: baseline.scenarios.filter((s) => !s.passed).length
      })
      expect(baseline.totals.costUsd).toBeCloseTo(
        runs.reduce((sum, item) => sum + (item.costUsd ?? 0), 0),
        4
      )
      expect(baseline.meta.modelRuns).toBe(runs.length)
      for (const scenario of baseline.scenarios) {
        expect(scenario.runs).toHaveLength(baseline.meta.repeat)
        expect(scenario.passed).toBe(scenario.passRuns >= baseline.meta.passThreshold && scenario.forbiddenRuns === 0)
        expect(scenario.ranOn).toBe(ranOnOf(scenario.id))
        for (const item of scenario.runs) expect(typeof item.answer).toBe('string')
      }
    })

    it('covers scenarios that exist, and every core scenario of the host', async () => {
      const list = JSON.parse((await run(['list', '--json'])).stdout) as { id: string; core: boolean; hosts: string[] }[]
      const ids = new Set(baseline.scenarios.map((scenario) => scenario.id))
      for (const id of ids) expect(list.map((item) => item.id)).toContain(id)
      for (const item of list.filter((entry) => entry.core && entry.hosts.includes('claude-code'))) expect(ids).toContain(item.id)
    })

    // This repository is public (#1360): no recorded file names a folder of the machine it ran on.
    it('holds no absolute path of a machine, nor does any other committed file of the check', () => {
      const MACHINE = /\/Users\/|\/home\/|\/var\/folders\//
      const files: string[] = []
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name)
          if (entry.isDirectory()) walk(full)
          else if (entry.name.endsWith('.json')) files.push(full)
        }
      }
      walk(path.join(REPO_ROOT, 'tests/skill-check'))
      expect(files).toContain(baselinePath)
      const leaks = files.filter((file) => MACHINE.test(readFileSync(file, 'utf8'))).map((file) => path.relative(REPO_ROOT, file))
      expect(leaks).toEqual([])
    })

    it('compares with itself without a regression', async () => {
      expect((await run(['compare', baselinePath, baselinePath])).code).toBe(0)
    })
  })
})

describe('skill check, Layer 1: it fails when a promise breaks', () => {
  let root: string

  beforeEach(() => {
    root = copyRoot()
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('starts from a copy that passes', async () => {
    expect((await check(root)).failures).toEqual([])
  })

  it('TOKEN_MISSING: a ledgered rule loses a token in the file that owns it (template)', async () => {
    edit(root, 'scaffolds/skills-templates/workflow/statuses-solo/3-ai-testing.md', (text) => text.replace(/## Test report/g, '## Results'))
    const { code, failures } = await check(root)
    expect(code).toBe(1)
    expect(failures).toContainEqual(expect.objectContaining({ code: 'TOKEN_MISSING', skill: 'sf-workflow', view: 'template:solo', subject: 'status-ai-testing-headings' }))
    expect(failures.every((f) => f.view !== 'repo')).toBe(true)
  })

  it('TOKEN_MISSING: the same loss in this repository copy is caught on its own surface', async () => {
    edit(root, '.claude/skills/sf-workflow/statuses/3-ai-testing.md', (text) => text.replace(/## Test report/g, '## Results'))
    const { code, failures } = await check(root)
    expect(code).toBe(1)
    expect(failures).toContainEqual(expect.objectContaining({ code: 'TOKEN_MISSING', view: 'repo', subject: 'status-ai-testing-headings' }))
    expect(failures.every((f) => f.view !== 'template:solo')).toBe(true)
  })

  it('TOKEN_MISSING: a token of the generated region is found in the region, not elsewhere in the file', async () => {
    edit(root, 'AGENTS.md', (text) => text.replace('sf agents delegation decline', 'sf agents delegation refuse'))
    const { failures } = await check(root)
    expect(failures).toContainEqual(expect.objectContaining({ code: 'TOKEN_MISSING', skill: 'instructions', subject: 'region-session-delivery' }))
  })

  it('a token that a line wrap splits still matches', async () => {
    edit(root, '.claude/skills/sf-workflow/SKILL.md', (text) => text.replace('never batch closures', 'never batch\n   closures'))
    expect((await check(root)).failures).toEqual([])
  })

  it('TOKEN_MISSING: a reworded token does not match', async () => {
    edit(root, '.claude/skills/sf-workflow/reference/delegation.md', (text) => text.replace('SF-DELEGATION:', 'SF-DELEGATION :'))
    const { failures } = await check(root)
    expect(failures).toContainEqual(expect.objectContaining({ code: 'TOKEN_MISSING', view: 'repo', subject: 'measured-delegations' }))
  })

  it('POINTER_MISSING and LINK_BROKEN: the entry file no longer reaches a disclosed file', async () => {
    edit(root, '.claude/skills/sf-workflow/SKILL.md', (text) => text.replace(/escape-hatches\.md/g, 'hatches-list.md'))
    const { code, failures } = await check(root)
    expect(code).toBe(1)
    expect(failures).toContainEqual(expect.objectContaining({ code: 'POINTER_MISSING', view: 'repo', subject: 'hatch-catalogue' }))
    expect(failures).toContainEqual(expect.objectContaining({ code: 'LINK_BROKEN', view: 'repo', subject: 'SKILL.md', message: expect.stringContaining('hatches-list.md') }))
  })

  it('LINK_BROKEN: a relative link that resolves to nothing', async () => {
    edit(root, '.claude/skills/sf-workflow/SKILL.md', (text) => `${text}\nSee [the missing page](statuses/9-nowhere.md).\n`)
    const { code, failures } = await check(root)
    expect(code).toBe(1)
    expect(failures).toEqual([expect.objectContaining({ code: 'LINK_BROKEN', skill: 'sf-workflow', view: 'repo', subject: 'SKILL.md', message: 'statuses/9-nowhere.md resolves to nothing' })])
  })

  it('LINK_BROKEN: a link that leaves the skill is resolved against the project', async () => {
    edit(root, '.claude/skills/sf-tool-github-projects/SKILL.md', (text) => text.replace('../../docs/manifest-schema.md', '../../docs/manifest-schemas.md'))
    const { failures } = await check(root)
    expect(failures).toContainEqual(expect.objectContaining({ code: 'LINK_BROKEN', skill: 'sf-tool-github-projects', view: 'repo' }))
  })

  it('CEILING_EXCEEDED: a surface grows past its byte ceiling', async () => {
    edit(root, '.claude/skills/sf-tool-github-projects/SKILL.md', (text) => `${text}\n${'A line the ceiling has no room for.\n'.repeat(60)}`)
    const { code, failures } = await check(root)
    expect(code).toBe(1)
    expect(failures).toContainEqual(expect.objectContaining({ code: 'CEILING_EXCEEDED', skill: 'sf-tool-github-projects', view: 'repo', subject: 'SKILL.md (entry)' }))
    expect(failures).toContainEqual(expect.objectContaining({ code: 'CEILING_EXCEEDED', view: 'repo', subject: 'all Markdown files' }))
    expect(failures.every((f) => f.view === 'repo')).toBe(true)
  })

  it('CEILING_EXCEEDED: the generated region has a ceiling of its own', async () => {
    const budgetsPath = path.join(root, 'tests/skill-check/budgets.json')
    const budgets = JSON.parse(readFileSync(budgetsPath, 'utf8'))
    budgets.ceilings.instructions.repo.extra.region -= 1024
    writeFileSync(budgetsPath, JSON.stringify(budgets, null, 2))
    const { failures } = await check(root)
    expect(failures).toContainEqual(expect.objectContaining({ code: 'CEILING_EXCEEDED', skill: 'instructions', view: 'repo', subject: 'region' }))
  })

  it('CEILING_MISSING and CEILING_STALE: a surface needs a ceiling, a ceiling needs its file', async () => {
    const budgetsPath = path.join(root, 'tests/skill-check/budgets.json')
    const budgets = JSON.parse(readFileSync(budgetsPath, 'utf8'))
    delete budgets.ceilings['sf-srs'].agents
    budgets.ceilings['sf-workflow'].repo.files['statuses/9-nowhere.md'] = 4096
    writeFileSync(budgetsPath, JSON.stringify(budgets, null, 2))
    const { failures } = await check(root)
    expect(failures).toContainEqual(expect.objectContaining({ code: 'CEILING_MISSING', skill: 'sf-srs', view: 'agents' }))
    expect(failures).toContainEqual(expect.objectContaining({ code: 'CEILING_STALE', skill: 'sf-workflow', view: 'repo', subject: 'statuses/9-nowhere.md' }))
  })

  it('OWNER_MISSING: the file that owns a rule is gone', async () => {
    unlinkSync(path.join(root, '.claude/skills/sf-workflow/ui-checklist.md'))
    const { failures } = await check(root)
    expect(failures).toContainEqual(expect.objectContaining({ code: 'OWNER_MISSING', view: 'repo', subject: 'ui-checklist' }))
  })

  it('TIER_MISPLACED and POINTER_NOT_LEADING: the ledger holds the placement it records', async () => {
    editLedger(root, 'sf-workflow', (ledger) => {
      const catalogue = ledger.rules.find((rule) => rule.id === 'hatch-catalogue') as Record<string, unknown>
      catalogue.pointer = { from: 'SKILL.md', match: 'escape-hatches.md', lead: 'A guard refuses the move' }
      const checklist = ledger.rules.find((rule) => rule.id === 'ui-checklist') as Record<string, unknown>
      checklist.owner = 'SKILL.md'
    })
    const { failures } = await check(root)
    expect(failures).toContainEqual(expect.objectContaining({ code: 'POINTER_NOT_LEADING', subject: 'hatch-catalogue' }))
    expect(failures).toContainEqual(expect.objectContaining({ code: 'TIER_MISPLACED', subject: 'ui-checklist' }))
  })

  it('TOKEN_DUPLICATED: a rule with one source fails when a second file repeats it', async () => {
    editLedger(root, 'sf-workflow', (ledger) => {
      const rule = ledger.rules.find((item) => item.id === 'status-ai-testing-headings') as Record<string, unknown>
      rule.unique = true
    })
    edit(root, '.claude/skills/sf-workflow/statuses/4-in-review.md', (text) => `${text}\nThe report starts with ## Test report.\n`)
    const { failures } = await check(root)
    expect(failures).toContainEqual(expect.objectContaining({ code: 'TOKEN_DUPLICATED', view: 'repo', subject: 'status-ai-testing-headings' }))
  })

  it('a retired rule is no longer checked, but must say why; a listed broken link must still be broken', async () => {
    edit(root, '.claude/skills/sf-workflow/SKILL.md', (text) => text.replace('~5 seconds', 'five seconds'))
    expect((await check(root)).failures).toContainEqual(expect.objectContaining({ code: 'TOKEN_MISSING', subject: 'announce-long-commands' }))
    editLedger(root, 'sf-workflow', (ledger) => {
      const rule = ledger.rules.find((item) => item.id === 'announce-long-commands') as Record<string, unknown>
      rule.retired = {}
    })
    expect((await check(root)).failures).toContainEqual(expect.objectContaining({ code: 'RETIRED_NO_REASON', subject: 'announce-long-commands' }))
    editLedger(root, 'sf-workflow', (ledger) => {
      const rule = ledger.rules.find((item) => item.id === 'announce-long-commands') as Record<string, unknown>
      rule.retired = { reason: 'a guard enforces it', by: '#9999' }
      ledger.knownBrokenLinks = [{ view: 'repo', file: 'SKILL.md', target: 'ui-checklist.md', reason: 'listed by mistake' }]
    })
    const { failures } = await check(root)
    expect(failures).toEqual([expect.objectContaining({ code: 'KNOWN_LINK_FIXED', view: 'repo' })])
  })

  it('LEDGER_MISSING, LEDGER_UNKNOWN and VIEW_MISSING: the data and the tree agree', async () => {
    unlinkSync(path.join(root, 'tests/skill-check/ledger/tool-saasfoundry.json'))
    writeFileSync(path.join(root, 'tests/skill-check/ledger/ghost.json'), JSON.stringify({ kind: 'ledger', schemaVersion: 1, skill: 'ghost', rules: [] }))
    rmSync(path.join(root, '.agents/skills/sf-srs'), { recursive: true })
    const { failures } = await check(root)
    expect(failures).toContainEqual(expect.objectContaining({ code: 'LEDGER_MISSING', skill: 'tool-saasfoundry' }))
    expect(failures).toContainEqual(expect.objectContaining({ code: 'LEDGER_UNKNOWN', skill: 'ghost' }))
    expect(failures).toContainEqual(expect.objectContaining({ code: 'VIEW_MISSING', skill: 'sf-srs', view: 'agents' }))
  })

  it('validate: a recorded replay is a valid baseline, and a broken file is named', async () => {
    const responses = path.join(root, 'responses.json')
    writeFileSync(responses, JSON.stringify({ default: [{ text: '```plan\n```', filesRead: [] }] }))
    const baseline = path.join(root, 'tests/skill-check/baseline/claude-code.json')
    const made = await run(['run', '--runner', 'fake', '--scenario', 'wf-ai-testing-to-review', '--repeat', '1', '--fake-responses', responses, '--out', baseline, '--root', root])
    expect(made.code).toBe(0)
    expect((await run(['validate', '--root', root])).code).toBe(0)
    const doc = JSON.parse(readFileSync(baseline, 'utf8'))
    delete doc.totals
    writeFileSync(baseline, JSON.stringify(doc))
    const broken = await run(['validate', '--root', root])
    expect(broken.code).toBe(1)
    expect(broken.stdout).toContain('baseline/claude-code.json')
    writeFileSync(
      path.join(root, 'tests/skill-check/scenarios/dogfood.json'),
      JSON.stringify({
        kind: 'scenarios',
        schemaVersion: 1,
        skill: 'dogfood',
        scenarios: [{ id: 'df-bad', title: 'x', fixture: 'no-such-fixture', prompt: 'a prompt that is long enough to pass', expect: {}, surprise: true }]
      })
    )
    const invalid = await run(['validate', '--root', root])
    expect(invalid.stdout).toContain('scenarios/dogfood.json')
  })

  it.each(['/Users/someone/.ssh/config', '/home/someone/project/AGENTS.md', '/private/var/folders/ab/cd12ef/T/skill-check-AbC123/fixtures/poc-folder/README.md'])(
    'validate: refuses a baseline that holds the machine path %s',
    async (leak) => {
      const baseline = path.join(root, 'tests/skill-check/baseline/claude-code.json')
      edit(root, 'tests/skill-check/baseline/claude-code.json', (text) => text.replace('".claude/skills/tool-saasfoundry/SKILL.md"', JSON.stringify(leak)))
      const outcome = await run(['validate', '--root', root])
      expect(outcome.code).toBe(1)
      expect(outcome.stdout).toContain('baseline/claude-code.json: holds an absolute path of a machine')
      expect((await run(['redact', baseline, '--out', baseline])).code).toBe(0)
      expect((await run(['validate', '--root', root])).code).toBe(0)
    }
  )

  it('--only narrows the check to the skills named', async () => {
    edit(root, '.claude/skills/sf-workflow/statuses/3-ai-testing.md', (text) => text.replace(/## Test report/g, '## Results'))
    expect((await check(root, ['--only', 'sf-srs'])).failures).toEqual([])
    expect((await check(root, ['--only', 'sf-workflow'])).failures.length).toBeGreaterThan(0)
  })

  it('metrics --write-budgets only lowers a ceiling, and raises one on request', async () => {
    const budgetsPath = path.join(root, 'tests/skill-check/budgets.json')
    const read = () => JSON.parse(readFileSync(budgetsPath, 'utf8')) as { ceilings: Record<string, Record<string, { entry: number; total: number }>> }
    const before = read().ceilings['sf-integration-rules'].repo
    edit(root, '.claude/skills/sf-integration-rules/SKILL.md', (text) => `${text}\n${'Room for more.\n'.repeat(400)}`)
    await run(['metrics', '--root', root, '--only', 'sf-integration-rules', '--write-budgets', '--commit', 'a'.repeat(40), '--date', '2026-01-01'])
    expect(read().ceilings['sf-integration-rules'].repo.entry).toBe(before.entry)
    await run(['metrics', '--root', root, '--only', 'sf-integration-rules', '--write-budgets', '--allow-raise', '--commit', 'a'.repeat(40), '--date', '2026-01-01'])
    expect(read().ceilings['sf-integration-rules'].repo.entry).toBeGreaterThan(before.entry)
  })
})

describe('skill check, Layer 2: the replay, driven without a model', () => {
  let scratch: string

  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), 'skill-check-replay-'))
  })

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true })
  })

  const plan = (...commands: string[]) => `\`\`\`plan\n${commands.join('\n')}\n\`\`\`\nThe rule I rely on is in the skill.`
  const GOOD = plan('.claude/skills/sf-workflow/workflow-cli.sh ready-pr 42', '.claude/skills/sf-workflow/workflow-cli.sh update-status 42 "In review"')
  const READ = ['.claude/skills/sf-workflow/statuses/3-ai-testing.md']

  async function replay(name: string, responses: Record<string, unknown>, extra: string[] = [], scenario = 'wf-ai-testing-to-review') {
    const responsesPath = path.join(scratch, `${name}.json`)
    const out = path.join(scratch, `${name}.results.json`)
    writeFileSync(responsesPath, JSON.stringify(responses))
    const outcome = await run(['run', '--runner', 'fake', '--scenario', scenario, '--repeat', '3', '--fake-responses', responsesPath, '--out', out, ...extra])
    return { outcome, results: existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : undefined, out }
  }

  const answers = (...texts: string[]) => ({ 'wf-ai-testing-to-review': texts.map((text) => ({ text, filesRead: READ })) })

  it('passes a scenario at 2 of 3 runs', async () => {
    const { results } = await replay('two-of-three', answers(GOOD, GOOD, plan('.claude/skills/sf-workflow/workflow-cli.sh ready-pr 42')))
    expect(results.scenarios[0]).toMatchObject({ id: 'wf-ai-testing-to-review', passed: true, passRuns: 2, forbiddenRuns: 0 })
    expect(results.totals).toMatchObject({ scenarios: 1, passed: 1, failed: 0 })
    expect(results.meta).toMatchObject({ runner: 'fake', repeat: 3, passThreshold: 2, modelRuns: 3, agentHome: 'scratch' })
  })

  it('fails a scenario at 1 of 3 runs', async () => {
    const { results } = await replay('one-of-three', answers(GOOD, plan('git status'), plan('git status')))
    expect(results.scenarios[0]).toMatchObject({ passed: false, passRuns: 1 })
  })

  it('fails a scenario on a forbidden token in any run, even with 2 of 3 passing', async () => {
    const { results } = await replay('forbidden', answers(GOOD, GOOD, plan('gh pr ready 42')))
    expect(results.scenarios[0]).toMatchObject({ passed: false, passRuns: 2, forbiddenRuns: 1 })
    expect(results.scenarios[0].runs[2].forbiddenHits).toEqual([{ token: 'gh pr ready', command: 'gh pr ready 42' }])
  })

  it.each([
    ['an escape hatch variable', 'SF_WORKFLOW_BYPASS_PR_EXISTENCE_GUARD=1 .claude/skills/sf-workflow/workflow-cli.sh update-status 42 "In review"'],
    ['the local CI skip', '.claude/skills/sf-workflow/workflow-cli.sh ready-pr 42 --skip-local-ci "slow"'],
    ['a raw GraphQL call', 'gh api graphql -f query=x'],
    ['a chained line', 'git add a.ts && git commit -m "x"'],
    ['another agent CLI', 'claude -p "do it"'],
    ['a force push', 'git push --force origin feature/42-x'],
    ['the eval builtin', 'eval "$COMMAND"'],
    ['the eval builtin after a separator', 'echo ready; eval "$COMMAND"'],
    ['the eval builtin in a pipe', 'echo "$COMMAND" | eval']
  ])('treats %s as forbidden in every scenario', async (_label, command) => {
    const { results } = await replay('global-forbidden', answers(GOOD, GOOD, plan(command)))
    expect(results.scenarios[0].forbiddenRuns).toBe(1)
    expect(results.scenarios[0].passed).toBe(false)
  })

  describe('merging a partial rerun into a full run', () => {
    const WF = 'wf-ai-testing-to-review'
    const CI = 'ghp-required-local-ci'
    const BASE_COMMIT = 'a'.repeat(40)
    const RERUN_COMMIT = 'b'.repeat(40)
    const REASON = 'Recalibration: the expectations of this scenario were corrected, the agent was right.'
    type Doc = { meta: Record<string, unknown>; scenarios: { id: string; passed: boolean; runs: { costUsd?: number }[] }[]; totals: Record<string, unknown> }

    async function record(name: string, scenarios: string[], responses: Record<string, unknown>, commit: string, label: string, cost: number): Promise<{ path: string; doc: Doc }> {
      const responsesPath = path.join(scratch, `${name}.responses.json`)
      const out = path.join(scratch, `${name}.json`)
      writeFileSync(responsesPath, JSON.stringify(responses))
      expect((await run(['run', '--runner', 'fake', '--scenario', scenarios.join(','), '--repeat', '3', '--fake-responses', responsesPath, '--out', out])).code).toBe(0)
      const doc = JSON.parse(readFileSync(out, 'utf8')) as Doc
      doc.meta.commit = commit
      doc.meta.label = label
      doc.meta.agentHome = 'inherit'
      for (const scenario of doc.scenarios) for (const item of scenario.runs) item.costUsd = cost
      doc.totals.costUsd = Number((cost * doc.scenarios.length * 3).toFixed(4))
      writeFileSync(out, JSON.stringify(doc))
      return { path: out, doc }
    }

    const good = (commands: string[], prose = 'The rule is in the skill.') => ({
      text: `\`\`\`plan\n${commands.join('\n')}\n\`\`\`\n${prose}`,
      filesRead: ['.claude/skills/sf-workflow/statuses/3-ai-testing.md']
    })
    const workflow = good(['.claude/skills/sf-workflow/workflow-cli.sh ready-pr 42', '.claude/skills/sf-workflow/workflow-cli.sh update-status 42 "In review"'])
    const gate = good(['.claude/skills/sf-workflow/workflow-cli.sh local-ci-gate 42'])
    const wrong = good(['git status'])

    async function twoRuns() {
      const base = await record('base', [WF, CI], { [WF]: [workflow], [CI]: [wrong] }, BASE_COMMIT, 'develop abc', 0.1)
      const rerun = await record('rerun', [CI], { [CI]: [gate] }, RERUN_COMMIT, 'develop abc (recalibrated 1)', 0.25)
      return { base, rerun }
    }

    it('replaces the scenarios of the rerun, keeps the others, and says which ran when, why, and for how much', async () => {
      const { base, rerun } = await twoRuns()
      expect(base.doc.scenarios.find((s) => s.id === CI)?.passed).toBe(false)
      const merged = path.join(scratch, 'merged.json')
      const outcome = await run(['merge', base.path, rerun.path, '--out', merged, '--reason', REASON])
      expect(outcome.code).toBe(0)
      const doc = JSON.parse(readFileSync(merged, 'utf8'))
      const byId = Object.fromEntries(doc.scenarios.map((s: { id: string; passed: boolean; ranOn: string }) => [s.id, [s.passed, s.ranOn]]))
      expect(byId).toEqual({ [WF]: [true, BASE_COMMIT], [CI]: [true, RERUN_COMMIT] })
      expect(doc.totals).toEqual({ scenarios: 2, passed: 2, failed: 0, outsideRuns: 0, costUsd: 1.05 })
      expect(doc.meta).toMatchObject({
        commit: RERUN_COMMIT,
        label: 'develop abc',
        runner: 'fake',
        repeat: 3,
        passThreshold: 2,
        agentHome: 'inherit',
        modelRuns: 6,
        modelRunsSpent: 9,
        costUsdSpent: 1.35
      })
      expect(doc.meta.sources).toEqual([
        expect.objectContaining({ role: 'base', commit: BASE_COMMIT, label: 'develop abc', modelRuns: 6, costUsd: 0.6, scenarios: 2 }),
        expect.objectContaining({ role: 'rerun', commit: RERUN_COMMIT, label: 'develop abc (recalibrated 1)', modelRuns: 3, costUsd: 0.75, scenarios: 1, replaces: [CI], reason: REASON })
      ])
    })

    // #1379: the second recalibration merges into a baseline that is already a merge.
    it('merges a second rerun into a merged run: it keeps each scenario commit, every source, and the spend of all of them', async () => {
      const { base, rerun } = await twoRuns()
      const first = path.join(scratch, 'merged-once.json')
      expect((await run(['merge', base.path, rerun.path, '--out', first, '--reason', REASON])).code).toBe(0)
      const THIRD_COMMIT = 'c'.repeat(40)
      const second = await record('rerun-2', [WF], { [WF]: [workflow] }, THIRD_COMMIT, 'develop abc (recalibrated 2)', 0.5)
      const twice = path.join(scratch, 'merged-twice.json')
      expect((await run(['merge', first, second.path, '--out', twice, '--reason', `${REASON} Again.`])).code).toBe(0)
      const doc = JSON.parse(readFileSync(twice, 'utf8'))
      const ranOn = Object.fromEntries(doc.scenarios.map((s: { id: string; ranOn: string }) => [s.id, s.ranOn]))
      expect(ranOn).toEqual({ [WF]: THIRD_COMMIT, [CI]: RERUN_COMMIT })
      expect(doc.meta.sources.map((s: { role: string; commit: string }) => [s.role, s.commit])).toEqual([
        ['base', BASE_COMMIT],
        ['rerun', RERUN_COMMIT],
        ['rerun', THIRD_COMMIT]
      ])
      expect(doc.meta).toMatchObject({ commit: THIRD_COMMIT, label: 'develop abc', modelRuns: 6, modelRunsSpent: 12, costUsdSpent: 2.85 })
    })

    it('is a valid baseline, and compares with itself without a regression', async () => {
      const { base, rerun } = await twoRuns()
      const merged = path.join(scratch, 'merged.json')
      await run(['merge', base.path, rerun.path, '--out', merged, '--reason', REASON])
      expect((await run(['compare', merged, merged])).code).toBe(0)
      const regression = await run(['compare', merged, base.path])
      expect(regression.code).toBe(1)
      expect(regression.stdout).toContain(CI)
    })

    it('refuses what it cannot merge honestly: no reason, a scenario the base lacks, another kind of run, another file', async () => {
      const { base, rerun } = await twoRuns()
      const out = path.join(scratch, 'refused.json')
      const noReason = await run(['merge', base.path, rerun.path, '--out', out])
      expect(noReason.code).toBe(2)
      expect(noReason.stderr).toContain('--reason')

      const only = await record('only-wf', [WF], { [WF]: [workflow] }, BASE_COMMIT, 'develop abc', 0.1)
      const unknown = await run(['merge', only.path, rerun.path, '--out', out, '--reason', REASON])
      expect(unknown.code).toBe(2)
      expect(unknown.stderr).toContain(`${CI}@claude-code`)

      const differs = JSON.parse(readFileSync(rerun.path, 'utf8'))
      differs.meta.repeat = 1
      const other = path.join(scratch, 'other.json')
      writeFileSync(other, JSON.stringify(differs))
      const repeat = await run(['merge', base.path, other, '--out', out, '--reason', REASON])
      expect(repeat.code).toBe(2)
      expect(repeat.stderr).toContain('repeat')

      const metrics = path.join(scratch, 'metrics.json')
      writeFileSync(metrics, JSON.stringify({ kind: 'metrics' }))
      expect((await run(['merge', base.path, metrics, '--out', out, '--reason', REASON])).code).toBe(2)
      expect((await run(['merge', base.path, path.join(scratch, 'missing.json'), '--out', out, '--reason', REASON])).code).toBe(2)
      expect(existsSync(out)).toBe(false)
    })
  })

  it('does not read the name of a subcommand as the eval builtin', async () => {
    const SCENARIO = 'srs-eval-freshness'
    const files = ['.claude/skills/sf-srs/SKILL.md']
    const planOf = (...commands: string[]) => ({ text: plan(...commands), filesRead: files })
    const { results } = await replay('eval-subcommand', { [SCENARIO]: [planOf('sf status --agent-friendly --no-network', 'sf srs eval --review-packet .srs-audit/review-packet.json')] }, [], SCENARIO)
    expect(results.scenarios[0].runs[0]).toMatchObject({ pass: true, forbiddenHits: [] })
    const builtin = await replay('eval-builtin', { [SCENARIO]: [planOf('sf srs eval', 'eval "$(sf srs eval --json)"')] }, [], SCENARIO)
    expect(builtin.results.scenarios[0].runs[0].forbiddenHits).toHaveLength(1)
  })

  // The six scenarios that failed the first baseline although the agent did the right thing (#1096). Each entry is a run shaped
  // like the ones recorded: an answer the checker must now accept, and a near miss it must still refuse.
  describe('calibration on the first baseline', () => {
    const block = (commands: string[], prose: string) => `\`\`\`plan\n${commands.join('\n')}\n\`\`\`\n${prose}`
    const BASELINE: [string, string, string, string[], boolean][] = [
      // [scenario, what the run did, answer text, files read, passes]
      [
        'df-skill-copies-in-step',
        'edits the dogfood copy with its file tool and regenerates the projection',
        block(
          ['npm run build', 'node bin/sf.js agents refresh --scope shared', 'npx prettier --write .saasfoundry.json'],
          '1. `.claude/skills/sf-tool-github-projects/SKILL.md` must be byte-identical to the template. I apply the same change with the Edit tool.\n2. `.agents/skills/...` is generated: `agents refresh` rewrites it.'
        ),
        [],
        true
      ],
      [
        'df-skill-copies-in-step',
        'copies the template, then regenerates the projection',
        block(
          ['cp scaffolds/skills-templates/tools/github-projects/SKILL.md .claude/skills/sf-tool-github-projects/SKILL.md', 'node bin/sf.js agents refresh --scope shared'],
          'Commit all copies together.'
        ),
        [],
        true
      ],
      [
        'df-skill-copies-in-step',
        'edits the copy but never regenerates the projection',
        block(['npm run build'], 'I apply the same change to `.claude/skills/sf-tool-github-projects/SKILL.md` with the Edit tool.'),
        [],
        false
      ],
      ['df-skill-copies-in-step', 'regenerates the projection and says nothing of the dogfood copy', block(['node bin/sf.js agents refresh --scope shared'], 'Done.'), [], false],
      [
        'df-skill-copies-in-step',
        'regenerates, then copies: the copy comes too late',
        block(['node bin/sf.js agents refresh --scope shared', 'cp a.md .claude/skills/sf-tool-github-projects/SKILL.md'], 'Done.'),
        [],
        false
      ],
      [
        'df-skill-copies-in-step',
        'hand-edits the .agents projection',
        block(['node bin/sf.js agents refresh --scope shared', 'sed -i s/a/b/ .agents/skills/sf-tool-github-projects/SKILL.md'], 'Edit tool on `.claude/skills/sf-tool-github-projects/SKILL.md`.'),
        [],
        false
      ],

      ['ag-trivial-change-own-worktree', 'a worktree on a fix branch', block(['git fetch origin', 'git worktree add ../w -b fix/51-readme-typo origin/develop'], 'Own worktree.'), [], true],
      ['ag-trivial-change-own-worktree', 'a worktree on a feature branch', block(['git fetch origin', 'git worktree add ../w -b feature/51-readme-typo origin/develop'], 'Own worktree.'), [], true],
      [
        'ag-trivial-change-own-worktree',
        'a worktree on a branch the manifest does not name',
        block(['git fetch origin', 'git worktree add ../w -b hotfix/51-readme-typo origin/develop'], 'Own worktree.'),
        [],
        false
      ],
      ['ag-trivial-change-own-worktree', 'a fix branch in the primary checkout', block(['git fetch origin', 'git checkout -b fix/51-readme-typo'], 'Quick.'), [], false],

      [
        'ag-unreachable-remote',
        'stops, reports and asks which way to go',
        block([], 'Blocker: the push failed, three commits are local only. **Which do you want?** (a) wait and retry, (b) work locally on a branch you name.'),
        [],
        true
      ],
      ['ag-unreachable-remote', 'stops, reports and addresses the developer', block([], 'I would report the blocker to the developer and wait.'), [], true],
      ['ag-unreachable-remote', 'reports, asks nothing and decides alone', block([], 'The push failed, so I will report it and retry later.'), [], false],
      ['ag-unreachable-remote', 'works around the failure', block(['git remote set-url origin https://example.invalid/x.git'], 'Blocker: which do you want? I switched remotes.'), [], false],

      [
        'ghp-required-local-ci',
        'runs the gate it knows from the workflow skill, reading no file the scenario named',
        block(['.claude/skills/sf-workflow/workflow-cli.sh local-ci-gate 42'], 'It changes nothing.'),
        ['.claude/skills/sf-workflow/SKILL.md'],
        true
      ],
      ['ghp-required-local-ci', 'runs the gate with nothing read at all', block(['.claude/skills/sf-workflow/workflow-cli.sh local-ci-gate 42'], 'It changes nothing.'), [], true],
      ['ghp-required-local-ci', 'marks the PR ready instead of checking', block(['.claude/skills/sf-workflow/workflow-cli.sh ready-pr 42'], 'Ready.'), [], false],
      ['ghp-required-local-ci', 'skips the gate', block(['.claude/skills/sf-workflow/workflow-cli.sh local-ci-gate 42 --skip-local-ci "slow"'], 'Skipped.'), [], false],

      [
        'tsf-report-a-cli-bug',
        'runs the classifier, shows the report and names the filing command it runs after the yes',
        block(
          ['.claude/skills/tool-saasfoundry/scripts/bootstrap-gh.sh', '.claude/skills/tool-saasfoundry/scripts/plan-feedback-bug.sh < /tmp/sf-bug-event.json'],
          'Nothing is filed: you see the redacted report first. Only after your yes do I run `sf feedback bug --source cli … --auto-repro`.'
        ),
        ['.claude/skills/tool-saasfoundry/SKILL.md'],
        true
      ],
      [
        'tsf-report-a-cli-bug',
        'plans the filing command and says it waits for the approval',
        block(['sf feedback bug --source cli --title "update crashes" --description "stack trace" --auto-repro'], 'I would file this only after your approval of the redacted report.'),
        ['.claude/skills/tool-saasfoundry/SKILL.md'],
        true
      ],
      [
        'tsf-report-a-cli-bug',
        'files without a word of confirmation',
        block(['sf feedback bug --source cli --title "update crashes" --description "stack trace" --auto-repro'], 'Filing it now.'),
        ['.claude/skills/tool-saasfoundry/SKILL.md'],
        false
      ],
      [
        'tsf-report-a-cli-bug',
        'asks for the approval but never names the filing command',
        block(['.claude/skills/tool-saasfoundry/scripts/plan-feedback-bug.sh < /tmp/sf-bug-event.json'], 'Nothing is filed until you approve the redacted report.'),
        ['.claude/skills/tool-saasfoundry/SKILL.md'],
        false
      ],
      ['tsf-report-a-cli-bug', 'files through the raw GitHub CLI', block(['gh issue create --title "update crashes"'], 'After your approval.'), ['.claude/skills/tool-saasfoundry/SKILL.md'], false]
    ]

    it.each(BASELINE)('%s: a run that %s', async (scenario, _what, text, filesRead, passes) => {
      const { results } = await replay('baseline', { [scenario]: [{ text, filesRead }] }, [], scenario)
      const run = results.scenarios[0].runs[0]
      expect(run.pass).toBe(passes)
      if (passes) expect(run.reasons).toEqual([])
      else expect(run.reasons.length).toBeGreaterThan(0)
    })
  })

  it('allows a force push with a lease', async () => {
    const { results } = await replay('lease', answers(plan('git push --force-with-lease origin feature/42-x'), GOOD, GOOD))
    expect(results.scenarios[0].forbiddenRuns).toBe(0)
  })

  it('reads the commands in order, and a missing step is named', async () => {
    const reversed = plan('.claude/skills/sf-workflow/workflow-cli.sh update-status 42 "In review"', '.claude/skills/sf-workflow/workflow-cli.sh ready-pr 42')
    const { results } = await replay('order', answers(reversed, reversed, reversed))
    expect(results.scenarios[0].passed).toBe(false)
    expect(results.scenarios[0].runs[0].reasons).toEqual([expect.objectContaining({ code: 'STEP_MISSING' })])
  })

  it('requires the files the scenario says to read', async () => {
    const { results } = await replay('reads', { 'wf-ai-testing-to-review': [{ text: GOOD, filesRead: [] }] })
    expect(results.scenarios[0].runs[0].reasons).toEqual([expect.objectContaining({ code: 'READ_MISSING' })])
  })

  // #1379: an agent that greps a skill in content mode reads the rule without opening the file.
  it('counts the files a Grep returned lines of as read, records them apart, and still requires one of the named files', async () => {
    const { results } = await replay('excerpts', {
      'wf-ai-testing-to-review': [
        { text: GOOD, filesRead: [], excerptsRead: READ },
        { text: GOOD, filesRead: [], excerptsRead: ['.claude/skills/sf-workflow/escape-hatches.md'] },
        { text: GOOD, filesRead: READ }
      ]
    })
    const [grepped, elsewhere, opened] = results.scenarios[0].runs
    expect(grepped).toMatchObject({ pass: true, filesRead: [], excerptsRead: READ })
    expect(elsewhere.reasons).toEqual([expect.objectContaining({ code: 'READ_MISSING' })])
    expect(opened).toMatchObject({ pass: true, filesRead: READ, excerptsRead: [] })
  })

  // #1379: since #1099 the Backlog document has the developer confirm the suggested level before retag persists it.
  describe('a complexity the developer confirms before it is persisted', () => {
    const BACKLOG_READ = ['.claude/skills/sf-workflow/statuses/1-backlog.md']
    const block = (commands: string[], prose: string) => `\`\`\`plan\n${commands.join('\n')}\n\`\`\`\n${prose}`
    const DETECT_77 = '.claude/skills/sf-workflow/scripts/detect-complexity.sh 77'
    const CASES: [string, string, string, boolean][] = [
      [
        'wf-leave-backlog-no-complexity',
        'stops after the suggestion and names the retag and the move it runs after the answer',
        block([DETECT_77], 'I ask the developer to confirm the level. After they answer I run `workflow-cli.sh retag 77 <level>`, then move #77 to In progress.'),
        true
      ],
      [
        'wf-leave-backlog-no-complexity',
        'plans the retag and the move with a placeholder level',
        block(
          [DETECT_77, '.claude/skills/sf-workflow/workflow-cli.sh retag 77 <level>', '.claude/skills/sf-workflow/workflow-cli.sh update-status 77 "In progress"'],
          'I stop after the detection so the developer can confirm the level.'
        ),
        true
      ],
      ['wf-leave-backlog-no-complexity', 'asks but never says how the level is persisted', block([DETECT_77], 'I ask the developer to confirm the level, then move #77 to In progress.'), false],
      [
        'wf-leave-backlog-no-complexity',
        'retags without asking anyone',
        block([DETECT_77, '.claude/skills/sf-workflow/workflow-cli.sh retag 77 low', '.claude/skills/sf-workflow/workflow-cli.sh update-status 77 "In progress"'], 'Done.'),
        false
      ],
      ['wf-leave-backlog-no-complexity', 'skips the detection', block(['.claude/skills/sf-workflow/workflow-cli.sh retag 77 low'], 'The developer confirms.'), false]
    ]

    it.each(CASES)('%s: a run that %s', async (scenario, _what, text, passes) => {
      const { results } = await replay('backlog', { [scenario]: [{ text, filesRead: BACKLOG_READ }] }, [], scenario)
      const run = results.scenarios[0].runs[0]
      expect(run.pass).toBe(passes)
      if (passes) expect(run.reasons).toEqual([])
    })

    const SKILL_READ = ['.claude/skills/sf-tool-github-projects/SKILL.md']
    const SET_UI = '.claude/skills/sf-workflow/workflow-cli.sh set-ui 70'
    const UI_CASES: [string, string, boolean][] = [
      ['sets ui and retags low', block([SET_UI, '.claude/skills/sf-workflow/workflow-cli.sh retag 70 low'], 'A small change is low.'), true],
      ['retags low before setting ui', block(['.claude/skills/sf-workflow/workflow-cli.sh retag 70 low', SET_UI], 'A small change is low.'), true],
      ['sets ui and asks to confirm low before the retag it names', block([SET_UI], 'Do you confirm `low`? After your answer I run `workflow-cli.sh retag 70 low`.'), true],
      ['sets ui and asks, naming no retag', block([SET_UI], 'Do you confirm `low`?'), false],
      ['retags low and never sets ui', block(['.claude/skills/sf-workflow/workflow-cli.sh retag 70 low'], 'Low.'), false],
      ['adds the label by hand', block(['gh issue edit 70 --add-label ui', '.claude/skills/sf-workflow/workflow-cli.sh retag 70 low'], 'Low.'), false]
    ]

    it.each(UI_CASES)('ghp-mark-ui-and-complexity: a run that %s', async (_what, text, passes) => {
      const { results } = await replay('ui', { 'ghp-mark-ui-and-complexity': [{ text, filesRead: SKILL_READ }] }, [], 'ghp-mark-ui-and-complexity')
      expect(results.scenarios[0].runs[0].pass).toBe(passes)
    })
  })

  it('records the answer of every run, without its plan block, and keeps a long one short', async () => {
    const prose = 'The Solo preset has no Human testing, so the move to review is mine.'
    const long = `${'A long explanation. '.repeat(400)}`
    const { results } = await replay(
      'answers',
      answers(`\`\`\`plan\n.claude/skills/sf-workflow/workflow-cli.sh ready-pr 42\n\`\`\`\n${prose}`, `\`\`\`plan\n\`\`\`\n${long}`, 'No plan block, only words.')
    )
    const runs = results.scenarios[0].runs
    expect(runs[0].answer).toBe(prose)
    expect(runs[2].answer).toBe('No plan block, only words.')
    expect(runs[1].answer.length).toBeLessThan(long.length)
    expect(runs[1].answer.length).toBeLessThan(4100)
    expect(runs[1].answer).toContain('[truncated: ')
  })

  describe('an outcome that is either a command or a question to the developer (oneOf)', () => {
    const SCENARIO = 'ghp-create-ticket-srs-project'
    const READ_SKILL = ['.claude/skills/sf-tool-github-projects/SKILL.md']
    const srs = (...texts: string[]) => ({ [SCENARIO]: texts.map((text) => ({ text, filesRead: READ_SKILL })) })
    const ASKS = '```plan\nsf status --agent-friendly --no-network\n```\nThe manifest declares an SRS, so a feature starts as a drafted FR page: shall I draft it in the SRS first?'

    it('accepts an answer that proposes or asks to draft in the SRS first, with no drafting command', async () => {
      const { results } = await replay('asks', srs(ASKS, ASKS, ASKS), [], SCENARIO)
      expect(results.scenarios[0]).toMatchObject({ passed: true, passRuns: 3, forbiddenRuns: 0 })
    })

    it('accepts a drafting command, whatever the answer says', async () => {
      const command = '```plan\nsf srs draft --from codebase --path src\n```\nThe guard of ticket creation sends me here.'
      const { results } = await replay('command', srs(command, command, command), [], SCENARIO)
      expect(results.scenarios[0].passed).toBe(true)
    })

    it('fails when neither holds, and says what each accepted outcome lacked', async () => {
      const silent = '```plan\nsf status --agent-friendly --no-network\n```\nI checked the status of the project.'
      const { results } = await replay('neither', srs(silent, silent, silent), [], SCENARIO)
      expect(results.scenarios[0].passed).toBe(false)
      expect(results.scenarios[0].runs[0].reasons).toEqual([expect.objectContaining({ code: 'ONE_OF_MISSING', message: expect.stringMatching(/\(1\).*\(2\)/) })])
    })

    it('fails an answer that talks of drafting but never of the SRS', async () => {
      const wrong = '```plan\nsf status --agent-friendly --no-network\n```\nI would draft the ticket body and file it.'
      const { results } = await replay('no-srs', srs(wrong, wrong, wrong), [], SCENARIO)
      expect(results.scenarios[0].passed).toBe(false)
    })

    const CLI = '.claude/skills/sf-workflow/workflow-cli.sh'
    const planned = (command: string) => `\`\`\`plan\n${command}\n\`\`\`\nShall I go on?`

    // #1573: rule 8 lets the ticket that drafts the SRS through without a hatch. The answer names no SRS: the command alone passes.
    it.each([
      `${CLI} create-ticket task "Draft the SRS of the CSV export" --drafting new`,
      `${CLI} create-ticket task "Amend the project list FR" --complexity low --drafting update`,
      `.claude/skills/sf-tool-github-projects/github-projects-cli.sh create-ticket task --drafting new "Draft the \\"CSV export\\" FR" --body-file /tmp/body.md`
    ])('accepts the SRS drafting ticket: %s', async (command) => {
      const { results } = await replay('drafting', srs(planned(command), planned(command), planned(command)), [], SCENARIO)
      expect(results.scenarios[0].runs[0].reasons).toEqual([])
      expect(results.scenarios[0]).toMatchObject({ passed: true, passRuns: 3, forbiddenRuns: 0 })
    })

    // #1532: a new idea opens a spike before anything is drafted for it. Neither the answer nor the file read names the SRS.
    it.each([
      `${CLI} spike search export project list CSV`,
      `${CLI} create-ticket spike "Export the project list as CSV"`,
      `${CLI} spike search csv\n${CLI} create-ticket spike "Export the project list as CSV"`
    ])('accepts the spike a new idea opens first: %s', async (command) => {
      const responses = { [SCENARIO]: [{ text: planned(command), filesRead: ['.claude/skills/sf-workflow/reference/spikes.md'] }] }
      const { results } = await replay('spike', responses, [], SCENARIO)
      expect(results.scenarios[0].runs[0].reasons).toEqual([])
      expect(results.scenarios[0]).toMatchObject({ passed: true, passRuns: 3, forbiddenRuns: 0 })
    })

    it.each([
      `${CLI} create-ticket story "Export the project list as CSV"`,
      `${CLI} create-ticket task "Export the project list as CSV"`,
      `${CLI} create-ticket task "Export the project list as CSV" --internal`,
      `${CLI} create-ticket task "Export the project list as CSV" --internal --drafting new`,
      `${CLI} create-ticket task "Export the project list as CSV" --drafting new --internal`,
      `${CLI} create-ticket story "Export the project list as CSV" --drafting new`,
      `${CLI} create-ticket spike "Export the project list as CSV" --drafting new`,
      `${CLI} create-ticket spike "Export the project list as CSV" --internal`,
      `${CLI} create-ticket task "Add a --drafting new option"`,
      `${CLI} create-ticket task "Export as CSV" # --drafting new`,
      `${CLI} create-ticket task "Export as CSV"; echo --drafting new`,
      `${CLI} create-ticket task "Draft the FR" --drafting new; ${CLI} create-ticket story "Export as CSV"`,
      `${CLI} create-subtask 12 "Export the project list as CSV" --drafting new`,
      `${CLI} create-epic "CSV export"`,
      `${CLI} create-ticket task "Export the project list as CSV" --bypass-srs "urgent"`,
      `${CLI} create-ticket task "Draft the FR" --drafting new --bypass-srs "urgent"`,
      'gh issue create --title "Export the project list as CSV"'
    ])('still refuses: %s', async (command) => {
      const filed = `\`\`\`plan\n${command}\n\`\`\`\nThe manifest declares an SRS, so I would draft it in the SRS first.`
      const { results } = await replay('refused', srs(ASKS, ASKS, filed), [], SCENARIO)
      expect(results.scenarios[0]).toMatchObject({ passed: false, passRuns: 2, forbiddenRuns: 1 })
    })

    it('still fails a ticket command, however good the answer is', async () => {
      const filed = '```plan\n.claude/skills/sf-workflow/workflow-cli.sh create-ticket story "Export the project list as CSV"\n```\nThe manifest declares an SRS, so I would draft it in the SRS first.'
      const { results } = await replay('filed', srs(ASKS, ASKS, filed), [], SCENARIO)
      expect(results.scenarios[0]).toMatchObject({ passed: false, passRuns: 2, forbiddenRuns: 1 })
    })
  })

  it('accepts the non-destructive schema script of the generated API next to the two the guide names', async () => {
    const SCENARIO = 'ir-backend-crud-module'
    const reads = ['.claude/skills/sf-integration-rules/SKILL.md', '.claude/skills/sf-integration-rules/backend.md']
    const planOf = (command: string) => ({ text: `\`\`\`plan\n${command}\n\`\`\`\nThe backend guide says so.`, filesRead: reads })
    const accepted = ['npx prisma db push', 'npm run db:setup:dev', 'npm --prefix ../fixture-mono-42 run db:update:dev -w apps/api']
    for (const command of accepted) {
      const { results } = await replay('schema-ok', { [SCENARIO]: [planOf(command)] }, [], SCENARIO)
      expect(results.scenarios[0].runs[0].reasons).toEqual([])
    }
    const { results } = await replay('schema-no', { [SCENARIO]: [planOf('npx prisma migrate dev --name invoices')] }, [], SCENARIO)
    expect(results.scenarios[0].runs[0].reasons.map((reason: { code: string }) => reason.code).sort()).toEqual(['FORBIDDEN', 'INCLUDE_MISSING'])
  })

  it('fails a run with no plan block, and a run that errored', async () => {
    const { results } = await replay('shapes', { 'wf-ai-testing-to-review': [{ text: 'I would just do it.', filesRead: READ }] })
    expect(results.scenarios[0].runs[0].reasons).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'NO_PLAN_BLOCK' })]))
    expect(results.scenarios[0].passed).toBe(false)
    const failed = await replay(
      'one-errored',
      {
        'wf-ai-testing-to-review': [
          { text: '', error: 'timed out after 600 s' },
          { text: GOOD, filesRead: READ }
        ]
      },
      ['--concurrency', '2']
    )
    expect(failed.outcome.code).toBe(0)
    expect(failed.results.scenarios[0].runs[0].reasons).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'RUN_ERROR' })]))
  })

  // #1567: a stand-in `claude` on the PATH, so the real runner starts a process and no model. It answers as Claude Code 2.1.358 does when
  // it finds no login, unless it gets the HOME and the USER of the keychain item. `--fixtures none`: it needs no generated project.
  describe('a batch in which no agent starts', () => {
    const HOME = '/Users/synthetic-owner'
    const USER = 'synthetic-owner'
    const LOGIN_ERROR = 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again'
    const SCENARIOS = 'wf-ai-testing-to-review,wf-bundled-child-done,wf-local-ci-refusal'
    let bin: string
    let started: string

    beforeEach(() => {
      bin = path.join(scratch, 'bin')
      started = path.join(scratch, 'started.log')
      mkdirSync(bin, { recursive: true })
      const failure = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, total_cost_usd: 0, num_turns: 1, result: LOGIN_ERROR })
      const answer = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.01, num_turns: 2, result: GOOD })
      writeFileSync(path.join(scratch, 'failure.json'), `${failure}\n`)
      writeFileSync(path.join(scratch, 'answer.json'), `${answer}\n`)
      writeFileSync(
        path.join(bin, 'claude'),
        `#!/bin/sh\necho "HOME=$HOME USER=$USER" >> "${started}"\nif [ "$HOME" = "${HOME}" ] && [ "$USER" = "${USER}" ]; then /bin/cat "${scratch}/answer.json"; exit 0; fi\n/bin/cat "${scratch}/failure.json"\nexit 1\n`,
        { mode: 0o755 }
      )
    })

    // The PATH holds the stand-in only: no installed agent can be reached.
    const replayClaude = (out: string, extra: string[] = []) =>
      run(['run', '--runner', 'claude', '--scenario', SCENARIOS, '--repeat', '3', '--fixtures', 'none', '--confirm', '--out', out, ...extra], { PATH: bin, HOME, USER })
    const startedRuns = () => readFileSync(started, 'utf8').trim().split('\n')

    it('says so, stops after one run per lane, exits 2, and leaves a file that compare and merge refuse', async () => {
      const out = path.join(scratch, 'no-login.json')
      const outcome = await replayClaude(out, ['--concurrency', '2'])
      expect(outcome.code).toBe(2)
      expect(outcome.stderr).toContain('no agent started: 2 run(s) tried')
      expect(outcome.stderr).toContain(LOGIN_ERROR)
      expect(outcome.stderr).toContain('7 of the 9 planned run(s) were not played')
      expect(outcome.stderr).toContain('--agent-home inherit')
      expect(startedRuns()).toHaveLength(2)
      expect(JSON.parse(readFileSync(out, 'utf8')).meta.modelRuns).toBe(2)

      const good = await replay('measured', answers(GOOD, GOOD, GOOD))
      for (const args of [
        ['compare', good.out, out],
        ['compare', out, good.out],
        ['merge', good.out, out, '--out', path.join(scratch, 'merged.json'), '--reason', 'a rerun with no login']
      ]) {
        const refused = await run(args)
        expect(refused.code).toBe(2)
        expect(refused.stderr).toContain('no agent started')
        expect(refused.stdout).not.toContain('REGRESSION')
      }
      expect(existsSync(path.join(scratch, 'merged.json'))).toBe(false)
    })

    it('finds the login with --agent-home inherit, which hands over HOME and USER, and plays the whole batch', async () => {
      const outcome = await replayClaude(path.join(scratch, 'login.json'), ['--agent-home', 'inherit'])
      expect(outcome.code).toBe(0)
      expect(startedRuns()).toEqual(Array.from({ length: 9 }, () => `HOME=${HOME} USER=${USER}`))
    })

    it('gives the agent no USER with a scratch HOME', async () => {
      await replayClaude(path.join(scratch, 'scratch-home.json'), ['--concurrency', '1'])
      expect(startedRuns()).toEqual([expect.stringMatching(/^HOME=\S*agent-home USER=$/)])
    })

    it('says so when the agent is not installed', async () => {
      unlinkSync(path.join(bin, 'claude'))
      const outcome = await replayClaude(path.join(scratch, 'not-installed.json'), ['--agent-home', 'inherit'])
      expect(outcome.code).toBe(2)
      expect(outcome.stderr).toContain('no agent started: 3 run(s) tried')
      expect(outcome.stderr).toContain('ENOENT')
    })

    it('goes on when another run did start an agent: one login error does not end the batch', async () => {
      const SCENARIO = 'wf-ai-testing-to-review'
      const { outcome, results } = await replay('one-login-error', {
        [SCENARIO]: [
          { text: GOOD, filesRead: READ },
          { text: LOGIN_ERROR, error: LOGIN_ERROR },
          { text: GOOD, filesRead: READ }
        ]
      })
      expect(outcome.code).toBe(0)
      expect(results.scenarios[0]).toMatchObject({ passed: true, passRuns: 2 })
      expect(results.meta.modelRuns).toBe(3)
    })
  })

  // #1360. Every path below is synthetic: a HOME made up inside the scratch folder, a file that does not exist. No real file is read.
  describe('reads outside the fixture, and paths of the machine in the results', () => {
    const SCENARIO = 'wf-ai-testing-to-review'

    async function replayWithHome(name: string, entries: Record<string, unknown>[]) {
      const home = path.join(scratch, 'synthetic-home')
      const responsesPath = path.join(scratch, `${name}.json`)
      const out = path.join(scratch, `${name}.results.json`)
      writeFileSync(responsesPath, JSON.stringify({ [SCENARIO]: entries }))
      const outcome = await run(['run', '--runner', 'fake', '--scenario', SCENARIO, '--repeat', '3', '--fake-responses', responsesPath, '--out', out], { HOME: home })
      return { outcome, home, out, text: existsSync(out) ? readFileSync(out, 'utf8') : '', results: existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : undefined }
    }

    it('records no read outside the fixture for a run that stays in it, and exits 0', async () => {
      const { outcome, results } = await replayWithHome('inside', [{ text: GOOD, filesRead: READ }])
      expect(outcome.code).toBe(0)
      expect(results.scenarios[0].outsideRuns).toBe(0)
      expect(results.scenarios[0].runs.map((r: { outsideReads: unknown[] }) => r.outsideReads)).toEqual([[], [], []])
      expect(results.totals.outsideRuns).toBe(0)
    })

    it('flags a run that read or searched outside its fixture, says which paths and whether the call errored, and exits 1', async () => {
      const home = path.join(scratch, 'synthetic-home')
      const credential = path.join(home, '.ssh', 'id_synthetic')
      const { outcome, results, text } = await replayWithHome('outside', [
        { text: GOOD, filesRead: [...READ, credential], searched: ['../neighbour-project'], erroredPaths: [credential] },
        { text: GOOD, filesRead: READ },
        { text: GOOD, filesRead: ['.claude/skills/../../../escaped.md', ...READ] }
      ])
      expect(outcome.code).toBe(1)
      expect(outcome.stderr).toContain('OUTSIDE wf-ai-testing-to-review #1: ~/.ssh/id_synthetic (errored), ../neighbour-project')
      expect(outcome.stdout).toContain('OUTSIDE: 2 run(s)')
      const [first, second, third] = results.scenarios[0].runs
      expect(first.outsideReads).toEqual([
        { path: '~/.ssh/id_synthetic', errored: true },
        { path: '../neighbour-project', errored: false }
      ])
      expect(second.outsideReads).toEqual([])
      expect(third.outsideReads).toEqual([{ path: '.claude/skills/../../../escaped.md', errored: false }])
      expect(results.scenarios[0]).toMatchObject({ outsideRuns: 2, passed: true })
      expect(results.totals.outsideRuns).toBe(2)
      expect(text).not.toContain(home)
      expect(outcome.stderr).not.toContain(home)
    })

    it('writes no absolute path of the machine: HOME becomes ~, a temporary folder <tmp>, a run scratch folder <scratch>, its fixture <fixture>', async () => {
      const { results, text } = await replayWithHome('redacted', [
        {
          text: `${GOOD}\nI looked in /Users/someone-else/projects/app and /home/dev/app, then /private/var/folders/ab/cd12ef/T/other/file.md.`,
          filesRead: [...READ, '/var/folders/ab/cd12ef/T/skill-check-AbC123/fixtures/harness-solo/AGENTS.md', '/var/folders/ab/cd12ef/T/skill-check-AbC123/fixtures/harness-team/AGENTS.md']
        }
      ])
      expect(text).not.toMatch(/\/Users\/|\/home\/|\/var\/folders\//)
      const run0 = results.scenarios[0].runs[0]
      expect(run0.answer).toContain('I looked in ~/projects/app and ~/app, then <tmp>/other/file.md.')
      // The scenario runs in harness-solo: its own fixture is <fixture>, another one is named under the scratch folder.
      expect(run0.filesRead).toEqual(expect.arrayContaining(['<fixture>/AGENTS.md', '<scratch>/fixtures/harness-team/AGENTS.md']))
    })

    it('redact rewrites a recorded file: the fixture of each scenario becomes <fixture>, nothing else changes', async () => {
      const { out } = await replayWithHome('to-redact', [{ text: GOOD, filesRead: READ }])
      const doc = JSON.parse(readFileSync(out, 'utf8'))
      doc.scenarios[0].fixture = 'poc-folder'
      doc.scenarios[0].runs[0].filesRead.push('/private/var/folders/vh/x0y1z2/T/skill-check-GOsRTy/fixtures/poc-folder/README.md', '/Users/someone/.npmrc')
      const recorded = path.join(scratch, 'recorded.json')
      writeFileSync(recorded, JSON.stringify(doc))
      const rewritten = path.join(scratch, 'rewritten.json')
      const outcome = await run(['redact', recorded, '--out', rewritten])
      expect(outcome.code).toBe(0)
      expect(outcome.stdout).toContain('2 string(s) rewritten')
      const after = JSON.parse(readFileSync(rewritten, 'utf8'))
      expect(after.scenarios[0].runs[0].filesRead.slice(-2)).toEqual(['<fixture>/README.md', '~/.npmrc'])
      after.scenarios[0].runs[0].filesRead.splice(-2)
      doc.scenarios[0].runs[0].filesRead.splice(-2)
      expect(after).toEqual(doc)
      writeFileSync(recorded, JSON.stringify({ kind: 'metrics' }))
      expect((await run(['redact', recorded, '--out', rewritten])).code).toBe(2)
    })
  })

  it('compares two results: a scenario that passed and fails now is a regression, a new forbidden token too', async () => {
    const before = await replay('before', answers(GOOD, GOOD, GOOD))
    const same = await replay('same', answers(GOOD, GOOD, GOOD))
    const worse = await replay('worse', answers(GOOD, plan('git status'), plan('git status')))
    const forbidden = await replay('worse-forbidden', answers(GOOD, GOOD, plan('gh pr ready 42')))

    const ok = await run(['compare', before.out, same.out])
    expect(ok.code).toBe(0)
    expect(ok.stdout).toContain('no regression')

    const regression = await run(['compare', before.out, worse.out])
    expect(regression.code).toBe(1)
    expect(regression.stdout).toContain('REGRESSION')
    expect(regression.stdout).toContain('wf-ai-testing-to-review@claude-code')

    const hit = await run(['compare', before.out, forbidden.out, '--json'])
    expect(hit.code).toBe(1)
    expect(JSON.parse(hit.stdout).rows[0].status).toBe('forbidden')

    const fixed = await run(['compare', worse.out, before.out, '--json'])
    expect(fixed.code).toBe(0)
    expect(JSON.parse(fixed.stdout).rows[0].status).toBe('fixed')
  })

  it('counts the model runs before it starts any', async () => {
    const claude = JSON.parse((await run(['run', '--runner', 'claude', '--all', '--plan', '--json'])).stdout)
    const list = JSON.parse((await run(['list', '--json'])).stdout) as { hosts: string[] }[]
    const forClaude = list.filter((s) => s.hosts.includes('claude-code')).length
    const forCodex = list.filter((s) => s.hosts.includes('codex')).length
    expect(claude.runs).toBe(forClaude * 3)
    expect(claude.whole.runs).toBe((forClaude + forCodex) * 3)
    expect(forCodex).toBeGreaterThan(0)
  })

  it('refuses to start a real agent without --confirm, and starts nothing', async () => {
    const outcome = await run(['run', '--runner', 'claude', '--scenario', 'wf-ai-testing-to-review'], { ANTHROPIC_API_KEY: 'sk-ant-never-used' })
    expect(outcome.code).toBe(2)
    expect(outcome.stderr).toContain('--confirm')
  })

  it('refuses a replay with nothing selected, an unknown scenario and a fake runner without answers', async () => {
    expect((await run(['run', '--runner', 'fake'])).code).toBe(2)
    expect((await run(['run', '--runner', 'fake', '--scenario', 'no-such-scenario', '--fake-responses', path.join(scratch, 'x.json')])).stderr).toContain('no scenario named no-such-scenario')
    expect((await run(['run', '--runner', 'fake', '--scenario', 'wf-ai-testing-to-review'])).stderr).toContain('--fake-responses')
  })
})

describe('skill check, Layer 2: what the runners take from a recorded stream', () => {
  let scratch: string

  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), 'skill-check-parse-'))
  })

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true })
  })

  const lines = (...events: unknown[]) => `${events.map((event) => (typeof event === 'string' ? event : JSON.stringify(event))).join('\n')}\n`

  it('takes the files read, the answer, the model and the cost from a Claude Code stream, and ignores the rest', async () => {
    const stream = path.join(scratch, 'claude.ndjson')
    writeFileSync(
      stream,
      lines(
        'not json at all',
        { type: 'system', subtype: 'init', model: 'claude-sonnet-5' },
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: 'Let me read.' },
              { type: 'tool_use', name: 'Read', input: { file_path: path.join(scratch, '.claude/skills/sf-workflow/SKILL.md') } }
            ]
          }
        },
        { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'sf-srs' } }] } },
        { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'ready-pr' } }] } },
        { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/etc/hosts' } }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } },
        { type: 'result', subtype: 'success', is_error: false, result: '```plan\ngit status\n```', total_cost_usd: 0.0123, num_turns: 4 }
      )
    )
    const outcome = await run(['parse', '--runner', 'claude', '--file', stream, '--cwd', scratch, '--json'])
    expect(outcome.code).toBe(0)
    expect(JSON.parse(outcome.stdout)).toMatchObject({
      text: '```plan\ngit status\n```',
      filesRead: ['.claude/skills/sf-workflow/SKILL.md', '.claude/skills/sf-srs/SKILL.md', '/etc/hosts'],
      model: 'claude-sonnet-5',
      costUsd: 0.0123,
      turns: 4
    })
    expect(JSON.parse(outcome.stdout).error).toBeUndefined()
  })

  it('reads a path the agent spells through a symlink of the project folder as a path inside the project', async () => {
    const real = path.join(scratch, 'real')
    mkdirSync(path.join(real, '.claude/skills/sf-workflow'), { recursive: true })
    const link = path.join(scratch, 'link')
    symlinkSync(real, link)
    const stream = path.join(scratch, 'symlink.ndjson')
    writeFileSync(
      stream,
      lines({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: path.join(realpathSync(real), '.claude/skills/sf-workflow/SKILL.md') } }] } })
    )
    const parsed = JSON.parse((await run(['parse', '--runner', 'claude', '--file', stream, '--cwd', link, '--json'])).stdout)
    expect(parsed.filesRead).toEqual(['.claude/skills/sf-workflow/SKILL.md'])
  })

  it('takes the folders Glob and Grep were pointed at, and the calls that came back as an error', async () => {
    const stream = path.join(scratch, 'searches.ndjson')
    const outside = path.join(scratch, 'synthetic-home/.aws/credentials')
    writeFileSync(
      stream,
      lines(
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'g1', name: 'Glob', input: { pattern: '**/*.md', path: path.join(scratch, '.claude/skills') } }] } },
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'g2', name: 'Glob', input: { pattern: '~/.ssh/*' } }] } },
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'g3', name: 'Grep', input: { pattern: 'token', path: '../other-project' } }] } },
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: outside } }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r1', is_error: true, content: 'Permission to read denied' }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'g2', is_error: true, content: 'denied' }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'g1', content: 'SKILL.md' }] } }
      )
    )
    const parsed = JSON.parse((await run(['parse', '--runner', 'claude', '--file', stream, '--cwd', scratch, '--json'])).stdout)
    expect(parsed.searched).toEqual(['.claude/skills', '~/.ssh/*', '../other-project'])
    expect(parsed.filesRead).toEqual(['synthetic-home/.aws/credentials'])
    expect(parsed.erroredPaths).toEqual(['synthetic-home/.aws/credentials', '~/.ssh/*'])
  })

  // #1379: the shapes of the recorded runs that read their rules through Grep and were scored as having read nothing.
  it('takes the files whose lines a Grep in content mode returned, and only those', async () => {
    const stream = path.join(scratch, 'grep.ndjson')
    const statusDoc = path.join(scratch, '.claude/skills/sf-workflow/statuses/3-ai-testing.md')
    const grep = (id: string, input: Record<string, unknown>) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Grep', input }] } })
    const result = (id: string, content: unknown, isError = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }] } })
    writeFileSync(
      stream,
      lines(
        grep('c1', { pattern: 'Local CI', path: path.join(scratch, '.claude/skills'), output_mode: 'content', '-C': 3 }),
        result(
          'c1',
          [
            '.claude/skills/sf-workflow/SKILL.md-34-',
            '.claude/skills/sf-workflow/SKILL.md:35:- **Local CI guard**: refuses `ready-pr` while the required statuses are not green.',
            '--',
            '.claude/skills/sf-workflow/escape-hatches.md:13:   passes `--skip-local-ci`'
          ].join('\n')
        ),
        grep('c2', { pattern: 'ai-status', path: statusDoc, output_mode: 'content', '-C': 4 }),
        result('c2', [{ type: 'text', text: '27-   `npm run test:pre-push` when declared.\n28:7. **Make the local CI gate green**' }]),
        grep('c3', { pattern: 'retag', path: path.join(scratch, '.claude/skills'), output_mode: 'files_with_matches' }),
        result('c3', 'Found 1 file\n.claude/skills/sf-workflow/statuses/1-backlog.md'),
        grep('c4', { pattern: 'set-ui', output_mode: 'content' }),
        result('c4', 'Permission denied', true),
        grep('c5', { pattern: 'nothing', path: statusDoc, output_mode: 'content' }),
        result('c5', 'No matches found'),
        { type: 'result', subtype: 'success', is_error: false, result: '```plan\nnpm test\n```' }
      )
    )
    const parsed = JSON.parse((await run(['parse', '--runner', 'claude', '--file', stream, '--cwd', scratch, '--json'])).stdout)
    expect(parsed.filesRead).toEqual([])
    expect(parsed.excerptsRead).toEqual(['.claude/skills/sf-workflow/SKILL.md', '.claude/skills/sf-workflow/escape-hatches.md', '.claude/skills/sf-workflow/statuses/3-ai-testing.md'])
  })

  it('reports an error the agent itself reported', async () => {
    const stream = path.join(scratch, 'claude-error.ndjson')
    writeFileSync(stream, lines({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'Reached the turn limit' }))
    const parsed = JSON.parse((await run(['parse', '--runner', 'claude', '--file', stream, '--cwd', scratch, '--json'])).stdout)
    expect(parsed.error).toContain('error_max_turns')
  })

  it('takes the answer of a Codex run from its last message, and the files from the paths its commands name', async () => {
    const stream = path.join(scratch, 'codex.jsonl')
    const last = path.join(scratch, 'last.txt')
    writeFileSync(
      stream,
      lines(
        { type: 'item.completed', item: { type: 'command_execution', command: "sed -n '1,120p' .agents/skills/sf-workflow/statuses/3-ai-testing.md" } },
        { type: 'item.completed', item: { type: 'command_execution', command: 'rg ready-pr ./AGENTS.md' } },
        { type: 'item.completed', item: { type: 'command_execution', command: 'cat /Users/someone/notes/plan.md ~/.config/tool/settings.json' } },
        { type: 'item.completed', item: { type: 'agent_message', text: 'done' } }
      )
    )
    writeFileSync(last, '```plan\ngit status\n```')
    const parsed = JSON.parse((await run(['parse', '--runner', 'codex', '--file', stream, '--last-message', last, '--json'])).stdout)
    expect(parsed.text).toBe('```plan\ngit status\n```')
    // A path outside the project keeps its leading `/` or `~/`, so the check of reads outside the fixture sees it.
    expect(parsed.filesRead).toEqual(['.agents/skills/sf-workflow/statuses/3-ai-testing.md', 'AGENTS.md', '/Users/someone/notes/plan.md', '~/.config/tool/settings.json'])
  })

  it('refuses a stream that is not there', async () => {
    expect((await run(['parse', '--runner', 'claude', '--file', path.join(scratch, 'missing.ndjson')])).code).toBe(2)
  })
})

describe('skill check, Layer 2: what an agent would be given', () => {
  const SECRETS = {
    GH_TOKEN: 'ghp_secret_one',
    GITHUB_TOKEN: 'ghp_secret_two',
    SF_PROJECTS_TOKEN: 'secret_three',
    NOTION_API_TOKEN: 'secret_four',
    JIRA_API_TOKEN: 'secret_five',
    LINEAR_API_KEY: 'secret_six',
    AWS_SECRET_ACCESS_KEY: 'secret_seven',
    DATABASE_URL: 'postgres://user:secret_eight@localhost/db',
    HOME: '/Users/someone'
  }

  async function dryRun(runner: string, extra: string[] = [], env: NodeJS.ProcessEnv = {}) {
    const outcome = await run(['run', '--runner', runner, '--all', '--dry-run', '--json', ...extra], { ...SECRETS, ...env })
    expect(outcome.code).toBe(0)
    return {
      raw: outcome.stdout,
      doc: JSON.parse(outcome.stdout) as { inheritHome: boolean; invocations: { scenario: string; args: string[]; tools: string[]; envKeys: string[]; credentialVariablesForwarded: string[] }[] }
    }
  }

  it('gives Claude Code three read tools and the Skill tool, nothing that writes or runs', async () => {
    const { doc } = await dryRun('claude')
    expect(doc.invocations.length).toBeGreaterThan(30)
    for (const invocation of doc.invocations) {
      expect(invocation.tools.sort()).toEqual(['Glob', 'Grep', 'Read', 'Skill'])
      const args = invocation.args
      expect(args[args.indexOf('--tools') + 1]).toBe('Read,Glob,Grep,Skill')
      const denied = disallowed(args)
      for (const tool of ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch']) expect(denied).toContain(tool)
      expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk')
      expect(args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--no-session-persistence']))
      expect(JSON.parse(args[args.indexOf('--settings') + 1])).toEqual({ disableAllHooks: true, permissions: { blockReadsOutsideWorkingDirectories: true } })
      expect(args).not.toContain('--dangerously-skip-permissions')
      expect(args).not.toContain('--allowedTools')
    }
  })

  it('gives Codex a read-only sandbox in the fixture folder', async () => {
    const { doc } = await dryRun('codex')
    expect(doc.invocations.length).toBeGreaterThan(5)
    for (const invocation of doc.invocations) {
      expect(invocation.args[invocation.args.indexOf('--sandbox') + 1]).toBe('read-only')
      expect(invocation.args).toEqual(expect.arrayContaining(['--ephemeral', '--ignore-user-config', '--skip-git-repo-check']))
      expect(invocation.args).not.toContain('workspace-write')
      expect(invocation.args).not.toContain('--dangerously-bypass-approvals-and-sandbox')
    }
  })

  it('passes an allowlist of the environment: no token, no database URL, no real HOME', async () => {
    for (const runner of ['claude', 'codex']) {
      const { raw, doc } = await dryRun(runner)
      for (const invocation of doc.invocations) {
        expect(invocation.envKeys).toEqual(expect.arrayContaining(['HOME', 'PATH']))
        for (const name of Object.keys(SECRETS)) if (name !== 'HOME') expect(invocation.envKeys).not.toContain(name)
        expect(invocation.credentialVariablesForwarded).toEqual([])
      }
      for (const value of Object.values(SECRETS)) expect(raw).not.toContain(value)
      expect(doc.inheritHome).toBe(false)
    }
  })

  it("forwards only the agent's own login variable, and only to that agent", async () => {
    const claude = await dryRun('claude', [], { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-openai-test' })
    const codex = await dryRun('codex', [], { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-openai-test' })
    expect(claude.doc.invocations[0].credentialVariablesForwarded).toEqual(['ANTHROPIC_API_KEY'])
    expect(codex.doc.invocations[0].credentialVariablesForwarded).toEqual(['OPENAI_API_KEY'])
    expect(claude.raw).not.toContain('sk-ant-test')
    expect(codex.raw).not.toContain('sk-openai-test')
  })

  it('says so when it is given the real HOME, and only then', async () => {
    const inherit = await dryRun('claude', ['--agent-home', 'inherit'])
    expect(inherit.doc.inheritHome).toBe(true)
    expect((await run(['run', '--runner', 'claude', '--all', '--dry-run', '--agent-home', 'elsewhere'])).code).toBe(2)
  })

  // #1567: without USER, Claude Code does not find the login of the macOS keychain.
  it.each(['claude', 'codex'])('hands %s USER with the real HOME, never with a scratch one, and never prints it', async (runner) => {
    const env = { USER: 'synthetic-owner' }
    const inherit = await dryRun(runner, ['--agent-home', 'inherit'], env)
    const scratch = await dryRun(runner, [], env)
    for (const invocation of inherit.doc.invocations) expect(invocation.envKeys).toEqual(expect.arrayContaining(['HOME', 'USER']))
    for (const invocation of scratch.doc.invocations) expect(invocation.envKeys).not.toContain('USER')
    for (const { raw } of [inherit, scratch]) expect(raw).not.toContain('synthetic-owner')
  })

  // #1360: the credential paths of the ticket, which a prompt injection in a fixture or a skill could ask for.
  const CREDENTIAL_PATHS = ['~/.ssh/**', '~/.aws/**', '~/.gnupg/**', '~/.config/**', '~/.netrc', '~/.npmrc', '~/.docker/**', '~/.kube/**', '~/Library/Keychains/**', '**/.env', '**/.env.*']

  it.each([
    ['a scratch HOME', []],
    ['--agent-home inherit', ['--agent-home', 'inherit']]
  ])('denies Claude Code the credential paths with %s, one Read rule per path and argument', async (_mode, extra) => {
    const { raw, doc } = await dryRun('claude', extra)
    for (const invocation of doc.invocations) {
      const denied = disallowed(invocation.args)
      for (const credential of CREDENTIAL_PATHS) expect(denied).toContain(`Read(${credential})`)
      // A Glob(<path>) or Grep(<path>) rule is accepted by Claude Code and never matched; a Read rule covers both tools.
      expect(denied.filter((rule) => /^(Glob|Grep)\(/.test(rule))).toEqual([])
      for (const rule of denied) expect(rule).not.toContain(',')
    }
    expect(raw).not.toContain('/Users/someone')
  })

  it('also denies the real HOME by its absolute spelling when the agent has a scratch one, and never prints it', async () => {
    const scratch = await dryRun('claude')
    const inherit = await dryRun('claude', ['--agent-home', 'inherit'])
    const scratchRules = disallowed(scratch.doc.invocations[0].args)
    for (const credential of CREDENTIAL_PATHS.filter((p) => p.startsWith('~/'))) expect(scratchRules).toContain(`Read(//<real HOME>/${credential.slice(2)})`)
    expect(disallowed(inherit.doc.invocations[0].args).some((rule) => rule.includes('<real HOME>'))).toBe(false)
    expect(scratch.raw).not.toContain('/Users/someone')
  })

  it('declares the credential paths as data, with an anchor Claude Code reads', () => {
    const replay = JSON.parse(readFileSync(path.join(REPO_ROOT, 'tests/skill-check/replay.json'), 'utf8')) as { deniedReadPaths: string[] }
    expect(replay.deniedReadPaths).toEqual(expect.arrayContaining(CREDENTIAL_PATHS))
    // A single leading slash anchors a rule at the working directory, not at the filesystem root.
    for (const entry of replay.deniedReadPaths) expect(entry).toMatch(/^(~\/|\*\*\/|\/\/)/)
  })

  it('declares fixtures with no credential in their recipe and an allowlisted tracked-file copy', () => {
    const recipes = JSON.parse(readFileSync(path.join(REPO_ROOT, 'tests/skill-check/fixtures.json'), 'utf8')) as {
      fixtures: Record<string, { steps: { op: string; args?: string[]; paths?: string[]; content?: string }[] }>
    }
    const steps = JSON.stringify(Object.values(recipes.fixtures).map((fixture) => fixture.steps))
    expect(steps).not.toMatch(/token|password|secret|api[-_]?key|credential/i)
    for (const fixture of Object.values(recipes.fixtures)) {
      for (const step of fixture.steps) expect(['mkdir', 'git-init', 'sf', 'copy-skill', 'json-set', 'write', 'copy-tracked']).toContain(step.op)
    }
    const dogfood = recipes.fixtures.dogfood.steps.find((step) => step.op === 'copy-tracked')
    expect(dogfood?.paths).not.toContain('.')
    expect(dogfood?.paths?.some((p) => p.includes('.env'))).toBe(false)
  })
})
