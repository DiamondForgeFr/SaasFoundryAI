import path from 'path'

import { spawnSync } from '../../helpers/bounded-child'
import { MOVES } from '../../helpers/jira-site-stub'

// FR-BRD-003 (#1577) — the moves `jira-cli.sh verify` asks of the Jira workflow, a function of the declared statuses alone (lib/verify.sh, under jq).
const LIB = path.resolve(__dirname, '../../../../scaffolds/skills-templates/tools/jira/lib')

function movesOf(statuses: string[]): [string, string][] {
  const script = `. "$SF_LIB/mapping.sh"\n. "$SF_LIB/project.sh"\n. "$SF_LIB/verify.sh"\njq -c "$JIRA_MOVES_JQ moves | map([.from.logical, .to.logical])"`
  const input = JSON.stringify(statuses.map((logical, index) => ({ logical, id: String(index + 1) })))
  const result = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', input, env: { ...process.env, SF_LIB: LIB } })
  expect(result.stderr).toBe('')
  return JSON.parse(result.stdout) as [string, string][]
}
const sorted = (moves: [string, string][]): string[] => moves.map(([from, to]) => `${from} -> ${to}`).sort()

describe('the moves of a workflow', () => {
  it.each([
    ['solo', ['Backlog', 'In Progress', 'AI Testing', 'In Review', 'Done']],
    ['team', ['Backlog', 'Ready', 'In Progress', 'AI Testing', 'Human Testing', 'In Review', 'Done']]
  ] as const)('%s: exactly the ones written by hand, each once', (preset, statuses) => {
    expect(sorted(movesOf([...statuses]))).toEqual(sorted(MOVES[preset]))
  })

  it('keeps the names of the manifest, and compares them with their case ignored', () => {
    expect(movesOf(['Backlog', 'In progress', 'AI testing', 'In review', 'Done'])).toContainEqual(['In review', 'AI testing'])
  })

  it('gives a custom workflow its sequence and the way back to the first status, and the other moves whose two statuses it declares', () => {
    expect(movesOf(['Ideas', 'Doing', 'Shipped'])).toEqual([
      ['Ideas', 'Doing'],
      ['Doing', 'Shipped'],
      ['Doing', 'Ideas'],
      ['Shipped', 'Ideas']
    ])
    expect(movesOf(['Ideas', 'In progress', 'QA', 'Done'])).toContainEqual(['In progress', 'Done'])
  })

  it('asks nothing of a workflow of one status', () => {
    expect(movesOf(['Done'])).toEqual([])
  })
})
