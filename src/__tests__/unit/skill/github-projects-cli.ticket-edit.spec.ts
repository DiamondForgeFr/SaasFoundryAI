import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// #1057 — what `sf srs resync-story` needs from the board CLI: read a ticket fresh as JSON, and rewrite its
// title or body. The `gh` on the PATH is a stub: no real issue is ever read or edited.
const REPO_ROOT = path.resolve(__dirname, '../../../..')
const CLI = path.resolve(REPO_ROOT, '.claude/skills/sf-tool-github-projects/github-projects-cli.sh')
const BASH = '/bin/bash'

interface Run {
  code: number
  stdout: string
  stderr: string
}

interface Sandbox {
  dir: string
  env: NodeJS.ProcessEnv
  /** Every `gh` call, one line each. */
  calls: () => string[]
  /** What `gh issue edit --body-file -` read on its stdin. */
  stdinOfEdit: () => string | undefined
  run: (args: string[], input?: string, extraEnv?: NodeJS.ProcessEnv) => Promise<Run>
  cleanup: () => Promise<void>
}

const ISSUE_14 = {
  number: 14,
  title: 'FR-AEX-014: Routing adjustment',
  body: '## Objective\n\nRoutes by cost.\r\n',
  state: 'OPEN',
  stateReason: '',
  url: 'https://github.test/issues/14',
  labels: [{ name: 'complexity: medium' }, { name: 'srs:new' }],
  comments: [
    { body: '<!-- sf-srs-story-sync: FR-AEX-014 abc123 -->\nRe-synced.', authorAssociation: 'OWNER' },
    { body: 'Looks fine to me', authorAssociation: 'NONE' },
    { body: 'Unattributed', authorAssociation: '' }
  ]
}

const ISSUE_20 = { number: 20, title: 'Done work', body: '', state: 'CLOSED', stateReason: 'NOT_PLANNED', url: 'https://github.test/issues/20', labels: [], comments: [] }

const boardItem = (title: string, status: string | null) =>
  JSON.stringify({
    data: { repository: { issue: { title, state: 'OPEN', projectItems: { nodes: status === null ? [] : [{ id: 'PVTI_1', project: { number: 42 }, fieldValueByName: { name: status } }] } } } }
  })

async function sandbox(): Promise<Sandbox> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-gh-ticket-edit-'))
  const bin = path.join(dir, 'bin')
  const fixtures = path.join(dir, 'fixtures')
  await mkdir(bin)
  await mkdir(fixtures)
  const log = path.join(dir, 'gh-calls.log')
  const stdin = path.join(dir, 'edit-stdin.txt')
  await writeFile(log, '')
  await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { projectUrl: 'https://github.com/orgs/Fake/projects/42' } }))
  await writeFile(path.join(fixtures, 'issue-14.json'), JSON.stringify(ISSUE_14))
  await writeFile(path.join(fixtures, 'issue-20.json'), JSON.stringify(ISSUE_20))
  await writeFile(path.join(fixtures, 'board-14.json'), boardItem('FR-AEX-014: Routing adjustment', 'Backlog'))
  await writeFile(path.join(fixtures, 'board-20.json'), boardItem('Done work', null))

  const gh = `#!/bin/bash
printf '%s\\n' "$*" >> "${log}"
if [ "$1" = repo ]; then printf 'Fake/repo'; exit 0; fi
if [ "$1" = issue ] && [ "$2" = view ]; then
  [ -f "${fixtures}/issue-$3.json" ] || { echo "no such issue" >&2; exit 1; }
  cat "${fixtures}/issue-$3.json"
  exit 0
fi
if [ "$1" = issue ] && [ "$2" = edit ]; then
  if [ -n "$EDIT_FAILS" ]; then echo "HTTP 502" >&2; exit 1; fi
  case "$*" in *"--body-file -"*) cat > "${stdin}" ;; esac
  exit 0
fi
if [ "$1" = api ] && [ "$2" = graphql ]; then
  if [ -n "$BOARD_DOWN" ]; then echo "connection refused" >&2; exit 1; fi
  ticket=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -F) case "$2" in n=*) ticket=\${2#n=} ;; esac; shift 2 ;;
      *) shift ;;
    esac
  done
  if [ -f "${fixtures}/board-$ticket.json" ]; then cat "${fixtures}/board-$ticket.json"; else printf '%s' '{"data":{"repository":{"issue":null}}}'; fi
  exit 0
fi
echo "unexpected gh call: $*" >&2
exit 1
`
  const ghPath = path.join(bin, 'gh')
  writeFileSync(ghPath, gh)
  chmodSync(ghPath, 0o755)

  const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }
  return {
    dir,
    env,
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
    stdinOfEdit: () => (existsSync(stdin) ? readFileSync(stdin, 'utf8') : undefined),
    run: (args, input, extraEnv) =>
      new Promise((resolve) => {
        const child = execFile(BASH, [CLI, ...args], { cwd: dir, env: { ...env, ...extraEnv } }, (error, stdout, stderr) => {
          resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
        })
        child.stdin?.end(input ?? '')
      }),
    cleanup: () => rm(dir, { recursive: true, force: true })
  }
}

