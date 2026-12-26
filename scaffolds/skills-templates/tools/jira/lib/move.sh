# The writes on one Jira issue (FR-BRD-004, #1578): its status, the record of that move, and its complexity. Sourced by jira-cli.sh after lib/board.sh.
#
#   jira_move <key> <status>              `update-status`: read, move, read back, record; four calls at most
#   jira_set_complexity <key> <level>     `set-complexity`: read, then one write that names the level labels only
#
# A move is said to be made only after Jira was read again, and recorded only then. The record is the property `sf.workflow` of the issue: `status --json`
# compares it with the status Jira holds, and tells a ticket that was moved outside the workflow (`drift`).
# A command that stops after a write says what may have been done and what to run next. Running a command again is always safe: it reads first.
# Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

JIRA_WORKFLOW_CLI='.claude/skills/sf-workflow/workflow-cli.sh'

# From here on something may have been written: whatever ends the script, a signal included, says so. The words are for the reader, on stderr.
jira_may_have_written() {
  JIRA_DIE_NOTE="$1"
  trap 'jira_die "interrupted"' HUP INT TERM
}
jira_written() {
  trap - HUP INT TERM
  JIRA_DIE_NOTE=''
}

# Six lines: the status Jira holds ("" when the workflow does not map it), its id, the drift, what the drift is told with, what to do ("held", the id of the
# transition to send, "asks" or "none"), and what each transition asks for. Then the name of the target, as JSON.
# A transition is chosen by the id of the status it leads to: names are translated, and none is printed. The lowest id, so that two runs do the same.
# shellcheck disable=SC2016
JIRA_MOVE_JQ="$JIRA_DRIFT_JQ"'
  logical_status(.status.id) as $held
  | (.properties["sf.workflow"] | record) as $record
  | ([.transitions[] | select(.to == $target and .available)] | sort_by([(.id | length), .id])) as $ways
  # A screen whose fields Jira did not give is tried when nothing better is there: Jira then refuses the move if a field is missing
  | (first($ways[] | select(.asks == [])) // first($ways[] | select(.asks == null)) // null) as $way
  | [ $held, .status.id, (drift($held; $record) // "none"),
      (if $record == null then "" else ", the last guarded move was to \u0027\($record.status)\u0027 (\($record.at))" end),
      (if .status.id == $target then "held" elif $way != null then $way.id elif ($ways | length) > 0 then "asks" else "none" end),
      ([$ways[] | select(.asks != null) | "\(.id) (\(.asks | join(", ")))"] | join(", ")),
      (logical_status($target) | tojson) ]
  | join("\n")'

# jira_held <status> <id>: the status Jira holds, for a message
jira_held() {
  if [[ -n "$1" ]]; then printf "'%s'" "$1"; else printf 'a status the workflow does not map (%s)' "$2"; fi
}

# Sends the move once, in a subshell: exit 0 when Jira accepted it, 3 when Jira refused it (nothing moved), anything else when that is not known.
# Prints the reason. A timeout (408) and a conflict (409) do not say what became of the move.
jira_send_move() {
  ERR_RED='' ERR_NC='' JIRA_DIE_NOTE='' JIRA_STATUS=''
  jira_end() {
    [[ "$JIRA_STATUS" =~ ^4[0-9][0-9]$ && "$JIRA_STATUS" != 408 && "$JIRA_STATUS" != 409 ]] && exit 3
    exit 1
  }
  jira_call POST "/rest/api/3/issue/$1/transitions" "{\"transition\":{\"id\":\"$2\"}}" 2>&1
}

jira_move() {
  local target name='' again held held_id drift was way asks json at why code
  [[ $# -eq 2 ]] || jira_die "usage: jira-cli.sh update-status <ticket> <status>"
  jira_ticket_key "$1"
  # The record says that the guards ran. Only workflow-cli.sh runs them, and it alone sets this (#1543).
  if [[ "${SF_WORKFLOW_ROUTED:-}" != update-status ]]; then
    JIRA_DIE_NOTE="Run: $JIRA_WORKFLOW_CLI update-status $1 \"<status>\""
    jira_die "a move goes through workflow-cli.sh, which runs the guards of the workflow. Nothing was sent." 2
  fi
  jira_need_mapping
  target="$(jira_status_id "$2" 2>/dev/null)" && name="$(jira_logical_status "$target")" || name=''
  if [[ -z "$name" ]]; then
    JIRA_DIE_NOTE="Available statuses:"$'\n'"$(printf '%s' "$JIRA_MAPPING" | jq -r '.statuses[] | "  - " + .logical')"
    jira_die "that status is not one of the workflow. Nothing was sent."
  fi
  again="$JIRA_WORKFLOW_CLI update-status $1 \"$name\""
  at="$(LC_ALL=C date -u +%Y-%m-%dT%H:%M:%SZ)"
  [[ "$at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || jira_die "the date cannot be read, so the move could not be recorded. Nothing was sent."
  jira_resolve_credentials

  jira_issue "$1" status sf.workflow "$JIRA_MAPPING as \$mapping | \"$target\" as \$target | $JIRA_MOVE_JQ" transitions
  {
    IFS= read -r held
    IFS= read -r held_id
    IFS= read -r drift
    IFS= read -r was
    IFS= read -r way
    IFS= read -r asks
    IFS= read -r json
  } < <(printf '%s\n' "$JIRA_ANSWER")

  if [[ "$drift" != none ]]; then
    if [[ "$drift" == moved ]]; then
      why="$1 was moved outside the workflow: Jira holds $(jira_held "$held" "$held_id")$was. No guard saw it."
    else
      why="$1 has no guarded move on record: Jira holds $(jira_held "$held" "$held_id"), and the workflow did not put it there."
    fi
    if [[ -n "${SF_WORKFLOW_SYNC_MOVE:-}" ]]; then
      # Nobody watches a sync, and the ticket was moved since it checked
      JIRA_DIE_NOTE="Check who moved the ticket, then make the move yourself, and its guards run: $again"
      jira_die "$why No ticket changed." 2
    fi
    printf 'Notice: %s\n' "$why" >&2
  fi

  case "$way" in
    held) ;;
    asks)
      JIRA_DIE_NOTE="Move it to '$name' in Jira and fill the field there, or take the field off the transition screen. Then run: $again"
      jira_die "every transition to '$name' asks for a field: $asks. Nothing was sent."
      ;;
    none)
      JIRA_DIE_NOTE="Run \`jira-cli.sh verify\` to see which. Then run: $again"
      jira_die "Jira offers no transition from $(jira_held "$held" "$held_id") to '$name' ($target): the workflow of the project has none, or the account lacks the Transition issues permission. Nothing was sent."
      ;;
    *)
      jira_may_have_written "$1 may have moved to '$name', and nothing was recorded. Read it with \`jira-cli.sh status $1\`, then run: $again"
      why="$(jira_send_move "$1" "$way")"
      code=$?
      why="${why#Error: }"
      if [[ "$code" -eq 3 ]]; then
        JIRA_DIE_NOTE="$1 was not moved, and nothing was recorded. Put right what Jira refused (a field it names is filled in Jira, or taken off the transition screen), then run: $again"
        jira_die "${why:-Jira refused the move}"
      fi
      [[ "$code" -eq 0 ]] || printf 'Notice: Jira did not confirm the move (%s). %s is read again.\n' "${why:-no answer}" "$1" >&2

      jira_issue "$1" status '' "$JIRA_MAPPING as \$mapping | $JIRA_DRIFT_JQ logical_status(.status.id) + \"\\n\" + .status.id"
      held="${JIRA_ANSWER%%$'\n'*}" held_id="${JIRA_ANSWER#*$'\n'}"
      if [[ "$held_id" != "$target" ]]; then
        JIRA_DIE_NOTE="See what moved it in the history of the ticket, then run, for the status it should have: $JIRA_WORKFLOW_CLI update-status $1 \"<status>\""
        [[ "$code" -ne 0 ]] || jira_die "$1 was sent to '$name' and Jira holds $(jira_held "$held" "$held_id"): another move, or an automation. Nothing was recorded."
        JIRA_DIE_NOTE="Read it with \`jira-cli.sh status $1\`, then run: $again"
        jira_die "it is not known whether $1 was moved to '$name': Jira holds $(jira_held "$held" "$held_id") now. Nothing was recorded."
      fi
      ;;
  esac

  if [[ "$way" != held || "$drift" != none ]]; then
    jira_may_have_written "$1 is at '$name' in Jira, but Jira did not confirm its record: without it, the ticket reads as moved outside the workflow. Run: $again. It only writes the record."
    jira_call PUT "/rest/api/3/issue/$1/properties/sf.workflow" "{\"status\":$json,\"at\":\"$at\",\"by\":\"workflow-cli\"}"
    jira_written
  fi
  printf '%b✓ Ticket %s → %s%b\n' "$GREEN" "$1" "$name" "$NC"
}

# Names the level labels only, each as Jira stores it: a label somebody adds meanwhile is kept. Empty when the level is there and is the only one.
# shellcheck disable=SC2016
JIRA_LEVEL_JQ='
  [.storedLabels[] | select(.label | is_level)] as $levels
  | [$levels[] | select(.label != "complexity: " + $level) | {remove: .stored}]
    + (if any($levels[]; .label == "complexity: " + $level) then [] else [{add: ("complexity:" + $level)}] end)
  | if length == 0 then "" else {update: {labels: .}} | tojson end'

jira_set_complexity() {
  local levels
  [[ $# -eq 2 ]] || jira_die "usage: jira-cli.sh set-complexity <ticket> <bug|low|medium|complex>"
  jira_ticket_key "$1"
  case "$2" in
    bug | low | medium | complex) ;;
    *) jira_die "complexity must be one of: bug, low, medium, complex" ;;
  esac
  jira_resolve_credentials
  jira_issue "$1" labels '' "\"$2\" as \$level | $JIRA_LEVEL_JQ"
  if [[ -n "$JIRA_ANSWER" ]]; then
    jira_may_have_written "The complexity of $1 may not have changed. Read it with \`jira-cli.sh get-complexity $1\`, then run: $JIRA_WORKFLOW_CLI retag $1 $2. It sends only what is missing."
    jira_call PUT "/rest/api/3/issue/$1?returnIssue=true" "$JIRA_ANSWER"
    levels="$(printf '%s' "$JIRA_BODY" | jq -r "$JIRA_FACT_JQ $JIRA_ISSUE_JQ"'
      if .key != "'"$1"'" or (.fields.project.key // "'"$JIRA_KEY"'") != "'"$JIRA_KEY"'" then error("other") else . end
      | [.fields.labels | shape("array")[] | text | logical_label | select(is_level) | ltrimstr("complexity: ")] | unique | join(", ")' 2>/dev/null)" ||
      jira_die "Jira did not give the labels of $1 back"
    [[ "$levels" == "$2" ]] || jira_die "$1 was sent the complexity '$2' and Jira holds '${levels:-none}'"
    jira_written
  fi
  printf '%b✓ Ticket %s complexity → %s%b\n' "$GREEN" "$1" "$2" "$NC"
}
