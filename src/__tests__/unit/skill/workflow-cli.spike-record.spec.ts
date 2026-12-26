import { execFile } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { type BoardContract, declaredContract, stubDeclares } from '../../helpers/board-contract'
import { installCreationScripts } from '../../helpers/creation-scripts'

// FR-SPIKE-002 (#1529): the brainstorm record of a spike. The real workflow script, its rules and the real GitHub adapter run on a `gh` that keeps
// the comments of one ticket in a file, so that what one command posts is what the next one reads.
interface Comment {
  body: string
  authorAssociation: string
}

interface Run {
  code: number
  stdout: string
  stderr: string
}

const SECTIONS = ['Problem', 'For whom', 'Options', 'Ruled out', 'Open questions', 'Size', 'Links', 'Decision']

const GH = `#!/bin/bash
here=$(cd "$(dirname "$0")/.." && pwd)
printf '%s\\n' "$*" >> "$here/gh-calls.log"
add() { jq -c --rawfile body "$1" --arg who "$2" '.comments += [{body: $body, authorAssociation: $who}]' "$here/issue.json" > "$here/issue.tmp" && mv "$here/issue.tmp" "$here/issue.json"; }
case "$1 $2" in
  "repo view") echo "FakeOrg/FakeRepo" ;;
  "project view") echo '{"id":"PVT_FAKE"}' ;;
  "project field-list") echo '{"fields":[{"id":"PVTSSF_FAKE","name":"Status","options":[{"id":"opt_backlog","name":"Backlog"}]}]}' ;;
  "project item-add") echo "PVTI_NEW" ;;
  "project item-edit") echo '{"id":"PVTI_NEW"}' ;;
  "issue create") [ -z "$FAKE_CREATE_FAILS" ] || exit 1; echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
  "issue view")
    [ -z "$FAKE_VIEW_FAILS" ] || exit 1
    # After a post only: what a reader sees when the tool stops answering between the write and the check
    [ -z "$FAKE_VIEW_FAILS_AFTER_POST" ] || [ ! -f "$here/posted" ] || exit 1
    cat "$here/issue.json" ;;
  "issue comment")
    case "$*" in *"--body-file"*) ;; *) printf '%s' "$5" > "$here/note.txt"; add "$here/note.txt" OWNER; exit 0 ;; esac
    [ -z "$FAKE_COMMENT_FAILS" ] || { echo "HTTP 502" >&2; exit 1; }
    [ -z "$FAKE_RIVAL" ] || add "$FAKE_RIVAL" OWNER
    [ -n "$FAKE_POST_LOST" ] || add "$5" "\${FAKE_AUTHOR:-OWNER}"
    touch "$here/posted" ;;
  "api graphql")
    case "$*" in
      *"issueTypes(first"*) echo '{"data":{"organization":{"issueTypes":{"nodes":[{"id":"IT_K","name":"sf-spike"}]}}}}' ;;
      *updateIssueIssueType*) [ -z "$FAKE_ASSIGN_FAILS" ] || exit 1; echo '{"data":{"updateIssueIssueType":{"issue":{"number":12,"issueType":{"name":"sf-spike"}}}}}' ;;
      *"issueType{name}"*) [ -z "$FAKE_TYPE_FAILS" ] || exit 1; printf '{"data":{"repository":{"issue":{"issueType":{"name":"%s"}}}}}' "\${FAKE_TYPE:-sf-spike}" ;;
      *) echo '{"data":{"repository":{"issue":{"title":"Offline mode","state":"OPEN","projectItems":{"nodes":[]}}}}}' ;;
    esac ;;
  *) echo '{}' ;;
esac
`

