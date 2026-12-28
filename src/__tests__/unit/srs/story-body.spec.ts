import { renderStoryTicketBody } from '../../../builders/srs/templates/tickets/story.tpl'
import { Complexity, StoryTicketBodySpec } from '../../../builders/srs/types'
import { StoryFromPages } from '../../../srs/spawn/story-spec'
import {
  appendStoryMarker,
  canon,
  formatMarker,
  freshStory,
  hashOf,
  isTemplateShaped,
  ManagedKey,
  markerOf,
  parseMarker,
  parseStoryBody,
  plainTitle,
  renderStoryBody,
  StoryMarker,
  syncStoryBody
} from '../../../srs/story-body'

const FR = { id: 'FR-AEX-014', title: 'Routing adjustment' }

const specOf = (overrides: Partial<StoryTicketBodySpec> = {}, description = 'Routes by cost per call.'): StoryTicketBodySpec => ({
  fr: { ...FR, description },
  frPageUrl: 'https://notion.test/fr14',
  mainSpecUrl: 'https://notion.test/v1',
  urRefs: [{ id: 'UR-AEX-2', narrative: 'Route by cost' }],
  acceptanceCriteria: [
    { id: 'AC-1', text: 'Adjusts one step at a time', sourceFr: FR.id },
    { id: 'AC-2', text: 'Compares the expected cost of a tier', sourceFr: FR.id }
  ],
  dsRefs: [{ id: 'DS-AEX-1', title: 'Cost table' }],
  constraints: ['A tier above the ceiling is not chosen'],
  ...overrides
})

const storyOf = (overrides: Partial<StoryTicketBodySpec> = {}, complexity: Complexity | undefined = 'medium', description?: string): StoryFromPages => ({
  spec: specOf(overrides, description),
  title: `${FR.id}: ${FR.title}`,
  complexity
})

/** The body spawn files: the template's sections, then the marker. */
const spawnedBody = (story: StoryFromPages): string => appendStoryMarker(renderStoryTicketBody(story.spec), markerOf(freshStory(FR.id, story)))

const sectionText = (body: string, heading: string): string | undefined => parseStoryBody(body).sections.find((section) => section.heading === heading)?.text
const outcomes = (result: ReturnType<typeof syncStoryBody>): Record<string, string> => Object.fromEntries(result.fields.map((field) => [field.key, field.outcome]))

describe('canon and hashOf', () => {
  it('ignores line endings, trailing spaces and the blank edges, and nothing else', () => {
    expect(canon('  a  \r\nb \t\r\n\r\n')).toBe('a\nb')
    expect(hashOf('a  \r\nb\r\n')).toBe(hashOf('a\nb'))
    expect(hashOf('a\nb')).not.toBe(hashOf('a\n b'))
  })

  it('is 8 hex digits', () => {
    expect(hashOf('Routes by cost.')).toMatch(/^[0-9a-f]{8}$/)
  })
})

describe('the sync marker', () => {
  const marker: StoryMarker = { frId: 'FR-AEX-014', hashes: { title: 'aaaaaaaa', objective: 'bbbbbbbb', design: 'cccccccc' }, complexity: 'complex' }

  it('round-trips, one line, and says no complexity as a dash', () => {
    const line = formatMarker(marker)
    expect(line).toBe('<!-- sf-srs-story: FR-AEX-014 title=aaaaaaaa objective=bbbbbbbb design=cccccccc complexity=complex -->')
    expect(parseMarker(line)).toEqual(marker)
    expect(formatMarker({ frId: 'FR-A-1', hashes: {} })).toBe('<!-- sf-srs-story: FR-A-1 complexity=- -->')
    expect(parseMarker('<!-- sf-srs-story: FR-A-1 complexity=- -->')).toEqual({ frId: 'FR-A-1', hashes: {} })
  })

  it('ignores what it does not know and what is not a hash, and reads nothing from another comment', () => {
    expect(parseMarker('<!-- sf-srs-story: FR-A-1 objective=zzzz title=12345678 future=ab complexity=huge -->')).toEqual({ frId: 'FR-A-1', hashes: { title: '12345678' } })
    expect(parseMarker('<!-- sf-srs-amendment: #12 -->')).toBeUndefined()
    expect(parseMarker('text <!-- sf-srs-story: FR-A-1 -->')).toBeUndefined()
  })
})

