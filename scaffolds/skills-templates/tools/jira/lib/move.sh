# The writes on one Jira issue (FR-BRD-004, #1578): its status, the record of that move, and its complexity. Sourced by jira-cli.sh after lib/board.sh.
#
#   jira_move <key> <status>              `update-status`: read, move, read back, record; four calls at most
#   jira_close <key> --reason <reason>    `close-ticket`: the move to Done, with the reason in its record, then one more read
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

# Nine lines: the status Jira holds ("" when the workflow does not map it), its id, the drift, what the drift is told with, what to do ("held", the id of
# the transition to send, "by <id of a status>", "asks" or "none"), what each transition asks for, the name of the target as JSON, whether the ticket is OPEN
# or CLOSED, and the reason a closed one has.
# A transition is chosen by the id of the status it leads to: names are translated, and none is printed. The lowest id, so that two runs do the same.
# `$steps` are the ids of the statuses the ticket may go through when nothing leads to the target from where it is (jira_steps).
# shellcheck disable=SC2016
JIRA_MOVE_JQ="$JIRA_DRIFT_JQ"'
  logical_status(.status.id) as $held
  | .status.id as $at
  | (.properties["sf.workflow"] | record) as $record
  | def ways($to): [.transitions[] | select(.to == $to and .available)] | sort_by([(.id | length), .id]);
  ways($target) as $ways
  # A screen whose fields Jira did not give is tried when nothing better is there: Jira then refuses the move if a field is missing
  | (first($ways[] | select(.asks == [])) // first($ways[] | select(.asks == null)) // null) as $way
  | . as $ticket
  | (first($steps[] | . as $step | select($step != $at and any($ticket | ways($step)[]; .asks == [] or .asks == null))) // null) as $step
  | [ $held, $at, (drift($held; $record) // "none"),
      (if $record == null then "" else ", the last guarded move was to \u0027\($record.status)\u0027 (\($record.at))" end),
      (if $at == $target then "held" elif $way != null then $way.id elif ($ways | length) > 0 then "asks" elif $step != null then "by \($step)" else "none" end),
      ([$ways[] | select(.asks != null) | "\(.id) (\(.asks | join(", ")))"] | join(", ")),
      (logical_status($target) | tojson),
      .status.state,
      (closed_as(.status.state; $held; $record) // "") ]
  | join("\n")'

# jira_held <status> <id>: the status Jira holds, for a message
jira_held() {
  if [[ -n "$1" ]]; then printf "'%s'" "$1"; else printf 'a status the workflow does not map (%s)' "$2"; fi
}

# jira_record_follows <key> <status id>: whether the record of a ticket that is at its target, with an earlier one, follows (#1582). The session may move the
# ticket while the guards of a sync run, and its move and its record are two calls: it is read again after the waits of wait_for_move_under_way
# (workflow-cli.sh), and a read that fails says nothing of the move. A record that never follows is an automation. Sets `drift` of the caller to none when it
# does. Ends the script when the ticket goes somewhere else meanwhile: the target is no advice any more. Only an ordinary update-status waits: a sync ends and
# revives no spike, and "no ticket changed" would not hold after a first step.
jira_record_follows() {
  local pause answer now now_id now_drift waits="${SF_WORKFLOW_SYNC_WAITS:-1 2 4}" shape='^ *(10|[0-9])( +(10|[0-9])){0,2} *$'
  [[ "${SF_WORKFLOW_ROUTED:-}" == update-status && "${SF_WORKFLOW_MOVE_BY_STEPS:-}" != yes ]] || return 1
  [[ "$waits" =~ $shape ]] || waits='1 2 4'
  for pause in $waits; do
    sleep "$pause"
    # In a subshell, which a read that fails ends
    answer="$(jira_issue "$1" status sf.workflow "$JIRA_MAPPING as \$mapping | $JIRA_DRIFT_JQ (.properties[\"sf.workflow\"] | record) as \$record | logical_status(.status.id) as \$held | [.status.id, (drift(\$held; \$record) // \"none\"), \$held] | join(\"\\n\")" >/dev/null 2>&1 && printf '%s' "$JIRA_ANSWER")" || continue
    {
      IFS= read -r now_id
      IFS= read -r now_drift
      IFS= read -r now
    } < <(printf '%s\n' "$answer")
    case "$now_id $now_drift" in
      "$2 none")
        drift=none
        return 0
        ;;
      "$2 moved") ;;
      "$2 "*) return 1 ;;
      *)
        JIRA_DIE_AGAIN='' JIRA_DIE_NOTE="Check who moved the ticket, and follow the workflow from where it is."
        jira_die "$1 was moved again while its record was waited for: Jira holds $(jira_held "$now" "$now_id") now. No ticket changed." 2
        ;;
    esac
  done
  return 1
}

# jira_is_there <key> <status id> <code of jira_send_move>: whether a ticket whose move Jira refused is at its target all the same (#1582): a workflow may
# refuse a transition to the status another run just took the ticket to. In a subshell, so that a read that fails leaves the refusal as it is. A bad token
# (401) and a rate limit (429) would refuse that read too: it is not sent. The status is the one of this move, so a step on the way (jira_move_by) is only
# ever taken for that step. The reason of a closing is never written over: with _reason, or with a reason on record, the refusal stands, and the same command
# run again reads which reason the ticket has.
jira_is_there() {
  [[ -z "$_reason" && "$3" -ge 200 && "$3" != 201 && "$3" != 229 ]] || return 1
  [[ "$(jira_issue "$1" status sf.workflow "$JIRA_MAPPING as \$mapping | $JIRA_DRIFT_JQ (.properties[\"sf.workflow\"] | record) as \$record | if \$record.reason != null and drift(logical_status(.status.id); \$record) == null then \"\" else .status.id end" >/dev/null 2>&1 && printf '%s' "$JIRA_ANSWER")" == "$2" ]]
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

# jira_steps <target id>: sets _steps to the ids a ticket may go through on its way there: In progress, then the first status of the workflow. Only the end of
# a spike and its revival ask for it: a company-managed project offers no move from Backlog to Done, nor from Done to In progress, and update-status takes a
# decided spike nowhere, so it would be left where it is for good (#1579).
jira_steps() {
  _steps="$(printf '%s' "$JIRA_MAPPING" | jq -c --arg target "$1" '[(.statuses[] | select((.logical | ascii_downcase) == "in progress")), .statuses[0] | .id | select(. != $target)] | reduce .[] as $id ([]; if index($id) then . else . + [$id] end)' 2>/dev/null)" \
    && [[ "$_steps" == '['*']' ]] || jira_die "the statuses of the workflow could not be read (jq failed). Nothing was sent."
}

# jira_move_target <key> <status>: sets _target and _name, or ends the script with nothing sent
jira_move_target() {
  _name=''
  _target="$(jira_status_id "$2" 2>/dev/null)" && _name="$(jira_logical_status "$_target")" || _name=''
  if [[ -z "$_name" ]]; then
    JIRA_DIE_NOTE="Available statuses:"$'\n'"$(printf '%s' "$JIRA_MAPPING" | jq -r '.statuses[] | "  - " + .logical')"
    jira_die "that status is not one of the workflow. Nothing was sent."
  fi
}

# jira_move_to <key> <status id> <its name>: read, move, read back, record. With _reason, the record says why the ticket was closed. With _steps, a ticket
# whose status offers no transition to its target goes by one of them first, and each move is recorded. Sets _held_reason to the reason the ticket had when
# nothing had to be written, and to nothing otherwise.
jira_move_to() {
  # What a failure says was not done. After a first step, it is not "nothing"
  local unsent="Nothing was sent." unrecorded="Nothing was recorded." also="nothing was recorded." first=''
  if [[ -n "${_went:-}" ]]; then
    unsent="Nothing more was sent." unrecorded="Only its move to '$_went' was recorded." also="this last move was not recorded." first=" after its move to '$_went', which is recorded"
  fi
  local key="$1" target="$2" name="$3" held held_id drift was way asks json state closed why code _at at step again needs
  jira_now || jira_die "the date cannot be read, so the move could not be recorded. $unsent"
  at="$_at" again="$JIRA_DIE_AGAIN" needs="$JIRA_DIE_NEEDS"
  _held_reason=''

  jira_issue "$key" status sf.workflow "$JIRA_MAPPING as \$mapping | \"$target\" as \$target | $_steps as \$steps | $JIRA_MOVE_JQ" transitions
  {
    IFS= read -r held
    IFS= read -r held_id
    IFS= read -r drift
    IFS= read -r was
    IFS= read -r way
    IFS= read -r asks
    IFS= read -r json
    IFS= read -r state
    IFS= read -r closed
  } < <(printf '%s\n' "$JIRA_ANSWER")

  if [[ "$drift" != none ]]; then
    if [[ "$drift" == moved ]]; then
      why="$key was moved outside the workflow: Jira holds $(jira_held "$held" "$held_id")$was. No guard saw it."
    else
      why="$key has no guarded move on record: Jira holds $(jira_held "$held" "$held_id"), and the workflow did not put it there."
    fi
    # In a sync, a move under way is no drift: the ticket is at its target, and only its record is late
    if [[ -n "${SF_WORKFLOW_SYNC_MOVE:-}" ]] && ! { [[ "$drift" == moved && "$way" == held && -n "$was" ]] && jira_record_follows "$key" "$target"; }; then
      # Nobody watches a sync, and the ticket was moved since it checked
      JIRA_DIE_NOTE="Check who moved the ticket, then make the move yourself, and its guards run."
      jira_die "$why No ticket changed." 2
    fi
    [[ "$drift" == none ]] || printf 'Notice: %s\n' "$why" >&2
  fi

  case "$way" in
    held) ;;
    "by "[1-9]*)
      step="${way#by }"
      _steps="$(printf '%s' "$_steps" | jq -c --arg step "$step" --arg from "$held_id" 'map(select(. != $step and . != $from))')" && way="$(jira_logical_status "$step")" && [[ -n "$way" && "$_steps" == '['*']' ]] \
        || jira_die "the way of $key to '$name' could not be read (jq failed). $unsent"
      printf "Notice: Jira offers no transition from %s to '%s': %s goes by '%s'.\n" "$(jira_held "$held" "$held_id")" "$name" "$key" "$way" >&2
      jira_move_by "$step" "$way"
      _went="$way"
      JIRA_DIE_OUTCOME="$key was not moved to '$name': it is at '$way' now, and that move is recorded." JIRA_DIE_NOTE='' JIRA_DIE_AGAIN="$again" JIRA_DIE_NEEDS="$needs"
      jira_move_to "$key" "$target" "$name"
      return
      ;;
    # What was read did not reach these variables whole
    '' | *[!0-9a-z]*) jira_die "the answer about $key could not be used. $unsent" ;;
    asks)
      JIRA_DIE_NOTE="Move it to '$name' in Jira and fill the field there, or take the field off the transition screen."
      jira_die "every transition to '$name' asks for a field: $asks. $unsent"
      ;;
    none)
      JIRA_DIE_NOTE="$JIRA_SELF verify tells which."
      jira_die "Jira offers no transition from $(jira_held "$held" "$held_id") to '$name' ($target): the workflow of the project has none, or the account lacks the Transition issues permission. $unsent"
      ;;
    *)
      jira_may_have_written "$key may have moved to '$name'$first, and $also"
      JIRA_DIE_NOTE="Read it with: $JIRA_SELF status $key"
      why="$(jira_send_move "$key" "$way")"
      code=$?
      why="${why#Error: }"
      # Refused, and there all the same: it goes on as a move that was not confirmed
      ! jira_is_there "$key" "$target" "$code" || code=1
      if [[ "$code" -ge 200 ]]; then
        JIRA_STATUS=$((code + 200)) JIRA_DIE_NOTE=''
        JIRA_DIE_OUTCOME="$key was not moved to '$name'${_went:+: it is at '$_went' now}, and $also"
        JIRA_DIE_NEEDS="The account needs the Transition issues permission, and a scoped token the scope write:jira-work. A field Jira names is filled in Jira, or taken off the transition screen."
        jira_die "${why:-Jira refused the move}"
      fi
      [[ "$code" -eq 0 ]] || printf 'Notice: Jira did not confirm the move (%s). %s is read again.\n' "${why:-no answer}" "$key" >&2

      jira_issue "$key" status '' "$JIRA_MAPPING as \$mapping | $JIRA_DRIFT_JQ logical_status(.status.id) + \"\\n\" + .status.id"
      held="${JIRA_ANSWER%%$'\n'*}" held_id="${JIRA_ANSWER#*$'\n'}"
      if [[ "$held_id" != "$target" ]]; then
        JIRA_DIE_OUTCOME=''
        [[ "$code" -eq 0 ]] || jira_die "it is not known whether $key was moved to '$name': Jira holds $(jira_held "$held" "$held_id") now. $unrecorded"
        JIRA_DIE_NOTE="The history of the ticket in Jira says what moved it."
        [[ -n "$_reason" ]] || JIRA_DIE_AGAIN="run, for the status it should have: $JIRA_WORKFLOW_CLI update-status $key \"<status>\""
        jira_die "$key was sent to '$name' and Jira holds $(jira_held "$held" "$held_id"): another move, or an automation. $unrecorded"
      fi
      ;;
  esac

  if [[ "$way" == held && "$drift" == none ]]; then
    JIRA_DIE_OUTCOME=''
    _held_reason="$state:$closed"
    return 0
  fi
  jira_may_have_written "$key is at '$name' in Jira, but Jira did not confirm its record: without it, the ticket reads as moved outside the workflow."
  JIRA_DIE_NOTE="The command below only writes the record."
  JIRA_DIE_NEEDS="If Jira refuses it again, the account may not edit the ticket: that takes the Edit issues permission, and the scope write:jira-work for a scoped token. If the account has them, the status '$name' may forbid every edit (its property jira.issue.editable, in the Jira workflow), and the record is refused each time until that is fixed in Jira. Stop and tell the developer."
  jira_call PUT "/rest/api/3/issue/$key/properties/sf.workflow" "{\"status\":$json,\"at\":\"$at\",\"by\":\"workflow-cli\"${_reason:+,\"reason\":\"$_reason\"}}"
  # 201 for a new record, 200 for another one. A page, of a proxy or a sign-in, is not Jira's answer
  [[ "$JIRA_STATUS" == 20[01] && "${JIRA_BODY#"${JIRA_BODY%%[![:space:]]*}"}" != '<'* ]] || jira_die "HTTP $JIRA_STATUS came back without the answer of Jira to a record"
  trap - HUP INT TERM
}

