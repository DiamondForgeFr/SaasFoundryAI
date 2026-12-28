# The tickets that already hold an FR of the SRS (FR-BRD-005, #1579), for `sf srs spawn`. Sourced by jira-cli.sh after lib/tickets.sh.
#
#   jira_inspect_srs <parent|--no-parent> --fr <id>=<page> ... [--with-parent]        `inspect-srs-tickets`
#
# A ticket this command does not give is created a second time, so it gives a list only when nothing could be missing, and ends with exit 1 and nothing on
# stdout otherwise. The search only says which tickets to look at: each one is then read as Jira holds it, and matched here. Three sources beside the search
# cover the time it takes to learn of a ticket: the sub-tasks of the parent, the tickets this clone just created, and those it sent and got no answer for.
# What they do not cover is a ticket another clone created in the last minutes.
# A ticket is also known by the page of its FR, which stays when the FR gets another id. A page is a link, and Atlassian does not say that a link is searched.
# So every Epic of the project is read, and the children of each one that names an FR or links its page: the Epic of a version links the page of each FR.
# A Story under no such Epic whose FR got another id is not found.
# The JQL holds the key of the project and FR ids whose shape was checked, quoted by jq. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

# How many tickets are read in one call: a description can hold 32,767 characters
JIRA_SRS_BATCH=25
# How many FRs one search asks for
JIRA_SRS_FRS=20
# How many Epics one search asks the children of
JIRA_SRS_PARENTS=50
JIRA_SRS_FIELDS='"summary","description","status","labels","parent","issuetype","project","creator"'

# On stdin, an FR id then the address of its page, a line each. The identity of a page is the one of github-projects-cli.sh: the id Notion gives it, which
# stays when it is renamed, or its address.
JIRA_SRS_REQUESTS_JQ='
  split("\n")[:-1] as $lines
  | [range(0; $lines | length; 2) as $at | {id: ($lines[$at] | ascii_downcase),
      identity: ($lines[$at + 1] | sub("[?#].*\\z"; "") | sub("/\\z"; "") | ascii_downcase
        | . as $address
        | if test("\\Ahttps?://([^/:]+\\.)?notion\\.(so|com|site)([/:]|\\z)") then (split("-") | join("") | if test("[0-9a-f]{32}\\z") then .[-32:] else $address end) else . end)}]'

# The searches, one on each line, as they stand inside a JSON string. It is the one place that relies on a phrase finding an FR id in a title or a description,
# which a real site does, 0.4 s after the ticket was created (live check L3 of #1579). Each ticket found is then read, and matched here.
# shellcheck disable=SC2016
JIRA_SRS_SEARCHES_JQ='
  [.requests[].id | ascii_upcase] as $ids | .project as $project | .size as $size
  | range(0; $ids | length; $size) as $from
  | "project = \($project | tojson) AND (" + ([$ids[$from:$from + $size][] | "text ~ " + ("\"\(.)\"" | tojson)] | join(" OR ")) + ") ORDER BY key"
  | tojson | .[1:-1]'

