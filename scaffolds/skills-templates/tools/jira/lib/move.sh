# The writes on one Jira issue (FR-BRD-004, #1578): its status, the record of that move, and its complexity. Sourced by jira-cli.sh after lib/board.sh.
#
#   jira_move <key> <status>              `update-status`: read, move, read back, record; four calls at most
#   jira_set_complexity <key> <level>     `set-complexity`: read, then one write that names the level labels only
#
# A move is said to be made only after Jira was read again, and recorded only then. The record is the property `sf.workflow` of the issue: `status --json`
# compares it with the status Jira holds, and tells a ticket that was moved outside the workflow (`drift`).
# A command that stops says what became of the ticket first, then why, then what to run next. Running a command again is always safe: it reads first.
# Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

JIRA_WORKFLOW_CLI='.claude/skills/sf-workflow/workflow-cli.sh'
JIRA_SELF='.claude/skills/sf-tool-jira/jira-cli.sh'

# From here on something may have been written: whatever ends the script, a signal included, says so.
jira_may_have_written() {
  JIRA_DIE_OUTCOME="$1"
  trap 'jira_die "interrupted"' HUP INT TERM
}

# The last lines of jira_die for a write: what the last answer of Jira asks for, then the command. JIRA_DIE_NEEDS is what a refusal of that call may lack.
jira_next_step() {
  case "$JIRA_STATUS" in
    401) printf 'Ask the developer for a new token. ' ;;
    408 | 409 | 429 | 5??) printf 'Wait a minute. ' ;;
    4??) [[ -z "$JIRA_DIE_NEEDS" ]] || printf '%s\n' "$JIRA_DIE_NEEDS" ;;
  esac
  printf 'Then %s\n' "$JIRA_DIE_AGAIN"
}

# jira_move_again <key> <status>: sets JIRA_DIE_AGAIN. A name that a shell would read inside double quotes is not put in a command somebody may paste.
jira_move_again() {
  case "$2" in
    *[\"\$\`\\!]*) JIRA_DIE_AGAIN="move $1 to '$2' with $JIRA_WORKFLOW_CLI update-status $1 <status>. Quote the name of that status yourself." ;;
    *) JIRA_DIE_AGAIN="run: $JIRA_WORKFLOW_CLI update-status $1 \"$2\"" ;;
  esac
}

# Sets _at to the date a record holds, or returns 1
jira_now() {
  _at="$(LC_ALL=C date -u +%Y-%m-%dT%H:%M:%SZ)"
  [[ "$_at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]
}

# Seven lines: the status Jira holds ("" when the workflow does not map it), its id, the drift, what the drift is told with, what to do ("held", the id of the
# transition to send, "asks" or "none"), what each transition asks for, and the name of the target as JSON.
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

# Sends the move once, in a subshell, and prints why it did not go well. Exit 0 when Jira confirmed it, with 204 and nothing else; 200 and more when Jira
# refused it, so that nothing moved (the HTTP status less 200); anything else when that is not known. A timeout (408) and a conflict (409) do not say.
jira_send_move() {
  ERR_RED='' ERR_NC='' JIRA_DIE_NOTE='' JIRA_DIE_OUTCOME='' JIRA_DIE_AGAIN=''
  jira_end() {
    case "$JIRA_STATUS" in
      408 | 409) ;;
      4[0-4][0-9]) exit $((JIRA_STATUS - 200)) ;;
      4[0-9][0-9]) exit 200 ;;
    esac
    exit 1
  }
  jira_call POST "/rest/api/3/issue/$1/transitions" "{\"transition\":{\"id\":\"$2\"}}" 2>&1
  [[ "$JIRA_STATUS" == 204 ]] || jira_die "HTTP $JIRA_STATUS is not the answer of Jira to a move" 2>&1
}

