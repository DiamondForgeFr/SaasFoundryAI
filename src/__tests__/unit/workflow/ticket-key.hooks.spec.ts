import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import table from '../../fixtures/ticket-key/cases.json'
import { spawnSync } from '../../helpers/bounded-child'
import { commitPatternInStyle, commitSentencesInStyle, renderCommitlintConfig, SHIPPED_COMMITLINT_CONFIG } from '../../../workflow/commitlint-config'
import { readTicketKey, type TicketKeyStyle } from '../../../workflow/ticket-key'

/**
 * The two places of a generated project that hold their own copy of the ticket key grammar (#1575): `.husky/workflow-branch-guard.mjs`, which stands
 * alone, and commitlint, rendered for the key. The table of `ticket-key.conformance.spec.ts` runs through both, as git and husky start them.
 */
const ROOT = path.resolve(__dirname, '../../../..')
const GUARD = path.join(ROOT, 'scaffolds/overlays/monorepo/root/.husky/workflow-branch-guard.mjs')
const COMMITLINT_CLI = path.join(ROOT, 'node_modules/@commitlint/cli/cli.js')
const SHIPPED = readFileSync(SHIPPED_COMMITLINT_CONFIG, 'utf8')

type Style = 'number' | 'key'
interface TicketCase {
  style: Style
  position: string
  input: string
  ticket: string | null
}
const tickets = table.tickets as TicketCase[]
const fields = table.fields as { name: string; manifest: { workflow?: Record<string, unknown> }; key?: string; refused?: string }[]
const KEY: TicketKeyStyle = { style: 'key', projectKey: table.projectKey }
const TICKET_KEY = { style: 'key', projectKey: table.projectKey }

jest.setTimeout(60_000)

let dir: string
beforeAll(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'sf-ticket-hooks-')))
  // commitlint resolves what the configuration extends from the folder it stands in
  symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'))
  writeFileSync(path.join(dir, 'number.mjs'), renderCommitlintConfig(SHIPPED, { style: 'number' }))
  writeFileSync(path.join(dir, 'key.mjs'), renderCommitlintConfig(SHIPPED, KEY))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const env = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_') && !name.startsWith('SF_WORKFLOW_BYPASS_')))

/** The guard as the pre-push hook runs it: git gives it the pushed names. */
function push(workflow: unknown, branch: string): { allowed: boolean; stderr: string } {
  const project = mkdtempSync(path.join(dir, 'project-'))
  writeFileSync(path.join(project, '.saasfoundry.json'), JSON.stringify({ mainBranch: 'main', workflow }))
  const run = spawnSync(process.execPath, [GUARD, 'push'], { cwd: project, encoding: 'utf8', env: env(), input: `refs/heads/x ${'1'.repeat(40)} refs/heads/${branch} ${'0'.repeat(40)}\n` })
  expect([0, 1]).toContain(run.status)
  return { allowed: run.status === 0, stderr: run.stderr }
}

function lint(style: Style, header: string): { accepted: boolean; stdout: string } {
  const run = spawnSync(process.execPath, [COMMITLINT_CLI, '--config', path.join(dir, `${style}.mjs`)], { cwd: dir, encoding: 'utf8', env: env(), input: `${header}\n` })
  // A refusal names a rule: a commitlint that did not start refuses nothing
  expect([run.status === 0, run.stdout.includes('✖'), run.stderr]).toEqual([run.status === 0, run.status !== 0, ''])
  return { accepted: run.status === 0, stdout: run.stdout }
}

describe('the branch guard', () => {
  const workflowOf = (style: Style): unknown => ({ tool: style === 'key' ? 'jira' : 'github-projects', ...(style === 'key' && { ticketKey: TICKET_KEY }) })
  /** What number style has always let through, and this ticket does not change: a number with leading zeros. */
  const DECLARED = ['feature/012-thing']

  it.each(tickets.filter((row) => row.position === 'branch').map((row) => [row.style, row.input, row] as const))('%s style, reads %s as the grammar does', (_style, _input, row) => {
    const expected = row.ticket !== null || (row.style === 'number' && DECLARED.includes(row.input))
    expect(push(workflowOf(row.style), row.input).allowed).toBe(expected)
  })

  it.each(fields.filter((row) => row.manifest.workflow).map((row) => [row.name, row] as const))('takes or refuses the field as the readers do: %s', (_name, row) => {
    // A `workflow: false` block names no branch: this guard has nothing to check, as before
    if (typeof row.manifest.workflow !== 'object') return
    const read = readTicketKey(row.manifest)
    const branch = `feature/${!read.ok || read.key.style === 'number' ? '12' : `${read.key.projectKey}-12`}-thing`
    const run = push(row.manifest.workflow, branch)
    expect(run.allowed).toBe(row.refused === undefined)
    if (row.refused !== undefined) {
      expect(run.stderr).toContain('No ticket branch can match until .saasfoundry.json is repaired: workflow.ticketKey')
      // The manifest can still be repaired
      expect(push(row.manifest.workflow, 'main').allowed).toBe(true)
      expect(push(row.manifest.workflow, 'rc-1.6.0').allowed).toBe(true)
    }
  })

  it('reads every spelling of the ticket placeholder with keys, and only {N} as a number', () => {
    for (const placeholder of ['{N}', '{ticket}', '{number}', '{issue-number}']) {
      const branchNaming = { feature: `feature/${placeholder}-{description}` }
      expect([placeholder, push({ tool: 'jira', ticketKey: TICKET_KEY, branchNaming }, 'feature/PROJ-12-x').allowed]).toEqual([placeholder, true])
      expect([placeholder, push({ tool: 'jira', ticketKey: TICKET_KEY, branchNaming }, 'feature/audit-x').allowed]).toEqual([placeholder, false])
      expect([placeholder, push({ tool: 'jira', branchNaming }, 'feature/audit-x').allowed]).toEqual([placeholder, placeholder !== '{N}'])
    }
  })

  it('shows a key in the branch to rename to', () => {
    const { stderr } = push(workflowOf('key'), 'feature/12-thing')
    expect(stderr).toContain('HEAD:feature/PROJ-<N>-<description>')
    expect(stderr).toContain('The ticket is a key, such as PROJ-12')
    expect(push(workflowOf('number'), 'feature/x').stderr).not.toContain('ticketKey')
  })
})

