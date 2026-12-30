import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { HARNESS_ALLOWED_COMMANDS, HARNESS_ASK_COMMANDS, JIRA_ALLOWED_COMMANDS } from '../../../harness/harness-settings'
import { evaluateToolCall } from '../../../harness/tool-call-guard'
import { execFileSync } from '../../helpers/bounded-child'
import { buildSandbox, CLASSIC, type Manifest, manifestOf, removeSandbox, runOnSite, type Sandbox, type Site, siteOf } from '../../helpers/jira-site-stub'

jest.setTimeout(300_000)

// #1582 (AC-5) — the commands of `jira-cli.sh` that only read run without a prompt, everything else asks. Each command of the help is in one of the two lists
// below, so a new one turns this spec red until somebody decides. A read is then run on the stub of Jira, which fails the run on any write.

const CLI = '.claude/skills/sf-tool-jira/jira-cli.sh'
const SCRIPT = resolve(__dirname, '../../../../scaffolds/skills-templates/tools/jira/jira-cli.sh')

/** The commands that run without a prompt, with arguments each takes. */
const ALLOWED: Record<string, string[]> = {
  help: [],
  capabilities: ['--json'],
  whoami: [],
  credentials: ['--json'],
  verify: ['--json'],
  describe: ['--json'],
  status: ['PROJ-12', '--json'],
  'get-labels': ['PROJ-12'],
  'get-complexity': ['PROJ-12'],
  'get-issue-type': ['PROJ-12'],
  'get-parent': ['PROJ-12'],
  'get-ticket': ['PROJ-12', '--json'],
  list: ['In Progress'],
  'list-incomplete-children': ['PROJ-9'],
  'list-children': ['PROJ-9'],
  'inspect-srs-tickets': ['PROJ-4', '--fr', 'FR-ABC-001=https://your-domain.atlassian.net/wiki/1'],
  'find-tickets': ['--contains', 'a text'],
  'get-ui-validation': ['PROJ-12'],
  'milestone list': ['--state', 'all'],
  'milestone show': ['v1.6.0'],
  'milestone scope': ['v1.6.0'],
  'milestone open-tickets': ['v1.6.0', '--json'],
  'milestone of': ['PROJ-12'],
  'milestone progress': ['PROJ-12']
}
/** `whoami` and `help` take no argument, so nothing may follow them. */
const EXACT = ['help', 'whoami']

/** The writes of the releases (#1580). They may come after this spec, so the help does not have to name them yet. */
const MILESTONE_WRITES = ['milestone create', 'milestone assign', 'milestone associate', 'milestone readiness']
const ASKS = [
  // It creates nothing with --dry-run, and reads with the account that may
  'provision',
  // It prints the file it is given, whichever it is
  'normal-text',
  // It writes nothing on Jira, and is what a creation runs
  'add-to-project',
  'ensure-label',
  'comment',
  'create-ticket',
  'create-subtask',
  'create-epic',
  'update-status',
  'close-ticket',
  'close-duplicate',
  'set-complexity',
  'edit-ticket',
  'link-subtask',
  'unlink-subtask',
  'set-ui',
  'clear-ui',
  'record-ui-validation',
  // The bare word stands for the writes too
  'milestone',
  ...MILESTONE_WRITES
]

