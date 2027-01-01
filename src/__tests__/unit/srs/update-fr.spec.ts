import { renderFrPage } from '../../../builders/srs/templates/pages/fr.tpl'
import { FrItem } from '../../../builders/srs/types'
import { applyChanges, FrChanges, mergeList, readFrPage, revertChanges, validateUpdateFrPatch } from '../../../srs/update-fr'
import { SrsTree } from '../../../srs/tree/walk'
import { locateFr } from '../../../srs/version-extension'
import { asRead } from '../../helpers/srs-pages'

const FR: FrItem = {
  id: 'FR-AEX-014',
  title: 'Routing adjustment',
  description: 'Routes by cost per call.',
  endpoint: 'POST /routing',
  requestBody: '{ ticket }',
  securityRationale: 'No secret leaves the ledger',
  priority: 'P1',
  complexity: 'complex',
  acceptanceCriteria: ['Adjusts one step at a time', 'Compares the expected cost of a tier'],
  validationRules: ['A tier above the ceiling is not chosen'],
  urRefs: ['UR-AEX-2'],
  dsRefs: ['DS-AEX-1', 'DS-AEX-2'],
  tcRefs: ['TC-AEX-1']
}

const patch = (changes: unknown, extra: Record<string, unknown> = {}) => ({ kind: 'update-fr', frId: 'FR-AEX-014', changes, ...extra })