describe('commitlint', () => {
  /** The shell reads `type(#12)!:`, which the shipped headerPattern has always refused, in both styles. */
  const breaking = (input: string): boolean => /\)!:/.test(input)

  it.each(tickets.filter((row) => row.position === 'header').map((row) => [row.style, row.input, row] as const))('%s style, reads %s as the grammar does', (style, input, row) => {
    expect(lint(style, input).accepted).toBe(row.ticket !== null && !breaking(input))
  })

  it.each(['feat(PROJ-0): x', 'feat(PROJ-012): x', 'feat(XPROJ-12): x', 'feat(PROJ-12;id): x', 'feat(PROJ-TBD): x', 'feat: x'])('refuses %s with keys', (header) => {
    expect(lint('key', header).accepted).toBe(false)
  })

  it('says what the scope must be', () => {
    expect(lint('key', 'feat(#12): x').stdout).toContain('the scope must be the key of an existing ticket, as (PROJ-123): (#12) is not one')
  })

  it.each(['feat(PROJ-12): x #comment done', 'feat(PROJ-12): x #45', 'feat(PROJ-12): x (#45) #close', 'feat(PROJ-12): x (#45', 'feat(PROJ-12): (#45) x'])(
    'refuses a # command in a header: %s',
    (header) => {
      const run = lint('key', header)
      expect(run.accepted).toBe(false)
      expect(run.stdout).toContain('the header must not hold a #')
    }
  )

  it('takes the pull request number GitHub adds, and a # in the body', () => {
    expect(lint('key', 'feat(PROJ-12): x (#45)').accepted).toBe(true)
    expect(lint('key', 'feat(PROJ-12): x\n\nSee #45.').accepted).toBe(true)
  })

  it('is the shipped file, byte for byte, in number style', () => {
    expect(renderCommitlintConfig(SHIPPED, { style: 'number' })).toBe(SHIPPED)
  })

  it('is never half-rendered: a shipped file that lost or repeats a fragment is refused', () => {
    for (const fragment of ['/^#\\d+$/.test(scope)', 'as (#123)', 'headerPattern: /^']) {
      expect(() => renderCommitlintConfig(SHIPPED.replace(fragment, 'changed'), KEY)).toThrow('holds 0 times, not once')
    }
    expect(() => renderCommitlintConfig(SHIPPED + SHIPPED, KEY)).toThrow('holds 2 times, not once')
  })
})

describe('the commit pattern of the manifest', () => {
  it.each([
    ['type(#N): description', 'type(N): description'],
    ['<type>(#<ticket>): <description>', '<type>(<ticket>): <description>'],
    ['{type}(#{N}): {description}', '{type}({N}): {description}']
  ])('goes from %s to %s and back, and stays when applied again', (number, key) => {
    expect(commitPatternInStyle(number, 'key')).toBe(key)
    expect(commitPatternInStyle(key, 'key')).toBe(key)
    expect(commitPatternInStyle(key, 'number')).toBe(number)
    expect(commitPatternInStyle(number, 'number')).toBe(number)
  })

  it.each(['type(scope): description', '#N type: description', 'type(#N): x (#N)', 'type(#N): x (#45)', 'type(#TICKET): x', '(#ID) x', '(#{ticketNumber}) x', '(#issue) x', '(#123) x', ''])(
    'leaves %j, where the ticket is not told apart',
    (pattern) => {
      expect([commitPatternInStyle(pattern, 'key'), commitPatternInStyle(pattern, 'number')]).toEqual([pattern, pattern])
    }
  )
})

describe('the sentences that show a commit', () => {
  const files = ['monorepo/root/AGENTS.md', 'monorepo/root/README.md'].map((file) => path.join(ROOT, 'scaffolds/overlays', file))
  const all = [...files, ...['api', 'web'].map((app) => path.join(ROOT, 'scaffolds/blueprints', app, 'AGENTS.md'))]

  it.each(all.map((file) => [path.relative(ROOT, file), file] as const))('%s has no numbered form left with keys, and comes back', (_name, file) => {
    const shipped = readFileSync(file, 'utf8')
    expect(shipped).toContain('(#<ticket>)')
    const key = commitSentencesInStyle(shipped, 'key')
    expect(key).toContain('`<type>(<ticket>): <description>`')
    expect(key).not.toMatch(/\(#<|with the ticket number/)
    expect(commitSentencesInStyle(key, 'number')).toBe(shipped)
    expect(commitSentencesInStyle(shipped, 'number')).toBe(shipped)
  })

  it('has no numbered commit left in the examples of the web README, and comes back', () => {
    const shipped = readFileSync(path.join(ROOT, 'scaffolds/blueprints/web/README.md'), 'utf8')
    expect(shipped.match(/commit -m "\w+\(#\d+\)/g)).toHaveLength(3)
    const key = commitSentencesInStyle(shipped, 'key')
    expect(key).not.toMatch(/\(#\d+\)/)
    expect(commitSentencesInStyle(key, 'number')).toBe(shipped)
  })
})