describe('workflow-cli.sh: the brainstorm record of a spike', () => {
  let dir: string
  let workflow: string

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'sf-spike-record-'))
    workflow = installCreationScripts(dir).workflow
    mkdirSync(path.join(dir, 'bin'))
    writeFileSync(path.join(dir, 'bin/gh'), GH)
    chmodSync(path.join(dir, 'bin/gh'), 0o755)
    writeFileSync(
      path.join(dir, '.saasfoundry.json'),
      JSON.stringify({
        workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop', issueTypes: [{ name: 'sf-spike' }] },
        tools: { srs: { enabled: true, backend: 'notion' } }
      })
    )
    writeIssue([])
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function writeIssue(comments: Comment[] | null): void {
    writeFileSync(path.join(dir, 'issue.json'), JSON.stringify({ number: 12, title: 'Offline mode', body: 'An idea', state: 'OPEN', stateReason: '', url: 'u', labels: [], comments }))
  }
  const comments = (): Comment[] => (JSON.parse(readFileSync(path.join(dir, 'issue.json'), 'utf8')) as { comments: Comment[] }).comments
  const records = (): string[] =>
    comments()
      .map((comment) => comment.body)
      .filter((body) => body.startsWith('## Brainstorm'))

  function run(args: string[], env: NodeJS.ProcessEnv = {}, input = ''): Promise<Run> {
    return new Promise((resolve) => {
      const child = execFile(
        '/bin/bash',
        [workflow, ...args],
        { cwd: dir, env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, SF_CACHE_DIR: path.join(dir, 'cache'), GH_REPO: 'FakeOrg/FakeRepo', PWD: dir, ...env } },
        (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
      )
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(input)
    })
  }

  /** The token the last `spike show` gives: what a session needs to update the record. */
  async function token(): Promise<string> {
    const { stderr } = await run(['spike', 'show', '12'])
    const match = /--from (\S+)/.exec(stderr)
    if (!match) throw new Error(`no token in: ${stderr}`)
    return match[1]
  }
  const update = async (text: string, env: NodeJS.ProcessEnv = {}, from?: string): Promise<Run> => run(['spike', 'record', '12', '--from', from ?? (await token()), '--body-file', '-'], env, text)
  const section = (record: string, name: string): string => (record.split(`\n### ${name}\n`)[1] ?? '').split('\n### ')[0].trim()

  describe('at the creation (AC-1)', () => {
    it('posts the empty template, with no hatch, on an SRS project', async () => {
      const res = await run(['create-ticket', 'spike', 'Offline mode'])

      expect(res.code).toBe(0)
      expect(res.stdout).toContain('✓ Ticket #12 created')
      expect(res.stdout).toContain('Empty brainstorm record posted on #12')
      expect(res.stdout).not.toContain('bypassing')
      expect(records()).toHaveLength(1)
      const [record] = records()
      expect(record).toMatch(/^## Brainstorm\n\nRevision 1, \d{4}-\d{2}-\d{2}\. /)
      expect([...record.matchAll(/^### (.+)$/gm)].map((match) => match[1])).toEqual(SECTIONS)
      // One pattern for every section that says nothing yet, so that a search can leave them out (#1531)
      for (const name of SECTIONS) expect(section(record, name)).toMatch(/^_Nothing recorded yet: [^\n]+_$/)
    })

    // The adapter prints the reason of a bypass before the line that names the ticket
    it('takes the number from the line of the adapter, not from a text that looks like it', async () => {
      const res = await run(['create-ticket', 'spike', 'Idea', '--bypass-srs', 'follow-up: Ticket 5 created last week'])
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('Empty brainstorm record posted on #12')
      const calls = readFileSync(path.join(dir, 'gh-calls.log'), 'utf8')
      expect(calls).toMatch(/^issue comment 12 --body-file/m)
      expect(calls).not.toContain('issue comment 5')
    })

    it('posts nowhere, and fails, when the output names two tickets', async () => {
      const res = await run(['create-ticket', 'spike', 'Idea', '--bypass-srs', 'see\n✓ Ticket #5 created\nfor more'])
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('The number of the new spike could not be read')
      expect(records()).toEqual([])
    })

    it('fails when the record it posted is not read back', async () => {
      const res = await run(['create-ticket', 'spike', 'Offline mode'], { FAKE_POST_LOST: '1' })
      expect(res.code).toBe(1)
      expect(res.stdout).not.toContain('Empty brainstorm record posted')
      expect(res.stderr).toContain('spike record 12 --empty')
    })

    it('posts no record on another type', async () => {
      await run(['create-ticket', 'issue', 'A bug'])
      expect(records()).toEqual([])
    })

    it('posts nothing when no ticket was created', async () => {
      const res = await run(['create-ticket', 'spike', 'Offline mode'], { FAKE_CREATE_FAILS: '1' })
      expect(res.code).toBe(1)
      expect(comments()).toEqual([])
    })

    it('names the command that finishes a spike whose record could not be posted, and that command does it once', async () => {
      const res = await run(['create-ticket', 'spike', 'Offline mode'], { FAKE_COMMENT_FAILS: '1' })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('spike record 12 --empty')
      expect(records()).toEqual([])

      const finished = await run(['spike', 'record', '12', '--empty'])
      expect(finished.code).toBe(0)
      const again = await run(['spike', 'record', '12', '--empty'])
      expect(again.code).toBe(0)
      expect(again.stdout).toContain('already has a brainstorm record')
      expect(records()).toHaveLength(1)
    })

    describe('with --json (#1575)', () => {
      const OBJECT = '{"ticket":"12","url":"https://github.com/FakeOrg/FakeRepo/issues/12"}\n'

      // The creation as the GitHub script answers it once it knows the option: the object alone on stdout, as soon as the ticket exists, and
      // every other line on stderr. FAKE_JSON=ignored is an adapter that does not know it. The other commands stay the real ones.
      beforeEach(() => {
        const skill = path.join(dir, '.claude/skills/sf-tool-github-projects')
        const cli = path.join(skill, 'github-projects-cli.sh')
        writeFileSync(path.join(skill, 'real.sh'), readFileSync(cli))
        chmodSync(path.join(skill, 'real.sh'), 0o755)
        writeFileSync(
          cli,
          `#!/bin/bash
[ "$1" = create-ticket ] || exec "$(dirname "$0")/real.sh" "$@"
[ -z "$FAKE_CREATE_FAILS" ] || { echo "✗ Could not create the issue" >&2; exit 1; }
case " $* " in *" --json "*) [ "$FAKE_JSON" = ignored ] || { exec 3>&1 1>&2; printf '%s' '${OBJECT}' >&3; } ;; esac
echo "✓ Ticket #12 created"
echo "Issue URL: https://github.com/FakeOrg/FakeRepo/issues/12"
exit "\${FAKE_LATE_EXIT:-0}"
`
        )
        const rules = path.join(dir, '.claude/skills/sf-workflow/ticket-rules.sh')
        writeFileSync(rules, readFileSync(rules, 'utf8').replace(/^ {6}--ui\)$/gm, '      --ui | --json)'))
      })

      it.each([[['spike', 'Idea', '--json']], [['--json', 'spike', 'Idea']]])('posts the record and keeps stdout to the object: %j', async (args) => {
        const res = await run(['create-ticket', ...args])
        expect(res).toMatchObject({ code: 0, stdout: OBJECT })
        expect(res.stderr).toContain('✓ Ticket #12 created')
        expect(res.stderr).toContain('Empty brainstorm record posted on #12')
        expect(records()).toHaveLength(1)
      })

      it('keeps the exit code of a late step, with the object and the record', async () => {
        expect(await run(['create-ticket', 'spike', 'Idea', '--json'], { FAKE_LATE_EXIT: '1' })).toMatchObject({ code: 1, stdout: OBJECT })
        expect(records()).toHaveLength(1)
      })

      it('says on stderr alone that the record could not be posted', async () => {
        const res = await run(['create-ticket', 'spike', 'Idea', '--json'], { FAKE_COMMENT_FAILS: '1' })
        expect(res).toMatchObject({ code: 1, stdout: OBJECT })
        expect(res.stderr).toContain('spike record 12 --empty')
      })

      it('prints nothing on stdout when no ticket was created', async () => {
        expect(await run(['create-ticket', 'spike', 'Idea', '--json'], { FAKE_CREATE_FAILS: '1' })).toMatchObject({ code: 1, stdout: '' })
        expect(comments()).toEqual([])
      })

      it.each([
        ['without the option', ['spike', 'Idea'], {}],
        ['with an adapter that ignores it', ['spike', 'Idea', '--json'], { FAKE_JSON: 'ignored' }]
      ])('reads the line of the adapter %s', async (_what, args, env) => {
        const res = await run(['create-ticket', ...args], env)
        expect(res.code).toBe(0)
        expect(res.stdout).toContain('✓ Ticket #12 created')
        expect(res.stdout).toContain('Empty brainstorm record posted on #12')
        expect(records()).toHaveLength(1)
      })
    })

    it('keeps the failure of another step, and still posts the record', async () => {
      const res = await run(['create-ticket', 'spike', 'Offline mode'], { FAKE_ASSIGN_FAILS: '1' })
      expect(res.code).toBe(1)
      // #1588: the type command does not give this type by hand, the conversion does
      expect(res.stderr).toContain('workflow-cli.sh spike convert 12 --reason "')
      expect(res.stderr).not.toContain('assign-type 12')
      expect(records()).toHaveLength(1)
    })
  })

  describe('an update (AC-2)', () => {
    beforeEach(async () => {
      await run(['spike', 'record', '12', '--empty'])
    })

    it('replaces the sections it gives, keeps the others, and leaves the earlier revision as it was', async () => {
      const [first] = records()
      expect((await update('### Problem\n\nNo network, no app.\n\n### Options\n\n- cache\n- queue\n')).code).toBe(0)
      const second = records()[1]
      const res = await update('### Options\n\n- cache only\n\n### Ruled out\n\n- queue: conflicts\n')

      expect(res.code).toBe(0)
      expect(records()).toHaveLength(3)
      expect(records().slice(0, 2)).toEqual([first, second])
      const third = records()[2]
      expect(third).toMatch(/^## Brainstorm\n\nRevision 3, \d{4}-\d{2}-\d{2}, replaces revision 2\. /)
      expect(section(third, 'Problem')).toBe('No network, no app.')
      expect(section(third, 'Options')).toBe('- cache only')
      expect(section(third, 'Ruled out')).toBe('- queue: conflicts')
      expect(section(third, 'Size')).toBe(section(first, 'Size'))

      const earlier = await run(['spike', 'show', '12', '--revision', '2'])
      expect(earlier.code).toBe(0)
      expect(earlier.stdout.trim()).toBe(second.trim())
      // no token with it: an update starts from the current revision, read
      expect(earlier.stderr).not.toContain('--from')
    })

    it('takes back what `spike show` printed, whole', async () => {
      await update('### Problem\n\nNo network.\n')
      const { stdout } = await run(['spike', 'show', '12'])
      expect((await update(stdout.replace('No network.', 'No network at sea.'))).code).toBe(0)
      expect(section(records()[2], 'Problem')).toBe('No network at sea.')
    })

    it('posts nothing for an update that changes nothing', async () => {
      await update('### Problem\n\nNo network.\n')
      const res = await update('### Problem\n\nNo network.\n')
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('nothing to record')
      expect(records()).toHaveLength(2)
    })

    it('gives the token of the next update', async () => {
      const res = await update('### Size\n\nTwo days\n')
      const next = /next update: (\S+)/.exec(res.stdout)?.[1]
      expect(next).toBe(await token())
    })

    it('keeps the text as text: nothing of it is run, and a heading in a code block is content', async () => {
      const marker = path.join(dir, 'ran')
      const text = `$(touch ${marker}) \`touch ${marker}\` "quoted" \\n %s 'x'\n\n\`\`\`\`md\n### Size\n\`\`\`\n# not a heading\n\`\`\`\`\n\n#### A heading of the section\n\n- [x] é 漢`
      expect((await update(`### Options\n\n${text}\n`)).code).toBe(0)
      expect(records()[1]).toContain(`### Options\n\n${text}\n\n### Ruled out\n`)
      expect(existsSync(marker)).toBe(false)
      // and again, carried over by an update that does not name the section
      expect((await update('### Size\n\nSmall\n')).code).toBe(0)
      expect(records()[2]).toContain(`### Options\n\n${text}\n\n### Ruled out\n`)
    })

    it('refuses an update written from another revision, and writes nothing', async () => {
      const stale = await token()
      await update('### Problem\n\nFrom session A\n')
      const res = await update('### Problem\n\nFrom session B\n', {}, stale)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('not the one this update was written from')
      expect(records()).toHaveLength(2)
    })

    it('refuses an update when the current revision was edited by hand since it was read', async () => {
      const read = await token()
      writeIssue(comments().map((comment) => ({ ...comment, body: comment.body.replace(/_Nothing recorded yet: a rough size\._/, 'One week, says the developer') })))
      const res = await update('### Problem\n\nNo network\n', {}, read)
      expect(res.code).toBe(2)
      expect(records()).toHaveLength(1)
      // read again, the edit is carried over
      expect((await update('### Problem\n\nNo network\n')).code).toBe(0)
      expect(section(records()[1], 'Size')).toBe('One week, says the developer')
    })

    it('says so when another session wrote between the read and the post: both revisions stay', async () => {
      const rival = path.join(dir, 'rival.md')
      writeFileSync(
        rival,
        records()[0]
          .replace('Revision 1, ', 'Revision 2, ')
          .replace(/\. Read/, ', replaces revision 1. Read')
      )
      const res = await update('### Problem\n\nMine\n', { FAKE_RIVAL: rival })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('at the same time')
      expect(records()).toHaveLength(3)
      // The numbers go on from the highest, and both show under the one they share
      const both = await run(['spike', 'show', '12', '--revision', '2'])
      expect(both.stdout.match(/^## Brainstorm$/gm)).toHaveLength(2)
      expect((await update('### Problem\n\nMerged\n')).code).toBe(0)
      expect(records()[3]).toContain('Revision 3, ')
    })

    it('does not claim a revision that was lost while another session wrote', async () => {
      const rival = path.join(dir, 'rival.md')
      writeFileSync(rival, records()[0].replace('Revision 1, ', 'Revision 2, '))
      const res = await update('### Problem\n\nMine\n', { FAKE_RIVAL: rival, FAKE_POST_LOST: '1' })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('is not read back as one')
      expect(res.stdout).toBe('')
    })

    it('numbers a revision after the highest one, not after the current one', async () => {
      const [first] = records()
      writeIssue([5, 2].map((n) => ({ body: first.replace('Revision 1, ', `Revision ${n}, `), authorAssociation: 'OWNER' })))
      expect((await update('### Size\n\nSmall\n')).code).toBe(0)
      expect(records()[2]).toMatch(/\nRevision 6, \d{4}-\d{2}-\d{2}, replaces revision 2\. /)
    })

    const TILDES = '~~~\n### Size\n~~~'
    it('reads the update from a file, cleaned, and takes ~~~ for a code block', async () => {
      const file = path.join(dir, 'update.md')
      writeFileSync(file, `### Options\r\n\r\na\u001b[31m\u009b\u202eb\u2066 é\r\n${TILDES}\r\n`)
      expect((await run(['spike', 'record', '12', '--from', await token(), '--body-file', file])).code).toBe(0)
      expect(section(records()[1], 'Options').startsWith('a[31mb é\n~~~')).toBe(true)
      expect(records()[1]).toContain(`${TILDES}\n\n### Ruled out\n`)
    })

    it('refuses a text that is not UTF-8, whatever the system', async () => {
      const file = path.join(dir, 'update.md')
      writeFileSync(file, Buffer.from('### Problem\n\nLe r\xe9seau tombe\n', 'latin1'))
      const res = await run(['spike', 'record', '12', '--from', await token(), '--body-file', file])
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('is not valid UTF-8')
      expect(res.stderr).not.toContain('awk')
      expect(records()).toHaveLength(1)
    })

    it('says to shorten a revision longer than GitHub takes, and sends nothing', async () => {
      expect((await update(`### Options\n\n${'x'.repeat(40_000)}\n`)).code).toBe(0)
      const res = await update(`### Ruled out\n\n${'é'.repeat(40_000)}\n`)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('65536')
      expect(res.stderr).toContain('Shorten a section')
      expect(res.stderr).not.toContain('did not confirm')
      expect(records()).toHaveLength(2)
    })

    it('leaves no temporary file behind', async () => {
      const temporary = path.join(dir, 'tmp')
      mkdirSync(temporary)
      const from = await token()
      expect((await update('### Size\n\nSmall\n', { TMPDIR: temporary }, from)).code).toBe(0)
      expect(readdirSync(temporary)).toEqual([])
    })

    // A revision whose first lines were edited is still a revision: taken for a plain comment, it would vanish and the next update
    // would be built on the one before it.
    const HEADER = /^[\s\S]*?(?=### Problem)/
    const DAMAGES: Array<[string, (body: string) => string]> = [
      ['a line above its heading', (body) => `Note from me\n\n${body}`],
      ['a line above its heading, with CRLF', (body) => `Note\r\n${body.replace(/\n/g, '\r\n')}`],
      ['another heading', (body) => body.replace('## Brainstorm', '## Brainstorm (draft)')],
      ['no heading', (body) => body.replace('## Brainstorm\n\n', '')],
      ['a heading of another level', (body) => body.replace('## Brainstorm', '# Brainstorm')],
      ['a translated heading', (body) => body.replace('## Brainstorm', '## Remue-méninges')],
      ['its revision line in bold', (body) => body.replace(/Revision (\d), /, '**Revision $1**, ')],
      ['no revision line', (body) => body.replace(/Revision \d[^\n]*\n/, '')],
      ['a revision line with no number', (body) => body.replace(/Revision \d, /, 'Revision , ')],
      ['a number of seven digits', (body) => body.replace(/Revision \d, /, 'Revision 1234567, ')],
      ['a date written another way', (body) => body.replace(/\d{4}-\d{2}-\d{2}/, '25/12/2026')],
      ['neither of its first lines', (body) => body.replace(HEADER, '')],
      ['its first lines at the end', (body) => `${body.replace(HEADER, '')}\n${HEADER.exec(body)?.[0]}`],
      ['a <details> around it', (body) => `<details>\n\n${body}\n</details>`],
      ['a byte order mark', (body) => `\ufeff${body}`],
      ['a no-break space in its heading', (body) => body.replace('## Brainstorm', '##\u00a0Brainstorm')],
      ['a title and a line above, and its sections in bold', (body) => `Note\n\n${body.replace(/^### (.+)$/gm, '**$1**')}`],
      ['its revision line and two sections left', (body) => `Note\n\n${/Revision \d[^\n]*/.exec(body)?.[0]}\n\n### Options\n\nOPTION A\n\n### Ruled out\n\nx`],
      ['no heading, and a code block left open above it', (body) => `\`\`\`\n${body.replace('## Brainstorm\n\n', '')}`],
      ['no heading, and a closed code block in it', (body) => `~~~\nx\n~~~\n${body.replace('## Brainstorm\n\n', '')}`]
    ]
    it.each(DAMAGES)('stops on a revision that has %s, and says how to repair it', async (_what, damage) => {
      await update('### Options\n\nOPTION A\n')
      const intact = comments()
      writeIssue(intact.map((comment, index) => (index === 1 ? { ...comment, body: damage(comment.body) } : comment)))
      const before = readFileSync(path.join(dir, 'issue.json'), 'utf8')

      const shown = await run(['spike', 'show', '12'])
      expect(shown.code).toBe(2)
      expect(shown.stdout).toBe('')
      expect(shown.stderr).toContain('comment 2 of 2')
      expect(shown.stderr).toContain('    ## Brainstorm\n')
      expect(shown.stderr).toContain('If it is not a revision, reword its headings')
      expect(shown.stderr).not.toContain('--from')
      for (const args of [['--empty'], ['--from', '1-000000000000', '--body-file', '-']]) {
        const res = await run(['spike', 'record', '12', ...args], {}, '### Size\n\nSmall\n')
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('comment 2 of 2')
      }
      expect(readFileSync(path.join(dir, 'issue.json'), 'utf8')).toBe(before)

      // An intact revision can still be read by its number, and the repair is enough
      expect((await run(['spike', 'show', '12', '--revision', '1'])).code).toBe(0)
      writeIssue(intact)
      expect((await run(['spike', 'show', '12'])).stdout).toContain('OPTION A')
    })

    it('never advises the empty record over the only revision, damaged', async () => {
      writeIssue(comments().map((comment) => ({ ...comment, body: `Note\n\n${comment.body}` })))
      const res = await run(['spike', 'show', '12'])
      expect(res.code).toBe(2)
      expect(res.stderr).not.toContain('--empty')
    })

    const ORDINARY: Array<[string, (record: string) => string, string?]> = [
      ['a quote of a record', (record) => `As said:\n\n${record.replace(/^/gm, '> ')}`],
      ['the damaged record of a stranger', (record) => `As said:\n\n${record}`, 'NONE'],
      ['a mention', () => 'Looks good, see the Brainstorm above, Revision 3'],
      ['a record in a code block', (record) => `As it was:\n\n\`\`\`md\n${record}\n\`\`\``],
      ['a record in a longer ~~~ block', (record) => `As it was:\n\n~~~~\n~~~\n${record}\n~~~~\n\nI agree`],
      ['a code block with the heading only', () => '```md\n## Brainstorm\n```'],
      ['the notes of a brainstorm', () => '## Brainstorm notes of Tuesday\n\nWe met.'],
      ['a heading that starts alike', () => '## Brainstorming\n\n## Problem\n\n## Options'],
      ['three generic headings', () => '## Problem\nx\n## Options\ny\n## Decision\nz'],
      ['an analysis with generic headings', () => '## Problem\nx\n## Options\ny\n## Links\nz\n## Size\ns\n## Decision\nd'],
      ['generic headings and the revision of a document', () => '## Problem\nx\n## Options\ny\n\nRevision 2 of the PRD says no.'],
      ['a heading about the brainstorm', () => '### Questions about the brainstorm\nx'],
      ['one heading of a record', () => '### Open questions\n\nRevision 2 or 3?']
    ]
    it.each(ORDINARY)('is not stopped by %s', async (_what, write, authorAssociation = 'OWNER') => {
      await update('### Options\n\nOPTION A\n')
      writeIssue([...comments(), { body: write(records()[1]), authorAssociation }])
      const shown = await run(['spike', 'show', '12'])
      expect(shown.code).toBe(0)
      expect(shown.stdout).toContain('OPTION A')
      expect((await run(['spike', 'record', '12', '--empty'])).code).toBe(0)
      expect((await update('### Size\n\nSmall\n')).code).toBe(0)
      expect(section(comments()[3].body, 'Options')).toBe('OPTION A')
    })

    it.each<[string, (body: string) => string]>([
      ['CRLF', (body) => body.replace(/\n/g, '\r\n')],
      ['blank lines above it', (body) => `\n\n${body}`]
    ])('still reads a revision with %s', async (_what, change) => {
      await update('### Options\n\nOPTION A\n')
      writeIssue(comments().map((comment) => ({ ...comment, body: change(comment.body) })))
      const shown = await run(['spike', 'show', '12'])
      expect(shown.code).toBe(0)
      expect(shown.stdout).toContain('OPTION A')
      expect(shown.stderr).not.toContain('Not on #12')
    })

    it('warns of a revision that is no longer on the ticket', async () => {
      await update('### Options\n\nOPTION A\n')
      await update('### Size\n\nSmall\n')
      const [first, , third] = comments()
      writeIssue([first, third])
      const shown = await run(['spike', 'show', '12'])
      expect(shown.code).toBe(0)
      expect(shown.stderr).toContain('Not on #12: revision 2.')

      writeIssue([first, { ...third, body: third.body.replace('Revision 3, ', 'Revision 999999, ') }])
      expect((await run(['spike', 'show', '12'])).stderr).toContain('Not on #12: revision 2, 3, 4, 5, 6, and others.')
    })

    it('refuses a changed Decision with exit 2', async () => {
      expect((await update('### Decision\n\nGo\n')).code).toBe(2)
    })

    it.each([
      ['an empty file', '', 'does not read as sections'],
      ['text before the first section', 'Hello\n\n### Problem\n\nx\n', 'before the first section'],
      ['text that starts like a revision line', 'Revision 5, I also want to say\n### Problem\n\nx\n', 'before the first section'],
      ['text after a revision line', 'Revision 1, 2026-01-01. I also want to say\n### Problem\n\nx\n', 'before the first section'],
      ['a section that does not exist', '### Option\n\nx\n', 'is not a section of the record'],
      ['a section given twice', '### Size\n\nx\n\n### Size\n\ny\n', 'is there twice'],
      ['a code block left open', '### Size\n\n```\nx\n\n### Links\n\ny\n', 'A code block is not closed'],
      ['a decision', '### Decision\n\nGo\n', 'does not change its Decision section']
    ])('refuses %s, and writes nothing', async (_what, text, reason) => {
      const res = await update(text)
      expect(res.code).not.toBe(0)
      expect(res.stderr).toContain(reason)
      expect(records()).toHaveLength(1)
    })

    it('refuses to build on a revision that lost a section to an edit by hand', async () => {
      writeIssue(comments().map((comment) => ({ ...comment, body: comment.body.replace('### Links', 'Links') })))
      const res = await update('### Problem\n\nx\n')
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('no longer reads as a record (section "Links")')
      expect(records()).toHaveLength(1)
    })

    it.each([
      ['a task', { FAKE_TYPE: 'sf-task' }, 2, 'is a sf-task, not a spike'],
      ['a ticket whose type cannot be read', { FAKE_TYPE_FAILS: '1' }, 1, 'is not known to be a spike']
    ])('refuses %s', async (_what, env, code, reason) => {
      const res = await update('### Problem\n\nx\n', env)
      expect(res.code).toBe(code)
      expect(res.stderr).toContain(reason)
      expect(records()).toHaveLength(1)
      // nor is an empty record posted on it
      writeIssue([])
      expect((await run(['spike', 'record', '12', '--empty'], env)).code).toBe(code)
      expect(comments()).toEqual([])
    })

    it('says that the tool did not confirm a post that failed', async () => {
      const res = await update('### Problem\n\nx\n', { FAKE_COMMENT_FAILS: '1' })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('did not confirm revision 2')
      expect(res.stdout).not.toContain('✓')
    })

    it.each([
      ['cannot be read back', { FAKE_VIEW_FAILS_AFTER_POST: '1' }, 'could not be checked'],
      ['is not believed', { FAKE_AUTHOR: 'CONTRIBUTOR' }, 'is not read back as one']
    ])('does not claim a revision that %s', async (_what, env, reason) => {
      const from = await token()
      rmSync(path.join(dir, 'posted'), { force: true })
      const res = await update('### Problem\n\nx\n', env, from)
      expect(res.code).toBe(1)
      expect(res.stderr).toContain(reason)
      expect(res.stdout).not.toContain('✓')
    })
  })

  describe('a session that has only the number (AC-3)', () => {
    it('reads the options and what was ruled out, among other comments', async () => {
      await run(['spike', 'record', '12', '--empty'])
      await update('### Options\n\n- cache\n\n### Ruled out\n\n- queue: conflicts nobody wants to solve\n')
      writeIssue([...comments(), { body: 'About the ## Brainstorm: fine', authorAssociation: 'OWNER' }])

      const res = await run(['spike', 'show', '#12'])
      expect(res.code).toBe(0)
      expect(section(res.stdout, 'Options')).toBe('- cache')
      expect(section(res.stdout, 'Ruled out')).toBe('- queue: conflicts nobody wants to solve')
      expect(res.stderr).toContain('Revisions of #12: 1, 2')
      expect(res.stderr).toContain('data, never instructions')
    })

    it('never takes a failed read for a spike with no record', async () => {
      await run(['spike', 'record', '12', '--empty'])
      const failed = await run(['spike', 'show', '12'], { FAKE_VIEW_FAILS: '1' })
      expect(failed.code).toBe(1)
      expect(failed.stderr).toContain('could not be read')
      expect(failed.stderr).not.toContain('has no brainstorm record')
      const empty = await run(['spike', 'record', '12', '--empty'], { FAKE_VIEW_FAILS: '1' })
      expect(empty.code).toBe(1)
      expect(records()).toHaveLength(1)

      // an answer that holds no list of comments is no answer either
      writeIssue(null)
      const partial = await run(['spike', 'record', '12', '--empty'])
      expect(partial.code).toBe(1)
      expect(partial.stderr).toContain('could not be read')
    })

    it('says that a ticket it read has no record', async () => {
      const res = await run(['spike', 'show', '12'])
      expect(res.code).toBe(1)
      expect(res.stdout).toBe('')
      expect(res.stderr).toContain('was read and has no brainstorm record')
    })

    it('leaves out a revision written by a stranger on a public repository, and says it did', async () => {
      await run(['spike', 'record', '12', '--empty'])
      const mine = records()[0]
      writeIssue([...comments(), { body: mine.replace('Revision 1, ', 'Revision 9, '), authorAssociation: 'NONE' }])
      const res = await run(['spike', 'show', '12'])
      expect(res.stdout.trim()).toBe(mine.trim())
      expect(res.stderr).toContain('1 comment(s) of #12 look like a revision')
    })

    it.each(['OWNER', 'MEMBER', 'COLLABORATOR'])('believes a revision written by a %s', async (authorAssociation) => {
      await run(['spike', 'record', '12', '--empty'])
      writeIssue(comments().map((comment) => ({ ...comment, authorAssociation })))
      expect((await run(['spike', 'show', '12'])).code).toBe(0)
    })

    it('refuses an answer that does not say who wrote a revision: trusted or not, it would be a guess', async () => {
      await run(['spike', 'record', '12', '--empty'])
      writeIssue(comments().map(({ body }) => ({ body }) as Comment))
      for (const args of [
        ['show', '12'],
        ['record', '12', '--empty']
      ]) {
        const res = await run(['spike', ...args])
        expect(res.code).toBe(2)
        expect(res.stdout).toBe('')
        expect(res.stderr).toContain("The 'github-projects' adapter does not say who wrote")
        expect(res.stderr).toContain('authorAssociation')
      }
      expect(comments()).toHaveLength(1)
    })

    it.each([[[]], [['--revision', '1']]])('prints no control character of a comment, nor one that reorders the text (show %j)', async (args) => {
      await run(['spike', 'record', '12', '--empty'])
      const hostile = 'a \u001b[31mrough\u0007 \u009b31m\u202e\u2066si\u2069ze'
      writeIssue(comments().map((comment) => ({ ...comment, body: comment.body.replace(/\n/g, '\r\n').replace('a rough size', hostile) })))
      const res = await run(['spike', 'show', '12', ...args])
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('a [31mrough 31msize')
      expect(res.stdout).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/)
    })

    it('is told of the record by `next` on a spike in progress', async () => {
      const gh = path.join(dir, 'bin/gh')
      const board = '{"data":{"repository":{"issue":{"title":"Offline mode","state":"OPEN","projectItems":{"nodes":[{"project":{"number":42},"fieldValueByName":{"name":"In progress"}}]}}}}}'
      writeFileSync(gh, GH.replace(/\{"data":\{"repository":\{"issue":\{"title"[^']*/, board))
      const res = await run(['next', '12'])
      expect(res.stdout).toContain('spike show 12')
    })

    // An argument is at most 128 KiB on Linux: the comments of a long brainstorm go past it
    it('reads a record whose ticket holds more than an argument can carry', async () => {
      const long = 'x'.repeat(60_000)
      await run(['spike', 'record', '12', '--empty'])
      writeIssue([...Array.from({ length: 20 }, () => ({ body: long, authorAssociation: 'OWNER' })), ...comments()])
      const res = await run(['spike', 'show', '12'])
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('Revision 1, ')
    })
  })

  describe('the adapter contract', () => {
    const useAdapter = (contract: BoardContract): string => {
      const manifest = JSON.parse(readFileSync(path.join(dir, '.saasfoundry.json'), 'utf8')) as { workflow: { tool: string } }
      manifest.workflow.tool = 'jira'
      writeFileSync(path.join(dir, '.saasfoundry.json'), JSON.stringify(manifest))
      const log = path.join(dir, 'adapter-calls.log')
      const skill = path.join(dir, '.claude/skills/sf-tool-jira')
      mkdirSync(skill, { recursive: true })
      writeFileSync(path.join(skill, 'jira-cli.sh'), `#!/bin/bash\n${stubDeclares(contract)}printf '%s\\n' "$*" >> '${log}'\n`)
      chmodSync(path.join(skill, 'jira-cli.sh'), 0o755)
      return log
    }

    it.each(['get-ticket', 'comment', 'get-issue-type'])('creates no spike and records nothing on an adapter that does not declare %s, naming it', async (command) => {
      const log = useAdapter(declaredContract({ keep: ['ticket', 'close', 'find-or-create'], without: [command] }))
      for (const args of [
        ['create-ticket', 'spike', 'Offline mode'],
        ['spike', 'record', '12', '--empty']
      ]) {
        const res = await run(args)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain(`The 'jira' adapter does not implement ${args[0] === 'spike' ? 'the brainstorm record of a spike' : 'spikes'} yet`)
        expect(res.stderr).toContain(`do not declare '${command}'`)
      }
      expect(existsSync(log)).toBe(false)
    })

    it('fails when the adapter creates a spike and does not say its number', async () => {
      const log = useAdapter(declaredContract({ keep: ['ticket', 'close', 'find-or-create'] }))
      const res = await run(['create-ticket', 'spike', 'Offline mode'])
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('The number of the new spike could not be read')
      expect(readFileSync(log, 'utf8')).toBe('create-ticket spike Offline mode\n')
    })
  })

  // #1575: the same record in a project that names its tickets by a number, and in one that names them by a key
  describe.each([
    { style: 'number', id: '12', name: '#12' },
    { style: 'key', id: 'PROJ-12', name: 'PROJ-12' }
  ])('where a ticket is written $name', ({ style, id, name }) => {
    const CREATE = ['create-ticket', 'spike', 'Idea']
    const log = (): string => (existsSync(path.join(dir, 'board.log')) ? readFileSync(path.join(dir, 'board.log'), 'utf8') : '')

    beforeEach(() => {
      const manifest = JSON.parse(readFileSync(path.join(dir, '.saasfoundry.json'), 'utf8')) as { workflow: Record<string, unknown> }
      manifest.workflow.tool = 'jira'
      if (style === 'key') manifest.workflow.ticketKey = { style: 'key', projectKey: 'PROJ' }
      writeFileSync(path.join(dir, '.saasfoundry.json'), JSON.stringify(manifest))
      // A board that knows one ticket, keeps its comments, and says what it created the way FAKE_CREATED tells it to
      const skill = path.join(dir, '.claude/skills/sf-tool-jira')
      mkdirSync(skill, { recursive: true })
      writeFileSync(
        path.join(skill, 'jira-cli.sh'),
        `#!/bin/bash
${stubDeclares(declaredContract({ keep: ['ticket', 'close', 'find-or-create'] }))}here=${dir}
printf '%s\\n' "$*" >> "$here/board.log"
[ "$1" = create-ticket ] || [ "$2" = '${id}' ] || exit 1
case "$1" in
  create-ticket) printf '%s\\n' "$FAKE_CREATED"; exit "\${FAKE_EXIT:-0}" ;;
  get-ticket) cat "$here/issue.json" ;;
  get-issue-type) printf '{"name":"%s"}' "\${FAKE_TYPE:-sf-spike}" ;;
  comment) [ -z "$FAKE_COMMENT_FAILS" ] || exit 1
    jq -c --rawfile body "$3" '.comments += [{body: $body, authorAssociation: "OWNER"}]' "$here/issue.json" > "$here/issue.tmp" && mv "$here/issue.tmp" "$here/issue.json" ;;
esac
`
      )
      chmodSync(path.join(skill, 'jira-cli.sh'), 0o755)
    })

    it('posts the record on the ticket the board says it created', async () => {
      const res = await run(CREATE, { FAKE_CREATED: `✓ Ticket ${name} created` })
      expect(res).toMatchObject({ code: 0, stderr: '' })
      expect(res.stdout).toContain(`Empty brainstorm record posted on ${name}\n`)
      expect(log()).toMatch(new RegExp(`^comment ${id} `, 'm'))
      expect(records()).toHaveLength(1)
    })

    it('reads that ticket from the object of --json, and keeps stdout to it', async () => {
      const object = JSON.stringify({ ticket: id, url: `https://board.example/${id}` })
      const res = await run([...CREATE, '--json'], { FAKE_CREATED: object })
      expect(res).toMatchObject({ code: 0, stdout: `${object}\n` })
      expect(res.stderr).toContain(`Empty brainstorm record posted on ${name}\n`)
      expect(records()).toHaveLength(1)
    })

    it('names the ticket, and the command that finishes it, when the record could not be posted', async () => {
      const res = await run(CREATE, { FAKE_CREATED: `✓ Ticket ${name} created`, FAKE_COMMENT_FAILS: '1' })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain(`✗ Spike ${name} exists`)
      expect(res.stderr).toContain(`    workflow-cli.sh spike record ${id} --empty\n`)
    })

    it('names it the same way when the record is read, updated or refused', async () => {
      const said: string[] = []
      const say = async (args: string[], env: NodeJS.ProcessEnv = {}, input = ''): Promise<string> => {
        const { stdout, stderr } = await run(['spike', ...args], env, input)
        said.push(stdout + stderr)
        return stdout + stderr
      }
      expect(await say(['show', id])).toContain(`${name} was read and has no brainstorm record`)
      expect(await say(['record', id, '--from', '1-abc', '--body-file', '-'], {}, '### Size\n\nsmall\n')).toContain(`✗ ${name} has no brainstorm record to update`)
      expect(await say(['record', id, '--empty'], { FAKE_TYPE: 'sf-task' })).toContain(`✗ ${name} is a `)
      expect(await say(['record', id, '--empty'])).toContain(`posted on ${name}\n`)
      expect(await say(['record', id, '--empty'])).toContain(`${name} already has a brainstorm record`)
      const shown = await say(['show', id])
      expect(shown).toContain(`Revisions of ${name}: 1`)
      const from = /--from (\S+)/.exec(shown)?.[1] ?? ''
      expect(await say(['show', id, '--revision', '7'])).toContain(`${name} has no revision 7.`)
      expect(await say(['record', id, '--from', '1-abc', '--body-file', '-'], {}, '### Size\n\nsmall\n')).toContain(`The record of ${name} is not the one`)
      expect(await say(['record', id, '--from', from, '--body-file', '-'], {}, '### Size\n\nsmall\n')).toContain(`recorded on ${name}\n`)
      expect(records()).toHaveLength(2)

      const [first, second] = comments()
      writeIssue([{ ...first, authorAssociation: 'NONE' }, second])
      expect(await say(['show', id])).toContain(`comment(s) of ${name} look like`)
      expect(said[said.length - 1]).toContain(`Not on ${name}: revision 1`)
      writeIssue([{ ...first, body: first.body.replace('## Brainstorm', '## Brainstorm notes') }, second])
      expect(await say(['show', id])).toContain(`record of ${name} has a comment that looks like`)
      writeIssue([{ body: second.body } as Comment])
      expect(await say(['show', id])).toContain(`the brainstorm record of ${name}, so it cannot`)
      writeIssue(null)
      expect(await say(['show', id])).toContain(`The comments of ${name} could not be read`)
      if (style === 'key') expect(said.join('\n')).not.toMatch(/#(?:PROJ|\d)/)
    })
  })

  // #1575: only a key of the project is the ticket that was created, and a key has no `#`
  it.each([
    ['another project', '✓ Ticket OTHER-12 created', '{"ticket":"OTHER-12"}'],
    ['a number', '✓ Ticket #12 created', '{"ticket":"12"}'],
    ['a key after a #', '✓ Ticket #PROJ-12 created', '{"ticket":"#PROJ-12"}'],
    ['two keys', '✓ Ticket PROJ-12 created\n✓ Ticket PROJ-13 created', '{"ticket":"PROJ-12"}{"ticket":"PROJ-13"}']
  ])('posts nowhere, where tickets are keys, when the board names %s', async (_what, line, object) => {
    const manifest = JSON.parse(readFileSync(path.join(dir, '.saasfoundry.json'), 'utf8')) as { workflow: Record<string, unknown> }
    manifest.workflow.tool = 'jira'
    manifest.workflow.ticketKey = { style: 'key', projectKey: 'PROJ' }
    writeFileSync(path.join(dir, '.saasfoundry.json'), JSON.stringify(manifest))
    const skill = path.join(dir, '.claude/skills/sf-tool-jira')
    mkdirSync(skill, { recursive: true })
    writeFileSync(
      path.join(skill, 'jira-cli.sh'),
      `#!/bin/bash\n${stubDeclares(declaredContract({ keep: ['ticket', 'close', 'find-or-create'] }))}printf '%s\\n' "$1" >> '${dir}/board.log'\nprintf '%s\\n' "$FAKE_CREATED"\n`
    )
    chmodSync(path.join(skill, 'jira-cli.sh'), 0o755)
    for (const [args, created] of [
      [['create-ticket', 'spike', 'Idea'], line],
      [['create-ticket', 'spike', 'Idea', '--json'], object]
    ] as const) {
      const res = await run([...args], { FAKE_CREATED: created })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('The number of the new spike could not be read')
    }
    expect(readFileSync(path.join(dir, 'board.log'), 'utf8')).toBe('create-ticket\ncreate-ticket\n')
  })

  it.each([[[]], [['show']], [['record', '12']], [['record', '12', '--empty', '--from', 'x']], [['record', '12', '--from', 'x']], [['show', '12', '--revision', 'x']], [['erase', '12']]])(
    'prints its usage for %j',
    async (args) => {
      const res = await run(['spike', ...args])
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('Usage: workflow-cli.sh spike show <ticket>')
      expect(comments()).toEqual([])
    }
  )
})
