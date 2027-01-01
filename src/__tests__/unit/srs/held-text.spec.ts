import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { heldApart, heldFresh, heldStoryBody, heldTextOf, TextNotHeld } from '../../../srs/held-text'
import { appendStoryMarker, type FreshStory, hashOf, markerOf, parseStoryBody, syncStoryBody } from '../../../srs/story-body'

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

  it('is compared as the tool gives it back, and written as the SRS wrote it', () => {
    const held = (text: string): string => text.replace(/^\* /gm, '- ')
    const now = { title: FRESH.title, body: held(heldStoryBody(BODY, FRESH, held)) }
    expect(syncStoryBody(now, heldFresh(FRESH, held))).toMatchObject({ titleChanged: false, bodyChanged: false })
    // Without the text that comes back, the same Story would look changed
    expect(syncStoryBody(now, FRESH).bodyChanged).toBe(true)

    const next = { ...FRESH, sections: [{ ...FRESH.sections[0], content: '* two' }, FRESH.sections[1]] }
    const { sections, marker } = parseStoryBody(syncStoryBody(now, heldFresh(next, held)).body)
    expect(sections.map(({ text }) => text)).toEqual(['* two', 'Same'])
    expect(marker?.hashes.objective).toBe(hashOf('- two'))
  })

  it('has the title the tool gives back, for one that says how', () => {
    adapter('jira', ['normal-text'])
    const dirty = { ...FRESH, title: 'FR-PROJ-001:\tCreate\u200b' }

    expect(heldFresh(dirty, heldTextOf('jira'))).toMatchObject({ title: dirty.title, heldTitle: 'FR-PROJ-001: Create' })
    expect(parseStoryBody(heldStoryBody(BODY, dirty, heldTextOf('jira'))).marker?.hashes.title).toBe(hashOf('FR-PROJ-001: Create'))
    adapter('linear', ['get-ticket'])
    for (const tool of ['linear', 'github-projects']) expect(heldFresh(dirty, heldTextOf(tool))).toBe(dirty)
  })

  // The last section, whose fence takes the marker, and one before it, whose fence takes the next sections
  it.each([
    ['Objective', 0],
    ['Acceptance Criteria', 1]
  ])('is refused when its section %s opens a block of code it never closes, unless the tool gives texts back', (heading, at) => {
    const open = { ...FRESH, sections: FRESH.sections.map((section, index) => (index === at ? { ...section, content: 'See\n\n```\nlet a' } : section)) }
    const held = Object.assign((text: string) => `${text}\n\`\`\``, { title: (title: string) => title })

    expect(() => heldFresh(open, held)).toThrow(
      new TextNotHeld(`its section "${heading}" opens a block of code (a line of three backticks) that it never closes, and what follows would be part of it: close it in the FR page`)
    )
    expect(heldFresh(open, (text) => text)).toBe(open)
    expect(heldApart(open, held).sections[at].held).toBe('See\n\n```\nlet a\n```')
  })

  it('is read section by section when it cannot be held whole, and an adapter that gives no answer is no such text', () => {
    const limited = (text: string): string => {
      if (text.includes('* one')) throw new TextNotHeld('too long')
      return text.toUpperCase()
    }
    expect(heldApart(FRESH, limited)).toMatchObject({ heldTitle: FRESH.title, sections: [{ held: '* one' }, { held: 'SAME' }] })
    expect(() =>
      heldApart(FRESH, () => {
        throw new Error('no answer')
      })
    ).toThrow('no answer')
  })

  it('knows a refusal of the adapter from an adapter that fails', () => {
    adapter('jira', ['normal-text'], 'exit 2')
    expect(() => heldTextOf('jira')('x')).toThrow(TextNotHeld)
    adapter('jira', ['normal-text'], 'exit 1')
    expect(() => heldTextOf('jira')('x')).not.toThrow(TextNotHeld)
  })

  it('is left as it is for a tool that gives back what it is given', () => {
    expect(heldFresh(FRESH, (text) => text)).toBe(FRESH)
  })
})
