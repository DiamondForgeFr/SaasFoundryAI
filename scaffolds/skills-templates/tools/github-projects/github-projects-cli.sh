#!/bin/bash

# GitHub Projects CLI - Single CLI with subcommands
# Usage: ./github-projects-cli.sh <command> [args...]
#
# Backend: GitHub Projects V2 (via `gh project` CLI). Status lives on the board,
# complexity lives as a label on the issue (convention: `complexity: <level>`).

set -e

# Every gh call targets the repository the project lives in: its `origin`
# remote. gh otherwise follows its own default repository, which a conventional
# `upstream` remote silently retargets — "Could not find issue #3", or a pull
# request opened against the upstream project (#840). An explicit GH_REPO wins.
if [[ -z "${GH_REPO:-}" ]]; then
  _sf_origin=$(git remote get-url origin 2>/dev/null || true)
  if [[ "$_sf_origin" =~ ^(git@|ssh://([^@/]+@)?)([^:/]+)[:/]([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)$ ]] \
    || [[ "$_sf_origin" =~ ^https?://([^@/]+@)?()([^/]+)/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)$ ]]; then
    _sf_host=${BASH_REMATCH[3]} _sf_owner=${BASH_REMATCH[4]} _sf_name=${BASH_REMATCH[5]%.git}
    if [[ "$_sf_host" == github.com ]]; then export GH_REPO="$_sf_owner/$_sf_name"; else export GH_REPO="$_sf_host/$_sf_owner/$_sf_name"; fi
  fi
  unset _sf_origin _sf_host _sf_owner _sf_name
fi

# Colors, only on a terminal and never when NO_COLOR is set (https://no-color.org, #1346): a tool that runs this
# script and reads its messages gets plain text. stdout and stderr are checked apart, since messages go to both:
# RED and the others colour what goes to stdout, ERR_RED and the others what goes to stderr.
RED='' GREEN='' YELLOW='' BLUE='' NC=''
if [[ -z "${NO_COLOR:-}" && -t 1 ]]; then
  RED='\033[0;31m' GREEN='\033[0;32m' YELLOW='\033[1;33m' BLUE='\033[0;34m' NC='\033[0m'
fi
ERR_RED='' ERR_GREEN='' ERR_YELLOW='' ERR_BLUE='' ERR_NC=''
if [[ -z "${NO_COLOR:-}" && -t 2 ]]; then
  ERR_RED='\033[0;31m' ERR_GREEN='\033[0;32m' ERR_YELLOW='\033[1;33m' ERR_BLUE='\033[0;34m' ERR_NC='\033[0m'
fi

# A refusal never teaches how to get past its guard. An escape hatch is the developer's to apply
# (the workflow skill's escape-hatches.md, ground rule 2), and a guard hook refuses an agent call that
# sets one. A refusal that used to print the hatch ends with this line instead: it names the guard, so
# that the matching section of the catalogue is easy to find, and sends the agent back to the developer.
# The workflow skill sits next to this tool skill; a project that runs this CLI without it gets the
# file's name only.
ESCAPE_HATCHES_DOC="the workflow skill's escape-hatches.md"
_sf_tool_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"
if [[ -n "$_sf_tool_dir" && -f "${_sf_tool_dir}/../sf-workflow/escape-hatches.md" ]]; then
  ESCAPE_HATCHES_DOC="$(cd "${_sf_tool_dir}/../sf-workflow" && pwd -P)/escape-hatches.md"
  ESCAPE_HATCHES_DOC="${ESCAPE_HATCHES_DOC#"$(pwd -P)"/}"
fi
unset _sf_tool_dir
developer_hatch_line() {
  echo "  If this guard cannot be satisfied, stop and ask the developer: an escape hatch is theirs to apply (${ESCAPE_HATCHES_DOC}, \"$1\")." >&2
}

# A delegated agent works in a worktree under .claude/worktrees/ or .codex/worktrees/ (#1106). It never applies
# an escape hatch and never marks a pull request ready: the developer, or the coordinating session, runs those
# from the primary checkout. The guard hook refuses the Bash calls that say so; this refusal holds against what a
# hook cannot read (a script, a variable, an encoded command) and on every host, as long as the command runs in
# the worktree. The same refusal is in workflow-cli.sh, which routes to this CLI.
in_delegated_worktree() {
  local where
  for where in "$(pwd -P)" "$(git rev-parse --show-toplevel 2>/dev/null || true)"; do
    case "$where/" in
      */.claude/worktrees/* | */.codex/worktrees/*) return 0 ;;
    esac
  done
  return 1
}

# refuse_in_delegated_worktree <command> [argument...]: exits 2 when the command applies a hatch or marks a pull
# request ready from a delegated worktree; returns 0 otherwise. The SRS hatch is the one transition-drafting sets
# itself, and the reason switches nothing off.
refuse_in_delegated_worktree() {
  local command=$1 var arg why=""
  shift
  in_delegated_worktree || return 0
  for var in $(compgen -v SF_WORKFLOW_BYPASS_); do
    [[ "$var" == "SF_WORKFLOW_BYPASS_REASON" || "$var" == "SF_WORKFLOW_BYPASS_SRS_GUARD" ]] && continue
    [[ "${!var}" == "1" ]] && why="an escape hatch is set in the environment"
  done
  for arg in "$@"; do
    [[ "$arg" == "--skip-local-ci" || "$arg" == "--skip-local-ci="* ]] && why="the local CI gate is skipped"
  done
  [[ "$command" == "ready-pr" ]] && why="the pull request is marked ready"
  [[ -z "$why" ]] && return 0
  echo -e "${ERR_RED}✗ ${command} refused: ${why}, and a delegated worktree never does that.${ERR_NC}" >&2
  echo "  This checkout is the worktree of a delegated agent. An escape hatch, and taking a pull request out of draft, belong to the developer or the coordinating session: they run it from the primary checkout." >&2
  echo "  Stop with the ticket in AI Testing, report this refusal and ask the developer." >&2
  exit 2
}

COMMAND=$1
shift || true

# ───────────────────────────────────────────────────────────────────────────
# Configuration
# ───────────────────────────────────────────────────────────────────────────

load_config() {
  if [ ! -f ".saasfoundry.json" ]; then
    echo -e "${ERR_RED}Error: .saasfoundry.json not found${ERR_NC}" >&2
    echo "This command must be run from the project root." >&2
    exit 1
  fi

  PROJECT_URL=$(jq -r '.workflow.projectUrl // empty' .saasfoundry.json)
  WORKING_BRANCH=$(jq -r '.workflow.workingBranch // "develop"' .saasfoundry.json)
  DELIVERY_TARGET_BRANCH=$(jq -r '.workflow.prTargetBranch // .workflow.workingBranch // "develop"' .saasfoundry.json)
  RELEASE_BRANCH=$(jq -r '.workflow.releaseBranch // .mainBranch // "master"' .saasfoundry.json)

  # Parse owner + project number from PROJECT_URL in one pass. Supported shapes:
  #   https://github.com/orgs/{owner}/projects/{number}
  #   https://github.com/users/{owner}/projects/{number}
  # On a non-matching / empty URL both fields stay empty — callers (notably
  # load_project_schema) already guard on that and surface a clear error.
  PROJECT_OWNER=""
  PROJECT_NUMBER=""
  if [ -n "$PROJECT_URL" ]; then
    local parsed
    parsed=$(echo "$PROJECT_URL" | sed -nE 's#^https?://github\.com/(orgs|users)/([^/]+)/projects/([0-9]+).*$#\2/\3#p')
    if [ -n "$parsed" ]; then
      PROJECT_OWNER=${parsed%/*}
      PROJECT_NUMBER=${parsed##*/}
    fi
  fi
}

# Schema cache — project id, status field id, and option ids rarely change
# (board-owner edits only) so they're safe to persist across script runs. Item
# states mutate constantly in a multi-dev board and MUST NEVER be cached here.
# On-disk shape:
#   { "projectId":"...", "statusFieldId":"...", "statusOptions":[{id,name},...] }
_SF_CACHE_DIR="${SF_CACHE_DIR:-/tmp/sf-workflow-cache-${USER:-anon}}"
_SF_CACHE_TTL="${SF_CACHE_TTL:-3600}"

_cache_path() {
  mkdir -p "$_SF_CACHE_DIR" 2>/dev/null || true
  echo "$_SF_CACHE_DIR/project-${PROJECT_OWNER}-${PROJECT_NUMBER}.json"
}

_cache_fresh() {
  local path=$1
  [ -f "$path" ] || return 1
  local mtime now
  # `stat -f %m` is BSD/macOS; on GNU/Linux `-f` formats the filesystem and
  # returns the mountpoint, which would crash the arithmetic below under set -e.
  # Branch on OSTYPE so each platform gets the right flag.
  if [[ "$OSTYPE" == "darwin"* ]] || [[ "$OSTYPE" == "freebsd"* ]] || [[ "$OSTYPE" == "openbsd"* ]]; then
    mtime=$(stat -f %m "$path" 2>/dev/null)
  else
    mtime=$(stat -c %Y "$path" 2>/dev/null)
  fi
  [[ "$mtime" =~ ^[0-9]+$ ]] || return 1
  now=$(date +%s)
  [ "$((now - mtime))" -lt "$_SF_CACHE_TTL" ]
}

# Populate PROJECT_ID, STATUS_FIELD_ID, STATUS_OPTIONS_JSON. Hits the cache
# when fresh (~0 API calls), otherwise refetches from the board and persists.
# Callers who previously used require_project + load_status_field should call
# this single entry point instead — it covers both.
load_project_schema() {
  load_config
  if [ -z "$PROJECT_OWNER" ] || [ -z "$PROJECT_NUMBER" ]; then
    echo -e "${ERR_RED}Error: workflow.projectUrl is missing or malformed in .saasfoundry.json${ERR_NC}" >&2
    echo "Expected: https://github.com/orgs/<owner>/projects/<number>" >&2
    exit 1
  fi

  local path
  path=$(_cache_path)
  if [ -z "${SF_CACHE_BUST:-}" ] && _cache_fresh "$path"; then
    PROJECT_ID=$(jq -r '.projectId // empty' "$path" 2>/dev/null)
    STATUS_FIELD_ID=$(jq -r '.statusFieldId // empty' "$path" 2>/dev/null)
    STATUS_OPTIONS_JSON=$(jq -c '.statusOptions // empty' "$path" 2>/dev/null)
    if [ -n "$PROJECT_ID" ] && [ -n "$STATUS_FIELD_ID" ] && [ -n "$STATUS_OPTIONS_JSON" ] && [ "$STATUS_OPTIONS_JSON" != "null" ]; then
      return 0
    fi
  fi

  PROJECT_ID=$(gh project view "$PROJECT_NUMBER" --owner "$PROJECT_OWNER" --format json 2>/dev/null | jq -r '.id // empty')
  if [ -z "$PROJECT_ID" ]; then
    echo -e "${ERR_RED}Error: Could not load project $PROJECT_NUMBER for owner $PROJECT_OWNER${ERR_NC}" >&2
    echo "Check that 'gh auth status' shows the 'project' scope." >&2
    exit 1
  fi

  local payload
  payload=$(gh project field-list "$PROJECT_NUMBER" --owner "$PROJECT_OWNER" --format json 2>/dev/null)
  STATUS_FIELD_ID=$(echo "$payload" | jq -r '.fields[] | select(.name == "Status") | .id')
  STATUS_OPTIONS_JSON=$(echo "$payload" | jq -c '.fields[] | select(.name == "Status") | .options')
  if [ -z "$STATUS_FIELD_ID" ] || [ "$STATUS_FIELD_ID" = "null" ]; then
    echo -e "${ERR_RED}Error: Project has no 'Status' field${ERR_NC}" >&2
    exit 1
  fi

  jq -n \
    --arg pid "$PROJECT_ID" \
    --arg fid "$STATUS_FIELD_ID" \
    --argjson opts "$STATUS_OPTIONS_JSON" \
    '{projectId:$pid, statusFieldId:$fid, statusOptions:$opts}' > "$path" 2>/dev/null || true
}

# Back-compat aliases so callers (and tests) don't have to rename everything.
# Both resolve through the cached schema loader.
require_project() { load_project_schema; }
load_status_field() { load_project_schema; }

# Return option id for a status name (case-insensitive).
# Usage: find_status_option_id "In progress"
find_status_option_id() {
  local name=$1
  echo "$STATUS_OPTIONS_JSON" | jq -r --arg s "$name" '
    .[] | select((.name | ascii_downcase) == ($s | ascii_downcase)) | .id
  ' | head -n1
}

# Resolve the current repo as "owner/name". Cached in-process to avoid repeat
# `gh repo view` calls within a single script invocation.
_GH_REPO_CACHE=""
get_repo_owner_name() {
  if [ -z "$_GH_REPO_CACHE" ] && [[ "${GH_REPO:-}" =~ ([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$ ]]; then
    _GH_REPO_CACHE=${BASH_REMATCH[1]}
  fi
  if [ -z "$_GH_REPO_CACHE" ]; then
    _GH_REPO_CACHE=$(gh repo view --json nameWithOwner --jq '.nameWithOwner' 2>/dev/null)
  fi
  echo "$_GH_REPO_CACHE"
}

# Single targeted GraphQL query that returns everything the skill needs about a
# ticket's relationship with the current project board. O(1) in board size — it
# traverses from the issue down to its projectItems rather than scanning the
# whole board. Emits a compact JSON object on stdout:
#   { "title": "...", "state": "OPEN"|"CLOSED", "itemId": "..." | null, "status": "In progress" | null }
# The itemId and status are null if the issue is not on the configured project
# board (identified by PROJECT_NUMBER).
query_project_item() {
  local ticket=$1
  local repo owner name
  repo=$(get_repo_owner_name)
  if [ -z "$repo" ]; then
    echo '{"title":"","state":"","itemId":null,"status":null}'
    return 1
  fi
  owner="${repo%/*}"
  name="${repo#*/}"

  local resp
  resp=$(gh api graphql \
    -f query='query($o:String!,$r:String!,$n:Int!){
      repository(owner:$o,name:$r){
        issue(number:$n){
          title
          state
          projectItems(first:10){
            nodes{
              id
              project{number}
              fieldValueByName(name:"Status"){
                ... on ProjectV2ItemFieldSingleSelectValue{ name }
              }
            }
          }
        }
      }
    }' \
    -F o="$owner" -F r="$name" -F "n=${ticket}" 2>/dev/null)

  if [ -z "$resp" ]; then
    echo '{"title":"","state":"","itemId":null,"status":null}'
    return 1
  fi

  echo "$resp" | jq -c --arg p "$PROJECT_NUMBER" '
    (.data.repository.issue // null) as $issue
    | if $issue == null then
        {title:"", state:"", itemId:null, status:null}
      else
        ([$issue.projectItems.nodes[]? | select(.project.number == ($p | tonumber))] | .[0] // null) as $pi
        | {
            title: ($issue.title // ""),
            state: ($issue.state // ""),
            itemId: ($pi.id // null),
            status: ($pi.fieldValueByName.name // null)
          }
      end
  '
}

# Return the Projects V2 item id for a ticket number, empty if not in project.
get_project_item_id() {
  local ticket=$1
  query_project_item "$ticket" | jq -r '.itemId // ""'
}

# Return the Status text for a ticket number, empty if not on the board.
get_ticket_status() {
  local ticket=$1
  query_project_item "$ticket" | jq -r '.status // ""'
}

# ───────────────────────────────────────────────────────────────────────────
# Skeleton body templates — kept byte-close to the TS renderers in
# src/builders/srs/templates/tickets/*.tpl.ts so a created issue has the same
# section shape regardless of whether it was spawned from a drafted SRS page
# (full renderer) or ad-hoc via --type (bash skeleton).
# ───────────────────────────────────────────────────────────────────────────

render_skeleton_body() {
  local type=$1
  local title=$2
  case "$type" in
    epic)
      cat <<EOF
## Goal

${title}

## Business Value

_Describe the business impact of this Epic._

## Dates

- **Start:** _Set on the board (custom field: Start date)._
- **End:** _Set on the board (custom field: End date)._

## Scope

### Included

_List what is in scope._

### Excluded

_List what is out of scope._

## Specifications

_Link the Epic SRS page here once the spec is published._

_No FR pages linked yet._

## Dependencies

_List upstream tickets or services this Epic depends on._

## Constraints

_List technical or business constraints._

## Assumptions

_List assumptions made while drafting this Epic._

## Definition of Done

_List the exit criteria for this Epic._
EOF
      ;;
    story)
      cat <<EOF
## Objective

Implement ${title}.

## Context (User Requirements)

_No UR references yet._

## Scope (Functional Requirements)

_List the FRs this Story covers._

## Acceptance Criteria

_No acceptance criteria yet._

## Specifications

- FR page: _Link the FR SRS page here once the spec is published._

## Dependencies

_List upstream tickets or services this Story depends on._

## Constraints

_List technical or business constraints._

## Design References

_No design references yet._
EOF
      ;;
    task)
      cat <<EOF
## Objective

Deliver ${title}.

## Context

_Describe the technical motivation or pre-existing state this Task changes._

## Scope

### Included

_List what is in scope._

### Excluded

_List what is out of scope._

## Completion Criteria

_No completion criteria yet._

## Specifications

_Link the SRS pages or external specs this Task implements._

## Dependencies

_List upstream tickets or services this Task depends on._

## Constraints

_List technical or business constraints._
EOF
      ;;
    issue)
      cat <<EOF
## Behavior observed

_Describe the actual buggy behavior._

## Expected Behavior

_Describe what should happen instead._

## Steps to Reproduce / Trigger Conditions

_List the steps or conditions that trigger the bug._

## Environment / Configuration

_List relevant environment details (OS, browser, version, flags…)._

## Impact / Severity

_Describe who/what is affected and how severely._

## Evidence / Data

_Attach logs, screenshots, or stack traces here._
EOF
      ;;
  esac
}

# ───────────────────────────────────────────────────────────────────────────
# Rule 8 (the workflow skill): the SRS ticket gate of create-ticket, create-subtask, create-epic
#
# On a project with tools.srs.backend set, a ticket that carries a product requirement (a story, an epic) comes from
# a drafted SRS page through the spawner. A ticket that maps to no SRS page passes when the project exempts its kind
# (#1380): tools.srs.ticketGate.exempt, written only by `sf srs ticket-gate`, absent means bug and internal-task. The
# kind is recorded on the ticket (srs-exempt: <kind>). A ticket that drafts the SRS (--drafting, #1455) passes as a case
# of its own: it carries its srs:* label from creation, so the drafting guards hold it. Neither is a hatch. Anything
# else needs the developer's --bypass-srs <reason>.
# ───────────────────────────────────────────────────────────────────────────

# srs_ticket_kind <type> [complexity] [internal]: what the gate sees. A bug is the bug report type (issue) or a task of
# complexity bug; an internal task is a task created with --internal (or the developer's --nature internal). A story or
# an epic is never exempt.
srs_ticket_kind() {
  case "$1" in
    issue) echo bug ;;
    task)
      if [ "${2:-}" = bug ]; then echo bug; elif [ "${3:-}" = internal ]; then echo internal-task; else echo task; fi
      ;;
    *) echo "$1" ;;
  esac
}

# srs_gate_refuses <kind> <bypass-reason>: 0 when rule 8 refuses the ticket. Sets SRS_BACKEND, and SRS_EXEMPT_KIND when
# the ticket passes as an exempt kind. Without the hatch, a list the CLI cannot read exempts nothing: the gate fails closed.
SRS_BACKEND="" SRS_EXEMPT_KIND=""
srs_gate_refuses() {
  [ -f ".saasfoundry.json" ] || return 1
  SRS_BACKEND=$(jq -r '.tools.srs.backend // empty' .saasfoundry.json)
  [ -n "$SRS_BACKEND" ] && [ -z "$2" ] || return 1
  if jq -e --arg kind "$1" '(.tools.srs.ticketGate.exempt // ["bug", "internal-task"]) | any(.[]; . == $kind)' .saasfoundry.json >/dev/null 2>&1; then
    SRS_EXEMPT_KIND=$1
    return 1
  fi
  return 0
}

# The end of every rule 8 refusal: what passes on this project, and who applies the hatch.
srs_gate_refusal_tail() {
  local exempt
  exempt=$(jq -r '(.tools.srs.ticketGate.exempt // ["bug", "internal-task"]) | if length == 0 then "nothing" else join(", ") end' .saasfoundry.json 2>/dev/null) || exempt="nothing"
  echo "" >&2
  echo "  This is a $1. Without an SRS page this project creates: ${exempt} (sf srs ticket-gate status)." >&2
  echo "  A bug is type issue or --complexity bug; an internal task is a task with --internal." >&2
  echo "  A ticket that drafts or amends the SRS is a task with --drafting <new|update>: it needs no SRS page." >&2
  developer_hatch_line "--bypass-srs <reason>"
  echo "  See .claude/skills/sf-workflow/SKILL.md → Critical rule 8." >&2
}

# ───────────────────────────────────────────────────────────────────────────
# Drafting tickets and internal tasks (#1455)
#
# A ticket that drafts or amends the SRS cannot come from an SRS page: it writes it. --drafting <new|update> creates it
# with its srs:new / srs:update label, applied by `gh issue create` itself, so no such ticket exists without the label
# that puts it under the drafting guards (update-status refuses it every testing and review status; transition-drafting
# drives it, and its spawning phase files the delivery tickets). --internal marks a task with the label `internal`: the
# kind internal-task, which passes rule 8 only when the project exempts it. Neither label is a nature label: `internal`
# skips no testing step, and nature:* stays the developer's.
# ───────────────────────────────────────────────────────────────────────────

INTERNAL_LABEL="internal"

# parse_drafting <value>: the srs:* label of a --drafting value, or an error naming the two that exist.
parse_drafting() {
  case "$1" in
    new | update) echo "srs:$1" ;;
    *)
      echo -e "${ERR_RED}Error: --drafting must be new (a new SRS page) or update (amend existing pages), got '$1'${ERR_NC}" >&2
      return 1
      ;;
  esac
}

# check_marker_options <type> <drafting-label> <internal> <bypass-reason>: refuse what a drafting or an internal ticket
# cannot be, before anything exists. Both are tasks; they are two cases, and neither needs the developer's hatch.
check_marker_options() {
  local type=$1 drafting=$2 internal=$3 bypass=$4 flag
  [ -n "$drafting" ] || [ "$internal" = 1 ] || return 0
  flag=$([ -n "$drafting" ] && echo "--drafting" || echo "--internal")
  if [ "$type" != task ]; then
    echo -e "${ERR_RED}Error: ${flag} makes a task (got '${type}'): use the type task${ERR_NC}" >&2
    return 1
  fi
  if [ -n "$drafting" ] && [ "$internal" = 1 ]; then
    echo -e "${ERR_RED}Error: --drafting and --internal are two kinds of ticket: give one${ERR_NC}" >&2
    return 1
  fi
  if [ -n "$bypass" ]; then
    echo -e "${ERR_RED}Error: ${flag} needs no --bypass-srs: rule 8 lets the ticket through on its own case${ERR_NC}" >&2
    return 1
  fi
}

# ensure_marker_label <label>: create the label on the repository when it is missing, quietly. The creation that
# follows applies it, and fails, creating nothing, when the label still does not exist.
ensure_marker_label() {
  case "$1" in
    srs:new) gh label create "srs:new" --color 3B82F6 --description "sf-srs: create a new Epic / FR spec from scratch" >/dev/null 2>&1 || true ;;
    srs:update) gh label create "srs:update" --color F97316 --description "sf-srs: existing SRS page must be updated" >/dev/null 2>&1 || true ;;
    "$INTERNAL_LABEL") gh label create "$INTERNAL_LABEL" --color C5DEF5 --description "Workflow: internal task, no user-visible change; not a nature label" >/dev/null 2>&1 || true ;;
  esac
}

# drafting_note <label>: the paragraph every drafting ticket body opens with.
drafting_note() {
  local what="drafts a new SRS page"
  [ "$1" = "srs:update" ] && what="amends existing SRS pages"
  echo "> SRS drafting ticket (\`$1\`): it ${what} and delivers no code. It moves with \`workflow-cli.sh transition-drafting <ticket> <ai-draft|human-review|spawning|done>\`, never through the testing statuses, and its spawning phase files the delivery tickets."
}

