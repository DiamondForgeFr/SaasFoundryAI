import { scenarioGroups } from '../../helpers/number-style-scenarios'
import { NumberStyleWorld } from '../../helpers/number-style-world'

/**
 * What the workflow, pull request and board scripts print and ask of `gh` and of the board adapter in number style (#1575, AC-1).
 *
 * The recording was taken before any script read `workflow.ticketKey`, so that moving the guards onto the ticket key grammar cannot change what a
 * project on GitHub sees without a difference here. A difference is a change of behaviour: read it, and never update the snapshot to make a refactoring
 * pass. An intended change of a message or of a guard updates it (`npx jest number-style -u`) in the commit that makes the change, where it is reviewed.
 */
const world = new NumberStyleWorld()

afterAll(() => world.cleanup())

describe.each(scenarioGroups(world))('number style: %s', (_group, scenarios) => {
  it.each(scenarios.map((scenario) => [scenario.name, scenario] as const))('%s', async (_name, scenario) => {
    expect(await world.run(scenario)).toMatchSnapshot()
  })
})