describe('validateUpdateFrPatch', () => {
  it('returns the patch normalized: the id upper-cased, the texts trimmed, the title without its own id', () => {
    const valid = validateUpdateFrPatch(
      patch(
        {
          title: ' FR-AEX-014 — Routing by delivery cost ',
          description: '  New text  ',
          priority: 'P2',
          complexity: 'medium',
          acceptanceCriteria: { add: [' one '], remove: ['two'] },
          validationRules: [' a ', 'b']
        },
        { frId: ' fr-aex-014 ', change: ' Amends it ', note: ' agreed ', pageId: ' page ', versionPageId: ' version ' }
      )
    )

    expect(valid).toEqual({
      kind: 'update-fr',
      frId: 'FR-AEX-014',
      changes: {
        title: 'Routing by delivery cost',
        description: 'New text',
        priority: 'P2',
        complexity: 'medium',
        acceptanceCriteria: { add: ['one'], remove: ['two'] },
        validationRules: ['a', 'b']
      },
      change: 'Amends it',
      note: 'agreed',
      pageId: 'page',
      versionPageId: 'version'
    })
  })

  it('keeps a description over several lines', () => {
    expect(validateUpdateFrPatch(patch({ description: 'First.\n\nSecond.' })).changes.description).toBe('First.\n\nSecond.')
  })

  it.each([
    ['not an object', 'x', /patch must be a JSON object/],
    ['an unknown top-level field', { ...patch({ priority: 'P1' }), item: {} }, /unknown field "item"/],
    ['an id that is not an FR id', patch({ priority: 'P1' }, { frId: 'FR-AEX' }), /is not an FR id/],
    ['an id with text after it', patch({ priority: 'P1' }, { frId: 'FR-AEX-014 — Routing' }), /is not an FR id/],
    ['changes that is an array', patch([]), /needs `changes`/],
    ['a title over two lines', patch({ title: 'a\nb' }), /single line/],
    ['a change line over two lines', patch({ priority: 'P1' }, { change: 'a\nb' }), /single line/],
    ['an empty add and remove', patch({ validationRules: { add: [], remove: [] } }), /changes nothing/],
    ['a key besides replace, remove and add', patch({ validationRules: { update: ['a'] } }), /unknown key "update"/]
  ])('refuses %s', (_name, input, message) => {
    expect(() => validateUpdateFrPatch(input)).toThrow(message)
  })

  it('keeps a title that is nothing but the id, which has no text to strip it down to', () => {
    expect(validateUpdateFrPatch(patch({ title: 'FR-AEX-014' })).changes.title).toBe('FR-AEX-014')
  })

  // #1445
  describe('the ticket the amendment is made for', () => {
    it('takes a number as a string, with or without #, or as a number', () => {
      expect(validateUpdateFrPatch(patch({ priority: 'P2' }, { ticket: '#2964' })).ticket).toBe('2964')
      expect(validateUpdateFrPatch(patch({ priority: 'P2' }, { ticket: ' 2964 ' })).ticket).toBe('2964')
      expect(validateUpdateFrPatch(patch({ priority: 'P2' }, { ticket: 2964 })).ticket).toBe('2964')
      expect(validateUpdateFrPatch(patch({ priority: 'P2' })).ticket).toBeUndefined()
    })

    it.each([
      ['words', 'MoltenTerm'],
      ['a negative number', '-3'],
      ['an empty string', ''],
      ['an object', {}]
    ])('refuses %s', (_name, ticket) => {
      expect(() => validateUpdateFrPatch(patch({ priority: 'P2' }, { ticket }))).toThrow(/`ticket` must be a ticket number/)
    })

    it('lets `changes` be empty to record an amendment already applied, if it gives the line to record', () => {
      expect(validateUpdateFrPatch(patch({}, { ticket: '2964', change: 'Amends FR-AEX-014 — reworded' }))).toMatchObject({ changes: {}, ticket: '2964', change: 'Amends FR-AEX-014 — reworded' })
      expect(() => validateUpdateFrPatch(patch({}, { ticket: '2964' }))).toThrow(/needs `change`/)
      expect(() => validateUpdateFrPatch(patch({}, { change: 'Amends it' }))).toThrow(/empty `changes`/)
    })
  })

  // #1056 — the references of the FR: a whole list, or an edit of the list
  describe('the references', () => {
    it('takes a whole list or an edit of each of the three, with the ids upper-cased', () => {
      const valid = validateUpdateFrPatch(patch({ urRefs: [' ur-aex-3 ', 'UR-AEX-1'], dsRefs: { add: ['ds-aex-2'], remove: ['DS-AEX-1'] }, tcRefs: [] }))

      expect(valid.changes).toEqual({ urRefs: ['UR-AEX-3', 'UR-AEX-1'], dsRefs: { add: ['DS-AEX-2'], remove: ['DS-AEX-1'] }, tcRefs: [] })
    })

    it('is a patch of its own: a references change needs no other field', () => {
      expect(validateUpdateFrPatch(patch({ tcRefs: { add: ['TC-AEX-2'] } }))).toMatchObject({ changes: { tcRefs: { add: ['TC-AEX-2'] } } })
    })

    it.each([
      ['an id of another category', patch({ urRefs: ['DS-AEX-1'] }), /`changes.urRefs`\[0] DS-AEX-1 is not a user requirement id/],
      ['a reference that is not an id', patch({ dsRefs: { add: ['the cost table'] } }), /`changes.dsRefs`\.add\[0] "the cost table" is not a requirement id/],
      ['an id both added and removed', patch({ tcRefs: { add: ['TC-AEX-1'], remove: ['TC-AEX-1'] } }), /both adds and removes TC-AEX-1/],
      ['an edit that changes nothing', patch({ urRefs: {} }), /`changes.urRefs` changes nothing/],
      ['a replace, which an id has no use for', patch({ urRefs: { replace: [] } }), /unknown key "replace"/],
      ['a list given as a string', patch({ urRefs: 'UR-AEX-1' }), /must be an array \(the whole list\)/]
    ])('refuses %s', (_name, input, message) => {
      expect(() => validateUpdateFrPatch(input)).toThrow(message)
    })

    it('still refuses the id and the group of an FR, which no table lets a patch rename', () => {
      expect(() => validateUpdateFrPatch(patch({ id: 'FR-AEX-099' }))).toThrow(/cannot change the `id`/)
      expect(() => validateUpdateFrPatch(patch({ group: 'FR-AEX' }))).toThrow(/cannot change the `group`/)
    })

    it('lists the references among the fields it changes, in the message that names the ones it knows', () => {
      expect(() => validateUpdateFrPatch(patch({ colour: 'blue' }))).toThrow(/changeable: .*urRefs, dsRefs, tcRefs\)/)
    })
  })

  describe('acceptance criteria edited entry by entry', () => {
    const ac = (value: unknown) => patch({ acceptanceCriteria: value })

    it('returns replace, remove and add normalized: ids as AC-<n>, texts trimmed', () => {
      const valid = validateUpdateFrPatch(
        ac({
          replace: [
            { id: 'ac2', text: ' new ' },
            { index: 3, text: 'third' },
            { match: ' by text ', text: 'x' }
          ],
          remove: ['gone', { id: 'AC 7' }],
          add: [' more ']
        })
      )

      expect(valid.changes.acceptanceCriteria).toEqual({
        replace: [
          { id: 'AC-2', text: 'new' },
          { index: 3, text: 'third' },
          { match: 'by text', text: 'x' }
        ],
        remove: ['gone', { id: 'AC-7' }],
        add: ['more']
      })
    })

    it.each([
      ['an entry that gives no way to find it', ac({ replace: [{ text: 'x' }] }), /needs exactly one of "id", "index" or "match"/],
      ['an entry that gives two', ac({ replace: [{ id: 'AC-1', index: 1, text: 'x' }] }), /needs exactly one of "id", "index" or "match" .*got id and index/],
      ['an id that is not an AC id', ac({ replace: [{ id: 'FR-1', text: 'x' }] }), /must be an acceptance criterion id such as "AC-2"/],
      ['a position that is not a position', ac({ replace: [{ index: 0, text: 'x' }] }), /index must be a position from 1/],
      ['a replacement without text', ac({ replace: [{ id: 'AC-1' }] }), /text must be a non-empty string/],
      ['a replacement over two lines', ac({ replace: [{ id: 'AC-1', text: 'a\nb' }] }), /text must be a single line/],
      ['an unknown key of a replacement', ac({ replace: [{ id: 'AC-1', text: 'x', old: 'y' }] }), /unknown key "old"/],
      ['a replacement given as text', ac({ replace: ['x'] }), /must be an object/],
      ['replace that is not a list', ac({ replace: { id: 'AC-1', text: 'x' } }), /replace must be an array/],
      ['a removal by anything but a text or an id', ac({ remove: [{ index: 1 }] }), /exact text of an entry, or \{ "id": "AC-<n>" \}/],
      ['a whole list that holds an edit', ac([{ id: 'AC-1', text: 'x' }]), /whole list when it is an array, and holds texts only/],
      ['nothing to replace, remove or add', ac({ replace: [] }), /changes nothing/]
    ])('refuses %s', (_name, input, message) => {
      expect(() => validateUpdateFrPatch(input)).toThrow(message)
    })

    it('addresses validation rules by position or by text only, never by id', () => {
      expect(validateUpdateFrPatch(patch({ validationRules: { replace: [{ index: 1, text: 'x' }] } })).changes.validationRules).toEqual({ replace: [{ index: 1, text: 'x' }] })
      expect(() => validateUpdateFrPatch(patch({ validationRules: { replace: [{ id: 'AC-1', text: 'x' }] } }))).toThrow(/only acceptance criteria are addressed by "id"/)
      expect(() => validateUpdateFrPatch(patch({ validationRules: { remove: [{ id: 'AC-1' }] } }))).toThrow(/only acceptance criteria are addressed by "id"/)
    })
  })
})