# drafting_body <label> <title> [body]: the body of a drafting ticket, the note first, then the body given or a skeleton.
drafting_body() {
  drafting_note "$1"
  echo ""
  if [ -n "${3:-}" ]; then
    printf '%s\n' "$3"
    return 0
  fi
  cat <<EOF
## Objective

$([ "$1" = "srs:update" ] && echo "Amend" || echo "Draft") the SRS for ${2}.

## SRS pages

_List the feature, version and FR pages this ticket writes or amends._

## Completion Criteria

- The pages are written through \`srs-cli.sh\` and approved by the developer (human-review).
- The delivery tickets are spawned from them (spawning).
EOF
}

# marker_rule_line <drafting-label>: what let a drafting ticket through rule 8, said on creation.
marker_rule_line() {
  [ -n "$1" ] || return 0
  echo "  (rule 8: SRS drafting ticket, $1: it writes the SRS, so it needs no SRS page; the drafting guards apply)"
}

# A ticket created as an exempt kind carries it as a comment, the audit trail of the gate. Best effort, like the bypass.
record_srs_exemption() {
  [ -n "$SRS_EXEMPT_KIND" ] || return 0
  gh issue comment "$1" --body "Created without an SRS source: \`srs-exempt: ${SRS_EXEMPT_KIND}\`, a kind the SRS ticket gate of this project exempts (\`sf srs ticket-gate status\`)." >/dev/null 2>&1 ||
    echo -e "${ERR_YELLOW}  The srs-exempt kind could not be recorded on #$1; record it by hand.${ERR_NC}" >&2
}

# ───────────────────────────────────────────────────────────────────────────
# Command: create-subtask
# ───────────────────────────────────────────────────────────────────────────

cmd_create_subtask() {
  if [ "$#" -lt 2 ]; then
    echo -e "${RED}Error: Missing arguments${NC}"
    echo "Usage: $0 create-subtask <parent-number> <title> [body] [--type <epic|story|task|issue>] [--milestone <name>] [--ui] [--internal] [--drafting <new|update>] [--bypass-srs <reason>]"
    exit 1
  fi

  # Separate positional args from the --bypass-srs and --type flags. Both
  # flags can appear anywhere in either --flag <value> or --flag=<value> form.
  # --type defaults to story (preserves current Story-shaped bodies).
  # --ui is a switch: it marks the subtask as a change of the user interface (#1305).
  # --internal and --drafting <new|update> mark a task subtask for rule 8 (#1455).
  # We accept up to three positional args (parent, title, body).
  local -a POSITIONAL=()
  local BYPASS_SRS_REASON=""
  local TICKET_TYPE="story"
  local MILESTONE=""
  local UI=0 INTERNAL=0 DRAFTING_LABEL=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --ui)
        UI=1
        shift
        ;;
      --internal)
        INTERNAL=1
        shift
        ;;
      --drafting)
        if [ -z "${2:-}" ] || [[ "${2}" == --* ]]; then
          echo -e "${ERR_RED}Error: --drafting requires new or update${ERR_NC}" >&2
          exit 1
        fi
        DRAFTING_LABEL=$(parse_drafting "$2") || exit 1
        shift 2
        ;;
      --milestone=*)
        MILESTONE="${1#--milestone=}"
        shift
        ;;
      --milestone)
        if [ -z "${2:-}" ] || [[ "${2}" == --* ]]; then
          echo -e "${ERR_RED}Error: --milestone requires a milestone name${ERR_NC}" >&2
          exit 1
        fi
        MILESTONE=$2
        shift 2
        ;;
      --bypass-srs=*)
        BYPASS_SRS_REASON="${1#--bypass-srs=}"
        if [ -z "$BYPASS_SRS_REASON" ]; then
          echo -e "${ERR_RED}Error: --bypass-srs= requires a reason (e.g. --bypass-srs=\"emergency hotfix\")${ERR_NC}" >&2
          exit 1
        fi
        shift
        ;;
      --bypass-srs)
        if [ -z "${2:-}" ] || [[ "${2}" == --* ]]; then
          echo -e "${ERR_RED}Error: --bypass-srs requires a reason (e.g. --bypass-srs \"emergency hotfix\")${ERR_NC}" >&2
          exit 1
        fi
        BYPASS_SRS_REASON=$2
        shift 2
        ;;
      --type=*)
        TICKET_TYPE="${1#--type=}"
        shift
        ;;
      --type)
        if [ -z "${2:-}" ] || [[ "${2}" == --* ]]; then
          echo -e "${ERR_RED}Error: --type requires a value (epic|story|task|issue)${ERR_NC}" >&2
          exit 1
        fi
        TICKET_TYPE=$2
        shift 2
        ;;
      *)
        POSITIONAL+=("$1")
        shift
        ;;
    esac
  done

  case "$TICKET_TYPE" in
    epic|story|task|issue) ;;
    *)
      echo -e "${ERR_RED}Error: --type must be one of: epic, story, task, issue (got '${TICKET_TYPE}')${ERR_NC}" >&2
      exit 1
      ;;
  esac

  if [ "${#POSITIONAL[@]}" -lt 2 ]; then
    echo -e "${RED}Error: Missing arguments${NC}"
    echo "Usage: $0 create-subtask <parent-number> <title> [body] [--type <epic|story|task|issue>] [--milestone <name>] [--ui] [--internal] [--drafting <new|update>] [--bypass-srs <reason>]"
    exit 1
  fi
  check_marker_options "$TICKET_TYPE" "$DRAFTING_LABEL" "$INTERNAL" "$BYPASS_SRS_REASON" || exit 1

  PARENT_NUMBER="${POSITIONAL[0]}"
  TITLE="${POSITIONAL[1]}"
  BODY="${POSITIONAL[2]:-}"
  # Native sub-issue linking (addSubIssue mutation below) makes the parent
  # relationship visible in the GitHub UI on its own — no need for a textual
  # `[Parent #N]` title prefix anymore. Native Issue Type chips
  # (sf-epic/sf-story/sf-task/sf-issue) replace the old `[EPIC]`/`[STORY]`
  # markers via assign-type. The `sf-` prefix avoids collisions with vanilla
  # Epic/Story/Task types defined elsewhere in the org and sidesteps the
  # "Issue" reserved-name constraint.
  FULL_TITLE="${TITLE}"

  # If no body was supplied, render a type-specific skeleton so the created
  # issue lands with the right section shape instead of an empty body.
  # Kept inline (no TS dependency) so the CLI stays pure-bash.
  if [ -n "$DRAFTING_LABEL" ]; then
    BODY=$(drafting_body "$DRAFTING_LABEL" "$TITLE" "$BODY")
  elif [ -z "$BODY" ]; then
    BODY=$(render_skeleton_body "$TICKET_TYPE" "$TITLE")
  fi

  # Rule 8 — on an SRS project, a feature subtask flows through `srs-cli.sh spawn`
  # so it inherits an SRS page; a bug (--type issue) passes when the project
  # exempts it (srs_gate_refuses), and so does a task created with --internal. A
  # drafting subtask writes the SRS: it passes on its own case. Any other task
  # subtask is the kind `task`, exempt only when the developer widened the gate to it.
  local SRS_KIND
  SRS_KIND=$(srs_ticket_kind "$TICKET_TYPE" "" "$([ "$INTERNAL" = 1 ] && echo internal)")
  if [ -z "$DRAFTING_LABEL" ] && srs_gate_refuses "$SRS_KIND" "$BYPASS_SRS_REASON"; then
    echo -e "${ERR_RED}✗ Rule 8: this project has SRS enabled (tools.srs.backend=${SRS_BACKEND}).${ERR_NC}" >&2
    echo "  Feature subtasks must be spawned from a drafted SRS page via:" >&2
    echo "    .claude/skills/sf-srs/scripts/srs-cli.sh spawn --ticket <parent> --epic <page-url>" >&2
    srs_gate_refusal_tail "$SRS_KIND"
    exit 2
  fi

  echo -e "${YELLOW}Creating subtask for parent issue #${PARENT_NUMBER}...${NC}"
  if [ -n "$BYPASS_SRS_REASON" ]; then
    printf '%b  (bypassing rule 8 — reason: %s)%b\n' "${BLUE}" "${BYPASS_SRS_REASON}" "${NC}"
  fi
  [ -z "$SRS_EXEMPT_KIND" ] || echo "  (rule 8: srs-exempt: ${SRS_EXEMPT_KIND}, no SRS page needed)"
  marker_rule_line "$DRAFTING_LABEL"

  PARENT_NODE_ID=$(gh issue view "$PARENT_NUMBER" --json id --jq ".id" 2>/dev/null)
  if [ -z "$PARENT_NODE_ID" ]; then
    echo -e "${RED}Error: Could not find parent issue #${PARENT_NUMBER}${NC}"
    exit 1
  fi

  # The drafting or internal label is applied by the creation itself: no such subtask exists without it
  local -a MARKER_ARGS=()
  local MARKER_LABEL=$DRAFTING_LABEL
  [ "$INTERNAL" = 1 ] && MARKER_LABEL=$INTERNAL_LABEL
  if [ -n "$MARKER_LABEL" ]; then
    ensure_marker_label "$MARKER_LABEL"
    MARKER_ARGS=(--label "$MARKER_LABEL")
  fi

  # Same rule as the push in create-pr (#603): a step whose failure changes the outcome is
  # read. `set -e` aborts on a failing substitution, but says nothing — and a create-subtask
  # that dies here leaves the operator believing a ticket exists.
  CREATE_STATUS=0
  if [ -n "$BODY" ]; then
    ISSUE_URL=$(gh issue create --title "$FULL_TITLE" --body "$BODY" ${MARKER_ARGS[@]+"${MARKER_ARGS[@]}"}) || CREATE_STATUS=$?
  else
    ISSUE_URL=$(gh issue create --title "$FULL_TITLE" ${MARKER_ARGS[@]+"${MARKER_ARGS[@]}"}) || CREATE_STATUS=$?
  fi
  if [ "$CREATE_STATUS" -ne 0 ] || [ -z "$ISSUE_URL" ]; then
    echo -e "${ERR_RED}✗ Could not create the issue (gh exit ${CREATE_STATUS}). No subtask exists.${ERR_NC}" >&2
    exit 1
  fi

  CHILD_NUMBER=$(echo "$ISSUE_URL" | grep -o '[0-9]*$')
  if [ -z "$CHILD_NUMBER" ]; then
    echo -e "${ERR_RED}✗ The issue was created but its number could not be read from:${ERR_NC}" >&2
    echo -e "  ${ISSUE_URL}" >&2
    echo -e "  It exists and is usable; it is not linked to #${PARENT_NUMBER}." >&2
    exit 1
  fi
  record_srs_bypass "$CHILD_NUMBER" "$BYPASS_SRS_REASON"
  record_srs_exemption "$CHILD_NUMBER"

  VIEW_STATUS=0
  CHILD_NODE_ID=$(gh issue view "$CHILD_NUMBER" --json id --jq ".id") || VIEW_STATUS=$?
  if [ "$VIEW_STATUS" -ne 0 ] || [ -z "$CHILD_NODE_ID" ]; then
    echo -e "${ERR_RED}✗ Issue #${CHILD_NUMBER} was created but could not be read back (gh exit ${VIEW_STATUS}).${ERR_NC}" >&2
    echo -e "  It is not linked to #${PARENT_NUMBER}. GitHub's issue index lags a few seconds — retrying usually works." >&2
    exit 1
  fi

  RESULT=$(gh api graphql -H "GraphQL-Features: sub_issues" \
    -f query="mutation {
      addSubIssue(input: {
        issueId: \"$PARENT_NODE_ID\"
        subIssueId: \"$CHILD_NODE_ID\"
      }) {
        issue { number title }
        subIssue { number title }
      }
    }" 2>&1)

  if echo "$RESULT" | jq -e '.data.addSubIssue' > /dev/null 2>&1; then
    echo -e "${GREEN}✓ Subtask #${CHILD_NUMBER} linked to parent #${PARENT_NUMBER}${NC}"
    echo "Issue URL: $(gh issue view "$CHILD_NUMBER" --json url --jq ".url")"
  else
    echo -e "${RED}Error: Failed to link subtask${NC}"
    echo "$RESULT"
    exit 1
  fi

  # Auto-assign the native GitHub Issue Type matching --type. Best-effort: a
  # missing type (org doesn't have it yet) or a missing org-admin scope must
  # not break subtask creation — the chip is cosmetic, the parent link is
  # already in place. Skip silently when workflow.issueTypes isn't declared.
  local declared_types
  declared_types=$(jq -r '(.workflow.issueTypes // []) | length' .saasfoundry.json 2>/dev/null)
  if [ "${declared_types:-0}" != "0" ]; then
    local target_type
    case "$TICKET_TYPE" in
      epic)   target_type="sf-epic" ;;
      story)  target_type="sf-story" ;;
      task)   target_type="sf-task" ;;
      issue)  target_type="sf-issue" ;;  # `sf-` prefix avoids the GitHub-reserved "Issue" name
    esac
    if [ -n "$target_type" ]; then
      "$0" assign-type "$CHILD_NUMBER" "$target_type" 2>/dev/null || \
        echo -e "${YELLOW}  (issue type '${target_type}' not assigned — run 'ensure-issue-types' or assign manually)${NC}"
    fi
  fi

  # A child joins its parent's milestone (#617): one created during release work used to
  # be invisible to that release. --milestone picks another. The child already exists and
  # is linked, so a failed assignment is reported with the command to rerun, not fatal.
  local milestone_source="--milestone"
  if [ -z "$MILESTONE" ]; then
    MILESTONE=$(gh issue view "$PARENT_NUMBER" --json milestone --jq '.milestone.title // empty' 2>/dev/null) || MILESTONE=""
    milestone_source="inherited from #${PARENT_NUMBER}"
  fi
  if [ -n "$MILESTONE" ]; then
    if "$0" milestone assign "$CHILD_NUMBER" "$MILESTONE" >/dev/null 2>&1; then
      echo -e "${GREEN}✓ #${CHILD_NUMBER} → milestone \"${MILESTONE}\" (${milestone_source})${NC}"
    else
      echo -e "${ERR_YELLOW}⚠ #${CHILD_NUMBER} is not on milestone \"${MILESTONE}\" (${milestone_source}). Assign it with:${ERR_NC}" >&2
      echo "    $0 milestone assign ${CHILD_NUMBER} \"${MILESTONE}\"" >&2
    fi
  fi

  # --ui (#1305): the marker is what makes update-status ask for a mockup validation. A subtask that
  # exists without it would reach review unguarded, so a failure is an error naming the command that
  # finishes it, not a warning.
  if [ "$UI" = 1 ]; then
    if ! "$0" set-ui "$CHILD_NUMBER"; then
      echo -e "${ERR_RED}✗ Subtask #${CHILD_NUMBER} exists, but the ui marker could not be set — finish it with:${ERR_NC}" >&2
      echo "    $0 set-ui ${CHILD_NUMBER}" >&2
      exit 1
    fi
  fi
}


# ───────────────────────────────────────────────────────────────────────────
# Command: create-epic — create a top-level Epic (no parent)
#
# An Epic is the top of the hierarchy: it has no parent, so `create-subtask`
# cannot express it. Overloading that command with an optional parent would put
# a "no parent" branch inside a function whose entire job is linking a child to
# one, and leave a name that lies. A distinct verb keeps both honest.
#
# Used by `sf srs spawn` to guarantee the `<feature> - <version>` naming that the
# agent used to have to remember — see #517.
# ───────────────────────────────────────────────────────────────────────────

cmd_create_epic() {
  local TITLE=""
  local BODY=""
  local BYPASS_SRS_REASON=""
  local POSITIONAL=()

  while [ $# -gt 0 ]; do
    case "$1" in
      --bypass-srs)
        if [ -z "${2:-}" ]; then
          echo -e "${ERR_RED}Error: --bypass-srs requires a reason${ERR_NC}" >&2
          exit 1
        fi
        BYPASS_SRS_REASON="$2"
        shift 2
        ;;
      *)
        POSITIONAL+=("$1")
        shift
        ;;
    esac
  done

  TITLE="${POSITIONAL[0]:-}"
  BODY="${POSITIONAL[1]:-}"

  if [ -z "$TITLE" ]; then
    echo "Usage: $0 create-epic <title> [body] [--bypass-srs <reason>]" >&2
    exit 1
  fi

  # Rule 8 — an Epic holds stories, so it is never an exempt kind: on an SRS
  # project it flows from a drafted SRS version page, or the developer's hatch.
  if srs_gate_refuses epic "$BYPASS_SRS_REASON"; then
    echo -e "${ERR_RED}✗ Rule 8: this project has SRS enabled (tools.srs.backend=${SRS_BACKEND}).${ERR_NC}" >&2
    echo "  Epics are spawned from a drafted SRS version page via:" >&2
    echo "    sf srs spawn --epic <feature-url> --version <version>" >&2
    srs_gate_refusal_tail epic
    exit 2
  fi

  if [ -z "$BODY" ]; then
    BODY=$(render_skeleton_body "epic" "$TITLE")
  fi

  echo -e "${YELLOW}Creating Epic...${NC}"
  if [ -n "$BYPASS_SRS_REASON" ]; then
    printf '%b  (bypassing rule 8 — reason: %s)%b\n' "${BLUE}" "${BYPASS_SRS_REASON}" "${NC}"
  fi

  local ISSUE_URL EPIC_NUMBER CREATE_STATUS
  CREATE_STATUS=0
  ISSUE_URL=$(gh issue create --title "$TITLE" --body "$BODY") || CREATE_STATUS=$?
  if [ "$CREATE_STATUS" -ne 0 ] || [ -z "$ISSUE_URL" ]; then
    echo -e "${ERR_RED}✗ Could not create the epic (gh exit ${CREATE_STATUS}). Nothing was created.${ERR_NC}" >&2
    exit 1
  fi
  EPIC_NUMBER=$(echo "$ISSUE_URL" | grep -o '[0-9]*$')

  if [ -z "$EPIC_NUMBER" ]; then
    echo -e "${ERR_RED}Error: could not determine the created issue number${ERR_NC}" >&2
    exit 1
  fi

  echo -e "${GREEN}✓ Epic #${EPIC_NUMBER} created${NC}"
  echo "Issue URL: $ISSUE_URL"
  record_srs_bypass "$EPIC_NUMBER" "$BYPASS_SRS_REASON"

  # Best-effort type chip, same policy as create-subtask: a missing org type must
  # not fail the creation — the issue exists and is usable either way.
  local declared_types
  declared_types=$(jq -r '(.workflow.issueTypes // []) | length' .saasfoundry.json 2>/dev/null)
  if [ "${declared_types:-0}" != "0" ]; then
    "$0" assign-type "$EPIC_NUMBER" "sf-epic" 2>/dev/null || \
      echo -e "${YELLOW}  (issue type 'sf-epic' not assigned — run 'ensure-issue-types' or assign manually)${NC}"
  fi
}

# ───────────────────────────────────────────────────────────────────────────
# Command: create-ticket — a top-level Story / Task / Issue, ready for the workflow
#
# create-subtask needs a parent and create-epic makes the grouper, so the first ticket
# of a project, or any standalone one, had no guarded path: `gh issue create`, then the
# board, the type and the labels by hand (#832). This verb leaves the ticket where every
# later command expects it: on the board in Backlog, typed and labelled.
# ───────────────────────────────────────────────────────────────────────────

cmd_create_ticket() {
  local usage="Usage: $0 create-ticket <story|task|issue> <title> [--body-file <file>] [--complexity <bug|low|medium|complex>] [--nature <user-facing|internal>] [--milestone <name>] [--ui] [--internal] [--drafting <new|update>] [--bypass-srs <reason>]"
  local -a POSITIONAL=()
  local BODY_FILE="" COMPLEXITY="" NATURE="" MILESTONE="" BYPASS_SRS_REASON="" UI=0 INTERNAL=0 DRAFTING="" DRAFTING_LABEL=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --ui)
        UI=1
        shift
        ;;
      --internal)
        INTERNAL=1
        shift
        ;;
      --body-file | --complexity | --nature | --milestone | --bypass-srs | --drafting)
        if [ -z "${2:-}" ] || [[ "${2}" == --* ]]; then
          echo -e "${ERR_RED}Error: $1 requires a value${ERR_NC}" >&2
          echo "$usage" >&2
          exit 1
        fi
        case "$1" in
          --body-file) BODY_FILE=$2 ;;
          --complexity) COMPLEXITY=$2 ;;
          --nature) NATURE=$2 ;;
          --milestone) MILESTONE=$2 ;;
          --bypass-srs) BYPASS_SRS_REASON=$2 ;;
          --drafting) DRAFTING=$2 ;;
        esac
        shift 2
        ;;
      --*)
        echo -e "${ERR_RED}Error: unknown create-ticket option '$1'${ERR_NC}" >&2
        echo "$usage" >&2
        exit 1
        ;;
      *)
        POSITIONAL+=("$1")
        shift
        ;;
    esac
  done

  if [ "${#POSITIONAL[@]}" -ne 2 ] || [ -z "${POSITIONAL[1]}" ]; then
    echo "$usage" >&2
    exit 1
  fi
  local TICKET_TYPE=${POSITIONAL[0]} TITLE=${POSITIONAL[1]}
  # Everything is checked before the issue exists: a refused option must not leave a ticket behind
  case "$TICKET_TYPE" in
    story | task | issue) ;;
    epic)
      echo -e "${ERR_RED}Error: an Epic owns no PR and groups other tickets: use create-epic${ERR_NC}" >&2
      exit 1
      ;;
    *)
      echo -e "${ERR_RED}Error: the ticket type must be story, task or issue (got '${TICKET_TYPE}')${ERR_NC}" >&2
      exit 1
      ;;
  esac
  case "$COMPLEXITY" in
    "" | bug | low | medium | complex) ;;
    *)
      echo -e "${ERR_RED}Error: --complexity must be one of: bug, low, medium, complex${ERR_NC}" >&2
      exit 1
      ;;
  esac
  case "$NATURE" in
    "" | user-facing | internal) ;;
    bundled-pr)
      echo -e "${ERR_RED}Error: nature:bundled-pr belongs to the child of a delivery parent: use create-subtask${ERR_NC}" >&2
      exit 1
      ;;
    *)
      echo -e "${ERR_RED}Error: --nature must be user-facing or internal${ERR_NC}" >&2
      exit 1
      ;;
  esac
  if [ -n "$BODY_FILE" ] && [ ! -f "$BODY_FILE" ]; then
    echo -e "${ERR_RED}Error: --body-file '${BODY_FILE}' does not exist${ERR_NC}" >&2
    exit 1
  fi
  if [ -n "$DRAFTING" ]; then
    DRAFTING_LABEL=$(parse_drafting "$DRAFTING") || exit 1
  fi
  check_marker_options "$TICKET_TYPE" "$DRAFTING_LABEL" "$INTERNAL" "$BYPASS_SRS_REASON" || exit 1
  if [ "$INTERNAL" = 1 ] && [ "$NATURE" = user-facing ]; then
    echo -e "${ERR_RED}Error: --internal marks a task with no user-visible change: it contradicts --nature user-facing${ERR_NC}" >&2
    exit 1
  fi

  # Rule 8 — same contract as create-subtask and create-epic; a bug and an
  # internal task pass when the project exempts their kind, a drafting ticket
  # on its own case (it writes the SRS)
  local SRS_KIND
  SRS_KIND=$(srs_ticket_kind "$TICKET_TYPE" "$COMPLEXITY" "$([ "$INTERNAL" = 1 ] && echo internal || echo "$NATURE")")
  if [ -z "$DRAFTING_LABEL" ] && srs_gate_refuses "$SRS_KIND" "$BYPASS_SRS_REASON"; then
    echo -e "${ERR_RED}✗ Rule 8: this project has SRS enabled (tools.srs.backend=${SRS_BACKEND}).${ERR_NC}" >&2
    echo "  Feature tickets are spawned from a drafted SRS version page via:" >&2
    echo "    sf srs spawn --epic <feature-url> --version <version>" >&2
    srs_gate_refusal_tail "$SRS_KIND"
    exit 2
  fi

  # The board configuration is read before creating anything, so a misconfigured
  # projectUrl stops here instead of leaving an issue that no board command can reach
  load_project_schema

  echo -e "${YELLOW}Creating ${TICKET_TYPE}...${NC}"
  if [ -n "$BYPASS_SRS_REASON" ]; then
    printf '%b  (bypassing rule 8 — reason: %s)%b\n' "${BLUE}" "${BYPASS_SRS_REASON}" "${NC}"
  fi
  [ -z "$SRS_EXEMPT_KIND" ] || echo "  (rule 8: srs-exempt: ${SRS_EXEMPT_KIND}, no SRS page needed)"
  marker_rule_line "$DRAFTING_LABEL"

  # The drafting or internal label is applied by the creation itself: no such ticket exists without it
  local -a MARKER_ARGS=()
  local MARKER_LABEL=$DRAFTING_LABEL
  [ "$INTERNAL" = 1 ] && MARKER_LABEL=$INTERNAL_LABEL
  if [ -n "$MARKER_LABEL" ]; then
    ensure_marker_label "$MARKER_LABEL"
    MARKER_ARGS=(--label "$MARKER_LABEL")
  fi

  local ISSUE_URL TICKET_NUMBER CREATE_STATUS=0 GIVEN_BODY=""
  if [ -n "$DRAFTING_LABEL" ]; then
    [ -z "$BODY_FILE" ] || GIVEN_BODY=$(cat "$BODY_FILE")
    ISSUE_URL=$(gh issue create --title "$TITLE" --body "$(drafting_body "$DRAFTING_LABEL" "$TITLE" "$GIVEN_BODY")" "${MARKER_ARGS[@]}") || CREATE_STATUS=$?
  elif [ -n "$BODY_FILE" ]; then
    ISSUE_URL=$(gh issue create --title "$TITLE" --body-file "$BODY_FILE" ${MARKER_ARGS[@]+"${MARKER_ARGS[@]}"}) || CREATE_STATUS=$?
  else
    ISSUE_URL=$(gh issue create --title "$TITLE" --body "$(render_skeleton_body "$TICKET_TYPE" "$TITLE")" ${MARKER_ARGS[@]+"${MARKER_ARGS[@]}"}) || CREATE_STATUS=$?
  fi
  if [ "$CREATE_STATUS" -ne 0 ] || [ -z "$ISSUE_URL" ]; then
    echo -e "${ERR_RED}✗ Could not create the issue (gh exit ${CREATE_STATUS}). Nothing was created.${ERR_NC}" >&2
    exit 1
  fi
  TICKET_NUMBER=$(echo "$ISSUE_URL" | grep -o '[0-9]*$')
  if [ -z "$TICKET_NUMBER" ]; then
    echo -e "${ERR_RED}✗ The issue was created but its number could not be read from: ${ISSUE_URL}${ERR_NC}" >&2
    exit 1
  fi
  echo -e "${GREEN}✓ Ticket #${TICKET_NUMBER} created${NC}"
  echo "Issue URL: $ISSUE_URL"
  record_srs_bypass "$TICKET_NUMBER" "$BYPASS_SRS_REASON"
  record_srs_exemption "$TICKET_NUMBER"

  # Each step below is reported; the ticket exists whatever happens next, so a failed
  # step names the command that finishes it rather than pretending nothing was done
  local -a MISSING=()
  local NATURE_FAILED=""
  "$0" add-to-project "$TICKET_NUMBER" || MISSING+=("$0 add-to-project ${TICKET_NUMBER}")

  local declared_types
  declared_types=$(jq -r '(.workflow.issueTypes // []) | length' .saasfoundry.json 2>/dev/null)
  if [ "${declared_types:-0}" != "0" ]; then
    "$0" assign-type "$TICKET_NUMBER" "sf-${TICKET_TYPE}" 2>/dev/null ||
      echo -e "${YELLOW}  (issue type 'sf-${TICKET_TYPE}' not assigned — run 'ensure-issue-types' or assign manually)${NC}"
  fi
  if [ -n "$COMPLEXITY" ]; then
    "$0" set-complexity "$TICKET_NUMBER" "$COMPLEXITY" || MISSING+=("$0 set-complexity ${TICKET_NUMBER} ${COMPLEXITY}")
  fi
  if [ -n "$NATURE" ]; then
    if gh issue edit "$TICKET_NUMBER" --add-label "nature:${NATURE}" >/dev/null; then
      echo -e "${GREEN}✓ Ticket #${TICKET_NUMBER} nature → ${NATURE}${NC}"
    else
      NATURE_FAILED=$NATURE
    fi
  fi
  if [ -n "$MILESTONE" ]; then
    "$0" milestone assign "$TICKET_NUMBER" "$MILESTONE" || MISSING+=("$0 milestone assign ${TICKET_NUMBER} \"${MILESTONE}\"")
  fi
  # The ui marker (#1305) is not a nature label: any session may set it
  if [ "$UI" = 1 ]; then
    "$0" set-ui "$TICKET_NUMBER" || MISSING+=("$0 set-ui ${TICKET_NUMBER}")
  fi

  if [ "${#MISSING[@]}" -gt 0 ] || [ -n "$NATURE_FAILED" ]; then
    if [ "${#MISSING[@]}" -gt 0 ]; then
      echo -e "${ERR_RED}✗ Ticket #${TICKET_NUMBER} exists, but these steps failed — finish them with:${ERR_NC}" >&2
      printf '    %s\n' "${MISSING[@]}" >&2
    else
      echo -e "${ERR_RED}✗ Ticket #${TICKET_NUMBER} exists, but one step failed:${ERR_NC}" >&2
    fi
    # A nature label decides whether the ticket goes through Human Testing: it is the developer's to apply
    if [ -n "$NATURE_FAILED" ]; then
      echo "    nature:${NATURE_FAILED} could not be applied to #${TICKET_NUMBER}: ask the developer to add the label." >&2
    fi
    exit 1
  fi
}

# ───────────────────────────────────────────────────────────────────────────
# Command: comment — record a note on a ticket (body read from a file, or stdin with -)
# ───────────────────────────────────────────────────────────────────────────

# A ticket created with --bypass-srs carries its reason as a comment, the audit
# trail escape-hatches.md asks for. Best effort: the ticket exists either way.
record_srs_bypass() {
  local number=$1 reason=$2
  [ -n "$reason" ] || return 0
  gh issue comment "$number" --body "Created without an SRS source (\`--bypass-srs\`). Reason: ${reason}" >/dev/null 2>&1 ||
    echo -e "${ERR_YELLOW}  The --bypass-srs reason could not be recorded on #${number}; record it by hand.${ERR_NC}" >&2
}

cmd_comment() {
  if [ "$#" -ne 2 ]; then
    echo "Usage: $0 comment <ticket-number> <body-file|->" >&2
    exit 1
  fi
  gh issue comment "$1" --body-file "$2" >/dev/null || {
    echo -e "${ERR_RED}Error: could not comment on #$1${ERR_NC}" >&2
    exit 1
  }
  echo -e "${GREEN}✓ Comment recorded on #$1${NC}"
}

# ───────────────────────────────────────────────────────────────────────────
# Command: status — read status from Projects V2 board
# Flags:
#   --json   Emit machine-parseable JSON: {"ticket","title","state","status","labels"}
#            Used by workflow-cli.sh get_current_status so parsing stays deterministic
#            (no more grep|awk on human-oriented output).
# ───────────────────────────────────────────────────────────────────────────

cmd_status() {
  local ticket=""
  local json_mode=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --json) json_mode=1; shift ;;
      *)
        if [ -z "$ticket" ]; then ticket=$1; fi
        shift
        ;;
    esac
  done
  if [ -z "$ticket" ]; then
    echo "Usage: $0 status <ticket-number> [--json]" >&2
    exit 1
  fi
  load_config
  if [ -z "$PROJECT_OWNER" ] || [ -z "$PROJECT_NUMBER" ]; then
    echo -e "${ERR_RED}Error: workflow.projectUrl is missing or malformed in .saasfoundry.json${ERR_NC}" >&2
    echo "Expected: https://github.com/orgs/<owner>/projects/<number>" >&2
    exit 1
  fi

  local info title state status
  info=$(query_project_item "$ticket")
  title=$(echo "$info" | jq -r '.title // ""')
  state=$(echo "$info" | jq -r '.state // ""')
  status=$(echo "$info" | jq -r '.status // ""')

  if [ -z "$title" ]; then
    if [ "$json_mode" = 1 ]; then
      jq -n --argjson t "$ticket" '{ticket:$t, title:"", state:"", status:"", labels:[], error:"not-found"}'
      exit 1
    fi
    echo -e "${ERR_RED}Error: Could not find issue #${ticket}${ERR_NC}" >&2
    exit 1
  fi

  if [ "$json_mode" = 1 ]; then
    # Labels fetched via gh (separate call — cheap) so the JSON payload carries
    # everything callers need without a second round-trip.
    local labels_json
    labels_json=$(gh issue view "$ticket" --json labels --jq '[.labels[].name]' 2>/dev/null || echo '[]')
    jq -n \
      --argjson t "$ticket" \
      --arg title "$title" \
      --arg state "$state" \
      --arg status "$status" \
      --argjson labels "${labels_json:-[]}" \
      '{ticket:$t, title:$title, state:$state, status:$status, labels:$labels}'
    return 0
  fi

  echo -e "${BLUE}Issue #${ticket}: ${title}${NC}"
  echo "State: $state"
  if [ -n "$status" ]; then
    echo "Status: $status"
  else
    echo "Status: (not in project board)"
  fi
}

# ───────────────────────────────────────────────────────────────────────────
# Command: update-status — write status on Projects V2 board
# ───────────────────────────────────────────────────────────────────────────

