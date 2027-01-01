import { execFile } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import {
  allowComments,
  allowCreations,
  allowEdits,
  allowMoves,
  allowUi,
  buildSandbox,
  CLASSIC,
  manifestOf,
  removeSandbox,
  runOnSite,
  type Sandbox,
  type Site,
  type SiteIssue,
  siteOf
} from '../../helpers/jira-site-stub'

jest.setTimeout(120_000)

// FR-BRD-004, AC-1 (#1578) — the guards of workflow-cli.sh read a board through the output of its adapter. The same ticket is put in both tools, each row runs
// github-projects-cli.sh and jira-cli.sh on it, and every difference has to be one the row names. A command added to jira-cli.sh gets its rows here.
const execFileP = promisify(execFile)
const GITHUB = path.resolve(__dirname, '../../../../scaffolds/skills-templates/tools/github-projects/github-projects-cli.sh')

interface Ticket {
  title: string
  /** The logical status, null for a ticket that has none of the workflow. */
  status: string | null
  labels: string[]
  type: string
  parent: string | null
  /** The column of the GitHub board, when the workflow does not declare it. */
  column?: string
  /** The labels as they were typed in Jira, when not as the workflow writes them. */
  typed?: string[]
  /** Its description and its comments, as Markdown. Every one of them is text that is a paragraph in Jira. */
  body?: string
  comments?: string[]
  /** Its children, numbered from 21. */
  children?: Partial<Ticket>[]
  /** The validation of its mockup: a comment in GitHub, a property in Jira. */
  validation?: Record<string, string>
}
const TICKET: Ticket = { title: 'Sample ticket', status: 'In Progress', labels: ['complexity: medium', 'nature:internal', 'ui'], type: 'sf-story', parent: 'Sample epic' }
/** Ticket 12 as both tools hold it, or no such ticket, or a tool that answers nothing. */
type World = Partial<Ticket> | 'absent' | 'down'

let sandbox: Sandbox
let github: string
beforeAll(async () => {
  sandbox = await buildSandbox()
  github = mkdtempSync(path.join(tmpdir(), 'sf-board-output-'))
  mkdirSync(path.join(github, 'bin'))
  // Answers by what it is asked, and applies `--jq` as gh does
  writeFileSync(
    path.join(github, 'bin/gh'),
    `#!/bin/bash
for arg in "$@"; do [ "$previous" = --jq ] && filter="$arg"; previous="$arg"; done
case "$*" in
  "repo view"*) echo '{"nameWithOwner":"FakeOrg/FakeRepo"}' | jq -r "\${filter:-.}"; exit 0 ;;
  "issue create --title "*) [ -f "${github}/labels" ] && echo https://github.com/FakeOrg/FakeRepo/issues/13; exit ;;
  "issue view 12 --json id --jq"* | "issue view 13 --json id --jq"*) [ -f "${github}/labels" ] && echo node; exit ;;
  "issue view 13 --json url --jq"*) echo https://github.com/FakeOrg/FakeRepo/issues/13; exit ;;
  *addSubIssue*) echo '{"data":{"addSubIssue":{}}}'; exit ;;
  *issueType*) file=type ;;
  *projectItems*) [[ "$*" =~ \\ n=([0-9]+) ]]; file="board-\${BASH_REMATCH[1]}" ;;
  *"/issues/12/parent"*) file=parent ;;
  *"/issues/12/sub_issues"*) file=children ;;
  "project item-list 42 "*) file=items ;;
  "issue view 12 --json labels"*) file=labels ;;
  "issue view 12 --json title,body" | "issue view 12 --json number,title,body,state,"*) file=ticket ;;
  "issue comment 12 --body-file "*) [ -f "${github}/labels" ] && grep -q '[^[:space:]]' "$5"; exit ;;
  "label create "*) exit 0 ;;
  *"/issues/12/comments?per_page=100") file=validation ;;
  "project view 42"*) file=project ;;
  "project field-list 42"*) file=fields ;;
  "issue view 12 --json state"*) file=state ;;
  "project item-edit"* | "issue edit 12 --"*) [ -f "${github}/labels" ]; exit ;;
  *) echo "unexpected: gh $*" >&2; exit 9 ;;
esac
[ -f "${github}/$file" ] || exit 1
jq -r "\${filter:-.}" "${github}/$file"
`
  )
  chmodSync(path.join(github, 'bin/gh'), 0o755)
  for (const dir of [github, sandbox.project]) {
    for (const [name, text] of Object.entries({ 'note.md': 'A note.\n', 'blank.md': '\n \n', 'long.md': 'x'.repeat(65_537) })) writeFileSync(path.join(dir, name), text)
  }
  writeFileSync(path.join(github, '.saasfoundry.json'), JSON.stringify({ workflow: { projectUrl: 'https://github.com/orgs/FakeOrg/projects/42' } }))
})
afterAll(async () => {
  rmSync(github, { recursive: true, force: true })
  await removeSandbox(sandbox)
})

