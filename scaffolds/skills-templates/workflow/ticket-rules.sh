#!/bin/bash

# The rules every ticket creation passes, whatever board holds the tickets (#1543).
#
# Sourced by workflow-cli.sh, never run alone: `create-ticket`, `create-subtask` and `create-epic` go through `apply_ticket_rules`
# before the command reaches the board adapter. The adapter keeps what writes to the board (the issue, its labels, its comments, the
# board item, the type, the milestone); what decides whether the ticket may be created, and in which shape, is here, so that the
# rules are the workflow's and one adapter or another cannot lose them. They moved here, word for word, from the GitHub Projects
# adapter, which refuses a creation that did not come through this script (the marker SF_WORKFLOW_ROUTED, set by workflow-cli.sh; it
# is a convenience for a caller who mistook the adapter for the entry point, not a security boundary). The guard hook refuses an
# agent call that sets it in the forms it reads (an assignment, `printf -v`, `read`, behind `env`, `script` and the like); a script
# file that sets it is out of its reach.
#
# What it holds:
#   - rule 8, the SRS ticket gate: on a project with tools.srs.backend set, a ticket that carries a product requirement (a story, an
#     epic) comes from a drafted SRS page through the spawner. A spike carries none: it is the idea an SRS comes from, and passes. A ticket that maps to no SRS page passes when the project exempts its
#     kind (tools.srs.ticketGate.exempt, written only by `sf srs ticket-gate`, absent means bug and internal-task, #1380); the kind is
#     recorded on the ticket by the adapter. A ticket that drafts the SRS (--drafting, #1455) passes as a case of its own. Neither is a
#     hatch. Anything else needs the developer's --bypass-srs <reason>;
#   - what a ticket cannot be: a type, a complexity or a nature that does not exist, an Epic made as a ticket, a bundled-pr nature
#     outside create-subtask, --internal and --drafting together or on anything else than a task, --internal against --nature
#     user-facing, a --body-file that is not a file;
#   - the milestone a child inherits from its parent (#617), asked of the adapter (`milestone of <parent>`).
#
# The verdict is left in TICKET_SRS_EXEMPT_KIND (the exempt kind a ticket passes as, empty otherwise) and TICKET_INHERITED_MILESTONE
# (the milestone of the parent when a subtask names none, empty otherwise). The caller hands them to the adapter, which prints the
# notes and writes the board. The arguments are the ones the adapter will read: nothing is rewritten.
#
# A guard that cannot read is never skipped: a manifest this script cannot read refuses the creation (exit 2), and so does a missing
# or broken copy of this file (workflow-cli.sh says so).
#
# What it uses of workflow-cli.sh: the colours, developer_hatch_line, adapter_declares, read_ticket_milestone, TICKET_REF and WORKFLOW_TOOL.

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  echo "ticket-rules.sh is sourced by workflow-cli.sh, it does not run alone: use workflow-cli.sh create-ticket | create-subtask | create-epic." >&2
  exit 1
fi

TICKET_SRS_BACKEND="" TICKET_SRS_EXEMPT_KIND="" TICKET_INHERITED_MILESTONE="" TICKET_PARENT="" TICKET_CREATED_TYPE=""

# The skills folder this copy sits in, from the project root: .claude/skills for Claude Code, .agents/skills for Codex and Kimi. The
# refusals name the files of the workflow skill and of the SRS skill, which are next to this one wherever the copy is.
TICKET_SKILLS_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd -P) || TICKET_SKILLS_DIR=""
TICKET_SKILLS_DIR="${TICKET_SKILLS_DIR#"$(pwd -P)"/}"
[ -n "$TICKET_SKILLS_DIR" ] || TICKET_SKILLS_DIR=".claude/skills"

# ───────────────────────────────────────────────────────────────────────────
# Rule 8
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

# The manifest could not be read where a rule reads it: the creation is refused, never let through (exit 2).
refuse_unreadable_manifest() {
  echo -e "${ERR_RED}✗ The ticket rules could not read .saasfoundry.json (${1}).${ERR_NC}" >&2
  echo "  A guard that cannot read is never skipped, so nothing was created. Fix the manifest, or run \`sf status\` to see what is wrong with it." >&2
  exit 2
}

