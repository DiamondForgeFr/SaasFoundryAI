import { DEFAULT_CANDIDATES, parseCandidates } from '../../../../tests/bench/cli'
import { guaranteedTasks } from '../../../../tests/bench/estimate'

// #934 — how many complete tasks the budget is SURE to pay: the gate of the runner replayed on the plan, every run at its cap.

describe('the complete tasks a budget is sure to pay at the caps', () => {
  const candidates = parseCandidates(DEFAULT_CANDIDATES, '2')

  it('is five of twelve for a budget of 40 at the default caps: a row is 7.25 and each run holds back its cap plus 25 %', () => {
    const guarantee = guaranteedTasks({ candidates, tasks: 12, budget: '40', probeCapUsd: '0.10' })
    expect(guarantee).toEqual({ completeTasks: 5, partialRuns: 1, tasks: 12, spentAtCapsUsd: '38.85', holdsAll: false })
    // Five rows of 7.25 are 36.25 and the probe 0.10; the sixth row gets its first run (2.50 + 0.625 held back) and not its second.
    expect(guaranteedTasks({ candidates, tasks: 12, budget: '40' })).toMatchObject({ completeTasks: 5, partialRuns: 1, spentAtCapsUsd: '38.75' })
  })

  it('counts what is already spent on the computer for this ticket, pilots included', () => {
    expect(guaranteedTasks({ candidates, tasks: 12, budget: '40', alreadySpent: '20', probeCapUsd: '0.10' })).toMatchObject({ completeTasks: 2, partialRuns: 1 })
    expect(guaranteedTasks({ candidates, tasks: 12, budget: '40', alreadySpent: '39.95', probeCapUsd: '0.10' })).toMatchObject({ completeTasks: 0, partialRuns: 0, spentAtCapsUsd: '0' })
  })

  it('says the budget holds the whole plan when it does, and keeps the order of the plan when it does not', () => {
    expect(guaranteedTasks({ candidates, tasks: 2, budget: '40', probeCapUsd: '0.10' })).toMatchObject({ completeTasks: 2, partialRuns: 0, holdsAll: true })
    const small = guaranteedTasks({ candidates, tasks: 12, budget: '10', probeCapUsd: '0.10' })
    // A row is complete or it is the last one: 7.25 fits once, and the second row stops after the runs that still fit.
    expect(small.completeTasks).toBe(1)
    expect(small.partialRuns).toBeGreaterThanOrEqual(0)
    expect(small.partialRuns).toBeLessThan(candidates.length)
  })

  it('refuses a budget above the hard ceiling, like the runner', () => {
    expect(() => guaranteedTasks({ candidates, tasks: 12, budget: '41' })).toThrow(/above the hard ceiling/)
  })
})
