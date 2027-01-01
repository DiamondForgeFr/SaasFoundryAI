import { FEATURE_HEADINGS, renderEpicPage } from '../../../builders/srs/templates/pages/epic.tpl'
import { EpicSpec, RawContent } from '../../../builders/srs/types'
import { mergeRefs, planReferenceRows, readRequirementRows, relatedFrTargets, validateRefChange } from '../../../srs/fr-references'
import { asRead } from '../../helpers/srs-pages'

const V1 = 'v1 — Routing'

/** A feature page the way `sf srs write` writes it: UR, DS and TC rows from its version, the URs grouped, a Version column. */
function featurePage(overrides: Partial<EpicSpec> = {}): RawContent {
  const spec: EpicSpec = {
    title: 'Agent execution',
    parentPageId: 'root',
    urs: [],
    frs: [],
    versions: [V1],
    versionFrs: [
      { id: 'FR-AEX-014', title: 'Routing adjustment', version: V1, urRefs: ['UR-AEX-2'], dsRefs: ['DS-AEX-1'] },
      { id: 'FR-AEX-013', title: 'Delegation ledger', version: V1, urRefs: ['UR-AEX-1'] }
    ],
    versionItems: {
      urs: [
        { id: 'UR-AEX-1', narrative: 'See what was delegated', version: V1, group: 'Ledger' },
        { id: 'UR-AEX-2', narrative: 'Route by cost', version: V1, group: 'Routing' },
        { id: 'UR-AEX-3', narrative: 'Cap the cost per step', version: V1, group: 'Routing' }
      ],
      dsItems: [
        { id: 'DS-AEX-1', title: 'Cost table', version: V1, frRefs: ['FR-AEX-014'] },
        { id: 'DS-AEX-2', title: 'Tier ceiling', version: V1 }
      ],
      tcItems: [
        { id: 'TC-AEX-1', title: 'Routes by cost', version: V1, frRefs: ['FR-AEX-014'] },
        { id: 'TC-AEX-2', title: 'Stops at the ceiling', version: V1 }
      ],
      nfrItems: []
    },
    ...overrides
  }
  return asRead(renderEpicPage(spec), 'feature')
}

const UR_TABLE = FEATURE_HEADINGS.urs
const DS_TABLE = FEATURE_HEADINGS.ds
const TC_TABLE = FEATURE_HEADINGS.tc

