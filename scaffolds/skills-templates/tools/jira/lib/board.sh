# The reads of one Jira issue (FR-BRD-004, #1578). Sourced by jira-cli.sh after lib/project.sh.
#
#   jira_project_needed                                ends the script when the manifest names no Jira project; sets JIRA_KEY to its key
#   jira_ticket_key <key>                              ends the script unless it is a ticket of the declared project; sets JIRA_KEY to the project key
#   jira_issue <key> <fields> <properties> <filter> [transitions]
#                                                      the one way to read a ticket, in one call; sets JIRA_ANSWER to the text the filter makes of it
#   jira_show_status, jira_show_labels, jira_show_complexity, jira_show_issue_type, jira_show_parent      the commands
#
# The output is the one of github-projects-cli.sh, which the guards of workflow-cli.sh read. The differences are listed in board-adapters.output.spec.ts.
# A read that failed, or came back without a field, ends with exit 1 and no answer: never an empty list, never "none".
# Titles and labels stay on stdin: none is an argument, and their control characters are removed. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

JIRA_KEY='' JIRA_ANSWER=''
# The exit code for a ticket of another project. The commands of lib/tickets.sh set it to 2: they refuse what they are asked
JIRA_LEFT_CODE=1

jira_project_needed() {
  [[ -z "$JIRA_KEY" ]] || return 0
  command -v jq >/dev/null 2>&1 || jira_die "jq is required"
  jira_manifest_readable
  JIRA_KEY="$(jira_declared_key)"
  [[ -n "$JIRA_KEY" ]] || jira_die 'workflow.ticketKey of .saasfoundry.json holds no Jira project key. Run `sf workflow set-ticket-key <KEY>`.' 2
}

jira_ticket_key() {
  jira_project_needed
  # A range such as [0-9] follows the locale in some C libraries. What was given is not repeated: it may be the address of a ticket.
  local LC_ALL=C
  [[ "$1" =~ ^$JIRA_KEY-[1-9][0-9]*$ ]] || jira_die "that is not a ticket of project $JIRA_KEY: write $JIRA_KEY-<number>" "$JIRA_LEFT_CODE"
}

