import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { exitCodeOf, parseTicketArgument, TicketKeyRefusal } from '../../../commands/agents.shared'

// #1575 — the ticket a `sf agents` command line names, in the style of the project. A number stays the number it was; a key is one of this project; a style that
// does not hold is refused (exit 2) and never read as numbers.

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
const KEY = { tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' } }

describe('parseTicketArgument (#1575)', () => {
  let root: string
  const manifest = (workflow?: unknown, dir = root) => writeFile(join(dir, '.saasfoundry.json'), JSON.stringify({ version: 'test', projectName: 'demo', structure: 'cli', workflow }))
  const failure = async (value: string, cwd = root): Promise<Error> => {
    try {
      await parseTicketArgument(value, '--ticket', cwd)
    } catch (error) {
      return error as Error
    }
    throw new Error(`${value} was accepted`)
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'sf-ticket-argument-')))
  })
  afterEach(async () => rm(root, { recursive: true, force: true }))

  it.each<[string, unknown]>([
    ['no workflow', undefined],
    ['no ticketKey', { tool: 'github-projects' }],
    ['number style', { tool: 'github-projects', ticketKey: { style: 'number' } }]
  ])('reads a number, as a number, in a project with %s, and refuses a key with the message it always had', async (_, workflow) => {
    await manifest(workflow)
    expect(await parseTicketArgument('12', '--ticket', root)).toBe(12)
    const error = await failure('PROJ-12')
    expect(error.message).toBe("--ticket must be a positive integer, got 'PROJ-12'.")
    expect(exitCodeOf(error)).toBe(1)
  })

  it('reads a number where there is no manifest at all', async () => {
    expect(await parseTicketArgument('12', '--ticket', root)).toBe(12)
  })

  it('reads a key of the project in key style, as it is', async () => {
    await manifest(KEY)
    expect(await parseTicketArgument('PROJ-12', '--ticket', root)).toBe('PROJ-12')
  })

  it.each(['12', '#12', '#PROJ-12', 'proj-12', 'PROJ-0', 'PROJ-012', 'OTHER-12', 'PROJ-12 ', 'PROJ-12;id', ''])('refuses %j in key style, says the form it expects, and exits 1', async (value) => {
    await manifest(KEY)
    const error = await failure(value)
    expect(error.message).toBe(`--ticket must be a ticket key such as PROJ-12, got ${JSON.stringify(value)}.`)
    expect(exitCodeOf(error)).toBe(1)
  })

  it('reads the manifest at the top of the checkout from a subdirectory: a key project never passes for one with numbers', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root, env: cleanEnv })
    await manifest(KEY)
    const inner = join(root, 'packages', 'one')
    await mkdir(inner, { recursive: true })
    expect(await parseTicketArgument('PROJ-12', '--ticket', inner)).toBe('PROJ-12')
    expect((await failure('12', inner)).message).toContain('a ticket key such as PROJ-12')
    // the manifest where the command runs wins over the one at the top
    await manifest({ tool: 'github-projects' }, inner)
    expect(await parseTicketArgument('12', '--ticket', inner)).toBe(12)
  })

  it.each<[string, unknown, string]>([
    ['a field that is text', { ticketKey: 'PROJ' }, 'workflow.ticketKey is not an object. '],
    ['a style it does not know', { ticketKey: { style: 'jira' } }, 'workflow.ticketKey.style is neither "number" nor "key". '],
    ['a key that is no project key', { ticketKey: { style: 'key', projectKey: 'proj' } }, 'workflow.ticketKey.projectKey is not a project key. '],
    ['keys on GitHub Projects', { ...KEY, tool: 'github-projects' }, 'workflow.ticketKey.style is "key" and workflow.tool is "github-projects"']
  ])('refuses %s with exit 2, whatever the ticket is', async (_, workflow, message) => {
    await manifest(workflow)
    for (const value of ['12', 'PROJ-12']) {
      const error = await failure(value)
      expect(error).toBeInstanceOf(TicketKeyRefusal)
      expect(error.message).toContain(message)
      expect(exitCodeOf(error)).toBe(2)
    }
  })

  it('refuses a manifest that is no JSON with exit 2: how the project writes a ticket cannot be told', async () => {
    await writeFile(join(root, '.saasfoundry.json'), '{')
    expect(exitCodeOf(await failure('12'))).toBe(2)
  })

  // The shell helper refuses the same (`lib/ticket-key.sh`): what is there and cannot be read is never "no manifest"
  it.each<[string, (path: string) => Promise<unknown>]>([
    ['a link to nothing', (path) => symlink(join(root, 'gone.json'), path)],
    ['a link to itself', (path) => symlink(path, path)],
    ['a folder', (path) => mkdir(path)]
  ])('refuses a manifest that is %s with exit 2, where the command runs and at the top of the checkout', async (_, make) => {
    execFileSync('git', ['init', '-q'], { cwd: root, env: cleanEnv })
    const inner = join(root, 'inner')
    await mkdir(inner)
    await make(join(root, '.saasfoundry.json'))
    for (const cwd of [root, inner]) {
      const error = await failure('12', cwd)
      expect(error.message).toContain('.saasfoundry.json could not be read as a manifest. Fix the manifest')
      expect(exitCodeOf(error)).toBe(2)
    }
  })

  it('reads a manifest through a link that leads to one', async () => {
    await writeFile(join(root, 'real.json'), JSON.stringify({ workflow: KEY }))
    await symlink(join(root, 'real.json'), join(root, '.saasfoundry.json'))
    expect(await parseTicketArgument('PROJ-12', '--ticket', root)).toBe('PROJ-12')
  })

  it('reads nothing when no ticket was given: a broken field does not stop a command that names no ticket', async () => {
    await manifest({ ticketKey: 'PROJ' })
    expect(await parseTicketArgument(undefined, '--ticket', root)).toBeUndefined()
  })

  it('leaves every other failure at exit 1', () => {
    expect(exitCodeOf(new Error('x'))).toBe(1)
    expect(exitCodeOf('x')).toBe(1)
  })
})