describe('parseStoryBody and renderStoryBody', () => {
  it('reads a spawned body as its eight sections and the marker, and renders it back byte for byte', () => {
    const body = spawnedBody(storyOf())
    const parsed = parseStoryBody(body)
    expect(parsed.preamble).toBe('')
    expect(parsed.sections.map((section) => section.heading)).toEqual([
      'Objective',
      'Context (User Requirements)',
      'Scope (Functional Requirements)',
      'Acceptance Criteria',
      'Specifications',
      'Dependencies',
      'Constraints',
      'Design References'
    ])
    expect(parsed.marker?.frId).toBe(FR.id)
    expect(renderStoryBody(parsed)).toBe(body)
  })

  it('keeps a preamble, and the sections it does not know, where they are', () => {
    const parsed = parseStoryBody('Intro written by hand\n\n## Objective\n\nDo it.\n\n## Notes\n\nA note.\n\n## Design References\n\n_No design references yet._')
    expect(parsed.preamble).toBe('Intro written by hand')
    expect(parsed.sections.map((section) => section.heading)).toEqual(['Objective', 'Notes', 'Design References'])
  })

  it('starts no section at a `## ` inside a code fence, and keeps the fence in the text', () => {
    const body = ['## Objective', '', 'Run:', '', '```sh', '## not a heading', '```', '', '~~~', '## nor this', '~~~', '', '## Notes', '', 'x'].join('\n')
    const parsed = parseStoryBody(body)
    expect(parsed.sections.map((section) => section.heading)).toEqual(['Objective', 'Notes'])
    expect(parsed.sections[0].text).toContain('## not a heading')
    expect(parsed.sections[0].text).toContain('## nor this')
  })

  it('closes a fence only with the same character and at least as many of them', () => {
    const body = ['## Objective', '', '````', '```', '## still inside', '````', '', '## Notes'].join('\n')
    expect(parseStoryBody(body).sections.map((section) => section.heading)).toEqual(['Objective', 'Notes'])
  })

  it('does not take a level-3 heading for a section, and reads CRLF bodies', () => {
    const parsed = parseStoryBody('## Objective\r\n\r\nDo it.\r\n\r\n### Detail\r\n\r\nMore.\r\n')
    expect(parsed.sections).toEqual([{ heading: 'Objective', text: 'Do it.\n\n### Detail\n\nMore.' }])
  })

  it('takes the marker out of the text wherever it stands, outside a fence', () => {
    const marker = formatMarker({ frId: FR.id, hashes: { title: 'aaaaaaaa' } })
    const parsed = parseStoryBody(`## Objective\n\nDo it.\n\n${marker}\n\n## Notes\n\nAfter the marker.`)
    expect(parsed.marker?.hashes.title).toBe('aaaaaaaa')
    expect(parsed.sections.map((section) => section.text)).toEqual(['Do it.', 'After the marker.'])
    const fenced = parseStoryBody(`## Notes\n\n\`\`\`\n${marker}\n\`\`\``)
    expect(fenced.marker).toBeUndefined()
    expect(fenced.sections[0].text).toContain('sf-srs-story')
  })
})

// Text typed below the marker, in the last section (#1579)
describe('what is typed below the marker', () => {
  const marker = formatMarker({ frId: FR.id, hashes: {} })
  const body = `## Notes\n\nAbove.\n\n${marker}\n\nTyped.\n\n\nMore.`

  // The hash of a GitHub Story is the one it always had: the tool keeps every blank line it is sent, so it is the same at each run
  it('keeps every blank line for a tool that keeps them', () => {
    expect(parseStoryBody(body).sections[0].text).toBe('Above.\n\n\nTyped.\n\n\nMore.')
    expect(hashOf(parseStoryBody(body).sections[0].text)).toBe(hashOf(parseStoryBody(renderStoryBody(parseStoryBody(body))).sections[0].text))
  })

  it.each([
    ['below it', body, 'Above.\n\nTyped.\n\n\nMore.'],
    ['on the next line', `## Notes\n\nAbove.\n\n${marker}\nTyped.`, 'Above.\n\nTyped.'],
    ['in a section with nothing else', `## Notes\n\n${marker}\n\nTyped.`, 'Typed.']
  ])('is joined by one blank line for a tool that gives texts back its own way: %s', (_name, text, joined) => {
    expect(parseStoryBody(text, true).sections[0].text).toBe(joined)
  })
})

