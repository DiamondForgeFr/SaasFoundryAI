# The releases of a Jira project (FR-BRD-006, #1580): a milestone of the workflow is a version of the project, and a ticket is in it by its Fix version. Sourced by
# jira-cli.sh after lib/srs.sh, whose jira_read_all_now it uses.
#
#   jira_milestone <subcommand> <argument...>   `milestone`: list, show, scope, of, open-tickets and progress. They only read
#   JIRA_MILESTONES_JQ                          `milestones`: which versions of a ticket can be its milestone. The one place that says it
#   jira_find_version <name>                    sets _version_id, _version_name and _version_state, or ends the script
#   jira_version_tickets                        sets _tickets to every ticket of that version, or ends the script when one could be missing
#
# A release waits for its open tickets, so `list` and `open-tickets` print a whole answer or nothing, with exit 1 whatever went wrong. Never exit 2: `sf workflow
# line gate` could take it for a tool that has no milestones, and let the release out.
# A version is asked for by its id, never by its name. In the search the id has no quotes: between quotes, Jira looks for a version with that name first.
# Names, titles and descriptions are text anybody of the project can write: on stdin, cleaned, and in no search, path or suggested command. Works with bash 3.2
# and jq 1.7.
{ set +x +v; } 2>/dev/null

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
  | if ($same | length) == 1 then "one", ($same[0] | .id, .name, version_state)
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

jira_find_version() {
  local name kind first
  jira_read_versions
  name="$(printf '%s' "$1" | jq -Rsc "$JIRA_FACT_JQ $JIRA_ISSUE_JQ text" 2>/dev/null)" && [[ "$name" == '"'*'"' ]] || jira_die "the name of the milestone could not be read (jq failed)"
  kind=''
  {
    IFS= read -r kind
    IFS= read -r first
    IFS= read -r _version_name
    IFS= read -r _version_state
  } < <(printf '%s' "{\"name\":$name,\"versions\":$_versions}" | jq -r "$JIRA_FIND_VERSION_JQ" 2>/dev/null)
  case "$kind" in
    one)
      _version_id="$first"
      [[ "$_version_id" =~ ^[1-9][0-9]*$ && "$_version_state" =~ ^(open|closed)$ ]] || jira_die "the milestone could not be read (jq failed)"
      ;;
    several)
      JIRA_DIE_NOTE="Rename one of them in Jira."
      jira_die "several versions of project $JIRA_KEY read as \"$_version_name\" (ids $first)" 2
      ;;
    none)
      if [[ -n "$first" ]]; then
        JIRA_DIE_NOTE="Jira has \"$first\": write it that way."
      elif [[ -n "$_version_state" ]]; then
        JIRA_DIE_NOTE="Existing milestones: $_version_state"
      else
        JIRA_DIE_NOTE="This project has no milestones yet: create a version in Jira, under Releases."
      fi
      jira_die "no milestone named \"$_version_name\" in project $JIRA_KEY"
      ;;
    *) jira_die "the milestone could not be read (jq failed)" ;;
  esac
}

# The search has no filter on the status, and says only which tickets to look at: its index is late both ways, so each one is read again by its id. So are the
# tickets this clone just created or put in a release, which the index may not know yet. Then Jira is asked how many tickets the version has: a ticket put there
# from another machine a moment ago, or one the account cannot see, is told by that count alone.
jira_version_tickets() {
  local found read='' counted listed JIRA_SRS_BATCH=50
  local _recent _recent_ids _recent_keys _recent_why _refusable='' _token_checked=''
  local _read_fields="$JIRA_VERSION_TICKET_FIELDS" _read_properties='' _read_filter="$JIRA_VERSION_TICKET_JQ"
  JIRA_DIE_NOTE="The tickets of the milestone were not all read. This is a failure, not an empty list."
  # First, so that a ticket this clone creates meanwhile is either in the list or found by the search that follows
  jira_recent_ids || jira_die "$_recent_why"
  jira_search "project = \\\"$JIRA_KEY\\\" AND fixVersion = $_version_id ORDER BY key" '"id"' '' '.id | id'
  found="$JIRA_FOUND"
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
  local sub="$1" name="${2:-}" json='' filter _versions _version_id _version_name _version_state _tickets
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

jira_milestone_of() {
  local names
  [[ $# -eq 1 ]] || jira_milestone_usage "of <ticket>"
  jira_ticket_key "$1"
  jira_resolve_credentials
  jira_issue "$1" fixVersions '' "$JIRA_MILESTONE_OF_JQ"
  case "$JIRA_ANSWER" in
    none) ;;
    one$'\n'?*) printf '%s\n' "${JIRA_ANSWER#*$'\n'}" ;;
    several$'\n'*$'\n'?*)
      names="${JIRA_ANSWER#several$'\n'}"
      JIRA_DIE_NOTE="The workflow works with one. In Jira, keep the one this ticket ships in and take the others away, then run the command again. Nothing was changed."
      if [[ "${names%%$'\n'*}" == true ]]; then
        JIRA_DIE_NOTE="They are all archived, and an archived version leaves a ticket only once it is no longer archived. Give the ticket the version it ships in, then run the command again. Nothing was changed."
      fi
      jira_die "$1 has several Fix versions: ${names#*$'\n'}" 2
      ;;
    *) jira_die "the milestone of $1 could not be read" ;;
  esac
}

