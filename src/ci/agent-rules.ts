import type { CiResourceId } from '../types'
import type { PrReadyGate } from './pr-ready-gate'
import { CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL, isMachineLabel } from './resources'

/**
 * The AI testing status of the workflow skill names the check that makes a pull request ready and where it runs (#1418, FR-CIP-004,
 * DS-CIP-003). Steps 6 and 7 of that document sit between two markers, and what stands between them is rendered from the placement
 * (`resolvePrReadyGate`, the one reading the gate applies), so the rule and the refusal name the same check:
 *
 * | the check is placed on                               | the block says                                                                                     |
 * | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
 * | this computer, or nothing recorded                   | what the template ships: the local pipeline and the local statuses (the default, byte for byte)    |
 * | a machine an executor drives                         | the same, led by where the statuses must have run                                                  |
 * | `github`, or a machine registered as a runner        | wait for the required checks of the base branch; run no local pipeline for the gate                |
 * | nowhere that holds (a `state` issue of the reader)   | the gate refuses: run nothing in its place and tell the developer                                  |
 *
 * `sf agents refresh` (and the refresh of `sf update`) writes the block, so a change of placement reaches the instructions with the next
 * refresh; `sf ci policy set` says so. A project that records nothing, or places the check on this computer, gets the default back: the
 * block of a project is never anything but the render of its placement. The default is read from the template, not copied here, so it has
 * one source (`harness/ci-rules.ts`).
 *
 * Nothing the manifest holds is copied into the text but a resource label the reader validated (a label of letters, digits, `-` and `_`):
 * the instructions are read as instructions by every agent, so a free value of the manifest never gets in.
 */

export const CI_RULES_START = '<!-- saasfoundry:ci-rules:start -->'
export const CI_RULES_END = '<!-- saasfoundry:ci-rules:end -->'

/** The two documents that carry the block: the Solo preset's step 3 and the Team preset's step 4 differ in what follows the check. */
export type CiRulesVariant = 'solo' | 'team'

export interface CiRulesInput {
  /** The gate the placement gives (`resolvePrReadyGate`). */
  gate: PrReadyGate
  /** Where `ci.placement.agentTests` puts the agent's tests while coding; `null` when no resource can take them. */
  agentTests: CiResourceId | null
  variant: CiRulesVariant
}

/** The columns a rendered step wraps at: the `printWidth` of the project's Prettier (`proseWrap: always`), which formats the copy of this document the project's own hooks check. */
const WIDTH = 200

/** What a step says about the moment before the pull request leaves draft, and which commands refuse a head without the check. */
const STAGES: Record<CiRulesVariant, { before: string; refusers: string }> = {
  solo: { before: 'marking the PR ready', refusers: '`create-pr` (without `--draft`) and `ready-pr`' },
  team: { before: 'Human Testing', refusers: '`create-pr` (without `--draft`), `ready-pr` and the move to **Human Testing**' }
}

/**
 * The text between the markers of a document, or `undefined` when it has none (or has them out of order). A marker stands on a line of its
 * own with a blank line between it and the block: an HTML comment glued to a list item makes Prettier take the list apart.
 */
export function ciRulesBlockOf(content: string): string | undefined {
  const start = content.indexOf(CI_RULES_START)
  const end = content.indexOf(CI_RULES_END, start)
  if (start < 0 || end < 0) return undefined
  return content
    .slice(start + CI_RULES_START.length, end)
    .replace(/^\n\n?/, '')
    .replace(/\n\n?$/, '')
}

/** The document with `block` between its markers, a blank line on each side, or `undefined` when it has none. */
export function withCiRulesBlock(content: string, block: string): string | undefined {
  const start = content.indexOf(CI_RULES_START)
  const end = content.indexOf(CI_RULES_END, start)
  if (start < 0 || end < 0) return undefined
  return `${content.slice(0, start + CI_RULES_START.length)}\n\n${block}\n\n${content.slice(end)}`
}

/** Greedy wrap of a step, its continuation lines indented under the number; a code span is never split. */
function wrap(text: string, indent: string): string {
  const words = text.match(/(?:`[^`]*`|[^\s`])+/g) ?? []
  const lines: string[] = []
  let line = ''
  for (const word of words) {
    if (line !== '' && line.length + 1 + word.length > WIDTH) {
      lines.push(line)
      line = `${indent}${word}`
    } else line = line === '' ? word : `${line} ${word}`
  }
  if (line !== '') lines.push(line)
  return lines.join('\n')
}

/** A resource label as the text names it: `github` and `local` by their words, a machine by its label, which the reader has validated. */
function isNameable(resource: string): boolean {
  return resource === CI_RESOURCE_GITHUB || resource === CI_RESOURCE_LOCAL || isMachineLabel(resource)
}

