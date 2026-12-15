import { acId, formatAcChanges, normalizeAcId, parseAcChanges, readAcEntries, withoutAcChanges } from '../../../builders/srs/acceptance-criteria'

// #1445 — a page stores a criterion as text; an entry is known by its own label, else by its position
describe('acceptance criteria ids', () => {
  it.each([
    ['AC-2', 'AC-2'],
    ['AC2', 'AC-2'],
    ['ac 2', 'AC-2'],
    [' ac-12 ', 'AC-12']
  ])('reads %s as %s', (written, id) => {
    expect(normalizeAcId(written)).toBe(id)
  })

  it.each(['FR-2', 'AC-', 'AC-2b', 'ACL-2', 'second', ''])('does not read %p as an id', (written) => {
    expect(normalizeAcId(written)).toBeUndefined()
  })

  it('gives an entry the label it opens with, else its position, and keeps the label as written', () => {
    expect(readAcEntries(['AC1: first', 'AC-3 — third', 'plain', 'AC7. seventh', 'ACL entries are listed'])).toEqual([
      { id: 'AC-1', position: 1, labelled: true, text: 'AC1: first', prefix: 'AC1: ' },
      { id: 'AC-3', position: 2, labelled: true, text: 'AC-3 — third', prefix: 'AC-3 — ' },
      { id: 'AC-3', position: 3, labelled: false, text: 'plain', prefix: '' },
      { id: 'AC-7', position: 4, labelled: true, text: 'AC7. seventh', prefix: 'AC7. ' },
      { id: 'AC-5', position: 5, labelled: false, text: 'ACL entries are listed', prefix: '' }
    ])
    expect(acId(4)).toBe('AC-4')
  })
})

describe('the acceptance criteria a line lists', () => {
  const changes = [
    { id: 'AC-2', kind: 'replaced' as const },
    { id: 'AC-4', kind: 'removed' as const, was: 'It drops the lease, then retries' },
    { id: 'AC-18', kind: 'added' as const }
  ]

  it('is written as a closing bracket, and read back as it was written', () => {
    const bracket = formatAcChanges(changes)

    expect(bracket).toBe('[acceptance criteria: AC-2 replaced, AC-4 removed (was: "It drops the lease, then retries"), AC-18 added]')
    expect(parseAcChanges(`Amends FR-X — wording ${bracket}`)).toEqual(changes)
  })

  it('writes nothing when nothing changed, and reads nothing from a line without the bracket', () => {
    expect(formatAcChanges([])).toBe('')
    expect(parseAcChanges('Amends FR-X — wording')).toEqual([])
  })

  it('reads a bracket whoever wrote it, in the order it lists the criteria', () => {
    expect(parseAcChanges('Amends FR-X [acceptance criteria: AC-5 added, AC-1 replaced]')).toEqual([
      { id: 'AC-5', kind: 'added' },
      { id: 'AC-1', kind: 'replaced' }
    ])
  })

  it('takes a removed text that holds a quote, a bracket or a comma', () => {
    const removed = [{ id: 'AC-3', kind: 'removed' as const, was: 'It says "no", then [retries], twice' }]

    expect(parseAcChanges(formatAcChanges(removed))).toEqual(removed)
  })

  it('leaves the line without its bracket', () => {
    expect(withoutAcChanges(`Amends FR-X — wording ${formatAcChanges(changes)}`)).toBe('Amends FR-X — wording')
    expect(withoutAcChanges('Amends FR-X — wording')).toBe('Amends FR-X — wording')
  })
})
