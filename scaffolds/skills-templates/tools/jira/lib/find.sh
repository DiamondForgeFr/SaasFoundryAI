# The tickets whose description holds a text, or that have a type (FR-BRD-006, #1579), for the spikes of workflow-cli.sh. Sourced by jira-cli.sh after
# lib/srs.sh, whose jira_read_all_now it uses.
#
#   jira_find_tickets ((--contains <text> | --type <type>) [--since <UTC>] [--state open|closed|all] | --ticket <key> [--with-edits])        `find-tickets`
#
# The options, the answer and its limits are the ones of github-projects-cli.sh. A decision that finds no ticket creates one, so `complete` is true only when
# nothing could be missing. The search only says which tickets to look at: each one is then read as Jira holds it, and matched here. The tickets this clone
# just created, and those it sent and got no answer for, are read whatever the search knows. The text looked for is never in the JQL, which Jira would read as
# words. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

# How many tickets one answer holds, and how many ignored ones it names
JIRA_FIND_MAX=500
JIRA_FIND_IGNORED=50
JIRA_FIND_FIELDS='"summary","description","status","issuetype","project","creator","created","updated"'

# Whether a description may hold the text: every run of letters of the text is somewhere in it. Cheap, and it never says no wrongly: two texts side by side are
# joined, a description with a node that has a text of its own (a status, an emoji) is kept, and so are the words lib/adf.jq writes itself. What this keeps is
# read in full.
# shellcheck disable=SC2016
JIRA_MAY_HOLD_JQ='
  def may_hold($needle):
    [.fields.description | .. | objects] as $nodes
    | [$nodes[] | .attrs | objects] as $attrs
    | (([$nodes[].text | strings] | join("") | adf_clean) + " " + ([$attrs[][] | strings] | join(" ") | adf_clean) + " [attachment] @someone [content not shown: unknown]") as $all
    | any($attrs[]; has("text") or has("title")) or all($needle | scan("[A-Za-z]{3,}"); . as $run | $all | contains($run));'

