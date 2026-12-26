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
# The entry point of the creation commands (#1543), named by the refusal of a creation that did not come through it: the
# workflow script that sits next to this tool skill, in whichever skills folder this copy is (.claude/skills, .agents/skills).
# A project that holds this tool skill alone has no such script: WORKFLOW_CLI stays empty, and the refusal says to install the
# workflow skill instead of naming a path that does not exist.
WORKFLOW_CLI=""
_sf_tool_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"
if [[ -n "$_sf_tool_dir" && -f "${_sf_tool_dir}/../sf-workflow/escape-hatches.md" ]]; then
  ESCAPE_HATCHES_DOC="$(cd "${_sf_tool_dir}/../sf-workflow" && pwd -P)/escape-hatches.md"
  ESCAPE_HATCHES_DOC="${ESCAPE_HATCHES_DOC#"$(pwd -P)"/}"
fi
if [[ -n "$_sf_tool_dir" && -f "${_sf_tool_dir}/../sf-workflow/workflow-cli.sh" ]]; then
  WORKFLOW_CLI="$(cd "${_sf_tool_dir}/../sf-workflow" && pwd -P)/workflow-cli.sh"
  WORKFLOW_CLI="${WORKFLOW_CLI#"$(pwd -P)"/}"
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
# board (identified by PROJECT_NUMBER). "unreadable": true is added when GitHub
# answered errors and no status of that board was read: null then says nothing.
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
    | ((.errors // []) | length) as $errors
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
        | if .status == null and $errors > 0 then . + {unreadable: true} else . end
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
    spike)
      cat <<EOF
## Idea

${title}

## Brainstorm

The last comment headed "Brainstorm" holds the options, what was ruled out, the open questions and the decision this spike ends on. \`workflow-cli.sh spike show <ticket>\` prints it.
EOF
      ;;
  esac
}

# A spike is told apart from any ticket by its type alone, so nothing is created unless the type can be given to it: the
# project declares sf-spike and the organisation has it.
require_spike_type() {
  if ! jq -e 'any(.workflow.issueTypes[]?; (.name | ascii_downcase) == "sf-spike")' .saasfoundry.json >/dev/null 2>&1; then
    echo -e "${ERR_RED}✗ sf-spike is not in workflow.issueTypes of .saasfoundry.json, so no spike was created.${ERR_NC}" >&2
    echo "  Add { \"name\": \"sf-spike\", \"color\": \"YELLOW\" } to that list, then run: $0 ensure-issue-types" >&2
    exit 1
  fi
  local owner
  owner=$(_get_issue_types_owner)
  [ -n "$owner" ] || exit 1
  _require_org_issue_types "$owner" "no spike was created"
  if [ -z "$(_find_type_id "$owner" sf-spike)" ]; then
    echo -e "${ERR_RED}✗ Issue type 'sf-spike' was not found on org '${owner}', so no spike was created.${ERR_NC}" >&2
    echo "  It is created once for the organisation (admin:org scope): $0 ensure-issue-types" >&2
    exit 1
  fi
}

# ───────────────────────────────────────────────────────────────────────────
# The creation commands write the board, nothing else (#1543)
#
# create-ticket, create-subtask and create-epic write the board: the issue, its labels, its comments, the board item, the type,
# the milestone. The rules a creation passes are the workflow's, whatever board holds the tickets: rule 8 (the SRS ticket gate,
# its exempt kinds, --bypass-srs), what a ticket cannot be (a type, a complexity or a nature that does not exist, --internal
# and --drafting together...) and the milestone a child inherits. They are in ticket-rules.sh of the workflow skill, applied by
# workflow-cli.sh before it calls this script. What they decided reaches this script in its environment, set by workflow-cli.sh
# for this call alone:
#   SF_WORKFLOW_ROUTED    the creation command that went through the rules; without it the command is refused (below)
#   SF_TICKET_SRS_EXEMPT  the exempt kind the ticket passes as: the note on creation and the srs-exempt comment record it
#   SF_TICKET_MILESTONE   the milestone of the parent, for a subtask that names none
# ───────────────────────────────────────────────────────────────────────────

SRS_EXEMPT_KIND="" INHERITED_MILESTONE=""

# require_routed_creation <command> [argument...]: a creation that did not come through workflow-cli.sh skipped the rules, so it is
# refused (exit 2) and names the command to run. The marker is no secret and no security boundary: it tells a caller who mistook
# this script for the entry point where the entry point is, and a guard hook refuses an agent call that sets it, in the forms it
# reads (an assignment, `printf -v`, `read`, a wrapper such as `env` or `script`). A script file that sets it, or a variable built
# at run time, is out of its reach: the marker stops a mistake, not a determined caller. A routed call leaves what the rules
# decided in SRS_EXEMPT_KIND and INHERITED_MILESTONE.
require_routed_creation() {
  local command=$1
  shift
  if [ "${SF_WORKFLOW_ROUTED:-}" = "$command" ]; then
    SRS_EXEMPT_KIND="${SF_TICKET_SRS_EXEMPT:-}"
    INHERITED_MILESTONE="${SF_TICKET_MILESTONE:-}"
    return 0
  fi
  echo -e "${ERR_RED}✗ ${command} is not run on the board script: the rules of ticket creation (rule 8, what a ticket cannot be, the milestone of a child) are applied by workflow-cli.sh, which then calls this script. Nothing was created.${ERR_NC}" >&2
  if [ -z "$WORKFLOW_CLI" ]; then
    # This tool skill stands alone: the script it names is not there, so the way out is to install the skill that holds it
    echo "  The workflow skill is not installed next to this tool skill (no sf-workflow folder with workflow-cli.sh): it holds the entry point of the creation commands. Install it with \`sf update\`, which deposits the workflow skill of the project, then run: workflow-cli.sh ${command} …" >&2
    exit 2
  fi
  printf '  Run: %s %s' "$WORKFLOW_CLI" "$command" >&2
  [ "$#" -eq 0 ] || printf ' %q' "$@" >&2
  printf '\n' >&2
  echo "  If workflow-cli.sh runs it and lands here again, its copy predates this routing: refresh the skills with \`sf update\` (a copy you edited is kept, and the new one is written next to it as <file>.saasfoundry.new: merge it)." >&2
  exit 2
}

# ───────────────────────────────────────────────────────────────────────────
# Drafting tickets and internal tasks (#1455)
#
# A ticket that drafts or amends the SRS cannot come from an SRS page: it writes it. --drafting <new|update> creates it
# with its srs:new / srs:update label, applied by `gh issue create` itself, so no such ticket exists without the label
# that puts it under the drafting guards (update-status refuses it every testing and review status; transition-drafting
# drives it, and its spawning phase files the delivery tickets). --internal marks a task with the label `internal`: the
# kind internal-task, which passes rule 8 only when the project exempts it. Neither label is a nature label: `internal`
# skips no testing step, and nature:* stays the developer's. What a drafting or internal ticket cannot be is checked by the
# rules of the workflow skill, before this script runs.
# ───────────────────────────────────────────────────────────────────────────

INTERNAL_LABEL="internal"

# drafting_label <value>: the srs:* label of a --drafting value (new | update), which the rules of the workflow skill checked.
drafting_label() {
  echo "srs:$1"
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
  local why="a kind the SRS ticket gate of this project exempts (\`sf srs ticket-gate status\`)"
  # A spike is no entry of the gate's list: it is the idea an SRS comes from
  [ "$SRS_EXEMPT_KIND" != spike ] || why="an idea to explore needs no SRS page"
  gh issue comment "$1" --body "Created without an SRS source: \`srs-exempt: ${SRS_EXEMPT_KIND}\`, ${why}." >/dev/null 2>&1 ||
    echo -e "${ERR_YELLOW}  The srs-exempt kind could not be recorded on #$1; record it by hand.${ERR_NC}" >&2
}

# ───────────────────────────────────────────────────────────────────────────
# --json on the three creations (#1575)
#
# stdout then holds one object and nothing else, {"ticket":"12","url":"https://…"}, and every other line goes to stderr. The object is
# written as soon as the ticket exists; a later step that fails still exits non-zero. The object says that the ticket exists, the exit
# code whether its creation is complete, so a caller never creates a second ticket because a late step failed.
# ───────────────────────────────────────────────────────────────────────────

CREATION_JSON=0

# From here on stdout is kept on descriptor 3 for the object, and what is said goes to stderr, in the colours of stderr.
answer_creation_as_json() {
  [ "$CREATION_JSON" = 0 ] || return 0
  CREATION_JSON=1
  exec 3>&1 1>&2
  RED=$ERR_RED GREEN=$ERR_GREEN YELLOW=$ERR_YELLOW BLUE=$ERR_BLUE NC=$ERR_NC
}

# answer_created_ticket <number> <url>: the object, right after the ticket was created. Says nothing without --json.
answer_created_ticket() {
  [ "$CREATION_JSON" = 1 ] || return 0
  jq -cn --arg ticket "$1" --arg url "$2" '{ticket: $ticket, url: $url}' >&3 || {
    echo -e "${ERR_RED}✗ Ticket #$1 exists ($2), but the answer of --json could not be written.${ERR_NC}" >&2
    exit 1
  }
  exec 3>&-
}

# ───────────────────────────────────────────────────────────────────────────
# Command: create-subtask
# ───────────────────────────────────────────────────────────────────────────

cmd_create_subtask() {
  # The arguments were checked by the rules of the workflow skill (ticket-rules.sh) before this script runs: they are
  # read here, not judged. The value flags can appear anywhere in either --flag <value> or --flag=<value> form.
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
      --json)
        answer_creation_as_json
        shift
        ;;
      --ui)
        UI=1
        shift
        ;;
      --internal)
        INTERNAL=1
        shift
        ;;
      --drafting)
        DRAFTING_LABEL=$(drafting_label "${2:-}")
        shift 2 2>/dev/null || shift
        ;;
      --milestone=*)
        MILESTONE="${1#--milestone=}"
        shift
        ;;
      --milestone)
        MILESTONE=${2:-}
        shift 2 2>/dev/null || shift
        ;;
      --bypass-srs=*)
        BYPASS_SRS_REASON="${1#--bypass-srs=}"
        shift
        ;;
      --bypass-srs)
        BYPASS_SRS_REASON=${2:-}
        shift 2 2>/dev/null || shift
        ;;
      --type=*)
        TICKET_TYPE="${1#--type=}"
        shift
        ;;
      --type)
        TICKET_TYPE=${2:-story}
        shift 2 2>/dev/null || shift
        ;;
      *)
        POSITIONAL+=("$1")
        shift
        ;;
    esac
  done

  PARENT_NUMBER="${POSITIONAL[0]:-}"
  TITLE="${POSITIONAL[1]:-}"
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

  # Rule 8 was applied by workflow-cli.sh (ticket-rules.sh): what this script prints and records of it is the exempt kind the
  # ticket passed as (SRS_EXEMPT_KIND), the developer's --bypass-srs reason, and the drafting marker.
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
  answer_created_ticket "$CHILD_NUMBER" "$ISSUE_URL"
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
  # be invisible to that release. --milestone picks another. The rule is the workflow's: workflow-cli.sh asked for the
  # parent's milestone and handed it over (SF_TICKET_MILESTONE). The child already exists and is linked, so a failed
  # assignment is reported with the command to rerun, not fatal.
  local milestone_source="--milestone"
  if [ -z "$MILESTONE" ]; then
    MILESTONE=$INHERITED_MILESTONE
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

  # The arguments and rule 8 (an Epic is never an exempt kind) were checked by workflow-cli.sh (ticket-rules.sh)
  while [ $# -gt 0 ]; do
    case "$1" in
      --json)
        answer_creation_as_json
        shift
        ;;
      --bypass-srs=*)
        BYPASS_SRS_REASON="${1#--bypass-srs=}"
        shift
        ;;
      --bypass-srs)
        BYPASS_SRS_REASON="${2:-}"
        shift 2 2>/dev/null || shift
        ;;
      *)
        POSITIONAL+=("$1")
        shift
        ;;
    esac
  done

  TITLE="${POSITIONAL[0]:-}"
  BODY="${POSITIONAL[1]:-}"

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
  answer_created_ticket "$EPIC_NUMBER" "$ISSUE_URL"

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
  # The arguments, the type, the complexity, the nature, the markers and rule 8 were checked by workflow-cli.sh
  # (ticket-rules.sh) before this script runs: they are read here, not judged.
  local -a POSITIONAL=()
  local BODY_FILE="" COMPLEXITY="" NATURE="" MILESTONE="" BYPASS_SRS_REASON="" UI=0 INTERNAL=0 DRAFTING_LABEL=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --json)
        answer_creation_as_json
        shift
        ;;
      --ui)
        UI=1
        shift
        ;;
      --internal)
        INTERNAL=1
        shift
        ;;
      --bypass-srs=*)
        BYPASS_SRS_REASON="${1#--bypass-srs=}"
        shift
        ;;
      --body-file | --complexity | --nature | --milestone | --bypass-srs | --drafting)
        case "$1" in
          --body-file) BODY_FILE=${2:-} ;;
          --complexity) COMPLEXITY=${2:-} ;;
          --nature) NATURE=${2:-} ;;
          --milestone) MILESTONE=${2:-} ;;
          --bypass-srs) BYPASS_SRS_REASON=${2:-} ;;
          --drafting) DRAFTING_LABEL=$(drafting_label "${2:-}") ;;
        esac
        shift 2 2>/dev/null || shift
        ;;
      *)
        POSITIONAL+=("$1")
        shift
        ;;
    esac
  done

  local TICKET_TYPE=${POSITIONAL[0]:-} TITLE=${POSITIONAL[1]:-}

  # The board configuration is read before creating anything, so a misconfigured
  # projectUrl stops here instead of leaving an issue that no board command can reach
  load_project_schema
  [ "$TICKET_TYPE" != spike ] || require_spike_type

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
  answer_created_ticket "$TICKET_NUMBER" "$ISSUE_URL"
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
    if ! "$0" assign-type "$TICKET_NUMBER" "sf-${TICKET_TYPE}" 2>/dev/null; then
      echo -e "${YELLOW}  (issue type 'sf-${TICKET_TYPE}' not assigned — run 'ensure-issue-types' or assign manually)${NC}"
      # For the other types the chip is cosmetic; without it a spike is an ordinary ticket to every guard
      [ "$TICKET_TYPE" != spike ] || MISSING+=("${WORKFLOW_CLI:-workflow-cli.sh} spike convert ${TICKET_NUMBER} --reason \"Created as a spike, and its type was not assigned\"")
    fi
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
  # GitHub refuses a longer comment: said here with exit 2, "nothing was sent", which a caller tells from a post that may have landed
  local length=0
  [ ! -f "$2" ] || length=$(jq -n --rawfile text "$2" '$text | length') || length=0
  if [ "$length" -gt 65536 ]; then
    echo -e "${ERR_RED}Error: the comment for #$1 is ${length} characters long, and GitHub takes 65536 at most. Nothing was sent.${ERR_NC}" >&2
    exit 2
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

  # An empty status of a board that was not read in full would read as "not on the board": fail instead
  if [ "$(echo "$info" | jq -r '.unreadable // false')" = "true" ]; then
    if [ "$json_mode" = 1 ]; then
      jq -n --argjson t "$ticket" --arg title "$title" --arg state "$state" '{ticket:$t, title:$title, state:$state, status:"", labels:[], error:"unreadable"}'
      exit 1
    fi
    echo -e "${ERR_RED}Error: the project board of #${ticket} could not be read (GitHub answered errors)${ERR_NC}" >&2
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

# list-children: every native child, whatever its status, as a JSON array of {number}. list-incomplete-children leaves the Done ones out,
# and a ticket whose children are all Done still delivered something (#1588). A page that fails, fails the command.
cmd_list_children() {
  if [ "$#" -ne 1 ]; then
    echo "Usage: $0 list-children <parent-ticket-number>" >&2
    exit 1
  fi
  local parent=$1 repo payload
  repo=$(get_repo_owner_name)
  if [[ -z "$repo" || "$repo" != */* ]]; then
    echo "Error: could not resolve the current repository." >&2
    return 1
  fi
  payload=$(gh api --paginate --slurp -H "Accept: application/vnd.github+json" "repos/${repo}/issues/${parent}/sub_issues?per_page=100" 2>/dev/null) || {
    echo "Error: could not list child issues for #${parent}." >&2
    return 1
  }
  printf '%s' "$payload" | jq -ce '
    if type == "array" and length > 0 and all(.[]; type == "array") and all(.[][]; (.number | type) == "number") then [.[][] | {number}]
    else error("Expected paginated sub-issue arrays") end' || {
    echo "Error: invalid child-issues response for #${parent}." >&2
    return 1
  }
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
  # Exit 3: the ticket was read and has no type, which a caller may tell from a read that failed (1)
  if printf '%s' "$payload" | jq -e 'type == "object" and (has("errors") | not) and (.data.repository.issue | type == "object" and has("issueType") and .issueType == null)' >/dev/null 2>&1; then
    echo "Error: #${ticket} has no issue type." >&2
    return 3
  fi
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
  # The issue goes to jq on its standard input: an argument is at most 128 KiB on Linux, and the comments of a ticket can hold more.
  # An answer with no list of comments is no answer: it would read as a ticket nobody commented on.
  printf '%s' "$data" | jq -c --argjson item "$info" '
    . as $issue
    | if ($issue.comments | type) != "array" then error("no comments") else . end
    | {
      number: $issue.number,
      title: ($issue.title // ""),
      body: ($issue.body // ""),
      state: (($issue.state // "") | ascii_upcase),
      stateReason: (if (($issue.stateReason // "") == "") then null else ($issue.stateReason | ascii_downcase) end),
      url: ($issue.url // ""),
      labels: [($issue.labels // [])[] | .name],
      boardStatus: ($item.status // null),
      comments: [$issue.comments[] | {body: (.body // ""), authorAssociation: (if ((.authorAssociation // "") == "") then null else .authorAssociation end)}]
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
# Commands: find-tickets, close-duplicate — the capability "find-or-create" (#1523)
#   find-tickets ((--contains <text> | --type <issue type>) [--since <ISO-8601 UTC>] [--state open|closed|all] | --ticket <n> [--with-edits])
#   close-duplicate <ticket> --of <ticket> [--comment <text>]
# `--type` lists the tickets of an issue type, one call for 100 of them: what `workflow-cli.sh spike search` reads one by one (#1531).
# `sf security ticket` files one ticket per shared blocker: it looks for the ticket that already lists an advisory
# (a marker line in its body) before it creates one, and closes the one it created if a concurrent run created an
# earlier one. Both read the list of issues itself (the open ones by cursor, the others by page of the REST list, newest first, never the search index, which
# lags behind a creation by seconds and would let two runs each see nothing).
#
# Nothing of an issue is ever passed to a command as an argument: an argument is at most 128 KiB on Linux, and an
# issue body is at most 64 KiB, written by anyone. A page of issues goes to jq on its standard input, and the pages
# are kept in a file of the run, which jq reads. The tickets of an author the repository does not believe (not an
# owner, a member or a collaborator, and not the account the command runs as) are dropped as each page is read, before
# any bound applies: they are counted and listed by number and author, never carried, so that a few hundred issues
# written by strangers cannot hide the ticket that is looked for, nor stop the command.
# ───────────────────────────────────────────────────────────────────────────

# A login as the contract reads it: what GitHub allows, plus the suffix of an app. Anything else is no login (null).
FIND_TICKETS_LOGIN_JQ='def login: if (type == "string") and test("^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\\[bot\\])?$") then . else null end;'

# One ticket as the contract reads it (the permission of its author is added once the authors are known).
FIND_TICKETS_FIELDS_JQ='{ number: .number,
        state: ((.state // "") | ascii_downcase),
        stateReason: (if ((.state_reason // "") == "") then null else (.state_reason | ascii_downcase) end),
        title: (.title // ""),
        body: (.body // ""),
        authorAssociation: (if ((.author_association // "") == "") then null else .author_association end),
        author: ((.user.login // null) | login),
        authorPermission: null,
        createdAt: .created_at,
        updatedAt: .updated_at }'

# The tickets of a repository as the contract reads them, one JSON object per ticket, never a pull request.
FIND_TICKETS_JQ="${FIND_TICKETS_LOGIN_JQ}"'[ .[] | select((has("pull_request") | not)) | '"${FIND_TICKETS_FIELDS_JQ}"' ]'

# One page of a search: the tickets whose body holds the needle, split into the ones to keep (a believed author, or the
# account the command runs as, whose ticket is kept whole so that a run can tell its own tickets are not believed) and
# the ones dropped (only their number and their author). With a type, the tickets of that type, all kept: only an account that can
# triage gives a type. It is compared here too, since a forge that does not know the filter lists every ticket.
FIND_TICKETS_PAGE_JQ="${FIND_TICKETS_LOGIN_JQ}"'
  def believed: ((.author_association // "") | ascii_upcase) as $a
    | ($type != "" or $a == "OWNER" or $a == "MEMBER" or $a == "COLLABORATOR" or ($viewer != "" and ((.user.login // "") == $viewer)));
  def wanted: if $type == "" then (.body // "") | contains($needle) else ((.type.name // "") | ascii_downcase) == ($type | ascii_downcase) end;
  if type != "array" then error("no list") else . end
  | [ .[] | select((has("pull_request") | not)) | select(wanted) ] as $matches
  | { kept: [ $matches[] | select(believed) | '"${FIND_TICKETS_FIELDS_JQ}"' ],
      ignored: [ $matches[] | select((believed) | not) | { number: .number, author: ((.user.login // null) | login) } ] }'

# The open issues are read by cursor (GraphQL), never by page number: a page number moves when an issue closes while the pages are read, and a ticket can fall
# between two pages, though the list says it reached its end. A cursor holds its place, and the issues of GraphQL are never pull requests, which a repository
# holds by the thousand and which the pages of the REST list count. The nodes are put in the shape of an issue of the REST list, which the jq above reads.
FIND_TICKETS_OPEN_QUERY='query($owner: String!, $name: String!, $after: String, $since: DateTime) { repository(owner: $owner, name: $name) { issues(states: OPEN, first: 100, after: $after, orderBy: {field: CREATED_AT, direction: DESC}, filterBy: {since: $since}) { pageInfo { hasNextPage endCursor } nodes { number state stateReason title body authorAssociation author { login __typename } createdAt updatedAt } } } }'
# A GraphQL answer that holds `errors`, or whose list says nothing about a next page, is no answer, even with exit 0: a part of the list would read as all of it.
FIND_TICKETS_OPEN_JQ='if type != "object" or has("errors") or (.data.repository.issues.pageInfo.hasNextPage | type) != "boolean" then error("not an answer") else . end
  | [ .data.repository.issues.nodes[] | select(. != null) | {
    number: .number, state: .state, state_reason: .stateReason, title: .title, body: .body, author_association: .authorAssociation,
    user: { login: (if (.author // null) == null then null else ((.author.login // "") + (if .author.__typename == "Bot" then "[bot]" else "" end)) end) },
    created_at: .createdAt, updated_at: .updatedAt } ]'
# The cursor of the next page, or nothing at the last one. A next page with no usable cursor is an answer that cannot be read, never the end of the list.
FIND_TICKETS_OPEN_CURSOR_JQ='.data.repository.issues.pageInfo | if .hasNextPage == true then (.endCursor | if (type == "string") and test("^[A-Za-z0-9+/=_-]{1,200}$") then . else error("no cursor") end) else "" end'

# One page of issues holds at most 100; the walk stops after this many pages (4000 issues) and says it did not reach the end.
FIND_TICKETS_MAX_PAGES=40
# The answer holds at most this many tickets and this many dropped ones (the others are counted): the contract bounds both.
FIND_TICKETS_MAX_KEPT=500
FIND_TICKETS_MAX_IGNORED=50
# The permission of an author is read for at most this many authors, once each.
FIND_TICKETS_MAX_AUTHORS=20
# The folder of the run in progress, removed when the command ends (see the trap in cmd_find_tickets).
FIND_TICKETS_TMP=""
# The saves of the body of a ticket the forge recorded, as the contract reads them: the time of each save (`editedAt`) and the whole body it wrote (`diff`).
# The account is not asked for: the command names none. The first save of a ticket is recorded twice, the second entry holding the body it replaced and the time
# the ticket was created. A failed call, or an answer that holds none of this, is `null`.
FIND_TICKETS_EDITS_QUERY='query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { userContentEdits(first: 20) { nodes { createdAt editedAt diff } } } } }'
FIND_TICKETS_EDITS_JQ='(if type != "object" or has("errors") then null else (.data.repository.issue.userContentEdits.nodes // null) end)
  | if . == null then null else [ .[] | { at: (.editedAt // .createdAt), diff: ((.diff // "") | tostring) } ] end'

# The account the command runs as, or nothing when the forge does not say: a token of a GitHub App has no account.
find_tickets_viewer() {
  local login
  login=$(gh api user 2>/dev/null | jq -r '.login // empty' 2>/dev/null) || login=""
  if [[ "$login" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$ ]]; then
    printf '%s' "$login"
  fi
}

# What the repository lets each author do, as a JSON object {login: permission}, read once per author for the first
# FIND_TICKETS_MAX_AUTHORS authors of the tickets of the file. An association is no proof of write access (a member of an
# organization, or a collaborator, may only read): the permission is. An owner is not looked up: an owner can write. An
# author whose permission cannot be read is left out, and the run goes by the association (an owner stands, a member or a
# collaborator is not enough to write on).
find_tickets_permissions() {
  local repo=$1 tickets_file=$2 login permission perms="{}"
  while IFS= read -r login; do
    [ -n "$login" ] || continue
    permission=$(gh api "repos/${repo}/collaborators/${login}/permission" 2>/dev/null | jq -r '.permission // empty' 2>/dev/null) || permission=""
    if [[ "$permission" =~ ^(admin|maintain|write|triage|read|none)$ ]]; then
      perms=$(jq -c --arg login "$login" --arg permission "$permission" '. + {($login): $permission}' <<<"$perms")
    fi
  done < <(jq -r --argjson max "$FIND_TICKETS_MAX_AUTHORS" '[.tickets[] | select(((.authorAssociation // "") | ascii_upcase) != "OWNER") | .author // empty | select(test("^[A-Za-z0-9][A-Za-z0-9-]{0,38}$"))] | unique | .[:$max] | .[]' "$tickets_file")
  printf '%s' "$perms"
}

# One page of the open issues, as GraphQL answers it: the page after `cursor` (none for the first), updated since `since` when given. Nothing of it is an argument.
find_tickets_open_page() {
  local repo=$1 cursor=$2 since=$3
  local -a args=(graphql -f query="$FIND_TICKETS_OPEN_QUERY" -f owner="${repo%%/*}" -f name="${repo#*/}")
  if [ -n "$cursor" ]; then args+=(-f after="$cursor"); fi
  if [ -n "$since" ]; then args+=(-f since="$since"); fi
  gh api "${args[@]}"
}

cmd_find_tickets() {
  local usage="Usage: $0 find-tickets ((--contains <text> | --type <issue type>) [--since <YYYY-MM-DDTHH:MM:SSZ>] [--state open|closed|all] | --ticket <number> [--with-edits])"
  local needle="" type="" since="" ticket="" has_needle=0 has_type=0 state="" has_state=0 with_edits=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --with-edits)
        with_edits=1
        shift
        ;;
      --contains)
        [ "$#" -ge 2 ] || { echo "$usage" >&2; exit 1; }
        needle=$2
        has_needle=1
        shift 2
        ;;
      --type)
        [ "$#" -ge 2 ] || { echo "$usage" >&2; exit 1; }
        type=$2
        has_type=1
        shift 2
        ;;
      --since)
        [ "$#" -ge 2 ] || { echo "$usage" >&2; exit 1; }
        since=$2
        shift 2
        ;;
      --state)
        [ "$#" -ge 2 ] || { echo "$usage" >&2; exit 1; }
        state=$2
        has_state=1
        shift 2
        ;;
      --ticket)
        [ "$#" -ge 2 ] || { echo "$usage" >&2; exit 1; }
        ticket=$2
        shift 2
        ;;
      *)
        echo "$usage" >&2
        exit 1
        ;;
    esac
  done
  # One of the three says what is looked for
  if [ "$((has_needle + has_type + (${#ticket} > 0)))" -ne 1 ]; then
    echo "$usage" >&2
    exit 1
  fi
  # A name that goes in a URL as it is
  if [ "$has_type" -eq 1 ] && [[ ! "$type" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ ]]; then
    echo "$usage" >&2
    exit 1
  fi
  if [ -n "$ticket" ] && { [[ ! "$ticket" =~ ^[1-9][0-9]{0,8}$ ]] || [ -n "$since" ] || [ "$has_state" -eq 1 ]; }; then
    echo "$usage" >&2
    exit 1
  fi
  # the history of the edits is the history of one ticket
  if [ "$with_edits" -eq 1 ] && [ -z "$ticket" ]; then
    echo "$usage" >&2
    exit 1
  fi
  if [ "$has_state" -eq 1 ] && [[ ! "$state" =~ ^(open|closed|all)$ ]]; then
    echo "$usage" >&2
    exit 1
  fi
  [ -n "$state" ] || state=all
  if [ "$has_needle" -eq 1 ] && { [ -z "$needle" ] || [ "${#needle}" -gt 200 ]; }; then
    echo -e "${ERR_RED}Error: --contains needs a text of 1 to 200 characters${ERR_NC}" >&2
    exit 1
  fi
  if [ -n "$since" ] && [[ ! "$since" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]; then
    echo -e "${ERR_RED}Error: --since needs a UTC time as YYYY-MM-DDTHH:MM:SSZ${ERR_NC}" >&2
    exit 1
  fi

  local repo
  repo=$(get_repo_owner_name)
  if [ -z "$repo" ]; then
    echo -e "${ERR_RED}Error: could not resolve the repository (gh repo view failed)${ERR_NC}" >&2
    exit 1
  fi

  # The pages of the run, and its answer, live in a folder of their own that goes with the command. The folder is removed by a
  # trap that reads it when it runs, from a global variable and inside single quotes: a path with a quote in it (a TMPDIR the
  # user chose) must not end the string of the trap, nor run anything.
  local tmp
  tmp=$(mktemp -d)
  FIND_TICKETS_TMP=$tmp
  trap 'rm -rf "$FIND_TICKETS_TMP"' EXIT

  if [ -n "$ticket" ]; then
    # One ticket, read fresh. A pull request is no ticket and a missing number is no ticket: both answer an empty list.
    # It is the ticket the caller asked for, so its author is not judged here: the answer says who it is (association and permission).
    local one one_err
    one_err="${tmp}/read.err"
    if ! one=$(gh api "repos/${repo}/issues/${ticket}" 2>"$one_err"); then
      if grep -q "HTTP 404" "$one_err"; then
        echo '{"complete":true,"viewer":null,"ignoredTotal":0,"ignored":[],"tickets":[]}'
        return 0
      fi
      echo -e "${ERR_RED}Error: could not read #${ticket}${ERR_NC}" >&2
      exit 1
    fi
    printf '[%s]' "$one" | jq -c "{complete: true, viewer: null, ignoredTotal: 0, ignored: [], tickets: (${FIND_TICKETS_JQ})}" >"${tmp}/answer.json" || {
      echo -e "${ERR_RED}Error: invalid issue response for #${ticket}${ERR_NC}" >&2
      exit 1
    }
    find_tickets_emit "$repo" "${tmp}/answer.json" >"${tmp}/emitted.json" || exit 1
    if [ "$with_edits" -eq 1 ]; then
      # What the forge recorded of the saves of the body, read after the ticket (and after the permission of its author): it is asked for
      # after a write, to find out whether someone else saved in the window between the read and the write. A forge that does not answer
      # gives `null`, and the caller says so. Nothing of it is an argument: it is a file.
      local edits_file="${tmp}/edits.json"
      gh api graphql -f query="$FIND_TICKETS_EDITS_QUERY" -f owner="${repo%%/*}" -f name="${repo#*/}" -F number="$ticket" 2>/dev/null | jq -c "$FIND_TICKETS_EDITS_JQ" >"$edits_file" 2>/dev/null || true
      [ -s "$edits_file" ] || printf 'null' >"$edits_file"
      jq -c --slurpfile edits "$edits_file" '.tickets |= map(.edits = $edits[0])' "${tmp}/emitted.json" || exit 1
    else
      cat "${tmp}/emitted.json"
    fi
    return 0
  fi

  local viewer
  viewer=$(find_tickets_viewer)
  local query="state=${state}&sort=created&direction=desc&per_page=100"
  [ -n "$since" ] && query="${query}&since=${since}"
  # GitHub refuses a type the organisation does not have: a failed list, not an empty one
  [ -n "$type" ] && query="${query}&type=${type}"
  local page=1 complete=false kept_total=0 page_json count page_out page_kept cursor="" more=0
  : >"${tmp}/pages.ndjson"
  while [ "$page" -le "$FIND_TICKETS_MAX_PAGES" ]; do
    if [ "$state" = open ] && [ -z "$type" ]; then
      # the open issues, by cursor: a page is a file, which jq reads
      find_tickets_open_page "$repo" "$cursor" "$since" >"${tmp}/open-page.json" || {
        echo -e "${ERR_RED}Error: could not list the issues of ${repo} (page ${page})${ERR_NC}" >&2
        exit 1
      }
      if page_json=$(jq -c "$FIND_TICKETS_OPEN_JQ" "${tmp}/open-page.json" 2>/dev/null) && cursor=$(jq -r "$FIND_TICKETS_OPEN_CURSOR_JQ" "${tmp}/open-page.json" 2>/dev/null); then
        more=0
        [ -z "$cursor" ] || more=1
      else
        page_json=""
      fi
      count=$(printf '%s' "$page_json" | jq 'length' 2>/dev/null) || count=""
    else
      page_json=$(gh api "repos/${repo}/issues?${query}&page=${page}") || {
        echo -e "${ERR_RED}Error: could not list the issues of ${repo} (page ${page})${ERR_NC}" >&2
        exit 1
      }
      count=$(printf '%s' "$page_json" | jq 'length') || count=""
      more=0
      [[ ! "$count" =~ ^[0-9]+$ ]] || [ "$count" -lt 100 ] || more=1
    fi
    if [ -z "$page_json" ] || [[ ! "$count" =~ ^[0-9]+$ ]]; then
      echo -e "${ERR_RED}Error: invalid issue list response (page ${page})${ERR_NC}" >&2
      exit 1
    fi
    # The page goes to jq on its standard input, and what it keeps goes to a file: nothing of an issue is an argument.
    page_out=$(printf '%s' "$page_json" | jq -c --arg needle "$needle" --arg type "$type" --arg viewer "$viewer" "${FIND_TICKETS_PAGE_JQ}") || {
      echo -e "${ERR_RED}Error: invalid issue list response (page ${page})${ERR_NC}" >&2
      exit 1
    }
    printf '%s\n' "$page_out" >>"${tmp}/pages.ndjson"
    page_kept=$(printf '%s' "$page_out" | jq '.kept | length') || page_kept=""
    if [[ ! "$page_kept" =~ ^[0-9]+$ ]]; then
      echo -e "${ERR_RED}Error: invalid issue list response (page ${page})${ERR_NC}" >&2
      exit 1
    fi
    kept_total=$((kept_total + page_kept))
    # More believed tickets than an answer holds: say that the end was not reached, instead of an answer that is not what was asked.
    [ "$kept_total" -le "$FIND_TICKETS_MAX_KEPT" ] || break
    if [ "$more" -eq 0 ]; then
      complete=true
      break
    fi
    page=$((page + 1))
  done
  jq -cs --argjson complete "$complete" --arg viewer "$viewer" --argjson max_kept "$FIND_TICKETS_MAX_KEPT" --argjson max_ignored "$FIND_TICKETS_MAX_IGNORED" '
    { complete: $complete,
      viewer: (if $viewer == "" then null else $viewer end),
      ignoredTotal: ([.[].ignored | length] | add // 0),
      ignored: ([.[].ignored[]] | .[:$max_ignored]),
      tickets: ([.[].kept[]] | .[:$max_kept]) }' "${tmp}/pages.ndjson" >"${tmp}/answer.json" || {
    echo -e "${ERR_RED}Error: invalid issue list response${ERR_NC}" >&2
    exit 1
  }
  find_tickets_emit "$repo" "${tmp}/answer.json"
}

# The answer of find-tickets: the tickets of the file, each with the permission its author has on the repository.
find_tickets_emit() {
  local repo=$1 answer=$2 perms
  perms=$(find_tickets_permissions "$repo" "$answer")
  jq -c --argjson perms "$perms" '.tickets |= map(.authorPermission = (if .author == null then null else ($perms[.author] // null) end))' "$answer"
}

cmd_close_duplicate() {
  local usage="Usage: $0 close-duplicate <ticket> --of <ticket> [--comment <text>]"
  if [ "$#" -lt 3 ]; then
    echo "$usage" >&2
    exit 1
  fi
  local ticket=$1 of="" comment="" has_comment=0
  shift
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --of)
        [ "$#" -ge 2 ] || { echo "$usage" >&2; exit 1; }
        of=$2
        shift 2
        ;;
      --comment)
        [ "$#" -ge 2 ] || { echo "$usage" >&2; exit 1; }
        comment=$2
        has_comment=1
        shift 2
        ;;
      *)
        echo "$usage" >&2
        exit 1
        ;;
    esac
  done
  if [[ ! "$ticket" =~ ^[1-9][0-9]{0,8}$ ]] || [[ ! "$of" =~ ^[1-9][0-9]{0,8}$ ]] || [ "$ticket" = "$of" ]; then
    echo "$usage" >&2
    exit 1
  fi
  if [ "$has_comment" -eq 1 ] && { [ -z "$comment" ] || [ "${#comment}" -gt 2000 ]; }; then
    echo -e "${ERR_RED}Error: --comment needs a text of 1 to 2000 characters${ERR_NC}" >&2
    exit 1
  fi
  local args=(issue close "$ticket" --duplicate-of "$of")
  [ "$has_comment" -eq 1 ] && args+=(--comment "$comment")
  local close_err
  close_err=$(mktemp)
  if gh "${args[@]}" >/dev/null 2>"$close_err"; then
    rm -f "$close_err"
    echo -e "${GREEN}✓ #${ticket} closed as a duplicate of #${of}${NC}"
    return 0
  fi
  # A gh older than --duplicate-of says so (an unknown flag), and only then does this fall back: a close as "not planned" whose
  # comment names the earlier ticket, and the answer says which way it closed. Any other failure is a failure. It is one call
  # of gh, so that the comment is posted once: a comment and a close in two calls would post the comment again each time the
  # close is refused and the command is run again.
  if ! grep -qiE 'unknown (shorthand )?flag.*duplicate-of' "$close_err"; then
    rm -f "$close_err"
    echo -e "${ERR_RED}Error: could not close #${ticket} as a duplicate of #${of}${ERR_NC}" >&2
    exit 1
  fi
  rm -f "$close_err"
  gh issue close "$ticket" --reason "not planned" --comment "${comment:-Duplicate of #${of}.}" >/dev/null || {
    echo -e "${ERR_RED}Error: could not close #${ticket} as a duplicate of #${of} (this gh has no --duplicate-of; the close as not planned was refused)${ERR_NC}" >&2
    exit 1
  }
  echo -e "${GREEN}✓ #${ticket} closed as not planned, a duplicate of #${of} (this gh has no --duplicate-of)${NC}"
}

# ───────────────────────────────────────────────────────────────────────────
# Command: close-ticket — the capability "close" (#1530)
#   close-ticket <ticket> --reason <completed|not-planned>
# Closes the issue with that reason and reads it back; the board is not touched. An issue already closed with that reason is left as it
# is, so a caller can run it again. One closed with another reason is refused: closing it again would change nothing on GitHub.
# `workflow-cli.sh decide` sends it, after its own guards.
# ───────────────────────────────────────────────────────────────────────────

# "<STATE> <reason>" of an issue, the reason as the contract writes it (get-ticket --json): completed, not_planned, … or nothing
closing_of_issue() {
  gh issue view "$1" --json state,stateReason 2>/dev/null | jq -er 'if (.state | type) == "string" then "\(.state | ascii_upcase) \((.stateReason // "") | ascii_downcase)" else error("no state") end' 2>/dev/null
}

cmd_close_ticket() {
  local usage="Usage: $0 close-ticket <ticket> --reason <completed|not-planned>"
  if [ "$#" -ne 3 ] || [ "$2" != "--reason" ] || [[ ! "$1" =~ ^[1-9][0-9]{0,8}$ ]]; then
    echo "$usage" >&2
    exit 1
  fi
  local ticket=$1 want said closing
  case "$3" in
    completed) want=completed said="completed" ;;
    not-planned) want=not_planned said="not planned" ;;
    *)
      echo "$usage" >&2
      exit 1
      ;;
  esac
  closing=$(closing_of_issue "$ticket") || {
    echo -e "${ERR_RED}Error: could not read the state of #${ticket}. Nothing was closed.${ERR_NC}" >&2
    exit 1
  }
  case "$closing" in
    "CLOSED ${want}")
      echo -e "${GREEN}✓ #${ticket} is already closed as ${said}${NC}"
      return 0
      ;;
    CLOSED*)
      echo -e "${ERR_RED}Error: #${ticket} is already closed, and not as ${said}. Reopen it, then close it again: gh issue reopen ${ticket}${ERR_NC}" >&2
      exit 1
      ;;
  esac
  gh issue close "$ticket" --reason "$said" >/dev/null || {
    echo -e "${ERR_RED}Error: could not close #${ticket}${ERR_NC}" >&2
    exit 1
  }
  closing=$(closing_of_issue "$ticket") || closing=""
  if [ "$closing" != "CLOSED ${want}" ]; then
    echo -e "${ERR_RED}Error: #${ticket} was closed as ${said}, but does not read so (${closing:-its state could not be read})${ERR_NC}" >&2
    exit 1
  fi
  echo -e "${GREEN}✓ #${ticket} closed as ${said}${NC}"
}

# ───────────────────────────────────────────────────────────────────────────
# Commands: create-pr, ready-pr, draft-pr, local-ci-gate — forwarding shims (#1513)
# ───────────────────────────────────────────────────────────────────────────

# The pull request commands are not a board concern: they read git, gh and .saasfoundry.json, and work whatever tool
# holds the tickets. They moved to the code-host script of the workflow skill, github-pr-cli.sh, which
# workflow-cli.sh routes to. The four commands stay here, as shims that forward to it unchanged, for one release, so
# that the permissions, documents and habits that name this script keep working. A delegated worktree is refused
# before anything is forwarded (the router below), as the script it forwards to refuses it too.
#
# The script is looked for next to this tool skill (the workflow skill is its sibling), then in the project's own
# workflow skill; a copy of this tool that runs without it says where it went.
forward_pull_request_command() {
  local command=$1 tool_dir candidate script=""
  shift
  tool_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"
  for candidate in "${tool_dir}/../sf-workflow/github-pr-cli.sh" ".claude/skills/sf-workflow/github-pr-cli.sh"; do
    if [[ -f "$candidate" ]]; then
      script=$candidate
      break
    fi
  done
  if [[ -z "$script" ]]; then
    echo -e "${ERR_RED}Error: ${command} moved to the workflow skill (sf-workflow/github-pr-cli.sh), which is not installed next to this tool skill.${ERR_NC}" >&2
    echo "  Run: sf update   (it deposits the script), or call workflow-cli.sh ${command}." >&2
    exit 1
  fi
  exec /bin/bash "$script" "$command" "$@"
}

cmd_create_pr() { forward_pull_request_command create-pr "$@"; }
cmd_ready_pr() { forward_pull_request_command ready-pr "$@"; }
cmd_draft_pr() { forward_pull_request_command draft-pr "$@"; }
cmd_local_ci_gate() { forward_pull_request_command local-ci-gate "$@"; }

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
    -F o="$owner" 2>/dev/null) || return 1
  local types
  # An answer without the list is a failed read (1), not an organisation without types; nothing is cached then
  types=$(echo "$resp" | jq -ce '.data.organization.issueTypes.nodes') || return 1
  _TYPES_CACHE_OWNER="$owner"
  _TYPES_CACHE_JSON="$types"
  echo "$types"
}

# An organisation that cannot be asked is not one without types: nothing is decided, created or deleted from a failed read.
# Called outside $(), so that the list it read stays cached for the lookups that follow.
_require_org_issue_types() {
  local owner=$1 outcome=$2
  _get_org_issue_types "$owner" >/dev/null && return 0
  echo -e "${ERR_RED}✗ The issue types of org '${owner}' could not be read, so ${outcome}.${ERR_NC}" >&2
  echo "  Check the network and 'gh auth status', then run the command again." >&2
  exit 1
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
  _require_org_issue_types "$owner" "nothing was created"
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

  # A spike closes with no review, so an existing ticket becomes one only through the conversion, which checks that it has no code and records
  # why (#1588). Its marker, and the one of a creation, are set by workflow-cli.sh, on the terms of require_routed_creation.
  if [ "$(printf '%s' "$type_name" | tr '[:upper:]' '[:lower:]')" = sf-spike ]; then
    case "${SF_WORKFLOW_ROUTED:-}" in
      create-ticket | "spike convert") ;;
      *)
        echo -e "${ERR_RED}✗ assign-type does not turn #${issue} into a spike: its conversion does, which checks that it has no code and records why. No type was assigned.${ERR_NC}" >&2
        echo "  On the developer's request, run: ${WORKFLOW_CLI:-workflow-cli.sh} spike convert ${issue} --reason \"<why it is a question>\"" >&2
        exit 2
        ;;
    esac
  fi

  local owner
  owner=$(_get_issue_types_owner)
  [ -z "$owner" ] && exit 1

  local type_id
  _require_org_issue_types "$owner" "no type was assigned to #${issue}"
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
  _require_org_issue_types "$owner" "nothing was deleted"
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
    "hierarchy": ["link-subtask", "unlink-subtask", "list-children"],
    "srs": ["inspect-srs-tickets"],
    "milestone": ["milestone"],
    "ui": ["set-ui", "clear-ui", "record-ui-validation", "get-ui-validation"],
    "label": ["ensure-label"],
    "issue-types": ["ensure-issue-types", "assign-type", "delete-issue-type"],
    "pull-request": ["create-pr", "ready-pr", "draft-pr", "local-ci-gate"],
    "find-or-create": ["find-tickets", "close-duplicate"],
    "close": ["close-ticket"]
  }
}
JSON
}

# ───────────────────────────────────────────────────────────────────────────
# Router
# ───────────────────────────────────────────────────────────────────────────

case "$COMMAND" in
  create-pr | ready-pr | local-ci-gate) refuse_in_delegated_worktree "$COMMAND" "$@" ;;
  # A creation writes the board and nothing else: the rules came first, in workflow-cli.sh (#1543)
  create-ticket | create-subtask | create-epic) require_routed_creation "$COMMAND" "$@" ;;
esac

print_usage() {
  echo "Usage: $0 <command> [args...]"
  echo ""
  echo "Available commands:"
  echo "  help | --help | -h                       Print this usage"
  echo "  capabilities [--json]                    The contract this adapter declares: its version, its core commands and the optional"
  echo "                                           capabilities (what workflow-cli.sh reads once; local, it asks neither gh nor the network)"
  echo "  The three creation commands below write the board. Run them through workflow-cli.sh, which applies the rules of ticket"
  echo "  creation (rule 8, what a ticket cannot be, the milestone of a child) first: called here, they are refused (exit 2)."
  echo "  create-ticket <story|task|issue|spike> <title> [--body-file <f>] [--complexity <c>] [--nature <n>] [--milestone <m>] [--ui]"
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
  echo "  list-children <parent>                   Print every native child, whatever its status, as JSON"
  echo "  inspect-srs-tickets <parent> --fr ID=URL...  Inspect open/closed SRS ticket candidates as JSON"
  echo "  link-subtask <parent> <child>           Idempotently attach an existing orphan child"
  echo "  unlink-subtask <parent> <child>         Detach a child from that parent (the issue stays open)"
  echo "  get-parent <child>                      Print the native parent issue as JSON"
  echo "  get-issue-type <ticket>                 Print the native issue type as JSON (exit 3: the ticket has none)"
  echo "  get-ticket <ticket> [--json]             Print title + body (for scripting); --json: the issue as one JSON object"
  echo "                                           (labels, board status, comments with their author association)"
  echo "  edit-ticket <ticket> [--title <t>] [--body-file <f|->]"
  echo "                                           Rewrite the title and/or the body of an issue; nothing else of it changes"
  echo "  find-tickets (--contains <text> | --type <issue type>) [--since <ISO-8601 UTC>] [--state open|closed|all]"
  echo "  find-tickets --ticket <n> [--with-edits]"
  echo "                                           The tickets whose body holds the text, as JSON {complete, viewer, tickets[], ignored[], ignoredTotal} (REST, never"
  echo "                                           a pull request, with the author, association and permission of each; the tickets of an author who cannot"
  echo "                                           write are only counted); --type gives the tickets of that type, whoever opened them; --ticket reads"
  echo "                                           one ticket fresh (find-or-create)"
  echo "  close-duplicate <ticket> --of <ticket> [--comment <text>]"
  echo "                                           Close a ticket as a duplicate of another, with a comment; a gh without --duplicate-of comments and"
  echo "                                           closes it as not planned, and says so (find-or-create)"
  echo "  close-ticket <ticket> --reason <completed|not-planned>"
  echo "                                           Close a ticket with that reason and read it back; the board is not moved (close)"
  echo "  The four pull request commands below moved to the workflow skill (sf-workflow/github-pr-cli.sh, #1513): here they only forward to it,"
  echo "  for one release. Use workflow-cli.sh, which routes to it."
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
  echo "  assign-type <issue> <type>               Assign a native GitHub Issue Type (sf-epic|sf-story|sf-task|sf-issue; sf-spike:"
  echo "                                           workflow-cli.sh spike convert)"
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
  list-children)      cmd_list_children "$@" ;;
  inspect-srs-tickets) cmd_inspect_srs_tickets "$@" ;;
  link-subtask) cmd_link_subtask "$@" ;;
  unlink-subtask) cmd_unlink_subtask "$@" ;;
  get-parent)        cmd_get_parent "$@" ;;
  get-issue-type)     cmd_get_issue_type "$@" ;;
  get-ticket)         cmd_get_ticket "$@" ;;
  edit-ticket)        cmd_edit_ticket "$@" ;;
  find-tickets)       cmd_find_tickets "$@" ;;
  close-duplicate)    cmd_close_duplicate "$@" ;;
  close-ticket)       cmd_close_ticket "$@" ;;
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
    echo "Available: help, capabilities, create-ticket, create-subtask, create-epic, comment, status, update-status, add-to-project, set-complexity, get-complexity, get-labels, ensure-label, set-ui, clear-ui, record-ui-validation, get-ui-validation, list-incomplete-children, list-children, inspect-srs-tickets, link-subtask, unlink-subtask, get-parent, get-issue-type, get-ticket, edit-ticket, find-tickets, close-duplicate, close-ticket, create-pr, ready-pr, draft-pr, local-ci-gate, list, cache-clear, ensure-issue-types, assign-type, delete-issue-type, milestone"
    exit 1
    ;;
esac