# Put an issue on the board in its starting status (Backlog unless --status says otherwise).
# An issue already there with a status keeps it, so a reused Story is never sent back to
# Backlog. Spawned tickets reached the milestone and their Epic but never the board, and every
# later `update-status` on them failed (#836).
# An issue already there with no status gets the starting status: the board's auto-add and
# `create-subtask` put items there with an empty Status, and keeping that empty value left
# spawned Stories in no column at all (#1118).
# --json prints {"ticket","action":"added"|"status-set"|"kept","status"}: the status the board
# holds afterwards, so a caller reports the board and not the status it asked for.
cmd_add_to_project() {
  if [ "$#" -lt 1 ]; then
    echo "Usage: $0 add-to-project <ticket-number> [--status <status-name>] [--json]" >&2
    exit 1
  fi
  local ticket=$1
  shift
  local status_name="Backlog"
  local json_mode=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --status)
        status_name=${2:-}
        if [ -z "$status_name" ]; then
          echo "Error: --status requires a value" >&2
          exit 1
        fi
        shift 2
        ;;
      --json)
        json_mode=1
        shift
        ;;
      *)
        echo "Error: unknown add-to-project option '$1'" >&2
        exit 1
        ;;
    esac
  done
  load_project_schema

  local info item_id current_status
  info=$(query_project_item "$ticket") || true
  item_id=$(echo "$info" | jq -r '.itemId // ""')
  current_status=$(echo "$info" | jq -r '.status // ""')

  if [ -n "$item_id" ] && [ -n "$current_status" ]; then
    if [ "$json_mode" = 1 ]; then
      jq -nc --argjson t "$ticket" --arg s "$current_status" '{ticket:$t, action:"kept", status:$s}'
    else
      echo -e "${GREEN}✓ Ticket #${ticket} is already on project board ${PROJECT_NUMBER} (status kept: ${current_status})${NC}"
    fi
    return 0
  fi

  # Checked before adding: an item added without its status would sit on the board unsorted
  local option_id
  option_id=$(find_status_option_id "$status_name")
  if [ -z "$option_id" ]; then
    echo -e "${ERR_RED}Error: Unknown status '${status_name}' on project board ${PROJECT_NUMBER}${ERR_NC}" >&2
    echo "Available statuses:" >&2
    echo "$STATUS_OPTIONS_JSON" | jq -r '.[].name' | sed 's/^/  - /' >&2
    exit 1
  fi
  # The board's own spelling, whatever the case of --status
  status_name=$(echo "$STATUS_OPTIONS_JSON" | jq -r --arg id "$option_id" '[.[] | select(.id == $id) | .name][0] // empty')

  local action="status-set"
  if [ -z "$item_id" ]; then
    action="added"
    local url
    url=$(gh issue view "$ticket" --json url --jq .url) || exit 1
    item_id=$(gh project item-add "$PROJECT_NUMBER" --owner "$PROJECT_OWNER" --url "$url" --format json --jq .id)
    if [ -z "$item_id" ]; then
      echo -e "${ERR_RED}Error: could not add #${ticket} to project board ${PROJECT_NUMBER}${ERR_NC}" >&2
      exit 1
    fi
  fi
  if ! gh project item-edit \
    --id "$item_id" \
    --project-id "$PROJECT_ID" \
    --field-id "$STATUS_FIELD_ID" \
    --single-select-option-id "$option_id" >/dev/null; then
    echo -e "${ERR_RED}Error: #${ticket} is on project board ${PROJECT_NUMBER} but its status could not be set to ${status_name}${ERR_NC}" >&2
    exit 1
  fi

  if [ "$json_mode" = 1 ]; then
    jq -nc --argjson t "$ticket" --arg a "$action" --arg s "$status_name" '{ticket:$t, action:$a, status:$s}'
  elif [ "$action" = "added" ]; then
    echo -e "${GREEN}✓ Ticket #${ticket} added to project board ${PROJECT_NUMBER} → ${status_name}${NC}"
  else
    echo -e "${GREEN}✓ Ticket #${ticket} was on project board ${PROJECT_NUMBER} with no status → ${status_name}${NC}"
  fi
}

cmd_update_status() {
  if [ "$#" -lt 2 ]; then
    echo "Usage: $0 update-status <ticket-number> <status-name>" >&2
    exit 1
  fi
  local ticket=$1
  local status_name=$2
  load_project_schema

  # One read gives the item and the state of the issue: a closed issue that goes back to work is reopened below (#1439)
  local item_id option_id info issue_state
  info=$(query_project_item "$ticket") || info=""
  item_id=$(printf '%s' "$info" | jq -r '.itemId // ""' 2>/dev/null)
  issue_state=$(printf '%s' "$info" | jq -r '.state // ""' 2>/dev/null | tr '[:lower:]' '[:upper:]')
  if [ -z "$item_id" ]; then
    echo -e "${ERR_RED}Error: Ticket #${ticket} is not on project board ${PROJECT_NUMBER}${ERR_NC}" >&2
    exit 1
  fi

  option_id=$(find_status_option_id "$status_name")
  if [ -z "$option_id" ]; then
    echo -e "${ERR_RED}Error: Unknown status '${status_name}'${ERR_NC}" >&2
    echo "Available statuses:" >&2
    echo "$STATUS_OPTIONS_JSON" | jq -r '.[].name' | sed 's/^/  - /' >&2
    exit 1
  fi

  gh project item-edit \
    --id "$item_id" \
    --project-id "$PROJECT_ID" \
    --field-id "$STATUS_FIELD_ID" \
    --single-select-option-id "$option_id" >/dev/null

  echo -e "${GREEN}✓ Ticket #${ticket} → ${status_name}${NC}"

  # Done means closed (#920). Closing used to rest on the board's "Auto-close issue"
  # automation, which a board may not have: a drafting ticket owns no PR, so nothing else
  # would ever close it. Close it here when the board has not, and verify.
  if [ "$(printf '%s' "$status_name" | tr '[:upper:]' '[:lower:]')" = "done" ]; then
    local state
    state=$(gh issue view "$ticket" --json state --jq .state 2>/dev/null) || state=""
    if [ "$state" != "CLOSED" ]; then
      gh issue close "$ticket" --reason completed >/dev/null 2>&1 || true
      state=$(gh issue view "$ticket" --json state --jq .state 2>/dev/null) || state=""
      if [ "$state" != "CLOSED" ]; then
        echo -e "${ERR_RED}✗ #${ticket} is Done on the board but its issue is still open (state: ${state:-unknown}). Close it: gh issue close ${ticket} --reason completed${ERR_NC}" >&2
        exit 1
      fi
      echo -e "${GREEN}✓ Issue #${ticket} closed${NC}"
    fi
  else
    # The other half of that rule (#1439): only Done is closed, so a ticket moved to any other status is open. A closed issue is reopened whatever the board
    # said before: the ticket that leaves Done, and the one the board never moved (the pull request that closed it merged, or it was closed by hand). Its
    # work is back in a pull request (a move to an earlier line applies it again there), and the milestone gate counts open tickets only.
    # The state comes from the one read above: an ordinary move costs no call more.
    local reopened
    if [ "$issue_state" = "CLOSED" ]; then
      gh issue reopen "$ticket" >/dev/null 2>&1 || true
      reopened=$(gh issue view "$ticket" --json state --jq .state 2>/dev/null) || reopened=""
      if [ "$reopened" != "OPEN" ]; then
        echo -e "${ERR_RED}✗ #${ticket} is at ${status_name} on the board but its issue is still closed (state: ${reopened:-unknown}). Reopen it: gh issue reopen ${ticket}${ERR_NC}" >&2
        exit 1
      fi
      echo -e "${GREEN}✓ Issue #${ticket} reopened${NC}"
    fi
  fi
}

# ───────────────────────────────────────────────────────────────────────────
# Command: set-complexity — bug | low | medium | complex (via label)
# ───────────────────────────────────────────────────────────────────────────

cmd_set_complexity() {
  if [ "$#" -lt 2 ]; then
    echo "Usage: $0 set-complexity <ticket-number> <bug|low|medium|complex>" >&2
    exit 1
  fi
  local ticket=$1
  local level=$2

  case "$level" in
    bug|low|medium|complex) ;;
    *)
      echo -e "${ERR_RED}Error: complexity must be one of: bug, low, medium, complex${ERR_NC}" >&2
      exit 1
      ;;
  esac

  # Remove any existing complexity label
  local existing
  existing=$(gh issue view "$ticket" --json labels --jq '.labels[].name' 2>/dev/null | grep -E '^complexity: ' || true)
  if [ -n "$existing" ]; then
    while IFS= read -r lbl; do
      [ -n "$lbl" ] && gh issue edit "$ticket" --remove-label "$lbl" >/dev/null 2>&1 || true
    done <<< "$existing"
  fi

  gh issue edit "$ticket" --add-label "complexity: ${level}" >/dev/null
  echo -e "${GREEN}✓ Ticket #${ticket} complexity → ${level}${NC}"
}

# ───────────────────────────────────────────────────────────────────────────
# Command: get-complexity — read current complexity label
# ───────────────────────────────────────────────────────────────────────────

cmd_get_complexity() {
  if [ "$#" -lt 1 ]; then
    echo "Usage: $0 get-complexity <ticket-number>" >&2
    exit 1
  fi
  local ticket=$1
  local lbl
  lbl=$(gh issue view "$ticket" --json labels --jq '.labels[].name' 2>/dev/null | grep -E '^complexity: ' | head -n1 | sed 's/^complexity: //')
  if [ -n "$lbl" ]; then
    echo "$lbl"
  else
    echo "(none)"
  fi
}

# ───────────────────────────────────────────────────────────────────────────
# Command: get-labels — list every label name on a ticket (one per line)
# Used by workflow-cli.sh to enforce the SRS drafting guard.
# ───────────────────────────────────────────────────────────────────────────

cmd_get_labels() {
  if [ "$#" -lt 1 ]; then
    echo "Usage: $0 get-labels <ticket-number>" >&2
    exit 1
  fi
  local ticket=$1
  # Propagate gh's exit code so callers can distinguish "no labels" (exit 0, empty
  # stdout) from "fetch failed" (non-zero) — the SRS guard relies on this to decide
  # whether to fail-open. Do NOT swallow the exit code with `|| true`.
  gh issue view "$ticket" --json labels --jq '.labels[].name' 2>/dev/null
}

# ───────────────────────────────────────────────────────────────────────────
# Command: ensure-label (#1437)
#
# Make sure a label exists on the repository: the label the tickets of a stream line carry. Idempotent, and it
# prints one word on stdout, `created` or `already`, so that a caller reads the outcome without parsing prose.
# Any other failure (a token that cannot create labels, no network) exits 1, with gh's message on stderr.
# ───────────────────────────────────────────────────────────────────────────
cmd_ensure_label() {
  local name="${1:-}" description="" out
  if [ "$#" -lt 1 ] || [ -z "$name" ] || [[ "$name" == -* ]]; then
    echo "Usage: $0 ensure-label <name> [--description <text>]" >&2
    exit 1
  fi
  shift
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --description)
        if [ "$#" -lt 2 ]; then
          echo "Usage: $0 ensure-label <name> [--description <text>]" >&2
          exit 1
        fi
        description=$2
        shift 2
        ;;
      *)
        echo "Usage: $0 ensure-label <name> [--description <text>]" >&2
        exit 1
        ;;
    esac
  done
  if out=$(gh label create "$name" --color C5DEF5 --description "$description" 2>&1); then
    echo "created"
  elif [[ "$out" == *"already exists"* ]]; then
    echo "already"
  else
    echo -e "${ERR_RED}Error: could not create the label '${name}': ${out}${ERR_NC}" >&2
    exit 1
  fi
}

# ───────────────────────────────────────────────────────────────────────────
# Commands: set-ui / clear-ui / record-ui-validation / get-ui-validation (#1305)
#
# A ticket that changes the user interface carries the label `ui`. It is a workflow marker, not a nature
# label: the session sets it, and so does the developer. The developer's validation of the mockup is a
# ticket comment whose first line is a fixed marker and whose body is a list of `- Field: value` lines,
# so that `workflow-cli.sh update-status` reads it back (`get-ui-validation`) instead of parsing prose.
# ───────────────────────────────────────────────────────────────────────────

UI_LABEL="ui"
UI_VALIDATION_MARKER="<!-- sf-ui-validation:v1 -->"
UI_VALIDATION_KIND_MOCKUP="mockup"
UI_VALIDATION_KIND_SUPPLIED="supplied by the developer"

# Create the label on the repository when it is missing. Quiet and idempotent: an existing label, or a
# token that cannot create labels, is not an error here: the edit that follows says whether it applied.
ensure_ui_label() {
  gh label create "$UI_LABEL" --color 5319E7 --description "Workflow: ticket changes the user interface; a validated mockup is required before review" >/dev/null 2>&1 || true
}

cmd_set_ui() {
  if [ "$#" -ne 1 ] || ! [[ "$1" =~ ^[1-9][0-9]*$ ]]; then
    echo "Usage: $0 set-ui <ticket-number>" >&2
    exit 1
  fi
  local ticket=$1
  ensure_ui_label
  gh issue edit "$ticket" --add-label "$UI_LABEL" >/dev/null || {
    echo -e "${ERR_RED}Error: could not mark #${ticket} as ui${ERR_NC}" >&2
    exit 1
  }
  echo -e "${GREEN}✓ Ticket #${ticket} marked ui${NC}"
}

cmd_clear_ui() {
  if [ "$#" -ne 1 ] || ! [[ "$1" =~ ^[1-9][0-9]*$ ]]; then
    echo "Usage: $0 clear-ui <ticket-number>" >&2
    exit 1
  fi
  local ticket=$1 labels
  labels=$(gh issue view "$ticket" --json labels --jq '.labels[].name') || {
    echo -e "${ERR_RED}Error: could not read the labels of #${ticket}${ERR_NC}" >&2
    exit 1
  }
  if ! printf '%s\n' "$labels" | grep -qix "$UI_LABEL"; then
    echo -e "${GREEN}✓ Ticket #${ticket} carries no ui marker${NC}"
    return 0
  fi
  gh issue edit "$ticket" --remove-label "$UI_LABEL" >/dev/null || {
    echo -e "${ERR_RED}Error: could not clear the ui marker of #${ticket}${ERR_NC}" >&2
    exit 1
  }
  echo -e "${GREEN}✓ Ticket #${ticket} is no longer marked ui${NC}"
}

cmd_record_ui_validation() {
  local usage="Usage: $0 record-ui-validation <ticket-number> (--mockup <link-or-path> --approved-by <name> | --supplied \"<what the developer supplied>\") [--date <YYYY-MM-DD>]"
  if [ "$#" -lt 1 ] || ! [[ "$1" =~ ^[1-9][0-9]*$ ]]; then
    echo "$usage" >&2
    exit 1
  fi
  local ticket=$1 mockup="" approver="" supplied="" date="" labels
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --mockup | --approved-by | --supplied | --date)
        if [ -z "${2:-}" ] || [[ "${2}" == --* ]]; then
          echo -e "${ERR_RED}Error: $1 requires a value${ERR_NC}" >&2
          echo "$usage" >&2
          exit 1
        fi
        case "$1" in
          --mockup) mockup=$2 ;;
          --approved-by) approver=$2 ;;
          --supplied) supplied=$2 ;;
          --date) date=$2 ;;
        esac
        shift 2
        ;;
      *)
        echo -e "${ERR_RED}Error: unknown record-ui-validation option '$1'${ERR_NC}" >&2
        echo "$usage" >&2
        exit 1
        ;;
    esac
  done

  # Everything is checked before anything is written: a record the guard cannot read back is worse than none
  if { [ -n "$mockup" ] && [ -n "$supplied" ]; } || { [ -z "$mockup" ] && [ -z "$supplied" ]; }; then
    echo -e "${ERR_RED}Error: give either --mockup (with --approved-by) or --supplied, not both and not neither${ERR_NC}" >&2
    echo "$usage" >&2
    exit 1
  fi
  if [ -n "$mockup" ] && [ -z "$approver" ]; then
    echo -e "${ERR_RED}Error: --mockup needs --approved-by: the record names who approved the mockup${ERR_NC}" >&2
    echo "$usage" >&2
    exit 1
  fi
  if [ -n "$supplied" ] && [ -n "$approver" ]; then
    echo -e "${ERR_RED}Error: --approved-by belongs to --mockup; visuals supplied by the developer need no approver${ERR_NC}" >&2
    echo "$usage" >&2
    exit 1
  fi
  local value
  for value in "$mockup" "$approver" "$supplied" "$date"; do
    if [[ "$value" == *$'\n'* || "$value" == *$'\r'* ]]; then
      echo -e "${ERR_RED}Error: every value of the record fits on one line${ERR_NC}" >&2
      exit 1
    fi
  done
  if [ -z "$date" ]; then
    date=$(date +%Y-%m-%d)
  fi
  if ! [[ "$date" =~ ^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$ ]]; then
    echo -e "${ERR_RED}Error: --date must be a calendar date written YYYY-MM-DD (got '${date}')${ERR_NC}" >&2
    exit 1
  fi

  {
    printf '%s\n' "$UI_VALIDATION_MARKER"
    printf '## UI mockup validation\n\n'
    if [ -n "$mockup" ]; then
      printf -- '- Kind: %s\n- Mockup: %s\n- Approved by: %s\n- Approved on: %s\n' "$UI_VALIDATION_KIND_MOCKUP" "$mockup" "$approver" "$date"
    else
      printf -- '- Kind: %s\n- Supplied: %s\n- Recorded on: %s\n' "$UI_VALIDATION_KIND_SUPPLIED" "$supplied" "$date"
    fi
    printf '\n`workflow-cli.sh update-status` reads this record before the ticket reaches the developer'"'"'s review.\n'
  } | gh issue comment "$ticket" --body-file - >/dev/null || {
    echo -e "${ERR_RED}Error: could not record the UI mockup validation on #${ticket}${ERR_NC}" >&2
    exit 1
  }
  echo -e "${GREEN}✓ UI mockup validation recorded on #${ticket}${NC}"

  # The record is read for tickets that carry the marker only: say so when it is missing, and still keep the record
  if labels=$(gh issue view "$ticket" --json labels --jq '.labels[].name' 2>/dev/null) && ! printf '%s\n' "$labels" | grep -qix "$UI_LABEL"; then
    echo -e "${ERR_YELLOW}⚠ #${ticket} carries no ui marker, so update-status does not read this record. If the ticket changes the interface: $0 set-ui ${ticket}${ERR_NC}" >&2
  fi
}

# The latest complete validation record of a ticket as one line of JSON, nothing when there is none. A record
# is complete when its mandatory fields are there: a mockup, who approved it and when, or what the developer
# supplied and when. Exit 1 when the comments cannot be read, so the caller never reads "no record" from a failure.
cmd_get_ui_validation() {
  if [ "$#" -ne 1 ] || ! [[ "$1" =~ ^[1-9][0-9]*$ ]]; then
    echo "Usage: $0 get-ui-validation <ticket-number>" >&2
    exit 1
  fi
  local ticket=$1 repo payload record
  load_config
  repo=$(get_repo_owner_name)
  if [[ -z "$repo" || "$repo" != */* ]]; then
    echo "Error: could not resolve the current repository." >&2
    return 1
  fi
  # --slurp keeps the page boundaries, so jq can reject a malformed answer
  payload=$(gh api --paginate --slurp \
    -H "Accept: application/vnd.github+json" \
    "repos/${repo}/issues/${ticket}/comments?per_page=100" 2>/dev/null) || {
    echo "Error: could not read the comments of #${ticket}." >&2
    return 1
  }
  # The first line of an empty body is `// ""`: `"" | split("\n")` is [], and since jq 1.8 `null | rtrimstr(...)` is
  # an error (1.7 passed null through), which would fail the whole read on a comment with no text.
  record=$(printf '%s' "$payload" | jq -c --arg marker "$UI_VALIDATION_MARKER" --arg mockup "$UI_VALIDATION_KIND_MOCKUP" --arg supplied "$UI_VALIDATION_KIND_SUPPLIED" '
    def fields:
      [ split("\n")[] | rtrimstr("\r") | select(startswith("- ")) | ltrimstr("- ")
        | index(": ") as $i | select($i != null)
        | {key: .[0:$i], value: (.[($i + 2):] | gsub("^\\s+|\\s+$"; ""))} ] | from_entries;
    def given($name): ((.[$name] // "") != "");
    if type == "array" and all(.[]; type == "array") then
      [ .[][] | (.body // "") | select(((split("\n")[0] // "") | rtrimstr("\r")) == $marker) | fields
        | if .Kind == $mockup and given("Mockup") and given("Approved by") and given("Approved on")
            then {kind: "mockup", mockup: .Mockup, approvedBy: .["Approved by"], date: .["Approved on"]}
          elif .Kind == $supplied and given("Supplied") and given("Recorded on")
            then {kind: "supplied", supplied: .Supplied, date: .["Recorded on"]}
          else empty end
      ] | last // empty
    else error("Expected paginated comment arrays") end
  ') || {
    echo "Error: invalid comments response for #${ticket}." >&2
    return 1
  }
  if [ -n "$record" ]; then
    printf '%s\n' "$record"
  fi
  return 0
}

# ───────────────────────────────────────────────────────────────────────────
# Commands: list-incomplete-children / get-parent — native GitHub issue hierarchy
# ───────────────────────────────────────────────────────────────────────────
#
# These use GitHub's REST sub-issues endpoints rather than title/body search.
# The hierarchy is native data, and title conventions are not a reliable source
# of truth. list-incomplete-children means "not complete in the configured board":
# it returns native children whose project Status is not Done, including ones
# that cannot be verified on that board. Both commands propagate request and
# JSON failures so workflow guards fail closed rather than assuming success.

cmd_list_incomplete_children() {
  if [ "$#" -lt 1 ]; then
    echo "Usage: $0 list-incomplete-children <parent-ticket-number>" >&2
    exit 1
  fi

  local parent=$1 repo payload children child info title status result='[]'
  load_config
  repo=$(get_repo_owner_name)
  if [[ -z "$repo" || "$repo" != */* ]]; then
    echo "Error: could not resolve the current repository." >&2
    return 1
  fi

  # GitHub caps per_page at 100. --paginate follows every Link header and
  # --slurp preserves page boundaries, which lets jq reject malformed output.
  payload=$(gh api --paginate --slurp \
    -H "Accept: application/vnd.github+json" \
    "repos/${repo}/issues/${parent}/sub_issues?per_page=100" 2>/dev/null) || {
      echo "Error: could not list child issues for #${parent}." >&2
      return 1
    }

  children=$(printf '%s' "$payload" | jq -ce '
    if type == "array" and all(.[]; type == "array") then
      [.[][] | if (.number | type) == "number" then .number else error("Expected child issue number") end]
    else
      error("Expected paginated sub-issue arrays")
    end
  ' || {
    echo "Error: invalid child-issues response for #${parent}." >&2
    return 1
  })

  while IFS= read -r child; do
    [ -z "$child" ] && continue
    info=$(query_project_item "$child") || {
      echo "Error: could not retrieve project status for child #${child}." >&2
      return 1
    }
    status=$(printf '%s' "$info" | jq -er '
      if type == "object" and has("status") then .status // "" else error("Expected project item") end
    ') || {
      echo "Error: invalid project status for child #${child}." >&2
      return 1
    }
    title=$(printf '%s' "$info" | jq -er '
      if type == "object" and (.title | type == "string") then .title else error("Expected child title") end
    ') || {
      echo "Error: invalid title for child #${child}." >&2
      return 1
    }
    if [[ "$(echo "$status" | tr '[:upper:]' '[:lower:]' | awk '{$1=$1;print}')" == "done" ]]; then
      continue
    fi
    result=$(jq -cn --argjson existing "$result" --argjson number "$child" --arg title "$title" --arg status "$status" \
      '$existing + [{number:$number, title:$title, status:(if $status == "" then null else $status end)}]') || {
        echo "Error: could not assemble child status response for #${parent}." >&2
        return 1
      }
  done < <(printf '%s' "$children" | jq -r '.[]')

  printf '%s\n' "$result"
}