/** The block of the document, rendered for the placement. `shippedDefault` is the block the template of the same document ships. */
export function renderCiRulesBlock(input: CiRulesInput, shippedDefault: string): string {
  const { gate } = input
  // a recorded placement that no longer holds, or a resource the text cannot name: the gate refuses, and so does the rule
  if (gate.stateIssues.length > 0 || !isNameable(gate.resource)) return renderUnplaced()
  if (gate.mode === 'forge') return renderForge(input)
  const lead = statusesLead(input)
  return lead === '' ? shippedDefault : `${wrap(lead, '')}\n\n${shippedDefault}`
}

const named = (resource: string): string => (resource === CI_RESOURCE_GITHUB ? 'GitHub' : resource === CI_RESOURCE_LOCAL ? 'this computer' : `\`${resource}\``)

/** The agent's tests while coding, when they are not where they were before the placement existed: where, and the key that says so. */
function agentTestsPart(agentTests: CiResourceId | null): string {
  if (agentTests === CI_RESOURCE_LOCAL) return ''
  if (agentTests === null || !isNameable(agentTests)) return 'no resource can take your tests while coding (`ci.placement.agentTests`)'
  return `your tests while coding are placed on ${named(agentTests)} (\`ci.placement.agentTests\`)`
}

/** What leads the steps of the statuses mode when the placement is not the default one: `''` when it is, and the template's own words stand. */
function statusesLead({ gate, agentTests }: CiRulesInput): string {
  const tests = agentTestsPart(agentTests)
  if (gate.fallback === undefined && gate.resource === CI_RESOURCE_LOCAL && tests === '') return ''
  let check: string
  if (gate.fallback !== undefined) check = 'the recorded placement of the pull-request-ready check cannot be used (`sf ci placement` says why), so it is checked on this computer'
  else if (gate.resource === CI_RESOURCE_LOCAL) check = 'the pull-request-ready check is placed on this computer (`ci.placement.prReady`)'
  else {
    check = `the pull-request-ready check is placed on \`${gate.resource}\`, a machine an executor drives (\`ci.placement.prReady\`): only a status that ran there counts (\`ran on ${gate.resource}\`), so publish none from this computer`
  }
  return `**Placement** (\`sf ci placement\`): ${[check, tests].filter((part) => part !== '').join('; ')}.`
}

/** The check runs on GitHub, or on a machine registered as a runner of the repository: wait for the forge, run no local pipeline for the gate. */
function renderForge({ gate, agentTests, variant }: CiRulesInput): string {
  const { before, refusers } = STAGES[variant]
  const runner = gate.via === 'runner'
  const key = runner ? gate.resource : CI_RESOURCE_GITHUB
  const where = runner ? `\`${gate.resource}\`, a self-hosted runner of the repository, where GitHub starts it` : 'GitHub'
  const tests = agentTestsPart(agentTests)
  const six =
    `6. **Wait for the pull-request-ready check on ${runner ? `\`${gate.resource}\`` : 'GitHub'}** before ${before}: the project placed it on ${where} (\`ci.placement.prReady\`: \`${key}\`; \`sf ci placement\`), ` +
    'so run no local pipeline for it (`molten ci run`, `npm run test:pre-push`) and publish no status. The gate reads the required status checks of the base branch for the exact pushed commit. ' +
    'The `pull_request` run of a draft defers the validation and does not count: start a run that validates the head (`gh workflow run <workflow> --ref <branch>`), then wait for it ' +
    `(\`gh run watch\`, \`gh pr checks <pr>\`).${tests === '' ? '' : ` Note that ${tests}.`} Record the run and the commit.`
  const seven =
    '7. **Make the required checks green** on the exact pushed commit: `workflow-cli.sh local-ci-gate <ticket>` runs the check the gate applies (the command keeps its name), and ' +
    `${refusers} refuse a head whose checks are not green and name the command to run. A fix or a rebase moves the head: run the checks again on it. ` +
    'A pull request from a fork always runs on GitHub-hosted runners, whatever is placed. The gate refuses while `sf ci placement` reports a `state` issue about the check, and when the placement cannot be read ' +
    'unless `.saasfoundry.json` puts the check on this computer. When the checks cannot be made green, stop and ask the developer: an escape hatch for the gate is theirs to apply (escape-hatches.md).'
  return `${wrap(six, '   ')}\n${wrap(seven, '   ')}`
}

/** The recorded placement does not hold: `ci.placement` is authoritative only while `sf ci placement` reports no `state` issue. */
function renderUnplaced(): string {
  const six =
    '6. **The pull-request-ready check cannot be placed.** The placement recorded in `.saasfoundry.json` no longer holds against the constraints of the CI, and `ci.placement` is authoritative only ' +
    'while `sf ci placement` reports no `state` issue. The gate refuses every head until it is fixed: run no pipeline in its place, name the issue to the developer, who runs ' +
    '`sf ci policy set fixed <resource>`.'
  const seven = '7. **Resume the validation** once `sf ci placement` reports no `state` issue: `sf agents refresh` then writes these steps again for the placement.'
  return `${wrap(six, '   ')}\n${wrap(seven, '   ')}`
}