interface Output {
  code: number
  stdout: string
}

/** The comment github-projects-cli.sh writes for a validation. */
const commentOf = ({ kind, mockup, approvedBy, supplied, date }: Record<string, string>): string =>
  [
    '<!-- sf-ui-validation:v1 -->',
    ...(kind === 'mockup'
      ? ['- Kind: mockup', `- Mockup: ${mockup}`, `- Approved by: ${approvedBy}`, `- Approved on: ${date}`]
      : ['- Kind: supplied by the developer', `- Supplied: ${supplied}`, `- Recorded on: ${date}`])
  ].join('\n')

async function onGithub(world: World, args: string[]): Promise<Output> {
  const put = (file: string, body: unknown): void => {
    rmSync(path.join(github, file), { force: true })
    if (body !== null) writeFileSync(path.join(github, file), JSON.stringify(body))
  }
  const ticket = typeof world === 'string' ? null : { ...TICKET, ...world }
  const absent = { data: { repository: { issue: null } } }
  const boardOf = ({ title, status, column }: Ticket): unknown => {
    const name = column ?? status
    const nodes = [{ id: 'x', project: { number: 42 }, fieldValueByName: name ? { name } : null }]
    return { data: { repository: { issue: { title, state: status === 'Done' ? 'CLOSED' : 'OPEN', projectItems: { nodes } } } } }
  }
  put('type', ticket ? { data: { repository: { issue: { issueType: { name: ticket.type } } } } } : world === 'absent' ? absent : null)
  put('board-12', ticket ? boardOf(ticket) : world === 'absent' ? absent : null)
  // The next ticket, once it is created
  put('board-13', ticket ? boardOf({ ...TICKET, status: 'Backlog' }) : null)
  const children = (ticket?.children ?? []).map((child, index) => ({ number: 21 + index, ticket: { ...TICKET, ...child } }))
  for (const child of children) put(`board-${child.number}`, boardOf(child.ticket))
  put('children', ticket ? [children.map(({ number }) => ({ number }))] : null)
  const items = (ticket ? [{ number: 12, ticket }, ...children] : []).map(({ number, ticket: { title, status, column } }) => ({ status: column ?? status ?? undefined, content: { number, title } }))
  put('items', world === 'down' ? null : { totalCount: items.length, items })
  put('labels', ticket ? { labels: ticket.labels.map((name) => ({ name })) } : null)
  put('validation', ticket ? [ticket.validation ? [{ body: commentOf(ticket.validation) }] : []] : null)
  put('parent', ticket?.parent ? { number: 4, title: ticket.parent } : null)
  put(
    'ticket',
    ticket
      ? {
          number: 12,
          title: ticket.title,
          body: ticket.body ?? '',
          state: ticket.status === 'Done' ? 'CLOSED' : 'OPEN',
          stateReason: ticket.status === 'Done' ? 'COMPLETED' : '',
          url: 'https://github.com/FakeOrg/FakeRepo/issues/12',
          labels: ticket.labels.map((name) => ({ name })),
          comments: (ticket.comments ?? []).map((body) => ({ body, authorAssociation: 'MEMBER' }))
        }
      : null
  )
  put('project', world === 'down' ? null : { id: 'PVT_x' })
  put('fields', { fields: [{ name: 'Status', id: 'F_x', options: manifestOf('solo').workflow.statuses.map(({ name }) => ({ id: name, name })) }] })
  // The automation of the board closed the ticket it moved to Done
  put('state', ticket ? { state: args[2]?.toLowerCase() === 'done' ? 'CLOSED' : 'OPEN' } : null)
  try {
    const env = { ...process.env, PATH: `${github}/bin:${process.env.PATH}`, NO_COLOR: '1', SF_CACHE_BUST: '1', SF_CACHE_DIR: path.join(github, 'cache'), SF_WORKFLOW_ROUTED: args[0] }
    return { code: 0, stdout: (await execFileP('/bin/bash', [GITHUB, ...args.map((arg) => arg.replace('PROJ-', ''))], { cwd: github, env })).stdout }
  } catch (error) {
    const failed = error as { code: number; stdout: string }
    return { code: failed.code, stdout: failed.stdout }
  }
}

