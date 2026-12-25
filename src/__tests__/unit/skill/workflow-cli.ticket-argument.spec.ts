import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { execFileSync } from '../../helpers/bounded-child'
import { NumberStyleWorld, SCENARIO_LIMIT_MS, type Scenario } from '../../helpers/number-style-world'
import { onKeys } from '../../helpers/ticket-styles'

/**
 * What the workflow and pull request scripts do with a value they are given as a ticket, in a project whose tickets are keys (#1575, AC-3): a value that
 * is not one stops the command with exit 2, before gh, git's remote or the board is asked anything. The spellings a number style project gives are
 * recorded in number-style.golden.arguments.spec.ts.
 */
const ROOT = path.resolve(__dirname, '../../../..')
const SCRIPT = readFileSync(path.join(ROOT, 'scaffolds/skills-templates/workflow/workflow-cli.sh'), 'utf8')
const EXPECTED = 'It takes a ticket key such as PROJ-12.'

jest.setTimeout(SCENARIO_LIMIT_MS)

const world = new NumberStyleWorld()
afterAll(() => world.cleanup())
const run = (argv: string[], rest: Partial<Scenario> = {}): Promise<string> => world.run(onKeys({ name: argv.join(' '), argv, ...rest }))

/** Every command that is given a ticket, with the ticket where it stands. */
const COMMANDS: Array<[string, (ticket: string) => string[]]> = [
  ['status', (t) => ['status', t]],
  ['next', (t) => ['next', t]],
  ['detect-complexity', (t) => ['detect-complexity', t]],
  ['retag', (t) => ['retag', t, 'low']],
  ['prepare', (t) => ['prepare', t, 'low']],
  ['test', (t) => ['test', t, 'low']],
  ['bootstrap', (t) => ['bootstrap', t]],
  ['work-present', (t) => ['work-present', t]],
  ['base-branch', (t) => ['base-branch', t]],
  ['ticket-facts', (t) => ['ticket-facts', t]],
  ['ai-status', (t) => ['ai-status', t, 'lint', 'success', 'green']],
  ['create-pr', (t) => ['create-pr', t, '--draft']],
  ['ready-pr', (t) => ['ready-pr', t]],
  ['draft-pr', (t) => ['draft-pr', t]],
  ['local-ci-gate', (t) => ['local-ci-gate', t]],
  ['add-to-project', (t) => ['add-to-project', t]],
  ['get-labels', (t) => ['get-labels', t]],
  ['get-ticket', (t) => ['get-ticket', t]],
  ['edit-ticket', (t) => ['edit-ticket', t, '--title', 'New']],
  ['comment', (t) => ['comment', t, 'README.md']],
  ['set-ui', (t) => ['set-ui', t]],
  ['clear-ui', (t) => ['clear-ui', t]],
  ['record-ui-validation', (t) => ['record-ui-validation', t, '--mockup', 'm.html']],
  ['get-ui-validation', (t) => ['get-ui-validation', t]],
  ['link-subtask, the parent', (t) => ['link-subtask', t, 'PROJ-43']],
  ['link-subtask, the child', (t) => ['link-subtask', 'PROJ-42', t]],
  ['unlink-subtask, the parent', (t) => ['unlink-subtask', t, 'PROJ-43']],
  ['unlink-subtask, the child', (t) => ['unlink-subtask', 'PROJ-42', t]],
  ['inspect-srs-tickets', (t) => ['inspect-srs-tickets', t, '--fr', 'FR-A-001=https://example.test/fr']],
  ['update-status', (t) => ['update-status', t, 'In progress']],
  ['update-status, after an option', (t) => ['update-status', '--skip-local-ci', 'PROJ-42', t, 'Human testing']],
  ['create-subtask', (t) => ['create-subtask', t, 'Child', '--bypass-srs', 'why']],
  ['create-subtask, after options', (t) => ['create-subtask', '--ui', '--type', 'PROJ-42', '--milestone=v1', t, 'Child']],
  ['transition-drafting', (t) => ['transition-drafting', t, 'ai-draft']],
  ['transition-drafting, --ticket', (t) => ['transition-drafting', 'PROJ-42', 'spawning', '--ticket', t]],
  ['milestone assign', (t) => ['milestone', 'assign', t, 'v1.0.0']],
  ['milestone of', (t) => ['milestone', 'of', t]],
  ['milestone progress', (t) => ['milestone', 'progress', t]]
]

