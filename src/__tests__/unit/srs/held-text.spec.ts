import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { heldStoryBody, heldTextOf } from '../../../srs/held-text'
import { appendStoryMarker, type FreshStory, hashOf, markerOf, parseStoryBody } from '../../../srs/story-body'

/** #1579: the hashes of a Story are the ones of the text its tool gives back. The adapter is a double in a folder of its own. */
const FRESH: FreshStory = {
  frId: 'FR-PROJ-001',
  title: 'FR-PROJ-001: Create',
  sections: [
    { key: 'objective', heading: 'Objective', content: '* one' },
    { key: 'criteria', heading: 'Acceptance Criteria', content: 'Same' }
  ] as FreshStory['sections'],
  complexity: 'low'
}
const BODY = '## Objective\n\n* one\n\n## Acceptance Criteria\n\nSame'

let project: string
let previousCwd: string
let previousTmp: string | undefined
beforeEach(() => {
  previousCwd = process.cwd()
  previousTmp = process.env.TMPDIR
  project = mkdtempSync(join(tmpdir(), 'sf-held-spec-'))
  mkdirSync(join(project, 'tmp'))
  process.chdir(project)
  process.env.TMPDIR = join(project, 'tmp')
})
afterEach(() => {
  process.chdir(previousCwd)
  if (previousTmp === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = previousTmp
  rmSync(project, { recursive: true, force: true })
})

/** An adapter that declares these commands, and runs `normal` on the file of `normal-text`, `$2`. */
const adapter = (tool: string, commands: string[], normal = 'cat "$2"'): void => {
  const folder = join(project, `.claude/skills/sf-tool-${tool}`)
  mkdirSync(folder, { recursive: true })
  const declared = JSON.stringify({ contract: 1, commands: ['status'], optional: { text: commands } })
  writeFileSync(join(folder, `${tool}-cli.sh`), `#!/usr/bin/env bash\necho "$1" >> calls.log\ncase "$1" in capabilities) echo '${declared}' ;; normal-text) ${normal} ;; esac\n`)
}
const calls = (): string[] => readFileSync(join(project, 'calls.log'), 'utf8').trim().split('\n')

describe('the text a ticket tool gives back', () => {
  // No adapter is installed here: a process would fail
  it.each([undefined, 'none', 'github-projects'])('is the text itself with %s, and no process is started', (tool) => {
    expect(heldTextOf(tool)('* one\r\n')).toBe('* one\r\n')
    expect(heldStoryBody(BODY, FRESH, heldTextOf(tool))).toBe(appendStoryMarker(BODY, markerOf(FRESH)))
  })

  it('is the text itself for a tool that says nothing of it, asked once', () => {
    adapter('jira', ['get-ticket'])
    const held = heldTextOf('jira')

    expect([held('* one'), held('* two')]).toEqual(['* one', '* two'])
    expect(calls()).toEqual(['capabilities'])
  })

  it('is asked of the adapter, by a file nobody else can read, and nothing is left', () => {
    adapter('jira', ['normal-text'], `{ ls -l "$2" | cut -c1-10; sed 's/^\\*/-/' "$2"; }`)
    const held = heldTextOf('jira')

    expect(held('* one')).toBe('-rw-------\n- one')
    held('* two')
    expect(calls()).toEqual(['capabilities', 'normal-text', 'normal-text'])
    expect(readdirSync(join(project, 'tmp'))).toEqual([])
  })

  it('is an error with the words of the adapter when it refuses the text', () => {
    adapter('jira', ['normal-text'], `echo 'Error: the text is too long.' >&2; echo 'Shorten it.' >&2; exit 2`)

    expect(() => heldTextOf('jira')('x')).toThrow(/^the text is too long\. Shorten it\.$/)
    expect(readdirSync(join(project, 'tmp'))).toEqual([])
  })

  it('is an error when the adapter ends with nothing said, and when it is not there', () => {
    adapter('jira', ['normal-text'], 'exit 3')

    expect(() => heldTextOf('jira')('x')).toThrow('normal-text exited 3')
    expect(() => heldTextOf('linear')('x')).toThrow()
  })
})

describe('the body of a Story', () => {
  it('is sent as the SRS wrote it, with the hashes of what comes back', () => {
    const body = heldStoryBody(BODY, FRESH, (text) => text.replace('* one', '- one'))

    const { marker, sections } = parseStoryBody(body)
    expect(sections.map(({ text }) => text)).toEqual(['* one', 'Same'])
    expect(marker?.hashes).toEqual({ title: hashOf(FRESH.title), objective: hashOf('- one'), criteria: hashOf('Same') })
    // The text that is measured is as long as the one that is sent
    expect(body).toHaveLength(appendStoryMarker(BODY, markerOf(FRESH)).length)
  })
})