describe('github-projects CLI — get-ticket and edit-ticket (#1057)', () => {
  let box: Sandbox

  beforeEach(async () => {
    box = await sandbox()
  })
  afterEach(async () => {
    await box.cleanup()
  })

  describe('get-ticket', () => {
    it('keeps its text output: the title, then the description', async () => {
      const res = await box.run(['get-ticket', '14'])
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('Title: FR-AEX-014: Routing adjustment')
      expect(res.stdout).toContain('Description:')
      expect(res.stdout).toContain('Routes by cost.')
      // the text mode asks for the title and the body only, and never reads the board
      expect(box.calls()).toEqual(['issue view 14 --json title,body'])
    })

    it('--json prints the issue as one object: labels as names, the board status, the comments with who wrote them', async () => {
      const res = await box.run(['get-ticket', '14', '--json'])
      expect(res.code).toBe(0)
      expect(res.stdout.trim().split('\n')).toHaveLength(1)
      expect(JSON.parse(res.stdout)).toEqual({
        number: 14,
        title: 'FR-AEX-014: Routing adjustment',
        body: '## Objective\n\nRoutes by cost.\r\n',
        state: 'OPEN',
        stateReason: null,
        url: 'https://github.test/issues/14',
        labels: ['complexity: medium', 'srs:new'],
        boardStatus: 'Backlog',
        comments: [
          { body: '<!-- sf-srs-story-sync: FR-AEX-014 abc123 -->\nRe-synced.', authorAssociation: 'OWNER' },
          { body: 'Looks fine to me', authorAssociation: 'NONE' },
          { body: 'Unattributed', authorAssociation: null }
        ]
      })
    })

    it('accepts --json before the number', async () => {
      const res = await box.run(['get-ticket', '--json', '14'])
      expect(res.code).toBe(0)
      expect(JSON.parse(res.stdout).number).toBe(14)
    })

    it('reports a closed ticket with its reason in lower case, and null off the board', async () => {
      const res = await box.run(['get-ticket', '20', '--json'])
      expect(res.code).toBe(0)
      expect(JSON.parse(res.stdout)).toMatchObject({ number: 20, state: 'CLOSED', stateReason: 'not_planned', boardStatus: null, labels: [], comments: [] })
    })

    it('refuses an unknown ticket and prints usage for a bad call', async () => {
      const missing = await box.run(['get-ticket', '999', '--json'])
      expect(missing.code).toBe(1)
      expect(missing.stderr).toContain('Could not find issue #999')
      expect(missing.stdout).toBe('')

      const none = await box.run(['get-ticket'])
      expect(none.code).toBe(1)
      expect(none.stderr).toContain('get-ticket <ticket-number> [--json]')

      const unknown = await box.run(['get-ticket', '14', '--yaml'])
      expect(unknown.code).toBe(1)
      expect(unknown.stderr).toContain('get-ticket <ticket-number> [--json]')
    })

    it('fails, never answers "off the board", when the board cannot be read', async () => {
      const res = await box.run(['get-ticket', '14', '--json'], undefined, { BOARD_DOWN: '1' })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('could not read the board status of #14')
      expect(res.stdout).toBe('')
    })

    it('fails the same way when the board answers without the issue it was asked about', async () => {
      await writeFile(path.join(box.dir, 'fixtures', 'issue-30.json'), JSON.stringify({ ...ISSUE_20, number: 30 }))
      const res = await box.run(['get-ticket', '30', '--json'])
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('could not read the board status of #30')
      expect(res.stdout).toBe('')
    })
  })

  describe('edit-ticket', () => {
    it('passes the title and the body file to `gh issue edit`, and nothing else', async () => {
      const bodyFile = path.join(box.dir, 'body.md')
      await writeFile(bodyFile, '## Objective\n\nNew.\n')
      const res = await box.run(['edit-ticket', '14', '--title', 'FR-AEX-014: Routing by cost', '--body-file', bodyFile])
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('title and body of #14 rewritten')
      expect(box.calls()).toEqual([`issue edit 14 --title FR-AEX-014: Routing by cost --body-file ${bodyFile}`])
    })

    it('reads the body from stdin with `--body-file -`, so a long body never travels as an argument', async () => {
      const body = '## Objective\n\nRoutes by `cost`, "quoted", $(not run) and `backticks`.\n\n| a | b |\n| --- | --- |\n'
      const res = await box.run(['edit-ticket', '14', '--body-file', '-'], body)
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('body of #14 rewritten')
      expect(box.stdinOfEdit()).toBe(body)
      expect(box.calls()).toEqual(['issue edit 14 --body-file -'])
    })

    it('rewrites the title alone', async () => {
      const res = await box.run(['edit-ticket', '14', '--title', 'FR-AEX-014: Renamed'])
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('title of #14 rewritten')
      expect(box.calls()).toEqual(['issue edit 14 --title FR-AEX-014: Renamed'])
    })

    it('prints usage and exits non-zero with no option, a bad number, an unknown option or a missing value, and never calls gh', async () => {
      const cases: string[][] = [
        ['edit-ticket'],
        ['edit-ticket', '14'],
        ['edit-ticket', 'abc', '--title', 'x'],
        ['edit-ticket', '14', '--label', 'x'],
        ['edit-ticket', '14', '--title'],
        ['edit-ticket', '14', '--body-file']
      ]
      for (const args of cases) {
        const res = await box.run(args)
        expect(res.code).toBe(1)
        expect(res.stderr).toContain('edit-ticket <ticket-number> [--title <title>] [--body-file <file|->]')
      }
      expect(box.calls()).toEqual([])
    })

    it('refuses an empty title', async () => {
      const res = await box.run(['edit-ticket', '14', '--title', ''])
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('title of #14 cannot be empty')
      expect(box.calls()).toEqual([])
    })

    it('exits non-zero with a message when `gh` fails, and says nothing of success', async () => {
      const res = await box.run(['edit-ticket', '14', '--body-file', '-'], 'body', { EDIT_FAILS: '1' })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('could not edit #14')
      expect(res.stdout).not.toContain('rewritten')
    })
  })

  describe('the usage', () => {
    it('lists both commands', async () => {
      const res = await box.run(['help'])
      expect(res.stdout).toContain('get-ticket <ticket> [--json]')
      expect(res.stdout).toContain('edit-ticket <ticket> [--title <t>] [--body-file <f|->]')
    })
  })
})