describe('a value that is not a ticket of the project', () => {
  it.each(COMMANDS)('stops %s before anything is asked', async (_name, argv) => {
    const transcript = await run(argv('OTHER-12'))
    expect(transcript).toContain('\nexit 2\n')
    expect(transcript).toContain(`${argv('')[0]} refused: OTHER-12 is not a ticket of this project. ${EXPECTED}\n  Nothing was read or changed.`)
    expect(transcript).not.toContain('[calls]')
    expect(transcript).not.toContain('[stdout]')
  })

  // What each value would do if it were evaluated is to write PWNED in the log of calls
  const VALUES = [
    '#12',
    '12',
    '#PROJ-12',
    'PROJ-0',
    'PROJ-012',
    'proj-12',
    'PROJ-',
    'PROJ-1２',
    'PROJ-12\n',
    'PROJ-12 PROJ-13',
    'PROJ-12.*',
    'PROJ-[0-9]',
    '../PROJ-12',
    '--repo',
    '--help',
    '$(echo PWNED >> "$SF_CALLS")',
    '`echo PWNED >> "$SF_CALLS"`',
    'PROJ-12"; echo PWNED >> "$SF_CALLS"; "',
    'PROJ-12\'; echo PWNED >> "$SF_CALLS"; \''
  ]
  it.each(VALUES)('is refused as an argument: %j', async (value) => {
    const workflow = await run(['update-status', value, 'In progress'])
    expect(workflow).toContain('\nexit 2\n')
    expect(workflow).toContain(EXPECTED)
    expect(workflow).not.toContain('[calls]')

    const pr = await run(['ready-pr', value], { script: 'pr' })
    expect(pr).toContain('\nexit 2\n')
    expect(pr).toContain(EXPECTED)
    expect(pr).not.toContain('[calls]')
  })

  it.each([['status'], ['update-status'], ['create-pr'], ['link-subtask', 'PROJ-42'], ['milestone', 'progress'], ['transition-drafting', 'PROJ-42', 'spawning', '--ticket']])(
    'says that none was given: %s %s',
    async (...argv) => {
      const transcript = await run(argv.filter((arg) => typeof arg === 'string'))
      expect(transcript).toContain('\nexit 2\n')
      expect(transcript).toContain(`refused: it was given no ticket. ${EXPECTED}`)
      expect(transcript).not.toContain('[calls]')
    }
  )
})

describe('a ticket of the project', () => {
  it.each(COMMANDS.filter(([name]) => !name.startsWith('update-status, after')))('is taken by %s', async (_name, argv) => {
    const transcript = await run(argv('PROJ-42'))
    expect(transcript).not.toContain('is not a ticket of this project')
    expect(transcript).not.toContain('was given no ticket')
  })

  it('is what update-status and create-subtask find after their options', async () => {
    expect(await run(['update-status', '--skip-local-ci', 'why', 'PROJ-42', 'In progress'])).toContain('tool update-status PROJ-42 In progress')
    expect(await run(['create-subtask', '--type', 'task', 'PROJ-42', 'Child', '--bypass-srs', 'why'])).toContain('tool create-subtask')
  })
})