// A fence behind a list marker (#1622, second review): its closing line was taken for an opening one, which hid all that follows it
describe('a block of code in a list', () => {
  const fresh = (own: boolean) => ({ ...freshStory(FR.id, storyOf()), ...(own ? { heldTitle: `${FR.id}: x` } : {}) })
  const shapes: Array<[string, string]> = [
    ['a dash', '- ```\n  a\n  ```'],
    ['a number and a language', '1. ```bash\n   a\n   ```\n2. then'],
    ['a wide number', '10. ```\n    a\n    ```'],
    ['an item in an item', '- a\n  - ```\n    a\n    ```\n- b'],
    ['two markers on a line', '- 1. ```\n     a\n     ```'],
    ['a list in a quote', '> - ```\n>   a\n>   ```'],
    ['a second paragraph of an item', '10. a\n\n    ```\n    a\n    ```'],
    ['a block that ends with its item', '- ```\n  a']
  ]

  it.each(shapes)('hides nothing below it, for a tool with its own text form: %s', (_name, list) => {
    const { sections, marker } = parseStoryBody(`## Notes\n\n${list}\n\n## More\n\nx\n\n${formatMarker({ frId: FR.id, hashes: {} })}`, true)
    expect(sections).toEqual([
      { heading: 'Notes', text: list },
      { heading: 'More', text: 'x' }
    ])
    expect(marker?.frId).toBe(FR.id)
  })

  it.each(shapes)('leaves one marker after a rewrite, with the old one quoted as it was: %s', (_name, list) => {
    const now = fresh(true)
    const old = { ...now, sections: now.sections.map((section) => ({ ...section, content: `${section.content} before` })) }
    const quoted = `## Notes\n\n${list.replace(/^((?: |> )* *)a$/m, (_all, indent: string) => `${indent}${formatMarker({ frId: 'FR-X-1', hashes: {} })}`)}`
    const { body, fields } = syncStoryBody({ title: old.heldTitle!, body: `${quoted}\n\n${spawnedBody({ ...storyOf() })}` }, now)
    expect(fields.length).toBeGreaterThan(0)
    expect(body.split('\n').filter((line) => line.startsWith('<!-- sf-srs-story:'))).toHaveLength(1)
    expect(body.startsWith(quoted)).toBe(true)
  })

  // What GitHub reads stays what it was: the hashes of the Stories that exist depend on it
  it('is read on GitHub as it always was', () => {
    const { sections } = parseStoryBody('## Notes\n\n- ```\n  a\n  ```\n\n## More\n\nx')
    expect(sections).toEqual([{ heading: 'Notes', text: '- ```\n  a\n  ```\n\n## More\n\nx' }])
  })
})

// Where the caret goes in Jira at the end of a ticket: the end of the marker's own line (live check of #1579)
describe('words on the line of the marker', () => {
  const line = formatMarker({ frId: FR.id, hashes: { title: 'aaaaaaaa' }, complexity: 'medium' })
  const read = (...tail: string[]) => parseStoryBody(['## Notes', '', 'Above.', '', ...tail].join('\n'), true)

  it.each<[string, string[], string]>([
    ['after it', [`${line}EDITED `], 'Above.\n\nEDITED'],
    ['before it', [`EDITED ${line}`], 'Above.\n\nEDITED'],
    ['after it, and on the next line', [`${line}EDITED`, 'more', '', 'And more.'], 'Above.\n\nEDITED\nmore\n\nAnd more.'],
    ['in bold', [`${line} **EDITED**`], 'Above.\n\n**EDITED**'],
    ['a dash', [`${line}- one`], 'Above.\n\n- one']
  ])('are read as typed below it, for a tool with its own text form: %s', (_name, tail, text) => {
    const parsed = read(...tail)
    expect(parsed).toMatchObject({ marker: { frId: FR.id, hashes: { title: 'aaaaaaaa' }, complexity: 'medium' }, belowMarker: 'Notes', sections: [{ text }] })
    // Written again, the marker has its line back, and the text the same hash
    expect(renderStoryBody(parsed).endsWith(`\n\n${line}`)).toBe(true)
    expect(parseStoryBody(renderStoryBody(parsed), true).sections).toEqual(parsed.sections)
  })

  it('is the last such line, when a sentence above ends with one', () => {
    const other = formatMarker({ frId: 'FR-X-1', hashes: {} })
    const parsed = read(`It ends with ${other}`, '', `${line}EDITED`)
    expect(parsed.marker?.frId).toBe(FR.id)
    expect(parsed.sections[0].text).toBe(`Above.\n\nIt ends with ${other}\n\nEDITED`)
  })

  const quoted = formatMarker({ frId: 'FR-X-1', hashes: {} })
  it.each<[string, string[]]>([
    ['in the middle of a sentence', [`The line ${quoted} is the marker.`]],
    ['between backticks', [`\`${quoted}\``]],
    ['in a block of code', ['```', `${quoted} x`, '```']],
    ['in a list', [`- ${quoted}`, `- a ${quoted}`, `  b ${quoted}`]],
    ['in a quote', [`> a ${quoted}`]],
    ['in a table', [`| a | ${quoted}`]],
    ['before a fence, which would take what follows', [`${quoted}\`\`\``]]
  ])('are not looked for where the marker is quoted: %s', (_name, tail) => {
    expect(read(...tail)).toEqual({ preamble: '', sections: [{ heading: 'Notes', text: ['Above.', '', ...tail].join('\n') }], marker: undefined })
  })

  it('are not looked for when a line is only the marker', () => {
    const parsed = read(`See ${quoted}`, '', line)
    expect(parsed.marker?.frId).toBe(FR.id)
    expect(parsed.belowMarker).toBeUndefined()
    expect(parsed.sections[0].text).toBe(`Above.\n\nSee ${quoted}`)
  })

  it('change nothing for GitHub', () => {
    const parsed = parseStoryBody(`## Notes\n\n${line}EDITED`)
    expect(parsed).toEqual({ preamble: '', sections: [{ heading: 'Notes', text: `${line}EDITED` }], marker: undefined })
  })
})

