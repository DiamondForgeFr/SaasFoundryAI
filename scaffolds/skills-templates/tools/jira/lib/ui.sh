# The `ui` marker of a Jira issue, the validation of its mockup, and `ensure-label` (FR-BRD-006, #1580). Sourced by jira-cli.sh after lib/tickets.sh.
#
#   jira_mark_ui <key>                `set-ui` and `clear-ui`: read, one PUT when there is something to change, then read back
#   jira_record_ui <key> <option...>  `record-ui-validation`: every check, one read, the property, read back, then the comment
#   jira_show_ui <key>                `get-ui-validation`: the record as one line of JSON, or nothing
#   jira_ensure_label <name>          `ensure-label`: Jira makes a label when a ticket first takes it, so nothing is sent
#
# The record is the property `sf.ui-validation` of the issue: the guard of `update-status` reads it, and nothing else. The comment is for people. So the property
# goes first: a comment alone would show a validation that does not count.
# The property is data: whoever may edit the ticket can write there. A record that is not whole is none, and a read that failed is exit 1, never "no record".
# A write is sent once, whatever the answer, and only the ticket read back says what became of it.
#
# What waits for a real site (section 9 of the plan of #1580), all of it here:
# - L7: a label is removed in the spelling Jira stores, so `UI` and `Ui` each get a `remove` of their own (JIRA_UI_EDIT_JQ).
# - The property comes back through `properties=sf.ui-validation` on the read of the issue, as `sf.workflow` was seen to do, and is left out when there is
#   none (JIRA_UI_READ_JQ).
# Texts stay on stdin, as in lib/text.sh. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

JIRA_UI_PROPERTY=sf.ui-validation

# What changes the labels into what is wanted, "" when they are so already. A label with `ui` in another case is the marker: get-labels gives it as `ui`.
# shellcheck disable=SC2016
JIRA_UI_EDIT_JQ='
  [.storedLabels[] | select(.label == "ui") | .stored] as $held
  | if $marked then (if $held == [] then [{add: "ui"}] else [] end) else [$held[] | {remove: .}] end
  | if . == [] then "" else {update: {labels: .}} | tojson end'

# ui_record: the record as it is printed, cleaned and with its own keys only, or null when it is not whole
JIRA_UI_RECORD_JQ='
  def said:
    if type == "string" then text | sub("\\A\\s+"; "") | sub("\\s+\\z"; "") else "" end
    | if test("\\A[\\s\\x{ad}\\x{200c}\\x{200d}\\x{2060}]*\\z") then "" else . end;
  def is_day: type == "string" and test("\\A[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])\\z");
  def ui_record:
    if type != "object" or (.date | is_day | not) then null
    elif .kind == "mockup" then {kind, mockup: (.mockup | said), approvedBy: (.approvedBy | said), date}
    elif .kind == "supplied" then {kind, supplied: (.supplied | said), date}
    else null end
    | if . == null or any(.[]; . == "") then null else . end;'

# "none", "malformed", or the record
# shellcheck disable=SC2016
JIRA_UI_READ_JQ="$JIRA_UI_RECORD_JQ"'
  .properties["'"$JIRA_UI_PROPERTY"'"] as $held
  | if $held == null then "none" else $held | ui_record | if . == null then "malformed" else tojson end end'

# From the kind, the mockup, the approver, what was supplied and the date, a line each: the record, or what is wrong
JIRA_UI_GIVEN_JQ="$JIRA_UI_RECORD_JQ"'
  split("\n")
  | if any(.[]; contains("\ufffd")) then "binary"
    elif .[4] | is_day | not then "date"
    else {kind: .[0], mockup: .[1], approvedBy: .[2], supplied: .[3], date: .[4]} | ui_record | if . == null then "blank" else tojson end end'

JIRA_UI_COMMENT_JQ='
  "## UI mockup validation\n\n"
  + (if .kind == "mockup" then "- Kind: mockup\n- Mockup: \(.mockup)\n- Approved by: \(.approvedBy)\n- Approved on: \(.date)"
     else "- Kind: supplied by the developer\n- Supplied: \(.supplied)\n- Recorded on: \(.date)" end)
  + "\n\nThis comment is for reading. `workflow-cli.sh update-status` reads the property `sf.ui-validation` of the ticket."'

