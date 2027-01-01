# The reads of several Jira issues (FR-BRD-004, #1578). Sourced by jira-cli.sh after lib/board.sh.
#
#   jira_search <jql> <fields> <ids> <filter> [properties]
#                                               every page of one search; sets JIRA_FOUND to an array with one array per page, each issue cut by the filter
#   jira_show_children                          `list-incomplete-children` and `list-children`
#   jira_read_alone                             issues read one by one, for a search Jira refuses
#   jira_list                                   `list`
#
# A parent is closed when it has no open child, so an empty list is an answer only when every page of every search was read whole. Anything else ends with
# exit 1 and nothing on stdout. The JQL holds a checked key and digits, never a text. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

JIRA_FOUND=''
JIRA_MAX_PAGES=50

# The last page says so and gives no token, and it may be empty. `warnings` is how Jira says that it cut the result: it is absent when all is well.
# shellcheck disable=SC2016
JIRA_PAGE_JQ="$JIRA_ISSUE_JQ"'
  def page(cut):
    if .warnings != null and .warnings != [] then error("warnings") else . end
    | (.isLast | shape("boolean")) as $last
    | (.nextPageToken | if . == null or (shape("string") | length > 0) then . else error("shape") end) as $next
    | if $last == ($next != null) then error("shape") else . end
    | {next: $next, issues: [.issues | shape("array")[] | cut]};'