describe('a title a tool gives back its own way', () => {
  const raw = { ...freshStory(FR.id, storyOf()), title: `${FR.id}: a\tb\u200bc\u2028d` }
  const spawned = (fresh: typeof raw): string => `## Notes\n\n${formatMarker(markerOf(fresh))}`

  it('is compared in that form, on both sides', () => {
    const fresh = { ...raw, heldTitle: plainTitle(raw.title) }
    expect(fresh.heldTitle).toBe(`${FR.id}: a bc d`)
    for (const title of [fresh.heldTitle, raw.title]) expect(syncStoryBody({ title, body: spawned(fresh) }, fresh).fields[0].outcome).toBe('unchanged')
    expect(syncStoryBody({ title: fresh.heldTitle, body: spawned(fresh) }, { ...fresh, title: 'x', heldTitle: 'x' })).toMatchObject({ title: 'x', titleChanged: true })
  })

  it('and as it is written everywhere else, its hash included', () => {
    expect(markerOf(raw).hashes.title).toBe(hashOf(raw.title))
    expect(syncStoryBody({ title: plainTitle(raw.title), body: spawned(raw) }, raw).fields[0].outcome).toBe('held')
  })
})

describe('isTemplateShaped', () => {
  const cases: Array<[ManagedKey, string, boolean]> = [
    ['context', '- **UR-AEX-2** — Route by cost\n- **UR-AEX-3**', true],
    ['context', '_No UR references yet._', true],
    ['context', '- **UR-AEX-2** — Route by cost\n\nAlso see the thread.', false],
    ['context', 'Some prose', false],
    ['design', '- **DS-AEX-1** — Cost table', true],
    ['design', '_No design references yet._', true],
    ['design', '- **DS-AEX-1** — Cost table\n- see mockup', false],
    ['scope', '- **FR-AEX-014**\n- **FR-AEX-015** — Another', true],
    ['scope', '- **FR-AEX-014**\n- plus the export', false],
    ['specs', '- FR page: [FR-AEX-014 — Routing](https://n/1)\n- Epic spec: [https://n/2](https://n/2)', true],
    ['specs', '- FR page: [FR-AEX-014 — Routing](https://n/1)\n- Figma: https://f/1', false],
    ['criteria', '| AC | Criterion | Source FR |\n| --- | --- | --- |\n| AC-1 | One | FR-AEX-014 |', true],
    ['criteria', '_No acceptance criteria yet._', true],
    ['criteria', '| AC | Criterion | Source FR |\n| --- | --- | --- |\n| AC-1 | One | FR-AEX-014 |\n\nTo be confirmed with the PO.', false],
    ['criteria', '- one\n- two', false],
    ['objective', 'Anything at all, free text', true],
    ['constraints', 'Anything at all, free text', true]
  ]
  it.each(cases)('%s: %j → %s', (key, text, expected) => {
    expect(isTemplateShaped(key, text)).toBe(expected)
  })
})

