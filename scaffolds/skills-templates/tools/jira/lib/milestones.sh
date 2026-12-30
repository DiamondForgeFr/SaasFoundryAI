# The releases of a Jira project (FR-BRD-006, #1580): a milestone of the workflow is a version of the project, and a ticket is in it by its Fix version. Sourced by
# jira-cli.sh after lib/srs.sh, whose jira_read_all_now it uses.
#
#   jira_milestone <subcommand> <argument...>   `milestone`: list, show, scope, of, open-tickets and progress, which only read, then create, assign, associate
#                                               and readiness
#   JIRA_MILESTONES_JQ                          `milestones`: which versions of a ticket can be its milestone. The one place that says it
#   jira_find_version <name>                    sets _version_id, _version_name, _version_state and _version_archived, or ends the script
#   jira_usable_version <name>                  the same for a version a ticket can be put in: an archived one ends the script with exit 2
#   jira_put_in_version <key>                   puts the ticket in that version, or ends the script
#   jira_version_tickets                        sets _tickets to every ticket of that version, or ends the script when one could be missing
#
# A release waits for its open tickets, so `list` and `open-tickets` print a whole answer or nothing, with exit 1 whatever went wrong. Never exit 2: `sf workflow
# line gate` could take it for a tool that has no milestones, and let the release out.
# A version is asked for by its id, never by its name. In the search the id has no quotes: between quotes, Jira looks for a version with that name first.
# Names, titles and descriptions are text anybody of the project can write: on stdin, cleaned, and in no search, path or suggested command.
# A write is sent once, and only what is read back says what became of it: Jira answers 200 to a change of the Fix versions it did not make whole.
# The SRS pages of a version, the number of tickets it was framed with and the reasons it went out with open work are its record, the property
# `sf.milestone.<id>` of the project. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

# What Jira takes: the name of a version, its description in bytes, and a property
JIRA_VERSION_NAME_LIMIT=255
JIRA_VERSION_TEXT_BYTES=16384
JIRA_PROPERTY_LIMIT=32768
# A page or a reason: short enough for a record to hold many
JIRA_RECORD_LINE_LIMIT=1000
# A function: the key of the project is not known yet
jira_release_needs() {
  printf "%s" "That takes the Jira permission Administer projects on $JIRA_KEY, or Administer Jira, and a scoped token the scope manage:jira-project."
}

# An archived version stays on a ticket whatever is written there (seen on a real site), so it counts only when the ticket has no other. None is left: no
# milestone. One: that is the milestone. Several: nobody can tell, and the caller refuses.
# shellcheck disable=SC2016
JIRA_MILESTONES_JQ='
  def milestones: [.[] | select(.archived | not)] as $live | if $live == [] then . else $live end;
  def version_state: if .archived or .released then "closed" else "open" end;'

# What Jira counts in a version, by the category of the status. It can be late, so it is only shown
JIRA_TALLY_JQ='
  def tally: .issuesStatusForFixVersion | shape("object") | [.done, .toDo, .inProgress, .unmapped] | map(shape("number")) | {done: .[0], total: add};'

# A ticket as jira_version_tickets reads it
JIRA_VERSION_TICKET_FIELDS='"summary","status","parent","fixVersions"'
JIRA_VERSION_TICKET_JQ='child + {parent: (.fields.parent | if . == null then null else .key | ticket end), versions: [.fields.fixVersions | shape("array")[] | fix_version]}'

# The first line names the versions `list` cannot tell apart
# shellcheck disable=SC2016
JIRA_VERSION_LIST_JQ="$JIRA_MILESTONES_JQ"'
  .state as $state
  | ([.versions | group_by(.name)[] | select(length > 1) | .[].id] | join(", ")),
    ([.versions[] | version_state as $is | select($state == "all" or $state == $is) | . + {state: $is}] as $kept
      | "=" + if .json then [$kept[] | {id, title: .name, state, dueOn: .due}] | tojson
        else [$kept[] | "\(.name)\t\(.state)\t\(.tally.done)/\(.tally.total) closed"] | join("\n") end)'