# The SRS pages of a version are in a property of the project. Whoever administers it can write there: a page is shown, never opened
# shellcheck disable=SC2016
JIRA_MILESTONE_PAGES_JQ='
  .value | if type != "object" or (.pages != null and (.pages | type) != "array") then {malformed: true}
    else {pages: [.pages // [] | .[] | strings | text | select(. != "")]} end'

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
  local version pages='[]' _versions _version_id _version_name _version_state
  [[ $# -eq 1 && -n "$1" && "$1" != --* ]] || jira_milestone_usage "show <name>"
  jira_project_needed
  jira_resolve_credentials
  jira_find_version "$1"
  JIRA_FACT_INCLUDE="$JIRA_ADF"
  jira_fact "$JIRA_ISSUE_JQ $JIRA_TALLY_JQ"' fix_version + {tally: tally, description: (.description // "" | shape("string") | adf_text)}' GET "/rest/api/3/version/$_version_id?expand=issuesstatus"
  JIRA_FACT_INCLUDE=''
  [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
  version="$(printf '%s' "$JIRA_FACT" | jq -c '.data // empty' 2>/dev/null)" && [[ "$version" == '{'*'}' ]] || jira_die "Jira did not give the milestone whole"
  # No property is the answer 404
  jira_fact "$JIRA_ISSUE_JQ $JIRA_MILESTONE_PAGES_JQ" GET "/rest/api/3/project/$JIRA_KEY/properties/sf.milestone.$_version_id"
  if [[ "$JIRA_STATUS" != 404 ]]; then
    [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
    pages="$(printf '%s' "$JIRA_FACT" | jq -c '.data | objects | .pages // "malformed"' 2>/dev/null)" || pages=''
    case "$pages" in
      '['*']') ;;
      '"malformed"')
        printf 'Notice: the property sf.milestone.%s of project %s is not a whole record, so no SRS page is shown.\n' "$_version_id" "$JIRA_KEY" >&2
        pages='[]'
        ;;
      *) jira_die "Jira did not give the SRS pages of the milestone" ;;
    esac
  fi
  JIRA_ANSWER="$(printf '%s' "{\"version\":$version,\"pages\":$pages}" | jq -r --arg state "$_version_state" ". + {name: .version.name, state: \$state} | $JIRA_SHOW_VERSION_JQ" 2>/dev/null)" && [[ "$JIRA_ANSWER" == =* ]] || jira_die "the milestone could not be written (jq failed)"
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
      printf '\n%b◆ « %s » is complete — %s/%s.%b\n  Everything this release contains is merged. The next step is the cut.\n' "$GREEN" "$name" "$closed" "$total" "$NC"
    elif [[ $((closed * 100 / total / 25)) -ne $(((closed - 1) * 100 / total / 25)) ]]; then
      printf '\n◆ « %s » — %s/%s closed (%s%%), %s still open.\n' "$name" "$closed" "$total" "$((closed * 100 / total))" "$((total - closed))"
    fi
  ) || true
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
    create | assign | associate | readiness) jira_die "milestone $sub is not there yet on Jira: do it in Jira, with the Fix versions. Nothing was changed." 2 ;;
    '') jira_milestone_usage "list | show | scope | of | open-tickets | progress" ;;
    *)
      JIRA_DIE_NOTE="Expected: list | show | scope | of | open-tickets | progress"
      jira_die "Unknown milestone subcommand: $sub" 2
      ;;
  esac
}