describe('mergeList', () => {
  const current = ['a', 'b', 'c']

  it('replaces the list with an array, keeping its order', () => {
    expect(mergeList('criteria', current, ['c', 'a'])).toEqual({ next: ['c', 'a'], warnings: [], edits: [] })
  })

  it('removes by exact text, then adds what is not listed, at the end', () => {
    expect(mergeList('criteria', current, { remove: ['b'], add: ['d', 'a'] })).toEqual({ next: ['a', 'c', 'd'], warnings: [], edits: [] })
  })

  it('warns about an entry it cannot remove and leaves the list as it was', () => {
    expect(mergeList('criteria', current, { remove: ['z'] })).toEqual({ next: current, warnings: ['criteria: "z" is not in the list, so nothing was removed'], edits: [] })
  })

  it('re-adds an entry that is both removed and added, at the end', () => {
    expect(mergeList('criteria', current, { remove: ['a'], add: ['a'] }).next).toEqual(['b', 'c', 'a'])
  })

  it('does not match on a part of an entry', () => {
    expect(mergeList('criteria', ['Adjusts one step at a time'], { remove: ['Adjusts one step'] }).next).toEqual(['Adjusts one step at a time'])
  })

  // #1445 — a replaced criterion keeps its place instead of going to the end of the list
  describe('replace, in place', () => {
    const labelled = ['AC1: first', 'AC3: third', 'AC7 — seventh', 'AC2: second']

    it('rewrites the entry that carries the label, whatever its position, and keeps the others where they are', () => {
      const merged = mergeList('acceptance criteria', labelled, { replace: [{ id: 'AC-2', text: 'second, amended' }] }, true)

      expect(merged.next).toEqual(['AC1: first', 'AC3: third', 'AC7 — seventh', 'AC2: second, amended'])
      expect(merged.edits).toEqual([{ id: 'AC-2', kind: 'replaced' }])
    })

    it('keeps the label an entry opens with when the new text carries none, and takes the new one when it does', () => {
      expect(mergeList('criteria', labelled, { replace: [{ id: 'AC-7', text: 'seventh, amended' }] }, true).next[2]).toBe('AC7 — seventh, amended')
      expect(mergeList('criteria', labelled, { replace: [{ id: 'AC-7', text: 'AC7: seventh, reworded' }] }, true).next[2]).toBe('AC7: seventh, reworded')
    })

    it('names an unlabelled entry by its position, or by its text', () => {
      const plain = ['one', 'two', 'three']

      expect(mergeList('criteria', plain, { replace: [{ id: 'AC-2', text: 'TWO' }] }, true).next).toEqual(['one', 'TWO', 'three'])
      expect(mergeList('criteria', plain, { replace: [{ index: 3, text: 'THREE' }] }).next).toEqual(['one', 'two', 'THREE'])
      expect(mergeList('criteria', plain, { replace: [{ match: 'one', text: 'ONE' }] }).next).toEqual(['ONE', 'two', 'three'])
    })

    it('does the replacements first, then the removals, then the additions at the end', () => {
      const merged = mergeList('acceptance criteria', ['AC1: a', 'AC2: b', 'AC3: c'], { add: ['AC4: d'], remove: [{ id: 'AC-3' }], replace: [{ id: 'AC-1', text: 'A' }] }, true)

      expect(merged.next).toEqual(['AC1: A', 'AC2: b', 'AC4: d'])
      expect(merged.edits).toEqual([
        { id: 'AC-1', kind: 'replaced' },
        { id: 'AC-3', kind: 'removed', was: 'c' },
        { id: 'AC-4', kind: 'added' }
      ])
    })

    it('gives the criterion an added entry takes, from its label or from its position in the final list', () => {
      const merged = mergeList('acceptance criteria', ['one', 'two'], { add: ['three', 'AC9: nine'] }, true)

      expect(merged.edits).toEqual([
        { id: 'AC-3', kind: 'added' },
        { id: 'AC-9', kind: 'added' }
      ])
    })

    it('is the same result when the patch is applied to the list it produced', () => {
      const patch = { replace: [{ id: 'AC-2', text: 'second, amended' }] }
      const once = mergeList('acceptance criteria', labelled, patch, true)

      expect(mergeList('acceptance criteria', once.next, patch, true).next).toEqual(once.next)
    })

    it.each([
      ['an id no entry carries', { replace: [{ id: 'AC-9', text: 'x' }] }, /AC-9 is not in the list \(it holds AC-1, AC-3, AC-7, AC-2\)/],
      ['a position past the end', { replace: [{ index: 5, text: 'x' }] }, /index 5 is out of range, the list has 4 entries/],
      ['a text no entry reads', { replace: [{ match: 'nothing like it', text: 'x' }] }, /"nothing like it" is not in the list/],
      [
        'two edits on one entry',
        {
          replace: [
            { id: 'AC-1', text: 'x' },
            { index: 1, text: 'y' }
          ]
        },
        /entry 1 is edited twice/
      ],
      ['a replacement and a removal of one entry', { replace: [{ id: 'AC-1', text: 'x' }], remove: ['AC1: first'] }, /entry 1 is edited twice/]
    ])('refuses %s', (_name, change, message) => {
      expect(() => mergeList('acceptance criteria', labelled, change, true)).toThrow(message)
    })

    it('refuses an id two entries answer to', () => {
      expect(() => mergeList('acceptance criteria', ['AC2: labelled', 'unlabelled'], { replace: [{ id: 'AC-2', text: 'x' }] }, true)).toThrow(/AC-2 names 2 entries \(positions 1, 2\)/)
    })

    it('removes by the label an entry carries; one already gone is a warning, so a second run refuses nothing', () => {
      const removal = { remove: [{ id: 'AC-3' }] }
      const once = mergeList('acceptance criteria', labelled, removal, true)

      expect(once.next).toEqual(['AC1: first', 'AC7 — seventh', 'AC2: second'])
      const again = mergeList('acceptance criteria', once.next, removal, true)
      expect(again.next).toEqual(once.next)
      expect(again.warnings).toEqual(['acceptance criteria: AC-3 is not in the list, so nothing was removed'])
    })

    it('refuses to remove an entry by a position, which names another entry once one before it is gone', () => {
      expect(() => mergeList('acceptance criteria', ['one', 'two', 'three'], { remove: [{ id: 'AC-2' }] }, true)).toThrow(/carries no label.*Remove it by its text/)
    })

    // #1445 — a position moves when an entry before it goes, so a patch applied again would rewrite the entry that moved there
    describe('a replacement by position, and a removal before it', () => {
      const five = ['a', 'b', 'c', 'd', 'e']

      it.each([
        ['an id', { replace: [{ id: 'AC-4', text: 'D2' }], remove: ['b'] }],
        ['an index', { replace: [{ index: 4, text: 'D2' }], remove: ['b'] }]
      ])('is refused when the entry is addressed by %s', (_how, change) => {
        expect(() => mergeList('acceptance criteria', five, change, true)).toThrow(
          /entry 4 is replaced by its position while an entry before it is removed.*applying it again would replace another entry/
        )
      })

      it('is refused whatever the removal names: its text or its label', () => {
        expect(() => mergeList('acceptance criteria', ['AC1: a', 'b', 'c'], { replace: [{ id: 'AC-3', text: 'C2' }], remove: [{ id: 'AC-1' }] }, true)).toThrow(/entry 3 is replaced by its position/)
      })

      it('is allowed when the entry is addressed by its text, by its label, or when the removal comes after it', () => {
        expect(mergeList('acceptance criteria', five, { replace: [{ match: 'd', text: 'D2' }], remove: ['b'] }, true).next).toEqual(['a', 'c', 'D2', 'e'])
        expect(mergeList('acceptance criteria', five, { replace: [{ id: 'AC-2', text: 'B2' }], remove: ['d'] }, true).next).toEqual(['a', 'B2', 'c', 'e'])
        expect(mergeList('acceptance criteria', ['AC1: a', 'AC2: b', 'AC3: c'], { replace: [{ id: 'AC-3', text: 'C2' }], remove: [{ id: 'AC-1' }] }, true).next).toEqual(['AC2: b', 'AC3: C2'])
      })

      it('gives the same list when the patch is applied twice: the replacement is not made again, and the removal is a warning', () => {
        const patch = { replace: [{ match: 'd', text: 'D2' }], remove: ['b'] }
        const once = mergeList('acceptance criteria', five, patch, true)
        const twice = mergeList('acceptance criteria', once.next, patch, true)

        expect(once.next).toEqual(['a', 'c', 'D2', 'e'])
        expect(twice.next).toEqual(once.next)
        expect(twice.edits).toEqual([])
        expect(twice.warnings).toEqual(['acceptance criteria: "d" is already replaced by "D2", so it is left as it is', 'acceptance criteria: "b" is not in the list, so nothing was removed'])
      })

      it('keeps the label of a labelled entry in the replacement it finds already applied', () => {
        const patch = { replace: [{ match: 'AC2: b', text: 'b, amended' }] }
        const once = mergeList('acceptance criteria', ['AC1: a', 'AC2: b'], patch, true)

        expect(once.next).toEqual(['AC1: a', 'AC2: b, amended'])
        expect(mergeList('acceptance criteria', once.next, patch, true).next).toEqual(once.next)
      })
    })

    it('records a replaced entry under the id it has in the list the patch produces', () => {
      const merged = mergeList('acceptance criteria', ['a', 'b', 'c'], { replace: [{ match: 'c', text: 'C2' }], remove: ['a'] }, true)

      expect(merged.next).toEqual(['b', 'C2'])
      expect(merged.edits).toEqual([
        { id: 'AC-2', kind: 'replaced' },
        { id: 'AC-1', kind: 'removed', was: 'a' }
      ])
    })

    it('refuses a replacement that opens with another label than the entry it replaces', () => {
      expect(() => mergeList('acceptance criteria', ['AC1: a', 'AC2: b'], { replace: [{ id: 'AC-2', text: 'AC5: b2' }] }, true)).toThrow(/replacement of AC-2 opens with the label AC-5/)
      expect(() => mergeList('acceptance criteria', ['one', 'two'], { replace: [{ id: 'AC-2', text: 'AC7: two' }] }, true)).toThrow(/replacement of AC-2 opens with the label AC-7/)
      expect(mergeList('acceptance criteria', ['AC1: a', 'AC2: b'], { replace: [{ id: 'AC-2', text: 'AC2: b2' }] }, true).next).toEqual(['AC1: a', 'AC2: b2'])
      // a list without ids has no label to confuse
      expect(mergeList('validation rules', ['AC1: a'], { replace: [{ index: 1, text: 'AC5: a2' }] }).next).toEqual(['AC5: a2'])
    })

    it('removes an entry once however many times the patch names it', () => {
      expect(mergeList('rules', ['a', 'b'], { remove: ['a', 'a'] }).next).toEqual(['b'])
      const merged = mergeList('acceptance criteria', ['AC1: x', 'AC2: y'], { remove: ['AC1: x', { id: 'AC-1' }, { id: 'AC-1' }] }, true)
      expect(merged.next).toEqual(['AC2: y'])
      expect(merged.edits).toEqual([{ id: 'AC-1', kind: 'removed', was: 'x' }])
    })

    it('records as added only what it appended, not an entry the list already held', () => {
      const merged = mergeList('acceptance criteria', ['one'], { add: ['one', 'two', 'two'] }, true)

      expect(merged.next).toEqual(['one', 'two'])
      expect(merged.edits).toEqual([{ id: 'AC-2', kind: 'added' }])
      expect(mergeList('acceptance criteria', ['one', 'two'], { add: ['one', 'two'] }, true).edits).toEqual([])
    })
  })
})