# The JQL is given as it stands inside a JSON string. The ids, 50 at most, are the issues whose current state Jira must read: its index alone is late.
# A caller that can do without the ids sets _refusable: a 400 then returns 1 instead of ending the script. One that says when its answer is not whole sets
# _partial: a search with too many pages then stops there, with _cut set.
jira_search() {
  local lines next=null seen=$'\n' pages=0
  JIRA_FOUND=''
  while :; do
    if [[ "$pages" -ge "$JIRA_MAX_PAGES" ]]; then
      [[ -n "${_partial:-}" ]] || jira_die "the search has more than $JIRA_MAX_PAGES pages"
      _cut=yes
      break
    fi
    pages=$((pages + 1))
    jira_fact "$JIRA_PAGE_JQ page($4)" POST /rest/api/3/search/jql \
      "{\"jql\":\"$1\",\"fields\":[$2],\"maxResults\":100${3:+,\"reconcileIssues\":[$3]}${5:+,\"properties\":[$5]}$([[ "$next" == null ]] || printf ',"nextPageToken":%s' "$next")}"
    [[ "$JIRA_STATUS" != 400 || -z "${_refusable:-}" ]] || return 1
    [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
    lines="$(printf '%s' "$JIRA_FACT" | jq -r '.data | objects | (.next | tojson), (.issues | tojson)')" || lines=''
    [[ "$lines" == *$'\n['*']' ]] || jira_die "Jira did not give page $pages of the search whole: it warns that the result is cut, or the page has another shape"
    JIRA_FOUND+=",${lines#*$'\n'}"
    next="${lines%%$'\n'*}"
    [[ "$next" != null ]] || break
    [[ "$seen" != *$'\n'"$next"$'\n'* ]] || jira_die "Jira gave the same page of the search twice"
    seen+="$next"$'\n'
  done
  JIRA_FOUND="[${JIRA_FOUND#,}]"
}

# shellcheck disable=SC2016
JIRA_ROWS_JQ='
  def logical($mapping): .status as $id | first($mapping.statuses[] | select(.id == $id) | .logical) // null;
  def by_number: sort_by(.key | split("-") | [.[0], (.[1] | tonumber)]);'

# The ids to read again, 50 on a line, without the ones read alone. The last line tells no id from a jq that gave nothing.
JIRA_BATCHES_JQ='([.issue.subtasks[].id, .found[][]] | unique) - [.alone[].id] | (range(0; length; 50) as $from | .[$from:$from + 50] | join(",")), "end"'

# Every child listed must have been read again. `every` keeps the finished ones. A sub-task the second read does not give back, not in the index yet or hidden from the account, keeps what its
# parent says of it, which is read without the index.
# A child is left out when it is finished, or when it is now under another parent, told by its id: a key changes with the project. One with no parent stays.
# shellcheck disable=SC2016
JIRA_CHILDREN_JQ="$JIRA_ROWS_JQ"'
  . as $all
  | [.issue.subtasks[].id] as $own
  # One read alone is a child when it says so itself: the search may not know it
  | ($own + [.found[][]] + [.alone[] | select(.parent == $all.issue.id) | .id] | unique) as $ids
  | ([.read[][]] + [.alone[] | select(.id as $id | $ids | index($id))]) as $read
  | if any($read[]; .id as $id | $ids | index($id) | not) then error("not asked for") else . end
  | [$ids[] as $id
      | [$read[] | select(.id == $id)]
      | if length > 0 then first(.[] | select(.open)) // .[0] else first($all.issue.subtasks[] | select(.id == $id)) // error("not read") end
      | select((.open or $all.every) and (.parent == null or .parent == $all.issue.id or ($own | index($id)) != null))]
  | by_number
  | map({number: .key} + if $all.every then {} else {title, status: logical($all.mapping)} end)'

# A child read again, with the id of its parent
JIRA_CHILD_JQ='child + {parent: (.fields.parent | if . == null then null else .id | id end)}'

# jira_read_alone <ids> <fields> <filter> [properties]: adds what the filter makes of each of these issues to `alone`, read by itself. One that is not there any
# more has nothing to hold: a notice names it, since Jira answers the same for a ticket the account may not see.
jira_read_alone() {
  local id key child newline=$'\n'
  while IFS= read -r id; do
    jira_fact "$JIRA_ISSUE_JQ $3" GET "/rest/api/3/issue/$id?fields=$2${4:+&properties=$4}&failFast=true"
    if [[ "$JIRA_STATUS" == 404 ]]; then
      # Jira can answer a bad token with 404. One answer is enough for them all.
      [[ -n "$_token_checked" ]] || jira_call GET /rest/api/3/myself
      _token_checked=yes
      key="the ticket with the id $id, which the search of Jira still lists,"
      if [[ "$_recent_keys" == *" $id:"* ]]; then
        key="${_recent_keys#* "$id":}"
        key="${key%% *}, which this clone just created or put in a release,"
      fi
      printf 'Notice: %s is not found: it was deleted, or your account cannot see it. It is not counted.\n' "$key" >&2
      continue
    fi
    [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
    [[ "$JIRA_FACT" == *'"data":'* ]] || jira_die "Jira did not give the ticket with the id $id whole"
    child="$(printf '%s' "$JIRA_FACT" | jq -c .data 2>/dev/null)" && [[ "$child" == "{"*"}" ]] || jira_die "the ticket with the id $id could not be read (jq failed)"
    alone+=",$child"
  done < <(printf '%s\n' "${1//,/$newline}")
}

# `list-incomplete-children`, and `list-children`, which gives the number of every child, a finished one too
jira_show_children() {
  local parent issue found='' alone='' batches ids read='' facts every=false _recent _recent_ids _recent_keys _recent_why _refusable _token_checked=''
  [[ "$COMMAND" != list-children ]] || every=true
  jira_one_ticket "$@"
  jira_need_mapping
  jira_resolve_credentials
  parent="\\\"$_ticket\\\""
  JIRA_DIE_NOTE="The children of $_ticket were not all read. This is a failure, not an empty list."
  jira_issue "$_ticket" subtasks '' '{id: (.id | id), subtasks} | tojson'
  issue="$JIRA_ANSWER"
  # No filter on the status here: the index is late both ways, so a child reopened a moment ago would be missing and its parent closed. The issues this clone
  # just created are read as they are, and the search keeps the children among them: the index may not know them yet (lib/tickets.sh)
  jira_recent_ids || jira_die "$_recent_why"
  # The whole search for each 50 of them: a clone that creates more in an hour is rare, and none may be left out
  while IFS= read -r ids; do
    [[ -n "$ids" ]] || continue
    _refusable=yes
    if jira_search "parent = $parent ORDER BY key" '"id"' "$ids" '.id | id'; then
      found+=",$JIRA_FOUND"
    else
      # One of them, deleted for example, would otherwise keep every parent of the project open for an hour (live check of #1579)
      _refusable=''
      printf 'Notice: Jira refused a search that names the tickets this clone just created or put in a release. Each one is read by itself.\n' >&2
      jira_read_alone "$ids" summary,status,parent "$JIRA_CHILD_JQ"
    fi
    _refusable=''
  done < <(printf '%s\n' "$_recent_ids")
  if [[ -z "$found" ]]; then
    jira_search "parent = $parent ORDER BY key" '"id"' '' '.id | id'
    found=",$JIRA_FOUND"
  fi
  found="$(printf '%s' "[${found#,}]" | jq -c add 2>/dev/null)" && [[ "$found" == "["*"]" ]] || jira_die "the children could not be put together (jq failed)"
  alone="[${alone#,}]"

  batches="$(printf '%s' "{\"issue\":$issue,\"found\":$found,\"alone\":$alone}" | jq -r "$JIRA_BATCHES_JQ")" || batches=''
  [[ "$batches" == end || "$batches" == *$'\n'end ]] || jira_die "the children could not be put in order (jq failed)"
  while IFS= read -r ids; do
    [[ "$ids" != end ]] || break
    # By id alone, with the parent among the fields: a child that is not given back is then a failure, and never one that left
    jira_search "id in ($ids)" '"summary","status","parent"' "$ids" "$JIRA_CHILD_JQ"
    JIRA_FOUND="${JIRA_FOUND#[}"
    read+=",${JIRA_FOUND%]}"
  done < <(printf '%s\n' "$batches")

  facts="{\"every\":$every,\"mapping\":$JIRA_MAPPING,\"issue\":$issue,\"found\":$found,\"alone\":$alone,\"read\":[${read#,}]}"
  JIRA_ANSWER="$(printf '%s' "$facts" | jq -c "$JIRA_CHILDREN_JQ" 2>/dev/null)" || JIRA_ANSWER=''
  [[ "$JIRA_ANSWER" == "["*"]" ]] || jira_die "Jira listed a child and did not give its status: it was just deleted, or the search is late. Run the command again in a minute"
  printf '%s\n' "$JIRA_ANSWER"
}

# For a reader, no guard uses it: it shows what the index holds, which can be late by seconds to minutes.
jira_list() {
  local status='' left
  [[ $# -le 1 ]] || jira_die "usage: jira-cli.sh list [status]"
  jira_project_needed
  jira_need_mapping
  if [[ $# -eq 1 ]]; then
    status="$(jira_status_id "$1")" || jira_end 1
  fi
  jira_resolve_credentials
  JIRA_DIE_NOTE="The tickets were not all read. This is a failure, not an empty list."
  jira_search "project = \\\"$JIRA_KEY\\\"${status:+ AND status = $status} ORDER BY key" '"summary","status"' '' child
  # The first line counts the tickets the index still holds here and Jira now gives under the key of another project
  # shellcheck disable=SC2016
  JIRA_ANSWER="$(printf '%s' "{\"mapping\":$JIRA_MAPPING,\"start\":\"$JIRA_KEY-\",\"found\":$JIRA_FOUND}" | jq -r "$JIRA_ROWS_JQ"'
    .mapping as $mapping | .start as $start
    | [.found[][]] | unique_by(.id) | by_number
    | map(select(.key | startswith($start))) as $here
    | "\(length - ($here | length))\n=" + ($here | map("\(.key) [\(logical($mapping) // "not mapped: \(.status)")] \(.title)") | join("\n"))')" || JIRA_ANSWER=''
  [[ "$JIRA_ANSWER" == *$'\n='* ]] || jira_die "the list could not be written (jq failed)"
  left="${JIRA_ANSWER%%$'\n'*}"
  JIRA_ANSWER="${JIRA_ANSWER#*$'\n'}"
  [[ "$left" == 0 ]] || printf 'Notice: %s left out of the list: Jira gives them under another project key than %s.\n' "$left" "$JIRA_KEY" >&2
  if [[ "$JIRA_ANSWER" == "=" ]]; then
    # An account that may not see the project could get an empty result too
    jira_call GET "/rest/api/3/project/$JIRA_KEY"
    return 0
  fi
  printf '%s\n' "${JIRA_ANSWER#=}"
}