const adf = (text: string): unknown => ({ version: 1, type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })

async function onJira(world: World, args: string[]): Promise<Output> {
  const manifest = manifestOf('solo')
  const site: Site = siteOf('team-managed', 'solo')
  if (world === 'down') site.answers = { 'GET /rest/api/3/issue/': 500, 'POST /rest/api/3/issue': 500, 'POST /rest/api/3/search/jql': 500 }
  if (typeof world !== 'string') {
    const jira = manifest.workflow.jira as NonNullable<typeof manifest.workflow.jira>
    // Two statuses the workflow does not map, the second one in the Done category
    site.statuses.push({ id: '10043', name: 'Abandon', category: 'DONE' })
    const issueOf = (ticket: Ticket): SiteIssue => ({
      summary: ticket.title,
      type: jira.types[ticket.type]?.id ?? '10042',
      status: ticket.column === 'Cancelled' ? '10043' : ticket.status === null ? '10042' : jira.statuses[ticket.status].id,
      labels: ticket.typed ?? ticket.labels.map((label) => label.replace(': ', ':')),
      description: ticket.body === undefined ? null : adf(ticket.body),
      comments: (ticket.comments ?? []).map((body, index) => ({ id: String(30001 + index), body: adf(body) })),
      properties: { 'sf.workflow': { status: ticket.status, at: '2026-12-26T10:00:00Z', by: 'workflow-cli' }, ...(ticket.validation && { 'sf.ui-validation': ticket.validation }) }
    })
    const ticket = { ...TICKET, ...world }
    const issue = issueOf(ticket)
    site.issues = { 'PROJ-12': issue }
    ticket.children?.forEach((child, index) => (site.issues[`PROJ-${21 + index}`] = { ...issueOf({ ...TICKET, ...child }), parent: 'PROJ-12' }))
    if (ticket.parent !== null) {
      issue.parent = 'PROJ-4'
      site.issues['PROJ-4'] = { ...issue, summary: ticket.parent, parent: undefined }
    }
    // An Epic that could take the ticket: the adapter reads it before it tells how to move one
    if (args[0] === 'link-subtask') site.issues['PROJ-7'] = { ...issue, type: '10010', parent: undefined }
  }
  // The marker workflow-cli.sh sets for a move, which the GitHub adapter ignores, and for a creation, which both ask for
  allowEdits(allowCreations(allowMoves(allowComments(site))), 'PROJ-12')
  // The two write the same address, each with its own check of the body
  if (/^(set|clear|record)-ui/.test(args[0])) allowUi(site)
  return runOnSite(sandbox, site, manifest, args, { ...CLASSIC, SF_WORKFLOW_ROUTED: args[0] })
}