# jira_move_by <status id> <its name>: one of the moves on the way of jira_move_to, whose ticket is `key`. It has no reason and no step of its own
jira_move_by() {
  local _reason='' _steps='[]'
  jira_move_to "$key" "$1" "$2"
}

jira_move() {
  local _target='' _name='' _reason='' _steps='[]' _held_reason=''
  [[ $# -eq 2 ]] || jira_die "usage: jira-cli.sh update-status <ticket> <status>"
  jira_ticket_key "$1"
  # The record says that the guards ran. Only workflow-cli.sh runs them, and it alone sets this (#1543).
  if [[ "${SF_WORKFLOW_ROUTED:-}" != update-status ]]; then
    JIRA_DIE_NOTE="Run: $JIRA_WORKFLOW_CLI update-status $1 \"<status>\""
    jira_die "a move goes through workflow-cli.sh, which runs the guards of the workflow. Nothing was sent." 2
  fi
  jira_need_mapping
  jira_move_target "$1" "$2"
  [[ "${SF_WORKFLOW_MOVE_BY_STEPS:-}" != yes ]] || jira_steps "$_target"
  jira_move_again "$1" "$_name"
  JIRA_DIE_NEEDS="The account needs the Browse projects permission, and a scoped token the scope read:jira-work."
  jira_resolve_credentials
  jira_move_to "$1" "$_target" "$_name"
  printf '%b✓ Ticket %s → %s%b\n' "$GREEN" "$1" "$_name" "$NC"
}

# `close-ticket`: on Jira a ticket is closed when its status is in the Done category, so this is the move to Done, and its record holds the reason. The
# resolution of Jira is not written: a team-managed project sets it by itself, and elsewhere it is the choice of the project.
jira_close() {
  local _target='' _name='' _reason='' _steps='[]' _held_reason='' said found
  [[ $# -eq 3 && "$2" == --reason ]] || jira_die "usage: jira-cli.sh close-ticket <ticket> --reason <completed|not-planned>"
  case "$3" in
    completed) _reason=completed said=completed ;;
    not-planned) _reason=not_planned said='not planned' ;;
    *) jira_die "usage: jira-cli.sh close-ticket <ticket> --reason <completed|not-planned>" ;;
  esac
  jira_ticket_key "$1"
  if [[ "${SF_WORKFLOW_ROUTED:-}" != close-ticket ]]; then
    JIRA_DIE_NOTE="A spike is closed by the decision of the developer: $JIRA_WORKFLOW_CLI decide $1 <go|answered|drop>. Any other ticket: $JIRA_WORKFLOW_CLI update-status $1 Done"
    jira_die "a closing goes through workflow-cli.sh, which runs the guards of the workflow. Nothing was sent." 2
  fi
  jira_need_mapping
  jira_move_target "$1" Done
  jira_steps "$_target"
  JIRA_DIE_AGAIN="run the same command of workflow-cli.sh again."
  JIRA_DIE_NEEDS="The account needs the Browse projects permission, and a scoped token the scope read:jira-work."
  jira_resolve_credentials
  jira_move_to "$1" "$_target" "$_name"
  found="$_held_reason"
  if [[ -z "$found" ]]; then
    # What Jira answered to the writes is not believed: the ticket says whether it is closed, and why
    JIRA_DIE_OUTCOME='' JIRA_DIE_NOTE="$1 is at '$_name', and whether it reads as closed is not known."
    jira_issue "$1" status sf.workflow "$JIRA_MAPPING as \$mapping | $JIRA_DRIFT_JQ (.properties[\"sf.workflow\"] | record) as \$record | logical_status(.status.id) as \$held | .status.state + \":\" + (if drift(\$held; \$record) == null then closed_as(.status.state; \$held; \$record) // \"\" else \"\" end)"
    found="$JIRA_ANSWER"
  fi
  JIRA_DIE_NOTE=''
  case "$found" in
    "CLOSED:$_reason") ;;
    OPEN:*)
      JIRA_DIE_NOTE="$JIRA_SELF verify tells which status has the wrong category."
      jira_die "$1 is at '$_name', and Jira still counts it as open: that status is not in its Done category, or the ticket was moved meanwhile"
      ;;
    *)
      if [[ -n "$_held_reason" ]]; then
        JIRA_DIE_AGAIN=''
        JIRA_DIE_NOTE="Nothing was changed. To close it for another reason, reopen it first."
        jira_die "$1 is already closed, and not as $said"
      fi
      jira_die "$1 is at '$_name', and is not read back as closed as $said"
      ;;
  esac
  if [[ -n "$_held_reason" ]]; then said="is already closed as $said"; else said="closed as $said"; fi
  printf '%b✓ %s %s%b\n' "$GREEN" "$1" "$said" "$NC"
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