describe('syncStoryBody', () => {
  const stale = storyOf({}, 'medium', 'Routes by the cost of a call.')
  const amended = storyOf(
    {
      acceptanceCriteria: [
        { id: 'AC-1', text: 'Adjusts one step at a time', sourceFr: FR.id },
        { id: 'AC-2', text: 'Compares the expected cost of a tier', sourceFr: FR.id },
        { id: 'AC-3', text: 'Durations break ties between tiers', sourceFr: FR.id }
      ]
    },
    'complex',
    'Routes by the cost of delivering a ticket.'
  )
  const staleBody = spawnedBody(stale)
  const sync = (body: string, story = amended, options = {}) => syncStoryBody({ title: stale.title, body }, freshStory(FR.id, story), options)

  it('finds a freshly spawned Story already up to date, and writes nothing', () => {
    const result = syncStoryBody({ title: stale.title, body: staleBody }, freshStory(FR.id, stale))
    expect(Object.values(outcomes(result))).toEqual(Array(8).fill('unchanged'))
    expect(result.bodyChanged).toBe(false)
    expect(result.titleChanged).toBe(false)
  })

  it('rewrites the sections the FR changed, and only those, when the marker says the body is as spawned', () => {
    const result = sync(staleBody)
    expect(outcomes(result)).toEqual({
      title: 'unchanged',
      objective: 'rewrite',
      context: 'unchanged',
      scope: 'unchanged',
      criteria: 'rewrite',
      specs: 'unchanged',
      constraints: 'unchanged',
      design: 'unchanged'
    })
    expect(result.fields.find((field) => field.key === 'objective')?.basis).toBe('marker')
    expect(sectionText(result.body, 'Objective')).toBe('Routes by the cost of delivering a ticket.')
    expect(sectionText(result.body, 'Acceptance Criteria')).toContain('| AC-3 | Durations break ties between tiers | FR-AEX-014 |')
    expect(result.bodyChanged).toBe(true)
  })

  it('records what the SRS proposed in the marker, and finds the rewritten Story up to date', () => {
    const first = sync(staleBody, amended, { complexity: 'complex' })
    expect(parseStoryBody(first.body).marker).toEqual(markerOf(freshStory(FR.id, amended)))
    const again = syncStoryBody({ title: first.title, body: first.body }, freshStory(FR.id, amended), { complexity: 'complex' })
    expect(Object.values(outcomes(again))).toEqual(Array(8).fill('unchanged'))
    expect(again.bodyChanged).toBe(false)
  })

  it('keeps the preamble, Dependencies and the sections the template does not write, in place', () => {
    const edited = staleBody
      .replace('## Dependencies\n\n', '## Dependencies\n\n- #1020 must land first\n')
      .replace('_List upstream tickets or services this Story depends on._', '')
      .replace('## Constraints', '## Notes\n\nAgreed with the PO on Monday.\n\n## Constraints')
    const body = `Heads-up from the developer.\n\n${edited}`
    const result = sync(body)
    const parsed = parseStoryBody(result.body)
    expect(parsed.preamble).toBe('Heads-up from the developer.')
    expect(parsed.sections.map((section) => section.heading)).toEqual([
      'Objective',
      'Context (User Requirements)',
      'Scope (Functional Requirements)',
      'Acceptance Criteria',
      'Specifications',
      'Dependencies',
      'Notes',
      'Constraints',
      'Design References'
    ])
    expect(sectionText(result.body, 'Dependencies')).toContain('#1020 must land first')
    expect(sectionText(result.body, 'Notes')).toBe('Agreed with the PO on Monday.')
    // the last line is still the marker
    expect(result.body.trimEnd().split('\n').pop()).toMatch(/^<!-- sf-srs-story: FR-AEX-014 /)
  })

  describe('a section someone wrote in', () => {
    const edited = staleBody.replace(
      '| AC-2 | Compares the expected cost of a tier | FR-AEX-014 |',
      '| AC-2 | Compares the expected cost of a tier | FR-AEX-014 |\n| AC-9 | Added by the developer | FR-AEX-014 |'
    )

    it('is held, as the ticket has it, with the reason', () => {
      const result = sync(edited)
      const criteria = result.fields.find((field) => field.key === 'criteria')
      expect(criteria).toMatchObject({ outcome: 'held', reason: 'edited since the last sync', basis: 'marker' })
      expect(sectionText(result.body, 'Acceptance Criteria')).toContain('AC-9')
      expect(sectionText(result.body, 'Acceptance Criteria')).not.toContain('AC-3')
      // the others are rewritten all the same
      expect(sectionText(result.body, 'Objective')).toBe('Routes by the cost of delivering a ticket.')
    })

    it('stays held on the next run, whether the FR moved again or not, until the developer aligns it', () => {
      const first = sync(edited)
      const same = syncStoryBody({ title: first.title, body: first.body }, freshStory(FR.id, amended))
      expect(outcomes(same).criteria).toBe('held')
      expect(same.bodyChanged).toBe(false)
      const next = storyOf({ acceptanceCriteria: [{ id: 'AC-1', text: 'Another change', sourceFr: FR.id }] }, 'complex', 'Routes by the cost of delivering a ticket.')
      expect(outcomes(syncStoryBody({ title: first.title, body: first.body }, freshStory(FR.id, next))).criteria).toBe('held')
    })

    it('writes nothing when every section that differs is held, and keeps the hash of what the SRS proposed before', () => {
      const bothEdited = edited.replace('Routes by the cost of a call.', 'Routes by the cost of a call, as agreed with the PO.')
      const result = sync(bothEdited)
      expect(outcomes(result)).toMatchObject({ objective: 'held', criteria: 'held' })
      expect(result.bodyChanged).toBe(false)
      expect(result.body).toBe(bothEdited)
    })

    it('is rewritable again once the developer reverts the edit', () => {
      const first = sync(edited)
      const reverted = first.body.replace('\n| AC-9 | Added by the developer | FR-AEX-014 |', '')
      const result = syncStoryBody({ title: first.title, body: reverted }, freshStory(FR.id, amended))
      expect(result.fields.find((field) => field.key === 'criteria')).toMatchObject({ outcome: 'rewrite', basis: 'marker' })
    })

    it('is up to date again once the developer has put the FR text in it', () => {
      const first = sync(edited)
      const aligned = first.body.replace('| AC-9 | Added by the developer | FR-AEX-014 |', '| AC-3 | Durations break ties between tiers | FR-AEX-014 |')
      expect(outcomes(syncStoryBody({ title: first.title, body: aligned }, freshStory(FR.id, amended))).criteria).toBe('unchanged')
    })
  })

  describe('a Story spawned before the marker', () => {
    const legacy = (body = staleBody): string => body.split('\n').slice(0, -1).join('\n').trimEnd()

    it('rewrites a section that reads as the template wrote it, and adds the marker', () => {
      const result = sync(legacy())
      expect(result.marker).toBeUndefined()
      expect(result.fields.find((field) => field.key === 'criteria')).toMatchObject({ outcome: 'rewrite', basis: 'shape' })
      expect(result.fields.find((field) => field.key === 'objective')).toMatchObject({ outcome: 'rewrite', basis: 'shape' })
      expect(parseStoryBody(result.body).marker?.frId).toBe(FR.id)
    })

    it('holds a structured section that holds text the template does not write', () => {
      const withNote = legacy().replace('- **UR-AEX-2** — Route by cost', '- **UR-AEX-2** — Route by cost\n\nSee the thread with the PO about UR-AEX-2.')
      const amendedRefs = storyOf({ urRefs: [{ id: 'UR-AEX-2', narrative: 'Route by cost per call' }] })
      const result = syncStoryBody({ title: stale.title, body: withNote }, freshStory(FR.id, amendedRefs))
      expect(result.fields.find((field) => field.key === 'context')).toMatchObject({ outcome: 'held', basis: 'shape', reason: 'it holds text the template does not write' })
      expect(sectionText(result.body, 'Context (User Requirements)')).toContain('See the thread with the PO')
    })

    it('leaves a legacy Story that is up to date without a marker, and writes nothing', () => {
      const result = syncStoryBody({ title: stale.title, body: legacy() }, freshStory(FR.id, stale))
      expect(Object.values(outcomes(result))).toEqual(Array(8).fill('unchanged'))
      expect(result.bodyChanged).toBe(false)
    })
  })

  describe('a section the ticket does not hold once', () => {
    it('is held when it is absent, and never added', () => {
      const body = staleBody.replace(/## Design References[\s\S]*?(?=\n\n<!--)/, '')
      const changed = storyOf({ dsRefs: [{ id: 'DS-AEX-1', title: 'Cost table v2' }] })
      const result = syncStoryBody({ title: stale.title, body }, freshStory(FR.id, changed))
      expect(result.fields.find((field) => field.key === 'design')).toMatchObject({ outcome: 'held', reason: 'the section is not on the ticket' })
      expect(parseStoryBody(result.body).sections.map((section) => section.heading)).not.toContain('Design References')
    })

    it('has nothing to say about an absent section the FR leaves empty', () => {
      const body = staleBody.replace(/\n\n## Design References[\s\S]*?(?=\n\n<!--)/, '')
      const empty = storyOf({ dsRefs: [] })
      expect(outcomes(syncStoryBody({ title: stale.title, body }, freshStory(FR.id, empty))).design).toBe('unchanged')
    })

    it('holds both when the heading appears twice', () => {
      const body = staleBody.replace('## Dependencies', '## Constraints\n\nA second one.\n\n## Dependencies')
      const changed = storyOf({ constraints: ['Another rule'] })
      const result = syncStoryBody({ title: stale.title, body }, freshStory(FR.id, changed))
      expect(result.fields.find((field) => field.key === 'constraints')).toMatchObject({ outcome: 'held', reason: 'the section appears more than once' })
      expect(sectionText(result.body, 'Constraints')).toBeDefined()
    })
  })

  describe('the title', () => {
    const renamed = { ...amended, title: 'FR-AEX-014: Routing by cost' }

    it('is rewritten when it is still what the SRS proposed', () => {
      const result = sync(staleBody, renamed)
      expect(result.title).toBe('FR-AEX-014: Routing by cost')
      expect(result.titleChanged).toBe(true)
    })

    it('is held when the developer renamed the ticket', () => {
      const result = syncStoryBody({ title: 'Routing, my way', body: staleBody }, freshStory(FR.id, renamed))
      expect(result.fields[0]).toMatchObject({ key: 'title', outcome: 'held', reason: 'edited since the last sync' })
      expect(result.title).toBe('Routing, my way')
      expect(result.titleChanged).toBe(false)
    })

    it('with no marker, is rewritten when it reads `<FR id>: …` and held otherwise', () => {
      const legacy = staleBody.split('\n').slice(0, -1).join('\n').trimEnd()
      expect(syncStoryBody({ title: stale.title, body: legacy }, freshStory(FR.id, renamed)).fields[0].outcome).toBe('rewrite')
      expect(syncStoryBody({ title: 'Routing, my way', body: legacy }, freshStory(FR.id, renamed)).fields[0]).toMatchObject({ outcome: 'held', basis: 'shape' })
    })
  })

  describe('a Story past Backlog', () => {
    const readOnly = 'the Story is In progress: its body is left to you'

    it('holds every field that differs and writes neither body nor title', () => {
      const result = sync(staleBody, { ...amended, title: 'FR-AEX-014: Routing by cost' }, { readOnly })
      expect(outcomes(result)).toEqual({
        title: 'held',
        objective: 'held',
        context: 'unchanged',
        scope: 'unchanged',
        criteria: 'held',
        specs: 'unchanged',
        constraints: 'unchanged',
        design: 'unchanged'
      })
      expect(result.fields.filter((field) => field.outcome === 'held').every((field) => field.reason === readOnly)).toBe(true)
      expect(result.body).toBe(staleBody)
      expect(result.title).toBe(stale.title)
      expect(result.bodyChanged || result.titleChanged).toBe(false)
    })
  })

  it('finds a body whose only difference is CRLF and trailing spaces up to date', () => {
    const crlf = staleBody.replace(/\n/g, '  \r\n')
    const result = syncStoryBody({ title: stale.title, body: crlf }, freshStory(FR.id, stale))
    expect(Object.values(outcomes(result))).toEqual(Array(8).fill('unchanged'))
    expect(result.bodyChanged).toBe(false)
  })

  it('records the complexity the caller gives, and keeps the one the marker holds when it gives none', () => {
    expect(parseStoryBody(sync(staleBody, amended, { complexity: 'low' }).body).marker?.complexity).toBe('low')
    expect(parseStoryBody(sync(staleBody, amended).body).marker?.complexity).toBe('medium')
  })
})