jira_move() {
  local target name='' held held_id drift was way asks json at why code _at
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
  jira_move_again "$1" "$name"
  JIRA_DIE_NEEDS="The account needs the Browse projects permission, and a scoped token the scope read:jira-work."
  jira_now || jira_die "the date cannot be read, so the move could not be recorded. Nothing was sent."
  at="$_at"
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
      JIRA_DIE_NOTE="Check who moved the ticket, then make the move yourself, and its guards run."
      jira_die "$why No ticket changed." 2
    fi
    printf 'Notice: %s\n' "$why" >&2
  fi

  case "$way" in
    held) ;;
    # What was read did not reach these variables whole
    '' | *[!0-9a-z]*) jira_die "the answer about $1 could not be used. Nothing was sent." ;;
    asks)
      JIRA_DIE_NOTE="Move it to '$name' in Jira and fill the field there, or take the field off the transition screen."
      jira_die "every transition to '$name' asks for a field: $asks. Nothing was sent."
      ;;
    none)
      JIRA_DIE_NOTE="$JIRA_SELF verify tells which."
      jira_die "Jira offers no transition from $(jira_held "$held" "$held_id") to '$name' ($target): the workflow of the project has none, or the account lacks the Transition issues permission. Nothing was sent."
      ;;
    *)
      jira_may_have_written "$1 may have moved to '$name', and nothing was recorded."
      JIRA_DIE_NOTE="Read it with: $JIRA_SELF status $1"
      why="$(jira_send_move "$1" "$way")"
      code=$?
      why="${why#Error: }"
      if [[ "$code" -ge 200 ]]; then
        JIRA_STATUS=$((code + 200)) JIRA_DIE_NOTE=''
        JIRA_DIE_OUTCOME="$1 was not moved to '$name', and nothing was recorded."
        JIRA_DIE_NEEDS="The account needs the Transition issues permission, and a scoped token the scope write:jira-work. A field Jira names is filled in Jira, or taken off the transition screen."
        jira_die "${why:-Jira refused the move}"
      fi
      [[ "$code" -eq 0 ]] || printf 'Notice: Jira did not confirm the move (%s). %s is read again.\n' "${why:-no answer}" "$1" >&2

      jira_issue "$1" status '' "$JIRA_MAPPING as \$mapping | $JIRA_DRIFT_JQ logical_status(.status.id) + \"\\n\" + .status.id"
      held="${JIRA_ANSWER%%$'\n'*}" held_id="${JIRA_ANSWER#*$'\n'}"
      if [[ "$held_id" != "$target" ]]; then
        JIRA_DIE_OUTCOME=''
        [[ "$code" -eq 0 ]] || jira_die "it is not known whether $1 was moved to '$name': Jira holds $(jira_held "$held" "$held_id") now. Nothing was recorded."
        JIRA_DIE_NOTE="The history of the ticket in Jira says what moved it."
        JIRA_DIE_AGAIN="run, for the status it should have: $JIRA_WORKFLOW_CLI update-status $1 \"<status>\""
        jira_die "$1 was sent to '$name' and Jira holds $(jira_held "$held" "$held_id"): another move, or an automation. Nothing was recorded."
      fi
      ;;
  esac

  if [[ "$way" != held || "$drift" != none ]]; then
    jira_may_have_written "$1 is at '$name' in Jira, but Jira did not confirm its record: without it, the ticket reads as moved outside the workflow."
    JIRA_DIE_NOTE="The command below only writes the record."
    JIRA_DIE_NEEDS="If Jira refuses it again, the account may not edit the ticket: that takes the Edit issues permission, and the scope write:jira-work for a scoped token. If the account has them, the status '$name' may forbid every edit (its property jira.issue.editable, in the Jira workflow), and the record is refused each time until that is fixed in Jira. Stop and tell the developer."
    jira_call PUT "/rest/api/3/issue/$1/properties/sf.workflow" "{\"status\":$json,\"at\":\"$at\",\"by\":\"workflow-cli\"}"
    # 201 for a new record, 200 for another one. A page, of a proxy or a sign-in, is not Jira's answer
    [[ "$JIRA_STATUS" == 20[01] && "${JIRA_BODY#"${JIRA_BODY%%[![:space:]]*}"}" != '<'* ]] || jira_die "HTTP $JIRA_STATUS came back without the answer of Jira to a record"
    trap - HUP INT TERM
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
  JIRA_DIE_AGAIN="run: $JIRA_WORKFLOW_CLI retag $1 $2"
  JIRA_DIE_NEEDS="The account needs the Browse projects permission, and a scoped token the scope read:jira-work."
  jira_resolve_credentials
  jira_issue "$1" labels '' "\"$2\" as \$level | $JIRA_LEVEL_JQ"
  if [[ -n "$JIRA_ANSWER" ]]; then
    jira_may_have_written "the complexity of $1 may not have changed to '$2'."
    JIRA_DIE_NOTE="Read it with: $JIRA_SELF get-complexity $1"
    JIRA_DIE_NEEDS="The account needs the Edit issues permission, and a scoped token the scope write:jira-work."
    jira_call PUT "/rest/api/3/issue/$1?returnIssue=true" "$JIRA_ANSWER"
    # Jira gives the fields that were written and no other, not even `project` when it is asked for: the key alone tells the ticket (live check of #1579)
    levels="$(printf '%s' "$JIRA_BODY" | jq -r "$JIRA_FACT_JQ $JIRA_ISSUE_JQ if .key != \"$1\" then error(\"other\") else .fields end"'
      | shape("object") | issue_field("labels") | "=" + (map(select(is_level) | ltrimstr("complexity: ")) | join(", "))' 2>/dev/null)" && [[ "$levels" == =* ]] ||
      jira_die "Jira did not give the labels of $1 back"
    levels="${levels#=}"
    if [[ "$levels" != "$2" ]]; then
      JIRA_DIE_OUTCOME=''
      jira_die "$1 was sent the complexity '$2' and Jira holds '${levels:-none}'"
    fi
    trap - HUP INT TERM
  fi
  printf '%b✓ Ticket %s complexity → %s%b\n' "$GREEN" "$1" "$2" "$NC"
}