# srs_gate_refuses <kind> <bypass-reason>: 0 when rule 8 refuses the ticket. Sets TICKET_SRS_BACKEND, and TICKET_SRS_EXEMPT_KIND
# when the ticket passes as an exempt kind. Without the hatch, a list the CLI cannot read exempts nothing: the gate fails closed,
# and so does a backend it cannot read.
srs_gate_refuses() {
  TICKET_SRS_BACKEND="" TICKET_SRS_EXEMPT_KIND=""
  [ -f ".saasfoundry.json" ] || refuse_unreadable_manifest "the file is not in the project root"
  TICKET_SRS_BACKEND=$(jq -r '.tools.srs.backend // empty' .saasfoundry.json 2>/dev/null) || refuse_unreadable_manifest "tools.srs.backend is not readable"
  [ -n "$TICKET_SRS_BACKEND" ] && [ -z "$2" ] || return 1
  if jq -e --arg kind "$1" '(.tools.srs.ticketGate.exempt // ["bug", "internal-task"]) | any(.[]; . == $kind)' .saasfoundry.json >/dev/null 2>&1; then
    TICKET_SRS_EXEMPT_KIND=$1
    return 1
  fi
  return 0
}

# The kinds the gate of this project exempts, to say in a refusal. `workflow-cli.sh decide` says them too (#1530).
srs_gate_exempt_kinds() {
  jq -r '(.tools.srs.ticketGate.exempt // ["bug", "internal-task"]) | if length == 0 then "nothing" else join(", ") end' .saasfoundry.json 2>/dev/null || echo "nothing"
}

# The end of every rule 8 refusal: what passes on this project, and who applies the hatch.
srs_gate_refusal_tail() {
  echo "" >&2
  echo "  This is a $1. Without an SRS page this project creates: $(srs_gate_exempt_kinds) (sf srs ticket-gate status)." >&2
  echo "  A bug is type issue or --complexity bug; an internal task is a task with --internal." >&2
  echo "  A ticket that drafts or amends the SRS is a task with --drafting <new|update>: it needs no SRS page." >&2
  developer_hatch_line "--bypass-srs <reason>"
  echo "  See ${TICKET_SKILLS_DIR}/sf-workflow/SKILL.md → Critical rule 8." >&2
}

# ───────────────────────────────────────────────────────────────────────────
# Drafting tickets and internal tasks (#1455): what they cannot be
#
# A ticket that drafts or amends the SRS cannot come from an SRS page: it writes it. --drafting <new|update> is a rule 8 case of its
# own, and so is --internal (a task with no user-visible change, the kind internal-task: it passes only when the project exempts it).
# The adapter applies their labels at the creation; neither label is a nature label, and nature:* stays the developer's.
# ───────────────────────────────────────────────────────────────────────────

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

# ───────────────────────────────────────────────────────────────────────────
# The milestone of a child (#617)
# ───────────────────────────────────────────────────────────────────────────