const typeOf = (value: unknown): string => (value === null ? 'null' : Array.isArray(value) ? 'list' : typeof value)
/** A text with the ticket of both tools written the same way. */
const canonical = (value: unknown): unknown => (typeof value === 'string' ? value.replace(/#(?=\d)/g, 'PROJ-') : value)
const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** What a reader of the output could notice, one line each. */
function differences(before: Output, after: Output): string[] {
  const found: string[] = []
  if (before.code !== after.code) found.push(`exit ${before.code} is ${after.code}`)
  const [a, b] = [parsed(before.stdout), parsed(after.stdout)]
  if (before.stdout === '' && typeOf(b) === 'object') return [...found, `an object with error ${String((b as { error?: unknown }).error)}: only in Jira`]
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return [...found, `${a.length} in the list, ${b.length} in Jira`]
    const pairs = a.map((entry, index) => differences({ code: 0, stdout: JSON.stringify(entry) }, { code: 0, stdout: JSON.stringify(b[index]) }))
    return [...new Set([...found, ...pairs.flat()])]
  }
  if (typeOf(a) !== 'object' || typeOf(b) !== 'object') {
    if (canonical(before.stdout) !== canonical(after.stdout)) found.push(`${JSON.stringify(before.stdout)} is ${JSON.stringify(after.stdout)}`)
    return found
  }
  const [from, to] = [a, b] as Record<string, unknown>[]
  for (const key of [...new Set([...Object.keys(from), ...Object.keys(to)])]) {
    if (!(key in from)) found.push(`${key}: only in Jira`)
    else if (!(key in to)) found.push(`${key}: only in GitHub`)
    else if (typeOf(from[key]) !== typeOf(to[key])) found.push(`${key}: ${typeOf(from[key])} is ${typeOf(to[key])}`)
    else if (JSON.stringify(from[key]) !== JSON.stringify(to[key])) found.push(`${key}: ${JSON.stringify(from[key])} is ${JSON.stringify(to[key])}`)
  }
  return found
}

/** Jira's ticket is a key, and Jira can say that a ticket was moved outside the workflow (section 2.3 of the plan). */
const STATUS = ['ticket: number is string', 'record: only in Jira', 'drift: only in Jira']
const text = (ticket: string, status: string): string => JSON.stringify(`Issue ${ticket}: Sample ticket\nState: OPEN\nStatus: ${status}\n`)
/** The address of a Jira ticket would name the site. An edit in Jira is made on a revision, which GitHub does not have. */
const TICKET_JSON = ['number: number is string', 'url: string is null', 'revision: only in Jira']
const CREATED = ['ticket: "13" is "PROJ-13"', 'url: string is null']
const row = (ticket: string, status: string): string => JSON.stringify(`${ticket} [${status}] Sample ticket\n`)
const LISTED: World = { parent: null, children: [{ status: 'Done' }] }
const NO_LABELS: World = { labels: [] }
const PARKED: World = { status: null, column: 'Parked' }
const TWO_LEVELS: World = { labels: ['complexity: low', 'ui', 'complexity: complex'] }
const IN_CASE: World = { labels: ['complexity: medium', 'nature:internal', 'srs:drafting', 'ui'], typed: ['Complexity:Medium', 'Nature:Internal', 'SRS:Drafting', 'UI'] }

describe('jira-cli.sh prints what github-projects-cli.sh prints', () => {
  it.each<[string, string, World, string[]]>([
    ['status PROJ-12 --json', 'a ticket', {}, STATUS],
    ['status PROJ-12 --json', 'a ticket with no label', NO_LABELS, STATUS],
    ['status PROJ-12 --json', 'a ticket on no column', { status: null }, [...STATUS, 'statusId: only in Jira']],
    // GitHub gives the name of any column. In Jira a name is translated and may be private: the id is given instead, and `status` holds a status of the workflow or nothing
    ['status PROJ-12 --json', 'a ticket on a column the workflow does not declare', PARKED, [...STATUS, 'statusId: only in Jira', 'status: "Parked" is ""']],
    ['status PROJ-12 --json', 'a closed ticket', { status: 'Done' }, STATUS],
    ['status PROJ-12 --json', 'a ticket with two levels', TWO_LEVELS, STATUS],
    ['status PROJ-12 --json', 'labels typed in another case', IN_CASE, STATUS],
    ['status PROJ-12 --json', 'no such ticket', 'absent', STATUS],
    // Without an object, workflow-cli.sh runs the command a second time
    ['status PROJ-12 --json', 'a failed read', 'down', ['an object with error unreadable: only in Jira']],
    ['status PROJ-12', 'a ticket', {}, []],
    ['status PROJ-12', 'a ticket on a column the workflow does not declare', PARKED, [`${text('#12', 'Parked')} is ${text('PROJ-12', '')}`]],
    ['status PROJ-12', 'a closed ticket', { status: 'Done' }, []],
    ['status PROJ-12', 'no such ticket', 'absent', []],
    ['status PROJ-12', 'a failed read', 'down', []],
    ['get-labels PROJ-12', 'a ticket', {}, []],
    ['get-labels PROJ-12', 'a ticket with no label', NO_LABELS, []],
    ['get-labels PROJ-12', 'a ticket with two levels', TWO_LEVELS, []],
    ['get-labels PROJ-12', 'labels typed in another case', IN_CASE, []],
    ['get-labels PROJ-12', 'no such ticket', 'absent', []],
    ['get-labels PROJ-12', 'a failed read', 'down', []],
    ['get-complexity PROJ-12', 'a ticket', {}, []],
    ['get-complexity PROJ-12', 'a ticket with no label', NO_LABELS, []],
    ['get-complexity PROJ-12', 'a ticket with two levels', TWO_LEVELS, []],
    ['get-complexity PROJ-12', 'labels typed in another case', IN_CASE, []],
    // Only the four levels of the workflow are levels in Jira, where a label of the project may look like one
    ['get-complexity PROJ-12', 'a level that does not exist', { labels: ['complexity: high'] }, ['"high\\n" is "(none)\\n"']],
    // D9: a failure is not "(none)"
    ['get-complexity PROJ-12', 'no such ticket', 'absent', ['exit 0 is 1', '"(none)\\n" is ""']],
    ['get-complexity PROJ-12', 'a failed read', 'down', ['exit 0 is 1', '"(none)\\n" is ""']],
    ['get-issue-type PROJ-12', 'a story', {}, ['id: only in Jira']],
    ['get-issue-type PROJ-12', 'an Epic', { type: 'sf-epic' }, ['id: only in Jira']],
    // GitHub gives the name of any type. In Jira one that is not mapped has no logical name: a permanent refusal, so the guards stop on it
    ['get-issue-type PROJ-12', 'a type the workflow does not declare', { type: 'Bug' }, ['exit 0 is 2', `${JSON.stringify('{"name":"Bug"}\n')} is ""`]],
    ['get-issue-type PROJ-12', 'no such ticket', 'absent', []],
    ['get-issue-type PROJ-12', 'a failed read', 'down', []],
    ['get-parent PROJ-12', 'a ticket', {}, ['number: number is string']],
    ['get-parent PROJ-12', 'a ticket with no parent', { parent: null }, []],
    ['get-parent PROJ-12', 'no such ticket', 'absent', []],
    ['get-parent PROJ-12', 'a failed read', 'down', []],
    ['get-ticket PROJ-12', 'a ticket', { body: 'What it is about.' }, []],
    ['get-ticket PROJ-12', 'a ticket with no description', {}, []],
    ['get-ticket PROJ-12', 'no such ticket', 'absent', []],
    ['get-ticket PROJ-12', 'a failed read', 'down', []],
    ['get-ticket PROJ-12 --json', 'a ticket with no comment', { body: 'What it is about.' }, TICKET_JSON],
    // The author is a person with an Atlassian account: the word for one that counts is the same
    ['get-ticket PROJ-12 --json', 'a ticket with comments', { comments: ['one', 'two'] }, TICKET_JSON],
    ['get-ticket PROJ-12 --json', 'a closed ticket', { status: 'Done' }, TICKET_JSON],
    ['get-ticket PROJ-12 --json', 'a ticket on no column', { status: null }, [...TICKET_JSON, 'boardStatus: null is string']],
    ['get-ticket PROJ-12 --json', 'a ticket on a column the workflow does not declare', PARKED, [...TICKET_JSON, 'boardStatus: "Parked" is "not mapped: 10042"']],
    ['get-ticket PROJ-12 --json', 'no such ticket', 'absent', []],
    ['get-ticket PROJ-12 --json', 'a failed read', 'down', []],
    ['edit-ticket PROJ-12 --title Other', 'a ticket', {}, []],
    ['edit-ticket PROJ-12 --title Other --body-file note.md', 'a ticket', { body: 'What it is about.' }, []],
    ['edit-ticket PROJ-12 --body-file note.md', 'no such ticket', 'absent', []],
    ['edit-ticket PROJ-12 --body-file note.md', 'a failed read', 'down', []],
    ['edit-ticket PROJ-12', 'no change', {}, []],
    // GitHub empties the description. In Jira that is a mistake of a caller more than a wish, and exit 2 is "nothing was sent"
    ['edit-ticket PROJ-12 --body-file blank.md', 'an empty text', {}, ['exit 0 is 2', '"✓ body of #12 rewritten\\n" is ""']],
    ['comment PROJ-12 note.md', 'a ticket', {}, []],
    ['comment PROJ-12 note.md', 'no such ticket', 'absent', []],
    ['comment PROJ-12 note.md', 'a failed read', 'down', []],
    ['comment PROJ-12 missing.md', 'a file that is not there', {}, []],
    // GitHub says no after the call, Jira before it: exit 2 is "nothing was sent"
    ['comment PROJ-12 blank.md', 'an empty text', {}, ['exit 1 is 2']],
    ['comment PROJ-12 long.md', 'a text too long for both', {}, []],
    ['comment PROJ-12', 'no text', {}, []],
    ['list-incomplete-children PROJ-12', 'a ticket with no child', {}, []],
    ['list-incomplete-children PROJ-12', 'open and finished children', { children: [{}, { status: 'Done' }, { status: 'Backlog' }] }, ['number: number is string']],
    ['list-incomplete-children PROJ-12', 'finished children only', { children: [{ status: 'Done' }, { status: 'Done' }] }, []],
    ['list-incomplete-children PROJ-12', 'a child on no column', { children: [{ status: null }] }, ['number: number is string']],
    ['list-incomplete-children PROJ-12', 'a child on a column the workflow does not declare', { children: [PARKED] }, ['number: number is string', 'status: string is null']],
    // DS-BRD-008: in Jira a child is finished when its status is in the Done category, whatever the status
    ['list-incomplete-children PROJ-12', 'a child given up', { children: [{ status: null, column: 'Cancelled' }] }, ['1 in the list, 0 in Jira']],
    ['list-incomplete-children PROJ-12', 'no such ticket', 'absent', []],
    ['list-incomplete-children PROJ-12', 'a failed read', 'down', []],
    ['list-children PROJ-12', 'a ticket with no child', {}, []],
    ['list-children PROJ-12', 'open and finished children', { children: [{}, { status: 'Done' }] }, ['number: number is string']],
    ['list-children PROJ-12', 'a failed read', 'down', []],
    ['link-subtask PROJ-4 PROJ-12', 'a ticket that is there', {}, []],
    // Exit 2 is "nothing was sent", as for a creation
    ['link-subtask PROJ-7 PROJ-12', 'a ticket of another parent', {}, ['exit 1 is 2']],
    ['link-subtask PROJ-4 PROJ-12', 'a failed read', 'down', []],
    ['unlink-subtask PROJ-7 PROJ-12', 'a ticket of another parent', {}, ['exit 1 is 2']],
    ['unlink-subtask PROJ-4 PROJ-12', 'a failed read', 'down', []],
    ['list', 'two tickets', LISTED, []],
    ['list', 'a ticket on no column', { ...LISTED, status: null, children: [] }, [`${row('#12', 'no status')} is ${row('PROJ-12', 'not mapped: 10042')}`]],
    ['list', 'no ticket', 'absent', []],
    ['list', 'a failed read', 'down', []],
    ['list done', 'a status in another case', LISTED, []],
    // A status that does not exist is a mistake of the reader, not an empty column
    ['list Parked', 'a status the workflow does not declare', LISTED, ['exit 0 is 1']],
    ['update-status PROJ-12 AI_Testing', 'a ticket', {}, []],
    ['update-status PROJ-12 In_Progress', 'a ticket that is there', {}, []],
    ['update-status PROJ-12 Done', 'a ticket', {}, []],
    // Jira gives the name as the workflow writes it, GitHub as it was typed
    ['update-status PROJ-12 done', 'a ticket, typed in another case', {}, [`"✓ Ticket #12 → done\\n" is "✓ Ticket PROJ-12 → Done\\n"`]],
    ['update-status PROJ-12 Parked', 'a status that is not one', {}, []],
    ['update-status PROJ-12 Done', 'no such ticket', 'absent', []],
    ['update-status PROJ-12 Done', 'a failed read', 'down', []],
    ['set-complexity PROJ-12 medium', 'a ticket that has it', {}, []],
    ['set-complexity PROJ-12 low', 'a ticket', {}, []],
    ['set-complexity PROJ-12 low', 'a ticket with two levels', TWO_LEVELS, []],
    ['set-complexity PROJ-12 high', 'a level that does not exist', {}, []],
    ['set-complexity PROJ-12 low', 'no such ticket', 'absent', []],
    ['set-complexity PROJ-12 low', 'a failed read', 'down', []],
    ['set-ui PROJ-12', 'a ticket that has it', {}, []],
    ['set-ui PROJ-12', 'a ticket with no label', NO_LABELS, []],
    ['set-ui PROJ-12', 'no such ticket', 'absent', []],
    ['set-ui PROJ-12', 'a failed read', 'down', []],
    ['clear-ui PROJ-12', 'a ticket', {}, []],
    ['clear-ui PROJ-12', 'labels typed in another case', IN_CASE, []],
    ['clear-ui PROJ-12', 'a ticket with no label', NO_LABELS, []],
    ['clear-ui PROJ-12', 'no such ticket', 'absent', []],
    ['clear-ui PROJ-12', 'a failed read', 'down', []],
    ['record-ui-validation PROJ-12 --mockup m.html --approved-by Ada --date 2026-12-01', 'a ticket', {}, []],
    ['record-ui-validation PROJ-12 --supplied visuals', 'a ticket with no marker', NO_LABELS, []],
    ['record-ui-validation PROJ-12 --mockup m.html', 'no approver', {}, []],
    ['record-ui-validation PROJ-12 --supplied visuals --date 2026-13-01', 'a date that does not exist', {}, []],
    ['record-ui-validation PROJ-12 --supplied visuals', 'no such ticket', 'absent', []],
    ['record-ui-validation PROJ-12 --supplied visuals', 'a failed read', 'down', []],
    ['get-ui-validation PROJ-12', 'a mockup', { validation: { kind: 'mockup', mockup: 'm.html', approvedBy: 'Ada', date: '2026-12-01' } }, []],
    ['get-ui-validation PROJ-12', 'supplied visuals', { validation: { kind: 'supplied', supplied: 'visuals', date: '2026-12-01' } }, []],
    ['get-ui-validation PROJ-12', 'a record with no approver', { validation: { kind: 'mockup', mockup: 'm.html', approvedBy: '', date: '2026-12-01' } }, []],
    ['get-ui-validation PROJ-12', 'no record', {}, []],
    ['get-ui-validation PROJ-12', 'no such ticket', 'absent', []],
    ['get-ui-validation PROJ-12', 'a failed read', 'down', []],
    // Jira makes a label when a ticket first takes it, so there is nothing to create
    ['ensure-label stream:sky --description Sky', 'a new label', {}, ['"created\\n" is "already\\n"']],
    ['ensure-label', 'no name', {}, []],
    // Without --json GitHub prints its progress and an address beside the line `✓ Ticket … created`, which workflow-cli.sh reads on both
    ['create-ticket task Other --json', 'a new ticket', {}, CREATED],
    ['create-ticket task Other --json', 'a tool that answers nothing', 'down', []],
    ['create-subtask PROJ-12 Other --json', 'a ticket', { type: 'sf-epic', parent: null }, CREATED],
    ['create-subtask PROJ-12 Other --json', 'no such ticket', 'absent', []],
    ['create-epic Other --json', 'a new Epic', {}, CREATED],
    [
      'add-to-project PROJ-12',
      'a ticket that is there',
      {},
      ['"✓ Ticket #12 is already on project board 42 (status kept: In Progress)\\n" is "✓ Ticket PROJ-12 is already in project PROJ (status kept: In Progress)\\n"']
    ],
    ['add-to-project PROJ-12 --json', 'a ticket that is there', {}, ['ticket: number is string']],
    ['add-to-project PROJ-12 --json --status Done', 'a ticket that is there, for another column', {}, ['ticket: number is string']],
    ['add-to-project PROJ-12 --json', 'a failed read', 'down', []]
  ])('%s, for %s', async (command, _name, world, expected) => {
    const args = command.split(' ').map((arg) => arg.replace('_', ' '))
    const before = await onGithub(world, args)
    // A stub of GitHub that broke would agree with a Jira that fails
    const refused = /(missing|blank|long)\.md$|^comment PROJ-12$|^edit-ticket PROJ-12$|^update-status .*Parked$|high$|link-subtask PROJ-7|--mockup m\.html$|2026-13-01$|^ensure-label$/.test(command)
    if (typeof world !== 'string' && (args[0] !== 'get-parent' || world.parent !== null) && !refused) expect(before).toMatchObject({ code: 0 })
    expect(differences(before, await onJira(world, args)).sort()).toEqual([...expected].sort())
  })
})