describe('applyChanges and revertChanges', () => {
  const changes: FrChanges = { title: 'New title', priority: 'P3', acceptanceCriteria: { add: ['A third one'] }, validationRules: [] }

  it('applies only what the patch names and leaves the rest of the FR alone', () => {
    const { after } = applyChanges(FR, changes)

    expect(after).toEqual({ ...FR, title: 'New title', priority: 'P3', acceptanceCriteria: [...FR.acceptanceCriteria!, 'A third one'], validationRules: [] })
    expect(FR.title).toBe('Routing adjustment')
  })

  it('reverts with the fields the patch names, as they were', () => {
    expect(revertChanges(FR, changes)).toEqual({ title: 'Routing adjustment', priority: 'P1', acceptanceCriteria: FR.acceptanceCriteria, validationRules: FR.validationRules })
  })

  it('leaves out a field the FR held no value for, which a patch cannot clear', () => {
    expect(revertChanges({ ...FR, description: undefined }, { description: 'New' })).toEqual({})
  })

  // #1056
  describe('the references', () => {
    it('merges a whole list, or an edit of the list the FR holds, and says what it could not do', () => {
      const { after, warnings } = applyChanges(FR, { urRefs: ['UR-AEX-3'], dsRefs: { add: ['DS-AEX-3'], remove: ['DS-AEX-1', 'DS-AEX-9'] }, tcRefs: [] })

      expect(after).toEqual({ ...FR, urRefs: ['UR-AEX-3'], dsRefs: ['DS-AEX-2', 'DS-AEX-3'], tcRefs: [] })
      expect(warnings).toEqual(['DS references: DS-AEX-9 is not in the list, so nothing was removed'])
    })

    it('leaves the references of a patch that names none', () => {
      expect(applyChanges(FR, { priority: 'P3' }).after).toMatchObject({ urRefs: FR.urRefs, dsRefs: FR.dsRefs, tcRefs: FR.tcRefs })
    })

    it('reverts them as whole lists, a copy of what the FR held, even for an edit', () => {
      const revert = revertChanges(FR, { urRefs: { add: ['UR-AEX-3'] }, tcRefs: [] })

      expect(revert).toEqual({ urRefs: ['UR-AEX-2'], tcRefs: ['TC-AEX-1'] })
      expect(revert.urRefs).not.toBe(FR.urRefs)
    })

    it('reverts the references of an FR that held none as an empty list, which a whole list accepts', () => {
      expect(revertChanges({ id: 'FR-1', title: 'T', urRefs: [] }, { urRefs: { add: ['UR-AEX-1'] } })).toEqual({ urRefs: [] })
    })
  })
})

