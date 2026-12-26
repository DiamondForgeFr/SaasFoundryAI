# The reads of one Jira issue (FR-BRD-004, #1578). Sourced by jira-cli.sh after lib/project.sh.
#
#   jira_ticket_key <key>                       ends the script unless it is a ticket of the declared project; sets JIRA_KEY to the project key
#   jira_issue <key> <fields> [properties]      the one way to read a ticket, in one call; sets JIRA_ISSUE to {key, <field>…, properties}
#   jira_show_status, jira_show_labels, jira_show_complexity, jira_show_issue_type, jira_show_parent      the commands
#
# The output is the one of github-projects-cli.sh, which the guards of workflow-cli.sh read. The differences are listed in board-adapters.output.spec.ts.
# A read that failed, or came back without a field, ends with exit 1 and no answer: never an empty list, never "none".
# Titles and labels stay on stdin: none is an argument, and their control characters are removed. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

JIRA_KEY='' JIRA_ISSUE=''

jira_ticket_key() {
  if [[ -z "$JIRA_KEY" ]]; then
    command -v jq >/dev/null 2>&1 || jira_die "jq is required"
    jira_manifest_readable
    JIRA_KEY="$(jira_declared_key)"
    [[ -n "$JIRA_KEY" ]] || jira_die 'workflow.ticketKey of .saasfoundry.json holds no Jira project key: write {"style":"key","projectKey":"PROJ"} there' 2
  fi
  # A range such as [0-9] follows the locale in some C libraries. What was given is not repeated: it may be the address of a ticket.
  local LC_ALL=C
  [[ "$1" =~ ^$JIRA_KEY-[1-9][0-9]*$ ]] || jira_die "that is not a ticket of project $JIRA_KEY: write $JIRA_KEY-<number>"
}

# What is kept of each field, and the shape it must have. A field with no line here cannot be asked for.
# Jira leaves `parent` out when there is none, so its absence says nothing alone: `issuetype` is read with it, since a sub-task always has one.
# shellcheck disable=SC2016
JIRA_ISSUE_JQ='
  def text: shape("string") | explode | map(select(. >= 32 and (. < 127 or . > 159))) | implode;
  def ticket: if type == "string" and test("\\A[A-Z][A-Z0-9_]+-[1-9][0-9]*\\z") then . else error("shape") end;
  def issue_field($name):
    if $name == "parent" and .parent == null then (if .issuetype.subtask == false then null else error("shape") end)
    elif has($name) | not then error("missing")
    elif $name == "summary" then .summary | text
    elif $name == "status" then .status | {id: (.id | id), closed: (.statusCategory.key | shape("string") == "done")}
    elif $name == "labels" then .labels | shape("array") | map(text)
    elif $name == "issuetype" then .issuetype | {id: (.id | id), subtask: (.subtask | shape("boolean"))}
    elif $name == "parent" then .parent | {key: (.key | ticket), title: (.fields.summary | text)}
    else error("unknown field") end;
  def issue($key; $project; $names):
    (.fields | shape("object")) as $fields
    # The old key of a ticket moved to another project answers with the ticket under its new one
    | if (.key | shape("string")) != $key or ($fields.project.key | shape("string")) != $project then {other: true}
      else {key: $key, properties: (if .properties == null then {} else .properties | shape("object") end)}
        + ([$names | split(",")[] as $name | {($name): ($fields | issue_field($name))}] | add)
      end;'

