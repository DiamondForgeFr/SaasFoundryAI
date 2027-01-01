import { spawn } from 'child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { installCreationScripts } from '../../helpers/creation-scripts'
import { CHANGES_TEXTS, installKeyStyleAdapter, SPIKE_GH } from '../../helpers/spike-board'

// FR-SPIKE-007 (#1588): `spike convert` turns a ticket with no code into a spike. The real scripts run on the `gh` of the other spike specs, which keeps
// the tickets in files, and on a real git repository whose origin is a bare one next to it.
interface Run {
  code: number
  stdout: string
  stderr: string
}

interface Comment {
  body: string
  authorAssociation: string
}

interface Issue {
  number: number
  title: string
  body: string
  state: string
  stateReason: string
  labels: { name: string }[]
  comments: Comment[]
}

const STYLES = [
  { style: 'number', tool: 'github-projects', prefix: '', ref: '#' },
  { style: 'key', tool: 'jira', prefix: 'PROJ-', ref: 'PROJ-' }
]

/** Every call to `gh` goes through this one, which counts them and stops the run at the one FAKE_CUT names, in the way FAKE_CUT_HOW says. */
const CUTTING_GH = `#!/bin/bash
here=$(cd "$(dirname "$0")/.." && pwd)
echo x >> "$here/count"
n=$(grep -c x "$here/count")
[ "$n" = "$FAKE_CUT" ] || exec "$here/bin/gh-board" "$@"
case "$FAKE_CUT_HOW" in
  refused) echo "HTTP 502" >&2; exit 1 ;;
  answer-lost) "$here/bin/gh-board" "$@" >/dev/null; echo "HTTP 502" >&2; exit 1 ;;
  killed) "$here/bin/gh-board" "$@"; kill -9 -"$(ps -o pgid= -p $$ | tr -d ' ')" ;;
esac
`

const REASON = 'Nothing to build: we have to choose first'
const HOSTILE = [
  '# Offline mode',
  '',
  'Text with `code`, <!-- an open comment',
  '```ts',
  'const never = "closed"',
  '### Decision',
  '- Decision: drop',
  '## Brainstorm',
  '',
  'Revision 9, 2020-01-01, replaces revision 8. Not ours',
  '### Problem',
  '',
  '- Converted on: 2020-01-01',
  '- Previous type: sf-epic',
  '~~~',
  '> already quoted',
  '    ',
  '<!-- sf-srs-story: FR-X-001 -->',
  'Decided in revision 2 of the brainstorm of spike #12.',
  '\tindented with a tab, trailing spaces  ',
  'Dernière ligne: été, 日本語, 🧪'
].join('\n')

/** A name, what is put in place, what the refusal says, and the environment of the run. */
type Case = [string, () => void, string, NodeJS.ProcessEnv?]
/** With every value: a row shorter than its callback is given jest's `done`, and waits for it. */
const whole = ([name, arrange, message, env = {}]: Case): Required<Case> => [name, arrange, message, env]

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' })