describe('readFrPage', () => {
  const page = () => asRead(renderFrPage({ parentEpicPageId: 'v', fr: FR }), 'fr-page')

  it('reads back the FR, and the headings of its two tables, from the page the renderer wrote', () => {
    const read = readFrPage(page(), { id: FR.id, title: FR.title })

    expect('error' in read).toBe(false)
    if ('error' in read) return
    expect(read.item).toEqual(FR)
    expect(read.headings).toEqual({ summary: 'Summary', detail: 'FR-AEX-014 — Routing adjustment' })
  })

  it('reads a page of a bare FR as an FR with nothing in it', () => {
    const read = readFrPage(asRead(renderFrPage({ parentEpicPageId: 'v', fr: { id: 'FR-1', title: 'Bare' } })), { id: 'FR-1', title: 'Bare' })

    expect(read).toMatchObject({ item: { id: 'FR-1', title: 'Bare', acceptanceCriteria: [], validationRules: [], urRefs: [] } })
  })

  it('falls back on the title of the page when the table does not carry one', () => {
    const raw = page()
    for (const block of raw.blocks) if (block.rows?.[0]?.[0] === 'Field') block.rows = block.rows.filter((row) => row[0] !== 'Title')

    expect(readFrPage(raw, { id: FR.id, title: 'Title of the page' })).toMatchObject({ item: { title: 'Title of the page' } })
  })

  it('refuses a page without the Field/Value table, without the Summary table, or with a table under no heading', () => {
    const noDetail = page()
    noDetail.blocks = noDetail.blocks.filter((block) => block.rows?.[0]?.[0] !== 'Field')
    const noSummary = page()
    noSummary.blocks = noSummary.blocks.filter((block) => block.rows?.[0]?.[0] !== 'ID')
    const headless = page()
    headless.blocks = headless.blocks.filter((block) => block.kind !== 'heading')

    expect(readFrPage(noDetail, FR)).toEqual({ error: 'its page has no Field/Value table to amend' })
    expect(readFrPage(noSummary, FR)).toEqual({ error: 'its page has no Summary table, or no heading above it' })
    expect(readFrPage(headless, FR)).toEqual({ error: 'its Field/Value table has no heading above it' })
  })
})