describe('the commands of the dispatcher', () => {
  const dispatcher = SCRIPT.slice(SCRIPT.lastIndexOf('\ncase "$COMMAND" in\n'))
  const commands = [...dispatcher.matchAll(/^ {2}([a-z][a-z| -]*)\)/gm)].flatMap((match) => match[1].split('|').map((name) => name.trim()))
  const FUNCTION = /^TICKET_ARGS=\(\)[^\n]*\nticket_args\(\) \{\n[\s\S]*?^\}\n/m.exec(SCRIPT)?.[0] ?? ''

  /** What `ticket_args` says of each call. */
  const classify = (calls: string[][]): string[] => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sf-ticket-args-'))
    try {
      const file = path.join(dir, 'classify.sh')
      writeFileSync(file, `${FUNCTION}\n${calls.map((call) => `ticket_args ${call.map((arg) => `'${arg}'`).join(' ')}\necho "$TICKET_ARGS_USE \${TICKET_ARGS[*]-}"`).join('\n')}\n`)
      return execFileSync('/bin/bash', [file], { encoding: 'utf8' })
        .trimEnd()
        .split('\n')
        .map((line) => line.trimEnd())
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('each say what they do with a ticket, so that a new one is not left unchecked', () => {
    expect(commands.length).toBeGreaterThan(35)
    expect(commands).toEqual(expect.arrayContaining(['status', 'create-pr', 'milestone', 'transition-drafting']))
    const uses = classify(commands.map((command) => [command]))
    expect(commands.filter((_command, index) => uses[index].startsWith('unknown'))).toEqual([])
  })

  it('are given a ticket, read one elsewhere, or have nothing to do with one', () => {
    expect(
      classify([
        ['update-status', 'PROJ-1', 'Done'],
        ['link-subtask', 'PROJ-1', 'PROJ-2'],
        ['sync-pr-review', '100'],
        ['create-ticket', 'task', 'T'],
        ['inspect-srs-tickets', '--no-parent'],
        ['milestone', 'create', 'v1'],
        ['milestone', 'of', 'PROJ-1'],
        ['help'],
        ['label', 'ensure', 'x'],
        ['nope', 'x']
      ])
    ).toEqual(['named PROJ-1', 'named PROJ-1 PROJ-2', 'read', 'read', 'read', 'none', 'named PROJ-1', 'none', 'none', 'unknown'])
  })
})

describe('how the project writes a ticket cannot be read', () => {
  const HELPER = '.claude/skills/sf-workflow/lib/ticket-key.sh'
  const STATUS = ['update-status', 'PROJ-42', 'In progress']
  const refused = (transcript: string): void => {
    expect(transcript).toContain('\nexit 2\n')
    expect(transcript).not.toContain('[calls]')
  }

  it.each([
    ['a project key that is not one', { style: 'key', projectKey: 'proj' }],
    ['a project key that would close the program', { style: 'key', projectKey: 'A") | halt #' }],
    ['a project key that is a command', { style: 'key', projectKey: '$(echo PWNED >> "$SF_CALLS")' }],
    ['a project key that is an expression', { style: 'key', projectKey: 'P.*' }],
    ['a project key with a newline', { style: 'key', projectKey: 'PROJ\n' }],
    ['a project key with a NUL', { style: 'key', projectKey: 'PROJ\u0000' }],
    ['no project key', { style: 'key' }],
    ['another style', { style: 'both' }],
    ['no object', 'key']
  ])('%s refuses the command, and is never read as numbers', async (_name, ticketKey) => {
    for (const ticket of ['PROJ-42', '42']) refused(await run(['update-status', ticket, 'In progress'], { workflow: { ticketKey } }))
    refused(await run(['ready-pr', '42'], { script: 'pr', workflow: { ticketKey } }))
  })

  it('keys on a board of GitHub issues refuse the command', async () => {
    const transcript = await run(STATUS, { workflow: { tool: 'github-projects' } })
    refused(transcript)
    expect(transcript).toContain('workflow.tool is "github-projects"')
  })

  it.each([
    ['cannot be parsed', 'if then'],
    ['ends the shell', 'exit 0\n'],
    ['holds none of its functions', '# nothing\n'],
    ['is missing', undefined]
  ])('a grammar that %s refuses, and names sf update', async (_name, content) => {
    const setup: Partial<Scenario> = content === undefined ? { git: [['clean', '-fdxq', path.dirname(HELPER)]] } : { files: { [HELPER]: content } }
    for (const [script, argv] of [
      ['workflow', STATUS],
      ['pr', ['create-pr', 'PROJ-42', '--title', 'T']]
    ] as const) {
      const transcript = await run([...argv], { script, ...setup })
      refused(transcript)
      expect(transcript).toContain(`${argv[0]} refused: the ticket key grammar`)
      expect(transcript).toContain('sf update')
    }
  })

  it('does not stop a command that has nothing to do with a ticket', async () => {
    const files = { [HELPER]: 'exit 0\n' }
    expect(await run(['help'], { files })).toContain('\nexit 0\n')
    expect(await run(['milestone', 'list'], { files })).toContain('tool milestone list')
  })
})
