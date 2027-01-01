import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

import { readValidationWorkflowTemplate, renderValidationWorkflow } from '../../builders/impact-validation'
import { hashFileContent } from '../../utils'
import { spawnSync } from '../helpers/bounded-child'
import { CI_MACHINE_READS, CI_READS, ciLeafCommands } from '../helpers/ci-command-tree'
import { installFakeSsh, type FakeSsh } from '../helpers/fake-ssh'
import { sandboxGitEnv } from '../helpers/pushed-git-sandbox'

const CLI = resolve(__dirname, '../../../bin/sf.js')
const ALIAS = 'lent-box-alias'
const ORIGIN = 'https://github.com/example/project.git'
const UNIT = 'actions.runner.example-project.build-box.service'
const WORKFLOW = '.github/workflows/test.yml'
const POSIX = process.platform !== 'win32'

/** What the runner service of the machine prints once the limits of the commitment below are in effect (the answers of the `verify` probes). */
const IN_EFFECT: Record<string, string> = {
  cgroup2: '',
  systemd: 'systemd 255 (255.4-1ubuntu8)',
  units: `/etc/systemd/system/${UNIT}`,
  'drop-ins': ['[Service]', 'CPUQuota=200%', 'MemoryMax=4096M', 'MemorySwapMax=0', 'OOMPolicy=continue', 'TasksMax=4096', 'Nice=19', 'CPUWeight=1', 'IOSchedulingClass=idle']
    .map((line) => `/etc/systemd/system/${UNIT}.d/saasfoundry-limits.conf:${line}`)
    .join('\n'),
  show: [
    `Id=${UNIT}`,
    'LoadState=loaded',
    'ActiveState=active',
    'SubState=running',
    'Result=success',
    'NeedDaemonReload=no',
    `DropInPaths=/etc/systemd/system/${UNIT}.d/saasfoundry-limits.conf`,
    'CPUQuotaPerSecUSec=2s',
    'MemoryMax=4294967296',
    'MemorySwapMax=0',
    'OOMPolicy=continue',
    'TasksMax=4096',
    'Nice=19',
    'CPUWeight=1',
    'IOSchedulingClass=3'
  ].join('\n'),
  cgroup: Object.entries({ 'cpu.max': '200000 100000', 'memory.max': '4294967296', 'memory.swap.max': '0', 'pids.max': '4096', 'cpu.weight': '1' })
    .map(([file, value]) => `/sys/fs/cgroup/system.slice/${UNIT}/${file}:${value}`)
    .join('\n'),
  listener: `   4242  19 0::/system.slice/${UNIT}`
}

/** The developer's answers to the question of the `commit` step. */
const COMMIT = ['machine', 'commit', 'build-box', '--from-analysis', '--max-cores', '2', '--max-memory-gb', '4', '--window', 'mon-fri 20:00-07:00', '--timezone', 'Europe/Paris', '--low-priority']

// #1425 (FR-CIP-010, AC-1 and AC-2) — the whole flow of `sf ci guide` through the compiled CLI, in children with no terminal on either end: what a session sees. It goes from a project that records no CI placement to a validated placement with one onboarded machine, reads it, generates the workflow, reads the journal and
// the usage, and removes the machine. `ssh` and `gh` are stand-ins first on the PATH; `molten` is taken off the PATH, or replaced by a stand-in, so that nothing here
// depends on what this computer has installed. No real machine, no GitHub and no SSH configuration of the developer is reached, and no runner is registered.
const describeOnPosix = POSIX ? describe : describe.skip