/** A pattern as Claude Code documents it: `*` is any text, and one at the end after a space also matches the command with nothing after it. */
const matches = (pattern: string, command: string): boolean => {
  const inner = (/^Bash\((.*)\)$/.exec(pattern)?.[1] ?? '').replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${inner.replace(/ \*$/, '( .*)?').replace(/(?<!\.)\*/g, '.*')}$`, 's').test(command)
}
const RULES = [...HARNESS_ALLOWED_COMMANDS, ...JIRA_ALLOWED_COMMANDS]
const allowed = (command: string): boolean => RULES.some((pattern) => matches(pattern, command))

const say = (...args: string[]): string => {
  const { stdout, stderr } = spawnSync('/bin/bash', [SCRIPT, ...args], { encoding: 'utf8', timeout: 30_000 })
  return stdout + stderr
}
/** The commands the help documents, `milestone` by its second word, and those the script says it has. */
const documented = (): string[] => [...say('help').matchAll(/^ {2}(milestone [a-z-]+|[a-z][a-z-]*)(?= |$)/gm)].map(([, command]) => command)
const available = (): string[] => (/^Available commands: (.*)$/m.exec(say('no-such-command'))?.[1] ?? '').split(', ')

describe('the reads of a Jira project that run without a prompt (#1582)', () => {
  it('sorts every command of the script in one of the two lists, and in one only', () => {
    const known = [...Object.keys(ALLOWED), ...ASKS]
    const commands = [...new Set([...documented(), ...available()])]

    // The two sources are really read
    expect(documented().length).toBeGreaterThan(35)
    expect(available().length).toBeGreaterThan(30)
    expect(commands.filter((command) => !known.includes(command))).toEqual([])
    expect(known.filter((command, at) => known.indexOf(command) !== at)).toEqual([])
    // No entry outlives its command
    expect(known.filter((command) => !commands.includes(command) && !MILESTONE_WRITES.includes(command))).toEqual([])
  })

  it.each(Object.entries(ALLOWED))('allows %s, alone and with its arguments', (command, args) => {
    expect(allowed(`${CLI} ${command}`)).toBe(true)
    expect(allowed([CLI, command, ...args].join(' '))).toBe(true)
  })

  it.each(ASKS)('asks for %s, whatever comes after it', (command) => {
    for (const after of ['', ' ', ' --json', ' --dry-run', ' whoami', ' PROJ-12 status', ' help']) expect([after, allowed(`${CLI} ${command}${after}`)]).toEqual([after, false])
  })

  // A word that starts like a read is another command, and nothing before the command is passed over
  it.each(['listen', 'statuses PROJ-12', 'milestone lists', 'milestone office PROJ-12', 'milestone --json list', '--json milestone list', 'whoami now', 'credentials-set'])(
    'asks for %s, which is none of the reads',
    (command) => expect(allowed(`${CLI} ${command}`)).toBe(false)
  )

  // The host cuts a line at its operators and wants a rule for each part, and checks the target of a redirection by itself. That holds for a rule whose words
  // are all written, with one `*` at the end: a `*` before the command, or glued to a word, would let another command in.
  it('writes each rule as the whole words of one command, with nothing but a last `*`', () => {
    const rules = [...Object.keys(ALLOWED).map((command) => `Bash(${CLI} ${command})`), ...Object.keys(ALLOWED).map((command) => `Bash(${CLI} ${command} *)`)]
    expect(JIRA_ALLOWED_COMMANDS.filter((rule) => !rules.includes(rule))).toEqual([])
    expect(JIRA_ALLOWED_COMMANDS.filter((rule) => EXACT.some((command) => rule.includes(` ${command} *`)))).toEqual([])
    expect(new Set(JIRA_ALLOWED_COMMANDS).size).toBe(JIRA_ALLOWED_COMMANDS.length)
    // `ask` is read before `allow`: no rule there may take a read back
    for (const command of Object.keys(ALLOWED)) expect(HARNESS_ASK_COMMANDS.some((rule) => matches(rule, `${CLI} ${command}`))).toBe(false)
  })

  it.each([' && ', ' || ', '; ', ' & ', '\n'])('leaves a read chained to a write by %j to the guard hook, which refuses the line', (operator) => {
    const line = `${CLI} milestone list${operator}${CLI} milestone create v9.9.9`
    expect(evaluateToolCall({ host: 'claude-code', toolName: 'Bash', command: line, cwd: '/work/project', shellShape: 'refuse' })).toBeDefined()
    expect(line.split(operator).every(allowed)).toBe(false)
  })
})

describe('an allowed command writes nothing', () => {
  let sandbox: Sandbox
  const notes = (): string => join(sandbox.project, '.git/saasfoundry')
  beforeAll(async () => {
    sandbox = await buildSandbox()
    execFileSync('git', ['init', '--quiet', sandbox.project])
  })
  beforeEach(() => rmSync(notes(), { recursive: true, force: true }))
  afterAll(() => removeSandbox(sandbox))

  const ticket = { summary: 'Sample ticket', status: '10003', type: '10011', labels: [], properties: {}, fixVersions: ['101'] }
  const site = (): Site => {
    const made = siteOf('team-managed', 'solo')
    made.versions = [{ id: '101', name: 'v1.6.0', archived: false }]
    made.issues = { 'PROJ-4': { ...ticket, type: '10010', fixVersions: [] }, 'PROJ-9': { ...ticket, parent: 'PROJ-4' }, 'PROJ-12': { ...ticket, type: '10014', parent: 'PROJ-9' } }
    return made
  }
  const manifest = (): Manifest => manifestOf('solo')

  // runOnSite fails on a write the site does not allow, and none is allowed here, and on a file left in the project
  it.each(Object.entries(ALLOWED))('%s reads, and exits 0', async (command, args) => {
    const run = await runOnSite(sandbox, site(), manifest(), [...command.split(' '), ...args], CLASSIC)
    // Under `bash -x`, stderr is only worth showing on a failure
    expect([run.code, run.code === 0 ? '' : run.stderr.slice(-2000)]).toEqual([0, ''])
    expect(run.requests.filter((request) => !/^GET |^POST \/rest\/api\/3\/(search\/jql|workflows\/preview)$/.test(request))).toEqual([])
    expect(existsSync(notes())).toBe(false)
  })

  // What a rule that ends with `*` lets in: words that name a write. The command refuses them, or takes them as text, and sends no write
  const OPEN = Object.entries(ALLOWED).filter(([command]) => !EXACT.includes(command))
  it.each(OPEN)('%s followed by the words of a write writes nothing', async (command, args) => {
    for (const words of [
      ['create', 'v9.9.9'],
      [...args, 'assign', 'PROJ-12'],
      [...args, '--body-file', '.saasfoundry.json']
    ]) {
      const run = await runOnSite(sandbox, site(), manifest(), [...command.split(' '), ...words], CLASSIC)
      expect(run.requests.filter((request) => !/^GET |^POST \/rest\/api\/3\/(search\/jql|workflows\/preview)$/.test(request))).toEqual([])
      // `milestone progress` never fails, and says nothing
      if (command === 'milestone progress') expect(run.stdout).toBe('')
      else expect([words, run.code]).not.toEqual([words, 0])
      expect(existsSync(notes())).toBe(false)
    }
  })
})
