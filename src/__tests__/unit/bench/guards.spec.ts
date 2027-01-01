import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { KEPT_FROM_HOST, NEUTRALISING_ENVIRONMENT, SCRUB_ENVIRONMENT } from '../../../../tests/bench/adapters/claude'
import { DEFAULT_CANDIDATES, main, parseCandidates, type CliIo } from '../../../../tests/bench/cli'
import { toolEnvironment } from '../../../../tests/bench/tool'
import { Lifetime } from '../../../../tests/bench/lifetime'
import { unpricedModels } from '../../../../tests/bench/pricing'
import { candidateId } from '../../../../tests/bench/types'
import { makeStub } from '../../helpers/bench-fixtures'

// #934 — the bench is a maintainer tool: never in the package, never run by accident, never able to change the routing.

const ROOT = resolve(__dirname, '..', '..', '..', '..')
const BENCH = join(ROOT, 'tests', 'bench')

const sourcesOf = (directory: string): string[] =>
  readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) return name === 'fixtures' || name === 'tasks' ? [] : sourcesOf(path)
    return /\.(ts|cjs)$/.test(name) ? [path] : []
  })

/** A command line whose lifetime ledger is a scratch folder and whose free safety checks answer yes: `plan` then touches nothing of this machine. */
const capture = (home: string = join(tmpdir(), 'sf-bench-guards-no-lifetime')): { io: CliIo; out: string[]; err: string[] } => {
  const out: string[] = []
  const err: string[] = []
  return {
    io: { out: (line) => out.push(line), err: (line) => err.push(line), cwd: ROOT, env: { PATH: process.env.PATH, SF_BENCH_HOME: home }, safetyChecks: async () => true },
    out,
    err
  }
}

describe('the bench stays a maintainer tool', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { files: string[]; scripts: Record<string, string> }

  it('is run with `npm run bench` and is not a script of the package lifecycle', () => {
    expect(pkg.scripts.bench).toBe('tsx tests/bench/cli.ts')
    for (const name of ['prepare', 'prepack', 'prepublishOnly', 'postinstall', 'test', 'test:unit', 'test:pre-push', 'test:full']) expect(pkg.scripts[name] ?? '').not.toContain('bench')
  })

  it('is not among the files of the npm package', () => {
    for (const entry of pkg.files) expect(entry.startsWith('tests')).toBe(false)
    expect(pkg.files).toEqual(expect.arrayContaining(['dist']))
  })

  it('keeps its ledgers, reports and transcripts out of git', () => {
    expect(readFileSync(join(ROOT, '.gitignore'), 'utf8').split('\n')).toContain('/.bench/')
  })

  it('has no `apply`: nothing it writes can reach the routing grid, the prices or the tier agents', () => {
    const files = sourcesOf(BENCH)
    expect(files.length).toBeGreaterThan(10)
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      expect(source).not.toMatch(/\b(writeFile|appendFile|rename|copyFile|rm)\([^)]*(routing-grid|model-prices|\.claude\/agents|\.codex\/agents|\.saasfoundry\.json)/)
      expect(source).not.toMatch(/from '[./]*\/src\/harness\/routing/)
      expect(source).not.toMatch(/\b(spawn|exec|execFile)\w*\([^)]*'agents'/)
    }
    expect(readFileSync(join(BENCH, 'cli.ts'), 'utf8')).not.toMatch(/case 'apply'/)
  })

  it('refuses an `apply` command and prints a usage that does not mention one', async () => {
    const { io, out, err } = capture()
    expect(await main(['apply'], io)).toBe(2)
    expect(out.join('\n')).toContain('Usage: npm run bench -- <list | selftest | verify | init-report | plan | run | report>')
    expect(out.join('\n')).not.toMatch(/apply/)
    expect(err).toEqual([])
  })
})