# A child joins its parent's milestone: one created during release work used to be invisible to that release. --milestone picks
# another, and then nothing is asked. Best effort, as it always was: an adapter that does not declare the capability, or a parent
# it cannot read, leaves the child without a milestone and says nothing. The adapter assigns it after the child exists and is linked.
# An adapter that refuses to say the milestone of the parent (exit 2, a parent in two releases, #1580) blocks no child either: its author did
# not choose that milestone. But the child is then outside the release, so a notice on stderr says it, with the reason.
#
# The parent is read here, once: `#42` names the same ticket as `42` (the adapter links a child either way), so a single leading `#`
# is dropped and nothing else is touched. A key that is not a number (another tool's) goes to the adapter as it was written, and in key
# style (TICKET_KEY_STYLE of lib/ticket-key.sh, #1575) so does everything: `#PROJ-42` names no ticket.
inherit_parent_milestone() {
  local parent=$1
  [ "${TICKET_KEY_STYLE:-number}" = key ] || parent=${parent#\#}
  TICKET_INHERITED_MILESTONE=""
  adapter_declares "${WORKFLOW_TOOL:-}" milestone || return 0
  read_ticket_milestone "$parent" || {
    [ "$?" -eq 2 ] || return 0
    # The reason is text of the board: never through `echo -e`, which would read its backslashes
    printf '%b⚠ The child takes no milestone from its parent %s: the adapter refused to say which one it is in.%b\n' "$ERR_YELLOW" "${TICKET_REF:-}${parent}" "$ERR_NC" >&2
    sed 's/^/  /' <<<"$TICKET_MILESTONE_WHY" >&2
    echo "  Once it is created, put it in a milestone yourself: workflow-cli.sh milestone assign <child> <name>" >&2
    return 0
  }
  TICKET_INHERITED_MILESTONE=$TICKET_MILESTONE
}

# ───────────────────────────────────────────────────────────────────────────
# create-subtask
# ───────────────────────────────────────────────────────────────────────────

rules_create_subtask() {
  if [ "$#" -lt 2 ]; then
    # With --json stdout is the adapter's, for the object that says a ticket exists (#1575)
    [ "${1:-}" != --json ] || exec 1>&2
    echo -e "${RED}Error: Missing arguments${NC}"
    echo "Usage: $0 create-subtask <parent-number> <title> [body] [--type <epic|story|task|issue>] [--milestone <name>] [--ui] [--internal] [--drafting <new|update>] [--bypass-srs <reason>]"
    exit 1
  fi

  # Separate positional args from the flags. The value flags can appear anywhere in either --flag <value> or --flag=<value>
  # form. --type defaults to story. We accept up to three positional args (parent, title, body).
  local -a POSITIONAL=()
  local BYPASS_SRS_REASON=""
  local TICKET_TYPE="story"
  local MILESTONE=""
  local INTERNAL=0 DRAFTING_LABEL="" JSON=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --ui)
        shift
        ;;
      --json)
        JSON=1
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
    epic | story | task | issue) ;;
    *)
      echo -e "${ERR_RED}Error: --type must be one of: epic, story, task, issue (got '${TICKET_TYPE}')${ERR_NC}" >&2
      exit 1
      ;;
  esac

  if [ "${#POSITIONAL[@]}" -lt 2 ]; then
    [ "$JSON" = 0 ] || exec 1>&2
    echo -e "${RED}Error: Missing arguments${NC}"
    echo "Usage: $0 create-subtask <parent-number> <title> [body] [--type <epic|story|task|issue>] [--milestone <name>] [--ui] [--internal] [--drafting <new|update>] [--bypass-srs <reason>]"
    exit 1
  fi
  check_marker_options "$TICKET_TYPE" "$DRAFTING_LABEL" "$INTERNAL" "$BYPASS_SRS_REASON" || exit 1

  # Rule 8 — on an SRS project, a feature subtask flows through `srs-cli.sh spawn` so it inherits an SRS page; a bug
  # (--type issue) passes when the project exempts it (srs_gate_refuses), and so does a task created with --internal. A
  # drafting subtask writes the SRS: it passes on its own case. Any other task subtask is the kind `task`, exempt only when the
  # developer widened the gate to it.
  local SRS_KIND
  SRS_KIND=$(srs_ticket_kind "$TICKET_TYPE" "" "$([ "$INTERNAL" = 1 ] && echo internal)")
  if [ -z "$DRAFTING_LABEL" ] && srs_gate_refuses "$SRS_KIND" "$BYPASS_SRS_REASON"; then
    echo -e "${ERR_RED}✗ Rule 8: this project has SRS enabled (tools.srs.backend=${TICKET_SRS_BACKEND}).${ERR_NC}" >&2
    echo "  Feature subtasks must be spawned from a drafted SRS page via:" >&2
    echo "    ${TICKET_SKILLS_DIR}/sf-srs/scripts/srs-cli.sh spawn --ticket <parent> --epic <page-url>" >&2
    srs_gate_refusal_tail "$SRS_KIND"
    exit 2
  fi

  TICKET_PARENT=${POSITIONAL[0]}
  [ -n "$MILESTONE" ] || inherit_parent_milestone "${POSITIONAL[0]}"
}

# ───────────────────────────────────────────────────────────────────────────
# create-epic
# ───────────────────────────────────────────────────────────────────────────

rules_create_epic() {
  local TITLE=""
  local BYPASS_SRS_REASON=""
  local POSITIONAL=()

  while [ $# -gt 0 ]; do
    case "$1" in
      --bypass-srs=*)
        BYPASS_SRS_REASON="${1#--bypass-srs=}"
        if [ -z "$BYPASS_SRS_REASON" ]; then
          echo -e "${ERR_RED}Error: --bypass-srs= requires a reason${ERR_NC}" >&2
          exit 1
        fi
        shift
        ;;
      --json)
        shift
        ;;
      --bypass-srs)
        if [ -z "${2:-}" ] || [ "$2" = --json ]; then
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

  if [ -z "$TITLE" ]; then
    echo "Usage: $0 create-epic <title> [body] [--bypass-srs <reason>]" >&2
    exit 1
  fi

  # Rule 8 — an Epic holds stories, so it is never an exempt kind: on an SRS project it flows from a drafted SRS version page, or
  # the developer's hatch.
  if srs_gate_refuses epic "$BYPASS_SRS_REASON"; then
    echo -e "${ERR_RED}✗ Rule 8: this project has SRS enabled (tools.srs.backend=${TICKET_SRS_BACKEND}).${ERR_NC}" >&2
    echo "  Epics are spawned from a drafted SRS version page via:" >&2
    echo "    sf srs spawn --epic <feature-url> --version <version>" >&2
    srs_gate_refusal_tail epic
    exit 2
  fi
}

