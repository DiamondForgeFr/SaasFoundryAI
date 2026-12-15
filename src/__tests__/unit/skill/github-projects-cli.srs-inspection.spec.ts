import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

const execFileP = promisify(execFile)
const REPO_ROOT = path.resolve(__dirname, '../../../..')
const CLI = path.resolve(REPO_ROOT, '.claude/skills/sf-tool-github-projects/github-projects-cli.sh')

async function sandbox(extraIssues: object[] = []) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-gh-srs-inspection-'))
  const bin = path.join(dir, 'bin')
  await mkdir(bin)
  await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { projectUrl: 'https://github.com/orgs/Fake/projects/42' } }))
  const issues = [
    {
      number: 10,
      title: 'FR-MAH-001: Existing',
      body: 'FR page: https://app.notion.com/p/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      state: 'closed',
      state_reason: 'completed',
      html_url: 'https://github.test/issues/10',
      parent_issue_url: 'https://api.github.test/issues/42',
      type: { name: 'sf-story' },
      labels: [{ name: 'srs:new' }]
    },
    {
      number: 11,
      title: 'Renamed requirement',
      body: 'FR-MAH-002\nFR page: https://app.notion.com/p/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb?source=copy',
      state: 'open',
      state_reason: null,
      html_url: 'https://github.test/issues/11',
      parent_issue_url: null,
      type: { name: 'sf-story' },
      labels: []
    },
    { number: 12, title: 'Unrelated', body: '', state: 'open', html_url: 'https://github.test/issues/12', parent_issue_url: null, type: null, labels: [] },
    ...extraIssues
  ]
  const gh = `#!/bin/bash
if [ "$1" = repo ]; then printf 'Fake/repo'; exit 0; fi
if [ "$1" = issue ] && [ "$2" = view ]; then
  if [ "$3" = 42 ]; then printf 'PARENT_NODE'; else printf 'CHILD_NODE'; fi
  exit 0
fi
if [ "$1" = api ] && [ "$2" != graphql ] && [[ "$*" == *sub_issues* ]]; then
  [ -n "$NO_SUB_ISSUES" ] && { echo "sub-issues listed without a parent" >&2; exit 1; }
  printf '%s' '[[${JSON.stringify(issues[0]).replace(/'/g, "'\\''")}]]'
  exit 0
fi
if [ "$1" = api ] && [[ "$*" == *'repos/Fake/repo/issues/42' ]]; then
  printf '%s' '{"number":42,"title":"Epic","body":"","state":"closed","state_reason":"completed","html_url":"https://github.test/issues/42","parent_issue_url":null,"type":{"name":"sf-epic"},"labels":[],"author_association":"OWNER"}'
  exit 0
fi
if [ "$1" = api ] && [[ "$*" == *'/parent'* ]]; then
  case "\${PARENT_MODE:-none}" in
    same) printf '%s' '{"number":42}' ;;
    conflict) printf '%s' '{"number":99}' ;;
    none) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
    failure) echo 'gh: connection refused' >&2; exit 1 ;;
  esac
  exit 0
fi
if [ "$1" = api ] && [[ "$*" == *'search/issues'* ]]; then
  [ -n "$SEARCH_LOG" ] && printf '%s\\n' "$*" >> "$SEARCH_LOG"
  if [ -n "$RATE_LIMIT_ONCE" ] && [ ! -f "$RATE_LIMIT_ONCE" ]; then
    : > "$RATE_LIMIT_ONCE"
    echo 'gh: API rate limit exceeded for user ID 1. (HTTP 403)' >&2
    exit 1
  fi
  if [[ "$*" != *'q=repo:Fake/repo is:issue in:title,body ("FR-MAH-'*' OR "'*'")'* ]]; then
    echo "unscoped issue search: $*" >&2
    exit 1
  fi
  printf '%s' '[{"items":${JSON.stringify(issues).replace(/'/g, "'\\''")}}]'
  exit 0
fi
if [ "$1" = api ] && [ "$2" = graphql ]; then
  if [[ "$*" == *projectItems* ]] && [[ "$*" == *n=10* ]]; then
    printf '%s' '{"data":{"repository":{"issue":{"title":"existing","state":"CLOSED","projectItems":{"nodes":[{"id":"a","project":{"number":42},"fieldValueByName":{"name":"Done"}}]}}}}}'
  elif [[ "$*" == *projectItems* ]]; then
    printf '%s' '{"data":{"repository":{"issue":{"title":"candidate","state":"OPEN","projectItems":{"nodes":[{"id":"b","project":{"number":42},"fieldValueByName":{"name":"Backlog"}}]}}}}}'
  else
    printf '%s' '{"data":{"addSubIssue":{"issue":{"number":42},"subIssue":{"number":11}}}}'
  fi
  exit 0
fi
echo "unexpected gh call: $*" >&2
exit 1
`
  const ghPath = path.join(bin, 'gh')
  writeFileSync(ghPath, gh)
  chmodSync(ghPath, 0o755)
  return { dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

describe('github-projects CLI — SRS ticket inspection and recovery', () => {
  it('returns native and repository-wide open/closed candidates with canonical evidence', async () => {
    const s = await sandbox()
    try {
      const { stdout } = await execFileP(
        '/bin/bash',
        [CLI, 'inspect-srs-tickets', '42', '--fr', 'FR-MAH-001=https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--fr', 'FR-MAH-002=https://www.notion.so/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
        { cwd: s.dir, env: s.env }
      )
      expect(JSON.parse(stdout)).toEqual([
        expect.objectContaining({ number: '10', state: 'CLOSED', boardStatus: 'Done', parentNumber: '42', frIds: ['FR-MAH-001'] }),
        expect.objectContaining({ number: '11', state: 'OPEN', boardStatus: 'Backlog', parentNumber: null, frIds: ['FR-MAH-002'] })
      ])
      expect(JSON.parse(stdout)[0]).not.toHaveProperty('body')
    } finally {
      await s.cleanup()
    }
  })

  // #1037 — a duplicate closed as not planned keeps its FR page link; the spawner has to be able to tell
  it('reports why each candidate was closed, so a duplicate closed as not planned can be told apart', async () => {
    const duplicate = {
      number: 13,
      title: 'FR-MAH-002: Renamed requirement',
      body: 'FR page: https://app.notion.com/p/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      state: 'closed',
      state_reason: 'not_planned',
      html_url: 'https://github.test/issues/13',
      parent_issue_url: null,
      type: { name: 'sf-story' },
      labels: []
    }
    const s = await sandbox([duplicate])
    try {
      const { stdout } = await execFileP(
        '/bin/bash',
        [CLI, 'inspect-srs-tickets', '42', '--fr', 'FR-MAH-001=https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--fr', 'FR-MAH-002=https://www.notion.so/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
        { cwd: s.dir, env: s.env }
      )
      expect(JSON.parse(stdout).map((ticket: { number: string; state: string; stateReason: string | null }) => [ticket.number, ticket.state, ticket.stateReason])).toEqual([
        ['10', 'CLOSED', 'completed'],
        ['11', 'OPEN', null],
        ['13', 'CLOSED', 'not_planned']
      ])
    } finally {
      await s.cleanup()
    }
  })

  // #1445 — a Story spawned for an amendment links the FR pages it amends; the spawner has to be able to tell it from the FR's own
  it('reports the ticket an amendment Story was spawned for, and null for every other ticket', async () => {
    const amendment = {
      number: 14,
      title: 'SRS amendment #2964 — FR-MAH-001, FR-MAH-002',
      body: ['<!-- sf-srs-amendment: #2964 -->', '## FR-MAH-001', 'FR page: https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'].join('\n'),
      state: 'open',
      state_reason: null,
      html_url: 'https://github.test/issues/14',
      parent_issue_url: 'https://api.github.test/issues/42',
      type: { name: 'sf-story' },
      labels: []
    }
    // A marker spelled with other spacing still counts; a body that only mentions one does not
    const spaced = {
      ...amendment,
      number: 15,
      body: ['<!--sf-srs-amendment:#77-->', 'FR page: https://www.notion.so/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'].join('\n'),
      html_url: 'https://github.test/issues/15'
    }
    const mention = { ...amendment, number: 16, title: 'Mentions a marker', body: 'The marker sf-srs-amendment: #88 is explained in FR-MAH-001', html_url: 'https://github.test/issues/16' }
    const s = await sandbox([amendment, spaced, mention])
    try {
      const { stdout } = await execFileP(
        '/bin/bash',
        [CLI, 'inspect-srs-tickets', '42', '--fr', 'FR-MAH-001=https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--fr', 'FR-MAH-002=https://www.notion.so/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
        { cwd: s.dir, env: s.env }
      )
      expect(JSON.parse(stdout).map((ticket: { number: string; amends: string | null }) => [ticket.number, ticket.amends])).toEqual([
        ['10', null],
        ['11', null],
        ['14', '2964'],
        ['15', '77'],
        ['16', null]
      ])
    } finally {
      await s.cleanup()
    }
  })

  // The marker is the first line of the body: a body that quotes one lower down (an FR description, a pasted note) is the Story of its FR
  it('reads the marker on the first line of the body only', async () => {
    const quoted = {
      number: 17,
      title: 'FR-MAH-001: Existing requirement, quoting a marker',
      body: ['FR page: https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'Related: <!-- sf-srs-amendment: #55 -->'].join('\n'),
      state: 'open',
      state_reason: null,
      html_url: 'https://github.test/issues/17',
      parent_issue_url: null,
      type: { name: 'sf-story' },
      labels: []
    }
    const indented = { ...quoted, number: 18, title: 'Indented marker', body: ['', '<!-- sf-srs-amendment: #56 -->', 'FR-MAH-002'].join('\n'), html_url: 'https://github.test/issues/18' }
    const s = await sandbox([quoted, indented])
    try {
      const { stdout } = await execFileP(
        '/bin/bash',
        [CLI, 'inspect-srs-tickets', '42', '--fr', 'FR-MAH-001=https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--fr', 'FR-MAH-002=https://www.notion.so/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
        { cwd: s.dir, env: s.env }
      )
      expect(JSON.parse(stdout).map((ticket: { number: string; amends: string | null }) => [ticket.number, ticket.amends])).toEqual([
        ['10', null],
        ['11', null],
        ['17', null],
        ['18', null]
      ])
    } finally {
      await s.cleanup()
    }
  })

  // The repository is public: whoever wrote a ticket is reported, so a marked ticket by a stranger is not mistaken for the Story
  it('reports who wrote each candidate, as GitHub says it, and null when it does not', async () => {
    const stranger = {
      number: 19,
      title: 'SRS amendment #2964 — FR-MAH-001',
      body: ['<!-- sf-srs-amendment: #2964 -->', 'FR page: https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'].join('\n'),
      state: 'open',
      state_reason: null,
      html_url: 'https://github.test/issues/19',
      parent_issue_url: null,
      type: null,
      labels: [],
      author_association: 'NONE'
    }
    const maintainer = { ...stranger, number: 20, author_association: 'COLLABORATOR', html_url: 'https://github.test/issues/20' }
    const s = await sandbox([stranger, maintainer])
    try {
      const { stdout } = await execFileP(
        '/bin/bash',
        [CLI, 'inspect-srs-tickets', '42', '--fr', 'FR-MAH-001=https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--fr', 'FR-MAH-002=https://www.notion.so/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
        { cwd: s.dir, env: s.env }
      )
      expect(JSON.parse(stdout).map((ticket: { number: string; authorAssociation: string | null }) => [ticket.number, ticket.authorAssociation])).toEqual([
        ['10', null],
        ['11', null],
        ['19', 'NONE'],
        ['20', 'COLLABORATOR']
      ])
    } finally {
      await s.cleanup()
    }
  })

  // #1445 — an amendment Story is hung under an Epic given by number: the spawner has to read that Epic's state
  it('appends the record of the parent, flagged, only when asked with --with-parent', async () => {
    const s = await sandbox()
    const args = ['inspect-srs-tickets', '42', '--fr', 'FR-MAH-001=https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']
    try {
      const without = JSON.parse((await execFileP('/bin/bash', [CLI, ...args], { cwd: s.dir, env: s.env })).stdout)
      expect(without.map((ticket: { number: string }) => ticket.number)).not.toContain('42')
      expect(without.some((ticket: { isParent?: boolean }) => ticket.isParent)).toBe(false)

      const withParent = JSON.parse((await execFileP('/bin/bash', [CLI, ...args, '--with-parent'], { cwd: s.dir, env: s.env })).stdout)
      expect(withParent.filter((ticket: { isParent?: boolean }) => ticket.isParent)).toEqual([
        expect.objectContaining({ number: '42', state: 'CLOSED', issueType: 'sf-epic', isParent: true, authorAssociation: 'OWNER' })
      ])
      expect(withParent.filter((ticket: { number: string }) => ticket.number !== '42')).toEqual(without)
    } finally {
      await s.cleanup()
    }
  })

  // #952 — one search per FR spent GitHub's 30-a-minute search budget on a 17-FR version
  it('searches several FRs per query, within the search syntax limits', async () => {
    const s = await sandbox()
    const log = path.join(s.dir, 'searches')
    try {
      const frs = Array.from({ length: 7 }, (_, i) => ['--fr', `FR-MAH-${String(i + 1).padStart(3, '0')}=https://www.notion.so/${String(i).repeat(32).slice(0, 32)}`]).flat()
      await execFileP('/bin/bash', [CLI, 'inspect-srs-tickets', '42', ...frs], { cwd: s.dir, env: { ...s.env, SEARCH_LOG: log } })
      const queries = (await import('fs')).readFileSync(log, 'utf8').trim().split('\n')
      expect(queries).toHaveLength(3)
      for (const query of queries) {
        const q = query.match(/q=(.*?) -f per_page/)![1]
        expect(q.length).toBeLessThanOrEqual(256)
        expect((q.match(/ OR /g) ?? []).length).toBeLessThanOrEqual(5)
      }
    } finally {
      await s.cleanup()
    }
  })

  it('waits and retries a search refused by the rate limit instead of aborting', async () => {
    const s = await sandbox()
    try {
      const { stdout, stderr } = await execFileP('/bin/bash', [CLI, 'inspect-srs-tickets', '42', '--fr', 'FR-MAH-001=https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'], {
        cwd: s.dir,
        env: { ...s.env, RATE_LIMIT_ONCE: path.join(s.dir, 'limited'), SF_SEARCH_RATE_LIMIT_WAIT: '0' }
      })
      expect(stderr).toContain('GitHub search rate limit reached')
      expect(JSON.parse(stdout)).toEqual(expect.arrayContaining([expect.objectContaining({ number: '10' })]))
    } finally {
      await s.cleanup()
    }
  })

  // #855 — spawn inspects before the version Epic exists: there is no parent to list
  it('inspects the repository alone with --no-parent', async () => {
    const s = await sandbox()
    try {
      const { stdout } = await execFileP(
        '/bin/bash',
        [
          CLI,
          'inspect-srs-tickets',
          '--no-parent',
          '--fr',
          'FR-MAH-001=https://www.notion.so/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          '--fr',
          'FR-MAH-002=https://www.notion.so/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
        ],
        { cwd: s.dir, env: { ...s.env, NO_SUB_ISSUES: '1' } }
      )
      // #10 is an srs:* drafting ticket and, with no parent, nobody's native child: left out
      expect(JSON.parse(stdout)).toEqual([expect.objectContaining({ number: '11', parentNumber: null, frIds: ['FR-MAH-002'] })])
    } finally {
      await s.cleanup()
    }
  })

  it('treats linking the same native relationship as an idempotent no-op', async () => {
    const s = await sandbox()
    try {
      const { stdout } = await execFileP('/bin/bash', [CLI, 'link-subtask', '42', '11'], { cwd: s.dir, env: { ...s.env, PARENT_MODE: 'same' } })
      expect(stdout).toContain('already linked')
    } finally {
      await s.cleanup()
    }
  })

  it('links an orphan and refuses a conflicting existing parent', async () => {
    const s = await sandbox()
    try {
      const linked = await execFileP('/bin/bash', [CLI, 'link-subtask', '42', '11'], { cwd: s.dir, env: { ...s.env, PARENT_MODE: 'none' } })
      expect(linked.stdout).toContain('linked to parent #42')
      await expect(execFileP('/bin/bash', [CLI, 'link-subtask', '42', '11'], { cwd: s.dir, env: { ...s.env, PARENT_MODE: 'conflict' } })).rejects.toMatchObject({
        code: 1
      })
    } finally {
      await s.cleanup()
    }
  })

  it('fails closed when the current parent cannot be inspected', async () => {
    const s = await sandbox()
    try {
      await expect(execFileP('/bin/bash', [CLI, 'link-subtask', '42', '11'], { cwd: s.dir, env: { ...s.env, PARENT_MODE: 'failure' } })).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('refusing to mutate an ambiguous relationship')
      })
    } finally {
      await s.cleanup()
    }
  })
})
