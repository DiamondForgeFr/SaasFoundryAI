import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'

import type { Scenario } from './number-style-world'

/**
 * The two ways a project writes its tickets (#1575), for the specs of the workflow scripts.
 *
 * `keyed` turns a scenario of number-style-scenarios.ts into the same scenario of a project whose tickets are keys: ticket 42 is PROJ-42, `#42` is
 * `PROJ-42`, the branch, the commit, the title and the body lines follow, and the board is another tool than GitHub Projects. Pull request numbers and
 * the issues of another repository stay as they are. `canonical` then writes the tickets of both transcripts alike, so that the recording of number
 * style is also what a project with keys has to see.
 */
export const PROJECT_KEY = 'PROJ'
export const KEY_STYLE = { tool: 'jira', ticketKey: { style: 'key', projectKey: PROJECT_KEY } }

/** The board adapter of a project with keys: the double of number-style-world.ts, under the name the tool gives it. */
export const KEY_ADAPTER = '.claude/skills/sf-tool-jira/jira-cli.sh'
const FORWARD = '#!/bin/bash\nexec "$(dirname "$0")/../sf-tool-github-projects/github-projects-cli.sh" "$@"\n'

/** The checkout of the template, `feature/42-work` at `feat(#42): work`, as a project with keys names them. */
const KEY_CHECKOUT = [
  ['branch', '-m', 'feature/42-work', 'feature/PROJ-42-work'],
  ['commit', '--amend', '-qm', 'feat(PROJ-42): work'],
  ['push', '-q', 'origin', '--delete', 'feature/42-work'],
  ['push', '-q', '-u', 'origin', 'feature/PROJ-42-work']
]

/** The tickets of a text: `#42` that is no pull request and no issue of another repository, and the one or two numbers of a delivery branch. */
const keyedText = (text: string): string =>
  text
    .replace(/(?<!\w|pull request )#(?=\d)/g, 'PROJ-')
    .replace(/\b(feature|fix)\/(?=\d)/g, '$1/PROJ-')
    .replace(/-x-(?=\d)/g, '-x-PROJ-')

function keyedValue<T>(value: T): T {
  if (typeof value === 'string') return keyedText(value) as T
  if (Array.isArray(value)) return value.map(keyedValue) as T
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, keyedValue(item)])) as T
  return value
}

const isPullRequest = (argv: string[], index: number): boolean => argv[0] === 'sync-pr-review' || argv[index - 1] === '--pr'

/** The arguments that name a ticket, written alone (`42`), beside the texts that name one. */
const keyedArguments = (argv: string[]): string[] => argv.map((arg, index) => (/^\d+$/.test(arg) && !isPullRequest(argv, index) ? `PROJ-${arg}` : keyedText(arg)))

/** `STATUS_43` answers for ticket 43, and a parent or a child is `{"number":43}`: the board of a project with keys gives the key. */
const keyedEnv = (env: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).map(([name, value]) => [name.replace(/_(\d+)$/, '_PROJ_$1'), keyedText(value).replace(/"number":"?(\d+)"?/g, '"number":"PROJ-$1"')]))

/** A scenario written with keys already, in a project whose tickets are keys: its board, its manifest and the branch of PROJ-42. */
export const onKeys = (scenario: Scenario): Scenario => ({
  ...scenario,
  workflow: { ...KEY_STYLE, ...scenario.workflow },
  git: [...KEY_CHECKOUT, ...(scenario.git ?? [])],
  files: { [KEY_ADAPTER]: FORWARD, ...scenario.files }
})

export function keyed(scenario: Scenario): Scenario {
  return onKeys({
    ...scenario,
    argv: keyedArguments(scenario.argv),
    prs: scenario.prs?.map((pr) => keyedValue({ title: '[#42] Delivery', body: 'Resolves #42', ...pr })),
    rules: keyedValue(scenario.rules),
    env: scenario.env === undefined ? undefined : keyedEnv(scenario.env),
    git: keyedValue(scenario.git),
    event: keyedValue(scenario.event)
  })
}

/**
 * A transcript with its tickets, its commit ids and the name of its tool written the same way in both styles. Two things that differ by design are
 * written alike too: why GitHub links no ticket, and where create-pr reads the title (an issue of GitHub, or the board).
 */
export function canonical(transcript: string): string {
  const text = transcript
    .replace(/#?\bPROJ-(?=\d)/g, '#')
    .replace(/(?<![\w.#-])(?=(?:4|5|7|0?42|43|420)(?!\w|\.\w))/g, '#')
    // The two bootstrap scenarios are the only ones on tickets 1 and 2
    .replace(/(?<=(?:update-status|status|get-[a-z-]+|list-incomplete-children|progress|of) )(?=[12](?!\w|\.\w))/g, '#')
    .replace(/#<ticket>/g, '<ticket>')
    .replace(/targets "[^"]*", not the default branch, so GitHub links no ticket:|links no ticket, since GitHub knows none of this project:/g, '<GitHub links no ticket>:')
    .replace(/\b[0-9a-f]{40}\b/g, '<sha>')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,8}\b/g, '<sha>')
    .replace(/\bjira\b/g, 'github-projects')
  return /^\$ workflow-cli create-pr /.test(text) ? text.replace(/^(?:gh issue view|tool status) .*\n/gm, '').replace(/ of the thing\b/g, '') : text
}

/** The recording of number style, by the name Jest gives each entry. Read, never written. */
export function numberRecording(): Map<string, string> {
  const directory = path.join(__dirname, '../unit/skill/__snapshots__')
  const recorded = new Map<string, string>()
  for (const file of readdirSync(directory).filter((name) => name.startsWith('number-style.golden.'))) {
    const exports: Record<string, string> = {}
    runInNewContext(readFileSync(path.join(directory, file), 'utf8'), { exports })
    for (const [name, text] of Object.entries(exports)) recorded.set(name, text.replace(/^\n"/, '').replace(/"\n$/, ''))
  }
  return recorded
}