jira_issue() {
  jira_ticket_key "$1"
  local note="$JIRA_DIE_NOTE"
  # A caller that has something graver to say, a move just sent for example, keeps its own words
  [[ -n "$note" ]] || JIRA_DIE_NOTE="$1 was not read. This is a failure, not an empty answer."
  # Without failFast, Jira answers 200 without the value of a field that failed to load
  jira_fact "$JIRA_ISSUE_JQ issue(\"$1\"; \"$JIRA_KEY\"; \"$2\")" GET "/rest/api/3/issue/$1?fields=$2,project${3:+&properties=$3}&failFast=true"
  if [[ "$JIRA_STATUS" == 404 ]]; then
    # Jira can answer a bad token with 404
    jira_call GET /rest/api/3/myself
    JIRA_DIE_NOTE="$note"
    JIRA_DIE_JSON="${JIRA_DIE_JSON/unreadable/not-found}"
    jira_die "$1 was not found: it does not exist, or the account cannot see it"
  fi
  [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
  JIRA_ISSUE="$(printf '%s' "$JIRA_FACT" | jq -ce '.data // empty')" || jira_die "Jira did not give $1 whole: a field is missing, or has another shape"
  [[ "$JIRA_ISSUE" != '{"other":true}' ]] || jira_die "$1 is not in project $JIRA_KEY any more: Jira answered with the ticket it became"
  JIRA_DIE_NOTE="$note"
}

# Jira refuses a label with a space: the four levels are stored without it, in any case, and read as the workflow writes them. Every other label is as stored.
JIRA_LABELS_JQ='
  def level: ascii_downcase | select(IN("complexity:bug", "complexity:low", "complexity:medium", "complexity:complex")) | ltrimstr("complexity:");
  def logical_labels: reduce (.[] | (level | "complexity: " + .) // . | select(length > 0)) as $label ([]; if index($label) then . else . + [$label] end);
  def levels: [logical_labels[] | select(startswith("complexity: ")) | ltrimstr("complexity: ")];'

# The one ticket of a command that takes nothing else, and the credentials to read it. Sets _ticket.
jira_one_ticket() {
  [[ $# -eq 1 ]] || jira_die "usage: jira-cli.sh $COMMAND <ticket>"
  _ticket="$1"
  jira_ticket_key "$_ticket"
}

# The mapping is read before anything is sent: without one, what Jira answers cannot be told.
jira_need_mapping() {
  jira_mapping_load "$JIRA_MANIFEST" && jira_mapping_needed || jira_end 2
}

# What `status --json` gives when it cannot answer: workflow-cli.sh reads it, and does not run the command again.
jira_status_unread() {
  JIRA_DIE_JSON="{\"ticket\":\"$1\",\"title\":\"\",\"state\":\"\",\"status\":\"\",\"labels\":[],\"record\":null,\"drift\":\"unread\",\"error\":\"unreadable\"}"
}

# `drift` compares the status Jira holds with the last move the workflow recorded. A record of another shape is none.
# shellcheck disable=SC2016
JIRA_STATUS_JQ="$JIRA_NAME_JQ $JIRA_LABELS_JQ"'
  def record:
    if type == "object" and (.status | is_label)
      and (.at | type == "string" and test("\\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z\\z"))
      and (.by | type == "string" and test("\\A[a-z][a-z0-9-]{0,31}\\z"))
    then {status, at, by} else null end;
  .issue as $issue
  | (first(.mapping.statuses[] | select(.id == $issue.status.id) | .logical) // "") as $status
  | ($issue.properties["sf.workflow"] | record) as $record
  | {
      ticket: $issue.key,
      title: $issue.summary,
      state: (if $issue.status.closed then "CLOSED" else "OPEN" end),
      status: $status,
      labels: ($issue.labels | logical_labels),
      record: $record,
      drift: (if $status == "" then "moved" elif $record == null then "unrecorded"
        elif ($record.status | ascii_downcase) != ($status | ascii_downcase) then "moved" else null end)
    }
    + (if $status == "" then {statusId: $issue.status.id} else {} end)'

jira_show_status() {
  local json='' argument answer rest=()
  for argument in "$@"; do
    if [[ "$argument" == --json ]]; then json=yes; else rest+=("$argument"); fi
  done
  [[ -z "$json" ]] || jira_status_unread ''
  [[ ${#rest[@]} -eq 1 ]] || jira_die "usage: jira-cli.sh status <ticket> [--json]"
  jira_one_ticket "${rest[0]}"
  [[ -z "$json" ]] || jira_status_unread "$_ticket"
  jira_need_mapping
  jira_resolve_credentials
  jira_issue "$_ticket" summary,status,labels sf.workflow
  answer="$(printf '%s' "{\"issue\":$JIRA_ISSUE,\"mapping\":$JIRA_MAPPING}" | jq "$JIRA_STATUS_JQ")" || jira_die "the status of $_ticket could not be told"
  if [[ -n "$json" ]]; then
    printf '%s\n' "$answer"
  else
    printf '%s' "$answer" | jq -r '"Issue \(.ticket): \(.title)", "State: \(.state)", "Status: " + (if .statusId then "(not mapped: \(.statusId))" else .status end)'
  fi
}

jira_show_labels() {
  local answer
  jira_one_ticket "$@"
  jira_resolve_credentials
  jira_issue "$_ticket" labels
  answer="$(printf '%s' "$JIRA_ISSUE" | jq -r "$JIRA_LABELS_JQ .labels | logical_labels[]")" || jira_die "the labels of $_ticket could not be told"
  [[ -z "$answer" ]] || printf '%s\n' "$answer"
}

jira_show_complexity() {
  local levels
  jira_one_ticket "$@"
  jira_resolve_credentials
  jira_issue "$_ticket" labels
  levels="$(printf '%s' "$JIRA_ISSUE" | jq -r "$JIRA_LABELS_JQ .labels | levels | join(\", \")")" || jira_die "the complexity of $_ticket could not be told"
  [[ "$levels" != *,* ]] || printf 'Notice: %s carries more than one complexity label (%s): the first one is read.\n' "$_ticket" "$levels" >&2
  levels="${levels%%,*}"
  printf '%s\n' "${levels:-(none)}"
}

# The type decides which guards run, so the property `sf` is never believed alone: it only chooses between the logical types of the Jira type the ticket has.
# A sub-task has one Jira type for every logical one, and is never an Epic.
# shellcheck disable=SC2016
JIRA_TYPE_JQ='
  .issue.issuetype.id as $id | .mapping as $mapping | .declared as $declared
  | (.issue.properties.sf | if type == "object" and (.type | type) == "string" and (.type as $type | $declared | index($type)) then .type else null end) as $own
  | (if $id == $mapping.subtaskType then (if $own != null and ($own | ascii_downcase) != "sf-epic" then $own else "sf-task" end)
     else [$mapping.types[] | select(.id == $id) | .logical] as $same
       # The order of the workflow, then a type that is mapped and not declared: sf-epic is still an Epic there
       | first(($own | select(. != null)), $declared[], $same[] | select(. as $name | $same | index($name))) // null
     end)
  | select(. != null) | {name: ., id: $id}'

jira_show_issue_type() {
  local declared answer
  jira_one_ticket "$@"
  jira_need_mapping
  declared="$(jq -c '[.workflow.issueTypes | arrays | .[] | if type == "object" then .name else . end | strings]' "$JIRA_MANIFEST" 2>/dev/null)" || jira_die "workflow.issueTypes of .saasfoundry.json cannot be read"
  jira_resolve_credentials
  jira_issue "$_ticket" issuetype sf
  answer="$(printf '%s' "{\"issue\":$JIRA_ISSUE,\"mapping\":$JIRA_MAPPING,\"declared\":$declared}" | jq -c "$JIRA_TYPE_JQ")" || jira_die "the type of $_ticket could not be told"
  [[ -n "$answer" ]] || jira_die "$_ticket has a Jira issue type that workflow.jira does not map. Run \`jira-cli.sh describe\` to see the types, then map it"
  printf '%s\n' "$answer"
}

jira_show_parent() {
  local parent
  jira_one_ticket "$@"
  jira_resolve_credentials
  jira_issue "$_ticket" issuetype,parent
  parent="$(printf '%s' "$JIRA_ISSUE" | jq -r '.parent.key // empty')" || jira_die "the parent of $_ticket could not be told"
  if [[ -z "$parent" ]]; then
    # As the GitHub adapter: no parent is exit 1 with nothing on stdout. It is an answer, so it is not said as an error.
    printf '%s has no parent.\n' "$_ticket" >&2
    return 1
  fi
  [[ "$parent" == "$JIRA_KEY-"* ]] || jira_die "the parent of $_ticket is in another project than $JIRA_KEY, which the workflow does not read"
  printf '%s' "$JIRA_ISSUE" | jq -c '{number: .parent.key, title: .parent.title}'
}