# What is kept of each field, and the shape it must have. A field with no line here cannot be asked for.
# Jira leaves `parent` out when there is none, on a sub-task too: it is the one field whose absence is an answer. failFast covers one that failed to load.
# shellcheck disable=SC2016
JIRA_ISSUE_JQ='
  # One line, without what adf_clean of lib/adf.jq removes: controls, marks that change the order a text is shown in, and what nobody sees
  def text: shape("string") | explode
    | map(select(. >= 32 and (. < 127 or . > 159) and . != 1564 and . != 65279 and (. < 917504 or . > 917631)
        and (. < 8203 or . == 8204 or . == 8205 or (. > 8207 and . < 8234) or (. > 8238 and . < 8294) or . > 8297)))
    | implode;
  def ticket: if type == "string" and test("\\A[A-Z][A-Z0-9_]+-[1-9][0-9]*\\z") then . else error("shape") end;
  # Jira refuses a label with a space, so a level is stored without it, and it keeps the case a label was typed in, where GitHub has one spelling for each.
  # The labels the workflow reads are given as it writes them; every other one is as stored.
  def logical_label: ascii_downcase as $low
    | if $low | IN("complexity:bug", "complexity:low", "complexity:medium", "complexity:complex") then $low | sub(":"; ": ")
      elif $low | IN("srs:drafting", "srs:update", "srs:new", "srs:reviewed", "nature:internal", "nature:user-facing", "nature:bundled-pr", "ui", "internal") then $low
      else . end;
  # A ticket inside a list. It is finished in the Done category only: one whose category cannot be read is open.
  def child: {id: (.id | id), key: (.key | ticket), title: (.fields.summary | text), status: (.fields.status.id | id),
    open: ([.fields.status.statusCategory | objects | .key] != ["done"])};
  # A version of the project, on a ticket or in a list. One whose name nobody can see is told by its id
  def fix_version: (.id | id) as $id | {id: $id,
    name: (.name | text | if test("\\A[\\s\\x{ad}\\x{200c}\\x{200d}\\x{2060}]*\\z") then "version \($id)" else . end),
    archived: (.archived | shape("boolean")), released: (.released | shape("boolean")),
    due: (.releaseDate | if . == null or (shape("string") | test("\\A[0-9]{4}-[0-9]{2}-[0-9]{2}\\z")) then . else error("shape") end)};
  def is_level: IN("complexity: bug", "complexity: low", "complexity: medium", "complexity: complex");
  def issue_field($name):
    if $name == "parent" then .parent | if . == null then null else {key: (.key | ticket), title: (.fields.summary | text)} end
    elif has($name) | not then error("missing")
    elif $name == "summary" then .summary | text
    # Compared with itself, never read as a date
    elif $name == "updated" then .updated | shape("string") | if test("\\A[0-9T:.+Z-]{16,40}\\z") then . else error("shape") end
    elif $name == "status" then .status | {id: (.id | id), state: (if (.statusCategory.key | shape("string")) == "done" then "CLOSED" else "OPEN" end)}
    elif $name == "labels" then reduce (.labels | shape("array")[] | text | logical_label | select(length > 0)) as $label ([]; if index($label) then . else . + [$label] end)
    elif $name == "issuetype" then .issuetype.id | id
    # An ADF document, null for none: lib/text.sh makes Markdown of it
    elif $name == "description" then .description | if . == null then . else shape("object") end
    # Empty with none, and never left out (seen on a real site)
    elif $name == "fixVersions" then [.fixVersions | shape("array")[] | fix_version]
    elif $name == "subtasks" then [.subtasks | shape("array")[] | child]
    else error("unknown field") end;
  # What a transition asks for: no field when it has no screen, nothing said when the screen came without its fields
  def transition: {
    id: (.id | id), to: (.to.id | id), available: (.isAvailable != false),
    asks: (if .hasScreen == false then [] elif .fields == null then null
      else [.fields | shape("object") | to_entries[] | select((.value.required | shape("boolean")) and .value.hasDefaultValue != true)
        | .key | if test("\\A[A-Za-z0-9_.-]{1,64}\\z") then . else "a field" end] end)};
  def issue($key; $project; $names):
    (.fields | shape("object")) as $fields
    # The old key of a ticket moved to another project answers with the ticket under its new one
    | if ($fields.project.key | shape("string")) != $project then {other: "project"}
      elif (.key | shape("string")) != $key then {other: "ticket"}
      else {key: $key, id, properties: (if .properties == null then {} else .properties | shape("object") end)}
        + ([$names | split(",")[] as $name | {($name): ($fields | issue_field($name))}] | add)
        + {projectType: $fields.project.projectTypeKey}
        # A label is removed in the spelling Jira stores, which `labels` does not give
        + (if $fields | has("labels") then {storedLabels: [$fields.labels[] | {stored: ., label: (text | logical_label)}]} else {} end)
      end;'

# The filter runs in the same pass as the checks and gives one text, which may be empty: an answer. The `=` in front of it tells that from a jq that gave nothing.
jira_issue() {
  jira_ticket_key "$1"
  local note="$JIRA_DIE_NOTE" expand='' transitions='{}'
  if [[ -n "${5:-}" ]]; then
    expand='&expand=transitions,transitions.fields'
    transitions='{transitions: [.transitions | shape("array")[] | transition]}'
  fi
  # A caller that has something graver to say, a move just sent for example, keeps its own words
  [[ -n "$note" ]] || JIRA_DIE_NOTE="$1 was not read. This is a failure, not an empty answer."
  # Without failFast, Jira answers 200 without the value of a field that failed to load. Asked for `parent` alone, it leaves out the whole `fields` of a ticket
  # that has none: `project`, which every ticket has, is always asked for with it, so an answer without `fields` is a broken one
  jira_fact "$JIRA_ISSUE_JQ . as \$raw | issue(\"$1\"; \"$JIRA_KEY\"; \"$2\") | if .other then \"other \" + .other else \"=\" + (. + (\$raw | $transitions) | $4 | shape(\"string\")) end" \
    GET "/rest/api/3/issue/$1?fields=${2:+$2,}project${3:+&properties=$3}$expand&failFast=true"
  if [[ "$JIRA_STATUS" == 404 ]]; then
    # Jira can answer a bad token with 404
    jira_call GET /rest/api/3/myself
    JIRA_DIE_NOTE="$note"
    JIRA_DIE_JSON="${JIRA_DIE_JSON/unreadable/not-found}"
    jira_die "$1 was not found: it does not exist, or the account cannot see it"
  fi
  [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
  JIRA_ANSWER="$(printf '%s' "$JIRA_FACT" | jq -r '.data // empty')" || JIRA_ANSWER=''
  case "$JIRA_ANSWER" in
    =*) JIRA_ANSWER="${JIRA_ANSWER#=}" ;;
    "other project") jira_die "$1 is not in project $JIRA_KEY any more: Jira answered with the ticket it became" "$JIRA_LEFT_CODE" ;;
    "other ticket") jira_die "Jira answered with another ticket than $1" ;;
    *) jira_die "Jira did not give $1 whole: a field is missing, or has another shape" ;;
  esac
  JIRA_DIE_NOTE="$note"
}