# Return every issue that can influence SRS spawning under a delivery parent.
# Native children are always included (open and closed); repository-wide issues
# are added when their title/body contains a requested FR id or canonical page
# identity. The spawner performs the final exact match and ambiguity checks. Each ticket
# carries `amends` (the ticket number of the SRS amendment it was spawned for, read from the
# first line of its body, or null) and `authorAssociation` (who wrote it, as GitHub reports it).
# With --with-parent the parent's own record is appended, flagged `isParent: true`: the parent is
# never a candidate, and the flag lets a caller read its state.
cmd_inspect_srs_tickets() {
  if [ "$#" -lt 3 ]; then
    echo "Usage: $0 inspect-srs-tickets <parent-ticket-number|--no-parent> --fr <FR-ID>=<page-url> [--fr ...]" >&2
    return 1
  fi

  # --no-parent: the delivery parent does not exist yet (spawn creates the version Epic
  # after this preflight), so only the repository search is inspected (#855)
  local parent=$1
  if [ "$parent" = "--no-parent" ]; then parent=""; fi
  shift
  local requests='[]' spec fr_id fr_url identity normalized_url host with_parent=0
  while [ "$#" -gt 0 ]; do
    # --with-parent appends the parent's own record (isParent: true), so a caller can read its state
    if [ "$1" = "--with-parent" ]; then
      with_parent=1
      shift
      continue
    fi
    if [ "$1" != "--fr" ] || [ -z "${2:-}" ] || [[ "$2" != *=* ]]; then
      echo "Usage: $0 inspect-srs-tickets <parent-ticket-number|--no-parent> --fr <FR-ID>=<page-url> [--fr ...] [--with-parent]" >&2
      return 1
    fi
    spec=$2
    fr_id=${spec%%=*}
    fr_url=${spec#*=}
    if [ -z "$fr_id" ] || [ -z "$fr_url" ]; then
      echo "Error: --fr requires a non-empty FR id and page URL." >&2
      return 1
    fi
    normalized_url=$(printf '%s' "$fr_url" | sed -E 's/[?#].*$//; s#/$##' | tr '[:upper:]' '[:lower:]')
    host=$(printf '%s' "$normalized_url" | sed -nE 's#^https?://([^/:?#]+).*$#\1#p')
    case "$host" in
      notion.so|*.notion.so|notion.com|*.notion.com|notion.site|*.notion.site)
        identity=$(printf '%s' "$normalized_url" | tr -d '-' | grep -Eio '[0-9a-f]{32}$' | tail -n 1 || true)
        ;;
      *) identity="" ;;
    esac
    [ -n "$identity" ] || identity=$normalized_url
    requests=$(jq -cn --argjson current "$requests" --arg id "$(printf '%s' "$fr_id" | tr '[:lower:]' '[:upper:]')" --arg url "$fr_url" --arg identity "$identity" \
      '$current + [{frId:$id,url:$url,identity:($identity|ascii_downcase)}]') || return 1
    shift 2
  done

  load_config
  local repo children_pages children native_issues search_pages searched='[]' request query candidates result='[]'
  repo=$(get_repo_owner_name)
  if [[ -z "$repo" || "$repo" != */* ]]; then
    echo "Error: could not resolve the current repository." >&2
    return 1
  fi

  if [ -z "$parent" ]; then
    children_pages='[[]]'
  else
    children_pages=$(gh api --paginate --slurp -H "Accept: application/vnd.github+json" \
      "repos/${repo}/issues/${parent}/sub_issues?per_page=100" 2>/dev/null) || {
        echo "Error: could not list child issues for #${parent}." >&2
        return 1
      }
  fi
  children=$(printf '%s' "$children_pages" | jq -ce '
    if type == "array" and all(.[]; type == "array") then [.[][] | .number]
    else error("Expected paginated sub-issue arrays") end
  ') || {
    echo "Error: invalid child-issues response for #${parent}." >&2
    return 1
  }
  native_issues=$(printf '%s' "$children_pages" | jq -ce '[.[][]]') || return 1

  # GitHub's issue index is searched instead of downloading the repository's complete
  # issue history. Native children are merged back in independently, so a stale search
  # index can never hide an existing child.
  #
  # The search API allows 30 requests a minute, and a 17-FR version spent 34 of them on a
  # dry run and the real run, then stopped with nothing created (#952). Up to three FRs
  # share one query — a query takes at most five OR and 256 characters — and a
  # rate-limited search waits for the window to reset instead of aborting.
  local queries prefix="repo:${repo} is:issue in:title,body " search_error attempt
  queries=$(printf '%s' "$requests" | jq -r --arg prefix "$prefix" '
    def term: "\"\(.frId)\" OR \"\(.identity)\"";
    def query(group): $prefix + "(" + (group | map(term) | join(" OR ")) + ")";
    reduce .[] as $request ([[]];
      (.[-1] + [$request]) as $grown
      | if (.[-1] | length) < 3 and (query($grown) | length) <= 256 then .[:-1] + [$grown] else . + [[$request]] end)
    | map(select(length > 0)) | .[] | query(.)
  ') || return 1
  while IFS= read -r query; do
    [ -z "$query" ] && continue
    for attempt in 1 2 3 4; do
      search_error=$(mktemp)
      if search_pages=$(gh api --method GET --paginate --slurp -H "Accept: application/vnd.github+json" \
        search/issues -f "q=${query}" -f per_page=100 2>"$search_error"); then
        rm -f "$search_error"
        break
      fi
      if grep -qi 'rate limit' "$search_error" && [ "$attempt" -lt 4 ]; then
        echo "  GitHub search rate limit reached; waiting ${SF_SEARCH_RATE_LIMIT_WAIT:-60}s before retrying (${attempt}/3)." >&2
        rm -f "$search_error"
        sleep "${SF_SEARCH_RATE_LIMIT_WAIT:-60}"
        continue
      fi
      rm -f "$search_error"
      echo "Error: could not inspect repository issues for SRS evidence." >&2
      return 1
    done
    searched=$(jq -cn --argjson current "$searched" --argjson pages "$search_pages" '
      if ($pages | type) != "array" or any($pages[]; (.items | type) != "array")
      then error("Expected paginated issue-search responses")
      else ($current + [$pages[] | .items[]]) | unique_by(.number)
      end
    ') || {
      echo "Error: invalid repository issue-search response for SRS evidence." >&2
      return 1
    }
  done <<<"$queries"

  candidates=$(jq -cn --arg parent "$parent" --argjson native "$children" --argjson nativeIssues "$native_issues" --argjson searched "$searched" --argjson requested "$requests" '
    ($nativeIssues + $searched)
    | map(select(has("pull_request") | not))
    | map(select($parent == "" or .number != ($parent | tonumber)))
    | map(. as $issue | select(($native | index($issue.number)) != null or (any($issue.labels[]?; (.name | startswith("srs:"))) | not)))
    | map(
        . as $issue
        | (($issue.title // "") + "\n" + ($issue.body // "") | ascii_downcase) as $text
        | select(
            ($native | index($issue.number)) != null
            or any($requested[]; . as $request | (($text | contains($request.frId | ascii_downcase)) or ($text | contains($request.identity))))
          )
      )
    | unique_by(.number)
    | sort_by(.number)
  ') || {
    echo "Error: invalid SRS candidate response." >&2
    return 1
  }

  if [ "$with_parent" = 1 ] && [ -n "$parent" ]; then
    local parent_issue
    parent_issue=$(gh api -H "Accept: application/vnd.github+json" "repos/${repo}/issues/${parent}" 2>/dev/null) || {
      echo "Error: could not read #${parent}." >&2
      return 1
    }
    candidates=$(jq -cn --argjson list "$candidates" --argjson issue "$parent_issue" '$list + [$issue + {sfParent:true}]') || return 1
  fi

  while IFS= read -r issue; do
    [ -z "$issue" ] && continue
    local number info status parent_url parent_number title body state state_reason url issue_type srs_links fr_ids amends author_association is_parent
    number=$(printf '%s' "$issue" | jq -er '.number') || return 1
    info=$(query_project_item "$number") || {
      echo "Error: could not retrieve project status for SRS candidate #${number}." >&2
      return 1
    }
    status=$(printf '%s' "$info" | jq -er '.status // ""') || return 1
    title=$(printf '%s' "$issue" | jq -er '.title') || return 1
    body=$(printf '%s' "$issue" | jq -er '.body // ""') || return 1
    state=$(printf '%s' "$issue" | jq -er '.state | ascii_upcase') || return 1
    # "not_planned" is how a duplicate is closed: the spawner must not match it as the FR's ticket
    state_reason=$(printf '%s' "$issue" | jq -r '(.state_reason // "") | ascii_downcase') || return 1
    url=$(printf '%s' "$issue" | jq -er '.html_url') || return 1
    issue_type=$(printf '%s' "$issue" | jq -cr '.type.name // null') || return 1
    parent_url=$(printf '%s' "$issue" | jq -r '.parent_issue_url // ""')
    parent_number=""
    if [ -n "$parent_url" ]; then parent_number=${parent_url##*/}; fi
    if [ -z "$parent_number" ] && [ -n "$parent" ] && printf '%s' "$children" | jq -e --argjson n "$number" 'index($n) != null' >/dev/null; then
      parent_number=$parent
    fi
    srs_links=$(printf '%s' "$body" | jq -Rsc '[scan("https?://[^][()<>[:space:]]+") | sub("[.,;]+$"; "")] | unique') || return 1
    fr_ids=$(printf '%s\n%s' "$title" "$body" | jq -Rsc '
      gsub("https?://[^][()<>[:space:]]+"; "")
      | [scan("FR-(?:[A-Za-z0-9]+-)+[0-9]+"; "i") | ascii_upcase]
      | unique
    ') || return 1
    # The ticket an amendment Story was spawned for (#1445): its body OPENS with <!-- sf-srs-amendment: #N -->.
    # Such a Story links the FR pages it amends without being the Story of those FRs, so the spawner reads this to leave it out of its FR matching.
    # Only the first line counts: a body that quotes the marker further down (an FR description, a quoted note) is not an amendment Story.
    amends=$(printf '%s' "$body" | jq -Rsc '([scan("\\A<!--[[:space:]]*sf-srs-amendment:[[:space:]]*#([0-9]+)[[:space:]]*-->")] | .[0][0]) // null') || return 1
    # Who wrote it (GitHub's author_association): the repository is public, so the spawner trusts a marked ticket only when a maintainer wrote it
    author_association=$(printf '%s' "$issue" | jq -r '.author_association // ""') || return 1
    is_parent=$(printf '%s' "$issue" | jq -r '.sfParent // false') || return 1
    result=$(jq -cn \
      --argjson current "$result" --arg number "$number" --arg title "$title" --arg state "$state" --arg reason "$state_reason" \
      --arg status "$status" --arg parent "$parent_number" --arg type "${issue_type:-}" --arg url "$url" --arg association "$author_association" --arg isParent "$is_parent" \
      --argjson links "$srs_links" --argjson ids "$fr_ids" --argjson amends "$amends" '
        $current + [{
          number:$number,title:$title,state:$state,
          stateReason:(if $reason == "" then null else $reason end),
          boardStatus:(if $status == "" then null else $status end),
          parentNumber:(if $parent == "" then null else $parent end),
          issueType:(if $type == "" or $type == "null" then null else $type end),
          authorAssociation:(if $association == "" then null else $association end),
          url:$url,srsLinks:$links,frIds:$ids,amends:$amends
        } + (if $isParent == "true" then {isParent:true} else {} end)]
      ') || return 1
  done < <(printf '%s' "$candidates" | jq -c '.[]')

  printf '%s\n' "$result"
}

# Print the number of an issue's native parent, or nothing when it has none. A lookup that
# fails for any reason other than "no parent" fails too: no caller mutates a relationship it
# could not read.
read_issue_parent() {
  local repo=$1 child=$2 existing parent_lookup_rc=0
  existing=$(gh api -H "Accept: application/vnd.github+json" "repos/${repo}/issues/${child}/parent" 2>&1) || parent_lookup_rc=$?
  if [ "$parent_lookup_rc" -eq 0 ]; then
    printf '%s' "$existing" | jq -er '.number | tostring' || {
      echo "Error: invalid parent response for subtask #${child}." >&2
      return 1
    }
  elif printf '%s' "$existing" | grep -Eq 'HTTP([/][0-9.]+)?[[:space:]]+404'; then
    return 0
  else
    echo "Error: could not inspect the current parent for subtask #${child}; refusing to mutate an ambiguous relationship." >&2
    return 1
  fi
}

# Attach a previously-created orphan to its intended parent. Repeating the
# command is a no-op; a different existing parent blocks rather than silently
# moving work between delivery trees.
cmd_link_subtask() {
  if [ "$#" -ne 2 ]; then
    echo "Usage: $0 link-subtask <parent-ticket-number> <child-ticket-number>" >&2
    return 1
  fi
  local parent=$1 child=$2 repo existing_parent parent_id child_id result
  repo=$(get_repo_owner_name)
  if [[ -z "$repo" || "$repo" != */* ]]; then
    echo "Error: could not resolve the current repository." >&2
    return 1
  fi

  existing_parent=$(read_issue_parent "$repo" "$child") || return 1
  if [ "$existing_parent" = "$parent" ]; then
    echo "✓ Subtask #${child} is already linked to parent #${parent}"
    return 0
  fi
  if [ -n "$existing_parent" ]; then
    echo "Error: subtask #${child} already belongs to parent #${existing_parent}; refusing to reparent it." >&2
    return 1
  fi

  parent_id=$(gh issue view "$parent" --json id --jq '.id' 2>/dev/null) || return 1
  child_id=$(gh issue view "$child" --json id --jq '.id' 2>/dev/null) || return 1
  [ -n "$parent_id" ] && [ -n "$child_id" ] || { echo "Error: could not resolve parent or child node id." >&2; return 1; }
  result=$(gh api graphql -H "GraphQL-Features: sub_issues" -f query="mutation {
    addSubIssue(input: { issueId: \"$parent_id\", subIssueId: \"$child_id\" }) {
      issue { number }
      subIssue { number }
    }
  }") || return 1
  if ! printf '%s' "$result" | jq -e '.data.addSubIssue' >/dev/null 2>&1; then
    echo "Error: GitHub did not confirm the sub-issue link." >&2
    printf '%s\n' "$result" >&2
    return 1
  fi
  echo "✓ Subtask #${child} linked to parent #${parent}"
}

# Detach a child from its parent: the reverse of link-subtask, so a duplicate spawned under an
# Epic can be cleaned up without a raw API call. The relationship is read first. A child that
# is not under this parent is a no-op, and a child under another parent is refused, so the
# command can only ever remove the link it was asked to remove. The issue stays open and keeps
# its board entry, label and milestone: closing it is a separate decision.
cmd_unlink_subtask() {
  if [ "$#" -ne 2 ]; then
    echo "Usage: $0 unlink-subtask <parent-ticket-number> <child-ticket-number>" >&2
    return 1
  fi
  local parent=$1 child=$2 repo existing_parent child_id
  repo=$(get_repo_owner_name)
  if [[ -z "$repo" || "$repo" != */* ]]; then
    echo "Error: could not resolve the current repository." >&2
    return 1
  fi

  existing_parent=$(read_issue_parent "$repo" "$child") || return 1
  if [ -z "$existing_parent" ]; then
    echo "✓ Subtask #${child} is not linked to parent #${parent}"
    return 0
  fi
  if [ "$existing_parent" != "$parent" ]; then
    echo "Error: subtask #${child} belongs to parent #${existing_parent}, not #${parent}; refusing to unlink it." >&2
    return 1
  fi

  # The sub-issues REST endpoint takes the child's REST id, not its issue number or node id
  child_id=$(gh api -H "Accept: application/vnd.github+json" "repos/${repo}/issues/${child}" --jq '.id' 2>/dev/null) || {
    echo "Error: could not resolve the id of subtask #${child}." >&2
    return 1
  }
  [[ "$child_id" =~ ^[0-9]+$ ]] || { echo "Error: could not resolve the id of subtask #${child}." >&2; return 1; }
  gh api --method DELETE -H "Accept: application/vnd.github+json" "repos/${repo}/issues/${parent}/sub_issue" -F "sub_issue_id=${child_id}" >/dev/null || {
    echo "Error: GitHub did not unlink subtask #${child} from parent #${parent}." >&2
    return 1
  }
  echo "✓ Subtask #${child} unlinked from parent #${parent}"
}

cmd_get_parent() {
  if [ "$#" -lt 1 ]; then
    echo "Usage: $0 get-parent <child-ticket-number>" >&2
    exit 1
  fi

  local child=$1 repo payload
  repo=$(get_repo_owner_name)
  if [[ -z "$repo" || "$repo" != */* ]]; then
    echo "Error: could not resolve the current repository." >&2
    return 1
  fi

  payload=$(gh api -H "Accept: application/vnd.github+json" \
    "repos/${repo}/issues/${child}/parent" 2>/dev/null) || {
      echo "Error: could not retrieve the parent of #${child}." >&2
      return 1
    }

  printf '%s' "$payload" | jq -ce '
    if type == "object" and (.number | type == "number") then .
    else error("Expected a parent issue object")
    end
  ' || {
    echo "Error: invalid parent-issue response for #${child}." >&2
    return 1
  }
}

cmd_get_issue_type() {
  if [ "$#" -lt 1 ]; then
    echo "Usage: $0 get-issue-type <ticket-number>" >&2
    exit 1
  fi

  local ticket=$1 repo owner name payload
  repo=$(get_repo_owner_name)
  if [[ -z "$repo" || "$repo" != */* ]]; then
    echo "Error: could not resolve the current repository." >&2
    return 1
  fi
  owner=${repo%/*}
  name=${repo#*/}
  payload=$(gh api graphql -F owner="$owner" -F name="$name" -F number="$ticket" \
    -f query='query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){issueType{name}}}}' \
    2>/dev/null) || {
      echo "Error: could not retrieve issue type for #${ticket}." >&2
      return 1
    }
  printf '%s' "$payload" | jq -ce '
    .data.repository.issue.issueType
    | if type == "object" and (.name | type == "string") then . else error("Expected issue type") end
  ' || {
    echo "Error: invalid issue-type response for #${ticket}." >&2
    return 1
  }
}

# ───────────────────────────────────────────────────────────────────────────
# Command: get-ticket — used by detect-complexity.sh
#   --json   One JSON object, read fresh from the issue (never from the search index):
#            {number,title,body,state,stateReason,url,labels[],boardStatus,comments:[{body,authorAssociation}]}
#            boardStatus is null off the board; a board that cannot be read is an error, never null.
# ───────────────────────────────────────────────────────────────────────────

cmd_get_ticket() {
  local ticket="" json_mode=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --json) json_mode=1 ;;
      -*)
        echo "Usage: $0 get-ticket <ticket-number> [--json]" >&2
        exit 1
        ;;
      *)
        if [ -n "$ticket" ]; then
          echo "Usage: $0 get-ticket <ticket-number> [--json]" >&2
          exit 1
        fi
        ticket=$1
        ;;
    esac
    shift
  done
  if [ -z "$ticket" ]; then
    echo "Usage: $0 get-ticket <ticket-number> [--json]" >&2
    exit 1
  fi
  local data
  if [ "$json_mode" -eq 0 ]; then
    data=$(gh issue view "$ticket" --json title,body 2>/dev/null) || data=""
    if [ -z "$data" ]; then
      echo -e "${ERR_RED}Error: Could not find issue #${ticket}${ERR_NC}" >&2
      exit 1
    fi
    echo "Title: $(echo "$data" | jq -r '.title')"
    echo "Description:"
    echo "$data" | jq -r '.body'
    return 0
  fi

  load_config
  data=$(gh issue view "$ticket" --json number,title,body,state,stateReason,url,labels,comments 2>/dev/null) || data=""
  if [ -z "$data" ]; then
    echo -e "${ERR_RED}Error: Could not find issue #${ticket}${ERR_NC}" >&2
    exit 1
  fi
  local info
  info=$(query_project_item "$ticket") || info=""
  # The issue exists (gh just read it), so an empty title means the board answer is not one: a ticket
  # reported off the board by mistake would be read as the first status
  if [ -z "$info" ] || [ -z "$(printf '%s' "$info" | jq -r '.title // ""')" ]; then
    echo -e "${ERR_RED}Error: could not read the board status of #${ticket}${ERR_NC}" >&2
    exit 1
  fi
  jq -cn --argjson issue "$data" --argjson item "$info" '
    {
      number: $issue.number,
      title: ($issue.title // ""),
      body: ($issue.body // ""),
      state: (($issue.state // "") | ascii_upcase),
      stateReason: (if (($issue.stateReason // "") == "") then null else ($issue.stateReason | ascii_downcase) end),
      url: ($issue.url // ""),
      labels: [($issue.labels // [])[] | .name],
      boardStatus: ($item.status // null),
      comments: [($issue.comments // [])[] | {body: (.body // ""), authorAssociation: (if ((.authorAssociation // "") == "") then null else .authorAssociation end)}]
    }
  ' || {
    echo -e "${ERR_RED}Error: invalid issue response for #${ticket}${ERR_NC}" >&2
    exit 1
  }
}

# ───────────────────────────────────────────────────────────────────────────
# Command: edit-ticket — rewrite the title and/or the body of an issue (#1057)
#   edit-ticket <n> [--title <title>] [--body-file <file|->]
# The body comes from a file or stdin, never from the argument list: a Story body is long and may hold
# anything. Nothing else of the issue changes (labels, status, parent, milestone stay as they are).
# ───────────────────────────────────────────────────────────────────────────

cmd_edit_ticket() {
  local usage="Usage: $0 edit-ticket <ticket-number> [--title <title>] [--body-file <file|->] (at least one option)"
  if [ "$#" -lt 1 ]; then
    echo "$usage" >&2
    exit 1
  fi
  local ticket=$1
  shift
  if [[ ! "$ticket" =~ ^[0-9]+$ ]]; then
    echo "$usage" >&2
    exit 1
  fi
  local title="" body_file="" has_title=0 has_body=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --title)
        [ "$#" -ge 2 ] || { echo "$usage" >&2; exit 1; }
        title=$2
        has_title=1
        shift 2
        ;;
      --body-file)
        [ "$#" -ge 2 ] || { echo "$usage" >&2; exit 1; }
        body_file=$2
        has_body=1
        shift 2
        ;;
      *)
        echo "$usage" >&2
        exit 1
        ;;
    esac
  done
  if [ "$has_title" -eq 0 ] && [ "$has_body" -eq 0 ]; then
    echo "$usage" >&2
    exit 1
  fi
  if [ "$has_title" -eq 1 ] && [ -z "$title" ]; then
    echo -e "${ERR_RED}Error: the title of #${ticket} cannot be empty${ERR_NC}" >&2
    exit 1
  fi
  local args=(issue edit "$ticket")
  [ "$has_title" -eq 1 ] && args+=(--title "$title")
  [ "$has_body" -eq 1 ] && args+=(--body-file "$body_file")
  gh "${args[@]}" >/dev/null || {
    echo -e "${ERR_RED}Error: could not edit #${ticket}${ERR_NC}" >&2
    exit 1
  }
  local what=""
  [ "$has_title" -eq 1 ] && what="title"
  [ "$has_body" -eq 1 ] && what="${what:+${what} and }body"
  echo -e "${GREEN}✓ ${what} of #${ticket} rewritten${NC}"
}

# ───────────────────────────────────────────────────────────────────────────
# Command: create-pr
# ───────────────────────────────────────────────────────────────────────────

# The commit a branch holds on origin: empty when the branch is not there, failure when origin
# cannot be read. Asked of the remote itself rather than of a local tracking ref, which may be stale.
remote_branch_tip() {
  local heads
  heads=$(git ls-remote --heads origin "refs/heads/$1" 2>/dev/null) || return 1
  awk -v ref="refs/heads/$1" '$2 == ref { print $1; exit }' <<<"$heads"
}

# The branches of origin that match the ticket's delivery patterns (feature, fix) and hold exactly
# the commit $1, one per line. Release branches are never searched: they carry no ticket number.
remote_ticket_branches_at() {
  local commit=$1 feature=$2 fix=$3 heads sha ref name
  heads=$(git ls-remote --heads origin 2>/dev/null) || return 1
  while IFS=$'\t' read -r sha ref; do
    [[ "$sha" == "$commit" && "$ref" == refs/heads/* ]] || continue
    name=${ref#refs/heads/}
    if [[ "$name" =~ $feature || "$name" =~ $fix ]]; then printf '%s\n' "$name"; fi
  done <<<"$heads"
}

# Sets PR_CONTEXT_KIND (and PR_TARGET_BRANCH for a release) when branch $1 is one of the ticket's
# branches; fails otherwise. $2 allows the release convention, $3-$5 are the three patterns.
classify_pr_branch() {
  local branch=$1 allow_release=$2 feature=$3 fix=$4 release=$5
  if [[ "$branch" =~ $feature || "$branch" =~ $fix ]]; then
    PR_CONTEXT_KIND=delivery
  elif [[ "$allow_release" == true && "$branch" =~ $release ]]; then
    PR_CONTEXT_KIND=release
    PR_TARGET_BRANCH=$(jq -r '.workflow.releaseBranch // .mainBranch // "master"' .saasfoundry.json)
  else
    return 1
  fi
}

# The ticket branch of a checkout that is not on it (#1036). A Claude Code agent started with
# `isolation: "worktree"` works on `worktree-agent-<id>` and pushes `HEAD:feature/<N>-…`: the host
# owns the local branch name, and the ticket branch exists only on origin. It is accepted when
# origin holds it at the commit of the local HEAD, so the work has been pushed in full and the
# pull request carries exactly what is checked out. Another developer's branch is never accepted.
#   --head <branch>  names the branch (feature, fix or, where allowed, release convention)
#   no --head        looks for the one delivery branch of the ticket that origin holds at HEAD
# Sets CURRENT_BRANCH to the ticket branch and PR_HEAD_REMOTE=true.
resolve_remote_ticket_branch() {
  local ticket=$1 allow_release=$2 feature=$3 fix=$4 release=$5 requested=${PR_HEAD_OPTION:-}
  local local_head short tip matches count host_branch=$CURRENT_BRANCH
  local_head=$(git rev-parse HEAD 2>/dev/null) || { echo "Error: could not read the local HEAD commit." >&2; return 1; }
  short=${local_head:0:8}
  if [[ -n "$requested" ]]; then
    classify_pr_branch "$requested" "$allow_release" "$feature" "$fix" "$release" || {
      echo "Error: --head ${requested} does not match ticket #${ticket}'s configured branch naming." >&2
      return 1
    }
    tip=$(remote_branch_tip "$requested") || {
      echo "Error: could not read origin to check --head ${requested}. Retry once origin is reachable." >&2
      return 1
    }
    if [[ -z "$tip" ]]; then
      echo "Error: --head ${requested}: origin has no such branch. Push the work first: git push origin HEAD:${requested}" >&2
      return 1
    fi
    if [[ "$tip" != "$local_head" ]]; then
      echo "Error: --head ${requested}: origin/${requested} is at ${tip:0:8}, not at the local HEAD ${short}. Push the work first: git push origin HEAD:${requested}" >&2
      return 1
    fi
    CURRENT_BRANCH=$requested
  else
    matches=$(remote_ticket_branches_at "$local_head" "$feature" "$fix") || {
      echo "Error: current branch does not match ticket #${ticket}'s configured branch naming, and origin could not be read to look for the pushed branch. Retry once origin is reachable, or name the branch with --head <branch>." >&2
      return 1
    }
    count=$(grep -c . <<<"$matches" || true)
    if [[ "$count" -eq 0 ]]; then
      echo "Error: current branch does not match ticket #${ticket}'s configured branch naming, and no branch of origin that matches it is at the local HEAD ${short}. Push the work to the ticket branch (git push origin HEAD:<branch>) or name that branch with --head <branch>." >&2
      return 1
    fi
    if [[ "$count" -gt 1 ]]; then
      echo "Error: several branches of origin match ticket #${ticket} at the local HEAD ${short}: $(paste -sd ',' - <<<"$matches" | sed 's/,/, /g'). Name the one to use with --head <branch>." >&2
      return 1
    fi
    CURRENT_BRANCH=$matches
    classify_pr_branch "$CURRENT_BRANCH" false "$feature" "$fix" "$release" || return 1
  fi
  PR_HEAD_REMOTE=true
  echo -e "${BLUE}→ This checkout is on ${host_branch}: using origin/${CURRENT_BRANCH} as ticket #${ticket}'s branch, it holds the same commit as HEAD (${short}).${NC}"
}

# ready-pr and draft-pr from a checkout that is not on the ticket branch (#1125). With delegated
# delivery, the session takes a ticket's draft pull request out of draft from the primary checkout,
# on the working branch: the ticket branch lives in the agent's worktree, and the local HEAD says
# nothing about it. The pull request is looked up on GitHub instead: the one open pull request of
# this repository whose head branch follows the ticket's delivery naming (feature, fix), whatever
# branch it targets (#1280: a pull request stacked on another ticket's branch is the ticket's own),
# or the one --head names (release convention allowed) or --pr picks. Several candidates are refused and
# listed. verify_pr_head_on_origin then checks its head commit against origin, and the local CI
# gate reads that commit. Another ticket's pull request is accepted only when it resolves this ticket
# (#1093): one pull request into the delivery branch that delivers several tickets, with one body line
# per ticket that reads exactly `Resolves #<ticket>` or GitHub's closing reference to it. The ticket's
# own branch always wins over such a pull request.
# Sets CURRENT_BRANCH to the PR's head branch, PR_RESOLVED_NUMBER and PR_ORIGIN_RESOLVED=true.
resolve_ticket_pr_on_origin() {
  local ticket=$1 allow_release=$2 feature=$3 fix=$4 release=$5 host_branch=$CURRENT_BRANCH
  local payload number branch resolves found_number="" found_branch="" found_resolves=false head_own=false
  local -a candidates=() resolving=() resolving_numbers=() resolving_branches=()
  if [[ -n "${PR_HEAD_OPTION:-}" ]] && classify_pr_branch "$PR_HEAD_OPTION" "$allow_release" "$feature" "$fix" "$release"; then
    head_own=true
  fi
  payload=$(gh pr list --state open --limit 200 --json number,headRefName,baseRefName,isCrossRepository,body,closingIssuesReferences 2>/dev/null) || {
    echo "Error: unable to read open PRs. Retry after restoring GitHub access." >&2; return 1;
  }
  echo "$payload" | jq -e 'type == "array"' >/dev/null 2>&1 || {
    echo "Error: unreadable open PR list; no pull request was changed." >&2; return 1;
  }
  while IFS=$'\t' read -r number branch resolves; do
    [[ -n "$number" && -n "$branch" ]] || continue
    if [[ -n "${PR_NUMBER_OPTION:-}" ]]; then
      [[ "$number" == "$PR_NUMBER_OPTION" ]] || continue
    elif [[ -n "${PR_HEAD_OPTION:-}" ]]; then
      [[ "$branch" == "$PR_HEAD_OPTION" ]] || continue
    elif ! [[ "$branch" =~ $feature || "$branch" =~ $fix ]]; then
      if [[ "$resolves" == true ]]; then
        resolving+=("#${number} (${branch})")
        resolving_numbers+=("$number")
        resolving_branches+=("$branch")
      fi
      continue
    fi
    candidates+=("#${number} (${branch})")
    found_number=$number
    found_branch=$branch
    found_resolves=$resolves
  done < <(echo "$payload" | jq -r --arg t "$ticket" --arg base "$DELIVERY_TARGET_BRANCH" '
    .[] | select(.isCrossRepository == false and (.number | type) == "number" and (.headRefName | type) == "string")
    | (.baseRefName == $base
       and ((([(.body // "") | scan("(?im)^\\s*resolves\\s+#([1-9][0-9]*)\\s*$") | .[0]]
             + [(.closingIssuesReferences // [])[] | .number | select(type == "number") | tostring]) | index($t)) != null)) as $resolves
    | "\(.number)\t\(.headRefName)\t\($resolves)"')
  # No pull request of its own: the one that resolves it among other tickets
  if [[ ${#candidates[@]} -eq 0 && ${#resolving[@]} -gt 0 ]]; then
    candidates=("${resolving[@]}")
    found_number=${resolving_numbers[${#resolving_numbers[@]}-1]}
    found_branch=${resolving_branches[${#resolving_branches[@]}-1]}
    found_resolves=true
  fi
  if [[ ${#candidates[@]} -eq 0 ]]; then
    if [[ -n "${PR_NUMBER_OPTION:-}" ]]; then
      echo "Error: --pr ${PR_NUMBER_OPTION}: no open pull request of this repository has that number." >&2
    elif [[ -n "${PR_HEAD_OPTION:-}" ]]; then
      echo "Error: --head ${PR_HEAD_OPTION}: no open pull request of this repository has that head branch. Open it first with create-pr ${ticket} --draft." >&2
    else
      echo "Error: this checkout is on ${host_branch}, and no open pull request of this repository has a head branch that follows ticket #${ticket}'s configured branch naming. Open it first with create-pr ${ticket} --draft, or name it with --pr <number>." >&2
    fi
    return 1
  fi
  if [[ ${#candidates[@]} -gt 1 ]]; then
    local list
    list=$(printf '%s\n' "${candidates[@]}" | paste -sd ',' - | sed 's/,/, /g')
    echo "Error: several open pull requests match ticket #${ticket}: ${list}. Name the one to use with --pr <number>." >&2
    return 1
  fi
  local via_resolves=false
  if [[ -n "${PR_NUMBER_OPTION:-}" ]]; then
    if ! classify_pr_branch "$found_branch" "$allow_release" "$feature" "$fix" "$release"; then
      [[ "$found_resolves" == true ]] || {
        echo "Error: --pr ${PR_NUMBER_OPTION}: its head branch ${found_branch} does not match ticket #${ticket}'s configured branch naming, and its body has no line that reads exactly 'Resolves #${ticket}'." >&2
        return 1
      }
      via_resolves=true
    fi
  elif [[ -n "${PR_HEAD_OPTION:-}" ]]; then
    if [[ "$head_own" != true ]]; then
      [[ "$found_resolves" == true ]] || {
        echo "Error: --head ${PR_HEAD_OPTION} does not match ticket #${ticket}'s configured branch naming, and its pull request #${found_number} does not resolve #${ticket}." >&2
        return 1
      }
      via_resolves=true
    fi
  elif ! classify_pr_branch "$found_branch" false "$feature" "$fix" "$release"; then
    [[ "$found_resolves" == true ]] || return 1
    via_resolves=true
  fi
  # A pull request of another ticket branch that resolves this one is an ordinary delivery PR
  [[ "$via_resolves" == true ]] && PR_CONTEXT_KIND=delivery PR_TARGET_BRANCH=$DELIVERY_TARGET_BRANCH
  CURRENT_BRANCH=$found_branch
  PR_RESOLVED_NUMBER=$found_number
  PR_ORIGIN_RESOLVED=true
  if [[ "$via_resolves" == true ]]; then
    echo -e "${BLUE}→ This checkout is on ${host_branch}: using origin/${CURRENT_BRANCH}, the head of open pull request #${found_number}, which resolves ticket #${ticket}.${NC}"
  else
    echo -e "${BLUE}→ This checkout is on ${host_branch}: using origin/${CURRENT_BRANCH}, the head of ticket #${ticket}'s open pull request #${found_number}.${NC}"
  fi
}

# Resolve only the ticket's own branch. Never promote another developer's PR.
# The current branch when it follows the ticket's naming; otherwise, for create-pr, the branch
# pushed from this checkout (resolve_remote_ticket_branch), named by --head (PR_HEAD_OPTION) or
# found on origin at HEAD; for ready-pr and draft-pr (mode `origin`), the ticket's open pull
# request found on GitHub (resolve_ticket_pr_on_origin), which --pr may name.
pr_branch_context() {
  local ticket=$1 allow_release=${2:-false} mode=${3:-local}
  PR_ORIGIN_RESOLVED=false
  PR_RESOLVED_NUMBER=""
  [[ "$ticket" =~ ^[1-9][0-9]*$ ]] || { echo "Error: ticket must be a positive issue number." >&2; return 1; }
  load_config
  CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD) || return 1
  PR_HEAD_REMOTE=false
  local feature fix release branch_patterns
  branch_patterns=$(jq -ce --arg ticket "$ticket" '
    def literal:
      explode | map(. as $c | if [92,46,94,36,124,63,42,43,40,41,91,93,123,125] | index($c)
        then [92,$c] else [$c] end) | flatten | implode;
    def delivery_pattern($ticket):
      if type != "string" then error("delivery branch pattern must be a string")
      elif ([scan("\\{(?:N|ticket|number|issue-number)\\}")] | length) != 1
        then error("delivery branch pattern requires exactly one ticket placeholder")
      elif ([scan("\\{(?:description|name)\\}")] | length) > 1
        then error("delivery branch pattern allows at most one description placeholder")
      else
        gsub("\\{(?:N|ticket|number|issue-number)\\}"; $ticket)
        | gsub("\\{(?:description|name)\\}"; "\u0000")
        | split("\u0000") | map(literal) | join(".+") | "^" + . + "$"
      end;
    def release_pattern:
      if type != "string" then error("release branch pattern must be a string")
      elif (split("{version}") | length) != 2
        then error("release branch pattern requires exactly one {version}")
      else split("{version}") | map(literal) | join(".+") | "^" + . + "$"
      end;
    [(.workflow.branchNaming.feature // "feature/{N}-{description}" | delivery_pattern($ticket)),
     (.workflow.branchNaming.fix // "fix/{N}-{description}" | delivery_pattern($ticket)),
     (.workflow.branchNaming.release // "rc-{version}" | release_pattern)]
    | if length == 3 and all(.[]; type == "string") then .
      else error("incomplete branch naming contract") end
  ' .saasfoundry.json) || {
    echo "Error: invalid workflow.branchNaming contract: feature/fix require exactly one ticket placeholder and at most one description placeholder; release requires exactly one {version}." >&2
    return 1
  }
  feature=$(jq -r '.[0]' <<< "$branch_patterns")
  fix=$(jq -r '.[1]' <<< "$branch_patterns")
  release=$(jq -r '.[2]' <<< "$branch_patterns")
  PR_TICKET=$ticket
  PR_CONTEXT_KIND=""
  PR_TARGET_BRANCH=$DELIVERY_TARGET_BRANCH
  if [[ "$mode" == origin ]]; then
    # On the ticket branch itself, with nothing named: the checkout is the work, checked as before
    if [[ -z "${PR_NUMBER_OPTION:-}" && ( -z "${PR_HEAD_OPTION:-}" || "$PR_HEAD_OPTION" == "$CURRENT_BRANCH" ) ]] \
        && classify_pr_branch "$CURRENT_BRANCH" "$allow_release" "$feature" "$fix" "$release"; then
      return 0
    fi
    resolve_ticket_pr_on_origin "$ticket" "$allow_release" "$feature" "$fix" "$release" || return 1
    return 0
  fi
  if [[ -z "${PR_HEAD_OPTION:-}" || "$PR_HEAD_OPTION" == "$CURRENT_BRANCH" ]]; then
    if ! classify_pr_branch "$CURRENT_BRANCH" "$allow_release" "$feature" "$fix" "$release"; then
      if [[ -n "${PR_HEAD_OPTION:-}" ]]; then
        echo "Error: --head ${PR_HEAD_OPTION} does not match ticket #${ticket}'s configured branch naming." >&2
        return 1
      fi
      # Not on a ticket branch: a checkout that pushed to one is accepted, a stranger's branch is not
      resolve_remote_ticket_branch "$ticket" "$allow_release" "$feature" "$fix" "$release" || return 1
    fi
  else
    resolve_remote_ticket_branch "$ticket" "$allow_release" "$feature" "$fix" "$release" || return 1
  fi
}

# Empty JSON array is a known absence; failed/malformed/ambiguous reads are errors.
read_branch_pr() {
  local payload
  payload=$(gh pr list --head "$CURRENT_BRANCH" --state open --limit 100 --json number,url,title,headRefName,headRefOid,isDraft,baseRefName,isCrossRepository,body,closingIssuesReferences 2>/dev/null) || {
    echo "Error: unable to read open PRs. Retry after restoring GitHub access." >&2; return 1;
  }
  BRANCH_PRS=$(echo "$payload" | jq -ce --arg branch "$CURRENT_BRANCH" '
    if type != "array" then error("Expected PR array") else
      [.[] | select(.headRefName == $branch)] end
    | if length > 1 then error("Ambiguous PRs") else . end
    | if all(.[]; (.number | type) == "number" and (.url | type) == "string" and (.title | type) == "string"
        and (.headRefOid | type) == "string" and (.isDraft | type) == "boolean")
      then . else error("Incomplete PR state") end') || {
    echo "Error: ambiguous or incomplete PR state for ${CURRENT_BRANCH}." >&2; return 1;
  }
  # A release PR targets the release branch and closes exactly the ticket. A delivery PR comes from this
  # repository and targets the delivery branch or whatever branch it is stacked on, another ticket's or a
  # work stream's (#1280): the base is not hardcoded, and only the release branch is refused, which a
  # delivery branch never goes to directly.
  if ! echo "$BRANCH_PRS" | jq -e \
      --arg base "$PR_TARGET_BRANCH" --arg ticket "$PR_TICKET" --arg kind "$PR_CONTEXT_KIND" --arg release "$RELEASE_BRANCH" '
        length == 0
        or (length == 1
          and .[0].isCrossRepository == false
          and (if $kind == "release"
            then .[0].baseRefName == $base
              and (.[0].title | test("^\\[#" + $ticket + "\\](?:\\s|$)|^[[:alnum:]_.-]+\\(#" + $ticket + "\\)(?:!)?:"))
              and [.[] | .body | scan("(?im)^\\s*closes\\s+#([1-9][0-9]*)\\s*$") | .[0]] == [$ticket]
            else .[0].baseRefName == $base
              or ((.[0].baseRefName | type) == "string" and (.[0].baseRefName | length) > 0 and .[0].baseRefName != $release)
            end))
      ' >/dev/null 2>&1; then
    if [[ "$PR_CONTEXT_KIND" == release ]]; then
      echo "Error: release PR must target ${PR_TARGET_BRANCH}, use a [#${PR_TICKET}] or type(#${PR_TICKET}): title, and contain exactly 'Closes #${PR_TICKET}'." >&2
    else
      echo "Error: delivery PR must come from this repository and target ${PR_TARGET_BRANCH} or the branch it is stacked on, never the release branch ${RELEASE_BRANCH}." >&2
    fi
    return 1
  fi
}

verify_pr_head() {
  local pr_head
  pr_head=$(echo "$BRANCH_PRS" | jq -r '.[0].headRefOid')
  LOCAL_HEAD=$(git rev-parse HEAD) || return 1
  REMOTE_HEAD=$(git ls-remote --heads origin "$CURRENT_BRANCH" 2>/dev/null | cut -f1) || return 1
  if [[ -z "$REMOTE_HEAD" || "$LOCAL_HEAD" != "$REMOTE_HEAD" || "$pr_head" != "$LOCAL_HEAD" ]]; then
    echo "Error: PR, local branch and remote head do not match. Push and retry before marking ready." >&2
    return 1
  fi
  PR_HEAD_COMMIT=$LOCAL_HEAD
}

# ready-pr and draft-pr on a pull request found on GitHub (#1125): this checkout holds another
# branch, so the local HEAD is not compared. The PR's head commit must be the commit origin holds
# for its head branch, and that commit is the one the local CI gate checks (PR_HEAD_COMMIT).
verify_pr_head_on_origin() {
  local pr_head pr_number
  pr_head=$(echo "$BRANCH_PRS" | jq -r '.[0].headRefOid')
  pr_number=$(echo "$BRANCH_PRS" | jq -r '.[0].number')
  if [[ -n "${PR_RESOLVED_NUMBER:-}" && "$pr_number" != "$PR_RESOLVED_NUMBER" ]]; then
    echo "Error: the open pull request of ${CURRENT_BRANCH} is #${pr_number}, not #${PR_RESOLVED_NUMBER}. Retry after checking GitHub." >&2
    return 1
  fi
  REMOTE_HEAD=$(remote_branch_tip "$CURRENT_BRANCH") || {
    echo "Error: could not read origin to check origin/${CURRENT_BRANCH}. Retry once origin is reachable." >&2
    return 1
  }
  if [[ -z "$REMOTE_HEAD" ]]; then
    echo "Error: origin has no branch ${CURRENT_BRANCH}, the head of pull request #${pr_number}." >&2
    return 1
  fi
  if [[ "$pr_head" != "$REMOTE_HEAD" ]]; then
    echo "Error: pull request #${pr_number} is at ${pr_head:0:8}, but origin/${CURRENT_BRANCH} is at ${REMOTE_HEAD:0:8}. Retry once GitHub has the last push." >&2
    return 1
  fi
  PR_HEAD_COMMIT=$pr_head
}

# The project's local CI gate (#918, #1104). A project that verifies pull requests locally has
# its local CI publish commit statuses, and a pull request opened for review, marked ready or
# moved to Human Testing needs every required one green on its exact head commit. An agent once
# ran a narrower check, judged a one-file diff did not need more, and opened a PR that waited
# forever for statuses nobody would publish. No diff is too small. A draft is allowed — it is
# opened early and waits for them. `--skip-local-ci "<reason>"` is the explicit escape hatch,
# recorded on the pull request.
#
# Which statuses are required comes from one place, resolve_local_ci_required, in this order:
#   manifest  workflow.localCi.requiredStatuses (a list; an empty list is a deliberate "no local CI")
#   molten    the jobs of .molten/project.json, published as `local-<job>` ("ci.statuses": "github")
#   agent     neither: the status `AI testing / Local CI` the agent publishes with
#             `workflow-cli.sh ai-status <ticket> "Local CI" success` after the project's suite ran
# The gate never passes silently for a project that declares nothing: it asks for the agent status.
LOCAL_CI_SKIP_REASON=""
LOCAL_CI_SKIPPED=false
LOCAL_CI_REQUIRED=""
LOCAL_CI_SOURCE=""
LOCAL_CI_MOLTEN_NOTE=""
LOCAL_CI_AGENT_CONTEXT="AI testing / Local CI"
MOLTEN_PROJECT_FILE=".molten/project.json"

# The CI jobs `.molten/project.json` declares, one name per line: the entries of `ci.jobs` that carry
# a non-blank name, the reading of src/molten-pipeline.ts (a pipeline with no job is no pipeline, #1155).
molten_job_names() {
  jq -r '(.ci // {}) as $ci
    | if ($ci | type) == "object" and ($ci.jobs | type) == "array"
      then $ci.jobs[] | select(type == "object" and (.name | type) == "string" and (.name | gsub("\\s"; "") | length) > 0) | .name
      else empty end' "$MOLTEN_PROJECT_FILE"
}

# Sets LOCAL_CI_REQUIRED (one status context per line), LOCAL_CI_SOURCE (manifest | manifest-none |
# molten | agent) and, when a Molten pipeline exists that the gate cannot read, LOCAL_CI_MOLTEN_NOTE.
# Returns 1 with the reason on stderr when a declaration cannot be read: a broken file never
# silently weakens the gate.
resolve_local_ci_required() {
  local kind jobs err
  LOCAL_CI_REQUIRED=""
  LOCAL_CI_SOURCE=""
  LOCAL_CI_MOLTEN_NOTE=""
  kind=$(jq -r '.workflow.localCi.requiredStatuses
    | if . == null then "absent"
      elif type == "array" and all(.[]; type == "string" and length > 0) then "list"
      else "invalid" end' .saasfoundry.json 2>/dev/null) || {
    echo -e "${ERR_RED}✗ Could not read workflow.localCi.requiredStatuses from .saasfoundry.json.${ERR_NC}" >&2
    return 1
  }
  case "$kind" in
    list)
      LOCAL_CI_REQUIRED=$(jq -r '.workflow.localCi.requiredStatuses[]' .saasfoundry.json)
      if [[ -n "$LOCAL_CI_REQUIRED" ]]; then LOCAL_CI_SOURCE=manifest; else LOCAL_CI_SOURCE=manifest-none; fi
      return 0
      ;;
    invalid)
      echo -e "${ERR_RED}✗ workflow.localCi.requiredStatuses in .saasfoundry.json must be a list of commit status contexts (strings).${ERR_NC}" >&2
      echo "  Record it with: sf workflow set-local-ci <context...>   (or --from-molten, --none, --clear)" >&2
      return 1
      ;;
  esac
  if [[ -f "$MOLTEN_PROJECT_FILE" ]]; then
    err=$(jq -e 'type == "object"' "$MOLTEN_PROJECT_FILE" 2>&1 >/dev/null) || {
      echo -e "${ERR_RED}✗ Could not read ${MOLTEN_PROJECT_FILE}: ${err:-it is not a JSON object}${ERR_NC}" >&2
      echo "  Fix the file, or record the required statuses with: sf workflow set-local-ci <context...>" >&2
      return 1
    }
    jobs=$(molten_job_names) || {
      echo -e "${ERR_RED}✗ Could not read the CI jobs of ${MOLTEN_PROJECT_FILE}.${ERR_NC}" >&2
      return 1
    }
    if [[ -n "$jobs" ]]; then
      if [[ "$(jq -r '.ci.statuses // ""' "$MOLTEN_PROJECT_FILE")" == github ]]; then
        LOCAL_CI_REQUIRED=$(printf '%s\n' "$jobs" | sed 's/^/local-/')
        LOCAL_CI_SOURCE=molten
        return 0
      fi
      LOCAL_CI_MOLTEN_NOTE="${MOLTEN_PROJECT_FILE} declares a pipeline but not \"ci\": { \"statuses\": \"github\" }, so its verdicts are not published as commit statuses the gate can read. Adding it would make the gate require local-<job> instead."
    fi
  fi
  LOCAL_CI_REQUIRED=$LOCAL_CI_AGENT_CONTEXT
  LOCAL_CI_SOURCE=agent
}

# Where the required statuses come from, for the refusal and the success line.
local_ci_source_label() {
  local count
  count=$(grep -c . <<<"$LOCAL_CI_REQUIRED" || true)
  case "$LOCAL_CI_SOURCE" in
    manifest) echo "${count} status(es) of workflow.localCi.requiredStatuses (.saasfoundry.json)" ;;
    molten) echo "${count} job(s) of ${MOLTEN_PROJECT_FILE} (local-<job>; workflow.localCi.requiredStatuses is not set)" ;;
    agent) echo "${LOCAL_CI_AGENT_CONTEXT} (no workflow.localCi.requiredStatuses and no Molten pipeline publishing to GitHub)" ;;
  esac
}

# The suite the project declares in package.json, for the agent source's refusal.
local_ci_declared_suite() {
  local suite=""
  if [[ -f package.json ]]; then
    if jq -e '.scripts.test // empty' package.json >/dev/null 2>&1; then suite="npm test"; fi
    if jq -e '.scripts["test:pre-push"] // empty' package.json >/dev/null 2>&1; then
      suite="${suite:+${suite} and }npm run test:pre-push"
    fi
  fi
  printf '%s' "${suite:-the build and test suite the project declares}"
}

# What to do about a gate that is not green: the command that produces the statuses.
print_local_ci_remedy() {
  local ticket=$1 branch=$2 pr=$3
  case "$LOCAL_CI_SOURCE" in
    molten)
      echo "  Run: molten ci run ${branch:-<branch>}   (or \`molten ci run\` in the worktree that holds it), then retry." >&2
      ;;
    manifest)
      if [[ -f "$MOLTEN_PROJECT_FILE" ]] && [[ -n "$(molten_job_names 2>/dev/null)" ]]; then
        echo "  Run: molten ci run ${branch:-<branch>}   (or \`molten ci run\` in the worktree that holds it), then retry." >&2
      else
        echo "  Run the project's local CI on this exact commit so that it publishes these statuses, then retry." >&2
      fi
      ;;
    agent)
      echo "  Run $(local_ci_declared_suite) on this exact commit, then publish the verdict and retry:" >&2
      echo "    workflow-cli.sh ai-status ${ticket:-<ticket>} \"Local CI\" success \"<command, commit, result>\"" >&2
      [[ -z "$pr" ]] && echo "  A pull request must exist to carry that status: open it first with workflow-cli.sh create-pr ${ticket:-<ticket>} --draft." >&2
      [[ -n "$LOCAL_CI_MOLTEN_NOTE" ]] && echo "  Note: ${LOCAL_CI_MOLTEN_NOTE}" >&2
      echo "  A project with no local CI records that with: sf workflow set-local-ci --none" >&2
      ;;
  esac
  developer_hatch_line "Local CI guard"
}

# Where a required status ran (#1456): a status published from a run of the same commit on the overflow
# target says so in its description, which starts with `ran on `; any other description, or none, is a
# status published from this computer. The description is the remote's text, so the projection of
# local_ci_gate keeps printable ASCII only before it reaches this function. The gate shows it, and since
# #1417 it also refuses a green status that says it ran where the placement does not allow
# (pr_ready_provenance_ok): the description can only refuse, never make a head green.
local_ci_ran_where() {
  local stated='^ran on [^[:space:]]'
  if [[ "$1" =~ $stated ]]; then printf '%s' "$1"; else printf '%s' "this computer (not stated)"; fi
}

# ───────────────────────────────────────────────────────────────────────────
# The pull-request-ready gate follows the placement (#1417, FR-CIP-003)
#
# `ci.placement.prReady` of .saasfoundry.json says where the check that makes a pull request ready runs, and the gate reads
# it (resolve_pr_ready_placement):
#   local (or nothing recorded)      statuses mode: the local statuses of today (resolve_local_ci_required), published from
#                                    this computer, or from the target `ci.overflow` declares
#   a machine an executor drives     statuses mode: the same statuses, published by the executor from that machine
#   github, or a machine registered  forge mode: the required status checks of the base branch on GitHub, read for the
#   as a self-hosted runner          exact head (forge_checks_gate)
#
# The placement is read through the CLI (`sf ci placement --json`), never from the manifest alone: the reader applies the
# constraints of the CI to what is recorded, and the manifest keeps the old value while it reports that a recorded placement
# no longer holds (a machine that stopped being trusted, a check no resource can take). While the reader reports such a state
# issue about the pull-request-ready check itself (path ci.placement.prReady) the gate refuses (PR_READY_STATE,
# refuse_pr_ready_state), and it never guesses where the check was meant to run. A state issue about another kind of work, or
# about the pull requests of a fork (ci.placement.forkPullRequests, which this gate never serves), does not stop it. A manifest
# with no `ci` block is not asked: absence is the placement of before the placement existed, this computer, and no constraint
# reads it. A reader that reports a value that does not hold (a shape issue) falls back to local with a warning.
#
# The gate fails closed when the reader cannot be asked (no CLI, a CLI that fails, an answer this gate does not know): the
# local statuses are the weaker evidence, since any checkout can publish them, so it falls back to them only when the manifest
# itself puts the check on this computer (ci.placement.prReady, else ci.policy.resource, is `local` or absent). Anything else
# is refused (PR_READY_UNREADABLE, refuse_pr_ready_unreadable), naming where the manifest puts the check and how to make the
# CLI readable.
#
# A pull request from a fork never reaches this gate: read_branch_pr and resolve_ticket_pr_on_origin refuse a pull request that
# does not come from this repository, whatever the placement, so that no status from this computer or from a lent machine is
# ever read for one. This is the shell twin of src/ci/pr-ready-gate.ts (resolvePrReadyGate), which reads the same placement in
# process: the specs run both on the same fixtures.
# ───────────────────────────────────────────────────────────────────────────
PR_READY_RESOURCE=local   # github | local | <machine label>
PR_READY_MODE=statuses    # statuses | forge
PR_READY_VIA=""           # executor | runner, when the resource is a machine
PR_READY_OVERFLOW=""      # the usable ci.overflow.to, or empty
PR_READY_RECORDED=""      # "recorded" when .saasfoundry.json records a placement the reader could use
PR_READY_NOTE=""          # why the placement fell back to local, or empty
PR_READY_STATE=""         # one `path<TAB>issue<TAB>remediation` line per state issue about the check the reader reports: the gate refuses while there is one
PR_READY_UNREADABLE=""    # why the reader could not be asked, when the manifest puts the check anywhere but on this computer: the gate refuses
PR_READY_RAW=""           # where the manifest puts the check (printable ASCII), for that refusal
PR_READY_CLI=()

# The CLI the project resolves, in the order of workflow-cli.sh (resolve_sf_cli): fills PR_READY_CLI and returns 0, or
# returns 1 with it empty when the project has none.
resolve_pr_ready_cli() {
  PR_READY_CLI=()
  if [[ -x "./node_modules/.bin/saasfoundryai" ]]; then
    PR_READY_CLI=("./node_modules/.bin/saasfoundryai")
  elif [[ -x "./node_modules/.bin/sf" ]]; then
    PR_READY_CLI=("./node_modules/.bin/sf")
  elif [[ -f "./bin/sf.js" ]] && grep -q '"name": "saasfoundryai-cli"' ./package.json 2>/dev/null; then
    PR_READY_CLI=(node "./bin/sf.js")
  elif command -v saasfoundryai >/dev/null 2>&1; then
    PR_READY_CLI=(saasfoundryai)
  else
    return 1
  fi
}

# The reader could not be asked, or its answer is not one this gate knows: fail closed unless the manifest itself puts the
# check on this computer. The raw value is read with jq alone: `ci.placement.prReady`, else `ci.policy.resource`; `local` or
# nothing (or a `ci` that is not an object, which the reader reads as the default) keeps the local statuses with a warning,
# anything else (a machine, github, a value that is not a name) is refused, because the statuses of this computer are the
# weaker evidence and the manifest says the check was meant to run elsewhere.
pr_ready_reader_unreadable() {
  local why=$1 raw
  PR_READY_RESOURCE=local PR_READY_MODE=statuses PR_READY_VIA="" PR_READY_OVERFLOW="" PR_READY_RECORDED="" PR_READY_STATE=""
  raw=$(jq -r '
    (.ci | if type == "object" then ((.placement | if type == "object" then .prReady else null end) // (.policy | if type == "object" then .resource else null end)) else null end) as $raw
    | if $raw == null then "local"
      elif ($raw | type) == "string" then ($raw | explode | map(select(. >= 32 and . < 127)) | implode | if length > 80 then .[0:80] + "..." else . end)
      else "a value that is not a name" end' .saasfoundry.json 2>/dev/null) || raw=""
  if [[ "$raw" == local ]]; then
    PR_READY_NOTE="The placement of the pull-request-ready check was not read: ${why}, and .saasfoundry.json puts the check on this computer, so the gate checks the local CI."
    return 0
  fi
  PR_READY_NOTE=""
  PR_READY_UNREADABLE=$why
  PR_READY_RAW=${raw:-an unreadable value}
}

# Sets the PR_READY_* variables above. Never fails: a manifest that cannot be read leaves the defaults, and local_ci_gate
# says so when it reads the same file, so that nothing weakens.
resolve_pr_ready_placement() {
  local json out line index=0 has_ci
  PR_READY_RESOURCE=local PR_READY_MODE=statuses PR_READY_VIA="" PR_READY_OVERFLOW="" PR_READY_RECORDED="" PR_READY_NOTE="" PR_READY_STATE="" PR_READY_UNREADABLE="" PR_READY_RAW=""
  has_ci=$(jq -r 'if type == "object" and has("ci") then "yes" else "no" end' .saasfoundry.json 2>/dev/null) || return 0
  [[ "$has_ci" == yes ]] || return 0
  if ! resolve_pr_ready_cli; then
    pr_ready_reader_unreadable "no SaaSFoundryAI CLI was found (node_modules/.bin/saasfoundryai, bin/sf.js or saasfoundryai on the PATH)"
    return 0
  fi
  json=$("${PR_READY_CLI[@]}" ci placement --json 2>/dev/null </dev/null) || {
    pr_ready_reader_unreadable "sf ci placement --json failed"
    return 0
  }
  # what `sf ci placement --json` says (placementVersion 1), one field per line: the resource, the mode, how a machine is
  # driven, the overflow target, whether a placement is recorded, the note of a placement that does not hold, then one
  # tab-separated line per state issue about the pull-request-ready check itself (path ci.placement.prReady: the issues about
  # another kind of work, and the one about the pull requests of a fork, ci.placement.forkPullRequests, do not concern this
  # gate), everything printable ASCII: a label, a path or a remediation is hand-edited text
  out=$(jq -r '
    def printable: tostring | explode | map(select(. >= 32 and . < 127)) | implode;
    def text: printable | if length > 400 then .[0:400] + "..." else . end;
    def one_of($set): . as $v | any($set[]; . == $v);
    if (type == "object" and .placementVersion == 1 and (.kinds | type) == "array") | not then empty else
      . as $p
      | ([$p.kinds[] | select(type == "object" and .kind == "prReady")] | .[0]) as $k
      | if $k == null then empty else
        (if ($p.issues | type) == "array" then [$p.issues[] | select(type == "object")] else [] end) as $issues
        | ($issues | map(select(.kind == "state" and .path == "ci.placement.prReady"))) as $state
        | ([$issues[] | select(.kind != "state" and ((.path // "") | one_of(["ci", "ci.placement", "ci.placement.prReady"])))] | .[0]) as $fallback
        | (if ($k.resource | type) == "string" then $k.resource else null end) as $res
        | (if $res == null and ($state | map(select(.path == "ci.placement.prReady")) | length) == 0 then [{path: "ci.placement.prReady", issue: "The pull-request-ready check cannot be placed: no resource can take it.", remediation: "Run sf ci placement to see which constraint leaves it none."}] else [] end) as $unplaced
        | ((if ($p.resources.machines | type) == "array" then $p.resources.machines else [] end) | map(select(type == "object" and .label == $res)) | .[0]) as $machine
        | (if $machine != null then ($machine.via // "executor") else "" end) as $via
        | (if ($p.overflow | type) == "object" and ($p.overflow.to | type) == "string" then $p.overflow.to else "" end) as $overflow
        | ($res // "local") as $resource
        | (if $resource == "github" or $via == "runner" then "forge" else "statuses" end) as $mode
        | ([$resource, $mode, $via, $overflow,
            (if $p.source == "manifest" and $fallback == null then "recorded" else "" end),
            (if $fallback != null then ($fallback.issue | text) + " The gate checks the local CI (sf ci placement says why)." else "" end)]
           + (($state + $unplaced) | map([(.path // "" | text), (.issue // "" | text), (.remediation // "" | text)] | join("\t"))))
        | .[]
      end
    end' <<<"$json" 2>/dev/null) || out=""
  if [[ -z "$out" ]]; then
    pr_ready_reader_unreadable "sf ci placement --json gave an answer this gate does not know"
    return 0
  fi
  while IFS= read -r line; do
    case $index in
      0) PR_READY_RESOURCE=$line ;;
      1) PR_READY_MODE=$line ;;
      2) PR_READY_VIA=$line ;;
      3) PR_READY_OVERFLOW=$line ;;
      4) PR_READY_RECORDED=$line ;;
      5) PR_READY_NOTE=$line ;;
      *) [[ -z "$line" ]] || PR_READY_STATE+="${line}"$'\n' ;;
    esac
    index=$((index + 1))
  done <<<"$out"
  if [[ -z "$PR_READY_RESOURCE" || ( "$PR_READY_MODE" != statuses && "$PR_READY_MODE" != forge ) ]]; then
    pr_ready_reader_unreadable "sf ci placement --json gave an answer this gate does not know"
  fi
}


# Whether a green status may say what it says of where it ran, given where the check is placed (#1417, rule P). The
# description is the publisher's word: it is read to refuse and never to accept, so that a head is never made green by
# text. A status that states nothing, or `ran on local`, ran on this computer; `ran on <label>` names its place, compared
# without regard to case. Placed on this computer, a status may come from this computer or from the overflow target;
# placed on a machine an executor drives, only from that machine. A status that says it ran on something that is not a
# label (`ran on (...)`) is refused: it says it ran elsewhere and not where.
pr_ready_provenance_ok() {
  local desc=$1 stated='^ran on [^[:space:]]' token='^ran on ([A-Za-z0-9]+([_-][A-Za-z0-9]+)*)' where=""
  if [[ "$desc" =~ $stated ]]; then
    [[ "$desc" =~ $token ]] || return 1
    where=$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')
  else
    where=local
  fi
  if [[ "$PR_READY_RESOURCE" == local ]]; then
    [[ "$where" == local ]] && return 0
    [[ -n "$PR_READY_OVERFLOW" && "$where" == "$(printf '%s' "$PR_READY_OVERFLOW" | tr '[:upper:]' '[:lower:]')" ]]
    return
  fi
  [[ "$where" == "$(printf '%s' "$PR_READY_RESOURCE" | tr '[:upper:]' '[:lower:]')" ]]
}

# The placement a refusal of the statuses mode names (#1417): where the check is placed, so that the refusal names it. A
# project that records no placement keeps its refusal as it was, unless a status ran where the placement does not allow.
print_pr_ready_placement() {
  local misplaced=${1:-false} overflow=""
  [[ "$PR_READY_RECORDED" == recorded || "$misplaced" == true || "$PR_READY_RESOURCE" != local ]] || return 0
  if [[ -n "$PR_READY_OVERFLOW" ]]; then
    overflow=", with ci.overflow naming ${PR_READY_OVERFLOW}"
  elif [[ "$misplaced" == true ]]; then
    overflow=", and ci.overflow declares no usable target"
  fi
  if [[ "$PR_READY_RESOURCE" == local ]]; then
    echo "  Placed on: this computer${overflow} (ci.placement.prReady; sf ci placement shows it)." >&2
  else
    echo "  Placed on: ${PR_READY_RESOURCE}, a machine an executor drives (ci.placement.prReady; sf ci placement shows it): only a status that ran there counts." >&2
  fi
  [[ "$misplaced" == true ]] && echo "  Rerun the job where the placement puts it, or ask the developer to declare that target in ci.overflow." >&2
  return 0
}

# local_ci_gate <head-sha> [<ticket> <branch> [<pr-number>]]: 0 when the gate is green, skipped or
# not applicable, 1 when it refuses. Sets LOCAL_CI_SKIPPED when --skip-local-ci bypassed a real gate.
# The statuses mode of the pull-request-ready gate (pr_ready_gate).
local_ci_gate() {
  local head=$1 ticket=${2:-} branch=${3:-} pr=${4:-} statuses name state desc misplaced=false
  local -a failing=() ran=()
  LOCAL_CI_SKIPPED=false
  resolve_local_ci_required || return 1
  if [[ "$LOCAL_CI_SOURCE" == manifest-none ]]; then
    echo -e "${ERR_YELLOW}⚠ Local CI gate: workflow.localCi.requiredStatuses is an empty list, so this project declares no local CI and nothing is checked.${ERR_NC}" >&2
    return 0
  fi
  if [[ -n "$LOCAL_CI_SKIP_REASON" ]]; then
    echo -e "${ERR_YELLOW}⚠ Local CI gate skipped: ${LOCAL_CI_SKIP_REASON}${ERR_NC}" >&2
    LOCAL_CI_SKIPPED=true
    return 0
  fi
  statuses=$(gh api "repos/$(get_repo_owner_name)/commits/${head}/status?per_page=100" --jq '[.statuses[] | {context, state, description}]' 2>/dev/null) || {
    echo -e "${ERR_RED}✗ Could not read the commit statuses of ${head:0:8}, so the local CI gate cannot be checked.${ERR_NC}" >&2
    return 1
  }
  while IFS= read -r name; do
    [[ -z "$name" ]] && continue
    # state and description, tab apart; the description keeps printable ASCII only (U+0020 to U+007E), because any
    # process that can publish a status chooses its text: no escape sequence, no line break, and none of the
    # characters that reorder or hide text (bidirectional overrides, zero-width, U+2028/2029, tags) gets through
    IFS=$'\t' read -r state desc < <(jq -r --arg c "$name" '
      (map(select(.context == $c))[0]) as $s
      | [($s.state // "missing"),
         (($s.description // "") | tostring | explode | map(select(. >= 32 and . < 127)) | implode)]
      | join("\t")' <<<"$statuses") || true
    [[ -n "$state" ]] || state=unreadable
    if [[ "$state" == success ]]; then
      if pr_ready_provenance_ok "$desc"; then
        ran+=("${name}: $(local_ci_ran_where "$desc")")
      else
        # green, but it says it ran where the placement does not allow (rule P): refused, naming what it says
        failing+=("${name}: ${state}, $(local_ci_ran_where "$desc"), which the placement does not allow")
        misplaced=true
      fi
    elif [[ "$state" == missing || "$state" == unreadable ]]; then
      failing+=("${name}: ${state}")
    else
      failing+=("${name}: ${state}, $(local_ci_ran_where "$desc")")
    fi
  done <<<"$LOCAL_CI_REQUIRED"
  if [[ ${#failing[@]} -gt 0 ]]; then
    local where=""
    [[ -n "$branch" ]] && where=" (${branch}"
    [[ -n "$where" && -n "$pr" ]] && where+=", PR #${pr}"
    [[ -n "$where" ]] && where+=")"
    echo -e "${ERR_RED}✗ The project's local CI is not green on ${head:0:8}${where}:${ERR_NC}" >&2
    printf '    %s\n' "${failing[@]}" >&2
    echo "  Required statuses: $(local_ci_source_label)." >&2
    print_pr_ready_placement "$misplaced"
    print_local_ci_remedy "$ticket" "$branch" "$pr"
    return 1
  fi
  echo -e "${GREEN}✓ Local CI green on ${head:0:8}: $(local_ci_source_label)${NC}"
  # what a status says of where it ran is its publisher's word: shown, not verified (and, since #1417, refused above when
  # the placement does not allow it)
  [[ ${#ran[@]} -eq 0 ]] || { echo "  where each ran, as its publisher states (not verified):"; printf '    %s\n' "${ran[@]}"; }
}

# The pull-request-ready gate (#1417): the check placed by ci.placement.prReady, read on the exact head.
#   pr_ready_gate <head-sha> [<ticket> <branch> [<pr-number> [<is-draft> [<base-branch>]]]]
# 0 when green, skipped or not applicable, 1 when it refuses. `is-draft` is `true` for a pull request that is a draft or
# does not exist yet, and `base-branch` is the branch the pull request targets: forge mode reads its required checks.
# --skip-local-ci "<reason>" skips the placed gate whatever its mode, and is recorded on the pull request.
pr_ready_gate() {
  LOCAL_CI_SKIPPED=false
  resolve_pr_ready_placement
  [[ -z "$PR_READY_NOTE" ]] || echo -e "${ERR_YELLOW}⚠ ${PR_READY_NOTE}${ERR_NC}" >&2
  # the reader says the recorded placement no longer holds: nothing is checked until it is fixed, as nothing says where the check runs
  if [[ -n "$PR_READY_STATE" && -z "$LOCAL_CI_SKIP_REASON" ]]; then
    refuse_pr_ready_state "$1" "${3:-}" "${4:-}"
    return 1
  fi
  # the reader cannot be asked and the manifest puts the check anywhere but on this computer: the local statuses are not what it asked for
  if [[ -n "$PR_READY_UNREADABLE" && -z "$LOCAL_CI_SKIP_REASON" ]]; then
    refuse_pr_ready_unreadable "$1" "${3:-}" "${4:-}"
    return 1
  fi
  if [[ "$PR_READY_MODE" == forge ]]; then
    forge_checks_gate "$@"
  else
    local_ci_gate "${@:1:4}"
  fi
}

# The refusal while `sf ci placement` reports where the recorded placement stands against the constraints (#1417): a machine
# that stopped being trusted, a kind no resource can take. The manifest keeps the old value, so the gate does not read the
# placement from it, and it does not guess where the check was meant to run: it names what the reader says and where to look.
refuse_pr_ready_state() {
  local head=$1 branch=${2:-} pr=${3:-} where="" path issue remediation
  [[ -n "$branch" ]] && where=" (${branch}"
  [[ -n "$where" && -n "$pr" ]] && where+=", PR #${pr}"
  [[ -n "$where" ]] && where+=")"
  echo -e "${ERR_RED}✗ The pull-request-ready check cannot be checked on ${head:0:8}${where}: the placement recorded in .saasfoundry.json no longer holds against the constraints of the CI.${ERR_NC}" >&2
  while IFS=$'\t' read -r path issue remediation; do
    [[ -n "$issue" ]] || continue
    echo "    ${issue}" >&2
    [[ -z "$remediation" ]] || echo "      ${remediation}" >&2
  done <<<"$PR_READY_STATE"
  echo "  Run sf ci placement to see where each kind stands: the gate does not guess where the check was meant to run." >&2
  developer_hatch_line "Local CI guard"
}

# The refusal while the reader of the placement cannot be asked and the manifest puts the check anywhere but on this computer
# (#1417): the local statuses are the weaker evidence (any checkout can publish them), so they are not what stands in for a
# check that was meant to run on GitHub or on a machine. The gate names where the manifest puts the check and how to make the
# CLI readable; it does not guess, and it does not weaken.
refuse_pr_ready_unreadable() {
  local head=$1 branch=${2:-} pr=${3:-} where=""
  [[ -n "$branch" ]] && where=" (${branch}"
  [[ -n "$where" && -n "$pr" ]] && where+=", PR #${pr}"
  [[ -n "$where" ]] && where+=")"
  echo -e "${ERR_RED}✗ The pull-request-ready check cannot be checked on ${head:0:8}${where}: .saasfoundry.json puts it on ${PR_READY_RAW} (ci.placement.prReady, else ci.policy.resource), and the placement could not be read.${ERR_NC}" >&2
  echo "    ${PR_READY_UNREADABLE}" >&2
  echo "  The gate does not fall back to the local statuses here: any checkout can publish them, and the manifest does not say the check runs on this computer." >&2
  echo "  Make the CLI readable: run npm ci (node_modules/.bin/saasfoundryai) or put saasfoundryai on the PATH, and check that sf ci placement --json answers in this checkout." >&2
  echo "  Or place the check on this computer: sf ci policy set fixed local." >&2
  developer_hatch_line "Local CI guard"
}

# What the callers call the gate in their own refusal: "the local CI gate" as it always was, the pull-request-ready gate in forge mode
# and when the placement does not hold or could not be read.
pr_ready_gate_name() {
  if [[ "$PR_READY_MODE" == forge || -n "$PR_READY_STATE" || -n "$PR_READY_UNREADABLE" ]]; then printf '%s' "pull-request-ready gate"; else printf '%s' "local CI gate"; fi
}

# Forge mode (#1417): the verdict of each check the base branch requires, from what GitHub reports of the exact head. The
# program reads the required checks, the check runs, the workflow runs and the commit statuses of the head, and prints one
# `V<TAB>check<TAB>verdict<TAB>detail` line per required check (verdict: green, pending, red, deferred, selfmade or missing),
# a `W<TAB>check` line for a check a commit status satisfies with no app bound to it, and, when a run of the head produced one
# of them, `H<TAB>workflow file`. It accepts what GitHub's own merge protection accepts and no more: a check bound to an app
# (`integration_id`) is satisfied only by a check run of that app, so a commit status of the same name publishes nothing; the
# most recent counting verdict decides, a queued run (no start time yet) being the newest; and a GitHub Actions run of the
# `pull_request` events does not count while the pull request is a draft or does not exist yet, nor, once it is ready, when it
# was created before the pull request was taken out of draft (`$readyAt`): the harness workflows defer the validation on a draft
# and their required gate goes green having validated nothing, and that run is still the latest green one until the run that
# taking the pull request out of draft starts has reported. A check run is a GitHub Actions run when a workflow run is linked
# to its check suite (no app id is assumed: GitHub Enterprise Server numbers its apps differently). A check bound to no app may
# be satisfied by a commit status, which any token can post: it is refused when the account that runs the gate posted it (or
# cannot be told from it, `$me` being empty), and reported otherwise. Everything printed is printable ASCII, since a check
# name, a workflow path or a login is text a publisher chose.
FORGE_VERDICT_JQ=''
IFS= read -r -d '' FORGE_VERDICT_JQ <<'JQ' || true
def printable: tostring | explode | map(select(. >= 32 and . < 127)) | implode;
def rank: if . == "green" then 0 elif . == "pending" then 1 else 2 end;
$required[0] as $required | $runs[0] as $runs | $wruns[0] as $wruns | $statuses[0] as $statuses
| ($me | ascii_downcase) as $mine
| [ $required[] as $req
    | ( [ $runs[]
          | select(.name == $req.context and ($req.app == null or .app == $req.app))
          | . as $c
          | ([$wruns[] | select(.suite == $c.suite)][0]) as $w
          | (($w != null) and ($w.event == "pull_request" or $w.event == "pull_request_target")) as $prRun
          | { at: (if .started_at != null then .started_at elif .status != "completed" then "~" else ($w.created_at // "") end),
              state: (if .status != "completed" then "pending" elif .conclusion == "success" then "green" else "red" end),
              what: (if .status != "completed" then (.status // "pending") else (.conclusion // "unknown") end),
              counts: (if $prRun then (($draft | not) and ($readyAt == "" or ($w.created_at // "") >= $readyAt)) else true end),
              kind: "run",
              who: "",
              source: (if $w != null then "GitHub Actions run \($w.id) (\($w.event), \($w.path))" else "check run of app \(.app // "unknown")" end) } ]
        + (if $req.app == null
           then [ $statuses[] | select(.context == $req.context)
                  | { at: (.at // ""),
                      state: (if .state == "success" then "green" elif .state == "pending" then "pending" else "red" end),
                      what: .state,
                      counts: true,
                      kind: "status",
                      who: (.creator // ""),
                      source: "commit status from \(.creator // "unknown")" } ]
           else [] end) ) as $cands
    | ($cands | map(select(.counts))) as $counting
    | if ($counting | length) > 0
      then ($counting | sort_by([.at, (.state | rank)]) | last) as $d
           | if $d.kind == "status" and $d.state == "green"
             then (if $mine == "" or ($d.who | ascii_downcase) == $mine
                   then {ctx: $req.context, verdict: "selfmade",
                         detail: ("a commit status from " + (if $d.who == "" then "an unknown account" else $d.who end) + (if $mine == "" then ", and the account that runs the gate could not be read, so it cannot be told from one of yours: no app is bound to this check" else ", the account that runs the gate: no app is bound to this check, and a status anyone with a token can post does not show that GitHub ran it" end)),
                         warn: false}
                   else {ctx: $req.context, verdict: "green", detail: ($d.source + " (no app is bound to this check, so any token could have posted it)"), warn: true} end)
             else {ctx: $req.context, verdict: $d.state,
                   detail: (if $d.state == "green" then $d.source elif $d.state == "pending" then "pending (" + $d.what + ")" else $d.what end),
                   warn: false} end
      elif ($cands | length) > 0
      then {ctx: $req.context, verdict: "deferred",
            detail: (if $draft then "only a draft run, which defers the validation" else "only a run from before the pull request was ready, which defers the validation" end),
            warn: false}
      else {ctx: $req.context, verdict: "missing", detail: "missing", warn: false} end
  ] as $verdicts
| ($verdicts[] | ["V", .ctx, .verdict, .detail] | map(printable) | join("\t")),
  ($verdicts[] | select(.warn) | ["W", .ctx] | map(printable) | join("\t")),
  ([$wruns[] | select(.suite as $s | any($runs[]; .suite == $s and (. as $r | any($required[]; .context == $r.name)))) | .path] | first // empty | ["H", printable] | join("\t"))
JQ

# One list read from GitHub as a JSON array: the items the `--jq` expression prints, one per line, slurped. A read that fails
# fails here, which an empty answer (no check run yet) does not.
forge_read_list() {
  local out
  out=$(gh api "$@" 2>/dev/null) || return 1
  jq -sc '.' <<<"$out" 2>/dev/null
}

# The command that runs the full validation of the exact head on GitHub: the workflow file of the run that produced the
# required check, else the workflows of .github/workflows that declare workflow_dispatch.
forge_run_command() {
  local branch=${1:-<branch>} hint=${2:-} file="" names=""
  if [[ "$hint" =~ ^[A-Za-z0-9_./-]+$ ]]; then file=${hint##*/}; fi
  if [[ -n "$file" ]]; then
    echo "gh workflow run ${file} --ref ${branch}   (the full validation of this exact commit)"
    return 0
  fi
  names=$(grep -l '^[[:space:]]*workflow_dispatch' .github/workflows/*.yml .github/workflows/*.yaml 2>/dev/null | sed 's|.*/||' | paste -sd ' ' - || true)
  if [[ -n "$names" ]]; then
    echo "gh workflow run <workflow> --ref ${branch}   (one of: ${names}; it runs the full validation of this exact commit)"
  else
    echo "no workflow of .github/workflows declares workflow_dispatch: add it to the workflow that produces the required check, push, then run that workflow on ${branch}"
  fi
}

# forge_checks_gate <head-sha> [<ticket> <branch> [<pr-number> [<is-draft> [<base-branch>]]]]: the forge mode of
# pr_ready_gate. The required checks are those of the base branch (rulesets, then classic branch protection); a base that
# requires none is refused, because GitHub would merge a pull request with no verdict.
forge_checks_gate() {
  local head=$1 ticket=${2:-} branch=${3:-} pr=${4:-} draft=${5:-true} base=${6:-}
  local repo enc rules classic required runs wruns statuses verdicts expected=0 seen=0 kind ctx verdict detail hint="" where=""
  local need_run=false need_wait=false need_bind=false was_before_ready=false placed events ready_at="" me=""
  local -a failing=() ran=() unbound=()
  LOCAL_CI_SKIPPED=false
  placed=$PR_READY_RESOURCE
  [[ "$PR_READY_VIA" != runner ]] || placed="${PR_READY_RESOURCE}, a self-hosted runner"
  if [[ -n "$LOCAL_CI_SKIP_REASON" ]]; then
    echo -e "${ERR_YELLOW}⚠ Pull-request-ready gate skipped (placed on ${placed}): ${LOCAL_CI_SKIP_REASON}${ERR_NC}" >&2
    LOCAL_CI_SKIPPED=true
    return 0
  fi
  [[ "$draft" == false ]] || draft=true
  if [[ -z "$base" ]]; then
    echo -e "${ERR_RED}✗ Could not tell which branch the pull request targets, so the pull-request-ready gate cannot read its required checks.${ERR_NC}" >&2
    return 1
  fi
  repo=$(get_repo_owner_name)
  enc=$(jq -rn --arg b "$base" '$b | @uri')
  rules=$(forge_read_list "repos/${repo}/rules/branches/${enc}?per_page=100" --paginate --jq '.[] | select(.type == "required_status_checks") | (.parameters.required_status_checks // [])[] | {context, app: (if (.integration_id // -1) == -1 then null else .integration_id end)}') || rules=""
  classic=$(forge_read_list "repos/${repo}/branches/${enc}" --jq '(.protection.required_status_checks // {}) as $r | if (($r.checks // []) | length) > 0 then ($r.checks[] | {context, app: (if (.app_id // -1) == -1 then null else .app_id end)}) else (($r.contexts // [])[] | {context: ., app: null}) end') || classic=""
  if [[ -z "$rules" || -z "$classic" ]]; then
    echo -e "${ERR_RED}✗ Could not read the required checks of ${base}, so the pull-request-ready gate cannot be checked.${ERR_NC}" >&2
    return 1
  fi
  required=$(jq -nc --argjson a "$rules" --argjson b "$classic" '($a + $b) | map(select((.context | type) == "string" and (.context | length) > 0)) | unique_by([.context, .app])' 2>/dev/null) || required=""
  expected=$(jq -r 'length' <<<"$required" 2>/dev/null) || expected=0
  if [[ -z "$required" || "$expected" -eq 0 ]]; then
    echo -e "${ERR_RED}✗ The pull-request-ready check is placed on ${placed}, but ${base} requires no status check: GitHub would merge a pull request with no verdict.${ERR_NC}" >&2
    echo "  Placed on: ${placed} (ci.placement.prReady; sf ci placement shows it)." >&2
    echo "  Add a ruleset on ${base} that requires the check of your workflow, or place the check on this computer: sf ci policy set fixed local." >&2
    developer_hatch_line "Local CI guard"
    return 1
  fi
  runs=$(forge_read_list "repos/${repo}/commits/${head}/check-runs?per_page=100&filter=all" --paginate --jq '.check_runs[] | {name, status, conclusion, app: .app.id, suite: .check_suite.id, started_at}') || runs=""
  wruns=$(forge_read_list "repos/${repo}/actions/runs?head_sha=${head}&per_page=100" --paginate --jq '.workflow_runs[] | {suite: .check_suite_id, id, event, path, created_at}') || wruns=""
  statuses=$(gh api "repos/${repo}/commits/${head}/status?per_page=100" --jq '[.statuses[] | {context, state, creator: (.creator.login // ""), at: (.updated_at // .created_at // "")}]' 2>/dev/null) || statuses=""
  if [[ -z "$runs" || -z "$wruns" || -z "$statuses" ]]; then
    echo -e "${ERR_RED}✗ Could not read the checks GitHub reports for ${head:0:8}, so the pull-request-ready gate cannot be checked.${ERR_NC}" >&2
    return 1
  fi
  # A pull request that is ready counts the runs of the `pull_request` events created after it was taken out of draft: the runs from
  # before defer the validation. A pull request that was never a draft has no such event, and none of its runs is deferred.
  if [[ "$draft" == false && -n "$pr" ]]; then
    events=$(forge_read_list "repos/${repo}/issues/${pr}/events?per_page=100" --paginate --jq '.[] | select(.event == "ready_for_review") | {at: .created_at}') \
      && ready_at=$(jq -r '[.[]? | select(type == "object") | .at? | select(type == "string")] | max // ""' <<<"$events" 2>/dev/null) || {
      echo -e "${ERR_RED}✗ Could not read when pull request #${pr} was taken out of draft, so the pull-request-ready gate cannot be checked.${ERR_NC}" >&2
      return 1
    }
  fi
  # who posts the statuses the gate reads: a status of that account says nothing of what GitHub ran (only when a check is bound to no app)
  if jq -e 'any(.[]; .app == null)' <<<"$required" >/dev/null 2>&1; then
    me=$(gh api user --jq '.login' 2>/dev/null) || me=""
    me=$(printf '%s' "$me" | tr -d '[:space:]')
  fi
  verdicts=$(jq -nr --argjson draft "$draft" --arg readyAt "$ready_at" --arg me "$me" --slurpfile required <(printf '%s' "$required") --slurpfile runs <(printf '%s' "$runs") --slurpfile wruns <(printf '%s' "$wruns") --slurpfile statuses <(printf '%s' "$statuses") "$FORGE_VERDICT_JQ" 2>/dev/null) || verdicts=""
  while IFS=$'\t' read -r kind ctx verdict detail; do
    case "$kind" in
      V)
        seen=$((seen + 1))
        if [[ "$verdict" == green ]]; then
          ran+=("${ctx}: ${detail}")
        else
          failing+=("${ctx}: ${detail}")
          case "$verdict" in
            pending) need_wait=true ;;
            selfmade) need_bind=true ;;
            deferred) need_run=true; [[ "$draft" == true ]] || was_before_ready=true ;;
            *) need_run=true ;;
          esac
        fi
        ;;
      W) unbound+=("$ctx") ;;
      H) hint=$ctx ;;
    esac
  done <<<"$verdicts"
  if [[ "$seen" -ne "$expected" ]]; then
    echo -e "${ERR_RED}✗ Could not read the checks GitHub reports for ${head:0:8}, so the pull-request-ready gate cannot be checked.${ERR_NC}" >&2
    return 1
  fi
  if [[ ${#failing[@]} -gt 0 ]]; then
    [[ -n "$branch" ]] && where=" (${branch}"
    [[ -n "$where" && -n "$pr" ]] && where+=", PR #${pr}"
    [[ -n "$where" ]] && where+=")"
    echo -e "${ERR_RED}✗ The pull-request-ready check is not green on ${head:0:8}${where}:${ERR_NC}" >&2
    printf '    %s\n' "${failing[@]}" >&2
    echo "  Placed on: ${placed} (ci.placement.prReady; sf ci placement shows it)." >&2
    echo "  Required checks: ${expected} check(s) required by ${base} (rulesets and branch protection)." >&2
    [[ "$need_wait" != true ]] || echo "  Wait for the pending check(s) to finish, then retry." >&2
    [[ "$was_before_ready" != true ]] || echo "  A run that taking the pull request out of draft started counts once it is green: wait for it if it is on its way." >&2
    [[ "$need_bind" != true ]] || echo "  Bind the check to the app that runs it (the integration of its required status check in the ruleset of ${base}): only a check run of that app then counts, and no status can stand in for it." >&2
    [[ "$need_run" != true ]] || echo "  Run: $(forge_run_command "$branch" "$hint"), then retry." >&2
    developer_hatch_line "Local CI guard"
    return 1
  fi
  echo -e "${GREEN}✓ Pull-request-ready check green on ${head:0:8} (placed on ${placed}): ${expected} check(s) required by ${base}${NC}"
  echo "  where each ran, as GitHub reports it:"
  printf '    %s\n' "${ran[@]}"
  # a check no app is bound to is satisfied by a commit status here, which any token can post: green as GitHub merges it, but not as proof that GitHub ran it
  if [[ ${#unbound[@]} -gt 0 ]]; then
    printf '%s\n' "${unbound[@]}" | while IFS= read -r ctx; do
      echo -e "${ERR_YELLOW}⚠ ${ctx} is satisfied by a commit status, and no app is bound to it in the ruleset of ${base}: any token can post such a status, so it does not show that GitHub ran the check. Bind the check to the app that runs it (the integration of its required status check) to close that.${ERR_NC}" >&2
    done
  fi
}

# `--skip-local-ci "<reason>"`, `--head <branch>` (#1036), `--pr <number>` (#1125, ready-pr and
# draft-pr only), `--base <branch>` (#1434, create-pr only) and the remaining positional arguments,
# for create-pr, ready-pr and draft-pr.
parse_local_ci_args() {
  PR_ARGS=()
  PR_HEAD_OPTION=""
  PR_NUMBER_OPTION=""
  PR_BASE_OPTION=""
  while [[ "$#" -gt 0 ]]; do
    if [[ "$1" == "--base" ]]; then
      [[ -n "${2:-}" && "${2:-}" != --* ]] || { echo "Error: --base requires the name of the branch the pull request targets" >&2; return 1; }
      [[ -z "$PR_BASE_OPTION" ]] || { echo "Error: --base can be given only once" >&2; return 1; }
      PR_BASE_OPTION=$2
      shift 2
    elif [[ "$1" == "--pr" ]]; then
      [[ "${2:-}" =~ ^[1-9][0-9]*$ ]] || { echo "Error: --pr requires the number of the ticket's open pull request" >&2; return 1; }
      [[ -z "$PR_NUMBER_OPTION" ]] || { echo "Error: --pr can be given only once" >&2; return 1; }
      PR_NUMBER_OPTION=$2
      shift 2
    elif [[ "$1" == "--skip-local-ci" ]]; then
      [[ -n "${2:-}" && "${2:-}" != --* ]] || { echo "Error: --skip-local-ci requires a reason" >&2; return 1; }
      LOCAL_CI_SKIP_REASON=$2
      shift 2
    elif [[ "$1" == "--head" ]]; then
      [[ -n "${2:-}" && "${2:-}" != --* ]] || { echo "Error: --head requires the name of the ticket branch pushed to origin" >&2; return 1; }
      [[ -z "$PR_HEAD_OPTION" ]] || { echo "Error: --head can be given only once" >&2; return 1; }
      PR_HEAD_OPTION=$2
      shift 2
    else
      PR_ARGS+=("$1")
      shift
    fi
  done
}

cmd_create_pr() {
  parse_local_ci_args "$@" || return 1
  set -- ${PR_ARGS[@]+"${PR_ARGS[@]}"}
  if [[ "$#" -lt 1 || "$#" -gt 2 || ( "$#" -eq 2 && "$2" != "--draft" ) ]]; then
    echo "Usage: $0 create-pr <ticket-number> [--draft] [--head <branch>] [--base <branch>] [--skip-local-ci \"<reason>\"]" >&2
    return 1
  fi
  if [[ -n "$PR_NUMBER_OPTION" ]]; then
    echo "Error: --pr applies to ready-pr and draft-pr; create-pr opens the pull request of the ticket branch (--head <branch>)." >&2
    return 1
  fi
  local TICKET_NUMBER=$1
  local draft_args=() head_args=()
  [[ "${2:-}" == "--draft" ]] && draft_args=(--draft)
  pr_branch_context "$TICKET_NUMBER" true || return 1
  # The line a ticket belongs to, found by workflow-cli.sh (base-branch) and passed here (#1434): the pull request of a
  # delivery branch targets it. A release pull request always goes to the release branch, and a delivery one never does.
  if [[ -n "$PR_BASE_OPTION" && "$PR_CONTEXT_KIND" != release ]]; then
    if [[ "$PR_BASE_OPTION" == "$RELEASE_BRANCH" ]]; then
      echo "Error: --base ${PR_BASE_OPTION} is the release branch, which a delivery pull request never targets." >&2
      return 1
    fi
    PR_TARGET_BRANCH=$PR_BASE_OPTION
  fi
  # A checkout on a host-owned branch (`worktree-agent-<id>`) has nothing of that name to push
  # or to open the pull request from: the ticket branch is already on origin at HEAD (#1036)
  [[ "$PR_HEAD_REMOTE" == true ]] && head_args=(--head "$CURRENT_BRANCH")
  ISSUE_TITLE=$(gh issue view "$TICKET_NUMBER" --json title --jq ".title" 2>/dev/null) || return 1
  [[ -n "$ISSUE_TITLE" ]] || { echo "Error: Could not find issue #${TICKET_NUMBER}" >&2; return 1; }

  # The push is read, and then confirmed.
  #
  # `set -e` did abort here, but silently: the last line the operator saw was the pre-push
  # hook's "All pre-push checks passed. Proceeding with push...", which is printed BEFORE
  # the push and never corrected by it. Three times in one day that read as success while
  # no PR existed (#603) — twice after a four-minute hook run.
  PUSH_STATUS=0
  if [[ "$PR_HEAD_REMOTE" == true ]]; then
    : # Nothing to push: origin already holds the ticket branch at HEAD, which is what was resolved
  else
    git push -u origin "$CURRENT_BRANCH" || PUSH_STATUS=$?
  fi
  if [ "$PUSH_STATUS" -ne 0 ]; then
    echo -e "${ERR_RED}✗ The push failed (exit ${PUSH_STATUS}), so no pull request was created.${ERR_NC}" >&2
    echo -e "  Your commits are still here — nothing was lost. Re-run this command once the push works." >&2
    exit 1
  fi

  # Exit 0 is the push's own report; this is the branch's. The whole point of this ticket
  # is that a step which says it succeeded is not the same as one that did.
  REMOTE_HEAD=$(git ls-remote --heads origin "$CURRENT_BRANCH" 2>/dev/null | cut -f1)
  LOCAL_HEAD=$(git rev-parse HEAD 2>/dev/null)
  if [ "$REMOTE_HEAD" != "$LOCAL_HEAD" ]; then
    echo -e "${ERR_RED}✗ The push reported success, but origin/${CURRENT_BRANCH} does not carry your commits.${ERR_NC}" >&2
    echo -e "  remote: ${REMOTE_HEAD:-<branch absent>}" >&2
    echo -e "  local:  ${LOCAL_HEAD}" >&2
    echo -e "  No pull request was created. Re-run this command once the branch is on the remote." >&2
    exit 1
  fi

  read_branch_pr || return 1
  if [[ $(echo "$BRANCH_PRS" | jq length) -eq 1 ]]; then
    verify_pr_head || return 1
    echo "✓ Pull request already exists; its draft state was preserved."
    echo "$BRANCH_PRS" | jq -r '.[0].url'
    return 0
  fi

  # A PR opened for review needs the verdict of the check the placement names; a draft waits for it. There is no pull
  # request yet, so a run that a draft defers does not count (#1417)
  if [[ ${#draft_args[@]} -eq 0 ]]; then
    pr_ready_gate "$LOCAL_HEAD" "$TICKET_NUMBER" "$CURRENT_BRANCH" "" true "$PR_TARGET_BRANCH" || { echo "  No pull request was created." >&2; return 1; }
  fi

  local PR_CREATE_STATUS=0 PR_OUTPUT PR_URL PR_BODY
  PR_BODY="Resolves #${TICKET_NUMBER}"
  [[ "$PR_CONTEXT_KIND" == release ]] && PR_BODY="Closes #${TICKET_NUMBER}"
  [[ "$LOCAL_CI_SKIPPED" == true ]] && PR_BODY+=$'\n\n'"Local CI gate skipped: ${LOCAL_CI_SKIP_REASON}"
  PR_OUTPUT=$(gh pr create --title "[#${TICKET_NUMBER}] $ISSUE_TITLE" \
    --body "$PR_BODY" --base "$PR_TARGET_BRANCH" ${head_args[@]+"${head_args[@]}"} "${draft_args[@]}" 2>&1) || PR_CREATE_STATUS=$?
  PR_URL=$(echo "$PR_OUTPUT" | grep -oE 'https://[^[:space:]]+/pull/[0-9]+' | head -n 1 || true)
  if [[ "$PR_CREATE_STATUS" -eq 0 && -n "$PR_URL" ]]; then
    echo -e "${GREEN}✓ Pull request created${NC}"
    echo "$PR_URL"
  else
    echo -e "${RED}Error creating PR (gh exit ${PR_CREATE_STATUS}):${NC}"
    echo "$PR_OUTPUT"
    return 1
  fi
}

# The ticket's one open pull request and its verified head commit, for ready-pr, draft-pr and
# local-ci-gate (#1125): from the ticket branch itself, or from any other checkout through the
# pull request found on GitHub. Sets CURRENT_BRANCH, BRANCH_PRS and PR_HEAD_COMMIT.
resolve_ticket_pr_with_head() {
  pr_branch_context "$1" true origin || return 1
  read_branch_pr || return 1
  [[ $(echo "$BRANCH_PRS" | jq length) -eq 1 ]] || { echo "Error: no open PR for ticket #$1 on ${CURRENT_BRANCH}." >&2; return 1; }
  if [[ "$PR_ORIGIN_RESOLVED" == true ]]; then
    verify_pr_head_on_origin || return 1
  else
    verify_pr_head || return 1
  fi
}

# local-ci-gate <ticket> [--head <branch> | --pr <number>] [--skip-local-ci "<reason>"] (#1104):
# the local CI gate of ready-pr, run on its own. It reads the head commit of the ticket's open pull
# request the way ready-pr does, from the ticket worktree or from the primary checkout, and changes
# no pull request state. `update-status <ticket> "Human testing"` calls it. Exit 0 when the required
# statuses are green on that head, or the gate was skipped with a recorded reason; 1 when it refuses.
cmd_local_ci_gate() {
  parse_local_ci_args "$@" || return 1
  set -- ${PR_ARGS[@]+"${PR_ARGS[@]}"}
  if [[ "$#" -ne 1 ]]; then
    echo "Usage: $0 local-ci-gate <ticket-number> [--head <branch> | --pr <number>] [--skip-local-ci \"<reason>\"]" >&2
    return 1
  fi
  if [[ -n "$PR_NUMBER_OPTION" && -n "$PR_HEAD_OPTION" ]]; then
    echo "Error: name the pull request with --pr <number> or its branch with --head <branch>, not both." >&2
    return 1
  fi
  if [[ -n "$PR_BASE_OPTION" ]]; then
    echo "Error: --base applies to create-pr; the pull request of the ticket already has its base." >&2
    return 1
  fi
  resolve_ticket_pr_with_head "$1" || return 1
  local pr_number is_draft base_branch
  pr_number=$(echo "$BRANCH_PRS" | jq -r '.[0].number')
  is_draft=$(echo "$BRANCH_PRS" | jq -r '.[0].isDraft')
  base_branch=$(echo "$BRANCH_PRS" | jq -r '.[0].baseRefName // ""')
  pr_ready_gate "$PR_HEAD_COMMIT" "$1" "$CURRENT_BRANCH" "$pr_number" "$is_draft" "$base_branch" || { echo "  Pull request #${pr_number} has not passed the $(pr_ready_gate_name)." >&2; return 1; }
  if [[ "$LOCAL_CI_SKIPPED" == true ]]; then
    gh pr comment "$pr_number" --body "Local CI gate skipped: ${LOCAL_CI_SKIP_REASON}" >/dev/null || {
      echo -e "${ERR_YELLOW}⚠ The skip could not be recorded on pull request #${pr_number}; add the comment by hand.${ERR_NC}" >&2
    }
  fi
}

cmd_set_pr_draft() {
  local desired_draft=$1 action=$2
  shift 2
  parse_local_ci_args "$@" || return 1
  set -- ${PR_ARGS[@]+"${PR_ARGS[@]}"}
  if [[ "$#" -ne 1 ]]; then
    echo "Usage: $0 ${action}-pr <ticket-number> [--head <branch> | --pr <number>]$([[ "$action" == ready ]] && echo ' [--skip-local-ci "<reason>"]')" >&2
    return 1
  fi
  if [[ -n "$PR_NUMBER_OPTION" && -n "$PR_HEAD_OPTION" ]]; then
    echo "Error: name the pull request with --pr <number> or its branch with --head <branch>, not both." >&2
    return 1
  fi
  if [[ -n "$PR_BASE_OPTION" ]]; then
    echo "Error: --base applies to create-pr; the pull request of the ticket already has its base." >&2
    return 1
  fi
  resolve_ticket_pr_with_head "$1" || return 1
  local pr_number state_args=() is_draft base_branch
  pr_number=$(echo "$BRANCH_PRS" | jq -r '.[0].number')
  # Marking ready asks for review: the verdict of the check the placement names must be on the head first (#918, #1417)
  if [[ "$desired_draft" == false ]]; then
    is_draft=$(echo "$BRANCH_PRS" | jq -r '.[0].isDraft')
    base_branch=$(echo "$BRANCH_PRS" | jq -r '.[0].baseRefName // ""')
    pr_ready_gate "$PR_HEAD_COMMIT" "$1" "$CURRENT_BRANCH" "$pr_number" "$is_draft" "$base_branch" || { echo "  Pull request #${pr_number} stays a draft." >&2; return 1; }
    [[ "$LOCAL_CI_SKIPPED" == true ]] && gh pr comment "$pr_number" --body "Local CI gate skipped: ${LOCAL_CI_SKIP_REASON}" >/dev/null
  fi
  [[ "$desired_draft" == true ]] && state_args=(--undo)
  if [[ $(echo "$BRANCH_PRS" | jq -r '.[0].isDraft') != "$desired_draft" ]]; then
    gh pr ready "$pr_number" "${state_args[@]}" || { echo "Error: changing PR draft state failed." >&2; return 1; }
    read_branch_pr || return 1
    if ! echo "$BRANCH_PRS" | jq -e --argjson n "$pr_number" --argjson draft "$desired_draft" 'length == 1 and .[0].number == $n and .[0].isDraft == $draft' >/dev/null; then
      echo "Error: PR draft state could not be confirmed. Retry after checking GitHub." >&2
      return 1
    fi
    if [[ "$PR_ORIGIN_RESOLVED" == true ]]; then
      verify_pr_head_on_origin || return 1
    else
      verify_pr_head || return 1
    fi
  fi
  if [[ "$desired_draft" == true ]]; then
    echo "✓ Pull request #${pr_number} is a draft for Human Testing."
  else
    echo "✓ Pull request #${pr_number} is ready for review."
  fi
  echo "$BRANCH_PRS" | jq -r '.[0].url'
}

cmd_ready_pr() { cmd_set_pr_draft false ready "$@"; }
cmd_draft_pr() { cmd_set_pr_draft true draft "$@"; }

# ───────────────────────────────────────────────────────────────────────────
# Command: list — list items on the project board, optionally filtered by status
# ───────────────────────────────────────────────────────────────────────────

# Every item of the board, as one JSON document. `gh project item-list --limit N` returns at most N
# items, and its reply carries the board's own `totalCount`: a first page of 1000 covers most boards,
# and when it is short the board is read again for exactly `totalCount` items. A board still read
# short is named on stderr, never trimmed silently (#1082).
list_board_items() {
  local json total count
  json=$(gh project item-list "$PROJECT_NUMBER" --owner "$PROJECT_OWNER" --format json --limit 1000) || {
    echo "github-projects-cli: could not read the board (gh project item-list failed)" >&2
    return 1
  }
  total=$(printf '%s' "$json" | jq -r '.totalCount // 0')
  count=$(printf '%s' "$json" | jq -r '.items | length')
  if [ "$total" -gt "$count" ]; then
    json=$(gh project item-list "$PROJECT_NUMBER" --owner "$PROJECT_OWNER" --format json --limit "$total") || {
      echo "github-projects-cli: could not read the board (gh project item-list failed)" >&2
      return 1
    }
    count=$(printf '%s' "$json" | jq -r '.items | length')
  fi
  if [ "$count" -lt "$total" ]; then
    echo "github-projects-cli: list truncated: the board holds $total items, only $count were read" >&2
  fi
  printf '%s\n' "$json"
}

cmd_list() {
  require_project
  local status_filter=${1:-""}
  local board
  board=$(list_board_items) || return 1
  if [ -n "$status_filter" ]; then
    printf '%s\n' "$board" | jq -r --arg s "$status_filter" '
      .items[] | select((.status // "") | ascii_downcase == ($s | ascii_downcase))
      | "#\(.content.number // "?") [\(.status // "?")] \(.content.title // "?")"
    '
  else
    printf '%s\n' "$board" | jq -r '.items[] | "#\(.content.number // "?") [\(.status // "no status")] \(.content.title // "?")"'
  fi
}

# ───────────────────────────────────────────────────────────────────────────
# Command: cache-clear — wipe the on-disk schema cache (escape hatch for when
# the board owner renames Status options mid-hour)
# ───────────────────────────────────────────────────────────────────────────

cmd_cache_clear() {
  if [ -d "$_SF_CACHE_DIR" ]; then
    rm -rf "$_SF_CACHE_DIR"
    echo -e "${GREEN}✓ Cache cleared: ${_SF_CACHE_DIR}${NC}"
  else
    echo "(no cache dir at ${_SF_CACHE_DIR})"
  fi
}

# ───────────────────────────────────────────────────────────────────────────
# Issue Types — native GitHub typing (replaces textual [EPIC]/[STORY] markers)
#
# GitHub Issue Types (GA 2024) live at the **org level** — types are created
# once on the organisation and then assigned to issues across any of its repos.
# Three commands cover the full lifecycle:
#
#   ensure-issue-types     idempotent: creates each name in workflow.issueTypes
#                          missing from the org (reads .saasfoundry.json)
#   assign-type            attach a type to a single issue
#   delete-issue-type      remove a type from the org (cleanup of legacy types)
#
# All operate via raw GraphQL (`gh api graphql`) — `gh` has no first-class
# Issue Types subcommand yet. Mutations: createIssueType / deleteIssueType /
# updateIssueIssueType. The `_TYPES_CACHE` map is per-process to keep the
# bootstrap script (which assigns hundreds of issues) reasonably snappy.
# ───────────────────────────────────────────────────────────────────────────

# Resolve the org login from .saasfoundry.json's projectUrl. Issue Types are
# always org-scoped — user-projects are unsupported (GitHub limitation).
_get_issue_types_owner() {
  load_config
  if [ -z "$PROJECT_OWNER" ]; then
    echo -e "${ERR_RED}Error: workflow.projectUrl is missing or malformed in .saasfoundry.json${ERR_NC}" >&2
    exit 1
  fi
  if ! echo "$PROJECT_URL" | grep -q '/orgs/'; then
    echo -e "${ERR_RED}Error: Issue Types require an organisation project (URL must contain /orgs/<owner>/projects/<n>)${ERR_NC}" >&2
    echo "  Current projectUrl: ${PROJECT_URL}" >&2
    exit 1
  fi
  echo "$PROJECT_OWNER"
}

# Fetch the org node ID — needed as ownerId for createIssueType.
_get_org_node_id() {
  local owner=$1
  gh api graphql -f query='query($o:String!){organization(login:$o){id}}' -F o="$owner" 2>/dev/null \
    | jq -r '.data.organization.id // empty'
}

# Fetch the org's existing issue types as JSON array of {id,name,color,description}.
# Cached per-process — bootstrap workflows can call this dozens of times.
_TYPES_CACHE_OWNER=""
_TYPES_CACHE_JSON=""
_get_org_issue_types() {
  local owner=$1
  if [ "$_TYPES_CACHE_OWNER" = "$owner" ] && [ -n "$_TYPES_CACHE_JSON" ]; then
    echo "$_TYPES_CACHE_JSON"
    return 0
  fi
  local resp
  resp=$(gh api graphql \
    -f query='query($o:String!){organization(login:$o){issueTypes(first:50){nodes{id name description color isEnabled}}}}' \
    -F o="$owner" 2>/dev/null)
  local types
  types=$(echo "$resp" | jq -c '.data.organization.issueTypes.nodes // []')
  _TYPES_CACHE_OWNER="$owner"
  _TYPES_CACHE_JSON="$types"
  echo "$types"
}

# Reset the per-process cache (called after create/delete mutations).
_invalidate_types_cache() {
  _TYPES_CACHE_OWNER=""
  _TYPES_CACHE_JSON=""
}

# Look up a type id by case-insensitive name. Echoes empty if not found.
_find_type_id() {
  local owner=$1 name=$2
  _get_org_issue_types "$owner" | jq -r --arg s "$name" '
    .[] | select((.name | ascii_downcase) == ($s | ascii_downcase)) | .id
  ' | head -n1
}

# Translate "permission denied" GraphQL responses into a single, actionable line.
# Issue Type mutations require org-admin scope — users without that role need
# to ask their org owner (or fall back to manual creation in the org settings UI).
_handle_issue_type_error() {
  local action=$1 detail=$2
  if echo "$detail" | grep -qiE 'INSUFFICIENT_SCOPES|admin:org'; then
    echo -e "${ERR_RED}✗ ${action}: gh token is missing the 'admin:org' scope.${ERR_NC}" >&2
    echo "  Issue Type mutations are org-admin operations and need this scope." >&2
    echo "  Fix once with:" >&2
    echo "    gh auth refresh --hostname github.com --scopes admin:org" >&2
    echo "  …then re-run this command. Alternative: ask an org owner to run it." >&2
  elif echo "$detail" | grep -qiE 'permission|forbidden|not authorized'; then
    echo -e "${ERR_RED}✗ Permission denied: ${action} requires org-admin on this organisation.${ERR_NC}" >&2
    echo "  Manual fallback — ask an org owner to:" >&2
    echo "    1. Visit https://github.com/organizations/<org>/settings/issue-types" >&2
    echo "    2. ${action}" >&2
    echo "    3. Re-run this command (the create step will become a no-op)." >&2
  else
    echo -e "${ERR_RED}✗ ${action} failed:${ERR_NC}" >&2
    echo "  $detail" >&2
  fi
}

cmd_ensure_issue_types() {
  local DRY_RUN=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) DRY_RUN=1; shift ;;
      *) shift ;;
    esac
  done

  local owner
  owner=$(_get_issue_types_owner)
  # `exit 1` inside _get_issue_types_owner only kills the $() subshell — the
  # parent script keeps running with $owner empty unless we re-check here.
  [ -z "$owner" ] && exit 1

  local desired_json
  desired_json=$(jq -c '.workflow.issueTypes // []' .saasfoundry.json 2>/dev/null)
  if [ "$desired_json" = "[]" ] || [ -z "$desired_json" ]; then
    echo -e "${YELLOW}No workflow.issueTypes declared in .saasfoundry.json — nothing to ensure.${NC}"
    return 0
  fi

  local existing_json
  existing_json=$(_get_org_issue_types "$owner")

  echo -e "${BLUE}Ensuring issue types on org '${owner}'...${NC}"

  local owner_id=""
  local missing
  missing=$(jq -c --argjson existing "$existing_json" '
    [.[] | . as $d
      | select(($existing | map(.name | ascii_downcase) | index(($d.name | ascii_downcase))) | not)]
  ' <<<"$desired_json")

  local count
  count=$(echo "$missing" | jq 'length')
  if [ "$count" = "0" ]; then
    echo -e "${GREEN}✓ All declared issue types already exist on '${owner}'.${NC}"
    return 0
  fi

  echo "  → ${count} missing type(s) to create"

  local i name desc color
  for ((i=0; i<count; i++)); do
    name=$(echo "$missing" | jq -r ".[$i].name")
    desc=$(echo "$missing" | jq -r ".[$i].description // \"\"")
    color=$(echo "$missing" | jq -r ".[$i].color // \"GRAY\"")

    if [ "$DRY_RUN" = "1" ]; then
      echo "    [dry-run] would create: ${name} (${color})"
      continue
    fi

    if [ -z "$owner_id" ]; then
      owner_id=$(_get_org_node_id "$owner")
      if [ -z "$owner_id" ]; then
        echo -e "${ERR_RED}Error: Could not resolve org node id for '${owner}'${ERR_NC}" >&2
        exit 1
      fi
    fi

    local resp
    resp=$(gh api graphql \
      -f query='mutation($oid:ID!,$n:String!,$d:String,$c:IssueTypeColor){
        createIssueType(input:{ownerId:$oid,isEnabled:true,name:$n,description:$d,color:$c}){
          issueType{id name color}
        }
      }' \
      -F oid="$owner_id" -F n="$name" -F d="$desc" -F c="$color" 2>&1) || true

    # Treat "data + errors" partial responses as failures — GraphQL allows
    # both to coexist, and we don't want a half-broken type silently logged
    # as ✓ created.
    if echo "$resp" | jq -e '.data.createIssueType.issueType.id and (.errors | not)' > /dev/null 2>&1; then
      echo -e "    ${GREEN}✓ created${NC} ${name} (${color})"
    else
      _handle_issue_type_error "Create issue type '${name}'" "$resp"
      exit 1
    fi
  done

  _invalidate_types_cache
  echo -e "${GREEN}✓ ensure-issue-types complete${NC}"
}

cmd_assign_type() {
  if [ "$#" -lt 2 ]; then
    echo -e "${ERR_RED}Error: Missing arguments${ERR_NC}" >&2
    echo "Usage: $0 assign-type <issue-number> <type-name>" >&2
    exit 1
  fi
  local issue=$1 type_name=$2

  local owner
  owner=$(_get_issue_types_owner)
  [ -z "$owner" ] && exit 1

  local type_id
  type_id=$(_find_type_id "$owner" "$type_name")
  if [ -z "$type_id" ]; then
    echo -e "${ERR_RED}Error: Issue type '${type_name}' not found on org '${owner}'${ERR_NC}" >&2
    echo "  Run: $0 ensure-issue-types  (or create it manually in the org settings)" >&2
    exit 1
  fi

  local issue_id
  issue_id=$(gh issue view "$issue" --json id --jq '.id' 2>/dev/null)
  if [ -z "$issue_id" ]; then
    echo -e "${ERR_RED}Error: Could not find issue #${issue}${ERR_NC}" >&2
    exit 1
  fi

  local resp
  resp=$(gh api graphql \
    -f query='mutation($iid:ID!,$tid:ID!){
      updateIssueIssueType(input:{issueId:$iid,issueTypeId:$tid}){
        issue{number issueType{name}}
      }
    }' \
    -F iid="$issue_id" -F tid="$type_id" 2>&1) || true

  if echo "$resp" | jq -e '.data.updateIssueIssueType.issue.number and (.errors | not)' > /dev/null 2>&1; then
    local applied
    applied=$(echo "$resp" | jq -r '.data.updateIssueIssueType.issue.issueType.name // "?"')
    echo -e "${GREEN}✓ Issue #${issue} → type '${applied}'${NC}"
  else
    _handle_issue_type_error "Assign type '${type_name}' to #${issue}" "$resp"
    exit 1
  fi
}

cmd_delete_issue_type() {
  if [ "$#" -lt 1 ]; then
    echo -e "${ERR_RED}Error: Missing arguments${ERR_NC}" >&2
    echo "Usage: $0 delete-issue-type <type-name>" >&2
    exit 1
  fi
  local type_name=$1

  local owner
  owner=$(_get_issue_types_owner)
  [ -z "$owner" ] && exit 1

  local type_id
  type_id=$(_find_type_id "$owner" "$type_name")
  if [ -z "$type_id" ]; then
    echo -e "${YELLOW}Type '${type_name}' not present on org '${owner}' — nothing to delete.${NC}"
    return 0
  fi

  local resp
  resp=$(gh api graphql \
    -f query='mutation($tid:ID!){deleteIssueType(input:{issueTypeId:$tid}){clientMutationId}}' \
    -F tid="$type_id" 2>&1) || true

  if echo "$resp" | jq -e '.data.deleteIssueType and (.errors | not)' > /dev/null 2>&1; then
    _invalidate_types_cache
    echo -e "${GREEN}✓ Deleted issue type '${type_name}' from '${owner}'${NC}"
  else
    _handle_issue_type_error "Delete issue type '${type_name}'" "$resp"
    exit 1
  fi
}

# ───────────────────────────────────────────────────────────────────────────
# Command: milestone — the GitHub projection of the neutral release scope
# ───────────────────────────────────────────────────────────────────────────
#
# The concept lives in sf-workflow (#549); this is one projection of it.
# GitHub has native milestones, so the mapping is direct and completion is
# read from the API rather than recomputed here — a locally-derived
# percentage drifts from what the board shows the moment anyone moves an
# issue from the UI, and the board is what people look at.
#
# The version↔release association is carried in the milestone's own
# description, not in .saasfoundry.json. It belongs to the board, and a
# manifest copy would need a migration and would go stale on any UI edit.

MILESTONE_VERSION_MARKER="SRS versions:"
# Stamped the first time readiness runs, so scope drift is measurable later.
MILESTONE_FRAMED_MARKER="Framed at:"
# An acknowledgement lives on the milestone, not in a chat log nobody keeps.
MILESTONE_ACK_MARKER="Acknowledged:"

# Resolve a milestone number from its title, searching open and closed.
# Prints the number on stdout, or nothing when there is no such milestone.
milestone_number_by_title() {
  local repo=$1 title=$2
  # gh's --jq takes an expression and nothing else: it has no --arg. Passing one
  # there silently mangles the query, and on a repository with no milestones the
  # broken result is indistinguishable from "not found" — which is how this got
  # written and briefly looked correct. So fetch raw and let real jq bind the title.
  gh api "repos/${repo}/milestones?state=all&per_page=100" 2>/dev/null \
    | jq -r --arg t "$title" '.[] | select(.title == $t) | .number' 2>/dev/null | head -n 1
}

milestone_titles() {
  local repo=$1
  gh api "repos/${repo}/milestones?state=all&per_page=100" --jq '.[].title' 2>/dev/null
}

# Fail with the list of what does exist. "No milestone named X" alone sends
# the caller to the web UI to find out what it should have said.
milestone_not_found() {
  local repo=$1 title=$2
  echo -e "${ERR_RED}No milestone named \"${title}\" in ${repo}.${ERR_NC}" >&2
  local existing
  existing=$(milestone_titles "$repo" | paste -sd ', ' -)
  if [ -n "$existing" ]; then
    echo "Existing milestones: ${existing}" >&2
  else
    echo "This repository has no milestones yet — create one with: milestone create <name>" >&2
  fi
  exit 1
}

cmd_milestone() {
  local sub=${1:-}
  shift || true

  local repo
  repo=$(get_repo_owner_name)
  if [ -z "$repo" ]; then
    echo -e "${ERR_RED}Error: could not resolve the current repository (is this a git checkout with a GitHub remote?)${ERR_NC}" >&2
    exit 1
  fi

  case "$sub" in
    create)
      local name=$1; shift || true
      local description="" due="" version=""
      while [ $# -gt 0 ]; do
        case "$1" in
          --description) description=${2:-}; shift 2 ;;
          --due) due=${2:-}; shift 2 ;;
          --version) version=${2:-}; shift 2 ;;
          *) echo -e "${ERR_RED}milestone create: unknown flag $1${ERR_NC}" >&2; exit 1 ;;
        esac
      done

      # Never silently reuse. Two releases sharing a milestone is a scope
      # nobody can read afterwards, and it is an easy mistake to make twice.
      if [ -n "$(milestone_number_by_title "$repo" "$name")" ]; then
        echo -e "${ERR_RED}A milestone named \"${name}\" already exists.${ERR_NC}" >&2
        echo "Nothing was created. Use a different name, or edit the existing one." >&2
        exit 2
      fi

      [ -n "$version" ] && description="${description}

${MILESTONE_VERSION_MARKER} ${version}"

      local args=(-f "title=${name}")
      [ -n "$description" ] && args+=(-f "description=${description}")
      # GitHub wants ISO 8601; accept the date a human would type.
      #
      # 08:00Z, not midnight: GitHub normalises due_on into its own timezone handling and
      # midnight UTC lands on the PREVIOUS day — ask for the 31st, get the 30th. Verified
      # against the real API, which is the only place this shows up. 08:00Z is what
      # GitHub's own UI sends for the same reason.
      [ -n "$due" ] && args+=(-f "due_on=${due}T08:00:00Z")

      local created
      created=$(gh api "repos/${repo}/milestones" "${args[@]}" 2>&1) || {
        echo -e "${ERR_RED}Failed to create milestone \"${name}\"${ERR_NC}" >&2
        echo "$created" >&2
        exit 1
      }
      echo -e "${GREEN}✓ Milestone \"${name}\" created${NC}"
      echo "$created" | jq -r '"  \(.html_url)"' 2>/dev/null || true
      ;;

    list)
      local state="open" as_json=0
      while [ $# -gt 0 ]; do
        case "$1" in
          --state)
            state=${2-}
            shift
            [ $# -gt 0 ] && shift
            ;;
          --json) as_json=1; shift ;;
          *) echo -e "${ERR_RED}milestone list: unknown flag $1${ERR_NC}" >&2; exit 1 ;;
        esac
      done

      # The state goes into the URL below, on both outputs: it is checked before either of them.
      case "$state" in
        open | closed | all) ;;
        *)
          echo -e "${ERR_RED}milestone list: --state must be open, closed or all, got \"${state}\".${ERR_NC}" >&2
          exit 1
          ;;
      esac

      if [ "$as_json" = "1" ]; then
        # The adapter contract the line resolver reads (#1433): one JSON array on stdout,
        # [{"id","title","state","dueOn"}], and nothing else there. `id` is opaque (GitHub's
        # number as a string: another adapter puts its own), `dueOn` is the UTC date
        # YYYY-MM-DD or null, never the timestamp GitHub stores. Every page is read, so a
        # repository with more than 100 milestones is not cut short. A failed call exits 1
        # with no stdout: an empty array would read as "no milestone", which is a different answer.
        local lines errors
        errors=$(mktemp)
        lines=$(gh api "repos/${repo}/milestones?state=${state}&per_page=100" --paginate --jq \
          '.[] | {id: (.number | tostring), title: .title, state: .state, dueOn: (if .due_on then (.due_on | split("T")[0]) else null end)}' 2>"$errors") || {
          echo -e "${ERR_RED}milestone list: could not read the milestones of ${repo}.${ERR_NC}" >&2
          cat "$errors" >&2
          rm -f "$errors"
          exit 1
        }
        rm -f "$errors"
        printf '%s\n' "$lines" | jq -s '.'
        exit $?
      fi

      gh api "repos/${repo}/milestones?state=${state}&per_page=100" --jq \
        '.[] | "\(.title)\t\(.state)\t\(.closed_issues)/\(.open_issues + .closed_issues) closed"' 2>/dev/null
      ;;

    show)
      local name=$1
      local number
      number=$(milestone_number_by_title "$repo" "$name")
      [ -z "$number" ] && milestone_not_found "$repo" "$name"

      gh api "repos/${repo}/milestones/${number}" --jq \
        '"Milestone: \(.title)
State:     \(.state)
Progress:  \(.closed_issues)/\(.open_issues + .closed_issues) closed" +
         (if (.open_issues + .closed_issues) > 0
          then " (\(((.closed_issues * 100) / (.open_issues + .closed_issues)) | floor)%)"
          else " (empty)" end) +
         (if .due_on then "\nDue:       \(.due_on)" else "" end) +
         (if .description and (.description | length) > 0 then "\n\n\(.description)" else "" end)'
      ;;

    scope)
      local name=$1
      local number
      number=$(milestone_number_by_title "$repo" "$name")
      [ -z "$number" ] && milestone_not_found "$repo" "$name"
      # GitHub's issue-list index lags the issue itself by a few seconds: `scope` run
      # immediately after `assign` can come back empty while `show` already counts the
      # ticket. Observed against the real API. Nothing to work around here — but a caller
      # seeing an empty scope right after assigning should look again, not re-assign.
      gh api "repos/${repo}/issues?milestone=${number}&state=all&per_page=100" --jq \
        '.[] | "#\(.number)\t\(.state)\t\(.title)"' 2>/dev/null
      ;;

    assign)
      local ticket=${1:-} name=${2:-}
      # One bare issue number. A list used to reach the API as `issues/482 483 …`, which
      # GitHub resolves to #482, and the success line echoed the whole list back (#562).
      if ! [[ "$ticket" =~ ^[0-9]+$ ]]; then
        if [[ "$name" =~ ^[0-9]+$ ]]; then
          echo -e "${ERR_RED}milestone assign: arguments in the wrong order — expected <ticket> <milestone>, got \"${ticket}\" \"${name}\".${ERR_NC}" >&2
        else
          echo -e "${ERR_RED}milestone assign: <ticket> must be one issue number, got \"${ticket}\". Assign several tickets with one call each.${ERR_NC}" >&2
        fi
        echo "Usage: $0 milestone assign <ticket> <milestone>" >&2
        exit 1
      fi
      [ -z "$name" ] && { echo "Usage: $0 milestone assign <ticket> <milestone>" >&2; exit 1; }
      local number patched
      number=$(milestone_number_by_title "$repo" "$name")
      [ -z "$number" ] && milestone_not_found "$repo" "$name"
      patched=$(gh api "repos/${repo}/issues/${ticket}" -X PATCH -F "milestone=${number}" --jq '"\(.number) \(.milestone.number // "")"' 2>/dev/null) || {
        echo -e "${ERR_RED}Failed to assign #${ticket} to \"${name}\"${ERR_NC}" >&2
        exit 1
      }
      # Report only what the API confirms: the issue it patched, now on that milestone.
      if [ "$patched" != "${ticket} ${number}" ]; then
        echo -e "${ERR_RED}Failed to assign #${ticket} to \"${name}\": GitHub answered \"${patched}\" instead of \"${ticket} ${number}\"${ERR_NC}" >&2
        exit 1
      fi
      echo -e "${GREEN}✓ #${ticket} → milestone \"${name}\"${NC}"
      ;;

    # of <ticket> — the title of the milestone the ticket is in (#1434), nothing when it has none. The line a ticket
    # belongs to is found from it (workflow-cli.sh base-branch). Exit 1 when GitHub does not answer: "no milestone"
    # and "could not tell" are different answers, and only the first may fall back to the working branch.
    of)
      local ticket=${1:-}
      if ! [[ "$ticket" =~ ^[1-9][0-9]*$ ]]; then
        echo "Usage: $0 milestone of <ticket>" >&2
        exit 1
      fi
      gh api "repos/${repo}/issues/${ticket}" --jq '.milestone.title // empty' 2>/dev/null || {
        echo -e "${ERR_RED}milestone of: could not read #${ticket} in ${repo}.${ERR_NC}" >&2
        exit 1
      }
      ;;

    # open-tickets <name> [--json] — the tickets of a milestone that are still open (#1436). The freeze and the release
    # of a line wait for them (sf workflow line gate), so the answer is exact or there is none: exit 1 with nothing on
    # stdout for any failure, an unknown milestone and a lagging index included. An empty array would read as "nothing
    # open", which is a different answer. Only issues are listed: a pull request carrying the milestone is not a ticket.
    open-tickets)
      local name=${1:-} as_json=0
      shift || true
      while [ $# -gt 0 ]; do
        case "$1" in
          --json) as_json=1; shift ;;
          *) echo -e "${ERR_RED}milestone open-tickets: unknown flag $1${ERR_NC}" >&2; exit 1 ;;
        esac
      done
      if [ -z "$name" ] || [[ "$name" == --* ]]; then
        echo "Usage: $0 milestone open-tickets <name> [--json]" >&2
        exit 1
      fi

      local failure titles number counted listed tickets
      failure=$(mktemp)
      # every page of the milestones: past the hundredth one a title is not found, which is not "no such milestone"
      titles=$(gh api "repos/${repo}/milestones?state=all&per_page=100" --paginate --jq '.[] | {number: .number, title: .title}' 2>"$failure") || {
        echo -e "${ERR_RED}milestone open-tickets: could not read the milestones of ${repo}.${ERR_NC}" >&2
        cat "$failure" >&2
        rm -f "$failure"
        exit 1
      }
      number=$(printf '%s\n' "$titles" | jq -r --arg t "$name" 'select(.title == $t) | .number' 2>/dev/null | head -n 1)
      [ -z "$number" ] && { rm -f "$failure"; milestone_not_found "$repo" "$name"; }

      # The milestone counts its open issues and pull requests at once, and GitHub's issue list lags an assignment by a
      # few seconds (see scope and readiness): a list shorter than that count is a list that is missing a ticket, and a
      # gate that read it would pass. It is refused instead, so that a lag can only refuse, never pass.
      counted=$(gh api "repos/${repo}/milestones/${number}" --jq '.open_issues' 2>"$failure") || {
        echo -e "${ERR_RED}milestone open-tickets: could not read the milestone \"${name}\" of ${repo}.${ERR_NC}" >&2
        cat "$failure" >&2
        rm -f "$failure"
        exit 1
      }
      listed=$(gh api "repos/${repo}/issues?milestone=${number}&state=open&per_page=100" --paginate --jq \
        '.[] | {ticket: (.number | tostring), title: .title, url: (.html_url // null), parent: (if .parent_issue_url then (.parent_issue_url | split("/") | last) else null end), pullRequest: (.pull_request != null)}' 2>"$failure") || {
        echo -e "${ERR_RED}milestone open-tickets: could not read the open tickets of \"${name}\" in ${repo}.${ERR_NC}" >&2
        cat "$failure" >&2
        rm -f "$failure"
        exit 1
      }
      rm -f "$failure"
      listed=$(printf '%s\n' "$listed" | jq -s '.' 2>/dev/null) || {
        echo -e "${ERR_RED}milestone open-tickets: GitHub answered something that is not a list of issues.${ERR_NC}" >&2
        exit 1
      }
      if ! [[ "$counted" =~ ^[0-9]+$ ]] || [ "$(printf '%s' "$listed" | jq 'length')" -lt "$counted" ]; then
        echo -e "${ERR_RED}milestone open-tickets: GitHub's issue index has not caught up with \"${name}\" (it counts ${counted} open, the list holds $(printf '%s' "$listed" | jq 'length')); run it again in a moment.${ERR_NC}" >&2
        exit 1
      fi
      tickets=$(printf '%s' "$listed" | jq '[.[] | select(.pullRequest | not) | {ticket, title, url, parent}]')
      if [ "$as_json" = "1" ]; then
        printf '%s\n' "$tickets"
        exit 0
      fi
      # a title is written by whoever opened the ticket: no control character reaches a terminal through it
      printf '%s' "$tickets" | jq -r '.[] | "#\(.ticket)\t\(.title | explode | map(if . < 32 or (. >= 127 and . <= 159) then 63 else . end) | implode)"'
      ;;

    associate)
      local name=$1 page=$2
      local number
      number=$(milestone_number_by_title "$repo" "$name")
      [ -z "$number" ] && milestone_not_found "$repo" "$name"

      local current
      current=$(gh api "repos/${repo}/milestones/${number}" --jq '.description // ""' 2>/dev/null)

      # Associating the same page twice is a no-op, not a duplicate line.
      if printf '%s' "$current" | grep -qF -- "$page"; then
        echo -e "${YELLOW}\"${name}\" is already associated with ${page}${NC}"
        exit 0
      fi

      local updated
      if printf '%s' "$current" | grep -qF -- "$MILESTONE_VERSION_MARKER"; then
        updated=$(printf '%s' "$current" | sed "s|^\(${MILESTONE_VERSION_MARKER}.*\)$|\1, ${page}|")
      else
        updated="${current}

