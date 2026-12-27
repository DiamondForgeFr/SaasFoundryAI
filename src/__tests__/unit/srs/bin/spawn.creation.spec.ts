import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PageRef, RawContent, ResolvedParent, SrsAdapter } from '../../../../builders/srs/types'
import { registerSrsBackend, unregisterSrsBackend } from '../../../../srs'
import { runSpawn, SpawnIO, SpawnOptions } from '../../../../srs/bin/spawn'
import { mayExistHint, OLDER_EPIC_LINE, OLDER_SUBTASK_LINE, readCreatedTicket } from '../../../../srs/spawn/creation'
import { TicketKeyStyle } from '../../../../workflow/ticket-key'

/**
 * #1575 — how spawn creates a ticket and reads which one it got. A second ticket must never come from a late step that failed, nor
 * from an answer that could not be read. The default IO runs here against a double of `workflow-cli.sh` in a folder of its own, which
 * logs every call: no ticket and no page is ever created.
 */

const BACKEND = 'spawn-creation-backend'
const FEATURE: ResolvedParent = { id: 'feature', name: 'Projects', url: 'https://srs.test/projects' }
const FR_URL = "https://srs.test/fr-1?a='b"
const KEY: TicketKeyStyle = { style: 'key', projectKey: 'PROJ' }
const NUMBER: TicketKeyStyle = { style: 'number' }
const LINE = '✓ Subtask #12 linked to parent #7'

const adapter = {
  init: async () => undefined,
  resolveParent: async () => FEATURE,
  fetchPage: async (pageId: string): Promise<RawContent> => ({ pageId, title: '', url: '', blocks: [] }),
  listChildren: async (): Promise<PageRef[]> => [{ id: 'fr1', url: FR_URL, title: 'FR-PROJ-001 — Create a project' }]
} as unknown as SrsAdapter

/** Every command answers what `<command>.out` holds and exits with what `<command>.code` holds. */
const WORKFLOW_DOUBLE = `#!/usr/bin/env bash
printf '%s|' "$@" | tr '\\n' ' ' >> calls.log
echo >> calls.log
case "$1" in
  add-to-project) echo '{"action":"kept","status":"Backlog"}' ;;
  inspect-srs-tickets) [ -f inspect.out ] && cat inspect.out || echo '[]' ;;
  *) [ ! -f "$1.out" ] || cat "$1.out" ;;
esac
[ ! -f "$1.code" ] || exit "$(cat "$1.code")"
`

describe('readCreatedTicket', () => {
  const answer = (ticket: unknown): string => JSON.stringify({ ticket, url: 'https://x.test/12' })

  it.each<[string, string, TicketKeyStyle, string]>([
    ['the object', `${answer('12')}\n`, NUMBER, '12'],
    ['the object, over several lines', JSON.stringify({ ticket: '12' }, null, 2), NUMBER, '12'],
    ['a key', answer('PROJ-12'), KEY, 'PROJ-12'],
    ['the line of an older skill', `${LINE}\n`, NUMBER, '12'],
    ['that line in its colours', `\u001b[0;32m${LINE}\u001b[0m\nIssue URL: https://x.test/12\n`, NUMBER, '12'],
    ['that line in key style, where no such skill exists', `${LINE}\n`, KEY, ''],
    ['that line after a reason that reads like it', `  Reason: follows #9 linked to it\n${LINE}\n`, NUMBER, '12'],
    ['the last one, after a reason that holds a whole line', `✓ Subtask #9 linked to parent #7\n${LINE}\n`, NUMBER, '12'],
    ['no line that only holds it', `Reason: ${LINE}\n${LINE} again\n`, NUMBER, ''],
    ['no object that text came before', `warning: #9 linked elsewhere\n${answer('12')}\n`, NUMBER, ''],
    ['no line next to an object', `${LINE.replace('12', '9')}\n${answer('12')}\n`, NUMBER, ''],
    ['a number where a key is due', answer('12'), KEY, ''],
    ['a key where a number is due', answer('PROJ-12'), NUMBER, ''],
    ['a key of another project', answer('OTHER-12'), KEY, ''],
    ['a number that is no string', answer(12), NUMBER, ''],
    ['a ticket that carries a command', answer('12; rm -rf .'), NUMBER, ''],
    ['a ticket with a #', answer('#12'), NUMBER, ''],
    ['an object with no ticket, even when its address reads like the line', '{"url":"#12 linked"}', NUMBER, ''],
    ['two objects', `${answer('12')}\n${answer('13')}\n`, NUMBER, ''],
    ['null', 'null', NUMBER, ''],
    ['an array', '["12"]', NUMBER, ''],
    ['nothing', '', NUMBER, '']
  ])('reads %s', (_what, stdout, key, ticket) => {
    expect(readCreatedTicket(stdout, key, OLDER_SUBTASK_LINE)).toBe(ticket)
  })

  it('reads the line of an older skill for an Epic the same way', () => {
    const read = (stdout: string): string => readCreatedTicket(stdout, NUMBER, OLDER_EPIC_LINE)
    expect(read('Reason: Epic #9 created first\n\u001b[0;32m✓ Epic #41 created\u001b[0m\nIssue URL: https://x.test/41\n')).toBe('41')
    expect(read('Reason: Epic #9 created first\n')).toBe('')
  })

  // An older skill printed these lines, and this one still does without --json: the double below must not drift from them
  it('knows the lines the board script prints', () => {
    const script = readFileSync(join(__dirname, '../../../../../.claude/skills/sf-tool-github-projects/github-projects-cli.sh'), 'utf8')
    expect(script).toContain('✓ Subtask #${CHILD_NUMBER} linked to parent #${PARENT_NUMBER}${NC}"')
    expect(script).toContain('✓ Epic #${EPIC_NUMBER} created${NC}"')
  })
})