# What one ticket says of the FRs, with whether it names one of them. The body goes no further.
# shellcheck disable=SC2016
JIRA_SRS_TICKET_JQ="$JIRA_DRIFT_JQ $JIRA_AUTHOR_JQ"'
  def own($name): .fields | if has($name) then .[$name] else error("missing") end;
  def srs_ticket($requests; $home):
    . as $issue
    | (own("description") | if . == null then "" else shape("object") | to_markdown end) as $body
    | (own("summary") | text) as $title
    | ($title + "\n" + $body) as $whole
    | ($whole | ascii_downcase) as $low
    | (own("status") | .id | id) as $status
    | (if (own("status") | .statusCategory.key | shape("string")) == "done" then "CLOSED" else "OPEN" end) as $state
    | {issuetype: (own("issuetype") | .id | id), properties: (.properties // {} | shape("object"))} as $typed
    | {
        id: (.id | id),
        away: ((own("project") | .key | shape("string")) != $home),
        labelled: any(own("labels") | shape("array")[]; shape("string") | ascii_downcase | startswith("srs:")),
        named: any($requests[]; . as $request | ($low | contains($request.id)) or ($low | contains($request.identity))),
        ticket: {
          number: (.key | ticket),
          title: $title,
          state: $state,
          stateReason: closed_as($state; logical_status($status); $typed.properties["sf.workflow"] | record),
          # Never null, as in lib/text.sh: a reader takes null for a ticket that is not on the board
          boardStatus: (logical_status($status) | if . == "" then "not mapped: \($status)" else . end),
          parentNumber: (.fields.parent | if . == null then null else .key | ticket end),
          issueType: ($typed | ('"$JIRA_TYPE_JQ"') | if . == "" then null else fromjson | .name end),
          # The one who created it: the reporter can be changed. An address would name the site
          authorAssociation: association([.fields.creator]),
          url: null,
          # The GitHub adapter does not say it: spawn reads a field that is absent as not known
          complexity: ([own("labels")[] | ascii_downcase | select(IN("complexity:bug", "complexity:low", "complexity:medium", "complexity:complex")) | ltrimstr("complexity:")] | .[0]),
          srsLinks: ([$body | scan("https?://[^\\]\\[()<>[:space:]]+") | sub("[.,;]+\\z"; "")] | unique),
          frIds: ([$whole | [splits("https?://[^\\]\\[()<>[:space:]]+")] | join(" ") | scan("FR-(?:[A-Za-z0-9]+-)+[0-9]+"; "i") | ascii_upcase] | unique),
          amends: ([$body | scan("\\A<!--[[:space:]]*sf-srs-amendment:[[:space:]]*#?([A-Z][A-Z0-9_]+-[1-9][0-9]*|[0-9]+)[[:space:]]*-->")] | .[0][0]?)
        }
      };'

# The Epics whose children are read, some on each line as they stand inside a JSON string, then "end". The children of the parent are searched already
JIRA_SRS_EPICS_JQ='.parent as $parent | .size as $size | ([.read[][] | select(.named and .ticket.issueType == "sf-epic" and (.away | not)) | .ticket.number | select(. != $parent)] | unique)
  | (range(0; length; $size) as $from | .[$from:$from + $size] | map("\\\"" + . + "\\\"") | join(",")), "end"'

# The ids to read, some on each line, then "end", which tells no id from a jq that gave nothing
JIRA_SRS_IDS_JQ='.size as $size | ([.ids[] | strings, (arrays | .[] | if type == "array" then .[] else . end)] | unique) - [.read[][].id]
  | (range(0; length; $size) as $from | .[$from:$from + $size] | join(",")), "end"'

# A child of the parent is always given, any other ticket when it names an FR and is not one that drafts the SRS. The first line names the tickets of another
# project that hold an FR: they are neither given nor forgotten.
# shellcheck disable=SC2016
JIRA_SRS_ANSWER_JQ='
  .parent as $parent | .withParent as $with
  | ([.read[][]] | unique_by(.id)) as $all
  | [$all[] | select(.ticket.number != $parent) | select((.ticket.parentNumber == $parent and $parent != null) or (.named and (.labelled | not)))] as $kept
  | [$all[] | select(.ticket.number == $parent and $parent != null) | .ticket + {isParent: true}] as $own
  | if $parent != null and ($own | length) != 1 then error("no parent") else . end
  | ([$kept[] | select(.away and .named) | .ticket.number] | join(", ")),
    ([$kept[] | select(.away | not) | .ticket] | sort_by(.number | split("-") | .[1] | tonumber) + (if $with then $own else [] end) | tojson)'

jira_srs_usage() {
  jira_die "usage: jira-cli.sh inspect-srs-tickets <parent|--no-parent> --fr <FR-ID>=<page-url> [--fr ...] [--with-parent]"
}

# jira_read_now <ids>: adds the tickets with these ids to `read`, as Jira holds them now: _read_fields and _read_properties of each, cut by _read_filter
jira_read_now() {
  local alone='' missing
  _refusable=yes
  if jira_search "id in ($1)" "$_read_fields" "$1" "$_read_filter" "$_read_properties"; then
    read+=",${JIRA_FOUND:1:$((${#JIRA_FOUND} - 2))}"
    # A search that does not give one back, whatever the reason, does not say that it is gone
    missing="$(printf '%s' "$JIRA_FOUND" | jq -r --arg ids "$1" '($ids | split(",")) - [.[][].id] | "=" + join(",")' 2>/dev/null)" && [[ "$missing" == =* ]] || jira_die "the tickets could not be put together (jq failed)"
    missing="${missing#=}"
  else
    # One of them may be deleted: Jira then refuses the whole search
    missing="$1"
  fi
  _refusable=''
  [[ -n "$missing" ]] || return 0
  jira_read_alone "$missing" "${_read_fields//\"/}" "$_read_filter" "${_read_properties//\"/}"
  [[ -z "$alone" ]] || read+=",[${alone#,}]"
}

# jira_read_all_now <ids>: the same for ids in lists of JSON, but for the tickets `read` already holds
jira_read_all_now() {
  local batches ids
  batches="$(printf '%s' "{\"size\":$JIRA_SRS_BATCH,\"ids\":[$1],\"read\":[${read#,}]}" | jq -r "$JIRA_SRS_IDS_JQ" 2>/dev/null)" || batches=''
  [[ "$batches" == end || "$batches" == *$'\n'end ]] || jira_die "the tickets could not be put in order (jq failed)"
  while IFS= read -r ids; do
    [[ "$ids" != end ]] || break
    jira_read_now "$ids"
  done < <(printf '%s\n' "$batches")
}

jira_inspect_srs() {
  local parent='' with=false lines='' id page requests searches jql epics epic own='null' found='' read='' away
  local _recent _recent_ids _recent_keys _recent_why _sent_ids _sent_why _refusable='' _token_checked=''
  local _read_fields="$JIRA_SRS_FIELDS" _read_properties='"sf","sf.workflow"' _read_filter
  [[ $# -ge 3 ]] || jira_srs_usage
  # What is asked can be wrong only before the first call
  JIRA_LEFT_CODE=2
  if [[ "$1" != --no-parent ]]; then
    parent="$1"
    jira_ticket_key "$parent"
  fi
  shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --with-parent) with=true; shift; continue ;;
      --fr) [[ "${2:-}" == ?*=?* ]] || jira_srs_usage ;;
      *) jira_srs_usage ;;
    esac
    id="${2%%=*}" page="${2#*=}"
    # It goes in a search, between quotes it may not leave
    (LC_ALL=C; [[ "$id" =~ ^[Ff][Rr]-([A-Za-z0-9]+-)+[0-9]+$ ]]) || jira_die "that is not the id of an FR: write FR-<AREA>-<number>. Nothing was sent." 2
    [[ "$page" != *[[:cntrl:]]* ]] || jira_die "the address of the page of $id is not one line. Nothing was sent." 2
    lines+="$id"$'\n'"$page"$'\n'
    shift 2
  done
  [[ -n "$lines" ]] || jira_srs_usage
  JIRA_LEFT_CODE=1
  jira_need_mapping
  jira_project_needed
  jira_declared_types
  requests="$(printf '%s' "$lines" | jq -Rsc "$JIRA_SRS_REQUESTS_JQ" 2>/dev/null)" && [[ "$requests" == '[{'* ]] || jira_die "the FRs could not be read (jq failed). Nothing was sent."
  searches="$(printf '%s' "{\"requests\":$requests,\"project\":\"$JIRA_KEY\",\"size\":$JIRA_SRS_FRS}" | jq -r "$JIRA_SRS_SEARCHES_JQ" 2>/dev/null)" && [[ -n "$searches" ]] || jira_die "the search could not be prepared (jq failed). Nothing was sent."
  epics="$(printf '%s' "$JIRA_MAPPING" | jq -r '[.types[] | select(.logical == "sf-epic") | .id] | unique | join(",")' 2>/dev/null)" && [[ "$epics" =~ ^[0-9]+(,[0-9]+)*$ ]] || jira_die "the type of an Epic could not be read from workflow.jira. Nothing was sent."
  jira_resolve_credentials

  _read_filter="$JIRA_MAPPING as \$mapping | $JIRA_DECLARED as \$declared | $JIRA_SRS_TICKET_JQ srs_ticket($requests; \"$JIRA_KEY\")"
  JIRA_DIE_NOTE="The tickets that may hold these FRs were not all read. This is a failure, not an empty list: create no ticket for them."
  # First, so that a ticket created meanwhile by this clone is either in one of the lists or found by the search that follows
  jira_sent_settle || jira_die "$_sent_why"
  jira_recent_ids || jira_die "$_recent_why"
  [[ -z "$_recent_ids" ]] || found+=",$(printf '%s' "$_recent_ids" | jq -Rsc '[splits("[,\n]")]')"
  [[ -z "$_sent_ids" ]] || found+=",$(printf '%s' "${_sent_ids#,}" | jq -Rsc 'split(",")')"
  if [[ -n "$parent" ]]; then
    jira_issue "$parent" subtasks '' '[(.id | id), .subtasks[].id] | tojson'
    own="$JIRA_ANSWER"
    jira_search "parent = \\\"$parent\\\" ORDER BY key" '"id"' '' '.id | id'
    found+=",$JIRA_FOUND"
  fi
  while IFS= read -r jql; do
    jira_search "$jql" '"id"' '' '.id | id'
    found+=",$JIRA_FOUND"
  done < <(printf '%s\n' "$searches")
  jira_search "project = \\\"$JIRA_KEY\\\" AND issuetype in ($epics) ORDER BY key" '"id"' '' '.id | id'
  found+=",$JIRA_FOUND"

  JIRA_FACT_INCLUDE="$JIRA_ADF"
  jira_read_all_now "$own$found"

  # The Stories of the Epics that link one of the pages, whatever id their FR had when they were created
  epics="$(printf '%s' "{\"size\":$JIRA_SRS_PARENTS,\"parent\":$([[ -n "$parent" ]] && printf '"%s"' "$parent" || printf null),\"read\":[${read#,}]}" | jq -r "$JIRA_SRS_EPICS_JQ" 2>/dev/null)" || epics=''
  [[ "$epics" == end || "$epics" == *$'\n'end ]] || jira_die "the Epics could not be told (jq failed)"
  found='null'
  while IFS= read -r epic; do
    [[ "$epic" != end ]] || break
    jira_search "parent in ($epic) ORDER BY key" '"id"' '' '.id | id'
    found+=",$JIRA_FOUND"
  done < <(printf '%s\n' "$epics")
  jira_read_all_now "$found"

  JIRA_ANSWER="$(printf '%s' "{\"parent\":$([[ -n "$parent" ]] && printf '"%s"' "$parent" || printf null),\"withParent\":$with,\"read\":[${read#,}]}" | jq -r "$JIRA_SRS_ANSWER_JQ" 2>/dev/null)" || JIRA_ANSWER=''
  [[ "$JIRA_ANSWER" == *$'\n['*']' ]] || jira_die "the tickets could not be put together: the parent was not given, or jq failed"
  away="${JIRA_ANSWER%%$'\n'*}"
  if [[ -n "$away" ]]; then
    JIRA_DIE_NOTE="Move it back in Jira, or take the FR out of its text there, then run the command again."
    jira_die "$away holds one of these FRs in another project than $JIRA_KEY, which the workflow does not read"
  fi
  printf '%s\n' "${JIRA_ANSWER#*$'\n'}"
}