# The one ticket of a command that takes nothing else. Sets _ticket.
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
# Every refusal of the adapter prints it. A signal and a missing file of lib/ do not: the caller then has no object, and reads that as a failure.
jira_status_unread() {
  JIRA_DIE_JSON="{\"ticket\":\"$1\",\"title\":\"\",\"state\":\"\",\"status\":\"\",\"labels\":[],\"record\":null,\"drift\":\"unread\",\"error\":\"unreadable\"}"
}

# `drift` compares the status Jira holds with the last move the workflow recorded. A record of another shape is none, and so is one whose status the workflow
# does not have: anyone who can edit the ticket can write there, and that text would reach whoever reads the messages.
# shellcheck disable=SC2016
JIRA_DRIFT_JQ='
  def record:
    if type == "object" and (.status | type == "string" and (ascii_downcase | IN($mapping.statuses[].logical | ascii_downcase)))
      and (.at | type == "string" and test("\\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z\\z"))
      and (.by | type == "string" and test("\\A[a-z][a-z0-9-]{0,31}\\z"))
    # Why it was closed, for a move to Done made by a closing (jira_close of lib/move.sh). Any other move writes a whole new record, without it
    then {status, at, by} + (if .reason | IN("completed", "not_planned", "duplicate") then {reason} else {} end) else null end;
  # The reason of a closed ticket, null for an open one. The record speaks for the status Jira holds only while both name the same one
  def closed_as($state; $status; $record):
    if $state != "CLOSED" then null
    elif $record.reason != null and ($record.status | ascii_downcase) == ($status | ascii_downcase) then $record.reason
    else "completed" end;
  # The status of the workflow an id stands for, "" for none
  def logical_status($id): first($mapping.statuses[] | select(.id == $id) | .logical) // "";
  def drift($status; $record):
    if $status == "" then "moved" elif $record == null then "unrecorded"
    elif ($record.status | ascii_downcase) != ($status | ascii_downcase) then "moved" else null end;'

# shellcheck disable=SC2016
JIRA_STATUS_JQ="$JIRA_DRIFT_JQ"'
  logical_status(.status.id) as $status
  | (.properties["sf.workflow"] | record) as $record
  | {
      ticket: .key,
      title: .summary,
      state: .status.state,
      status: $status,
      labels,
      record: $record,
      drift: drift($status; $record)
    }
    + (if $status == "" then {statusId: .status.id} else {} end)'

# For a reader: the id of a status that is not mapped, or nothing, on the first line, then what goes to stdout.
JIRA_STATUS_TEXT_JQ='"\(.statusId // "")\nIssue \(.ticket): \(.title)\nState: \(.state)\nStatus: \(.status)"'