describe('validateRefChange', () => {
  const label = '`changes.urRefs`'

  it('takes a whole list, upper-cased and trimmed, in its order', () => {
    expect(validateRefChange('urRefs', [' ur-aex-3 ', 'UR-AEX-1'], label)).toEqual(['UR-AEX-3', 'UR-AEX-1'])
    expect(validateRefChange('urRefs', [], label)).toEqual([])
  })

  it('takes an edit with add, remove or both', () => {
    expect(validateRefChange('dsRefs', { add: ['ds-aex-2'] }, label)).toEqual({ add: ['DS-AEX-2'] })
    expect(validateRefChange('dsRefs', { remove: ['DS-AEX-1'] }, label)).toEqual({ remove: ['DS-AEX-1'] })
    expect(validateRefChange('tcRefs', { add: ['TC-AEX-2'], remove: ['TC-AEX-1'] }, label)).toEqual({ add: ['TC-AEX-2'], remove: ['TC-AEX-1'] })
  })

  it('keeps an id named twice, which the merge collapses with a warning', () => {
    expect(validateRefChange('urRefs', ['UR-AEX-1', 'ur-aex-1'], label)).toEqual(['UR-AEX-1', 'UR-AEX-1'])
  })

  it.each([
    ['an id of another category', 'urRefs', ['DS-AEX-1'], /DS-AEX-1 is not a user requirement id: `urRefs` lists UR-… ids/],
    ['a test case listed as a design specification', 'dsRefs', { add: ['TC-AEX-1'] }, /`changes.urRefs`\.add\[0] TC-AEX-1 is not a design specification id/],
    ['text that is not an id', 'urRefs', ['the login rule'], /"the login rule" is not a requirement id such as UR-AUTH-001/],
    ['an id without an area', 'tcRefs', ['TC-1'], /"TC-1" is not a requirement id/],
    ['an empty entry', 'urRefs', ['UR-AEX-1', '  '], /\[1] must be a non-empty string/],
    ['an entry that is not text', 'urRefs', [3], /\[0] must be a non-empty string/],
    ['an entry over two lines', 'urRefs', ['UR-AEX-1\nUR-AEX-2'], /is not a requirement id/],
    ['a string for the list', 'urRefs', 'UR-AEX-1', /must be an array \(the whole list\) or \{ "add"/],
    ['an unknown key: an id is not reworded', 'urRefs', { replace: [{ id: 'UR-AEX-1', text: 'UR-AEX-2' }] }, /unknown key "replace".*an id is not reworded/],
    ['an edit that names nothing', 'urRefs', {}, /changes nothing: "add" and "remove" are both empty/],
    ['an edit with both lists empty', 'urRefs', { add: [], remove: [] }, /changes nothing/],
    ['an id both added and removed', 'urRefs', { add: ['UR-AEX-1'], remove: ['ur-aex-1'] }, /both adds and removes UR-AEX-1/],
    ['add that is not a list', 'urRefs', { add: 'UR-AEX-1' }, /\.add must be an array of ids/]
  ])('refuses %s', (_name, field, value, message) => {
    expect(() => validateRefChange(field as 'urRefs', value, '`changes.urRefs`')).toThrow(message)
  })

  it('says it is the update-fr patch that is refused', () => {
    expect(() => validateRefChange('urRefs', ['x'], label)).toThrow(/^apply-srs-update: update-fr /)
  })
})

describe('mergeRefs', () => {
  const current = ['UR-AEX-1', 'UR-AEX-2']

  it('replaces the list with an array, keeping its order, and writes nothing for an empty one', () => {
    expect(mergeRefs('UR references', current, ['UR-AEX-3', 'UR-AEX-1'])).toEqual({ next: ['UR-AEX-3', 'UR-AEX-1'], warnings: [] })
    expect(mergeRefs('UR references', current, [])).toEqual({ next: [], warnings: [] })
  })

  it('adds at the end and removes in place', () => {
    expect(mergeRefs('UR references', current, { add: ['UR-AEX-3'], remove: ['UR-AEX-1'] })).toEqual({ next: ['UR-AEX-2', 'UR-AEX-3'], warnings: [] })
  })

  it('does nothing to add an id the list holds, and keeps it where it is', () => {
    expect(mergeRefs('UR references', current, { add: ['UR-AEX-1'] })).toEqual({ next: current, warnings: [] })
  })

  it('warns about an id it cannot remove, so applying a patch again is not refused', () => {
    expect(mergeRefs('UR references', current, { remove: ['UR-AEX-9'] })).toEqual({ next: current, warnings: ['UR references: UR-AEX-9 is not in the list, so nothing was removed'] })
  })

  it('collapses an id named twice, with a warning', () => {
    expect(mergeRefs('UR references', current, ['UR-AEX-3', 'UR-AEX-3'])).toEqual({ next: ['UR-AEX-3'], warnings: ['UR references: UR-AEX-3 is listed twice, so it is kept once'] })
    expect(mergeRefs('UR references', current, { add: ['UR-AEX-3', 'UR-AEX-3'] }).next).toEqual([...current, 'UR-AEX-3'])
  })

  it('compares ids whatever their case, and leaves the page as it wrote them', () => {
    expect(mergeRefs('UR references', ['ur-aex-1'], { add: ['UR-AEX-1', 'UR-AEX-2'] }).next).toEqual(['ur-aex-1', 'UR-AEX-2'])
    expect(mergeRefs('UR references', ['ur-aex-1'], { remove: ['UR-AEX-1'] }).next).toEqual([])
  })

  it('gives the same list when the patch is applied to the list it produced', () => {
    const patch = { add: ['UR-AEX-3'], remove: ['UR-AEX-1'] }
    const once = mergeRefs('UR references', current, patch)

    expect(mergeRefs('UR references', once.next, patch).next).toEqual(once.next)
  })
})

describe('readRequirementRows', () => {
  it('reads the rows of a table with a Version column, the group header rows left out', () => {
    const table = readRequirementRows(featurePage(), UR_TABLE)

    expect(table).toMatchObject({ found: true, hasRelatedFr: true, duplicates: [] })
    expect(table.rows).toEqual([
      { key: 'UR-AEX-1', relatedFr: 'FR-AEX-013' },
      { key: 'UR-AEX-2', relatedFr: 'FR-AEX-014' },
      { key: 'UR-AEX-3', relatedFr: '—' }
    ])
  })

  it('reads the DS table, whose Related FR cell lists the FRs that name the row and those the row names', () => {
    expect(readRequirementRows(featurePage(), DS_TABLE).rows).toEqual([
      { key: 'DS-AEX-1', relatedFr: 'FR-AEX-014' },
      { key: 'DS-AEX-2', relatedFr: '—' }
    ])
  })

  it('reads a table without a Version column, found by its header and not by its position', () => {
    const page = featurePage({ versionItems: undefined, urs: [{ id: 'UR-AEX-7', narrative: 'Own', group: 'Own' }], dsItems: [{ id: 'DS-AEX-7', title: 'Own', frRefs: ['FR-AEX-014'] }] })

    expect(readRequirementRows(page, UR_TABLE).rows).toEqual([{ key: 'UR-AEX-7', relatedFr: '—' }])
    expect(readRequirementRows(page, DS_TABLE).rows).toEqual([{ key: 'DS-AEX-7', relatedFr: 'FR-AEX-014' }])
  })

  it('finds the heading whatever its case, and reads only the first table under it', () => {
    const page = featurePage()
    const raw = { ...page, blocks: page.blocks.map((block) => (block.text === UR_TABLE ? { ...block, text: UR_TABLE.toUpperCase() } : block)) }

    expect(readRequirementRows(raw, UR_TABLE).rows.map((row) => row.key)).toEqual(['UR-AEX-1', 'UR-AEX-2', 'UR-AEX-3'])
  })

  it('reports a section with no table, or no section at all', () => {
    const none = featurePage({ versionItems: undefined })

    expect(readRequirementRows(none, UR_TABLE)).toEqual({ found: false, hasRelatedFr: false, rows: [], duplicates: [] })
    expect(readRequirementRows(none, 'No such section')).toEqual({ found: false, hasRelatedFr: false, rows: [], duplicates: [] })
  })

  it('reports a table that has no Related FR column, which its rows cannot say anything for', () => {
    const page = featurePage()
    const raw = {
      ...page,
      blocks: page.blocks.map((block) => (block.rows?.[0]?.includes('Related FR') && block.rows[0][1] === 'Requirement' ? { ...block, rows: block.rows.map((row) => row.slice(0, -1)) } : block))
    }

    const table = readRequirementRows(raw, UR_TABLE)

    expect(table).toMatchObject({ found: true, hasRelatedFr: false })
    expect(table.rows.map((row) => [row.key, row.relatedFr])).toEqual([
      ['UR-AEX-1', ''],
      ['UR-AEX-2', ''],
      ['UR-AEX-3', '']
    ])
  })

  it('reports an id that opens two rows', () => {
    const page = featurePage()
    const raw = { ...page, blocks: page.blocks.map((block) => (block.rows?.[0]?.[1] === 'Specification' ? { ...block, rows: [...block.rows, ['DS-AEX-2', 'Copy', '—', '—', '—']] } : block)) }

    expect(readRequirementRows(raw, DS_TABLE).duplicates).toEqual(['DS-AEX-2'])
  })
})

describe('relatedFrTargets', () => {
  const rows = [
    { key: 'UR-AEX-1', relatedFr: '—' },
    { key: 'UR-AEX-2', relatedFr: '—' },
    { key: 'UR-AEX-3', relatedFr: '—' }
  ]

  it('names only the rows an edit adds or removes', () => {
    expect([...relatedFrTargets({ add: ['UR-AEX-3'], remove: ['UR-AEX-1'] }, rows)]).toEqual([
      ['UR-AEX-3', true],
      ['UR-AEX-1', false]
    ])
  })

  it('asserts every row of the table for a whole list: the ones it names list the FR, the others do not', () => {
    expect([...relatedFrTargets(['UR-AEX-2'], rows)]).toEqual([
      ['UR-AEX-1', false],
      ['UR-AEX-2', true],
      ['UR-AEX-3', false]
    ])
    expect([...relatedFrTargets([], rows)].every(([, listed]) => !listed)).toBe(true)
  })
})

describe('planReferenceRows', () => {
  const plan = (changes: Parameters<typeof planReferenceRows>[0]['changes'], carried: Parameters<typeof planReferenceRows>[0]['carried'] = {}, page = featurePage()) =>
    planReferenceRows({ frId: 'FR-AEX-014', featureTitle: 'Agent execution', page, changes, carried })

  it('adds the FR to the row an add names, and leaves the other rows alone', () => {
    expect(plan({ urRefs: { add: ['UR-AEX-3'] } }, { urRefs: ['UR-AEX-2'] })).toEqual({
      updates: [{ field: 'urRefs', heading: UR_TABLE, table: 'UR', rowKey: 'UR-AEX-3', cell: 'FR-AEX-014' }],
      notPlaced: []
    })
  })

  it('takes the FR out of the row a remove names', () => {
    expect(plan({ dsRefs: { remove: ['DS-AEX-1'] } }, { dsRefs: ['DS-AEX-1'] }).updates).toEqual([{ field: 'dsRefs', heading: DS_TABLE, table: 'DS', rowKey: 'DS-AEX-1', cell: '—' }])
  })

  it('asserts the whole table for a whole list: the FR joins the rows it names and leaves the others, those that listed it on their own included', () => {
    const { updates } = plan({ tcRefs: ['TC-AEX-2'] }, { tcRefs: ['TC-AEX-1'] })

    expect(updates).toEqual([
      { field: 'tcRefs', heading: TC_TABLE, table: 'TC', rowKey: 'TC-AEX-1', cell: '—' },
      { field: 'tcRefs', heading: TC_TABLE, table: 'TC', rowKey: 'TC-AEX-2', cell: 'FR-AEX-014' }
    ])
  })

  it('plans nothing for a cell that already says what the patch asks, which is what makes a second run write nothing', () => {
    expect(plan({ urRefs: { add: ['UR-AEX-2'] }, dsRefs: { remove: ['DS-AEX-2'] } }, { urRefs: ['UR-AEX-2'], dsRefs: ['DS-AEX-1'] }).updates).toEqual([])
    expect(plan({ urRefs: ['UR-AEX-2'] }, { urRefs: ['UR-AEX-2'] }).updates).toEqual([])
  })

  it('plans the rows of every table the patch names, the URs first, then the DSs, then the TCs', () => {
    const { updates } = plan({ tcRefs: { add: ['TC-AEX-2'] }, urRefs: { add: ['UR-AEX-3'] }, dsRefs: { add: ['DS-AEX-2'] } })

    expect(updates.map((update) => update.rowKey)).toEqual(['UR-AEX-3', 'DS-AEX-2', 'TC-AEX-2'])
  })

  it('refuses an id no row lists, naming the id, the table and the feature', () => {
    const { refusal, updates } = plan({ urRefs: { add: ['UR-AEX-99', 'UR-AEX-3'] } })

    expect(refusal).toBe('UR-AEX-99 is not a row of the "User Requirements (UR)" table of feature "Agent execution", so FR-AEX-014 cannot reference it')
    expect(updates).toEqual([])
  })

  it('refuses every table at once, naming the ids of each', () => {
    const { refusal } = plan({ urRefs: ['UR-AEX-98', 'UR-AEX-99'], tcRefs: ['TC-AEX-9'] })

    expect(refusal).toBe(
      'UR-AEX-98, UR-AEX-99 are not rows of the "User Requirements (UR)" table of feature "Agent execution", so FR-AEX-014 cannot reference them; ' +
        'TC-AEX-9 is not a row of the "Test Cases (TC)" table of feature "Agent execution", so FR-AEX-014 cannot reference it'
    )
  })

  it('refuses a reference when the feature page has no such table at all', () => {
    expect(plan({ urRefs: { add: ['UR-AEX-1'] } }, {}, featurePage({ versionItems: undefined })).refusal).toContain('UR-AEX-1 is not a row')
  })

  it('does not ask an id taken out to be a row, so a stale reference can be removed', () => {
    const { refusal, updates, notPlaced } = plan({ urRefs: { remove: ['UR-AEX-99'] } }, { urRefs: ['UR-AEX-99'] })

    expect([refusal, updates, notPlaced]).toEqual([undefined, [], []])
  })

  it('keeps an id the FR carries that no row lists, and reports it instead of refusing', () => {
    const { refusal, updates, notPlaced } = plan({ urRefs: ['UR-AEX-2', 'UR-ELSEWHERE-1'] }, { urRefs: ['UR-AEX-2', 'UR-ELSEWHERE-1'] })

    expect(refusal).toBeUndefined()
    expect(updates).toEqual([])
    expect(notPlaced).toEqual(['UR-ELSEWHERE-1 is not a row of the UR table of feature "Agent execution": its Related FR cell is not updated.'])
  })

  it('reports the rows it cannot update when the table has no Related FR column, once', () => {
    const page = featurePage()
    const raw = { ...page, blocks: page.blocks.map((block) => (block.rows?.[0]?.[1] === 'Specification' ? { ...block, rows: block.rows.map((row) => row.slice(0, -1)) } : block)) }

    const { updates, notPlaced } = plan({ dsRefs: ['DS-AEX-1', 'DS-AEX-2'] }, {}, raw)

    expect(updates).toEqual([])
    expect(notPlaced).toEqual(['FR-AEX-014 on feature "Agent execution": the DS table has no "Related FR" column, so DS-AEX-1, DS-AEX-2 are not updated — change it by hand there.'])
    // nothing to take out of a table that lists no FR
    expect(plan({ dsRefs: { remove: ['DS-AEX-1'] } }, {}, raw).notPlaced).toEqual([])
  })

  it('plans one update for a row the table lists twice, which the backend will refuse to place', () => {
    const page = featurePage()
    const raw = { ...page, blocks: page.blocks.map((block) => (block.rows?.[0]?.[1] === 'Specification' ? { ...block, rows: [...block.rows, ['DS-AEX-2', 'Copy', '—', '—', '—']] } : block)) }

    expect(plan({ dsRefs: { add: ['DS-AEX-2'] } }, {}, raw).updates).toHaveLength(1)
  })

  it('reads the cell it rewrites from the feature page, so a note a person wrote after the FR stays', () => {
    const page = featurePage()
    const raw = {
      ...page,
      blocks: page.blocks.map((block) =>
        block.rows?.[0]?.[1] === 'Specification' ? { ...block, rows: block.rows.map((row) => (row[0] === 'DS-AEX-1' ? [...row.slice(0, -1), 'FR-AEX-013, FR-AEX-014 (partial)'] : row)) } : block
      )
    }

    expect(plan({ dsRefs: { add: ['DS-AEX-1'] } }, { dsRefs: ['DS-AEX-1'] }, raw).updates).toEqual([])
    expect(plan({ dsRefs: { remove: ['DS-AEX-1'] } }, { dsRefs: ['DS-AEX-1'] }, raw).updates).toEqual([{ field: 'dsRefs', heading: DS_TABLE, table: 'DS', rowKey: 'DS-AEX-1', cell: 'FR-AEX-013' }])
  })
})