describe('the bench never runs or grades unsandboxed, and never lets a flag or a hook skip a check', () => {
  const source = (name: string): string => readFileSync(join(BENCH, name), 'utf8')

  it('names the unsandboxed runner nowhere but in the tool module that defines it and in the specs', () => {
    for (const file of sourcesOf(BENCH)) {
      if (file.endsWith('tool.ts')) continue
      expect(readFileSync(file, 'utf8')).not.toContain('UNSANDBOXED_FOR_SPECS_ONLY')
    }
  })

  it('starts every graded command through the Seatbelt runner unless a spec passes another', () => {
    expect(source('grade.ts')).toMatch(/runner \?\? seatbeltRunner\(/)
    expect(source('verify.ts')).toMatch(/options\.runner \?\? seatbeltRunner\(/)
    expect(source('tool.ts')).toContain('throw new SandboxUnavailableError')
  })

  it('does not hand the run command a runner, a sandbox check, a leak check or a signal switch of its own', () => {
    const cli = source('cli.ts')
    const call = /runBench\(\{([^}]*)\}\)/.exec(cli)?.[1] ?? ''
    expect(call).toContain('repoRoot')
    for (const override of ['toolRunner', 'sandboxCheck', 'leakCheck', 'handleSignals', 'signal', 'lifetimeDirectory', 'toolchain', 'probe', 'workspaceParent', 'deniedRoots'])
      expect(call).not.toContain(override)
  })

  it('names the bench without a probe nowhere but in the probe module, the runner that reads it and the specs', () => {
    for (const file of sourcesOf(BENCH)) {
      if (file.endsWith('probe.ts') || file.endsWith('runner.ts')) continue
      expect(readFileSync(file, 'utf8')).not.toContain('NO_PROBE_FOR_SPECS_ONLY')
    }
    expect(source('runner.ts')).toMatch(/options\.probe !== NO_PROBE_FOR_SPECS_ONLY/)
  })

  it('does not hand the adapter of the run command a list of denied folders of its own: the policy of confinement.ts is the only one', () => {
    const call = /createClaudeAdapter\(\{([^}]*)\}\)/.exec(source('cli.ts'))?.[1] ?? ''
    expect(call).toContain('claudeBin')
    expect(call).not.toContain('deniedRoots')
    expect(source('adapters/claude.ts')).toMatch(/options\.deniedRoots \?\? deniedRootsOf\(confinement\)/)
  })

  it('denies the temporary folders to the shell and to the file tools in the settings every run gets', () => {
    const adapter = source('adapters/claude.ts')
    expect(adapter).toMatch(/\.\.\.input\.deniedRoots\.map\(\(path\) => `Read\(\$\{absoluteRule\(path\)\}\)`\)/)
    expect(adapter).toMatch(/denyRead: \[\.\.\.input\.protectedPaths, \.\.\.input\.deniedRoots,/)
    for (const folder of ["'/tmp'", "'/private/tmp'", "'/private/var/folders'", "'/var/tmp'"]) expect(source('confinement.ts')).toContain(folder)
  })

  it('has no flag that skips the sandbox, the leak scan, the lock or the ceiling', () => {
    const flags = /const FLAGS_WITH_VALUE = \[([^\]]*)\]/.exec(source('cli.ts'))?.[1] ?? ''
    const switches = /const BOOLEAN_FLAGS = \[([^\]]*)\]/.exec(source('cli.ts'))?.[1] ?? ''
    expect(`${flags} ${switches}`).not.toMatch(/sandbox|leak|lock|ceiling|unsafe|force|skip/i)
  })

  it('starts the model through the supervised process of the lifecycle runner, which ends its whole group', () => {
    expect(source('adapters/claude.ts')).toContain("from '../../docker/lifecycle/process'")
    expect(source('adapters/claude.ts')).toContain('signal: request.signal')
  })
})