${MILESTONE_VERSION_MARKER} ${page}"
      fi

      gh api "repos/${repo}/milestones/${number}" -X PATCH -f "description=${updated}" >/dev/null 2>&1 || {
        echo -e "${ERR_RED}Failed to associate ${page} with \"${name}\"${ERR_NC}" >&2
        exit 1
      }
      echo -e "${GREEN}✓ \"${name}\" now carries ${page}${NC}"
      ;;

    # progress <ticket> — where the release stands, after this ticket closed.
    #
    # `readiness` answers the same question and had no caller but its own unit
    # tests (#572), so a version filled up and nobody was told. This is the
    # cheap version, meant to run on every Done: ONE api call, because the issue
    # payload already carries its milestone's open/closed counts.
    #
    # It reports on a change of state, never on every tick. Announcing "37/49"
    # after each transition is how a signal becomes wallpaper.
    progress)
      local ticket=$1
      [ -z "$ticket" ] && exit 0

      local payload
      payload=$(gh api "repos/${repo}/issues/${ticket}" 2>/dev/null) || exit 0

      local title open closed
      title=$(printf '%s' "$payload" | jq -r '.milestone.title // ""')
      [ -z "$title" ] && exit 0          # no milestone: costs nothing, says nothing

      open=$(printf '%s' "$payload" | jq -r '.milestone.open_issues // 0')
      closed=$(printf '%s' "$payload" | jq -r '.milestone.closed_issues // 0')
      local total=$((open + closed))
      [ "$total" -eq 0 ] && exit 0

      local pct=$(( closed * 100 / total ))

      if [ "$open" -eq 0 ]; then
        echo ""
        echo -e "${GREEN}◆ « ${title} » is complete — ${closed}/${total}.${NC}"
        echo "  Everything this release contains is merged. The next step is the cut."
        echo "  Where it stands, in full:  workflow-cli.sh milestone readiness \"${title}\""
        exit 0
      fi

      # Quarters. Four notes across a release, plus the completion one — enough to
      # feel the version filling up, few enough to stay worth reading.
      local before=$(( (closed - 1) * 100 / total ))
      if [ $(( pct / 25 )) -ne $(( before / 25 )) ]; then
        echo ""
        echo -e "${BLUE}◆ « ${title} » — ${closed}/${total} closed (${pct}%), ${open} still open.${NC}"
      fi
      exit 0
      ;;

    readiness)
      local name=$1; shift || true
      local acknowledge=""
      while [ $# -gt 0 ]; do
        case "$1" in
          --acknowledge) acknowledge=${2:-}; shift 2 ;;
          *) echo -e "${ERR_RED}milestone readiness: unknown flag $1${ERR_NC}" >&2; exit 1 ;;
        esac
      done

      local number
      number=$(milestone_number_by_title "$repo" "$name")
      [ -z "$number" ] && milestone_not_found "$repo" "$name"

      local payload open closed total pct
      payload=$(gh api "repos/${repo}/milestones/${number}" 2>/dev/null)
      open=$(printf '%s' "$payload" | jq -r '.open_issues')
      closed=$(printf '%s' "$payload" | jq -r '.closed_issues')
      total=$((open + closed))

      echo ""
      echo "Release readiness — ${name}"
      echo ""
      if [ "$total" -eq 0 ]; then
        echo "  This milestone holds nothing yet."
        echo "  Assign the tickets it covers before reading anything into it:"
        echo "    workflow-cli.sh milestone assign <ticket> \"${name}\""
        echo ""
        exit 2
      fi

      pct=$(( (closed * 100) / total ))
      echo "  ${closed}/${total} closed (${pct}%)"

      # Drift. The framed size is stamped on the milestone the first time readiness runs,
      # so "what moved in or out since it was framed" is answerable later rather than
      # reconstructed from memory — which is to say, not answerable at all.
      local description framed
      description=$(printf '%s' "$payload" | jq -r '.description // ""')
      framed=$(printf '%s' "$description" | sed -n "s/^${MILESTONE_FRAMED_MARKER} \([0-9]*\).*/\1/p" | head -n 1)
      if [ -n "$framed" ]; then
        if [ "$total" -gt "$framed" ]; then
          echo "  scope grew: framed at ${framed}, now ${total} (+$((total - framed)))"
        elif [ "$total" -lt "$framed" ]; then
          echo "  scope shrank: framed at ${framed}, now ${total} (-$((framed - total)))"
        else
          echo "  scope unchanged since it was framed (${framed})"
        fi
      else
        gh api "repos/${repo}/milestones/${number}" -X PATCH \
          -f "description=${description}

