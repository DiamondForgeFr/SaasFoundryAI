# The statuses, the workflow and the Releases feature of a project that was just created (FR-BRD-007, #1581). Sourced by jira-cli.sh after
# lib/provision-create.sh, whose variables it reads.
#
#   jira_provision_build   from the new project to a whole one: every step until the workflow is read back undoes the project when it fails, none after it does
#
# The template of Jira uses statuses of the whole site beside its own. None of them is ever created, renamed or deleted here:
# - one is ours only when its scope says so, with the id of this project: a scope that is missing or unknown counts as the site's;
# - the update of a workflow has to name those it takes out, and Jira would write what it is given. Each is named with the untranslated name, the
#   description and the category the preview gave a moment before, and is read before and after: a difference is the first thing the run says.
# Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

# How long the task of a workflow update may take
JIRA_PROVISION_TASK_SECONDS=120
# What stays in the description once the project is whole
JIRA_PROVISION_DESCRIPTION='Created with SaaSFoundry.'

# The one workflow of the project and its statuses, from a preview. A reference only joins the parts of one answer.
# shellcheck disable=SC2016
JIRA_FLOW_JQ='
  def ours: ((.scope | objects | select(.type == "PROJECT") | .project | objects | .id | tostring) // "") == $project;
  def rules: (.validators // [] | length > 0) or .transitionScreen != null or ([.conditions | .. | objects | .conditions | arrays | .[]] | length > 0);
  if (.workflows | shape("array") | length) == 1 and .workflows[0].scope.type == "PROJECT" then . else error("shape") end
  | (.statuses | shape("array") | map({key: (.statusReference | shape("string")), value: (.id | id)}) | from_entries) as $ids
  | def status_id: $ids[shape("string")] // error("shape");
  [.workflows[0].statuses | shape("array")[] | .statusReference | status_id] as $attached
  | {
      statuses: [.statuses[] | select(.id as $id | $attached | index($id)) | {
        id, own: ours, reference: .statusReference,
        name: (.rawName | shape("string") | if length > 0 then . else error("shape") end),
        description: (.description // "" | shape("string")),
        category: (.statusCategory | if IN("TODO", "IN_PROGRESS", "DONE") then . else error("shape") end)
      }],
      flow: (.workflows[0] | {
        id: (.id | shape("string")),
        version: (.version | shape("object") | {id: (.id | shape("string")), versionNumber: (.versionNumber | shape("number"))}),
        description: (.description // "" | shape("string")),
        typeIds: [.queryContext | shape("array")[] | select((.project | tostring) == $project) | .issueTypes | shape("array")[] | id],
        transitions: [.transitions | shape("array")[] | select(.toStatusReference != null)
          | {type, to: (.toStatusReference | status_id), open: ((.links // [] | length) == 0 and (rules | not))}]
      })
    }'

# Reads the workflow into _state
jira_provision_flow() {
  jira_provision_fact "$JIRA_FLOW_JQ" POST /rest/api/3/workflows/preview "{\"projectId\":\"$_id\",\"issueTypeIds\":$_types}" || return 1
  _state="$JIRA_FACT"
}

# jira_provision_jq <filter> <json>: one value on one line, or returns 1
jira_provision_jq() {
  _value="$(printf '%s' "$2" | jq -c "$1" 2>/dev/null)" && [[ -n "$_value" && "$_value" != *$'\n'* ]]
}

# ── The statuses of the whole site ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

# Those the template uses, as the site gives them, in JIRA_FACT. One that is missing is no answer.
jira_provision_shared() {
  jira_provision_fact "[shape(\"array\")[] | {id: (.id | id), name: (.name | shape(\"string\")), description, statusCategory, scope}] | sort_by(.id) | if length == $_shared_count then . else error(\"shape\") end" \
    GET "/rest/api/3/statuses?$_shared_query"
}

# What to say first when one of them is not as before the update, or cannot be read again. Nothing when no update was sent, or when all are the same.
jira_provision_shared_changed() {
  local _value ids
  [[ -n "${_updated:-}" && "$_shared_count" != 0 ]] || return 0
  ids="${_shared_query//id=/}"
  ids="${ids//&/, }"
  if ! jira_provision_shared; then
    printf 'The statuses of the whole site that the template uses (ids %s) could not be read again: check them in Jira. ' "$ids"
  elif [[ "$JIRA_FACT" != "$_shared_before" ]]; then
    ! jira_provision_jq '. as [$before, $after] | [$before[] | select(. as $one | $after | index([$one]) | not) | .id] | join(", ")' "[$_shared_before,$JIRA_FACT]" || ids="${_value//\"/}"
    printf 'A status of the whole site changed during this run (ids %s). Every project that uses it is concerned: check it in Jira now. ' "$ids"
  fi
}

# ── From the template to the workflow of the manifest ──────────────────────────────────────────────────────────────────────────────────────────────────

# shellcheck disable=SC2016
JIRA_SHARED_JQ='[.statuses[] | select(.own | not) | {id, name, description, category}] | sort_by(.id)'

# The body of the update. A new status takes a random UUID as its reference, one of the workflow the reference of the preview.
# shellcheck disable=SC2016
JIRA_UPDATE_JQ='
  def uuid: "\(.[0:8])-\(.[8:12])-4\(.[13:16])-8\(.[17:20])-\(.[20:32])";
  . as $in
  | [range(0; .made | length) as $i | $in.made[$i] + {reference: ($in.random[$i * 32:($i + 1) * 32] | uuid), description: $in.wanted[$i].description}] as $new
  | .state.statuses as $old
  | def named($name): {id, name: $name, statusCategory: .category, statusReference: .reference, description};
  {
    statuses: ([$new[] | named(.logical)] + [$old[] | named(.name)]),
    workflows: [.state.flow | {
      id, version, description,
      statuses: [$new[] | {statusReference: .reference, properties: {}}],
      transitions: (
        [{id: "1", name: "Create", type: "INITIAL", toStatusReference: $new[0].reference, links: [], properties: {}}]
        + [range(0; $new | length) as $i | {id: (11 + $i | tostring), name: $new[$i].logical, type: "GLOBAL", toStatusReference: $new[$i].reference, links: [], properties: {}}]),
      # The project is empty, and Jira asks where the tickets of each type would go all the same
      statusMappings: [$in.types[] | {issueTypeId: ., projectId: $in.project, statusMigrations: [$old[] | .category as $category
        | {oldStatusReference: .reference, newStatusReference: (first($new[] | select(.category == $category)) // $new[0]).reference}]}]
    }]
  }'

# Whether the workflow read back is the one that was sent. The statuses of the template that belong to the project may still be attached to it.
# shellcheck disable=SC2016
JIRA_BUILT_JQ='
  . as $in | .state.statuses as $there | .state.flow as $flow | [.made[].id] as $new
  | if $flow.id != .before.flow.id then "it is another workflow"
    elif ($new - [$there[].id]) | length > 0 then "a status is missing"
    elif any($there[]; .own | not) then "it holds a status that is not of this project"
    elif ([$there[].id] - $new - [.before.statuses[] | select(.own) | .id]) | length > 0 then "it holds a status nobody asked for"
    elif any(.made[]; . as $one | any($there[]; .id == $one.id and .category != $one.category)) then "a status is in another category"
    elif [$flow.transitions[] | select(.type == "INITIAL") | .to] != [$new[0]] then "it does not start at the first status"
    elif ($new - [$flow.transitions[] | select(.type == "GLOBAL" and .open) | .to]) | length > 0 then "a status cannot be reached from any other"
    elif (.types - $flow.typeIds) | length > 0 then "a type of the project does not use it"
    else "built" end'

jira_provision_statuses() {
  local meta id name known count=0 wanted rows body
  jira_provision_jq '[.statuses[] | select(.own)] | to_entries | {statuses: map({id: .value.id, name: "Template \(.key + 1)", statusCategory: .value.category, description: .value.description})}' "$_state" \
    || jira_provision_fail "The statuses of the template could not be renamed" "jq failed"
  # Two statuses of a project cannot share a name, whatever its case: the ones of the template go out of the way, whatever they are called
  if [[ "$_value" != '{"statuses":[]}' ]]; then
    body="$_value"
    jira_provision_next "Rename the statuses of the template that belong to the project"
    jira_provision_write PUT /rest/api/3/statuses "$body" || jira_provision_fail "The statuses of the template could not be renamed"
  fi

  wanted="$(printf '%s' "$_statuses" | jq length 2>/dev/null)"
  rows="$(printf '%s' "$_statuses" | jq -r ".[] | \"\\(.category) \\(.name | tojson)\", ({scope: {type: \"PROJECT\", project: {id: \"$_id\"}}, statuses: [{name, statusCategory: .category, description}]} | tojson)" 2>/dev/null)" || rows=''
  known=" $(printf '%s' "$_state" | jq -r '[.statuses[].id] | join(" ")' 2>/dev/null) "
  # One call for each: the answer to several gives them in an order nobody promised, under names Jira may translate
  while IFS= read -r meta && IFS= read -r body; do
    name="${meta#* }"
    jira_provision_next "Create the status $name"
    jira_provision_write POST /rest/api/3/statuses "$body" || jira_provision_fail "The status $name could not be created"
    id="$(printf '%s' "$JIRA_BODY" | jq -rs --arg project "$_id" "$JIRA_FACT_JQ"'
      if length == 1 and (.[0] | type == "array" and length == 1) then .[0][0] else error("shape") end
      | if .scope == null or (.scope.type == "PROJECT" and (.scope.project.id | tostring) == $project) then .id | id else error("scope") end' 2>/dev/null)" || id=''
    [[ -n "$id" && "$known" != *" $id "* ]] || jira_provision_fail "The status $name could not be created" "Jira did not give the id of a new status of this project"
    known+="$id "
    _made+="${_made:+,}{\"logical\":$name,\"id\":\"$id\",\"category\":\"${meta%% *}\"}"
    count=$((count + 1))
    jira_provision_now left "Project $_key was created, and it is not finished. Nothing was removed. Look at it in Jira."
  done < <(printf '%s\n' "$rows")
  [[ "$count" -gt 0 && "$count" == "$wanted" ]] || jira_provision_fail "The statuses could not be created" "jq failed"
}

# Prepares _body right before every try. A try that Jira refused because somebody else was changing statuses is the moment one of the site may have changed,
# and an older body would write its former name back: everything is read and compared again, and a difference ends the run.
jira_provision_update_body() {
  local random ids
  # The references and the names of the statuses just renamed come from this answer
  jira_provision_flow || return 1
  JIRA_CAUSE="it is not as it was a moment ago: somebody changed a status of the site, or the project"
  jira_provision_jq "[.[] | {flow: .flow.id, shared: ($JIRA_SHARED_JQ)}] | .[0] == .[1]" "[$before,$_state]" && [[ "$_value" == true ]] || return 1
  if [[ "$_shared_count" != 0 ]]; then
    jira_provision_shared || return 1
    JIRA_CAUSE="somebody changed a status of the site a moment ago"
    [[ "$JIRA_FACT" == "$_shared_before" ]] || return 1
  fi
  JIRA_CAUSE="the change could not be prepared (jq failed)"
  random="$(od -An -N 256 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
  # A repeat in a regular expression stops at 255 on macOS
  [[ "${#random}" == 512 && "$random" != *[!0-9a-f]* ]] && jira_provision_jq "$JIRA_UPDATE_JQ" \
    "{\"state\":$_state,\"made\":[$_made],\"wanted\":$_statuses,\"types\":$_types,\"project\":\"$_id\",\"random\":\"$random\"}" \
    || return 1
  _body="$_value"
  # From here on the statuses of the site are compared, whatever comes back, and a run that ends before that says so
  _updated=yes
  [[ "$_shared_count" != 0 ]] || return 0
  ids="${_shared_query//id=/}"
  _unchecked="The statuses of the whole site that the template uses (ids ${ids//&/, }) were not compared after the change of the workflow: check them in Jira."
  jira_provision_now left "$_note"
}

jira_provision_update() {
  local before="$_state" task waited=0 from
  jira_provision_next "Put the statuses in the workflow"
  jira_provision_write POST /rest/api/3/workflows/update '' jira_provision_update_body || jira_provision_fail "The workflow could not be changed"
  task="$(printf '%s' "$JIRA_BODY" | jq -rs 'if length == 1 and (.[0] | type == "object") then .[0].taskId | if . == null then "none" else tostring end else error("shape") end' 2>/dev/null)" || task=''
  [[ "$task" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || jira_provision_fail "The workflow could not be changed" "Jira gave an answer that cannot be read"
  [[ "$task" != none ]] || return 0
  # A change that has tickets to move, even none, is a task: the workflow is the old one until it ends
  from=$SECONDS
  while :; do
    [[ -z "$JIRA_STOPPED" ]] || jira_provision_fail "The workflow could not be changed" interrupted
    if jira_provision_fact '.status | shape("string")' GET "/rest/api/3/task/$task"; then
      case "$JIRA_FACT" in
        '"COMPLETE"') return 0 ;;
        '"ENQUEUED"' | '"RUNNING"') JIRA_CAUSE="Jira did not finish the change in $JIRA_PROVISION_TASK_SECONDS seconds" ;;
        *) jira_provision_fail "The workflow could not be changed" "Jira started the change and did not finish it" ;;
      esac
    fi
    [[ "$waited" -lt "$JIRA_PROVISION_TASK_SECONDS" && $((SECONDS - from)) -lt "$JIRA_PROVISION_TASK_SECONDS" ]] || jira_provision_fail "The workflow could not be changed"
    sleep "$JIRA_PROVISION_WAIT"
    waited=$((waited + JIRA_PROVISION_WAIT))
  done
}

# The statuses of the template that belong to the project, and no other: they stay attached to the new workflow until they are deleted
jira_provision_leftovers() {
  local id ids
  ids="$(printf '%s' "$1" | jq -r '.statuses[] | select(.own) | .id' 2>/dev/null)" || ids=''
  [[ -n "$ids" ]] || return 0
  jira_provision_step "Delete the statuses of the template that belong to the project"
  while IFS= read -r id; do
    jira_provision_write DELETE "/rest/api/3/statuses?id=$id" || _left_cause="$JIRA_CAUSE"
  done < <(printf '%s\n' "$ids")
}

# Judged on the workflow read back, not on the answers: Jira can accept a write and change nothing
jira_provision_leftovers_gone() {
  # shellcheck disable=SC2016
  ! jira_provision_jq '[.made[].id] as $new | [.state.statuses[].id] - $new | length' "{\"state\":$_state,\"made\":[$_made]}" || [[ "$_value" != 0 ]] || return 0
  jira_provision_warn template-statuses "Statuses of the template are still in the workflow, most likely as Template 1 and Template 2 (${_left_cause:-Jira accepted to delete them and did not})" \
    "In Jira, open the project, then Space settings, Board, Columns and statuses, and delete them."
}

# Before every try: only the mark of this run is written over, never the words of a person
jira_provision_mark_there() {
  jira_provision_fact ".description == \"$_mark\"" GET "/rest/api/3/project/$_id" || return 1
  JIRA_CAUSE="somebody changed it, and it was left as it is"
  [[ "$JIRA_FACT" == true ]]
}

jira_provision_description() {
  local cause=''
  if ! jira_provision_write PUT "/rest/api/3/project/$_id" "{\"description\":\"$JIRA_PROVISION_DESCRIPTION\"}" jira_provision_mark_there; then
    cause="$JIRA_CAUSE"
  elif ! jira_provision_fact ".description == \"$JIRA_PROVISION_DESCRIPTION\"" GET "/rest/api/3/project/$_id"; then
    cause="$JIRA_CAUSE"
  elif [[ "$JIRA_FACT" != true ]]; then
    cause="Jira accepted the change and did not make it"
  fi
  [[ -z "$cause" ]] || jira_provision_warn description "The description was not written ($cause)" "In Jira, open the project, then Space settings, Details, and change it if it still says that the project is being set up."
}

# ── Once the workflow is in place ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

jira_provision_then() {
  [[ -z "$JIRA_STOPPED" ]] || jira_die interrupted
  jira_provision_step "$1"
}

jira_provision_releases() {
  local cause='' at="/rest/api/3/project/$_id/features"
  local state='[.features | shape("array")[] | select(.feature == "'"$JIRA_RELEASES_FEATURE"'") | .state][0] // "absent" | shape("string")'
  if ! jira_provision_fact "$state" GET "$at"; then
    cause="$JIRA_CAUSE"
  elif [[ "$JIRA_FACT" == '"absent"' ]]; then
    cause="Jira does not list this feature"
  elif [[ "$JIRA_FACT" != '"ENABLED"' ]]; then
    if ! jira_provision_write PUT "$at/$JIRA_RELEASES_FEATURE" '{"state":"ENABLED"}'; then
      cause="$JIRA_CAUSE"
    elif ! jira_provision_fact "$state" GET "$at" || [[ "$JIRA_FACT" != '"ENABLED"' ]]; then
      cause="${JIRA_CAUSE:-Jira still says that it is off}"
    fi
  fi
  [[ -z "$cause" ]] || jira_provision_warn releases "The Releases feature is not on ($cause)" "In Jira, open the project, then Space settings, Features, and turn on Releases: without it a ticket takes no milestone."
}

# Atlassian has no public call that writes the columns of a board: they are read, and what is left to do is said
jira_provision_board() {
  local board columns names detail='' _value
  names="$(printf '%s' "$_statuses" | jq -r 'to_entries | map("\(.key + 1). \(.value.name)") | join(", ")' 2>/dev/null)"
  if ! jira_provision_fact '.values | shape("array") | if length == 0 then 0 else .[0].id | shape("number") end' GET "/rest/agile/1.0/board?projectKeyOrId=$_id"; then
    detail="The board could not be read ($JIRA_CAUSE)"
  elif board="$JIRA_FACT" && [[ ! "$board" =~ ^[1-9][0-9]*$ ]]; then
    detail="Jira gave no board for the project"
  elif ! jira_provision_fact '[.columnConfig.columns | shape("array")[] | [.statuses | shape("array")[] | .id | id]]' GET "/rest/agile/1.0/board/$board/configuration"; then
    detail="The board could not be read ($JIRA_CAUSE)"
  else
    columns="$JIRA_FACT"
    # shellcheck disable=SC2016
    jira_provision_jq '.columns as $columns | [.made[].id as $id | [$columns | to_entries[] | select(.value | index($id)) | .key][0]] | all(.[]; . != null) and . == sort' "{\"made\":[$_made],\"columns\":$columns}" \
      && [[ "$_value" == true ]] || detail="The board does not show the workflow yet"
  fi
  [[ -z "$detail" ]] || jira_provision_warn board-columns "$detail" \
    "In Jira, open the project, then Space settings, Board, Columns and statuses. Make these columns, in this order, each with the status of the same name, then save: $names."
}

# ── The whole of it ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

jira_provision_build() {
  local _types _state='' _value='' _updated='' _shared_query='' _shared_count=0 _shared_before='' _left_cause='' before count
  jira_provision_next "Read the project again"
  jira_provision_fact "{is: ($(jira_provision_ours_jq)), types: [.issueTypes | shape(\"array\")[] | .id | id]}" GET "/rest/api/3/project/$_id" || jira_provision_fail "The new project could not be read"
  [[ "$JIRA_FACT" == '{"is":"ours",'* ]] || jira_provision_fail "The new project is not as it was sent" "Jira did not keep its key, its kind or the text of its description"
  _types="${JIRA_FACT#*\"types\":}"
  _types="${_types%\}}"
  [[ "$_types" == '["'* ]] || jira_provision_fail "The new project could not be read" "Jira gave no type for it"

  jira_provision_flow || jira_provision_fail "The workflow of the project could not be read" "$JIRA_CAUSE. It takes one workflow, of the project alone"
  before="$_state"
  jira_provision_jq "[($_types - .flow.typeIds | length), (.statuses | length)]" "$_state" && [[ "$_value" == '[0,'[1-9]* ]] \
    || jira_provision_fail "The workflow of the project is not one this version knows" "its types do not all use it"
  jira_provision_jq "$JIRA_SHARED_JQ"' | "\(length) \(map("id=" + .id) | join("&"))"' "$_state" || jira_provision_fail "The statuses of the template could not be told apart" "jq failed"
  _value="${_value//\"/}"
  _shared_count="${_value%% *}" _shared_query="${_value#* }"
  if [[ "$_shared_count" != 0 ]]; then
    jira_provision_shared || jira_provision_fail "The statuses of the site that the template uses could not be read"
    _shared_before="$JIRA_FACT"
  fi

  jira_provision_statuses
  jira_provision_update
  jira_provision_leftovers "$before"

  jira_provision_step "Read the workflow back"
  jira_provision_flow || jira_provision_fail "The workflow could not be read back"
  jira_provision_jq "$JIRA_BUILT_JQ" "{\"before\":$before,\"state\":$_state,\"made\":[$_made],\"types\":$_types}" || _value='"it could not be judged (jq failed)"'
  [[ "$_value" == '"built"' ]] || jira_provision_fail "The workflow is not the one that was sent" "${_value//\"/}"
  [[ -z "$(jira_provision_shared_changed)" ]] || jira_provision_fail "The setup stops here" "the statuses of the site do not read as before"
  _unchecked=''
  [[ -z "$JIRA_STOPPED" ]] || jira_provision_fail "The project could not be set up" interrupted

  # The workflow is in place: nothing is removed any more, whatever happens
  _building=''
  jira_provision_now left "Project $_key is there with its statuses and its workflow. Nothing was removed. Releases, its description and its board may be left to do in Jira."
  jira_provision_leftovers_gone
  jira_provision_then "Turn on Releases"
  jira_provision_releases
  jira_provision_then "Take the mark out of the description"
  jira_provision_description
  jira_provision_then "Read the board"
  jira_provision_board
  [[ -z "$JIRA_STOPPED" ]] || jira_die interrupted

  printf '%s' "$_said" >&2
  if [[ -n "$_json" ]]; then
    printf '%s\n' "$(jira_provision_report created)"
  else
    count="$(printf '[%s]' "$_made" | jq -r 'length' 2>/dev/null)"
    printf '✓ Project %s, "%s", was created, with its %s statuses and its workflow.\n' "$_key" "$_name" "$count"
    printf '  Jira can take a minute to put Fix versions on the create screens, and jira-cli.sh verify warns until then.\n'
    printf '  A new project may be open to everybody on the site: check Space settings, Access.\n'
    printf '  Next: sf workflow use <template> --project-key %s\n' "$_key"
  fi 2>/dev/null || printf 'Notice: nobody reads stdout. Project %s was created.\n' "$_key" >&2
}
