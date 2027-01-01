import { chmodSync, copyFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'

/**
 * The scripts that create a ticket, laid out as a project carries them (#1543).
 *
 * A ticket is created through `workflow-cli.sh create-ticket | create-subtask | create-epic`: the rules of the creation (rule 8, what a
 * ticket cannot be, the milestone of a child) are in `ticket-rules.sh` of the workflow skill, applied before the command reaches the board
 * adapter, which writes the board and refuses a creation that did not come through the workflow script. A spec that pins what a creation does
 * runs the real three files, byte for byte, in the folders the workflow script looks in: `<dir>/.claude/skills/sf-workflow/` and
 * `<dir>/.claude/skills/sf-tool-github-projects/`.
 */
const REPO_ROOT = path.resolve(__dirname, '../../..')
const WORKFLOW_SKILL = '.claude/skills/sf-workflow'
const BOARD_SKILL = '.claude/skills/sf-tool-github-projects'

/** Where a project keeps them, relative to its root. */
export const WORKFLOW_SCRIPT = `${WORKFLOW_SKILL}/workflow-cli.sh`
export const RULES_SCRIPT = `${WORKFLOW_SKILL}/ticket-rules.sh`
/** The ticket key grammar the workflow scripts load (#1575). */
export const TICKET_KEY_SCRIPT = `${WORKFLOW_SKILL}/lib/ticket-key.sh`
export const BOARD_SCRIPT = `${BOARD_SKILL}/github-projects-cli.sh`

/**
 * A `gh` that logs every call to `log` and answers what a creation asks: it knows the repository `FakeOrg/FakeRepo`, a project with a Backlog column, and
 * creates issue 12 under parent 42 (a parent with no milestone). No real ticket is ever created, edited or commented by a spec that runs the scripts.
 */
export const creationGhShim = (log: string): string => `#!/bin/bash
printf '%s\\n' "$*" >> '${log}'
case "$1 $2" in
  "repo view") echo "FakeOrg/FakeRepo" ;;
  "project view") echo '{"id":"PVT_FAKE"}' ;;
  "project field-list") echo '{"fields":[{"id":"PVTSSF_FAKE","name":"Status","options":[{"id":"opt_backlog","name":"Backlog"}]}]}' ;;
  "project item-add") echo "PVTI_NEW" ;;
  "project item-edit") echo '{"id":"PVTI_NEW"}' ;;
  "issue create") echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
  "issue view")
    case "$*" in
      *"--json id"*) echo "I_FAKE" ;;
      *) echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
    esac ;;
  "api repos/FakeOrg/FakeRepo/issues/42") echo "" ;;
  "api graphql") echo '{"data":{"addSubIssue":{"issue":{"number":42,"title":"p"},"subIssue":{"number":12,"title":"c"}}}}' ;;
  *) echo '{}' ;;
esac
`

export interface CreationScripts {
  /** `workflow-cli.sh`, the entry point of a creation. */
  workflow: string
  /** `ticket-rules.sh`, the rules it applies; absent from the folder when `rules` is false. */
  rules: string
  /** `github-projects-cli.sh`, the board adapter behind it. */
  board: string
}

/**
 * Copies the workflow script, its rules, the ticket key grammar, the catalogue of escape hatches and the GitHub Projects adapter into `dir`. `rules: false` leaves the rules
 * out, as a project whose workflow skill was refreshed in part would.
 */
export function installCreationScripts(dir: string, { rules = true }: { rules?: boolean } = {}): CreationScripts {
  const files = [WORKFLOW_SCRIPT, TICKET_KEY_SCRIPT, `${WORKFLOW_SKILL}/escape-hatches.md`, BOARD_SCRIPT]
  if (rules) files.push(RULES_SCRIPT)
  for (const relative of files) {
    mkdirSync(path.join(dir, path.dirname(relative)), { recursive: true })
    copyFileSync(path.join(REPO_ROOT, relative), path.join(dir, relative))
  }
  chmodSync(path.join(dir, WORKFLOW_SCRIPT), 0o755)
  chmodSync(path.join(dir, BOARD_SCRIPT), 0o755)
  return { workflow: path.join(dir, WORKFLOW_SCRIPT), rules: path.join(dir, RULES_SCRIPT), board: path.join(dir, BOARD_SCRIPT) }
}