${MILESTONE_FRAMED_MARKER} ${total} tickets" >/dev/null 2>&1 || true
        echo "  framed at ${total} tickets — drift will be reported from here on"
      fi

      if [ "$open" -gt 0 ]; then
        local still_open
        still_open=$(gh api "repos/${repo}/issues?milestone=${number}&state=open&per_page=100" --jq \
          '.[] | "    #\(.number)  \(.title)"' 2>/dev/null)
        echo ""
        if [ -n "$still_open" ]; then
          echo "  Still open:"
          printf '%s\n' "$still_open"
        else
          # The milestone counts N open but the issue-list index has not caught up — it
          # lags by a few seconds after an assignment. Printing an empty "Still open:"
          # under a count of N reads as a bug in this report, so say which number to
          # trust instead.
          echo "  Still open: ${open}, but GitHub's issue index has not caught up yet."
          echo "  The count above is authoritative; re-run in a moment to see which."
        fi
      fi
      echo ""

      if [ "$open" -eq 0 ]; then
        echo -e "${GREEN}✓ Everything in \"${name}\" is closed.${NC}"
        echo ""
        exit 0
      fi

      # Never a refusal. Exit 2 is a prompt for an acknowledgement, and the acknowledged
      # path always proceeds — a report that blocks a hotfix behind an unfinished milestone
      # gets disabled for good, and the tag is a joint call, not a checkbox. The one thing
      # that waits for the open tickets is the freeze or release of a line (#1436), and it
      # reads them itself: an acknowledgement does not pass it.
      if [ -z "$acknowledge" ]; then
        echo -e "${ERR_YELLOW}${open} ticket(s) still open in \"${name}\".${ERR_NC}" >&2
        echo "This blocks no ticket; an acknowledgement does not pass the gate of a line (sf workflow line gate). To proceed, say why:" >&2
        echo "  workflow-cli.sh milestone readiness \"${name}\" --acknowledge \"<reason>\"" >&2
        echo "" >&2
        exit 2
      fi

      gh api "repos/${repo}/milestones/${number}" -X PATCH \
        -f "description=${description}

