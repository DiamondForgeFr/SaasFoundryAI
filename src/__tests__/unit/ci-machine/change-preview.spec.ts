import { readCiPlacement } from '../../../ci/placement'
import { ciBlockWithMachine } from '../../../ci/placement-record'
import { machineChangeLines, machineChangeJson, machineChangePreview } from '../../../ci/machine/change-preview'

// #1420 (FR-CIP-006, NFR-CIP-003) — what recording a machine changes, shown before it is written: the fields of the machine that differ, and the kinds of
// work that would run somewhere else because of it. A new machine, or a machine whose trust or platform changed, can move a kind (the hard constraints
// walk the declared machines in order), and a move nobody was shown is a silent one.

const base = { version: '1.6.0', structure: 'cli', projectName: 'p' }
const machine = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', arch: 'arm64', trusted: false, ...extra })

/** The two readings of a manifest before and after the machine is recorded, as the command makes them. */
function readings(ci: Record<string, unknown> | undefined, next: Record<string, unknown>) {
  const before = readCiPlacement({ ...base, ...(ci === undefined ? {} : { ci }) }, { context: { visibility: 'private' } })
  const after = readCiPlacement({ ...base, ci: ciBlockWithMachine(ci, next.label as string, next) }, { context: { visibility: 'private' } })
  return { before, after }
}

