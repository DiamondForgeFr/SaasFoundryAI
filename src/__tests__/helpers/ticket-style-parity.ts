import { scenarioGroups } from './number-style-scenarios'
import { NumberStyleWorld, SCENARIO_LIMIT_MS } from './number-style-world'
import { canonical, keyed, numberRecording } from './ticket-styles'

/**
 * A project whose tickets are keys gets the guards a project with numbers has (#1575, AC-2): every recorded scenario of a group runs again with keys,
 * and what it prints and asks is the recording, tickets aside. So each guard has here, in both styles, what it takes and what it refuses.
 *
 * `differs` names the scenarios whose answer is another one on purpose, each with its reason, a text the key transcript holds and one it does not.
 */
export interface Difference {
  why: string
  has: string[]
  hasNot?: string[]
}

export function describeParity(groups: string[], differs: Record<string, Difference>): void {
  const world = new NumberStyleWorld()
  const recording = numberRecording()

  afterAll(() => world.cleanup())

  const selected = scenarioGroups(world).filter(([group]) => groups.includes(group))
  const names = new Set(selected.flatMap(([, scenarios]) => scenarios.map((scenario) => scenario.name)))
  const unknown = Object.keys(differs).filter((name) => !names.has(name))
  if (selected.length !== groups.length || unknown.length > 0) throw new Error(`Unknown group or scenario among: ${[...groups, ...unknown].join(', ')}`)

  describe.each(selected)('tickets that are keys: %s', (group, scenarios) => {
    const run = scenarios.filter((scenario) => scenario.board !== 'real' && scenario.script !== 'board')
    it.each(run.map((scenario) => [scenario.name, scenario] as const))(
      '%s',
      async (name, scenario) => {
        const own = expect.getState().currentTestName
        const transcript = await world.run(keyed(scenario))
        if (expect.getState().currentTestName !== own) return
        // The doubles write a hash before whatever they are given; the scripts never put one before a key
        expect(transcript.replace(/✓ (?:Ticket|Comment recorded on) #PROJ-/g, '')).not.toMatch(/#PROJ-\d/)
        const recorded = recording.get(`number style: ${group} ${name} 1`)
        if (recorded === undefined) throw new Error(`No recording of number style for: ${name}`)
        if (name in differs) {
          const { has, hasNot = [] } = differs[name]
          expect(canonical(transcript)).not.toBe(canonical(recorded))
          for (const text of has) expect(transcript).toContain(text)
          for (const text of hasNot) expect(transcript).not.toContain(text)
        } else {
          expect(canonical(transcript)).toBe(canonical(recorded))
        }
      },
      SCENARIO_LIMIT_MS
    )
  })
}