${MILESTONE_ACK_MARKER} released with ${open} open — ${acknowledge}" >/dev/null 2>&1 || {
        echo -e "${ERR_RED}Could not record the acknowledgement on \"${name}\"${ERR_NC}" >&2
        exit 1
      }
      echo -e "${GREEN}✓ Acknowledged: ${open} ticket(s) left open — ${acknowledge}${NC}"
      echo "  Recorded on the milestone, so the decision survives the conversation."
      echo ""
      ;;

    *)
      echo -e "${ERR_RED}Unknown milestone subcommand: ${sub}${ERR_NC}" >&2
      echo "Expected: create | list | show | scope | assign | associate | of | open-tickets | readiness | progress" >&2
      exit 1
      ;;
  esac
}

# ───────────────────────────────────────────────────────────────────────────
# The adapter contract (#1503)
# ───────────────────────────────────────────────────────────────────────────

# `capabilities [--json]`: what this adapter implements, declared, so that workflow-cli.sh never has to guess it.
#
# An adapter that lacks a command used to answer "Unknown command" with exit 1, which is also the exit code of a failed
# read, and the guards of workflow-cli.sh let a failed read through: on a tool without `get-labels` they were absent.
# workflow-cli.sh now asks this command once and refuses, with exit 2, an adapter that does not answer it or whose
# contract it cannot read, and any command the adapter does not declare, that command alone. See .claude/docs/exit-codes.md.
#
#   contract   the version of this declaration; workflow-cli.sh reads one version and refuses another
#   commands   the core: the commands the guards and rules of workflow-cli.sh read through. One an adapter lacks refuses the
#              commands whose guards read it, naming it, and nothing else
#   optional   capabilities, each with the commands it adds; every other command is declared here, and is asked for by the
#              one place that sends it
#
# Local on purpose: no .saasfoundry.json, no gh, no network, so that being offline never reads as "no contract". It
# always prints JSON (--json is accepted for symmetry with the other reads). A spec keeps `commands` equal to the core of
# workflow-cli.sh (WF_CORE_COMMANDS) and every command declared here equal to a command of the usage below.
cmd_capabilities() {
  local arg
  for arg in "$@"; do
    if [ "$arg" != "--json" ]; then
      echo -e "${ERR_RED}capabilities: unknown argument ${arg}${ERR_NC}" >&2
      echo "Usage: $0 capabilities [--json]" >&2
      exit 1
    fi
  done
  cat <<'JSON'
{
  "contract": 1,
  "commands": [
    "status",
    "update-status",
    "get-labels",
    "get-issue-type",
    "get-parent",
    "list-incomplete-children"
  ],
  "optional": {
    "ticket": ["create-ticket", "create-subtask", "create-epic", "add-to-project", "get-ticket", "edit-ticket", "comment", "list"],
    "complexity": ["set-complexity", "get-complexity"],
    "hierarchy": ["link-subtask", "unlink-subtask"],
    "srs": ["inspect-srs-tickets"],
    "milestone": ["milestone"],
    "ui": ["set-ui", "clear-ui", "record-ui-validation", "get-ui-validation"],
    "label": ["ensure-label"],
    "issue-types": ["ensure-issue-types", "assign-type", "delete-issue-type"],
    "pull-request": ["create-pr", "ready-pr", "draft-pr", "local-ci-gate"]
  }
}
JSON
}