describeOnPosix('the CI flow from no placement to a validated placement with one machine, through the compiled CLI (#1425)', () => {
  let legacy: string
  let dir: string
  let project: string
  let fake: FakeSsh
  let ran: string[][]

  beforeAll(async () => {
    legacy = renderValidationWorkflow(await readValidationWorkflowTemplate(), { profile: 'monorepo', mainBranch: 'master', workingBranch: 'develop', workflow: { workingBranch: 'develop' } })
  })

  /** A fresh project with no `ci` block, the workflow a `sf new` of an earlier version wrote, and the stand-ins around it. */
  function setUp(scenario = 'linux-vps') {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'sf-ci-flow-e2e-')))
    project = join(dir, 'project')
    mkdirSync(join(project, '.github', 'workflows'), { recursive: true })
    spawnSync('git', ['init', '-q'], { cwd: project, env: sandboxGitEnv() })
    spawnSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: project, env: sandboxGitEnv() })
    writeFileSync(join(project, WORKFLOW), legacy)
    writeFileSync(
      join(project, '.saasfoundry.json'),
      `${JSON.stringify(
        {
          version: '1.6.0',
          manifestVersion: 5,
          generatedAt: '2026-01-01T00:00:00.000Z',
          structure: 'monorepo',
          projectName: 'shop',
          mainBranch: 'master',
          workflow: { tool: 'none', workingBranch: 'develop' },
          fileHashes: { [WORKFLOW]: hashFileContent(legacy) }
        },
        null,
        2
      )}\n`
    )
    const answers = Object.fromEntries(Object.entries(IN_EFFECT).map(([id, text]) => [id, text === '' || text.endsWith('\n') ? text : `${text}\n`]))
    fake = installFakeSsh(dir, { scenario, ...(scenario === 'linux-vps' ? { answers } : {}) })
    for (const bin of ['fake-gh-bin', 'fake-molten-bin']) mkdirSync(join(dir, bin))
    executable(
      join(dir, 'fake-gh-bin', 'gh'),
      [
        '#!/bin/sh',
        'case "$*" in',
        "  *'--jq .visibility') printf 'private\\n' ;;",
        '  *repos/example/project/rules/* | *repos/example/project/branches/*) ;;',
        '  *repos/example/project/actions/runs*) printf \'{"total_count":0,"workflow_runs":[]}\\n\' ;;',
        "  *) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;",
        'esac'
      ].join('\n')
    )
    executable(
      join(dir, 'fake-molten-bin', 'molten'),
      [
        '#!/bin/sh',
        'case "$1" in',
        "  version) echo 'MoltenTerm 1.2.0 (built 2026-12-20 10:00), based on Wave Terminal 0.14.5' ;;",
        "  *) echo 'this command must run in a MoltenTerm terminal, and this terminal is not one' >&2; exit 1 ;;",
        'esac'
      ].join('\n')
    )
    ran = []
  }

  function executable(path: string, script: string) {
    writeFileSync(path, `${script}\n`)
    chmodSync(path, 0o755)
  }

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** Runs `sf ci …` as a session would, on a computer without MoltenTerm unless `molten` says otherwise. */
  function sf(args: string[], options: { molten?: boolean } = {}) {
    ran.push(args)
    const env = fake.env()
    const others = (env.PATH ?? '').split(delimiter).filter((folder) => folder !== '' && !existsSync(join(folder, 'molten')))
    const PATH = [...(options.molten === true ? [join(dir, 'fake-molten-bin')] : []), join(dir, 'fake-gh-bin'), ...others].join(delimiter)
    return spawnSync(process.execPath, [CLI, 'ci', ...args], { cwd: project, encoding: 'utf8', env: { ...env, PATH } })
  }

  /** The command, which must succeed: what it printed is the message of a failure. */
  function ok(args: string[], options: { molten?: boolean } = {}): string {
    const run = sf(args, options)
    expect({ args: args.join(' '), status: run.status, said: run.status === 0 ? '' : `${run.stdout}\n${run.stderr}` }).toEqual({ args: args.join(' '), status: 0, said: '' })
    return run.stdout
  }

  const json = (args: string[], options: { molten?: boolean } = {}) => JSON.parse(ok([...args, '--json'], options)) as Record<string, unknown>
  const manifest = () => readFileSync(join(project, '.saasfoundry.json'), 'utf8')
  const ci = () => JSON.parse(manifest()).ci as { policy?: unknown; placement?: Record<string, string>; resources?: { machines?: Array<Record<string, unknown>> } } | undefined

  /** A step that changes something: previewed with --dry-run, refused (exit 2) with no validation, then run on the developer's answer. */
  function validated(preview: string[], run: string[], options: { molten?: boolean } = {}) {
    const before = manifest()
    ok(preview, options)
    expect(manifest()).toBe(before)
    const unasked = sf(
      run.filter((word) => word !== '--yes'),
      options
    )
    expect({ args: run.join(' '), status: unasked.status }).toEqual({ args: run.join(' '), status: 2 })
    expect(manifest()).toBe(before)
    ok(run, options)
  }

  /** Onboards one machine and places the work on it: every write of the flow, in its order. */
  function onboard(options: { molten?: boolean } = {}) {
    ok(['machine', 'analyze', 'build-box', '--ssh', ALIAS, '--window', '1', '--yes'], options)
    ok([...COMMIT, '--yes'], options)
    ok(['machine', 'join', 'build-box', '--as', 'runner', '--yes'], options)
    ok(['policy', 'set', 'fixed', 'build-box', '--yes'], options)
    ok(['generate'], options)
  }

  it('takes a developer from no placement to a validated one with a machine, with sf ci only, then runs it and removes it', () => {
    setUp()
    expect(ci()).toBeUndefined()

    // state: nothing recorded, no machine, no executor on this computer
    expect(json(['placement']).source).toBe('default')
    expect(json(['resources', 'list']).machineViews).toEqual([])
    expect(json(['executor'])).toMatchObject({ executorVersion: 1, detected: false, name: null })

    // choose: what needs secrets is recorded before the policy, on the developer's validation, and records no placement
    for (const kind of ['agentTests', 'prReady', 'nightly']) validated(['policy', 'set-needs', kind, '--no-secrets', '--dry-run'], ['policy', 'set-needs', kind, '--no-secrets', '--yes'])
    validated(['policy', 'set-needs', 'release', '--secrets', '--dry-run'], ['policy', 'set-needs', 'release', '--secrets', '--yes'])
    validated(['policy', 'set-needs', '--github-trusted', '--dry-run'], ['policy', 'set-needs', '--github-trusted', '--yes'])
    expect(ci()?.placement).toBeUndefined()

    // lend: the analysis is consented to, shown first, and refused with no consent before anything connects
    ok(['machine', 'analyze', 'build-box', '--dry-run'])
    expect(sf(['machine', 'analyze', 'build-box', '--ssh', ALIAS, '--window', '1']).status).toBe(2)
    expect(fake.calls()).toEqual([])
    const analysis = json(['machine', 'analyze', 'build-box', '--ssh', ALIAS, '--window', '1', '--yes'])
    expect(analysis.nextStep).toContain('sf ci machine commit build-box --from-analysis')
    validated([...COMMIT, '--dry-run'], [...COMMIT, '--yes'])
    // what a runner must have is said when the machine joins, before its first job
    expect(ok(['machine', 'join', 'build-box', '--as', 'runner', '--dry-run'])).toContain('sudo apt-get install -y postgresql-client')
    validated(['machine', 'join', 'build-box', '--as', 'runner', '--dry-run'], ['machine', 'join', 'build-box', '--as', 'runner', '--yes'])
    ok(['machine', 'verify', 'build-box', '--dry-run'])
    expect(json(['machine', 'verify', 'build-box', '--ssh', ALIAS, '--yes'])).toMatchObject({ verifyVersion: 1, status: 'in-effect' })

    // policy, then read: the placement is validated, and every kind has a resource with its reason
    validated(['policy', 'set', 'fixed', 'build-box', '--dry-run'], ['policy', 'set', 'fixed', 'build-box', '--yes'])
    const placement = json(['placement']) as { source: string; kinds: { kind: string; resource: string | null }[]; issues: unknown[]; gate: { summary: string } }
    expect(placement.source).toBe('manifest')
    expect(placement.issues).toEqual([])
    expect(placement.kinds.map((kind) => [kind.kind, kind.resource])).toEqual([
      ['agentTests', 'build-box'],
      ['prReady', 'build-box'],
      ['nightly', 'build-box'],
      // the recorded need keeps the builds that use secrets off a machine that is not trusted
      ['release', 'github']
    ])
    expect(ok(['placement'])).toContain(placement.gate.summary)
    expect(ci()?.resources?.machines).toEqual([expect.objectContaining({ label: 'build-box', platform: 'linux', via: 'runner' })])

    // workflow: previewed, then written
    const workflow = () => readFileSync(join(project, WORKFLOW), 'utf8')
    ok(['generate', '--dry-run'])
    expect(workflow()).toBe(legacy)
    ok(['generate'])
    expect(workflow()).toContain('build-box')
    expect(workflow()).toContain('Check the tools of the machine')

    // held: a changed commitment says it reaches GitHub through `sf ci generate` and a push
    const before = workflow()
    expect(ok(['machine', 'commit', 'build-box', '--window', 'daily 22:00-06:00', '--yes'])).toContain('run sf ci generate')
    ok(['generate'])
    expect(workflow()).not.toBe(before)

    // report: the reads that follow a placement in use
    ok(['events'])
    ok(['report', '--month', '2026-11'])

    // the same project with an executor present: the CLI reports it, and nothing else changes
    expect(json(['executor'], { molten: true })).toMatchObject({ detected: true, name: 'MoltenTerm', version: '1.2.0', terminal: false })
    expect(ok(['placement', '--json'], { molten: true })).toBe(ok(['placement', '--json']))

    // every read has a versioned --json, as an interface takes it
    const guide = json(['guide']) as { guideVersion: number; steps: { commands?: { run: string }[] }[] }
    expect(guide.guideVersion).toBe(1)
    const versions = [
      guide as unknown as Record<string, unknown>,
      json(['placement']),
      json(['resources', 'list']),
      json(['executor']),
      json(['events']),
      json(['report', '--month', '2026-11']),
      json(['queue', 'status']),
      json(['machine', 'analyze', 'build-box', '--dry-run']),
      json(['machine', 'verify', 'build-box', '--dry-run'])
    ]
    for (const answer of versions) {
      expect(Object.entries(answer).filter(([key, value]) => /^[a-z]+Version$/.test(key) && Number.isInteger(value))).toHaveLength(1)
    }
    const asked = ran.filter((args) => args.includes('--json')).map((args) => args.join(' '))
    for (const read of [...CI_READS, ...CI_MACHINE_READS]) expect(asked.some((line) => `${line} `.startsWith(`${read} `))).toBe(true)

    // remove: previewed, validated, and the workflow generated again
    validated(['machine', 'remove', 'build-box', '--dry-run'], ['machine', 'remove', 'build-box', '--yes'])
    expect(ci()?.resources?.machines ?? []).toEqual([])
    expect(Object.values(ci()?.placement ?? {})).not.toContain('build-box')
    ok(['generate'])
    expect(workflow()).not.toContain('build-box')

    // nothing of this computer reached the repository
    expect(manifest()).not.toContain(ALIAS)
    expect(workflow()).not.toContain(ALIAS)

    // and every command the guide names was walked
    const walked = ran.map((args) => args.join(' '))
    const named = guide.steps.flatMap((step) => (step.commands ?? []).map((command) => command.run))
    const leaves = ciLeafCommands().map((leaf) => leaf.path)
    for (const run of named) {
      const path = leaves.find((leaf) => `${run.slice('sf ci '.length)} `.startsWith(`${leaf} `))
      expect({ run, walked: walked.some((line) => `${line} `.startsWith(`${path} `)) }).toEqual({ run, walked: true })
    }
  })

  // a shared host has no proposal to start from: the commit that works gives the values and the developer's statement about the terms of the host
  it('records a shared host with the developer’s own values, never from a proposal it does not have', () => {
    setUp('shared-cpanel')
    ok(['machine', 'analyze', 'web-host', '--ssh', ALIAS, '--window', '1', '--yes'])
    const before = manifest()
    expect(sf(['machine', 'commit', 'web-host', '--from-analysis', '--yes']).status).toBe(2)
    expect(sf(['machine', 'commit', 'web-host', '--from-analysis', '--terms-allow-ci', '--yes']).status).toBe(1)
    expect(manifest()).toBe(before)
    const own = ['machine', 'commit', 'web-host', '--platform', 'linux', '--max-cores', '1', '--max-memory-gb', '1', '--max-disk-gb', '1', '--terms-allow-ci']
    validated([...own, '--dry-run'], [...own, '--yes'])
    expect(ci()?.resources?.machines).toEqual([expect.objectContaining({ label: 'web-host', platform: 'linux' })])
  })

  // the guide is what a session reads first: it needs no checkout and no project
  it('prints the guide outside any checkout', () => {
    setUp()
    const run = spawnSync(process.execPath, [CLI, 'ci', 'guide', 'lend'], { cwd: dir, encoding: 'utf8', env: fake.env() })
    expect({ status: run.status, said: run.status === 0 ? '' : run.stderr }).toEqual({ status: 0, said: '' })
    expect(run.stdout).toContain('sf ci machine join <label> --as runner --dry-run')
    expect(spawnSync(process.execPath, [CLI, 'ci', 'guide', 'nothing'], { cwd: dir, encoding: 'utf8', env: fake.env() }).status).toBe(1)
  })

  // AC-2: with MoltenTerm on the PATH the same commands end with the same manifest
  it('ends with the same manifest on a computer with MoltenTerm', () => {
    setUp()
    onboard()
    const plain = manifest()
    rmSync(dir, { recursive: true, force: true })

    setUp()
    onboard({ molten: true })
    expect(manifest()).toBe(plain)
  })
})
