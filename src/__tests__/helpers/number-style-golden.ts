import { scenarioGroups } from './number-style-scenarios'
import { NumberStyleWorld, SCENARIO_LIMIT_MS } from './number-style-world'

/**
 * What the workflow, pull request and board scripts print and ask of `gh` and of the board adapter in number style (#1575, AC-1).
 *
 * The recording was taken before any script read `workflow.ticketKey`, so that moving the guards onto the ticket key grammar cannot change what a
 * project on GitHub sees without a difference here. A difference is a change of behaviour: read it, and never update the snapshot to make a refactoring
 * pass. An intended change of a message or of a guard updates it (`npx jest number-style --ci=false -u`) in the commit that makes the change, where it
 * is reviewed.
 *
 * The groups are spread over several spec files, `number-style.golden.<part>.spec.ts`, which Jest runs side by side.
 */
export function describeNumberStyle(groups: string[]): void {
  const world = new NumberStyleWorld()

  afterAll(() => world.cleanup())

  const recorded = scenarioGroups(world).filter(([group]) => groups.includes(group))
  if (recorded.length !== groups.length) throw new Error(`Unknown group of number style scenarios among: ${groups.join(', ')}`)

  describe.each(recorded)('number style: %s', (_group, scenarios) => {
    it.each(scenarios.map((scenario) => [scenario.name, scenario] as const))(
      '%s',
      async (_name, scenario) => {
        const own = expect.getState().currentTestName
        const transcript = await world.run(scenario)
        // A test that ran out of time goes on by itself: its assertion would be counted by the test running then, and fail that one too
        if (expect.getState().currentTestName === own) expect(transcript).toMatchSnapshot()
      },
      SCENARIO_LIMIT_MS
    )
  })
}