jira_show_status() {
  local json='' argument unmapped rest=()
  for argument in "$@"; do
    if [[ "$argument" == --json ]]; then json=yes; else rest+=("$argument"); fi
  done
  [[ -z "$json" ]] || jira_status_unread ''
  [[ ${#rest[@]} -eq 1 ]] || jira_die "usage: jira-cli.sh status <ticket> [--json]"
  jira_one_ticket "${rest[0]}"
  [[ -z "$json" ]] || jira_status_unread "$_ticket"
  jira_need_mapping
  jira_resolve_credentials
  jira_issue "$_ticket" summary,status,labels sf.workflow "$JIRA_MAPPING as \$mapping | $JIRA_STATUS_JQ | $([[ -n "$json" ]] && printf tojson || printf '%s' "$JIRA_STATUS_TEXT_JQ")"
  if [[ -z "$json" ]]; then
    unmapped="${JIRA_ANSWER%%$'\n'*}"
    JIRA_ANSWER="${JIRA_ANSWER#*$'\n'}"
    # Not on stdout: what follows `Status:` there is a status of the workflow, or nothing
    [[ -z "$unmapped" ]] || printf 'Notice: Jira holds a status the workflow does not map (%s).\n' "$unmapped" >&2
  fi
  printf '%s\n' "$JIRA_ANSWER"
}

jira_show_labels() {
  jira_one_ticket "$@"
  jira_resolve_credentials
  jira_issue "$_ticket" labels '' '.labels | join("\n")'
  [[ -z "$JIRA_ANSWER" ]] || printf '%s\n' "$JIRA_ANSWER"
}

jira_show_complexity() {
  jira_one_ticket "$@"
  jira_resolve_credentials
  jira_issue "$_ticket" labels '' '[.labels[] | select(startswith("complexity: ")) | ltrimstr("complexity: ")] | join(", ")'
  [[ "$JIRA_ANSWER" != *,* ]] || printf 'Notice: %s carries more than one complexity label (%s): the first one is read.\n' "$_ticket" "$JIRA_ANSWER" >&2
  JIRA_ANSWER="${JIRA_ANSWER%%,*}"
  printf '%s\n' "${JIRA_ANSWER:-(none)}"
}

# The type decides which guards run, so the property `sf` is never believed alone: it only chooses between the logical types of the Jira type the ticket has.
# A sub-task has one Jira type for every logical one, and is never an Epic, nor a spike, which `decide` closes with no review. The mapping holds one spelling of each name, and gives sf-epic and sf-spike an id
# of their own, so no property and no order of the workflow can hide them.
# shellcheck disable=SC2016
JIRA_TYPE_JQ='
  .issuetype as $id
  | (.properties.sf | if type == "object" and (.type | type) == "string" then .type | ascii_downcase else null end) as $wanted
  | ([$declared[] | select(ascii_downcase == $wanted)][0]) as $own
  | (if $id == $mapping.subtaskType then (if $own != null and ($wanted | IN("sf-epic", "sf-spike") | not) then $own else "sf-task" end)
     else [$mapping.types[] | select(.id == $id) | .logical] as $same
       # The order of the workflow, then a type that is mapped and not declared: sf-epic is still an Epic there
       | first(($own | select(. != null)), $declared[], $same[] | select(. as $name | $same | index($name))) // null
     end)
  | if . == null then "" else {name: ., id: $id} | tojson end'

# Sets JIRA_DECLARED to the types of the workflow, as JSON, in their order: what JIRA_TYPE_JQ reads as $declared
jira_declared_types() {
  JIRA_DECLARED="$(jq -c '[.workflow.issueTypes | arrays | .[] | if type == "object" then .name else . end | strings]' "$JIRA_MANIFEST" 2>/dev/null)"
  [[ "$JIRA_DECLARED" == "["*"]" ]] || jira_die "workflow.issueTypes of .saasfoundry.json cannot be read"
}

jira_show_issue_type() {
  jira_one_ticket "$@"
  jira_need_mapping
  jira_declared_types
  jira_resolve_credentials
  jira_issue "$_ticket" issuetype sf "$JIRA_MAPPING as \$mapping | $JIRA_DECLARED as \$declared | $JIRA_TYPE_JQ"
  [[ -n "$JIRA_ANSWER" ]] || jira_die "$_ticket has a Jira issue type that workflow.jira does not map. Run \`jira-cli.sh describe\` to see the types, then map it" 2
  printf '%s\n' "$JIRA_ANSWER"
}

jira_show_parent() {
  jira_one_ticket "$@"
  jira_resolve_credentials
  jira_issue "$_ticket" parent '' ".parent | if . == null then \"\" elif .key | startswith(\"$JIRA_KEY-\") then {number: .key, title} | tojson else \"elsewhere\" end"
  case "$JIRA_ANSWER" in
    '')
      # As the GitHub adapter: no parent is exit 1 with nothing on stdout. It is an answer, so it is not said as an error.
      printf '%s has no parent.\n' "$_ticket" >&2
      return 1
      ;;
    elsewhere) jira_die "the parent of $_ticket is in another project than $JIRA_KEY, which the workflow does not read" ;;
  esac
  printf '%s\n' "$JIRA_ANSWER"
}
