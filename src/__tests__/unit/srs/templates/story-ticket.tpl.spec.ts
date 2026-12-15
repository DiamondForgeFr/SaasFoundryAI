import { amendmentMarker, amendmentStoryTitle, renderAmendmentStoryBody, renderStoryTicketBody } from '../../../../builders/srs/templates/tickets/story.tpl'
import { AmendmentStoryBodySpec, AmendmentStoryFr, StoryTicketBodySpec } from '../../../../builders/srs/types'

describe('renderStoryTicketBody', () => {
  const baseSpec: StoryTicketBodySpec = {
    fr: { id: 'FR-1', title: 'Login endpoint', description: 'POST /auth/login' }
  }

  it('renders every mandatory section heading in order for a rich spec', () => {
    const body = renderStoryTicketBody({
      ...baseSpec,
      frPageUrl: 'https://notion.so/fr-1',
      mainSpecUrl: 'https://notion.so/epic',
      urRefs: [{ id: 'UR-1', narrative: 'sign in with email' }],
      frRefs: [{ id: 'FR-1', title: 'Login endpoint' }],
      acceptanceCriteria: [
        { id: 'AC-01', text: 'returns 200 with valid creds', sourceFr: 'FR-1' },
        { id: 'AC-02', text: 'returns 401 with invalid creds', sourceFr: 'FR-1' }
      ],
      dsRefs: [{ id: 'DS-1', title: 'Login form' }],
      dependencies: ['Service auth v2'],
      constraints: ['GDPR']
    })

    const headings = body.match(/^## .+$/gm) ?? []
    expect(headings).toEqual([
      '## Objective',
      '## Context (User Requirements)',
      '## Scope (Functional Requirements)',
      '## Acceptance Criteria',
      '## Specifications',
      '## Dependencies',
      '## Constraints',
      '## Design References'
    ])
  })

  it('emits the AC table with AC-NN and Source FR columns', () => {
    const body = renderStoryTicketBody({
      ...baseSpec,
      acceptanceCriteria: [
        { id: 'AC-01', text: 'returns 200', sourceFr: 'FR-1' },
        { id: 'AC-02', text: 'returns 401' }
      ]
    })

    expect(body).toContain('| AC | Criterion | Source FR |')
    expect(body).toContain('| AC-01 | returns 200 | FR-1 |')
    expect(body).toContain('| AC-02 | returns 401 | — |')
  })

  it('defaults the Scope FR list to the current FR when frRefs is absent', () => {
    const body = renderStoryTicketBody(baseSpec)
    expect(body).toContain('- **FR-1**')
  })

  it('uses the FR description for Objective when provided', () => {
    const body = renderStoryTicketBody(baseSpec)
    expect(body).toMatch(/## Objective\n\nPOST \/auth\/login/)
  })

  it('falls back to placeholder text when optional sections are empty', () => {
    const body = renderStoryTicketBody(baseSpec)
    expect(body).toContain('_No UR references yet._')
    expect(body).toContain('_No acceptance criteria yet._')
    expect(body).toContain('_No design references yet._')
    expect(body).toContain('_Link the FR SRS page here once the spec is published._')
  })
})

// #1445 — the Story spawned for the amendments made for a ticket
describe('renderAmendmentStoryBody', () => {
  const entry: AmendmentStoryFr = {
    fr: { id: 'FR-AEX-014', title: 'Routing adjustment', description: 'Routes by the cost of delivering a ticket.' },
    frPageUrl: 'https://notion.so/fr-14',
    changes: ['Amends FR-AEX-014 — cost per delivered ticket'],
    acceptanceCriteria: [
      { id: 'AC-1', text: 'Adjusts one step at a time' },
      { id: 'AC-2', text: 'Compares the expected cost | duration of a tier' },
      { id: 'AC-3', text: 'Keeps the ceiling' }
    ],
    acChanges: [
      { id: 'AC-2', kind: 'replaced' },
      { id: 'AC-3', kind: 'added' },
      { id: 'AC-4', kind: 'removed', was: 'Rounds the cost up' }
    ]
  }
  const spec: AmendmentStoryBodySpec = { ticket: '2964', frs: [entry], mainSpecUrl: 'https://notion.so/v1' }

  it('opens with the marker that identifies the amendment, which inspect-srs-tickets reads back', () => {
    const body = renderAmendmentStoryBody(spec)

    expect(body.split('\n')[0]).toBe('<!-- sf-srs-amendment: #2964 -->')
    expect(amendmentMarker('2964')).toBe('<!-- sf-srs-amendment: #2964 -->')
  })

  it('has its sections in order, one per FR between the scope and the specifications', () => {
    const body = renderAmendmentStoryBody({ ...spec, frs: [entry, { ...entry, fr: { id: 'FR-AEX-015', title: 'Ledger' } }] })

    expect(body.match(/^## .+$/gm)).toEqual(['## Objective', '## Scope (Functional Requirements)', '## FR-AEX-014 — Routing adjustment', '## FR-AEX-015 — Ledger', '## Specifications'])
    expect(body).toContain('- **FR-AEX-015** — Ledger')
    expect(body).toContain('2 FRs were amended after their Story was spawned')
  })

  it('gives, per FR, its page, what was amended and its description as the page reads now', () => {
    const body = renderAmendmentStoryBody(spec)

    expect(body).toContain('- FR page: [FR-AEX-014 — Routing adjustment](https://notion.so/fr-14)')
    expect(body).toContain('- Amended: Amends FR-AEX-014 — cost per delivered ticket')
    expect(body).toContain('Routes by the cost of delivering a ticket.')
    expect(body).toContain('one FR was amended after its Story was spawned')
  })

  it('lists every criterion the page holds with the changed ones marked, and quotes the removed one', () => {
    const body = renderAmendmentStoryBody(spec)

    expect(body).toContain('| AC | Criterion | Change |')
    expect(body).toContain('| AC-1 | Adjusts one step at a time | — |')
    expect(body).toContain('| AC-2 | Compares the expected cost \\| duration of a tier | replaced |')
    expect(body).toContain('| AC-3 | Keeps the ceiling | added |')
    expect(body).toContain('**Removed criteria**')
    expect(body).toContain('- AC-4 — "Rounds the cost up"')
    // a removed criterion is not a row: the page no longer holds it
    expect(body).not.toContain('| AC-4 |')
  })

  it('says so when the page lists no criterion or no description, and when nothing was removed', () => {
    const body = renderAmendmentStoryBody({ ...spec, frs: [{ ...entry, fr: { id: 'FR-AEX-014', title: 'Routing adjustment' }, acceptanceCriteria: [], acChanges: [] }] })

    expect(body).toContain('_The FR page states no description._')
    expect(body).toContain('_No acceptance criteria listed on the page._')
    expect(body).not.toContain('Removed criteria')
  })

  it('titles the Story with the ticket and the first FRs, then how many more', () => {
    expect(amendmentStoryTitle('2964', ['FR-A'])).toBe('SRS amendment #2964 — FR-A')
    expect(amendmentStoryTitle('2964', ['FR-A', 'FR-B'])).toBe('SRS amendment #2964 — FR-A, FR-B')
    expect(amendmentStoryTitle('2964', ['FR-A', 'FR-B', 'FR-C', 'FR-D', 'FR-E'])).toBe('SRS amendment #2964 — FR-A, FR-B (+3)')
  })
})