# shellcheck disable=SC2016
JIRA_FIND_VERSION_JQ="$JIRA_MILESTONES_JQ"'
  def loose: ascii_downcase | sub("\\A\\s+"; "") | sub("\\s+\\z"; "");
  .name as $name
  | [.versions[] | select(.name == $name)] as $same
  | if ($same | length) == 1 then "one", ($same[0] | .id, .name, version_state, .archived)
    elif ($same | length) > 1 then "several", ([$same[].id] | join(", ")), $name, ""
    else "none", (first(.versions[] | .name | select(loose == ($name | loose))) // ""), $name, ([.versions[].name] | join(", ")) end'

# The first line is how many tickets have the version, for the count of Jira. One whose milestone is another version left an archived one: it is not listed.
# shellcheck disable=SC2016
JIRA_VERSION_TICKETS_JQ="$JIRA_MILESTONES_JQ $JIRA_ROWS_JQ"'
  .version as $id
  | [[.read[][]] | unique_by(.id)[] | select(any(.versions[]; .id == $id))] as $all
  | ($all | length),
    ([$all[] | select(.versions | milestones | length != 1 or .[0].id == $id)] | by_number | tojson)'

jira_milestone_usage() {
  jira_die "usage: jira-cli.sh milestone $1"
}

# Every version of the project, archived ones too. Sets _versions
jira_read_versions() {
  jira_fact "$JIRA_ISSUE_JQ [shape(\"array\")[] | fix_version]" GET "/rest/api/3/project/$JIRA_KEY/versions"
  [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
  _versions="$(printf '%s' "$JIRA_FACT" | jq -c '.data // empty' 2>/dev/null)" && [[ "$_versions" == "["*"]" ]] || jira_die "Jira did not give the versions of project $JIRA_KEY whole"
}

# The same with what Jira counts in each of them, for a reader
jira_read_counted_versions() {
  local at=0 pages=0 page
  _versions=''
  while :; do
    [[ "$pages" -lt "$JIRA_MAX_PAGES" ]] || jira_die "the project has more than $JIRA_MAX_PAGES pages of versions"
    pages=$((pages + 1))
    jira_fact "$JIRA_ISSUE_JQ $JIRA_TALLY_JQ"' {last: (.isLast | shape("boolean")), versions: [.values | shape("array")[] | fix_version + {tally: tally}]}' \
      GET "/rest/api/3/project/$JIRA_KEY/version?startAt=$at&maxResults=50&expand=issuesstatus"
    [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
    # Not the last page, and empty: the next one would be the same
    page="$(printf '%s' "$JIRA_FACT" | jq -r '.data | objects | select(.last or .versions != []) | "\(.last) \(.versions | length)", (.versions | tojson)' 2>/dev/null)" || page=''
    [[ "$page" == *$'\n['*']' ]] || jira_die "Jira did not give the versions of project $JIRA_KEY whole"
    _versions+=",${page#*$'\n'}"
    page="${page%%$'\n'*}"
    at=$((at + ${page#* }))
    [[ "$page" != true\ * ]] || break
  done
  _versions="$(printf '%s' "[${_versions#,}]" | jq -c 'add | unique_by(.id)' 2>/dev/null)" && [[ "$_versions" == "["*"]" ]] || jira_die "the versions could not be put together (jq failed)"
}

jira_milestone_list() {
  local json=false state=open _versions
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --json) json=true ;;
      --state)
        state="${2:-}"
        [[ "$state" =~ ^(open|closed|all)$ ]] || jira_milestone_usage "list [--state open|closed|all] [--json]"
        shift
        ;;
      *) jira_milestone_usage "list [--state open|closed|all] [--json]" ;;
    esac
    shift
  done
  jira_project_needed
  # Nothing here reads the mapping. A release is not judged in a project whose workflow cannot be told
  jira_need_mapping
  jira_resolve_credentials
  JIRA_DIE_NOTE="The milestones were not all read. This is a failure, not an empty list."
  if [[ "$json" == true ]]; then jira_read_versions; else jira_read_counted_versions; fi
  JIRA_ANSWER="$(printf '%s' "{\"json\":$json,\"state\":\"$state\",\"versions\":$_versions}" | jq -r "$JIRA_VERSION_LIST_JQ" 2>/dev/null)" || JIRA_ANSWER=''
  [[ "$JIRA_ANSWER" == *$'\n='* ]] || jira_die "the milestones could not be written (jq failed)"
  [[ "$JIRA_ANSWER" == $'\n'* ]] || jira_die "several versions of project $JIRA_KEY read as the same name (ids ${JIRA_ANSWER%%$'\n'*}). Rename one in Jira"
  JIRA_ANSWER="${JIRA_ANSWER#$'\n='}"
  [[ -z "$JIRA_ANSWER" ]] || printf '%s\n' "$JIRA_ANSWER"
}

# jira_match_version <name>: looks for it in _versions. Sets _match to "one", "several" or "none", and _first to the id, the ids, or the name of a version that
# differs by its capitals or by spaces only. For "none", _version_state holds the names there are
jira_match_version() {
  local name
  name="$(printf '%s' "$1" | jq -Rsc "$JIRA_FACT_JQ $JIRA_ISSUE_JQ text" 2>/dev/null)" && [[ "$name" == '"'*'"' ]] || jira_die "the name of the milestone could not be read (jq failed)"
  _match='' _version_archived=''
  {
    IFS= read -r _match
    IFS= read -r _first
    IFS= read -r _version_name
    IFS= read -r _version_state
    IFS= read -r _version_archived
  } < <(printf '%s' "{\"name\":$name,\"versions\":$_versions}" | jq -r "$JIRA_FIND_VERSION_JQ" 2>/dev/null)
  case "$_match" in
    one)
      _version_id="$_first"
      [[ "$_version_id" =~ ^[1-9][0-9]*$ && "$_version_state" =~ ^(open|closed)$ && "$_version_archived" =~ ^(true|false)$ ]] || jira_die "the milestone could not be read (jq failed)"
      ;;
    several | none) ;;
    *) jira_die "the milestone could not be read (jq failed)" ;;
  esac
}

# A caller that refuses what it is asked sets _absent_code, the exit code for a name that is not there
jira_find_version() {
  local _match _first
  jira_read_versions
  jira_match_version "$1"
  case "$_match" in
    several)
      JIRA_DIE_NOTE="Rename one of them in Jira."
      jira_die "several versions of project $JIRA_KEY read as \"$_version_name\" (ids $_first)" 2
      ;;
    none)
      if [[ -n "$_first" ]]; then
        JIRA_DIE_NOTE="Jira has \"$_first\": write it that way."
      elif [[ -n "$_version_state" ]]; then
        JIRA_DIE_NOTE="Existing milestones: $_version_state"
      else
        JIRA_DIE_NOTE="This project has no milestones yet. Create one with: $JIRA_WORKFLOW_CLI milestone create <name>"
      fi
      jira_die "no milestone named \"$_version_name\" in project $JIRA_KEY" "${_absent_code:-1}"
      ;;
  esac
}