# jira_put_once <path> <what is read again> <body> <what is said when Jira refused it>: one PUT, for lib/milestones.sh too. Ends the script when nothing was
# changed for sure, and returns when it was, or when that is not known. Sets _cause.
jira_put_once() {
  # Sent again after a 503, a refusal of the second one would say nothing of the first
  JIRA_ONCE=yes
  jira_try PUT "$1" "$3"
  JIRA_ONCE=''
  _cause="${JIRA_CAUSE:-HTTP $JIRA_STATUS}"
  case "$JIRA_STATUS:$_cause" in
    2??:*) return 0 ;;
    # They do not say whether it was done
    408:* | 409:*) ;;
    # No connection was made, so nothing was sent
    4??:* | :*"(curl exit "[567]")")
      JIRA_DIE_OUTCOME="$4"
      [[ -z "$JIRA_CAUSE" ]] || jira_die "$JIRA_CAUSE"
      jira_fail_status
      ;;
  esac
  printf 'Notice: Jira did not confirm it (%s). %s is read again.\n' "$_cause" "$2" >&2
}

jira_mark_ui() {
  local marked=true unknown refused filter _cause
  jira_one_ticket "$@"
  unknown="it is not known whether $_ticket was marked ui." refused="$_ticket was not marked ui."
  if [[ "$COMMAND" == clear-ui ]]; then
    marked=false unknown="it is not known whether the ui marker of $_ticket was removed." refused="the ui marker of $_ticket was not removed."
  fi
  filter="$marked as \$marked | $JIRA_UI_EDIT_JQ"
  JIRA_DIE_AGAIN="run: $JIRA_WORKFLOW_CLI $COMMAND $_ticket"
  JIRA_DIE_NEEDS="The account needs the Browse projects permission, and a scoped token the scope read:jira-work."
  jira_resolve_credentials
  jira_issue "$_ticket" labels '' "$filter"
  if [[ -z "$JIRA_ANSWER" && "$marked" == false ]]; then
    printf '%b✓ Ticket %s carries no ui marker%b\n' "$GREEN" "$_ticket" "$NC"
    return 0
  fi
  if [[ -n "$JIRA_ANSWER" ]]; then
    jira_may_have_written "$unknown"
    JIRA_DIE_NOTE="The command below reads $_ticket first, so running it again is safe."
    JIRA_DIE_NEEDS="The account needs the Edit issues permission, and a scoped token the scope write:jira-work."
    jira_put_once "/rest/api/3/issue/$_ticket" "$_ticket" "$JIRA_ANSWER" "$refused"
    jira_issue "$_ticket" labels '' "$filter"
    [[ -z "$JIRA_ANSWER" ]] || jira_die "Jira was sent the change ($_cause), and the labels of $_ticket do not show it"
    trap - HUP INT TERM
  fi
  if [[ "$marked" == true ]]; then
    printf '%b✓ Ticket %s marked ui%b\n' "$GREEN" "$_ticket" "$NC"
  else
    printf '%b✓ Ticket %s is no longer marked ui%b\n' "$GREEN" "$_ticket" "$NC"
  fi
}