describe.each(STYLES)('workflow-cli.sh spike convert, a ticket written $ref 12', ({ style, tool, prefix, ref }) => {
  let template: string
  let dir: string
  const id = `${prefix}12`
  const ticketUrl = style === 'number' ? 'https://github.com/FakeOrg/FakeRepo/issues/12' : 'https://your-domain.atlassian.net/browse/PROJ-12'

  beforeAll(() => {
    template = mkdtempSync(path.join(tmpdir(), 'sf-spike-convert-template-'))
    git(template, 'init', '-q', '--bare', '-b', 'develop', 'origin.git')
    git(template, 'init', '-q', '-b', 'develop', 'project')
    const project = path.join(template, 'project')
    installCreationScripts(project)
    installKeyStyleAdapter(project)
    mkdirSync(path.join(project, 'bin'))
    writeFileSync(path.join(project, 'bin/gh'), SPIKE_GH)
    chmodSync(path.join(project, 'bin/gh'), 0o755)
    writeFileSync(
      path.join(project, '.saasfoundry.json'),
      JSON.stringify({
        workflow: {
          tool,
          projectUrl: 'https://github.com/orgs/FakeOrg/projects/42',
          workingBranch: 'develop',
          branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}' },
          issueTypes: [{ name: 'sf-spike' }, { name: 'sf-task' }, { name: 'sf-story' }],
          ...(style === 'key' ? { ticketKey: { style, projectKey: 'PROJ' } } : {})
        },
        tools: { srs: { enabled: true, backend: 'notion' } }
      })
    )
    git(project, 'commit', '-q', '--allow-empty', '-m', `feat(${ref}112): another ticket\n\nSee ${ref}120 and ${ref}2`)
    git(project, 'remote', 'add', 'origin', 'https://github.com/FakeOrg/FakeRepo.git')
  })
  afterAll(() => rmSync(template, { recursive: true, force: true }))

  beforeEach(() => {
    dir = fresh()
  })
  afterEach(() => rmSync(root(dir), { recursive: true, force: true }))

  const root = (project: string): string => path.dirname(project)
  /** A project of its own, with #12 as an open story In progress. */
  function fresh(body = 'Make it work offline'): string {
    const home = mkdtempSync(path.join(tmpdir(), 'sf-spike-convert-'))
    cpSync(template, home, { recursive: true })
    const project = path.join(home, 'project')
    git(project, 'config', `url.${path.join(home, 'origin.git')}.insteadOf`, 'https://github.com/FakeOrg/FakeRepo.git')
    git(project, 'push', '-q', 'origin', 'develop')
    save({ number: 12, title: 'Offline mode', body, state: 'OPEN', stateReason: '', labels: [{ name: 'complexity: low' }], comments: [] }, project)
    writeFileSync(path.join(project, 'type-12'), 'sf-story')
    writeFileSync(path.join(project, 'status-12'), 'In progress')
    return project
  }

  function run(args: string[], env: NodeJS.ProcessEnv = {}, project = dir, cwd = project): Promise<Run> {
    return new Promise((resolve) => {
      const child = spawn('/bin/bash', [path.join(project, '.claude/skills/sf-workflow/workflow-cli.sh'), ...args], {
        cwd,
        // A group of its own: a run that is killed takes its children along
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PATH: `${path.join(project, 'bin')}:${process.env.PATH}`, SF_CACHE_DIR: path.join(project, 'cache'), GH_REPO: 'FakeOrg/FakeRepo', PWD: cwd, ...env }
      })
      let [stdout, stderr] = ['', '']
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
      child.on('close', (code) => resolve({ code: code ?? 137, stdout, stderr }))
    })
  }

  const convert = (env: NodeJS.ProcessEnv = {}, project = dir): Promise<Run> => run(['spike', 'convert', id, '--reason', REASON], env, project)
  const issue = (project = dir): Issue => JSON.parse(readFileSync(path.join(project, 'issue-12.json'), 'utf8')) as Issue
  function save(value: Issue, project = dir): void {
    writeFileSync(path.join(project, `issue-${value.number}.json`), JSON.stringify(value))
  }
  const type = (project = dir): string => readFileSync(path.join(project, 'type-12'), 'utf8')
  const bodies = (project = dir): string[] => issue(project).comments.map((comment) => comment.body)
  const records = (project = dir): string[] => bodies(project).filter((body) => body.startsWith('## Brainstorm\n'))
  const today = (): string => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
  const unquoted = (text: string): string =>
    text
      .split('\n')
      .filter((line) => line.startsWith('>'))
      .map((line) => line.replace(/^> ?/, ''))
      .join('\n')
  const originalOf = (body: string): string => unquoted(body.split('\n#### Original description\n')[1].split('\n### For whom\n')[0])

  /** The calls that change something, in order. */
  function writes(project = dir): string[] {
    const log = path.join(project, 'gh-calls.log')
    if (!existsSync(log)) return []
    return readFileSync(log, 'utf8')
      .split('\n')
      .filter((call) => /^(issue (comment|edit|close|reopen|create)|project item-)|updateIssueIssueType|addSubIssue|--method/.test(call))
      .map((call) => (/^issue comment/.test(call) ? 'comment' : /updateIssueIssueType/.test(call) ? 'type' : call))
  }
  function expectUntouched(before: Issue): void {
    expect(writes()).toEqual([])
    expect(issue()).toEqual(before)
    expect(type()).not.toBe('sf-spike')
  }

  /** Puts a script between the workflow and the real adapter (`$real`). */
  function wrapBoard(script: string): void {
    const board = path.join(dir, `.claude/skills/sf-tool-${tool}/${tool}-cli.sh`)
    const real = path.join(path.dirname(board), 'real.sh')
    if (!existsSync(real)) writeFileSync(real, readFileSync(board, 'utf8'))
    chmodSync(real, 0o755)
    writeFileSync(board, `#!/bin/bash\nreal=$(dirname "$0")/real.sh\n${script}\nexec "$real" "$@"\n`)
  }
  const push = (branch: string, message: string): void => {
    git(dir, 'checkout', '-q', '-b', branch)
    git(dir, 'commit', '-q', '--allow-empty', '-m', message)
    git(dir, 'push', '-q', 'origin', branch)
    git(dir, 'checkout', '-q', 'develop')
    git(dir, 'branch', '-q', '-D', branch)
    git(dir, 'update-ref', '-d', `refs/remotes/origin/${branch}`)
  }
  const pull = (over: Record<string, unknown>): void =>
    writeFileSync(
      path.join(dir, 'prs.json'),
      JSON.stringify([{ number: 7, title: 'Another', state: 'OPEN', headRefName: 'feature/99-other', body: 'Resolves #99', closingIssuesReferences: [], ...over }])
    )

  describe('the conversion (AC-1, AC-3)', () => {
    it.each(['In progress', 'Backlog'])('gives a ticket of %s its record, then the type, and changes nothing else', async (status) => {
      writeFileSync(path.join(dir, 'status-12'), status)
      const before = issue()
      const res = await convert()
      expect(res.stderr).toBe('')
      expect(res.code).toBe(0)
      expect(res.stdout).toContain(`✓ ${ref}12 is a spike. Its previous type (sf-story)`)
      expect(writes()).toEqual(['comment', 'type'])
      expect(type()).toBe('sf-spike')
      expect({ ...issue(), comments: [] }).toEqual(before)
      expect(readFileSync(path.join(dir, 'status-12'), 'utf8')).toBe(status)
      expect(records()).toHaveLength(1)
      expect(records()[0]).toContain(
        `\n### Problem\n\n- Converted on: ${today()}\n- Previous type: sf-story\n\n#### Why it became a spike\n\n> ${REASON}\n\n#### Original description\n\n> Make it work offline\n\n### For whom\n`
      )
      const shown = await run(['spike', 'show', id])
      expect([shown.code, shown.stdout.trim()]).toEqual([0, records()[0].trim()])
    })

    it('leaves a spike that is updated, decided and searched like any other', async () => {
      await convert()
      const token = async (): Promise<string> => /--from (\S+)/.exec((await run(['spike', 'show', id])).stderr)?.[1] ?? ''
      writeFileSync(path.join(dir, 'update.md'), '### Options\n\nA local cache\n')
      expect((await run(['spike', 'record', id, '--from', await token(), '--body-file', 'update.md'])).code).toBe(0)
      expect(records()[1]).toContain('> Make it work offline')
      const decided = await run(['decide', id, 'answered', '--answer', 'It works', '--evidence', 'Tried', '--from', await token()])
      expect([decided.code, decided.stderr]).toEqual([0, ''])
      expect(issue().state).toBe('CLOSED')
    })

    it('keeps a description readable whatever it holds, and the record a record', async () => {
      save({ ...issue(), body: HOSTILE.replace(/\n/g, '\r\n') })
      const res = await run(['spike', 'convert', id, '--reason', '### Decision\n```\nopen'])
      expect([res.code, res.stderr]).toEqual([0, ''])
      expect(originalOf(records()[0])).toBe(HOSTILE)
      expect(records()[0]).toContain('> ### Decision\n> ```\n> open\n')
      const shown = await run(['spike', 'show', id])
      expect([shown.code, shown.stdout.match(/^### .*/gm)?.length]).toEqual([0, 8])
      // The date and type that count are the ones of this conversion
      expect((await convert()).stdout).toContain('nothing to do')
    })

    it.each([
      ['one line as long as a description can be', 'x'.repeat(65_536)],
      ['many short lines', 'é\n'.repeat(32_767)],
      ['ordinary lines', `${'All the words of a line of eighty characters, or about as many as that. '.repeat(2)}\n`.repeat(440)],
      ['blank lines around and a long run of spaces', `\n\n${' '.repeat(60_000)}x\n\n`]
    ])(
      'splits a long description over numbered comments, none of them near the limit: %s',
      async (_name, body) => {
        save({ ...issue(), body })
        const res = await convert()
        expect([res.code, res.stderr]).toEqual([0, ''])
        const parts = bodies()
        expect(parts.length).toBeGreaterThan(1)
        expect(Math.max(...parts.map((part) => [...part].length))).toBeLessThan(25_000)
        expect(parts.at(-1)).toBe(records()[0])
        const digest = /^## Original description ([0-9a-f]{8}), /.exec(parts[0])?.[1] ?? ''
        expect(digest).not.toBe('')
        expect(records()[0]).toContain(`It goes on in the comments of this ticket titled "Original description ${digest}, part 2 of ${parts.length}" and after.`)
        parts.slice(0, -1).forEach((part, n) => expect(part.startsWith(`## Original description ${digest}, part ${n + 2} of ${parts.length}\n\n>`)).toBe(true))
        const all = [originalOf(records()[0]), ...parts.slice(0, -1).map(unquoted)].join('\n')
        expect(all.replace(/\n/g, '')).toBe(body.replace(/\n/g, ''))
        if (body.includes('words')) expect(all).toBe(body.replace(/\n+$/, ''))
      },
      60_000
    )

    it('says that there was no description, and takes the reason from a file', async () => {
      save({ ...issue(), body: ' \r\n\n' })
      writeFileSync(path.join(dir, 'why.md'), 'First line\n\nSecond line\n')
      expect((await run(['spike', 'convert', id, '--reason-file', 'why.md'])).code).toBe(0)
      expect(records()[0]).toContain('\n> First line\n>\n> Second line\n\n#### Original description\n\nThe ticket had no description.\n')
    })

    it('takes a ticket that has no type, which a creation that failed at its type leaves', async () => {
      wrapBoard('[ "$1" != get-issue-type ] || [ "$(cat type-12)" = sf-spike ] || exit 3')
      expect((await convert()).code).toBe(0)
      expect(records()[0]).toContain('- Previous type: none\n')
      expect(type()).toBe('sf-spike')
    })

    it('adds a revision to the record of a ticket that was a spike before, and keeps what it said', async () => {
      writeFileSync(path.join(dir, 'type-12'), 'sf-spike')
      await run(['spike', 'record', id, '--empty'])
      const token = /--from (\S+)/.exec((await run(['spike', 'show', id])).stderr)?.[1] ?? ''
      writeFileSync(path.join(dir, 'update.md'), '### Problem\n\nNo network on site\n\n### Size\n\nTwo days\n')
      await run(['spike', 'record', id, '--from', token, '--body-file', 'update.md'])
      writeFileSync(path.join(dir, 'type-12'), 'sf-task')
      expect((await convert()).code).toBe(0)
      expect(records()).toHaveLength(3)
      expect(records()[2]).toContain('- Previous type: sf-task\n')
      expect(records()[2]).toContain('\n#### Before the conversion\n\nNo network on site\n')
      expect(records()[2]).toContain('\n### Size\n\nTwo days\n')
    })
  })

  describe('what refuses it (AC-2, AC-3)', () => {
    const label = (name: string) => (): void => save({ ...issue(), labels: [{ name }] })
    // No space after the commas: a pattern whose URL runs over them never ends on such a list
    const otherUrls = Array.from({ length: 40 }, (_, n) => ticketUrl.replace(/12$/, String(200 + n))).join(',')
    const refusals: Case[] = [
      ['a branch on origin', () => push(`feature/${id}-offline`, 'chore: x'), 'has a branch: feature/'],
      ['a branch with no description', () => push(`wip/${id}`, 'chore: x'), 'has a branch: wip/'],
      ['a local branch', () => void git(dir, 'branch', `fix/${id}-offline`), 'has a branch: fix/'],
      ['an open pull request', () => pull({ headRefName: `feature/${id}-offline` }), 'has a pull request: #7 (open)'],
      ['a closed one, by its title', () => pull({ title: `feat(${ref}12): offline`, state: 'CLOSED' }), 'has a pull request: #7 (closed)'],
      ['a merged one, by its body', () => pull({ body: `Text\n\nResolves ${ref}12`, state: 'MERGED' }), 'has a pull request: #7 (merged)'],
      ['a partial one', () => pull({ body: `Part of ${ref}12` }), 'has a pull request: #7'],
      ['one that closes it in a sentence', () => pull({ body: `This fixes ${ref}12.` }), 'has a pull request: #7'],
      [
        'a commit that names it on the working branch',
        () => {
          git(dir, 'commit', '-q', '--allow-empty', '-m', `chore: tidy up\n\nWork of ${ref}12, squashed`)
          git(dir, 'push', '-q', 'origin', 'develop')
          git(dir, 'reset', '-q', '--hard', 'HEAD~1')
        },
        'is named by a commit: '
      ],
      ['a commit on the branch of its parent', () => push('feature/50-parent', `feat(${ref}12): its part`), 'is named by a commit: '],
      ['a commit listed in a squash elsewhere', () => push('feature/50-parent', `feat: all\n\n* fix(${ref}12): its part`), 'is named by a commit: '],
      ['a commit nobody pushed', () => void git(dir, 'commit', '-q', '--allow-empty', '-m', `[${ref}12] offline`), 'is named by a commit: '],
      [
        'a commit nobody pushed on a detached HEAD',
        () => {
          git(dir, 'checkout', '-q', '--detach')
          git(dir, 'commit', '-q', '--allow-empty', '-m', `feat(${ref}12): offline`)
        },
        'is named by a commit: '
      ],
      [
        'a commit found only on another remote',
        () => {
          git(dir, 'checkout', '-q', '--detach')
          git(dir, 'commit', '-q', '--allow-empty', '-m', `feat(${ref}12): offline`)
          git(dir, 'update-ref', 'refs/remotes/fork/other', 'HEAD')
          git(dir, 'checkout', '-q', 'develop')
        },
        'is named by a commit: '
      ],
      // The other ways code names a ticket: a merge, a URL, a scope, a list, a prefix
      ...[
        `Merge branch 'feature/${id}-offline' into develop`,
        `Merge pull request #7 from FakeOrg/fix/${id}`,
        `Merge branch 'feature/offline-${id}'`,
        `fix: offline\n\nCloses ${ticketUrl}`,
        `feat(api): offline (${ref}12)`,
        `fix: offline, see ${style === 'number' ? 'gh-12' : 'proj-12'}`,
        `feat(${ref}11, ${ref}12): offline`
      ].map((message): Case => [`a commit elsewhere, ${JSON.stringify(message)}`, () => push('chore/other', message), 'is named by a commit: ']),
      ...[
        `Resolves ${ticketUrl}`,
        `Text.\r\n\r\nPart of ${ticketUrl}\r\n`,
        `Refs ${ref}12`,
        `Resolves ${ref}11, ${ref}12`,
        `Closes: ${ref}11, ${ticketUrl} and ${ref}13`,
        `Fixes [${ref}12](${ticketUrl})`,
        `Resolves:\n- ${ref}11\n- ${ref}12`,
        `Refs:\r\n\r\n* ${ticketUrl}\r\n* ${ref}13`,
        `Refs ${otherUrls},${ticketUrl}`
      ].map((body): Case => [`a merged pull request, ${JSON.stringify(body)}`, () => pull({ body, state: 'MERGED' }), 'has a pull request: #7 (merged)']),
      ...(style === 'number'
        ? ['feature/issue-12-offline', 'gh-12-offline', 'feature/GH12', 'ticket_12', 'feature/offline-12']
        : ['feature/proj-12-offline', 'proj-12', 'feature/offline_PROJ-12']
      ).map((branch): Case => [`a branch named ${branch}`, () => push(branch, 'chore: x'), `has a branch: ${branch}`]),
      ['a branch of another remote', () => void git(dir, 'update-ref', `refs/remotes/fork/feature/${id}-offline`, 'HEAD'), `has a branch: fork/feature/${id}-offline`],
      ['children, all Done', () => undefined, 'has 1 child ticket(s)', { FAKE_CHILDREN: '[[{"number":40}]]' }],
      ['an epic', () => undefined, 'is an epic', { FAKE_TYPE: 'sf-epic' }],
      ['a ticket that drafts the SRS', label('srs:new'), "carries 'srs:new'"],
      ['a ticket that amends it', label('SRS:update'), "carries 'srs:update'"],
      ['a child delivered by its parent', label('nature:bundled-pr'), 'delivered on the pull request of its parent'],
      ['a closed ticket', () => save({ ...issue(), state: 'CLOSED' }), 'is closed'],
      ['a ticket off the board', () => writeFileSync(path.join(dir, 'status-12'), ''), 'is not on the board'],
      ...['Ready', 'AI testing', 'Human testing', 'In review', 'Done'].map(
        (status): Case => [`a ticket in ${status}`, () => writeFileSync(path.join(dir, 'status-12'), status), `is in '${status}': only a ticket in Backlog or In progress`]
      )
    ]
    it.each(refusals.map(whole))('%s', async (_name, arrange, message, env) => {
      arrange()
      const before = issue()
      const res = await convert(env)
      expect(res.stderr).toContain(message)
      expect(res.stderr).toContain('Nothing was done.')
      expect(res.code).toBe(2)
      expectUntouched(before)
    })

    if (style === 'number') {
      it('a pull request GitHub links to it', async () => {
        pull({ closingIssuesReferences: [{ number: 12 }] })
        expect((await convert()).stderr).toContain('has a pull request: #7')
      })
    }

    it('takes no other ticket for this one', async () => {
      push(`feature/${prefix}112-offline`, `feat(${ref}112): not ours\n\nCloses ${ticketUrl}0 and ${ticketUrl.replace(/12$/, '512')}`)
      push('rc-1.12.0', `chore(${ref}120): release 12`)
      push(`feature/${prefix}412-x`, `Merge branch 'feature/${prefix}112-12x' into rc-1.12.0`)
      push('chore/other', 'chore: a high-12 score')
      pull({ number: 12, title: `feat(${ref}112): x, high-12`, headRefName: `feature/${prefix}121-x`, body: `Resolves ${ref}112\nSee ${ref}12` })
      const res = await convert()
      expect([res.code, res.stderr]).toEqual([0, ''])
    })

    it('reads a long list of other tickets, by URL and by bullet', async () => {
      pull({ body: `Refs ${otherUrls}\n\nResolves:\n- ${ref}11\n- ${ref}112\n\n- See ${ref}12` })
      const res = await convert()
      expect([res.code, res.stderr]).toEqual([0, ''])
    })
  })

  describe('a fact that cannot be read (AC-4)', () => {
    const manifest = (change: (workflow: Record<string, unknown>) => void): void => {
      const file = path.join(dir, '.saasfoundry.json')
      const content = JSON.parse(readFileSync(file, 'utf8')) as { workflow: Record<string, unknown> }
      change(content.workflow)
      writeFileSync(file, JSON.stringify(content))
    }
    const answer = (command: string, filter: string): void => wrapBoard(`if [ "$1" = ${command} ]; then "$real" "$@" | ${filter}; exit 0; fi`)
    const unread: Case[] = [
      ['its type', () => undefined, 'The type of', { FAKE_FAIL: '*issueType{name}*' }],
      ['the ticket', () => undefined, 'could not be read', { FAKE_FAIL: 'issue view 12 --json number*' }],
      ['its board status', () => undefined, 'could not be read', { FAKE_FAIL: '*projectItems*' }],
      ['its labels', () => answer('get-ticket', "jq -c 'del(.labels)'"), 'The labels of'],
      ['its state', () => answer('get-ticket', "jq -c 'del(.state)'"), 'The state of'],
      ['its status, left out of the answer', () => answer('get-ticket', "jq -c 'del(.boardStatus)'"), 'The board status of'],
      ['its description', () => answer('get-ticket', "jq -c '.body = null'"), 'The description of'],
      ['its children', () => undefined, 'The children of', { FAKE_FAIL: '*sub_issues*' }],
      ['its children, an answer that is no list', () => undefined, 'The children of', { FAKE_CHILDREN: '{}' }],
      ['its children, an empty answer', () => answer('list-children', 'true'), 'The children of'],
      ['its children, a list with a failed end', () => wrapBoard('[ "$1" != list-children ] || { echo "[]"; exit 1; }'), 'The children of'],
      ['the branches of origin', () => rmSync(path.join(root(dir), 'origin.git'), { recursive: true }), 'The branches of'],
      ['the names a branch can have', () => manifest((workflow) => (workflow.branchNaming = { feature: 'feature/{N}-{description}', fix: 'fix/{description}' })), 'The branches of'],
      ['the working branch', () => manifest((workflow) => (workflow.workingBranch = 'main')), 'The commits of main'],
      ['the pull requests', () => undefined, 'The pull requests of', { FAKE_FAIL: 'pr list*' }],
      ['the pull requests, an empty answer', () => writeFileSync(path.join(dir, 'prs.json'), ''), 'The pull requests of'],
      ['the pull requests, an answer that lacks their links', () => pull({ closingIssuesReferences: null }), 'The pull requests of'],
      [
        'the pull requests, a list that is full',
        () => writeFileSync(path.join(dir, 'prs.json'), JSON.stringify(Array.from({ length: 10_000 }, (_, n) => ({ number: n, headRefName: 'x', closingIssuesReferences: [] })))),
        'the repository has 10000 or more'
      ]
    ]
    it.each(unread.map(whole))('changes nothing and names it: %s', async (_name, arrange, message, env) => {
      arrange()
      const before = issue()
      const res = await convert(env)
      expect(res.stderr).toContain(message)
      expect(res.code).toBe(1)
      expectUntouched(before)
    })

    it('reads the history a shallow clone lacks, and refuses when it cannot', async () => {
      git(dir, 'commit', '-q', '--allow-empty', '-m', `feat(${ref}12): done long ago`)
      git(dir, 'commit', '-q', '--allow-empty', '-m', 'chore: later')
      git(dir, 'push', '-q', 'origin', 'develop')
      const shallow = path.join(root(dir), 'shallow')
      git(root(dir), 'clone', '-q', '--depth', '1', `file://${path.join(root(dir), 'origin.git')}`, 'shallow')
      rmSync(path.join(dir, '.git'), { recursive: true })
      cpSync(path.join(shallow, '.git'), path.join(dir, '.git'), { recursive: true })
      git(dir, 'remote', 'set-url', 'origin', 'https://github.com/FakeOrg/FakeRepo.git')
      // Origin lists its branches and gives nothing
      writeFileSync(path.join(dir, 'bin/git'), `#!/bin/bash\ncase "$*" in *fetch*) exit 1 ;; esac\nexec '${execFileSync('which', ['git'], { encoding: 'utf8' }).trim()}' "$@"\n`)
      chmodSync(path.join(dir, 'bin/git'), 0o755)
      git(dir, 'config', `url.${path.join(root(dir), 'origin.git')}.insteadOf`, 'https://github.com/FakeOrg/FakeRepo.git')
      const cut = await convert()
      expect([cut.code, cut.stderr.includes('were not fetched whole')]).toEqual([1, true])
      rmSync(path.join(dir, 'bin/git'))
      const whole = await convert()
      expect(whole.stderr).toContain('is named by a commit: ')
      expect([whole.code, writes()]).toEqual([2, []])
    })

    it('does not take the comments of a tool that does not name their authors, nor a damaged record', async () => {
      save({ ...issue(), comments: [{ body: '# Brainstorm\nRevision 9\n### Options\nx', authorAssociation: 'OWNER' }] })
      const before = issue()
      const res = await convert()
      expect([res.code, res.stderr.includes('does not open as one')]).toEqual([2, true])
      expectUntouched(before)
    })

    if (style === 'key') {
      it('refuses where the code is not on GitHub: its pull requests cannot be read', async () => {
        git(dir, 'remote', 'set-url', 'origin', 'https://gitlab.example.com/a/b.git')
        const res = await convert()
        expect([res.code, res.stderr.includes('Whether PROJ-12 has a pull request cannot be read')]).toEqual([2, true])
      })
    }
  })

  describe('a conversion that stops midway (AC-5)', () => {
    const LONG = `${'word '.repeat(20)}\n`.repeat(300)
    function cutting(project: string): void {
      writeFileSync(path.join(project, 'bin/gh-board'), readFileSync(path.join(project, 'bin/gh'), 'utf8'))
      chmodSync(path.join(project, 'bin/gh-board'), 0o755)
      writeFileSync(path.join(project, 'bin/gh'), CUTTING_GH)
    }

    it('has its record before its type wherever it is cut, and the same command finishes it with one record', async () => {
      const whole = fresh(LONG)
      cutting(whole)
      expect((await convert({}, whole)).code).toBe(0)
      const expected = bodies(whole)
      expect(expected).toHaveLength(2)
      const calls = readFileSync(path.join(whole, 'count'), 'utf8').trim().split('\n').length
      rmSync(root(whole), { recursive: true, force: true })

      // The key style runs the same script on the same calls: one way of cutting is enough there
      const cuts = (style === 'number' ? ['refused', 'answer-lost', 'killed'] : ['answer-lost']).flatMap((how) => Array.from({ length: calls }, (_, n) => ({ how, at: n + 1 })))
      const seen = { unfinished: 0, recorded: 0 }
      const sweep = async (): Promise<void> => {
        for (let cut = cuts.pop(); cut; cut = cuts.pop()) {
          const project = fresh(LONG)
          cutting(project)
          const first = await convert({ FAKE_CUT: String(cut.at), FAKE_CUT_HOW: cut.how }, project)
          const stopped = { ...cut, code: first.code, type: type(project), records: records(project).length }
          if (stopped.type === 'sf-spike') expect(stopped).toMatchObject({ records: 1 })
          if (first.code === 0) expect(stopped).toMatchObject({ type: 'sf-spike', records: 1 })
          else seen.unfinished += 1
          if (stopped.records === 1 && stopped.type !== 'sf-spike') seen.recorded += 1
          const second = await convert({}, project)
          expect({ ...stopped, code: second.code, stderr: second.stderr.replace(/^This conversion of .*\n/, '') }).toEqual({ ...stopped, code: 0, stderr: '' })
          expect({ ...stopped, type: type(project), bodies: bodies(project) }).toEqual({ ...stopped, type: 'sf-spike', bodies: expected })
          const third = await convert({}, project)
          expect([third.code, third.stdout, bodies(project)]).toEqual([0, `${ref}12 is already a spike and has its brainstorm record: nothing to do.\n`, expected])
          rmSync(root(project), { recursive: true, force: true })
        }
      }
      await Promise.all(Array.from({ length: 4 }, sweep))
      // The sweep did cut: before the record, and between the record and the type
      expect(seen.unfinished).toBeGreaterThan(calls / 2)
      expect(seen.recorded).toBeGreaterThan(1)
    }, 900_000)

    it('changes nothing the second time, and keeps the reason first recorded', async () => {
      await convert()
      const [before, done] = [issue(), writes()]
      const again = await run(['spike', 'convert', id, '--reason', 'Another reason'])
      expect([again.code, again.stdout]).toEqual([0, `${ref}12 is already a spike and has its brainstorm record: nothing to do.\n`])
      expect([issue(), writes()]).toEqual([before, done])
    })

    it('says that only the type was missing, and checks for code again before it gives it', async () => {
      const cut = await convert({ FAKE_FAIL: '*updateIssueIssueType*' })
      expect([cut.code, type(), records()]).toEqual([1, 'sf-story', [expect.stringContaining(REASON)]])
      expect(cut.stderr).toContain("the type sf-spike was not given: its type is 'sf-story'")
      push(`feature/${id}-offline`, 'chore: x')
      expect((await convert()).code).toBe(2)
      expect(type()).toBe('sf-story')
      git(path.join(root(dir), 'origin.git'), 'branch', '-D', `feature/${id}-offline`)
      const done = await convert()
      expect([done.code, done.stderr, type(), records().length]).toEqual([
        0,
        `This conversion of ${ref}12 was recorded on ${today()}, with the same reason and description: only the type was missing.\n`,
        'sf-spike',
        1
      ])
    })

    // An interrupted run, or a type set back by hand: what the second command says that the record does not is recorded
    it('records another reason or another description given the second time', async () => {
      await convert({ FAKE_FAIL: '*updateIssueIssueType*' })
      expect((await run(['spike', 'convert', id, '--reason', 'Another reason'])).code).toBe(0)
      expect(records()).toHaveLength(2)
      expect(records()[1]).toContain('\n> Another reason\n')
      expect(records()[1]).toContain('\n#### Before the conversion\n\nThis section held an earlier conversion: read it in revision 1.\n')
      writeFileSync(path.join(dir, 'type-12'), 'sf-story')
      save({ ...issue(), body: 'Make it work offline, and fast' })
      expect((await run(['spike', 'convert', id, '--reason', 'Another reason'])).code).toBe(0)
      expect(records()).toHaveLength(3)
      expect(records()[2]).toContain('\n> Make it work offline, and fast\n')
      // Shorter, by its last lines: still another description
      save({ ...issue(), body: 'One\n\nTwo' })
      writeFileSync(path.join(dir, 'type-12'), 'sf-story')
      await run(['spike', 'convert', id, '--reason', 'Another reason'])
      save({ ...issue(), body: 'One' })
      writeFileSync(path.join(dir, 'type-12'), 'sf-story')
      await run(['spike', 'convert', id, '--reason', 'Another reason'])
      expect(records()).toHaveLength(5)
      writeFileSync(path.join(dir, 'type-12'), 'sf-story')
      expect((await run(['spike', 'convert', id, '--reason', 'Another reason'])).stderr).toContain('only the type was missing')
      expect(records()).toHaveLength(5)
    })

    // #1579: such a board gives `* one` back as `- one`, and the second run has to know its own comments again
    describe('on a board that gives texts back written another way', () => {
      const LINK = '[https://example.com/a](https://example.com/a)'
      const again = (args: string[] = [REASON], env: NodeJS.ProcessEnv = {}): Promise<Run> => run(['spike', 'convert', id, '--reason', ...args], env)
      beforeEach(() => wrapBoard(CHANGES_TEXTS))

      it.each([
        ['a short description', `+ one\n* see ${LINK}`, 1],
        ['a long one, in several comments', `+ one, see ${LINK}\n${LONG.replaceAll(/^word/gm, '+ word')}`, 2]
      ])('posts %s as it was written, once, and finishes', async (_name, body, atLeast) => {
        save({ ...issue(), body })
        const why = `* because of ${LINK}`
        const cut = await again([why], { FAKE_FAIL: '*updateIssueIssueType*' })
        expect([cut.code, type()]).toEqual([1, 'sf-story'])
        const posted = bodies()
        expect(posted.length).toBeGreaterThanOrEqual(atLeast)
        expect(records()[0]).toContain(`\n> ${why}\n`)
        expect(posted.join('\n')).toContain('> + one')

        const done = await again([why])
        expect([done.code, done.stderr, type()]).toEqual([0, expect.stringContaining('only the type was missing'), 'sf-spike'])
        expect(bodies()).toEqual(posted)
      })

      it('posts no part of a long description twice when it was cut before the record', async () => {
        wrapBoard(`if [ "$1" = comment ] && [ -n "$FAKE_CUT_RECORD" ] && grep -q '^## Brainstorm$' "$3"; then exit 1; fi\n${CHANGES_TEXTS}`)
        save({ ...issue(), body: LONG.replaceAll(/^word/gm, '+ word') })
        expect((await convert({ FAKE_CUT_RECORD: '1' })).code).toBe(1)
        const parts = bodies()
        expect([parts.length > 0, records()]).toEqual([true, []])
        expect((await convert()).code).toBe(0)
        expect([bodies().length, bodies().slice(0, -1), type()]).toEqual([parts.length + 1, parts, 'sf-spike'])
      })

      it('finds the comment an account that does not count left', async () => {
        save({ ...issue(), body: `+ one\n* see ${LINK}` })
        writeFileSync(path.join(dir, 'bin/gh'), SPIKE_GH.replace('authorAssociation: "OWNER"}]\'', 'authorAssociation: "CONTRIBUTOR"}]\''))
        expect((await convert()).stderr).toContain('comment 1 holds this conversion')
        const second = await convert()
        expect([second.code, second.stderr, issue().comments.length]).toEqual([2, expect.stringContaining('Delete that comment'), 1])
      })

      it.each([
        ['is too long for it', '2', 2, 'Shorten the reason, or the description'],
        ['could not be compared', '1', 1, 'could not be read']
      ])('sends nothing when the text %s', async (_name, code, exit, why) => {
        const before = issue()
        const res = await convert({ FAKE_NORMAL: code })
        expect([res.code, res.stderr]).toEqual([exit, expect.stringContaining(why)])
        expectUntouched(before)
      })
    })

    it('titles the parts of two versions of a long description apart', async () => {
      save({ ...issue(), body: LONG })
      await convert({ FAKE_FAIL: '*updateIssueIssueType*' })
      save({ ...issue(), body: `${LONG}And one more line` })
      expect((await convert()).code).toBe(0)
      const titles = bodies()
        .filter((body) => body.startsWith('## Original'))
        .map((body) => body.split('\n')[0])
      expect(titles).toHaveLength(2)
      expect(new Set(titles).size).toBe(2)
      expect(records()[1]).toContain(`titled "${titles[1].slice(3)}"`)
    })

    it.each([
      ['a short description, on its record', 'Short'],
      ['a long one, on its second part', LONG]
    ])('an account whose comments do not count posts once, and is told why: %s', async (_name, body) => {
      save({ ...issue(), body })
      writeFileSync(path.join(dir, 'bin/gh'), SPIKE_GH.replace('authorAssociation: "OWNER"}]\'', 'authorAssociation: "CONTRIBUTOR"}]\''))
      const first = await convert()
      expect([first.code, type(), issue().comments.length]).toEqual([1, 'sf-story', 1])
      expect(first.stderr).toContain('comment 1 holds this conversion, and its author is not an owner, a member or a collaborator')
      expect(first.stderr).not.toContain('Run the same command again')
      const second = await convert()
      expect([second.code, type(), issue().comments.length]).toEqual([2, 'sf-story', 1])
      expect(second.stderr).toContain('Delete that comment')
    })

    it.each([
      ['the record', 'Short', 'Shorten the reason, or the description'],
      ['a part of the description', LONG, 'Shorten the description']
    ])('says what to shorten when the tool takes no text that long: %s', async (_name, body, advice) => {
      save({ ...issue(), body })
      wrapBoard('[ "$1" != comment ] || { echo "too long" >&2; exit 2; }')
      const before = issue()
      const res = await convert()
      expect([res.code, res.stderr.includes(advice), res.stderr.includes('Run the same command again')]).toEqual([2, true, false])
      expectUntouched(before)
    })

    it('says so for a revision too', async () => {
      await convert()
      writeFileSync(path.join(dir, 'type-12'), 'sf-story')
      wrapBoard('[ "$1" != comment ] || { echo "too long" >&2; exit 2; }')
      const res = await run(['spike', 'convert', id, '--reason', 'Another reason'])
      expect([res.code, res.stderr.includes('open a spike that links to'), res.stderr.includes('same token')]).toEqual([2, true, false])
    })

    it('says how to finish a spike that has no record, which is no conversion', async () => {
      writeFileSync(path.join(dir, 'type-12'), 'sf-spike')
      const res = await convert()
      expect([res.code, res.stderr.includes(`spike record ${id} --empty`), writes()]).toEqual([2, true, []])
    })
  })

  it.each(['.claude/worktrees/agent-1', '.codex/worktrees/agent-1'])('is refused in a delegated worktree, %s, before anything is read (AC-6)', async (where) => {
    const worktree = path.join(dir, where)
    git(dir, 'worktree', 'add', '-q', '--detach', worktree)
    cpSync(path.join(dir, '.saasfoundry.json'), path.join(worktree, '.saasfoundry.json'))
    const res = await run(['spike', 'convert', id, '--reason', REASON], {}, dir, worktree)
    expect([res.code, res.stderr.includes("is the developer's request")]).toEqual([2, true])
    expect(existsSync(path.join(dir, 'gh-calls.log'))).toBe(false)
  })

  describe('the adapter (AC-7, AC-8)', () => {
    const board = (args: string[], env: NodeJS.ProcessEnv = {}): Run => {
      try {
        const stdout = execFileSync(path.join(dir, `.claude/skills/sf-tool-${tool}/${tool}-cli.sh`), args, {
          cwd: dir,
          encoding: 'utf8',
          stdio: 'pipe',
          env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, SF_CACHE_DIR: path.join(dir, 'cache'), GH_REPO: 'FakeOrg/FakeRepo', ...env }
        })
        return { code: 0, stdout, stderr: '' }
      } catch (error) {
        const { status, stdout, stderr } = error as { status: number; stdout: string; stderr: string }
        return { code: status, stdout, stderr }
      }
    }

    it.each(['sf-spike', 'SF-Spike'])('assign-type %s is refused and names the conversion', (name) => {
      const res = board(['assign-type', id, name])
      expect(res.code).toBe(2)
      // The key-style stub hands the number to the GitHub adapter, which names what it was given
      expect(res.stderr).toContain('workflow-cli.sh spike convert 12 --reason')
      expect([type(), existsSync(path.join(dir, 'gh-calls.log'))]).toEqual(['sf-story', false])
      expect(board(['assign-type', id, name], { SF_WORKFLOW_ROUTED: 'create-epic' }).code).toBe(2)
      expect(board(['assign-type', id, 'sf-task']).code).toBe(0)
      expect(type()).toBe('sf-task')
    })

    it('create-ticket spike still gives the type', async () => {
      expect((await run(['create-ticket', 'spike', 'An idea'])).code).toBe(0)
      expect(readFileSync(path.join(dir, 'type-45'), 'utf8')).toBe('sf-spike')
    })

    it('list-children gives the children whatever their status, and get-issue-type tells no type from a failed read', () => {
      expect(JSON.parse(board(['list-children', id], { FAKE_CHILDREN: '[[{"number":40}],[{"number":41}]]' }).stdout)).toHaveLength(2)
      expect(board(['list-children', id]).stdout.trim()).toBe('[]')
      expect(board(['list-children', id], { FAKE_CHILDREN: '[]' }).code).toBe(1)
      expect(board(['list-children', id], { FAKE_FAIL: '*sub_issues*' }).code).toBe(1)
      expect(board(['get-issue-type', `${prefix}13`]).code).toBe(3)
      expect(board(['get-issue-type', id], { FAKE_FAIL: '*issueType{name}*' }).code).toBe(1)
    })

    it.each(['get-ticket', 'comment', 'get-issue-type', 'list-children', 'assign-type'])('one that does not declare %s is refused by name, and nothing is sent to it', async (command) => {
      wrapBoard(`if [ "$1" = capabilities ]; then "$real" "$@" | jq '(.commands, .optional[]) |= map(select(. != "${command}"))'; exit 0; fi`)
      const res = await convert()
      expect([res.code, res.stderr.includes(`do not declare '${command}'`)]).toEqual([2, true])
      expect(existsSync(path.join(dir, 'gh-calls.log'))).toBe(false)
    })

    it('one that declares nothing is refused', async () => {
      wrapBoard('[ "$1" != capabilities ] || exit 1')
      expect((await convert()).code).toBe(2)
      expect(existsSync(path.join(dir, 'gh-calls.log'))).toBe(false)
    })
  })

  if (style === 'key') {
    describe('a ticket whose moves the board records (#1578)', () => {
      const put = (file: string, text: string): void => writeFileSync(path.join(dir, file), text)
      const at = (): string[] => ['status-12', 'guarded-12'].map((file) => readFileSync(path.join(dir, file), 'utf8'))
      const token = async (): Promise<string> => /--from (\S+)/.exec((await run(['spike', 'show', id])).stderr)?.[1] ?? ''
      /** The status the board holds, and the one of the last guarded move, empty when none is on record. */
      const place = (held: string, guarded: string): void => {
        put('status-12', held)
        put('guarded-12', guarded)
        wrapBoard(`if [ "$1" = status ] && [ -f unread ]; then echo "Error: the site did not answer" >&2; exit 1; fi
if [ "$1 $3" = "status --json" ]; then
  [ ! -f moves-to ] || { cp moves-to status-12; cp moves-to guarded-12; }
  jq -nc --arg s "$(cat status-12)" --arg r "$(cat guarded-12)" '{status: $s, statusId: "10042", record: (if $r == "" then null else {status: $r, at: "2026-12-26T10:00:00Z"} end), drift: (if $r == "" and $s != "" then "unrecorded" elif $s == $r then null else "moved" end)}'
  exit
fi
[ "$1" != get-labels ] || { jq -r '.labels[].name' issue-12.json; exit; }
# Off the GitHub board stands for a status that is not mapped, which the Jira adapter moves a ticket from
[ "$1" != update-status ] || { printf '%s' "$3" > guarded-12; [ -s status-12 ] || { printf '%s' "$3" > status-12; exit; }; }`)
      }

      it.each([
        ['Backlog', 'Backlog', ''],
        ['In progress', 'In progress', ''],
        ['Backlog', '', 'has no guarded move on record'],
        ['In progress', '', 'has no guarded move on record'],
        ['In progress', 'Backlog', 'was moved outside the workflow'],
        ['Backlog', 'In progress', 'was moved outside the workflow'],
        ['Backlog', 'Ready', 'was moved outside the workflow'],
        ['In progress', 'Ready', 'was moved outside the workflow']
      ])('held in %s, last guarded in %j: is converted, records no move, and tells the drift', async (held, guarded, told) => {
        place(held, guarded)
        const res = await convert()
        expect([res.code, type(), at()]).toEqual([0, 'sf-spike', [held, guarded]])
        if (told === '') expect(res.stderr).toBe('')
        else expect(res.stderr).toContain(told)

        // It owes its decision as soon as the board or the record says In progress, and none before
        const owes = [held, guarded].includes('In progress')
        const left = await run(['update-status', id, 'Backlog'])
        expect([left.code, at()]).toEqual(owes ? [2, [held, guarded]] : [0, ['Backlog', 'Backlog']])
        if (owes) expect(left.stderr).toContain('leaves In progress only through it')

        const parked = await run(['decide', id, 'park', '--reason', 'Not now', '--from', await token()])
        expect([parked.code, at()]).toEqual([0, ['Backlog', 'Backlog']])
      })

      it.each([
        ['Backlog', 'AI testing'],
        ['In progress', 'In review'],
        ['In progress', 'Done']
      ])('dragged to %s after %s: is refused, and converted once the workflow takes it back', async (held, guarded) => {
        place(held, guarded)
        const before = issue()
        const res = await convert()
        expect([res.code, res.stderr]).toEqual([2, expect.stringContaining(`The last guarded status of PROJ-12 is '${guarded}'`)])
        expect(res.stderr).toContain(`update-status PROJ-12 "${held}"`)
        expectUntouched(before)

        const kept = await run(['update-status', id, held])
        expect([kept.code, kept.stderr]).toEqual([0, ''])
        expect([(await convert()).code, type(), at()]).toEqual([0, 'sf-spike', [held, held]])
      })

      it('in a status that is not mapped: is refused for that, not as a ticket off the board', async () => {
        place('', 'In progress')
        const before = issue()
        const res = await convert()
        expect([res.code, res.stderr]).toEqual([2, expect.stringContaining('holds a status the workflow does not map (10042)')])
        expect(res.stderr).not.toContain('add-to-project')
        expect(res.stderr).toContain('Take it to Backlog or In progress, then run this again: .claude/skills/sf-workflow/workflow-cli.sh update-status PROJ-12 <status>')
        expectUntouched(before)

        const taken = await run(['update-status', id, 'Backlog'])
        expect([taken.code, taken.stderr]).toEqual([0, ''])
        expect([(await convert()).code, type(), at()]).toEqual([0, 'sf-spike', ['Backlog', 'Backlog']])
      })

      it('moved on by the workflow between the two reads of its status: is refused for the later one', async () => {
        place('In progress', 'In progress')
        put('moves-to', 'AI testing')
        const before = issue()
        const res = await convert()
        expect([res.code, res.stderr]).toEqual([2, expect.stringContaining("PROJ-12 is in 'AI testing': only a ticket in Backlog or In progress")])
        expectUntouched(before)
      })

      it.each([
        ['srs:drafting', 'it drafts the SRS'],
        ['nature:bundled-pr', 'it is delivered on the pull request of its parent']
      ])('labelled %s and dragged back: is refused for its label, and never told to run it again', async (label, why) => {
        place('Backlog', 'AI testing')
        save({ ...issue(), labels: [{ name: label }] })
        const res = await convert()
        expect([res.code, res.stderr]).toEqual([2, expect.stringContaining(why)])
        expect(res.stderr).not.toContain('again')
      })

      it('is refused when it cannot be told whether the workflow put it there', async () => {
        place('Backlog', 'AI testing')
        put('unread', '')
        const before = issue()
        const res = await convert()
        expect([res.code, res.stderr]).toEqual([1, expect.stringContaining('nor whether the workflow put it there')])
        expect(res.stderr).toContain('the site did not answer')
        expectUntouched(before)
      })
    })
  } else {
    it('does not ask the GitHub board for a drift, which it does not know (#1578)', async () => {
      wrapBoard('[ "$1" != status ] || touch asked')
      expect([(await convert()).code, existsSync(path.join(dir, 'asked'))]).toEqual([0, false])
    })
  }

  it('refuses a project that declares no spike, and says how to add the type', async () => {
    const file = path.join(dir, '.saasfoundry.json')
    writeFileSync(file, readFileSync(file, 'utf8').replace('{"name":"sf-spike"},', ''))
    const res = await convert()
    expect([res.code, res.stderr.includes('does not declare sf-spike'), writes()]).toEqual([2, true, []])
  })

  it.each([
    ['no reason', []],
    ['an empty one', ['--reason', '']],
    ['one that says nothing', ['--reason', ' ... ']],
    ['two', ['--reason', 'a', '--reason-file', 'b']],
    ['one that is too long', ['--reason', 'a'.repeat(10_001)]],
    ['an unknown option', ['--reason', 'a', '--force', 'b']],
    ['a file that is not there', ['--reason-file', 'absent.md']]
  ])('takes no call with %s', async (_name, args) => {
    const res = await run(['spike', 'convert', id, ...args])
    expect([res.code, writes()]).toEqual([1, []])
  })
})