# ───────────────────────────────────────────────────────────────────────────
# Router
# ───────────────────────────────────────────────────────────────────────────

case "$COMMAND" in
  create-pr | ready-pr | local-ci-gate) refuse_in_delegated_worktree "$COMMAND" "$@" ;;
esac

print_usage() {
  echo "Usage: $0 <command> [args...]"
  echo ""
  echo "Available commands:"
  echo "  help | --help | -h                       Print this usage"
  echo "  capabilities [--json]                    The contract this adapter declares: its version, its core commands and the optional"
  echo "                                           capabilities (what workflow-cli.sh reads once; local, it asks neither gh nor the network)"
  echo "  create-ticket <story|task|issue> <title> [--body-file <f>] [--complexity <c>] [--nature <n>] [--milestone <m>] [--ui]"
  echo "                [--internal | --drafting <new|update>]"
  echo "                                           Create a top-level ticket on the board in Backlog, typed and labelled"
  echo "  create-subtask <parent> <title> [body] [--type <epic|story|task|issue>] [--milestone <m>] [--ui]"
  echo "                [--internal | --drafting <new|update>]"
  echo "                                           Create a sub-issue linked to parent (default type: story)"
  echo "                                           --internal: an internal task; --drafting: a task that drafts the SRS"
  echo "  create-epic <title> [body]               Create a top-level Epic (no parent)"
  echo "  comment <ticket> <body-file|->           Record a note on the ticket"
  echo "  status <ticket>                          Read status from the project board"
  echo "  update-status <ticket> <status-name>     Write status on the project board"
  echo "  add-to-project <ticket> [--status <s>] [--json]"
  echo "                                           Put an issue on the board (default Backlog; one already there keeps its status,"
  echo "                                           one there with no status gets it; --json prints the resulting board status)"
  echo "  set-complexity <ticket> <level>          bug | low | medium | complex"
  echo "  get-complexity <ticket>                  Read current complexity label"
  echo "  get-labels <ticket>                      Print every label name (one per line)"
  echo "  ensure-label <name> [--description <text>]"
  echo "                                           Create the label when it is missing; prints created or already"
  echo "  set-ui <ticket>                         Mark the ticket as a change of the user interface (label ui)"
  echo "  clear-ui <ticket>                        Remove the ui marker"
  echo "  record-ui-validation <ticket> (--mockup <link-or-path> --approved-by <name> | --supplied \"<what>\") [--date <YYYY-MM-DD>]"
  echo "                                           Record the developer's mockup validation on the ticket"
  echo "  get-ui-validation <ticket>               Print the latest validation record as JSON (nothing when there is none)"
  echo "  list-incomplete-children <parent>       Print native children whose board Status is not Done"
  echo "  inspect-srs-tickets <parent> --fr ID=URL...  Inspect open/closed SRS ticket candidates as JSON"
  echo "  link-subtask <parent> <child>           Idempotently attach an existing orphan child"
  echo "  unlink-subtask <parent> <child>         Detach a child from that parent (the issue stays open)"
  echo "  get-parent <child>                      Print the native parent issue as JSON"
  echo "  get-issue-type <ticket>                 Print the native issue type as JSON"
  echo "  get-ticket <ticket> [--json]             Print title + body (for scripting); --json: the issue as one JSON object"
  echo "                                           (labels, board status, comments with their author association)"
  echo "  edit-ticket <ticket> [--title <t>] [--body-file <f|->]"
  echo "                                           Rewrite the title and/or the body of an issue; nothing else of it changes"
  echo "  create-pr <ticket> [--draft] [--head <branch>] [--base <branch>]"
  echo "                                           Open PR for the ticket branch (current branch, else the ticket branch pushed at HEAD)"
  echo "                                           --head names the ticket branch pushed to origin when the checkout is on another"
  echo "                                           branch (a worktree agent's host branch); origin must hold it at the local HEAD"
  echo "                                           --base is the line the PR targets (workflow-cli.sh create-pr passes it); a release PR ignores it"
  echo "  ready-pr <ticket> [--head <branch> | --pr <number>]"
  echo "                                           Mark the ticket PR ready for review"
  echo "  draft-pr <ticket> [--head <branch> | --pr <number>]"
  echo "                                           Return the ticket PR to draft"
  echo "                                           Off the ticket branch (the primary checkout), the ticket's one open PR is found"
  echo "                                           on GitHub from the branch naming; its head must be origin's commit for that branch"
  echo "  local-ci-gate <ticket> [--head <branch> | --pr <number>] [--skip-local-ci \"<reason>\"]"
  echo "                                           Check the required local CI statuses on the ticket PR head (changes nothing)"
  echo "  list [status]                            List project items (optionally filtered)"
  echo "  milestone <sub> [args]                   create|list|show|scope|assign|associate|of|open-tickets|readiness"
  echo "  milestone list [--state open|closed|all] [--json]"
  echo "                                           --json prints [{\"id\",\"title\",\"state\",\"dueOn\"}] (dueOn: UTC YYYY-MM-DD or null)"
  echo "  milestone of <ticket>                    Print the title of the milestone the ticket is in (nothing when it has none)"
  echo "  milestone open-tickets <name> [--json]   The open tickets of a milestone, never pull requests (what sf workflow line gate reads)"
  echo "                                           --json prints [{\"ticket\",\"title\",\"url\",\"parent\"}]; any failure exits 1 with no stdout"
  echo "  cache-clear                              Drop the on-disk schema cache"
  echo "  ensure-issue-types [--dry-run]           Idempotently create missing issue types from .saasfoundry.json"
  echo "  assign-type <issue> <type>               Assign a native GitHub Issue Type (sf-epic|sf-story|sf-task|sf-issue)"
  echo "  delete-issue-type <type>                 Remove an issue type from the org (cleanup)"
}

case "$COMMAND" in
  help | --help | -h) print_usage ;;
  capabilities)       cmd_capabilities "$@" ;;
  create-subtask)     cmd_create_subtask "$@" ;;
  create-epic)        cmd_create_epic "$@" ;;
  create-ticket)      cmd_create_ticket "$@" ;;
  comment)            cmd_comment "$@" ;;
  update-status)      cmd_update_status "$@" ;;
  add-to-project)     cmd_add_to_project "$@" ;;
  status)             cmd_status "$@" ;;
  set-complexity)     cmd_set_complexity "$@" ;;
  get-complexity)     cmd_get_complexity "$@" ;;
  get-labels)         cmd_get_labels "$@" ;;
  ensure-label)       cmd_ensure_label "$@" ;;
  set-ui)            cmd_set_ui "$@" ;;
  clear-ui)           cmd_clear_ui "$@" ;;
  record-ui-validation) cmd_record_ui_validation "$@" ;;
  get-ui-validation)  cmd_get_ui_validation "$@" ;;
  list-incomplete-children) cmd_list_incomplete_children "$@" ;;
  inspect-srs-tickets) cmd_inspect_srs_tickets "$@" ;;
  link-subtask) cmd_link_subtask "$@" ;;
  unlink-subtask) cmd_unlink_subtask "$@" ;;
  get-parent)        cmd_get_parent "$@" ;;
  get-issue-type)     cmd_get_issue_type "$@" ;;
  get-ticket)         cmd_get_ticket "$@" ;;
  edit-ticket)        cmd_edit_ticket "$@" ;;
  create-pr)          cmd_create_pr "$@" ;;
  ready-pr)           cmd_ready_pr "$@" ;;
  draft-pr)           cmd_draft_pr "$@" ;;
  local-ci-gate)      cmd_local_ci_gate "$@" ;;
  list)               cmd_list "$@" ;;
  cache-clear)        cmd_cache_clear "$@" ;;
  ensure-issue-types) cmd_ensure_issue_types "$@" ;;
  assign-type)        cmd_assign_type "$@" ;;
  delete-issue-type)  cmd_delete_issue_type "$@" ;;
  milestone)          cmd_milestone "$@" ;;
  "")
    echo -e "${RED}Error: No command specified${NC}"
    echo ""
    print_usage
    exit 1
    ;;
  *)
    echo -e "${RED}Error: Unknown command '${COMMAND}'${NC}"
    echo "Available: help, capabilities, create-ticket, create-subtask, create-epic, comment, status, update-status, add-to-project, set-complexity, get-complexity, get-labels, ensure-label, set-ui, clear-ui, record-ui-validation, get-ui-validation, list-incomplete-children, inspect-srs-tickets, link-subtask, unlink-subtask, get-parent, get-issue-type, get-ticket, edit-ticket, create-pr, ready-pr, draft-pr, local-ci-gate, list, cache-clear, ensure-issue-types, assign-type, delete-issue-type, milestone"
    exit 1
    ;;
esac
