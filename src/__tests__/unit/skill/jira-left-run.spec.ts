import { endLeftRun, LEFT, whileTested } from '../../helpers/jira-left-run'
import { newSite, type NewSite, writesOf } from '../../helpers/jira-new-project'
import { at, buildProvisionSandbox, type Provisioned, provisionOn } from '../../helpers/jira-provision-run'
import { removeSandbox, type Sandbox } from '../../helpers/jira-site-stub'

jest.setTimeout(120_000)

// What keeps a test of the provisioning that timed out away from the next one (#1645). Jest leaves such a test where it waits, which `loop` does here.
const CREATE = 'POST /rest/api/3/statuses'
let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildProvisionSandbox()
})
afterAll(() => removeSandbox(sandbox))

const run = (site: NewSite): Promise<Provisioned> => whileTested(sandbox, provisionOn(sandbox, site))

it('ends the run a test left, and the test starts no other one', async () => {
  let reached: () => void = () => undefined
  const going = new Promise<void>((resolve) => (reached = resolve))
  const first = at(newSite(), CREATE, () => reached())
  const second = newSite()
  const loop = (async () => {
    for (const site of [first, second]) await run(site)
  })()
  const outcome = loop.then(
    () => 'went to its end',
    (error: Error) => error.message
  )
  await going

  expect(await endLeftRun(sandbox)).toBe(true)
  const requests = first.world.writes.length
  expect(await outcome).toBe(LEFT)
  expect(writesOf(first)).not.toContain('POST workflows/update')
  expect(second.world.writes).toEqual([])

  // Nothing of it is left: the next run gets its own requests and no other, and the site of the first one gets none
  const next = newSite()
  const result = await run(next)
  expect(result).toMatchObject({ code: 0, report: { outcome: 'created' } })
  expect(result.requests.filter((request) => request === 'POST /rest/api/3/project')).toHaveLength(1)
  expect(first.world.writes).toHaveLength(requests)
})

it('does nothing after a test whose runs are over, whether they ended well or not', async () => {
  await run(newSite())
  expect(await endLeftRun(sandbox)).toBe(false)
  await expect(whileTested(sandbox, Promise.reject(new Error('of the run')))).rejects.toThrow('of the run')
  expect(await endLeftRun(sandbox)).toBe(false)
})
