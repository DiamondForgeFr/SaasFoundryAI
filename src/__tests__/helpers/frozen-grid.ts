/**
 * The shipped grid with the Claude Code candidates it named from #1516 to #1520: one candidate per tier, all six different, over three families.
 * The specs of the routing mechanism (ladder, windows, trials, moves, report) run on it, so a change of the shipped allocation rewrites none of
 * them. The allocation itself is held by `shipped-allocation.spec.ts` and `routing-grid.spec.ts`, which read the real file.
 *
 * A spec takes it with:
 *
 *   jest.mock('../../../harness/routing-grid.json', () => jest.requireActual('../../helpers/frozen-grid').frozenGrid())
 *
 * Nothing here imports the harness: the factory runs while the harness is loading the grid.
 */
export const FROZEN_CLAUDE_TIERS: Record<string, { model: string; effort: string }> = {
  light: { model: 'haiku', effort: 'medium' },
  edit: { model: 'haiku', effort: 'high' },
  build: { model: 'sonnet', effort: 'xhigh' },
  fix: { model: 'opus', effort: 'medium' },
  plan: { model: 'opus', effort: 'high' },
  terminal: { model: 'opus', effort: 'xhigh' }
}

export function frozenGrid(): unknown {
  const shipped = jest.requireActual('../../harness/routing-grid.json') as { tiers: Record<string, Record<string, unknown>> }
  const tiers = Object.fromEntries(Object.entries(shipped.tiers).map(([tier, candidates]) => [tier, { ...candidates, 'claude-code': { ...FROZEN_CLAUDE_TIERS[tier] } }]))
  return { ...shipped, tiers }
}