# ───────────────────────────────────────────────────────────────────────────
# create-ticket
# ───────────────────────────────────────────────────────────────────────────

rules_create_ticket() {
  local usage="Usage: $0 create-ticket <story|task|issue|spike> <title> [--body-file <file>] [--complexity <bug|low|medium|complex>] [--nature <user-facing|internal>] [--milestone <name>] [--ui] [--internal] [--drafting <new|update>] [--bypass-srs <reason>]"
  local -a POSITIONAL=()
  local BODY_FILE="" COMPLEXITY="" NATURE="" BYPASS_SRS_REASON="" INTERNAL=0 DRAFTING="" DRAFTING_LABEL=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --ui | --json)
        shift
        ;;
      --internal)
        INTERNAL=1
        shift
        ;;
      --bypass-srs=*)
        BYPASS_SRS_REASON="${1#--bypass-srs=}"
        if [ -z "$BYPASS_SRS_REASON" ]; then
          echo -e "${ERR_RED}Error: --bypass-srs= requires a reason${ERR_NC}" >&2
          exit 1
        fi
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
  local TICKET_TYPE=${POSITIONAL[0]}
  # Everything is checked before the issue exists: a refused option must not leave a ticket behind
  case "$TICKET_TYPE" in
    story | task | issue | spike) ;;
    epic)
      echo -e "${ERR_RED}Error: an Epic owns no PR and groups other tickets: use create-epic${ERR_NC}" >&2
      exit 1
      ;;
    *)
      echo -e "${ERR_RED}Error: the ticket type must be story, task, issue or spike (got '${TICKET_TYPE}')${ERR_NC}" >&2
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
  if [ "$TICKET_TYPE" = spike ] && [ -n "$NATURE" ]; then
    echo -e "${ERR_RED}Error: a spike delivers nothing: it takes no --nature${ERR_NC}" >&2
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

  # Rule 8 — same contract as create-subtask and create-epic; a bug and an internal task pass when the project exempts their
  # kind, a drafting ticket on its own case (it writes the SRS), and so does a spike: it is where an SRS comes from
  local SRS_KIND
  SRS_KIND=$(srs_ticket_kind "$TICKET_TYPE" "$COMPLEXITY" "$([ "$INTERNAL" = 1 ] && echo internal || echo "$NATURE")")
  if [ "$TICKET_TYPE" = spike ]; then
    # It passes by its type, and keeps the trace of it as an exempt kind does: retyped, the ticket still says why it has no page
    [ -f ".saasfoundry.json" ] || refuse_unreadable_manifest "the file is not in the project root"
    TICKET_SRS_BACKEND=$(jq -r '.tools.srs.backend // empty' .saasfoundry.json 2>/dev/null) || refuse_unreadable_manifest "tools.srs.backend is not readable"
    # With the developer's hatch, the hatch alone is recorded, as for the other kinds
    [ -z "$TICKET_SRS_BACKEND" ] || [ -n "$BYPASS_SRS_REASON" ] || TICKET_SRS_EXEMPT_KIND=spike
    # workflow-cli.sh posts the brainstorm record on it once it exists
    TICKET_CREATED_TYPE=spike
  elif [ -z "$DRAFTING_LABEL" ] && srs_gate_refuses "$SRS_KIND" "$BYPASS_SRS_REASON"; then
    echo -e "${ERR_RED}✗ Rule 8: this project has SRS enabled (tools.srs.backend=${TICKET_SRS_BACKEND}).${ERR_NC}" >&2
    echo "  Feature tickets are spawned from a drafted SRS version page via:" >&2
    echo "    sf srs spawn --epic <feature-url> --version <version>" >&2
    srs_gate_refusal_tail "$SRS_KIND"
    exit 2
  fi
}

# apply_ticket_rules <create-ticket|create-subtask|create-epic> [argument...]: the rules of the command, or the refusal (exit 1 for
# an option a ticket cannot carry, exit 2 for rule 8 and for what cannot be read). Returns 0 when the creation may go to the adapter,
# with the verdict in TICKET_SRS_EXEMPT_KIND and TICKET_INHERITED_MILESTONE.
apply_ticket_rules() {
  local command=$1
  shift
  TICKET_SRS_BACKEND="" TICKET_SRS_EXEMPT_KIND="" TICKET_INHERITED_MILESTONE="" TICKET_CREATED_TYPE=""
  case "$command" in
    create-ticket) rules_create_ticket "$@" ;;
    create-subtask) rules_create_subtask "$@" ;;
    create-epic) rules_create_epic "$@" ;;
    *)
      echo -e "${ERR_RED}✗ ticket-rules.sh has no rules for '${command}'.${ERR_NC}" >&2
      exit 2
      ;;
  esac
}