const RELEASE_NEEDS_SECRETS = { needs: { release: { secrets: true } }, placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' } }

describe('machineChangePreview (#1420)', () => {
  describe('the machine', () => {
    it('lists every key of a machine that is new, from nothing', () => {
      const next = machine({
        trusted: true,
        commitment: { maxCores: 2, maxMemoryGb: 4, windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }], timezone: 'Europe/Paris', lowPriority: true }
      })
      const { before, after } = readings(undefined, next)
      const change = machineChangePreview(before, after, 'mac-mini')
      expect(change.isNew).toBe(true)
      expect(change.before).toBeNull()
      expect(change.fields.map((field) => [field.field, field.before, field.after])).toEqual([
        ['platform', null, 'macos arm64'],
        ['trusted', null, 'yes'],
        ['maxCores', null, '2'],
        ['maxMemoryGb', null, '4 GB'],
        ['windows', null, 'mon-fri 20:00-07:00'],
        ['timezone', null, 'Europe/Paris'],
        ['lowPriority', null, 'yes']
      ])
    })

    it('lists only what differs for a machine that is replaced', () => {
      const ci = { resources: { github: {}, local: {}, machines: [machine({ commitment: { maxCores: 4, maxDiskGb: 40 } })] } }
      const { before, after } = readings(ci, machine({ commitment: { maxCores: 2, maxDiskGb: 40, maxLoadPerCore: 0.7 } }))
      const change = machineChangePreview(before, after, 'mac-mini')
      expect(change.isNew).toBe(false)
      expect(change.fields.map((field) => [field.field, field.before, field.after])).toEqual([
        ['maxCores', '4', '2'],
        ['maxLoadPerCore', null, '0.7']
      ])
    })

    it('says nothing changed for an entry that is the same', () => {
      const ci = { resources: { github: {}, local: {}, machines: [machine({ commitment: { maxCores: 4 } })] } }
      const { before, after } = readings(ci, machine({ commitment: { maxCores: 4 } }))
      const change = machineChangePreview(before, after, 'mac-mini')
      expect(change.fields).toEqual([])
      expect(change.moves).toEqual([])
    })

    it('shows a key that goes away as a value that becomes nothing', () => {
      const ci = { resources: { github: {}, local: {}, machines: [machine({ commitment: { maxCores: 4, lowPriority: true } })] } }
      const { before, after } = readings(ci, machine({ commitment: { maxCores: 4 } }))
      expect(machineChangePreview(before, after, 'mac-mini').fields).toEqual([{ field: 'lowPriority', before: 'yes', after: null }])
    })

    it('shows the protected sites by label and threshold, and never an address', () => {
      const { before, after } = readings(
        undefined,
        machine({
          commitment: {
            protect: [
              { label: 'blog', maxResponseMs: 800 },
              { label: 'shop', maxResponseMs: 500 }
            ]
          }
        })
      )
      expect(machineChangePreview(before, after, 'mac-mini').fields.find((field) => field.field === 'protect')?.after).toBe('blog (under 800 ms) and shop (under 500 ms)')
    })

    it('says how a machine is driven only when it says so', () => {
      const { before, after } = readings(undefined, machine({ via: 'runner' }))
      expect(machineChangePreview(before, after, 'mac-mini').fields.find((field) => field.field === 'via')?.after).toBe('self-hosted runner')
    })

    it('throws on a machine the after-reading does not hold: a defect of the caller, never a state of the project', () => {
      const { before } = readings(undefined, machine())
      expect(() => machineChangePreview(before, before, 'mac-mini')).toThrow()
    })
  })

  describe('the placement', () => {
    it('moves nothing for a machine that no kind needs, and lists the four kinds unchanged', () => {
      const { before, after } = readings(undefined, machine())
      const change = machineChangePreview(before, after, 'mac-mini')
      expect(change.placement).toHaveLength(4)
      expect(change.moves).toEqual([])
    })

    it('shows a kind that no resource could take move onto a trusted machine that is added', () => {
      const ci = { resources: { github: {}, local: {}, machines: [] }, ...RELEASE_NEEDS_SECRETS }
      const { before, after } = readings(ci, machine({ trusted: true }))
      const change = machineChangePreview(before, after, 'mac-mini')
      expect(change.moves.map((move) => [move.kind, move.from, move.to])).toEqual([['release', null, 'mac-mini']])
    })

    it('shows no move for a machine that is not trusted, which the constraint refuses for that kind', () => {
      const ci = { resources: { github: {}, local: {}, machines: [] }, ...RELEASE_NEEDS_SECRETS }
      const { before, after } = readings(ci, machine({ trusted: false }))
      expect(machineChangePreview(before, after, 'mac-mini').moves).toEqual([])
    })

    it('shows a kind leave a machine that stops being trusted', () => {
      const ci = {
        resources: { github: { trusted: true }, local: {}, machines: [machine({ trusted: true })] },
        needs: { release: { secrets: true } },
        placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'mac-mini' }
      }
      const { before, after } = readings(ci, machine({ trusted: false }))
      const change = machineChangePreview(before, after, 'mac-mini')
      expect(change.moves.map((move) => [move.kind, move.from, move.to])).toEqual([['release', 'mac-mini', 'github']])
    })

    it('does not move a kind because a window or a cap changed', () => {
      const ci = { resources: { github: {}, local: {}, machines: [machine({ trusted: true })] }, ...RELEASE_NEEDS_SECRETS }
      const { before, after } = readings(ci, machine({ trusted: true, commitment: { maxCores: 1, windows: [{ days: ['sat'], from: '08:00', to: '10:00' }] } }))
      expect(machineChangePreview(before, after, 'mac-mini').moves).toEqual([])
    })
  })

  describe('what it prints', () => {
    it('says a machine is new, what is recorded beside its label, and that nothing moves', () => {
      const { before, after } = readings(undefined, machine({ commitment: { maxCores: 2 } }))
      const lines = machineChangeLines(machineChangePreview(before, after, 'mac-mini')).join('\n')
      expect(lines).toContain('Machine mac-mini: new')
      expect(lines).toContain('macos arm64, not trusted, 2 cores at most')
      expect(lines).toContain('No kind of work runs somewhere else because of it.')
    })

    it('shows what changed for a machine that is replaced, field by field', () => {
      const ci = { resources: { github: {}, local: {}, machines: [machine({ commitment: { maxCores: 4 } })] } }
      const { before, after } = readings(ci, machine({ commitment: { maxCores: 2 } }))
      const lines = machineChangeLines(machineChangePreview(before, after, 'mac-mini')).join('\n')
      expect(lines).toContain('Machine mac-mini: changes')
      expect(lines).toMatch(/cores\s+4 -> 2/)
    })

    it('names each kind that moves, and says the placement recorded in the manifest is not rewritten', () => {
      const ci = { resources: { github: {}, local: {}, machines: [] }, ...RELEASE_NEEDS_SECRETS }
      const { before, after } = readings(ci, machine({ trusted: true }))
      const lines = machineChangeLines(machineChangePreview(before, after, 'mac-mini')).join('\n')
      expect(lines).toMatch(/release builds\s+none\s+-> mac-mini/)
      expect(lines).toContain('sf ci policy set')
    })

    it('says an entry that is the same changes nothing', () => {
      const ci = { resources: { github: {}, local: {}, machines: [machine()] } }
      const { before, after } = readings(ci, machine())
      expect(machineChangeLines(machineChangePreview(before, after, 'mac-mini')).join('\n')).toContain('Machine mac-mini: already recorded as shown')
    })

    // #1421 (FR-CIP-007) — adding a machine proposes the new placement: the whole table, before and after, and where the machine could be used
    it('shows the placement of each kind, before and after, with the machine added', () => {
      const ci = { resources: { github: {}, local: {}, machines: [] }, ...RELEASE_NEEDS_SECRETS }
      const { before, after } = readings(ci, machine({ trusted: true }))
      const lines = machineChangeLines(machineChangePreview(before, after, 'mac-mini')).join('\n')
      expect(lines).toContain('The placement of each kind of work, before and after:')
      expect(lines).toMatch(/agent tests while coding\s+local\s+\(unchanged/)
      expect(lines).toMatch(/release builds\s+none\s+-> mac-mini/)
    })

    it('says where the machine could be used, for the kinds the constraints accept it for, and gives the command that records it', () => {
      const { before, after } = readings(undefined, machine({ trusted: true }))
      const change = machineChangePreview(before, after, 'mac-mini')
      expect(change.candidates.map((candidate) => [candidate.kind, candidate.accepted])).toEqual([
        ['agentTests', true],
        ['prReady', true],
        ['nightly', true],
        ['release', true]
      ])
      const lines = machineChangeLines(change).join('\n')
      expect(lines).toContain('mac-mini could take, under the constraints:')
      expect(lines).toContain('This command moves none of them.')
      expect(lines).toContain('sf ci policy set fixed mac-mini')
    })

    it('names the kinds a machine that is not trusted cannot take, with the constraint that refuses it', () => {
      const ci = { resources: { github: {}, local: {}, machines: [] }, ...RELEASE_NEEDS_SECRETS }
      const { before, after } = readings(ci, machine({ trusted: false }))
      const change = machineChangePreview(before, after, 'mac-mini')
      const release = change.candidates.find((candidate) => candidate.kind === 'release')
      expect(release?.accepted).toBe(false)
      expect(release?.reason).toMatch(/trusted/)
      expect(machineChangeLines(change).join('\n')).toMatch(/not release builds: .*trusted/)
    })

    it('says no kind could run on a machine that every constraint refuses, and proposes no command', () => {
      const ci = { resources: { github: {}, local: {}, machines: [] }, needs: { agentTests: { secrets: true }, prReady: { secrets: true }, nightly: { secrets: true }, release: { secrets: true } } }
      const { before, after } = readings(ci, machine({ trusted: false }))
      const change = machineChangePreview(before, after, 'mac-mini')
      expect(change.candidates.every((candidate) => !candidate.accepted)).toBe(true)
      const lines = machineChangeLines(change).join('\n')
      expect(lines).toContain('No kind of work could run on mac-mini under the constraints.')
      expect(lines).not.toContain('sf ci policy set fixed')
      expect(machineChangeJson(change)).not.toHaveProperty('policyCommand')
    })

    it('proposes nothing for a machine every kind it can take already runs on, and nothing for an entry that is the same', () => {
      const ci = {
        resources: { github: {}, local: {}, machines: [machine({ trusted: true })] },
        placement: { agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-mini' }
      }
      const { before, after } = readings(ci, machine({ trusted: true, commitment: { maxCores: 2 } }))
      const lines = machineChangeLines(machineChangePreview(before, after, 'mac-mini')).join('\n')
      expect(lines).toContain('Every kind of work the constraints accept mac-mini for already runs there.')
      expect(lines).not.toContain('sf ci policy set fixed')
      const same = readings(ci, machine({ trusted: true }))
      const unchanged = machineChangeLines(machineChangePreview(same.before, same.after, 'mac-mini')).join('\n')
      expect(unchanged).not.toContain('could take')
      expect(unchanged).not.toContain('The placement of each kind of work')
    })

    it('never changes the policy: the preview of an added machine moves no kind that a constraint did not move', () => {
      const { before, after } = readings(undefined, machine({ trusted: true }))
      const change = machineChangePreview(before, after, 'mac-mini')
      expect(change.moves).toEqual([])
      expect(after.policy).toEqual(before.policy)
    })

    it('has a JSON of the same facts: the fields, the moves, and never an address', () => {
      const { before, after } = readings(undefined, machine({ commitment: { protect: [{ label: 'blog', maxResponseMs: 800 }] } }))
      const json = machineChangeJson(machineChangePreview(before, after, 'mac-mini'))
      expect(json).toMatchObject({ label: 'mac-mini', isNew: true, moves: [] })
      expect((json.fields as unknown[]).length).toBeGreaterThan(0)
      expect(JSON.stringify(json)).not.toMatch(/https?:/)
    })

    it('has the candidates and the command in its JSON, so that a script reads where the machine could be used', () => {
      const { before, after } = readings(undefined, machine({ trusted: true }))
      const json = machineChangeJson(machineChangePreview(before, after, 'mac-mini'))
      expect(json.policyCommand).toBe('sf ci policy set fixed mac-mini')
      expect(json.candidates).toEqual([
        { kind: 'agentTests', label: 'agent tests while coding', runsOn: 'local', accepted: true },
        { kind: 'prReady', label: 'pull-request-ready check', runsOn: 'local', accepted: true },
        { kind: 'nightly', label: 'nightly full suites', runsOn: 'github', accepted: true },
        { kind: 'release', label: 'release builds', runsOn: 'github', accepted: true }
      ])
    })
  })
})