describe('mayExistHint', () => {
  it('names a read-only command, with the address of the page as one word of it', () => {
    const requirement = { frId: 'FR-1', title: 'T', frPageUrl: FR_URL }
    expect(mayExistHint('PROJ-7', requirement)).toContain(`workflow-cli.sh inspect-srs-tickets PROJ-7 --fr 'FR-1=https://srs.test/fr-1?a='\\''b'\n`)
    expect(mayExistHint(null, requirement)).toContain('inspect-srs-tickets --no-parent --fr ')
  })

  it('says how to go on with an Epic that does exist, which a later run would not adopt', () => {
    const requirement = { frId: 'FR-1', title: 'T', frPageUrl: FR_URL }
    expect(mayExistHint(null, requirement)).toContain('If the Epic does exist, spawn again with --ticket <n>')
    expect(mayExistHint('7', requirement)).not.toContain('--ticket')
  })
})

describe('sf srs spawn, creating through the workflow CLI', () => {
  let project: string
  let previousCwd: string
  let out: string[]
  let err: string[]

  const put = (name: string, content: string): void => writeFileSync(join(project, name), content)
  const manifest = (workflow: unknown): void => put('.saasfoundry.json', JSON.stringify({ tools: { srs: { backend: BACKEND } }, workflow }))
  const calls = (command?: string): string[] => {
    const log = join(project, 'calls.log')
    const all = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
    return command ? all.filter((line) => line.startsWith(`${command}|`)) : all
  }
  const spawn = (over: Partial<SpawnOptions> = {}, io?: SpawnIO): Promise<number> =>
    runSpawn({ epic: 'projects', dryRun: false, manifestPath: '.saasfoundry.json', bypassReason: 'spawned-from-srs', ...over }, io)
  const answer = (command: string, ticket: string, code = 0): void => {
    put(`${command}.out`, `${JSON.stringify({ ticket, url: `https://x.test/${ticket}` })}\n`)
    put(`${command}.code`, String(code))
  }

  beforeEach(() => {
    previousCwd = process.cwd()
    project = mkdtempSync(join(tmpdir(), 'sf-spawn-creation-'))
    mkdirSync(join(project, '.claude/skills/sf-workflow'), { recursive: true })
    put('.claude/skills/sf-workflow/workflow-cli.sh', WORKFLOW_DOUBLE)
    chmodSync(join(project, '.claude/skills/sf-workflow/workflow-cli.sh'), 0o755)
    // A Jira adapter that says nothing of its texts (#1579). There is none for GitHub: spawn asks it for nothing
    mkdirSync(join(project, '.claude/skills/sf-tool-jira'), { recursive: true })
    put('.claude/skills/sf-tool-jira/jira-cli.sh', `echo '{"contract":1,"commands":["status"],"optional":{}}'\n`)
    process.chdir(project)
    out = []
    err = []
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk))
      return true
    })
    jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      err.push(String(chunk))
      return true
    })
    registerSrsBackend(BACKEND, () => adapter)
    manifest(undefined)
  })
  afterEach(() => {
    unregisterSrsBackend(BACKEND)
    process.chdir(previousCwd)
    rmSync(project, { recursive: true, force: true })
    jest.restoreAllMocks()
  })

  describe.each([
    ['number', undefined, '41', '42', '#41', '#42'],
    ['key', { tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' } }, 'PROJ-41', 'PROJ-42', 'PROJ-41', 'PROJ-42']
  ])('in %s style', (_style, workflow, epic, story, shownEpic, shownStory) => {
    beforeEach(() => {
      manifest(workflow)
      answer('create-epic', epic)
      answer('create-subtask', story)
    })

    it('asks for the object, reads the ticket from it, and passes the ticket on as it is', async () => {
      await expect(spawn({ draftingTicket: story })).resolves.toBe(0)

      expect(err.join('')).toBe('')
      expect(out.join('')).toContain(`  ✓ Epic ${shownEpic} « Projects »\n  ✓ FR-PROJ-001 → ${shownStory}\n\nspawn: created 1, reused 0, skipped 0 Story ticket(s) under ${shownEpic}.\n`)
      expect(calls('create-epic')[0]).toMatch(/\|--bypass-srs\|spawned-from-srs\|--json\|$/)
      expect(calls('create-epic')[0]).toContain(`_Drafted in ${shownStory}._`)
      expect(calls('create-subtask')[0]).toMatch(new RegExp(`^create-subtask\\|${epic}\\|FR-PROJ-001: Create a project\\|.*\\|--bypass-srs\\|spawned-from-srs\\|--json\\|$`))
      expect(calls('add-to-project')).toEqual([epic, story].map((ticket) => `add-to-project|${ticket}|--status|Backlog|--json|`))
      expect(calls('link-subtask')).toEqual([])
    })

    it('goes on with a Story whose creation stopped after the ticket existed: linked again, never created again', async () => {
      answer('create-subtask', story, 1)

      await expect(spawn()).resolves.toBe(0)

      expect(calls('create-subtask')).toHaveLength(1)
      expect(calls('link-subtask')).toEqual([`link-subtask|${epic}|${story}|`])
      expect(out.join('')).toContain(`${shownStory} exists but its creation did not finish (create-subtask exited 1 after creating it): linked under ${shownEpic}`)
      expect(out.join('')).toContain('created 1, reused 0')
    })

    it('stops when that Story cannot be linked, and names the ticket and the command that finishes it', async () => {
      answer('create-subtask', story, 1)
      put('link-subtask.code', '1')

      await expect(spawn()).resolves.toBe(8)

      expect(calls('create-subtask')).toHaveLength(1)
      expect(err.join('')).toContain(`${shownStory} exists, but its creation did not finish`)
      expect(err.join('')).toContain(`Do not create it again. Finish with: workflow-cli.sh link-subtask ${epic} ${story}\n`)
      expect(calls('add-to-project')).toEqual([])
    })

    it('stops on an Epic whose creation did not finish, before any Story, and says how to go on with it', async () => {
      answer('create-epic', epic, 1)

      await expect(spawn()).resolves.toBe(8)

      expect(calls('create-epic')).toHaveLength(1)
      expect(calls('create-subtask')).toEqual([])
      expect(err.join('')).toContain(`Epic ${shownEpic} « Projects » exists, but its creation did not finish — create-epic exited 1 after creating it`)
      expect(err.join('')).toContain(`spawn again with --ticket ${epic}`)
    })

    it.each(['create-epic', 'create-subtask'])('stops when the answer of %s names no ticket of the project, and says that one may exist', async (command) => {
      for (const stdout of ['', 'done\n', '{"ticket":"OTHER-9"}\n', '{"url":"https://x.test/9"}\n']) {
        rmSync(join(project, 'calls.log'), { force: true })
        err.length = 0
        put(`${command}.out`, stdout)

        await expect(spawn()).resolves.toBe(8)

        expect(calls(command)).toHaveLength(1)
        expect(err.join('')).toContain(`output\n  A ticket may exist all the same.`)
        expect(err.join('')).toContain(`workflow-cli.sh inspect-srs-tickets ${command === 'create-epic' ? '--no-parent' : epic} --fr 'FR-PROJ-001=`)
      }
    })

    it.each(['create-epic', 'create-subtask'])('stops when %s failed and said nothing, and says that a ticket may exist', async (command) => {
      put(`${command}.out`, '')
      put(`${command}.code`, '1')

      await expect(spawn()).resolves.toBe(8)

      expect(calls(command)).toHaveLength(1)
      expect(err.join('')).toContain('failed to create')
      expect(err.join('')).toContain('A ticket may exist all the same.')
    })
  })

  it('reads the lines of an older workflow skill, which ignores --json', async () => {
    put('create-epic.out', '✓ Epic #41 created\nIssue URL: https://x.test/41\n')
    put('create-subtask.out', '  Reason: follows #9 linked to it\n✓ Subtask #42 linked to parent #41\nIssue URL: https://x.test/42\n')

    await expect(spawn()).resolves.toBe(0)

    expect(out.join('')).toContain('✓ FR-PROJ-001 → #42\n')
    expect(calls('add-to-project').map((line) => line.split('|')[1])).toEqual(['41', '42'])
  })

  describe('what key style refuses before any call', () => {
    const KEYED = { tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' } }

    it.each(['12', '#PROJ-12', 'OTHER-12', 'proj-12', 'PROJ-12 PROJ-13'])('refuses %s as a ticket', async (ticket) => {
      manifest(KEYED)

      await expect(spawn({ ticket })).resolves.toBe(2)
      await expect(spawn({ ticket: 'PROJ-1', draftingTicket: ticket })).resolves.toBe(2)

      expect(err.join('')).toBe(['--ticket', '--drafting-ticket'].map((flag) => `✗ spawn: ${flag} must be a ticket key such as PROJ-12 (got ${JSON.stringify(ticket)})\n`).join(''))
      expect(calls()).toEqual([])
    })

    it.each([
      ['a style nobody knows', { ticketKey: { style: 'jira' } }, 'workflow.ticketKey.style'],
      ['a project key that is an expression', { ticketKey: { style: 'key', projectKey: '.*' } }, 'workflow.ticketKey.projectKey'],
      ['keys on GitHub', { ...KEYED, tool: 'github-projects' }, 'github-projects']
    ])('refuses %s', async (_what, workflow, message) => {
      manifest(workflow)

      await expect(spawn()).resolves.toBe(2)

      expect(err.join('')).toContain(message)
      expect(calls()).toEqual([])
    })

    it('recovers no ticket of another project after a creation that said nothing', async () => {
      manifest(KEYED)
      answer('create-epic', 'PROJ-41')
      put('create-subtask.code', '1')
      const io = `${WORKFLOW_DOUBLE}`.replace("echo '[]'", `{ [ "$2" = PROJ-41 ] && cat after.out || echo '[]'; }`)
      put('.claude/skills/sf-workflow/workflow-cli.sh', io)
      const stranger = { number: 'OTHER-9', title: 'x', state: 'OPEN', boardStatus: null, parentNumber: null, issueType: 'sf-story', url: '', srsLinks: [FR_URL], frIds: [] }
      put('after.out', JSON.stringify([stranger]))

      await expect(spawn()).resolves.toBe(8)

      expect(calls('link-subtask')).toEqual([])
      expect(calls('create-subtask')).toHaveLength(1)
    })

    it('creates nothing when the board answers with a ticket of another project', async () => {
      manifest(KEYED)
      const stranger = { number: 'OTHER-9', title: 'FR-PROJ-001: x', state: 'OPEN', boardStatus: null, parentNumber: null, issueType: 'sf-story', url: '', srsLinks: [FR_URL], frIds: [] }
      put('inspect.out', JSON.stringify([stranger]))

      await expect(spawn()).resolves.toBe(10)

      expect(err.join('')).toContain('"OTHER-9", which is no ticket of this project')
      expect(calls().every((line) => line.startsWith('inspect-srs-tickets|'))).toBe(true)
    })
  })

  // Number style never checked these options: the workflow CLI does. That must not change
  it('leaves an option of number style as it was given', async () => {
    await expect(spawn({ ticket: '#41', dryRun: true })).resolves.toBe(0)

    expect(out.join('')).toContain('planning Story tickets under ##41\n')
  })
})