describe('locateFr', () => {
  const fr = (id: string, pageId: string, version?: string) => ({
    id,
    area: 'aex',
    title: id,
    pageId,
    url: `https://example.test/${pageId}`,
    featurePageId: 'feature',
    featureTitle: 'Agent execution',
    version,
    versionPageId: version ? `v-${version}` : undefined,
    holderPageId: 'feature',
    holderTitle: 'Agent execution'
  })
  const tree = (frs: ReturnType<typeof fr>[]): SrsTree => ({ rootPageId: 'root', features: [], frs, conformance: [], unparsedPages: [] })

  it('finds an FR by its id, whatever the case', () => {
    expect(locateFr(tree([fr('FR-AEX-014', 'p14')]), 'fr-aex-014')).toMatchObject({ fr: { pageId: 'p14' } })
  })

  it('names the ids that no page carries, and the ones several carry', () => {
    const frs = tree([fr('FR-AEX-014', 'p14', 'v1'), fr('FR-AEX-014', 'p14b', 'v2')])

    expect(locateFr(frs, 'FR-AEX-001')).toEqual({ error: 'FR-AEX-001 is not an FR of this SRS: no FR page under its root carries that id.' })
    expect(locateFr(frs, 'FR-AEX-014')).toEqual({
      error: 'FR-AEX-014 is the id of 2 FR pages: "Agent execution" › "v1" (p14); "Agent execution" › "v2" (p14b). Name the one to change with "pageId".'
    })
  })

  it('takes the page the patch names among several, ignoring dashes in its id', () => {
    const frs = tree([fr('FR-AEX-014', 'aaaa-bbbb', 'v1'), fr('FR-AEX-014', 'cccc-dddd', 'v2')])

    expect(locateFr(frs, 'FR-AEX-014', 'ccccdddd')).toMatchObject({ fr: { pageId: 'cccc-dddd' } })
  })

  it('refuses a page that belongs to another FR or to none', () => {
    const frs = tree([fr('FR-AEX-014', 'p14'), fr('FR-AEX-013', 'p13')])

    expect(locateFr(frs, 'FR-AEX-014', 'p13')).toEqual({ error: 'page p13 is the page of FR-AEX-013, not of FR-AEX-014.' })
    expect(locateFr(frs, 'FR-AEX-014', 'elsewhere')).toEqual({ error: 'page elsewhere is not an FR page of this SRS.' })
  })
})