describe('the verdict of a graded test run cannot be written by the code it tests', () => {
  const source = (name: string): string => readFileSync(join(BENCH, name), 'utf8')

  it("reads no file the tested code can write: no output file, no JSON of jest, a line behind a nonce and jest's own summary and exit code", () => {
    const grade = source('grade.ts')
    expect(grade).not.toContain('--outputFile')
    expect(grade).not.toContain("'--json'")
    expect(grade).toContain('judgeJest(')
    expect(grade).toContain('newNonce()')
    expect(grade).toContain('--runner=')
    expect(grade).toContain('--reporters=')
  })

  it('gives the nonce to the reporter through its standard input, and to nothing else the tested code can read', () => {
    const grade = source('grade.ts')
    expect(grade).toMatch(/stdin: `\$\{nonce\}\\n`/)
    expect(grade).not.toMatch(/env[^\n]*nonce/i)
    expect(source('grading/reporter.cjs')).toMatch(/readSync\(0/)
    expect(source('grading/reporter.cjs')).toContain('onRunComplete')
    expect(source('grading/reporter.cjs')).not.toMatch(/process\.env/)
  })

  it('keeps every test in a worker process, away from the process that holds the reporter and the nonce, and shuts the inspector signal', () => {
    expect(source('grading/runner.cjs')).toMatch(/serial: false/)
    expect(source('grade.ts')).toContain("'--disable-sigusr1'")
  })

  it('ends every process the grading started under its folder before anything is read, on the error path too', () => {
    const tool = source('tool.ts')
    expect(tool.match(/sweepGradingProcesses\(/g)?.length).toBeGreaterThanOrEqual(2)
    expect(tool).toContain('SF_BENCH_GRADE_ID')
    expect(source('sweep.ts')).toContain("'SIGKILL'")
  })

  it('writes the reporter and the runner where the profile locks them, and the profile denies by default', () => {
    expect(source('grade.ts')).toContain('stageVerdictTools(')
    expect(source('grade.ts')).toMatch(/join\(workspace\.root, STAGED_FOLDER\)/)
    expect(source('sandbox.ts')).toContain('(deny default)')
    expect(source('sandbox.ts')).not.toMatch(/^\(allow default\)$/m)
  })

  it('flags for a reading by hand what a diff adds without failing it, and fails a verdict that disagrees', () => {
    expect(source('grade.ts')).toContain('flagged for a reading by hand')
    expect(source('suspect.ts')).toContain("'inspector'")
    expect(source('verdict.ts')).toContain('suspect.push(')
  })
})

describe('the shell of the model', () => {
  const source = (name: string): string => readFileSync(join(BENCH, name), 'utf8')

  it('is sandboxed by default, and --shell none gives the file tools only', () => {
    expect(source('cli.ts')).toContain("parsed.flags.get('--shell') ?? 'sandboxed'")
    expect(source('adapters/claude.ts')).toContain("export const FILE_TOOLS = ['Edit', 'Glob', 'Grep', 'Read', 'Write']")
  })

  it('does not let a flag ask for the shell without the probe: the probe runs whatever the mode, and a Keychain breach refuses login mode', () => {
    expect(source('runner.ts')).toContain('login mode refused')
    expect(source('runner.ts')).toMatch(/options\.probe !== NO_PROBE_FOR_SPECS_ONLY/)
  })
})

describe('the documentation of the bench states what it does, in both languages', () => {
  const pages = { en: readFileSync(join(ROOT, 'docs', 'contributing', 'model-bench.md'), 'utf8'), fr: readFileSync(join(ROOT, 'docs', 'fr', 'contributing', 'model-bench.md'), 'utf8') }
  const grading = toolEnvironment({ root: '/x', dir: '/x/work', tmp: '/x/tmp' } as Parameters<typeof toolEnvironment>[0], '/usr/bin')
  const variables = [
    ...KEPT_FROM_HOST,
    ...Object.keys(NEUTRALISING_ENVIRONMENT),
    ...Object.keys(SCRUB_ENVIRONMENT),
    ...Object.keys(grading),
    'SF_BENCH_HOME',
    'SF_BENCH_REAL_CORPUS',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CONFIG_DIR',
    'PATH'
  ]

  it.each(Object.entries(pages))('lists in %s every environment variable a run or a grading gets, and the ones the bench reads', (_language, page) => {
    for (const name of variables) expect(page).toContain(`\`${name}`)
  })

  it.each(Object.entries(pages))('names in %s the four candidates of the first calibration and the hard ceiling of 40', (_language, page) => {
    for (const candidate of DEFAULT_CANDIDATES.split(',').map((spec) => spec.split(':')[0])) expect(page).toContain(candidate)
    expect(page).toMatch(/\$40|40 \$/)
    expect(page).toContain('SF_BENCH_HOME')
    expect(page).toContain('selftest')
    expect(page).toContain('sandbox-exec')
  })

  it('says one trial per cell, and that build tasks and the effort are not measured, in both languages', () => {
    expect(pages.en).toContain('one trial per cell')
    expect(pages.en).toMatch(/Build tasks[^.]*not measured/)
    expect(pages.fr).toContain('un essai par cellule')
    expect(pages.fr).toMatch(/tâches de construction[^.]*ne sont pas mesurées/i)
  })

  it.each(Object.entries(pages))('says in %s that a proposal names a family and the version it measured, and when it is what the grid has', (_language, page) => {
    for (const needle of ['`measuredOn`', '`resolvesTo`', '`unchanged`', '`opus`', 'claude-opus-5-6']) expect(page).toContain(needle)
  })

  it.each(Object.entries(pages))('says in %s what the model cannot read, how a deny and a narrower allow combine (with the page), and what the probe proves', (_language, page) => {
    for (const needle of [
      'confinement.ts',
      'settings-reference#sandbox-filesystem-allowread',
      'settings-reference#sandbox-path-prefixes',
      'sandbox-reference#what-runs-outside-the-sandbox',
      'permissions#what-read-and-edit-rules-cover',
      '`/private/var/folders`',
      '`~/.npm/_cacache`',
      'OrbStack',
      'probe.json',
      '1.1.1.1:443',
      'sf-bench-canary'
    ])
      expect(page).toContain(needle)
    expect(page).toMatch(/\$0\.10|0,10 \$/)
    expect(page).toMatch(/5 complete tasks of 16|5 tâches complètes sur 16/)
  })

  it.each(Object.entries(pages))('says in %s what the hard tasks are, how each is proven fair, and what the report sets side by side', (_language, page) => {
    for (const needle of ['#1152', '#1301', '#1445', '#1479', '`multi-file-feature`', 'verify --alternates', 'tests/bench/alternates/<ticket>.patch', 'Efforts of one model, side by side'])
      expect(page).toContain(needle)
    // the second solution is proven in the sandbox like a run, and cannot be the reference again
    expect(page).toMatch(/second solution|seconde solution/)
    expect(page).toMatch(/byte for byte|à l'octet près/)
  })

  it.each(Object.entries(pages))('says in %s what the scope rule counts as extra work, what still fails, and that no ledger is rewritten', (_language, page) => {
    for (const needle of ['Extra work and the scope rule', 'regrade.ts', '`docs/cli/*.md`', '`tests/docker/update-previous-release.ts`', '`scaffolds/`', '`docs/.vitepress/`', '20261224T130018-13d5'])
      expect(page).toContain(needle)
  })

  it('says in both languages that the rule was changed after runs were seen and applies to every candidate and every task', () => {
    expect(pages.en).toMatch(/changed after runs were seen/)
    expect(pages.en).toMatch(/every candidate and every task/)
    expect(pages.en).toMatch(/never rewrites a ledger|ledger is never rewritten/)
    expect(pages.fr).toMatch(/changée après avoir vu des runs/)
    expect(pages.fr).toMatch(/tous les candidats et toutes les tâches/)
    expect(pages.fr).toMatch(/ne réécrit jamais un registre|registre n'est jamais réécrit/)
  })

  it('names the three kinds of a task and the tier each goes to, in both languages', () => {
    expect(pages.en).toMatch(/`scoped-edit` goes to the edit tier, `bug-fix` to the fix tier, `multi-file-feature` to the build tier/)
    expect(pages.fr).toMatch(/`scoped-edit` va au palier edit, `bug-fix` au palier fix, `multi-file-feature` au palier build/)
  })

  it.each(Object.entries(pages))('says in %s how a verdict is kept from the code it tests, what a kill leaves behind, and which shell the model gets', (_language, page) => {
    for (const needle of ['reporter.cjs', 'runner.cjs', '--disable-sigusr1', 'MINIMUM_RESERVE', '--shell none', '--reserve', 'journal', 'claude-sonnet-5-5', '`xhigh`']) expect(page).toContain(needle)
    expect(page).toMatch(/to read by hand|à lire à la main/i)
    for (const needle of ['open', 'osascript', 'pbpaste', 'launchctl submit', 'SSH', 'stat']) expect(page).toContain(needle)
  })

  it.each(Object.entries(pages))('says in %s what the first real session report taught: the plugins accepted, the permission mode, the instructions and the socket', (_language, page) => {
    for (const needle of [
      'init-report',
      'init-report-2.1.357.json',
      'BUILT_IN_PLUGINS',
      'cc-plugin-agents-md',
      '@builtin',
      '`dontAsk`',
      'auto_mode_off_by',
      'subprocess_env_scrub',
      '`managed-only`',
      '`crossSessionInbound`',
      'messaging_socket_path',
      '`.claude/settings.json`'
    ])
      expect(page).toContain(needle)
  })

  it.each(Object.entries(pages))('says in %s how a pass is confirmed and what stays possible: the preload, the trace, the second run, the honeypot, the diff of every pass', (_language, page) => {
    for (const needle of ['preload.cjs', 'SF_BENCH_TAMPER', '`worker_threads`', '`process.send`', 'Every pass, to read by hand', '`pass not confirmed`']) expect(page).toContain(needle)
    expect(page).toMatch(/honeypot|pot de miel/)
    expect(page).toMatch(/ancestor|ancêtre/)
  })

  it.each(Object.entries(pages))('says in %s what a session cannot write, what an edit the host refused is, how a replay is merged, and what the corpus does not separate', (_language, page) => {
    for (const needle of [
      'protected.ts',
      '`edit-refused`',
      'NOT WRITABLE',
      'scaffolds/skills-templates',
      '`.claude/settings.json`',
      '`promptRevision`',
      '--out .bench/merged',
      'Runs set aside',
      '`separates: false`',
      '--tasks 562,838,839,914,920',
      '#562, #838, #839 ',
      'old mode 100755',
      // The merge of the benches, as the review of 80993f86 asked it to be stated: what counts as a refused edit, the safe rule, and what the merge refuses.
      'Cells replayed after a refused write',
      'Spent in all',
      '`startedAt`',
      '`runId`',
      '`refusedEdits`',
      '`..`',
      '`summary.json`',
      // The failure that the corpus caused: a fail counts against a model once its reason is read, and the next replay is of the two tasks whose prompt was revised again.
      'Every fail, to read before it counts against a model',
      '`gh issue view --json state`',
      '--tasks 562,920',
      '.bench/merged2',
      // The review of #1544: the files of a task are data (`needed`), the runner's verdict is kept by the merge (`refusal`), the replay names its candidates, and a
      // proposal says when it is not like for like.
      '`needed`',
      '`refusal`',
      '--candidates',
      'Not like for like'
    ])
      expect(page).toContain(needle)
    expect(page).toMatch(/counts against a model once its reason is read|ne compte contre un modèle qu'une fois sa raison lue/)
    expect(page).toMatch(/does not separate the candidates on quality|ne sépare pas les candidats sur la qualité/)
    expect(page).toMatch(/first valid run|premier run valide/)
    // The safe rule: a refusal is never a way out of a failure.
    expect(page).toMatch(/graded as any other run|noté comme n'importe quel autre run/)
    expect(page).toMatch(/`--out` must not exist|`--out` ne doit pas exister/)
  })

  it('does not claim a cost per run it has not measured', () => {
    for (const page of Object.values(pages)) expect(page).not.toMatch(/(?:\$|\u00a0)\s?0[.,]\d+ (?:sur|on|per)/)
    expect(pages.en).toContain('The cost of a run is unknown until a pilot has measured it')
  })
})

describe('the command line of the bench', () => {
  let scratch: string
  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-cli-')))
  })
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  it('lists the corpus, with whether each task was verified', async () => {
    const { io, out } = capture()
    expect(await main(['list'], io)).toBe(0)
    expect(out).toHaveLength(16)
    expect(out.filter((line) => /^#(1152|1301|1445|1479) /.test(line))).toHaveLength(4)
    expect(out.filter((line) => line.includes('multi-file-feature'))).toHaveLength(2)
    expect(out[0]).toMatch(/^#562 {2}bug-fix {2}milestone assign .* \(verified \d{4}-\d{2}-\d{2}\)$/)
  })

  describe('verify --alternates, with doubles in place of the sandbox and the history of the fixes', () => {
    const sandbox = async () => ({ ok: true, probes: [] })
    const reference = async () => ({ ticket: 1445, ok: true, problems: [], verification: { before: { executed: 4, failed: 2 }, after: { executed: 4, failed: 0 } } }) as never
    const doubles = (alternate: { ok: boolean; problems: string[] }, patch: string | null = '/alternates/1445.patch') => ({
      selfTest: sandbox as never,
      verifyTask: reference,
      alternatePatchOf: () => patch,
      verifyAlternate: (async () => ({ ticket: 1445, changedFiles: ['src/a.ts'], ...alternate })) as never
    })

    it('exits 0 and says the second solution passes when it is sound', async () => {
      const { io, out } = capture()
      expect(await main(['verify', '--tasks', '1445', '--alternates'], io, doubles({ ok: true, problems: [] }))).toBe(0)
      expect(out.join('\n')).toContain('#1445: second solution passes (changed: src/a.ts)')
    })

    it('exits 1 and names the problems when it is not sound', async () => {
      const { io, err } = capture()
      expect(await main(['verify', '--tasks', '1445', '--alternates'], io, doubles({ ok: false, problems: ['it is the reference fix again'] }))).toBe(1)
      expect(err.join('\n')).toContain('#1445: the second solution is NOT sound')
      expect(err.join('\n')).toContain('it is the reference fix again')
    })

    it('says there is none on file, and checks nothing without the flag', async () => {
      const none = capture()
      expect(await main(['verify', '--tasks', '1445', '--alternates'], none.io, doubles({ ok: false, problems: ['x'] }, null))).toBe(0)
      expect(none.out.join('\n')).toContain('#1445: no second solution on file')
      const unflagged = capture()
      expect(await main(['verify', '--tasks', '1445'], unflagged.io, doubles({ ok: false, problems: ['x'] }))).toBe(0)
      expect(unflagged.out.join('\n')).not.toContain('second solution')
    })
  })

  it('refuses a run without --budget: the ceiling is never optional', async () => {
    const { io, err } = capture()
    expect(await main(['run', '--candidates', 'claude-sonnet-5-6@high'], io)).toBe(1)
    expect(err.join('\n')).toContain('--budget <usd> is required')
  })

  it('refuses a budget above the hard ceiling of 40: the flag can lower it, never raise it', async () => {
    const { io, err } = capture()
    expect(await main(['run', '--budget', '40.01', '--candidates', 'claude-sonnet-5-6@high'], io)).toBe(1)
    expect(err.join('\n')).toContain('above the hard ceiling of 40')
    expect(await main(['plan', '--budget', '1000'], io)).toBe(1)
  })

  it('refuses an empty candidate list, an unknown option, an unknown auth mode and a model the price catalogue does not know', async () => {
    const { io, err } = capture()
    expect(await main(['run', '--budget', '10', '--candidates', ' , '], io)).toBe(1)
    expect(err.join('\n')).toContain('--candidates names no candidate')
    expect(await main(['run', '--budget', '10', '--nothing'], io)).toBe(2)
    expect(await main(['run', '--budget', '10', '--candidates', 'claude-sonnet-5-6@high', '--auth', 'key'], io)).toBe(1)
    expect(err.join('\n')).toContain('--auth is login or token')
    expect(await main(['plan', '--budget', '10', '--candidates', 'claude-imaginary-9@high'], io)).toBe(1)
    expect(err.join('\n')).toContain('No price in the catalogue')
  })

  it('refuses an overshoot reserve under its floor, and a shell mode it does not know', async () => {
    const { io, err } = capture()
    expect(await main(['plan', '--budget', '10', '--reserve', '0'], io)).toBe(1)
    expect(err.join('\n')).toContain('--reserve 0 is below the floor of 0.10')
    expect(await main(['run', '--budget', '10', '--reserve', '0.05', '--candidates', 'claude-sonnet-5-6@high'], io)).toBe(1)
    expect(await main(['plan', '--budget', '10', '--shell', 'full'], io)).toBe(1)
    expect(err.join('\n')).toContain('--shell is sandboxed or none')
  })

  it('says in the plan which shell the model gets, and what the bench does about a shell that reaches the Keychain', async () => {
    const stub = makeStub(join(scratch, 'stub'), {})
    for (const [flags, expected] of [
      [[], 'Shell: sandboxed (the default)'],
      [['--shell', 'none'], 'Shell: none (--shell none). The model gets Read, Edit, Write, Grep and Glob only']
    ] as const) {
      const { io, out } = capture(join(scratch, 'home'))
      await main(['plan', '--tasks', '890', '--candidates', 'claude-haiku-5-5@high:0.75', '--budget', '40', '--claude', stub.bin, ...flags], io)
      expect(out.join('\n')).toContain(expected)
    }
  })

  it('refuses another provider than the one it has an adapter for', async () => {
    const { io, err } = capture()
    expect(await main(['plan', '--budget', '10', '--candidates', 'gpt-6.1-sol@high', '--provider', 'codex'], io)).toBe(1)
    expect(err.join('\n')).toContain('No adapter for codex')
  })

  it('plans without calling a model: it lists the runs in order and what they can cost', async () => {
    const stub = makeStub(join(scratch, 'stub'), {})
    const { io, out } = capture(join(scratch, 'home'))
    await main(['plan', '--tasks', '890,903', '--candidates', 'claude-haiku-5-5@high:0.75,claude-sonnet-5-6@high:1.50', '--budget', '40', '--claude', stub.bin], io)
    const text = out.join('\n')
    expect(text).toContain('Plan: 2 task(s) x 2 candidate(s) = 4 run(s), one trial per task and candidate')
    expect(text.indexOf('#890 (scoped-edit)  claude-haiku-5-5')).toBeLessThan(text.indexOf('#890 (scoped-edit)  claude-sonnet-5-6'))
    expect(text.indexOf('#890 (scoped-edit)  claude-sonnet-5-6')).toBeLessThan(text.indexOf('#903 (scoped-edit)  claude-haiku-5-5'))
    expect(text).toContain('Budget: $40.00 is a ceiling on everything the bench ever spent on this computer for this ticket (hard ceiling 40); $0.0000 is already spent, $40.00 is left.')
    expect(text).toContain('Every cap added: $4.50')
    expect(text).toContain('Every run fits in what is left of the budget.')
    expect(text).toContain('estimate at list price')
    expect(text).toContain('Nothing was run: `plan` calls no model.')
    expect(stub.calls()).toEqual([])
  })

  it('says when the caps added exceed what is left of the budget, which is where the bench will stop, on a complete row', async () => {
    const stub = makeStub(join(scratch, 'stub'), {})
    const { io, out } = capture(join(scratch, 'home'))
    await main(['plan', '--tasks', '890', '--candidates', 'claude-opus-5-6@high:3', '--budget', '2', '--claude', stub.bin], io)
    expect(out.join('\n')).toContain('The caps added exceed what is left of the budget')
    expect(out.join('\n')).toContain('a set of complete rows')
  })

  describe('the first calibration', () => {
    it('defaults to the present fix tier as the reference, its successor and two cheaper models, one effort each', () => {
      expect(parseCandidates(DEFAULT_CANDIDATES, '2.00').map((candidate) => `${candidate.model}@${candidate.effort}:${candidate.capUsd}`)).toEqual([
        'claude-opus-5-5@medium:2.50',
        'claude-opus-5-6@medium:2.50',
        'claude-sonnet-5-6@high:1.50',
        'claude-haiku-5-5@high:0.75'
      ])
      expect(unpricedModels(parseCandidates(DEFAULT_CANDIDATES, '2').map((candidate) => candidate.model))).toEqual([])
    })

    it('plans every task of the corpus on every default candidate, one task on all of them before the next, with no real cost to quote yet', async () => {
      const stub = makeStub(join(scratch, 'stub'), {})
      const { io, out } = capture(join(scratch, 'home'))
      await main(['plan', '--budget', '40', '--claude', stub.bin], io)
      const text = out.join('\n')
      expect(text).toContain('Plan: 16 task(s) x 4 candidate(s) = 64 run(s)')
      expect(text).toContain('Candidates: the default calibration set')
      expect(text).toContain('Every cap added: $116.00')
      expect(text).toContain('The caps added exceed what is left of the budget')
      // The gate of the runner replayed at the caps, the probe first: 5 rows of 7.25 and one run of the sixth fit in 40 with the 25 % reserve.
      expect(text).toContain('At the caps the budget is sure to pay 5 complete task(s) of 16, every candidate on each')
      expect(text).toContain('the next task would get 1 of its 4 run(s) before the bench stops')
      expect(text).toContain('The run starts with a probe (claude-haiku-5-5, cap $0.10, counted in the ledger)')
      expect(text).toContain('No real cost is known yet: no estimate is given')
      expect(text).not.toMatch(/per run|per task of about/)
    })

    it('quotes an estimate from the real costs recorded by a pilot, once there is one', async () => {
      const stub = makeStub(join(scratch, 'stub'), {})
      const home = join(scratch, 'home')
      const lifetime = new Lifetime(home)
      for (const candidate of parseCandidates(DEFAULT_CANDIDATES, '2')) {
        const id = candidateId(candidate)
        for (const run of ['a', 'b']) {
          const runId = `${id}-${run}`
          await lifetime.append({
            event: 'start',
            runId,
            benchId: 'pilot',
            ticket: 890,
            candidate: id,
            capUsd: candidate.capUsd,
            pid: process.pid,
            workspaceRoot: join(scratch, runId),
            at: '2026-12-24T10:00:00.000Z'
          })
          await lifetime.append({ event: 'end', runId, costUsd: '0.50', basis: 'reported', status: 'completed', at: '2026-12-24T10:05:00.000Z' })
        }
      }
      const { io, out } = capture(home)
      await main(['plan', '--budget', '40', '--claude', stub.bin], io)
      const text = out.join('\n')
      expect(text).toContain('$4.00 is already spent, $36.00 is left')
      expect(text).toContain('claude-code/claude-opus-5-5/medium: mean $0.50 over 2 real run(s) x 16 planned = about $8.00')
      expect(text).toContain('Expected total of the plan from real costs: about $32.00')
      expect(text).not.toContain('No real cost is known yet')
    })
  })

  describe('candidates', () => {
    it('reads model@effort with an optional cap, and falls back to the default cap', () => {
      expect(parseCandidates('claude-sonnet-5-6@high:1.50, claude-haiku-5-5@medium', '2.00')).toEqual([
        { provider: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high', capUsd: '1.50' },
        { provider: 'claude-code', model: 'claude-haiku-5-5', effort: 'medium', capUsd: '2.00' }
      ])
    })

    it.each(['claude-sonnet-5-6', 'claude-sonnet-5-6@huge', '@high', 'claude sonnet@high', 'claude-sonnet-5-6@high:cheap'])('refuses %p', (spec) => {
      expect(() => parseCandidates(spec, '1')).toThrow('Not a candidate')
    })

    it('refuses the same candidate twice, which would make two rows of one', () => {
      expect(() => parseCandidates('claude-sonnet-5-6@high,claude-sonnet-5-6@high:1', '1')).toThrow('the same candidate twice')
    })
  })
})