# The search has no filter on the status, and says only which tickets to look at: its index is late both ways, so each one is read again by its id. So are the
# tickets this clone just created or put in a release, which the index may not know yet. Then Jira is asked how many tickets the version has: a ticket put there
# from another machine a moment ago, or one the account cannot see, is told by that count alone.
# A ticket is created in its version, so a creation of this clone that got no answer may be one of its tickets, and the index and the count can both be late:
# nothing is said until it is found, or believed not to exist (jira_sent_settle).
jira_version_tickets() {
  local found read='' counted listed JIRA_SRS_BATCH=50
  local _recent _recent_ids _recent_keys _recent_why _sent_ids _sent_why _refusable='' _token_checked=''
  local _read_fields="$JIRA_VERSION_TICKET_FIELDS" _read_properties='' _read_filter="$JIRA_VERSION_TICKET_JQ"
  JIRA_DIE_NOTE="The tickets of the milestone were not all read. This is a failure, not an empty list."
  # First, so that a ticket this clone creates meanwhile is either in the list or found by the search that follows
  jira_sent_settle || jira_die "$_sent_why"
  jira_recent_ids || jira_die "$_recent_why"
  jira_search "project = \\\"$JIRA_KEY\\\" AND fixVersion = $_version_id ORDER BY key" '"id"' '' '.id | id'
  found="$JIRA_FOUND"
  [[ -z "$_sent_ids" ]] || found+=",$(printf '%s' "${_sent_ids#,}" | jq -Rsc 'split(",")' 2>/dev/null)"
  [[ -z "$_recent_ids" ]] || found+=",$(printf '%s' "$_recent_ids" | jq -Rsc '[splits("[,\n]")]' 2>/dev/null)"
  jira_read_all_now "$found"

  jira_fact '.issuesFixedCount | shape("number") | tostring' GET "/rest/api/3/version/$_version_id/relatedIssueCounts"
  [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
  counted="$(printf '%s' "$JIRA_FACT" | jq -r '.data // empty' 2>/dev/null)" && [[ "$counted" =~ ^[0-9]{1,9}$ ]] || jira_die "Jira did not say how many tickets the milestone has"

  _tickets="$(printf '%s' "{\"version\":\"$_version_id\",\"read\":[${read#,}]}" | jq -r "$JIRA_VERSION_TICKETS_JQ" 2>/dev/null)" && [[ "$_tickets" == *$'\n['*']' ]] || jira_die "the tickets could not be put together (jq failed)"
  listed="${_tickets%%$'\n'*}"
  _tickets="${_tickets#*$'\n'}"
  if [[ "$counted" -gt "$listed" ]]; then
    JIRA_DIE_NOTE="One was just added, or this account cannot see it. Try again in a minute; if it stays so, use an account that sees every ticket of the project."
    jira_die "Jira counts $counted tickets in \"$_version_name\" and lists $listed"
  fi
}

# `scope` and `open-tickets`
jira_milestone_tickets() {
  local sub="$1" name="${2:-}" json='' filter _versions _version_id _version_name _version_state _version_archived _tickets
  local usage="scope <name>"
  [[ "$sub" == scope ]] || usage="open-tickets <name> [--json]"
  if [[ "$sub" == open-tickets && $# -eq 3 && "$3" == --json ]]; then json=yes; elif [[ $# -ne 2 ]]; then jira_milestone_usage "$usage"; fi
  [[ -n "$name" && "$name" != --* ]] || jira_milestone_usage "$usage"
  jira_project_needed
  jira_need_mapping
  jira_resolve_credentials
  jira_find_version "$name"
  jira_version_tickets
  if [[ "$sub" == scope ]]; then
    filter='[.[] | "\(.key)\t\(if .open then "open" else "closed" end)\t\(.title)"] | join("\n")'
  elif [[ -n "$json" ]]; then
    # The address of a ticket names the site
    filter='[.[] | select(.open) | {ticket: .key, title, url: null, parent}] | tojson'
  else
    filter='[.[] | select(.open) | "\(.key)\t\(.title)"] | join("\n")'
  fi
  JIRA_ANSWER="$(printf '%s' "$_tickets" | jq -r "\"=\" + ($filter)" 2>/dev/null)" && [[ "$JIRA_ANSWER" == =* ]] || jira_die "the tickets could not be written (jq failed)"
  JIRA_ANSWER="${JIRA_ANSWER#=}"
  [[ -z "$JIRA_ANSWER" ]] || printf '%s\n' "$JIRA_ANSWER"
}

# "none", or "one" and its name, or "several", whether they are archived, and their names
JIRA_MILESTONE_OF_JQ="$JIRA_MILESTONES_JQ"'
  .fixVersions | milestones
  | if . == [] then "none" elif length == 1 then "one\n" + .[0].name
    else "several\n\(.[0].archived)\n" + (map("\"" + .name + "\"") | join(", ")) end'

# jira_refuse_several <key> <what JIRA_MILESTONE_OF_JQ gave>
jira_refuse_several() {
  local names="${2#several$'\n'}"
  JIRA_DIE_NOTE="The workflow works with one. In Jira, keep the one this ticket ships in and take the others away, then run the command again. Nothing was changed."
  if [[ "${names%%$'\n'*}" == true ]]; then
    JIRA_DIE_NOTE="They are all archived, and an archived version leaves a ticket only once it is no longer archived. In Jira, give the ticket the version it ships in, then run the command again. Nothing was changed."
  fi
  jira_die "$1 has several Fix versions: ${names#*$'\n'}" 2
}

jira_milestone_of() {
  [[ $# -eq 1 ]] || jira_milestone_usage "of <ticket>"
  jira_ticket_key "$1"
  jira_resolve_credentials
  jira_issue "$1" fixVersions '' "$JIRA_MILESTONE_OF_JQ"
  case "$JIRA_ANSWER" in
    none) ;;
    one$'\n'?*) printf '%s\n' "${JIRA_ANSWER#*$'\n'}" ;;
    several$'\n'*$'\n'?*) jira_refuse_several "$1" "$JIRA_ANSWER" ;;
    *) jira_die "the milestone of $1 could not be read" ;;
  esac
}

# The record of a version. Whoever administers the project can write there: a page is shown, never opened, and what cannot be read counts for none. A key this
# adapter does not know is kept
# shellcheck disable=SC2016
JIRA_RECORD_JQ='
  def is_size: type == "number" and . > 0 and . == floor;
  .value as $held
  | ($held | if type == "object" then . else {} end) as $record
  | {
      whole: (($held | type) == "object" and all($record.pages, $record.acknowledged; . == null or type == "array") and ($record.framed | . == null or is_size)),
      record: ($record + {
        pages: [$record.pages | arrays | .[] | strings | text | select(. != "")],
        framed: ($record.framed | if is_size then . else null end),
        acknowledged: [$record.acknowledged | arrays | .[] | objects]
      })
    }'

# Sets _record to the record of the version, as Jira holds it now
jira_read_record() {
  jira_fact "$JIRA_ISSUE_JQ $JIRA_RECORD_JQ" GET "/rest/api/3/project/$JIRA_KEY/properties/sf.milestone.$_version_id"
  # No property is the answer 404
  if [[ "$JIRA_STATUS" == 404 ]]; then
    _record='{"pages":[],"framed":null,"acknowledged":[]}'
    return 0
  fi
  [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
  _record="$(printf '%s' "$JIRA_FACT" | jq -r '.data | objects | .whole, (.record | tojson)' 2>/dev/null)" && [[ "$_record" == true$'\n{'*'}' || "$_record" == false$'\n{'*'}' ]] || jira_die "Jira did not give the record of the milestone"
  [[ "$_record" == true* ]] || printf 'Notice: the property sf.milestone.%s of project %s is not a whole record: what cannot be read of it counts for none.\n' "$_version_id" "$JIRA_KEY" >&2
  _record="${_record#*$'\n'}"
}

# jira_save_record <record> <what is said when it was not saved>: one PUT, then _record is what Jira holds, which the caller judges. Sets _cause
jira_save_record() {
  if [[ ${#1} -gt $JIRA_PROPERTY_LIMIT ]]; then
    JIRA_DIE_OUTCOME="$2" JIRA_DIE_NOTE='' JIRA_DIE_AGAIN=''
    jira_die "the record of the milestone would be longer than the $JIRA_PROPERTY_LIMIT characters Jira takes"
  fi
  JIRA_DIE_NEEDS="$(jira_release_needs)"
  jira_put_once "/rest/api/3/project/$JIRA_KEY/properties/sf.milestone.$_version_id" "The record of the milestone" "$1" "$2"
  jira_read_record
}

# shellcheck disable=SC2016
JIRA_SHOW_VERSION_JQ='
  .version as $version
  | "=Milestone: \(.name)\nState:     \(.state)"
    + (if $version.archived then " (archived)" elif $version.released then " (released)" else "" end)
    + "\nProgress:  \($version.tally.done)/\($version.tally.total) closed"
    + (if $version.tally.total > 0 then " (\($version.tally.done * 100 / $version.tally.total | floor)%)" else " (empty)" end)
    + (if $version.due then "\nDue:       \($version.due)" else "" end)
    + (if .pages == [] then "" else "\nSRS pages: " + (.pages | join(", ")) end)
    + (if $version.description == "" then "" else "\n\n" + $version.description end)'

jira_milestone_show() {
  local version _record _versions _version_id _version_name _version_state _version_archived
  [[ $# -eq 1 && -n "$1" && "$1" != --* ]] || jira_milestone_usage "show <name>"
  jira_project_needed
  jira_resolve_credentials
  jira_find_version "$1"
  JIRA_FACT_INCLUDE="$JIRA_ADF"
  jira_fact "$JIRA_ISSUE_JQ $JIRA_TALLY_JQ"' fix_version + {tally: tally, description: (.description // "" | shape("string") | adf_text)}' GET "/rest/api/3/version/$_version_id?expand=issuesstatus"
  JIRA_FACT_INCLUDE=''
  [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
  version="$(printf '%s' "$JIRA_FACT" | jq -c '.data // empty' 2>/dev/null)" && [[ "$version" == '{'*'}' ]] || jira_die "Jira did not give the milestone whole"
  jira_read_record
  JIRA_ANSWER="$(printf '%s' "{\"version\":$version,\"record\":$_record}" | jq -r --arg state "$_version_state" ". + {pages: .record.pages, name: .version.name, state: \$state} | $JIRA_SHOW_VERSION_JQ" 2>/dev/null)" && [[ "$JIRA_ANSWER" == =* ]] || jira_die "the milestone could not be written (jq failed)"
  printf '%s\n' "${JIRA_ANSWER#=}"
}

# How many tickets, how many are finished, and nothing when the ticket is not one of these
# shellcheck disable=SC2016
JIRA_PROGRESS_JQ="$JIRA_MILESTONES_JQ"'
  .version as $id | .ticket as $ticket
  | [[.found[][]] | unique_by(.id)[] | select(.versions | milestones | length == 1 and .[0].id == $id)]
  | if any(.[]; .id == $ticket and (.open | not)) then "\(length) \(map(select(.open | not)) | length)" else empty end'

# Where the release stands once this ticket is finished: said when it is complete and at each quarter, as github-projects-cli.sh does. It runs after a move that is
# made: on any doubt it says nothing, it never waits for a Jira that is busy, and it never fails.
jira_milestone_progress() {
  (
    exec 2>/dev/null
    JIRA_MAX_RETRIES=0 JIRA_MAX_PAGES=5
    [[ $# -eq 1 ]] || exit 0
    jira_ticket_key "$1"
    jira_resolve_credentials
    jira_issue "$1" fixVersions '' "$JIRA_MILESTONES_JQ"' (.id | id) as $id | .fixVersions | milestones | if length == 1 then "\($id)\n\(.[0].id)\n\(.[0].name)" else "" end'
    [[ -n "$JIRA_ANSWER" ]] || exit 0
    ticket="${JIRA_ANSWER%%$'\n'*}" name="${JIRA_ANSWER#*$'\n'}"
    version="${name%%$'\n'*}" name="${name#*$'\n'}"
    # The index can still call the ticket open: it is read as it is
    jira_search "project = \\\"$JIRA_KEY\\\" AND fixVersion = $version ORDER BY key" "$JIRA_VERSION_TICKET_FIELDS" "$ticket" "$JIRA_VERSION_TICKET_JQ"
    counts="$(printf '%s' "{\"version\":\"$version\",\"ticket\":\"$ticket\",\"found\":$JIRA_FOUND}" | jq -r "$JIRA_PROGRESS_JQ")" && [[ "$counts" =~ ^[1-9][0-9]*\ [0-9]+$ ]] || exit 0
    total="${counts% *}" closed="${counts#* }"
    if [[ "$closed" -eq "$total" ]]; then
      # The index may not know an open ticket yet, and "complete" reads as a release that can go: it is said only of a list nothing is missing from
      _version_id="$version" _version_name="$name"
      jira_version_tickets
      [[ "$(printf '%s' "$_tickets" | jq 'any(.[]; .open)')" == false ]] || exit 0
      printf '\n%b◆ « %s » is complete — %s/%s.%b\n  Everything this release contains is merged. The next step is the cut.\n' "$GREEN" "$name" "$closed" "$total" "$NC"
    elif [[ $((closed * 100 / total / 25)) -ne $(((closed - 1) * 100 / total / 25)) ]]; then
      printf '\n◆ « %s » — %s/%s closed (%s%%), %s still open.\n' "$name" "$closed" "$total" "$((closed * 100 / total))" "$((total - closed))"
    fi
  ) || true
}

# ── The writes ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

# A line given to a command, when Jira would give it back as it is
# shellcheck disable=SC2016
JIRA_GIVEN_LINE_JQ='
  (length + ([explode[] | select(. > 65535)] | length)) as $units
  | if any(explode[]; . == 65533) then "is not a text in UTF-8"
    elif test("\\A[\\s\\x{ad}\\x{200c}\\x{200d}\\x{2060}]*\\z") then "shows nothing"
    elif text != . or test("\\A\\s|\\s\\z") then "is not one line, or holds a character nobody sees, or a space at one of its ends"
    elif $units > $limit then "is too long: \($units) characters, and \($limit) is the most"
    else "ok\n" + tojson end'

# jira_given_line <text> <limit> <its name in a message> <what was not done>: sets _line to the text as JSON, or ends the script before anything is sent
jira_given_line() {
  local answer=''
  if [[ ${#1} -gt $(($2 * 8)) ]]; then
    answer="is too long: $2 characters is the most"
  else
    answer="$(printf '%s' "$1" | jq -Rrs --argjson limit "$2" "$JIRA_FACT_JQ $JIRA_ISSUE_JQ $JIRA_GIVEN_LINE_JQ" 2>/dev/null)" || answer=''
  fi
  [[ "$answer" == $'ok\n"'*'"' ]] || jira_die "$3 ${answer:-could not be read (jq failed)}. $4" 2
  _line="${answer#*$'\n'}"
}

# A date the calendar has: Jira gives no message this adapter could read for one it has not
# shellcheck disable=SC2016
JIRA_IS_DUE_JQ='
  test("\\A[0-9]{4}-[0-9]{2}-[0-9]{2}\\z") and (split("-") | map(tonumber) as [$y, $m, $d]
    | $m >= 1 and $m <= 12 and $d >= 1
      and $d <= [31, (if ($y % 4 == 0 and $y % 100 != 0) or $y % 400 == 0 then 29 else 28 end), 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][$m - 1])'

# Whether the version that is there after a lost answer is the one that was sent
# shellcheck disable=SC2016
JIRA_SAME_VERSION_JQ='
  def told: gsub("\r"; "") | sub("\\s+\\z"; "");
  .held.releaseDate == .sent.releaseDate and (.held.description // "" | told) == (.sent.description // "" | told)'

jira_milestone_create() {
  local name="${1:-}" description='' due='' page='' name_json body cause answer _line _match _first _record _cause
  local _versions _version_id='' _version_name _version_state _version_archived
  local usage="create <name> [--description <text>] [--due <YYYY-MM-DD>] [--version <page>]" none="Nothing was created."
  [[ -n "$name" && "$name" != --* ]] || jira_milestone_usage "$usage"
  shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --description | --due | --version) ;;
      *) jira_milestone_usage "$usage" ;;
    esac
    [[ -n "${2:-}" && "$2" != --* ]] || jira_milestone_usage "$usage"
    case "$1" in
      --description) description="$2" ;;
      --due) due="$2" ;;
      --version) page="$2" ;;
    esac
    shift 2
  done
  jira_project_needed
  if [[ -n "$page" ]]; then
    jira_given_line "$page" "$JIRA_RECORD_LINE_LIMIT" "the page" "$none"
    page="$_line"
  fi
  jira_given_line "$name" "$JIRA_VERSION_NAME_LIMIT" "the name" "$none"
  name_json="$_line"
  [[ -z "$due" || "$(printf '%s' "$due" | jq -Rs "$JIRA_IS_DUE_JQ" 2>/dev/null)" == true ]] || jira_die "--due must be a calendar date written YYYY-MM-DD. $none" 2
  # jq -R can cut a character of a long text in two
  body="$(printf '%s' "$description" | jq -n --rawfile text /dev/stdin --argjson bytes "$JIRA_VERSION_TEXT_BYTES" \
    'if ($text | utf8bytelength) > $bytes or any($text | explode[]; . == 65533) then "refused" else {description: $text} end' 2>/dev/null)" && [[ "$body" == '{'*'}' ]] \
    || jira_die "the description is not a text in UTF-8, or is longer than the $JIRA_VERSION_TEXT_BYTES bytes Jira takes. $none" 2

  jira_resolve_credentials
  JIRA_DIE_NOTE="$none"
  jira_read_project "$JIRA_KEY"
  [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
  [[ "$JIRA_PROJECT_ID" =~ ^[1-9][0-9]*$ ]] || jira_die "Jira did not give project $JIRA_KEY whole"
  jira_read_versions
  jira_match_version "$name"
  if [[ "$_match" != none || -n "$_first" ]]; then
    [[ "$_match" != none ]] || JIRA_DIE_NOTE="Jira has \"$_first\", and takes no name that differs by its capitals or by spaces only. $none"
    jira_die "a milestone named \"$_version_name\" already exists" 2
  fi
  body="$(printf '%s' "{\"project\":$JIRA_PROJECT_ID,\"name\":$name_json,\"due\":\"$due\",\"text\":$body}" \
    | jq -c '{projectId: .project, name} + (if .text.description == "" then {} else .text end) + (if .due == "" then {} else {releaseDate: .due} end)' 2>/dev/null)" && [[ "$body" == '{"projectId":'* ]] || jira_die "the milestone could not be prepared (jq failed)"

  jira_may_have_written "it is not known whether the milestone was created."
  JIRA_DIE_NOTE="Look for it before you run the command again."
  JIRA_DIE_AGAIN="run: $JIRA_WORKFLOW_CLI milestone list --state all"
  jira_try POST /rest/api/3/version "$body"
  cause="${JIRA_CAUSE:-HTTP $JIRA_STATUS came back without the milestone}"
  case "$JIRA_STATUS:$cause" in
    2??:*)
      answer="$(printf '%s' "$JIRA_BODY" | jq -rs "$JIRA_FACT_JQ $JIRA_ISSUE_JQ"'if length == 1 then .[0] | fix_version | "\(.id) \(.name)" else error("shape") end' 2>/dev/null)" || answer=''
      [[ "$answer" != "${answer%% *} $name" ]] || _version_id="${answer%% *}"
      ;;
    # They do not say whether it was done
    408:* | 409:*) ;;
    4??:* | :*"(curl exit "[567]")")
      JIRA_DIE_AGAIN='' JIRA_DIE_NOTE="$(jira_release_needs)"
      JIRA_DIE_OUTCOME="the milestone was not created."
      [[ -z "$JIRA_CAUSE" ]] || jira_die "$JIRA_CAUSE"
      if [[ "$JIRA_STATUS" == 400 ]]; then
        JIRA_DIE_NOTE=''
        ! printf '%s' "$JIRA_BODY" | jq -e '.errors | objects | has("name")' >/dev/null 2>&1 \
          || jira_die "Jira refused the name: a milestone may have it already, with other capitals for example. List them with: $JIRA_WORKFLOW_CLI milestone list --state all" 2
      fi
      jira_fail_status
      ;;
  esac
  if [[ -z "$_version_id" ]]; then
    # It was not there just before. What is there now is told by its date and its description, since somebody else may have created it meanwhile
    printf 'Notice: Jira did not confirm the creation (%s). The milestones are read again.\n' "$cause" >&2
    jira_read_versions
    jira_match_version "$name"
    [[ "$_match" == one ]] || jira_die "$cause"
    jira_fact '{releaseDate, description}' GET "/rest/api/3/version/$_version_id"
    [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
    if [[ "$(printf '%s' "{\"held\":$(printf '%s' "$JIRA_FACT" | jq -c '.data' 2>/dev/null),\"sent\":$body}" | jq "$JIRA_SAME_VERSION_JQ" 2>/dev/null)" != true ]]; then
      JIRA_DIE_OUTCOME="\"$name\" exists, and it may not be the milestone this command sent."
      JIRA_DIE_NOTE="Its date or its description is another. Look at it in Jira. If it is the right one, link its SRS page with: $JIRA_WORKFLOW_CLI milestone associate <name> <page>"
      JIRA_DIE_AGAIN=''
      jira_die "$cause"
    fi
  fi
  _version_name="$name"
  printf '%b✓ Milestone "%s" created%b\n' "$GREEN" "$name" "$NC"
  if [[ -n "$page" ]]; then
    JIRA_DIE_OUTCOME="the milestone exists, and its page was not linked for sure."
    JIRA_DIE_AGAIN="run: $JIRA_WORKFLOW_CLI milestone associate <name> <page>"
    JIRA_DIE_NOTE="Do not create it again."
    JIRA_STATUS=''
    jira_read_record
    jira_link_page "$page" "the milestone exists, and its page was not linked."
  fi
  trap - HUP INT TERM
}

# jira_link_page <page as JSON> <what is said when it was not linked>: puts it in _record, and in Jira. Sets _linked to "already" when it was there
jira_link_page() {
  local next has="{\"page\":$1,\"record\":"
  _linked=now
  next="$(printf '%s' "$has$_record}" | jq -r '.page as $page | .record | if any(.pages[]; . == $page) then "already" else .pages += [$page] | tojson end' 2>/dev/null)" || next=''
  case "$next" in
    already)
      _linked=already
      return 0
      ;;
    '{'*'}') ;;
    *) jira_die "the record of the milestone could not be prepared (jq failed)" ;;
  esac
  jira_save_record "$next" "$2"
  [[ "$(printf '%s' "$has$_record}" | jq '.page as $page | any(.record.pages[]; . == $page)' 2>/dev/null)" == true ]] \
    || jira_die "Jira was sent the page ($_cause), and the record of the milestone does not hold it: another run may have written at the same time"
}

jira_milestone_associate() {
  local _line _linked _record _cause _versions _version_id _version_name _version_state _version_archived
  [[ $# -eq 2 && -n "$1" && "$1" != --* && -n "$2" && "$2" != --* ]] || jira_milestone_usage "associate <name> <page>"
  jira_project_needed
  jira_given_line "$2" "$JIRA_RECORD_LINE_LIMIT" "the page" "Nothing was changed."
  jira_resolve_credentials
  jira_find_version "$1"
  jira_read_record
  jira_may_have_written "it is not known whether the page was linked to the milestone."
  JIRA_DIE_NOTE="Running the command again is safe."
  JIRA_DIE_AGAIN="run the command again."
  jira_link_page "$_line" "the page was not linked to the milestone."
  trap - HUP INT TERM
  if [[ "$_linked" == already ]]; then
    printf '"%s" is already associated with %s\n' "$_version_name" "$2"
  else
    printf '%b✓ "%s" now carries %s%b\n' "$GREEN" "$_version_name" "$2" "$NC"
  fi
}

jira_usable_version() {
  jira_find_version "$1"
  [[ "$_version_archived" == true ]] || return 0
  JIRA_DIE_NOTE="Choose another one, or take it out of the archive in Jira."
  jira_die "the milestone \"$_version_name\" is archived, and Jira puts no ticket in it" 2
}

# The id of the ticket, the names of the archived versions that stay beside its milestone, the ids of what can be its milestone, then what `of` reads
# shellcheck disable=SC2016
JIRA_PLACE_JQ="$JIRA_MILESTONES_JQ"'
  (.fixVersions | milestones | map(.id)) as $live
  | "\(.id | id)\n\([.fixVersions[] | select(.id as $id | $live | index($id) | not) | "\"\(.name)\""] | join(", "))\n\($live | join(","))\n"
    + ('"$JIRA_MILESTONE_OF_JQ"')'

# jira_read_place <key>: sets _place_id, _kept, _live and _of to these
jira_read_place() {
  jira_issue "$1" fixVersions '' "$JIRA_PLACE_JQ"
  _place_id="${JIRA_ANSWER%%$'\n'*}" _of="${JIRA_ANSWER#*$'\n'}"
  _kept="${_of%%$'\n'*}" _of="${_of#*$'\n'}"
  _live="${_of%%$'\n'*}" _of="${_of#*$'\n'}"
  [[ "$_place_id" =~ ^[1-9][0-9]*$ && "$_live" =~ ^([1-9][0-9]*(,[1-9][0-9]*)*)?$ && "$_of" =~ ^(none|one|several) ]] || jira_die "the Fix versions of $1 could not be read"
}

# Jira takes the whole field and keeps an archived version all the same, with a 200: the ticket read back is judged by the rule of `milestones`. Sets _kept
jira_put_in_version() {
  local _place_id _live _of _recent _cause
  jira_read_place "$1"
  [[ "$_of" != several* ]] || jira_refuse_several "$1" "$_of"
  [[ "$_live" != "$_version_id" ]] || return 0
  # Before the write: whatever ends the script after it, `open-tickets` then looks at this ticket, which the index may not have in the version yet
  jira_recent_add "$_place_id" "$1" \
    || printf 'Notice: %s could not be noted in the Git folder of this clone. For some minutes, milestone open-tickets can say that Jira counts more tickets than it lists, or miss it.\n' "$1" >&2
  jira_may_have_written "it is not known whether $1 was put in the milestone."
  JIRA_DIE_NOTE="Running the command again is safe."
  JIRA_DIE_AGAIN="run the command again."
  JIRA_DIE_NEEDS="The account needs the Edit issues permission, and a scoped token the scope write:jira-work."
  jira_put_once "/rest/api/3/issue/$1" "$1" "{\"fields\":{\"fixVersions\":[{\"id\":\"$_version_id\"}]}}" "$1 was not put in the milestone."
  jira_read_place "$1"
  [[ "$_live" == "$_version_id" ]] || jira_die "Jira was sent the change ($_cause), and the Fix versions of $1 do not show it"
  JIRA_DIE_OUTCOME='' JIRA_DIE_NOTE='' JIRA_DIE_AGAIN='' JIRA_DIE_NEEDS=''
  trap - HUP INT TERM
}

jira_milestone_assign() {
  local _kept='' _versions _version_id _version_name _version_state _version_archived
  [[ $# -eq 2 && -n "$1" && -n "$2" && "$2" != --* ]] || jira_milestone_usage "assign <ticket> <name>"
  jira_ticket_key "$1"
  jira_resolve_credentials
  JIRA_DIE_OUTCOME="$1 was not put in the milestone."
  jira_usable_version "$2"
  JIRA_DIE_OUTCOME=''
  jira_put_in_version "$1"
  printf '%b✓ %s → milestone "%s"%b\n' "$GREEN" "$1" "$_version_name" "$NC"
  [[ "$_version_state" != closed ]] || printf 'Notice: "%s" is released already.\n' "$_version_name" >&2
  [[ -z "$_kept" ]] || printf 'Notice: Jira keeps the archived %s on %s. It does not count beside another milestone.\n' "$_kept" "$1" >&2
}

# shellcheck disable=SC2016
JIRA_ACKNOWLEDGE_JQ='
  {at: .at, open: .open, reason: .reason} as $entry | .total as $total
  | .record | .framed = (.framed // $total) | .acknowledged += [$entry]'

jira_milestone_readiness() {
  local reason='' total open framed next report left _line='' _record _tickets _cause _at
  local _versions _version_id _version_name _version_state _version_archived
  local usage="readiness <name> [--acknowledge <reason>]"
  [[ $# -eq 1 || ($# -eq 3 && "$2" == --acknowledge && -n "$3" && "$3" != --*) ]] && [[ -n "$1" && "$1" != --* ]] || jira_milestone_usage "$usage"
  jira_project_needed
  jira_need_mapping
  if [[ $# -eq 3 ]]; then
    reason="$3"
    jira_given_line "$reason" "$JIRA_RECORD_LINE_LIMIT" "the reason" "Nothing was recorded."
  fi
  jira_resolve_credentials
  jira_find_version "$1"
  jira_version_tickets
  JIRA_DIE_NOTE=''
  left="$(printf '%s' "$_tickets" | jq -r '"\(length) \(map(select(.open)) | length)", (.[] | select(.open) | "    \(.key)  \(.title)")' 2>/dev/null)" || left=''
  read -r total open < <(printf '%s\n' "${left%%$'\n'*}")
  [[ "$total" =~ ^[0-9]+$ && "$open" =~ ^[0-9]+$ ]] || jira_die "the tickets of the milestone could not be counted (jq failed)"
  if [[ "$total" -eq 0 ]]; then
    printf '\nRelease readiness — %s\n\n  This milestone holds nothing yet.\n  Assign the tickets it covers before reading anything into it:\n    %s milestone assign <ticket> <name>\n\n' "$_version_name" "$JIRA_WORKFLOW_CLI"
    jira_end 2
  fi

  jira_read_record
  framed="$(printf '%s' "$_record" | jq -r '"=\(.framed // "")"' 2>/dev/null)" && [[ "$framed" =~ ^=[0-9]*$ ]] || jira_die "the record of the milestone could not be read (jq failed)"
  framed="${framed#=}"
  if [[ -n "$reason" && "$open" -gt 0 ]]; then
    # The one write a release goes by: it is recorded for sure, or the command fails
    jira_now || jira_die "the date cannot be read, so the reason is not recorded"
    next="{\"record\":$_record,\"total\":$total,\"at\":\"$_at\",\"open\":$open,\"reason\":$_line}"
    next="$(printf '%s' "$next" | jq -c "$JIRA_ACKNOWLEDGE_JQ" 2>/dev/null)" && [[ "$next" == '{'*'}' ]] || jira_die "the record of the milestone could not be prepared (jq failed). The reason is not recorded"
    jira_may_have_written "it is not known whether the reason was recorded, so the release is not acknowledged."
    JIRA_DIE_NOTE="Running the command again is safe: a reason recorded twice changes nothing."
    JIRA_DIE_AGAIN="run the command again."
    jira_save_record "$next" "the reason is not recorded, so the release is not acknowledged."
    [[ "$(printf '%s' "{\"sent\":$next,\"held\":$_record}" | jq '.sent.acknowledged[-1] as $entry | any(.held.acknowledged[]; . == $entry)' 2>/dev/null)" == true ]] \
      || jira_die "Jira was sent the reason ($_cause), and the record of the milestone does not hold it: another run may have written at the same time"
    trap - HUP INT TERM
    JIRA_DIE_OUTCOME='' JIRA_DIE_NOTE='' JIRA_DIE_AGAIN=''
    [[ -n "$framed" ]] || framed=now
  elif [[ -z "$framed" ]]; then
    next="$(printf '%s' "$_record" | jq -c ".framed = $total" 2>/dev/null)" || next=''
    if [[ "$next" == '{'*'}' ]] && (
      exec >/dev/null 2>&1
      jira_save_record "$next" ''
      [[ "$(printf '%s' "$_record" | jq .framed 2>/dev/null)" == "$total" ]]
    ); then
      framed=now
    else
      printf 'Notice: the number of tickets was not saved, so what joins or leaves the release will not be told. %s\n' "$(jira_release_needs)" >&2
    fi
  fi

  report="  $((total - open))/$total closed ($(((total - open) * 100 / total))%)"
  case "$framed" in
    '') ;;
    now) report+=$'\n'"  framed at $total tickets — drift will be reported from here on" ;;
    "$total") report+=$'\n'"  scope unchanged since it was framed ($framed)" ;;
    *)
      if [[ "$total" -gt "$framed" ]]; then
        report+=$'\n'"  scope grew: framed at $framed, now $total (+$((total - framed)))"
      else
        report+=$'\n'"  scope shrank: framed at $framed, now $total (-$((framed - total)))"
      fi
      ;;
  esac
  [[ "$open" -eq 0 ]] || report+=$'\n\n  Still open:\n'"${left#*$'\n'}"
  printf '\nRelease readiness — %s\n\n%s\n\n' "$_version_name" "$report"
  if [[ "$open" -eq 0 ]]; then
    printf '%b✓ Everything in "%s" is closed.%b\n\n' "$GREEN" "$_version_name" "$NC"
  elif [[ -n "$reason" ]]; then
    printf '%b✓ Acknowledged: %s ticket(s) left open — %s%b\n  Recorded on the milestone, so the decision survives the conversation.\n\n' "$GREEN" "$open" "$reason" "$NC"
  else
    printf '%s ticket(s) still open in "%s".\nThis blocks no ticket; an acknowledgement does not pass the gate of a line (sf workflow line gate). To proceed, say why:\n  %s milestone readiness <name> --acknowledge "<reason>"\n\n' "$open" "$_version_name" "$JIRA_WORKFLOW_CLI" >&2
    jira_end 2
  fi
}

jira_milestone() {
  local sub="${1:-}"
  # Whatever ends the script, the refusals of the manifest included
  case "$sub" in
    list | open-tickets) trap '[[ $? -ne 2 ]] || exit 1' EXIT ;;
  esac
  [[ $# -eq 0 ]] || shift
  case "$sub" in
    list) jira_milestone_list "$@" ;;
    show) jira_milestone_show "$@" ;;
    scope | open-tickets) jira_milestone_tickets "$sub" "$@" ;;
    of) jira_milestone_of "$@" ;;
    progress) jira_milestone_progress "$@" ;;
    create) jira_milestone_create "$@" ;;
    assign) jira_milestone_assign "$@" ;;
    associate) jira_milestone_associate "$@" ;;
    readiness) jira_milestone_readiness "$@" ;;
    '') jira_milestone_usage "create | list | show | scope | assign | associate | of | open-tickets | readiness | progress" ;;
    *)
      JIRA_DIE_NOTE="Expected: create | list | show | scope | assign | associate | of | open-tickets | readiness | progress"
      jira_die "Unknown milestone subcommand: $sub" 2
      ;;
  esac
}