# What one ticket gives. `wanted` is false for a ticket that is only one of the candidates, whose text goes no further.
# shellcheck disable=SC2016
JIRA_FIND_JQ="$JIRA_DRIFT_JQ $JIRA_AUTHOR_JQ"'
  # A mark (bold, a link) or a line break somebody put in the text in the editor of Jira does not hide it. The caller compares again
  def flat: gsub("\\[(?<t>[^\\]\n]*)\\]\\([^)\\s]*\\)"; .t) | gsub("[\\s*_~`\\\\]+"; "");
  def holds($needle): contains($needle) or (($needle | flat) as $flat | $flat != "" and (flat | contains($flat)));
  def own($name): .fields | if has($name) then .[$name] else error("missing") end;
  # Jira writes an offset, that of the account
  def utc: shape("string") | sub("Z\\z"; "+0000")
    | (capture("\\A(?<at>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\\.[0-9]+)?(?<sign>[+-])(?<hours>[0-9]{2}):?(?<minutes>[0-9]{2})\\z") // error("shape"))
    | (.at + "Z" | fromdateiso8601) - ((.hours | tonumber) * 3600 + (.minutes | tonumber) * 60) * (if .sign == "+" then 1 else -1 end) | todateiso8601;
  def found($asked; $home):
    (own("description") | if . == null then "" else shape("object") | to_markdown end) as $body
    | (if (own("status") | .statusCategory.key | shape("string")) == "done" then "CLOSED" else "OPEN" end) as $state
    | (own("status") | .id | id) as $status
    | ({issuetype: (own("issuetype") | .id | id), properties: (.properties // {} | shape("object"))} | ('"$JIRA_TYPE_JQ"') | if . == "" then "" else fromjson | .name end) as $type
    | (own("updated") | utc) as $updated
    | (own("creator") | if . == null then null else shape("object") end) as $creator
    | . as $issue
    | {
        id: (.id | id),
        wanted: ((own("project") | .key | shape("string")) == $home
          and ($asked.needle == null or ($body | holds($asked.needle)))
          and ($asked.type == null or ($type | ascii_downcase) == ($asked.type | ascii_downcase))
          and ($asked.since == null or $updated >= $asked.since)
          and ($asked.state == "all" or ($state | ascii_downcase) != (if $asked.state == "open" then "closed" else "open" end)))
      }
    | . as $head | $issue | $head + if $head.wanted | not then {} else {
        creator: $creator.accountId,
        ticket: {
          number: (.key | ticket),
          state: ($state | ascii_downcase),
          stateReason: closed_as($state; logical_status($status); .properties["sf.workflow"] | record),
          title: (own("summary") | text),
          body: $body,
          authorAssociation: association([$creator]),
          # An account is not printed, and what it may do on the ticket is not known
          author: null,
          authorPermission: null,
          createdAt: (own("created") | utc),
          updatedAt: $updated
        }
      } end;'

# The tickets of an answer, newest first. With a text, one a stranger created is counted and not given, unless it is the account of the command.
# shellcheck disable=SC2016
JIRA_FOUND_JQ='
  . as $in
  | ([.read[][] | select(.wanted)] | unique_by(.id) | sort_by(.ticket.createdAt, (.ticket.number | split("-") | .[1] | tonumber)) | reverse) as $all
  | def believed: $in.asked.needle == null or .ticket.authorAssociation == "MEMBER" or ($in.viewer != null and .creator == $in.viewer);
  # A ticket this clone knows of and the search did not name says nothing of what the search would name: `indexed` false tells a caller that waits for it
  (if $in.found == null then null else [$in.found[][] | {key: ., value: true}] | from_entries end) as $named
  | [$all[] | select(believed) | (if $named == null or $named[.id] then {} else {indexed: false} end) as $late | .ticket + $late + (if $in.viewer != null and .creator == $in.viewer then {author: "self"} else {} end) + (if $in.edits then {edits: null} else {} end)] as $kept
  | [$all[] | select(believed | not) | {number: .ticket.number, author: null}] as $ignored
  | {complete: ($in.complete and ($kept | length) <= $in.max), viewer: (if $in.viewer == null then null else "self" end),
      ignoredTotal: ($ignored | length), ignored: $ignored[:$in.maxIgnored], tickets: $kept[:$in.max]}'

jira_find_usage() {
  jira_die "usage: jira-cli.sh find-tickets ((--contains <text> | --type <issue type>) [--since <YYYY-MM-DDTHH:MM:SSZ>] [--state open|closed|all] | --ticket <ticket> [--with-edits])"
}

# Reads the options into the variables of jira_find_tickets
jira_find_options() {
  local LC_ALL=C
  while [[ $# -gt 0 ]]; do
    if [[ "$1" == --with-edits ]]; then
      edits=true
      shift
      continue
    fi
    [[ $# -ge 2 ]] || jira_find_usage
    case "$1" in
      --contains) needle="$2" asked+=c ;;
      --type) type="$2" asked+=t ;;
      --ticket) ticket="$2" asked+=k ;;
      --since) since="$2" ;;
      --state) state="$2" ;;
      *) jira_find_usage ;;
    esac
    shift 2
  done
  [[ "$asked" == [ctk] ]] || jira_find_usage
  [[ "$asked" != k || -z "$since$state" ]] || jira_find_usage
  [[ "$edits" == false || "$asked" == k ]] || jira_find_usage
  [[ "$asked" != t || "$type" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ ]] || jira_find_usage
  state="${state:-all}"
  [[ "$state" =~ ^(open|closed|all)$ ]] || jira_find_usage
  [[ -z "$since" || "$since" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || jira_die "--since needs a UTC time as YYYY-MM-DDTHH:MM:SSZ"
}

# The search that names the candidates. Sets _jql, as it stands inside a JSON string. `updated` in minutes before now: a date would be read in the time zone of
# the account. Two more, for a clock that is not the one of Jira.
jira_find_jql() {
  local minutes ids
  _jql="project = \\\"$JIRA_KEY\\\""
  if [[ "$asked" == t ]]; then
    # A sub-task has the type its property says, and is neither an Epic nor a spike
    ids="$(printf '%s' "$JIRA_MAPPING" | jq -r --arg type "$type" '($type | ascii_downcase) as $type | [(.types[] | select((.logical | ascii_downcase) == $type) | .id), (select($type | IN("sf-epic", "sf-spike") | not) | .subtaskType | strings)] | unique | join(",")' 2>/dev/null)"
    [[ "$ids" =~ ^[0-9]+(,[0-9]+)*$ ]] || jira_die "workflow.jira of .saasfoundry.json maps no Jira issue type to $type. Nothing was sent." 2
    _jql+=" AND issuetype in ($ids)"
  fi
  if [[ -n "$since" ]]; then
    minutes="$(jq -nr --arg since "$since" '((now - ($since | fromdateiso8601)) / 60 | ceil) + 2 | if . < 2 then 2 else . end' 2>/dev/null)"
    [[ "$minutes" =~ ^[0-9]{1,9}$ ]] || jira_die "--since is not a date. Nothing was sent."
    _jql+=" AND updated >= \\\"-${minutes}m\\\""
  fi
  _jql+=" ORDER BY created DESC"
}

jira_find_tickets() {
  local needle='' type='' ticket='' since='' state='' edits=false asked='' what complete=true found='' named=null read='' viewer=null _jql='' _partial='' _cut=''
  local _recent _recent_ids _recent_keys _recent_why _sent_ids _sent_why _refusable='' _token_checked=''
  local _read_fields="$JIRA_FIND_FIELDS" _read_properties='"sf","sf.workflow"' _read_filter
  jira_find_options "$@"
  [[ -z "$ticket" ]] || jira_ticket_key "$ticket"
  jira_project_needed
  # The text goes through stdin. jq counts its characters, whatever the locale
  what="$(printf '%s' "$needle" | jq -Rsc --arg asked "$asked" --arg type "$type" --arg since "$since" --arg state "$state" \
    'if $asked == "c" and (length < 1 or length > 200) then "length" else {needle: (if $asked == "c" then . else null end), type: (if $asked == "t" then $type else null end), since: (if $since == "" then null else $since end), state: $state} end' 2>/dev/null)"
  [[ "$what" != '"length"' ]] || jira_die "--contains needs a text of 1 to 200 characters"
  [[ "$what" == '{'*'}' ]] || jira_die "what is looked for could not be read (jq failed). Nothing was sent."
  jira_need_mapping
  jira_declared_types
  _read_filter="$JIRA_MAPPING as \$mapping | $JIRA_DECLARED as \$declared | $JIRA_FIND_JQ found($what; \"$JIRA_KEY\")"
  [[ "$asked" == k ]] || jira_find_jql
  jira_resolve_credentials
  JIRA_DIE_NOTE="The tickets were not all read. This is a failure, not an empty list."

  if [[ "$asked" == k ]]; then
    JIRA_FACT_INCLUDE="$JIRA_ADF"
    jira_fact "$JIRA_ISSUE_JQ if .key != \"$ticket\" then {id: \"0\", wanted: false} else $_read_filter end" \
      GET "/rest/api/3/issue/$ticket?fields=${_read_fields//\"/}&properties=${_read_properties//\"/}&failFast=true"
    if [[ "$JIRA_STATUS" == 404 ]]; then
      # No ticket is an answer. Jira can answer a bad token with 404
      jira_call GET /rest/api/3/myself
    else
      [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
      [[ "$JIRA_FACT" == *'"data":'* ]] || jira_die "Jira did not give $ticket whole: a field is missing, or has another shape"
      read=",[$(printf '%s' "$JIRA_FACT" | jq -c .data 2>/dev/null)]"
    fi
  else
    # First, so that a ticket created meanwhile by this clone is either in one of the lists or found by the search that follows
    if ! jira_sent_settle; then
      printf 'Notice: %s\n' "$_sent_why" >&2
      complete=false
    fi
    if ! jira_recent_ids; then
      printf 'Notice: %s\n' "$_recent_why" >&2
      complete=false _recent_ids=''
    fi
    [[ -z "$_recent_ids" ]] || found+=",$(printf '%s' "$_recent_ids" | jq -Rsc '[splits("[,\n]")]')"
    [[ -z "$_sent_ids" ]] || found+=",$(printf '%s' "${_sent_ids#,}" | jq -Rsc 'split(",")')"
    if [[ "$asked" == c ]]; then
      # Which tickets are its own. The account stays in this process, and is never an argument
      jira_fact '.accountId | shape("string")' GET /rest/api/3/myself
      [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
      viewer="$(printf '%s' "$JIRA_FACT" | jq -c '.data // empty' 2>/dev/null)" && [[ "$viewer" == '"'?*'"' ]] || jira_die "Jira did not say which account this is"
    fi
    JIRA_FACT_INCLUDE="$JIRA_ADF"
    _partial=yes
    if [[ "$asked" == c ]]; then
      jira_search "$_jql" '"description","project"' '' "$JIRA_MAY_HOLD_JQ select(may_hold($what.needle)) | .id | id"
    else
      jira_search "$_jql" '"issuetype","project"' '' "$JIRA_MAPPING as \$mapping | $JIRA_DECLARED as \$declared | (.id | id) as \$found
        | {issuetype: (.fields.issuetype.id | id), properties: (.properties // {})} | ($JIRA_TYPE_JQ) | select(. != \"\" and (fromjson | .name | ascii_downcase) == ($what.type | ascii_downcase)) | \$found" '"sf"'
    fi
    _partial='' named="$JIRA_FOUND"
    [[ -z "$_cut" ]] || complete=false
    found="$(printf '%s' "{\"first\":[${found#,}],\"found\":$JIRA_FOUND,\"max\":$JIRA_FIND_MAX}" | jq -r '
      . as $in | (reduce (.first[][], .found[][]) as $id ({seen: {}, ids: []}; if .seen[$id] then . else .seen[$id] = true | .ids += [$id] end)) as $all
      | ($all.ids | length <= $in.max), ($all.ids[:$in.max] | tojson)' 2>/dev/null)" || found=''
    [[ "$found" == *$'\n['*']' ]] || jira_die "the tickets could not be put in order (jq failed)"
    [[ "${found%%$'\n'*}" == true ]] || complete=false
    jira_read_all_now "${found#*$'\n'}"
  fi

  JIRA_ANSWER="$(printf '%s' "{\"asked\":$what,\"viewer\":$viewer,\"edits\":$edits,\"complete\":$complete,\"max\":$JIRA_FIND_MAX,\"maxIgnored\":$JIRA_FIND_IGNORED,\"found\":$named,\"read\":[${read#,}]}" | jq -c "$JIRA_FOUND_JQ" 2>/dev/null)" || JIRA_ANSWER=''
  [[ "$JIRA_ANSWER" == '{'*'}' ]] || jira_die "the tickets could not be put together (jq failed)"
  printf '%s\n' "$JIRA_ANSWER"
}