jira_record_ui() {
  local ticket kind=mockup mockup='' approver='' supplied='' date='' value record text project marker _body _cause
  local usage="usage: $JIRA_WORKFLOW_CLI record-ui-validation <ticket> (--mockup <link-or-path> --approved-by <name> | --supplied \"<what the developer supplied>\") [--date <YYYY-MM-DD>]"
  [[ $# -ge 1 ]] || jira_die "$usage"
  ticket="$1"
  shift
  jira_ticket_key "$ticket"
  JIRA_DIE_NOTE="Nothing was recorded."$'\n'"$usage"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --mockup | --approved-by | --supplied | --date) ;;
      *) jira_die "record-ui-validation takes --mockup, --approved-by, --supplied and --date only" ;;
    esac
    [[ -n "${2:-}" && "$2" != --* ]] || jira_die "$1 requires a value"
    [[ "$2" != *[$'\n\r']* ]] || jira_die "every value of the record fits on one line"
    case "$1" in
      --mockup) mockup="$2" ;;
      --approved-by) approver="$2" ;;
      --supplied) supplied="$2" ;;
      --date) date="$2" ;;
    esac
    shift 2
  done
  [[ -n "$mockup$supplied" && (-z "$mockup" || -z "$supplied") ]] || jira_die "give either --mockup (with --approved-by) or --supplied, not both and not neither"
  [[ -z "$mockup" || -n "$approver" ]] || jira_die "--mockup needs --approved-by: the record names who approved the mockup"
  [[ -z "$supplied" || -z "$approver" ]] || jira_die "--approved-by belongs to --mockup; visuals supplied by the developer need no approver"
  [[ -z "$supplied" ]] || kind=supplied
  [[ -n "$date" ]] || date="$(LC_ALL=C date +%Y-%m-%d)"
  record="$(printf '%s\n%s\n%s\n%s\n%s' "$kind" "$mockup" "$approver" "$supplied" "$date" | jq -Rrs "$JIRA_FACT_JQ $JIRA_ISSUE_JQ $JIRA_UI_GIVEN_JQ" 2>/dev/null)" || record=''
  case "$record" in
    '{'*) ;;
    binary) jira_die "a value of the record is not a text in UTF-8" ;;
    date) jira_die "--date must be a calendar date written YYYY-MM-DD" ;;
    blank) jira_die "a value of the record shows nothing: the guard would not take it" ;;
    *) jira_die "the record could not be prepared (jq failed)" ;;
  esac
  JIRA_DIE_NOTE="Nothing was recorded."
  text="$(printf '%s' "$record" | jq -r "$JIRA_UI_COMMENT_JQ" 2>/dev/null)" && [[ "$text" == '## '* ]] || jira_die "the comment could not be prepared (jq failed)"
  # Its limit is the one of the record too: the comment says all the record holds, and Jira takes about as much of each
  jira_comment_body - < <(printf '%s\n' "$text")

  jira_resolve_credentials
  jira_own_links
  JIRA_DIE_NOTE="$ticket was not read, so nothing was recorded."
  jira_issue "$ticket" labels '' '(.projectType | shape("string") | if IN("software", "business", "product_discovery") then "members" else "others" end) + (if .labels | index("ui") then " ui" else " none" end)'
  project="${JIRA_ANSWER%% *}" marker="${JIRA_ANSWER#* }"
  JIRA_DIE_NOTE="Its comment would name the mockup and who approved it. Nothing was recorded."
  [[ "$project" == members ]] || jira_die "$JIRA_KEY is a service desk project, or of a kind where customers might read a comment" 2

  jira_may_have_written "it is not known whether the validation was recorded on $ticket."
  JIRA_DIE_NOTE="No comment was sent, and running the command again is safe."
  JIRA_DIE_AGAIN="run the command again."
  JIRA_DIE_NEEDS="The account needs the Edit issues permission, and a scoped token the scope write:jira-work."
  jira_put_once "/rest/api/3/issue/$ticket/properties/$JIRA_UI_PROPERTY" "$ticket" "$record" "the validation was not recorded on $ticket."
  jira_issue "$ticket" '' "$JIRA_UI_PROPERTY" "$JIRA_UI_READ_JQ"
  [[ "$JIRA_ANSWER" == "$record" ]] || jira_die "Jira was sent the record ($_cause), and $ticket does not hold it"

  # The guard has what it reads. Whatever becomes of the comment, the record stands
  JIRA_DIE_OUTCOME="the validation is recorded on $ticket, and its comment may be missing."
  JIRA_DIE_NOTE='' JIRA_DIE_AGAIN=''
  if ! (
    exec >/dev/null 2>&1
    JIRA_DIE_NEEDS=''
    jira_send_comment "$ticket"
  ); then
    printf 'Notice: the validation is recorded, and Jira did not confirm the comment that shows it. If the comment is not on %s, add it by hand:\n\n%s\n\n' "$ticket" "$text" >&2
  fi
  trap - HUP INT TERM
  printf '%b✓ UI mockup validation recorded on %s%b\n' "$GREEN" "$ticket" "$NC"
  [[ "$marker" == ui ]] || printf 'Notice: %s carries no ui marker, so update-status does not read this record. If the ticket changes the interface: %s set-ui %s\n' "$ticket" "$JIRA_WORKFLOW_CLI" "$ticket" >&2
}

jira_show_ui() {
  jira_one_ticket "$@"
  jira_resolve_credentials
  jira_issue "$_ticket" '' "$JIRA_UI_PROPERTY" "$JIRA_UI_READ_JQ"
  case "$JIRA_ANSWER" in
    none) ;;
    malformed) printf 'Notice: the property %s of %s is not a whole record, so it counts for none. Record the validation again: %s record-ui-validation %s\n' "$JIRA_UI_PROPERTY" "$_ticket" "$JIRA_WORKFLOW_CLI" "$_ticket" >&2 ;;
    '{'*) printf '%s\n' "$JIRA_ANSWER" ;;
    *) jira_die "the validation of $_ticket could not be read" ;;
  esac
}

# No credentials, no manifest and no call. The description is of a tool whose labels have one
jira_ensure_label() {
  [[ $# -eq 1 || ($# -eq 3 && "$2" == --description) ]] && [[ -n "$1" && "$1" != -* ]] || jira_die "usage: jira-cli.sh ensure-label <name> [--description <text>]"
  [[ "$1" != *[[:space:][:cntrl:]]* ]] || jira_die "Jira takes no label with a space. Choose another name" 2
  [[ ${#1} -le 255 ]] || jira_die "Jira takes no label of more than 255 characters. Choose another name" 2
  printf 'already\n'
}
