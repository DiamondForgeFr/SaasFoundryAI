# The creation of Jira issues (FR-BRD-005, #1579). Sourced by jira-cli.sh after lib/text.sh, lib/search.sh and lib/move.sh.
#
#   jira_create_command <argument...>   `create-ticket`, `create-subtask` and `create-epic`: every check, then one POST, then one read
#   jira_add_to_project <key>           `add-to-project`: a Jira ticket is always on its board, so it is read and never written
#   jira_link_command <parent> <child>  `link-subtask` and `unlink-subtask`: read, then one PUT, then read back
#   jira_recent_ids                     sets _recent_ids to the ids of the issues this clone created or put in a release in the last hour, 50 on a line, and _recent_keys to
#                                       ` <id>:<key>` for each; returns 1, with the reason in _recent_why, when one could be missing
#   jira_sent_settle                    looks for the tickets this clone sent and got no answer for; returns 1, with the reason in _sent_why, when one is not
#                                       found
#
# What a creation promises:
# - It is refused before anything is sent, exit 2, or Jira refuses it, exit 1: both say "Nothing was created".
# - It is sent once. When the answer is lost, the issue is looked for by the random number it was sent with, `create` in its property `sf`: a title or a date
#   could be the one of another run. Not found, the command says that a ticket may exist, and does not send it again.
# - The key is on stdout as soon as Jira gives it. Whatever goes wrong afterwards, a signal included, is exit 1 with that key and what finishes the ticket.
# The index of Jira learns of an issue seconds to minutes later, so the ids are also kept in this clone, for all its worktrees: no site, account or title.
# Texts stay on stdin, as in lib/text.sh. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

# Reported by people, not documented by Atlassian: 255 is what a summary may hold (live check L2 of #1579). In the units of Java, as for a text
JIRA_TITLE_LIMIT=255
# How often and how long a creation whose answer was lost is looked for
JIRA_FIND_TRIES=10
JIRA_FIND_WAIT=3
JIRA_FIND_SECONDS=60
# The issues this clone created: how long each one counts, and how much of the end of the file is read, about 8,000 of them
JIRA_RECENT_SECONDS=3600
JIRA_RECENT_BYTES=262144
# How long a creation that got no answer is waited for. Less than the 15 minutes jira_search_creation asks for
JIRA_SENT_SECONDS=840

# What a refusal says was not done. lib/edit.sh reads a title with the same rules, and has another word
JIRA_NOT_DONE="Nothing was created."

# jira_refuse_creation <why> [what to do]: before anything is sent
jira_refuse_creation() {
  JIRA_DIE_NOTE="${2:-}"
  jira_die "$1. $JIRA_NOT_DONE" 2
}

# ── The default texts ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
# The ones of github-projects-cli.sh, word for word: jira-cli.create.spec.ts compares them.

# jira_with_title <text> <title>: the text with the title in place of {title}
jira_with_title() {
  case "$1" in
    *'{title}'*) printf '%s%s%s\n' "${1%%'{title}'*}" "$2" "${1#*'{title}'}" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

jira_default_body() {
  local text=''
  case "$1" in
    epic)
      text='## Goal

{title}

## Business Value

_Describe the business impact of this Epic._

## Dates

- **Start:** _Set on the board (custom field: Start date)._
- **End:** _Set on the board (custom field: End date)._

## Scope

### Included

_List what is in scope._

### Excluded

_List what is out of scope._

## Specifications

_Link the Epic SRS page here once the spec is published._

_No FR pages linked yet._

## Dependencies

_List upstream tickets or services this Epic depends on._

## Constraints

_List technical or business constraints._

## Assumptions

_List assumptions made while drafting this Epic._

## Definition of Done

_List the exit criteria for this Epic._'
      ;;
    story)
      text='## Objective

Implement {title}.

## Context (User Requirements)

_No UR references yet._

## Scope (Functional Requirements)

_List the FRs this Story covers._

## Acceptance Criteria

_No acceptance criteria yet._

## Specifications

- FR page: _Link the FR SRS page here once the spec is published._

## Dependencies

_List upstream tickets or services this Story depends on._

## Constraints

_List technical or business constraints._

## Design References

_No design references yet._'
      ;;
    task)
      text='## Objective

Deliver {title}.

## Context

_Describe the technical motivation or pre-existing state this Task changes._

## Scope

### Included

_List what is in scope._

### Excluded

_List what is out of scope._

## Completion Criteria

_No completion criteria yet._

## Specifications

_Link the SRS pages or external specs this Task implements._

## Dependencies

_List upstream tickets or services this Task depends on._

## Constraints

_List technical or business constraints._'
      ;;
    issue)
      text='## Behavior observed

_Describe the actual buggy behavior._

## Expected Behavior

_Describe what should happen instead._

## Steps to Reproduce / Trigger Conditions

_List the steps or conditions that trigger the bug._

## Environment / Configuration

_List relevant environment details (OS, browser, version, flags…)._

## Impact / Severity

_Describe who/what is affected and how severely._

## Evidence / Data

_Attach logs, screenshots, or stack traces here._'
      ;;
    spike)
      text='## Idea

{title}

## Brainstorm

The last comment headed "Brainstorm" holds the options, what was ruled out, the open questions and the decision this spike ends on. `workflow-cli.sh spike show <ticket>` prints it.'
      ;;
  esac
  jira_with_title "$text" "$2"
}

# jira_drafting_note <srs:new | srs:update>: what the body of every drafting ticket opens with
jira_drafting_note() {
  local what='drafts a new SRS page'
  [[ "$1" != srs:update ]] || what='amends existing SRS pages'
  printf '> SRS drafting ticket (`%s`): it %s and delivers no code. It moves with `workflow-cli.sh transition-drafting <ticket> <ai-draft|human-review|spawning|done>`, never through the testing statuses, and its spawning phase files the delivery tickets.\n\n' "$1" "$what"
}

jira_drafting_body() {
  local verb=Draft
  [[ "$1" != srs:update ]] || verb=Amend
  jira_with_title "## Objective

$verb the SRS for {title}.

## SRS pages

_List the feature, version and FR pages this ticket writes or amends._

## Completion Criteria

- The pages are written through \`srs-cli.sh\` and approved by the developer (human-review).
- The delivery tickets are spawned from them (spawning)." "$2"
}

# ── The issues this clone created ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

# Sets _recent to the file, one line for each issue: its id, its key, and when, in seconds. The common directory of Git is the same for every worktree.
# Returns 1 when there is no clone, and 2 when there is one Git does not open: its list may hold something.
jira_recent_file() {
  local dir above="$PWD"
  if ! dir="$(git rev-parse --git-common-dir 2>/dev/null)" || [[ -z "$dir" || ! -d "$dir" ]]; then
    while [[ ! -e "$above/.git" ]]; do
      [[ -n "$above" ]] || return 1
      above="${above%/*}"
    done
    return 2
  fi
  _recent="$dir/saasfoundry/jira-created"
}

# A line is added in one write, so two creations at once both stay. The file is never cut: any cut could lose the line another creation adds meanwhile, and
# a ticket takes 30 bytes. A last line that a full disk or an editor left without its end is ended first. What was written is read back.
jira_recent_add() {
  local now line start=''
  now="$(date +%s)" && [[ "$now" =~ ^[0-9]+$ ]] && jira_recent_file && mkdir -p "${_recent%/*}" 2>/dev/null || return 1
  line="$1 $2 $now"
  [[ -z "$(tail -c 1 "$_recent" 2>/dev/null)" ]] || start=$'\n'
  (umask 077; printf '%s%s\n' "$start" "$line" >>"$_recent") 2>/dev/null
  grep -qxF -- "$line" "$_recent" 2>/dev/null
}

# Returns 1 when the list is there and cannot be read whole: a caller must not take that for a shorter one. A line is data somebody may have changed: one
# that cannot be used may name an open child, and a guard shows no notice, so it is a failure. A time in the future is used: the clock was set back since.
jira_recent_ids() {
  local id key at rest now size text count=0 cut='' LC_ALL=C
  _recent_ids='' _recent_keys=' ' _recent_why="Git does not open this clone, so the list of the tickets it just created or put in a release cannot be read. Run: git status"
  jira_recent_file
  case $? in
    0) ;;
    1) return 0 ;;
    *) return 1 ;;
  esac
  _recent_why="the list of the tickets this clone just created or put in a release cannot be read: $_recent"
  [[ ! -e "${_recent%/*}" || -x "${_recent%/*}" ]] || return 1
  [[ -e "$_recent" || -L "$_recent" ]] || return 0
  now="$(date +%s)" && [[ "$now" =~ ^[0-9]+$ && -f "$_recent" && -r "$_recent" ]] || return 1
  size="$(wc -c <"$_recent" 2>/dev/null)" && { text="$(tail -c "$JIRA_RECENT_BYTES" "$_recent")"; } 2>/dev/null || return 1
  _recent_why="a line of $_recent is not \"<id> <key> <time>\", so a ticket created or put in a release in the last hour could be missing. Look in Jira for it, then remove that line"
  if [[ "$size" -gt "$JIRA_RECENT_BYTES" ]]; then
    [[ "$text" == *$'\n'* ]] || return 1
    cut=yes
  fi
  while read -r id key at rest; do
    # The first line of a part may be the end of one. Skipped here: bash takes half a minute to cut a long one from the text
    if [[ -n "$cut" ]]; then
      # The end of a line is short, and has nothing after its time
      [[ ${#id} -le 60 && ${#rest} -eq 0 ]] || return 1
      cut=''
      continue
    fi
    [[ -n "$id" ]] || continue
    [[ "$id" =~ ^[1-9][0-9]{0,17}$ && "$key" =~ ^[A-Z][A-Z0-9_]+-[1-9][0-9]*$ && "$at" =~ ^[1-9][0-9]{9,17}$ && -z "$rest" ]] || return 1
    [[ "$key" == "$JIRA_KEY"-* && $((now - at)) -le "$JIRA_RECENT_SECONDS" && "$_recent_keys" != *" $id:"* ]] || continue
    _recent_keys+="$id:$key "
    [[ $((count % 50)) -eq 0 ]] && _recent_ids+=$'\n' || _recent_ids+=,
    _recent_ids+="$id"
    count=$((count + 1))
  done < <(printf '%s\n' "$text")
  _recent_ids="${_recent_ids#$'\n'}"
}

# A creation is noted before it is sent, and that note goes away once it is known what became of it. One that stays is a creation nobody got the answer of:
# the command was killed, or the answer was lost and the search does not know the ticket yet. `inspect-srs-tickets` then does not say that there is no ticket
# (lib/srs.sh), and a second `sf srs spawn` creates nothing twice. A file for each, named after its random number, that holds the time. Returns 1 when it
# cannot be written: jira_recent_add, in the same folder, then says so.
jira_sent_add() {
  local now _recent
  _sent=''
  now="$(date +%s)" && [[ "$now" =~ ^[0-9]+$ ]] && jira_recent_file && mkdir -p "${_recent%/*}/jira-sent" 2>/dev/null || return 1
  _sent="${_recent%/*}/jira-sent/$1"
  (umask 077; printf '%s\n' "$now" >"$_sent") 2>/dev/null
}

# What became of the creation is known
jira_sent_answered() {
  [[ -z "${_sent:-}" ]] || rm -f "$_sent" 2>/dev/null
}

# Looks once for each creation that got no answer, and adds the id of each ticket it finds to _sent_ids, `,` before each. Returns 1, with the reason in
# _sent_why, when one is not found: it may exist all the same. After JIRA_SENT_SECONDS the search is believed: Atlassian says "from a few seconds to minutes".
jira_sent_settle() {
  local file number at now _recent _id _key LC_ALL=C
  _sent_ids='' _sent_why=''
  jira_recent_file
  case $? in
    0) ;;
    1) return 0 ;;
    *) _sent_why="Git does not open this clone, so the creations that got no answer cannot be read. Run: git status"; return 1 ;;
  esac
  [[ -e "${_recent%/*}/jira-sent" ]] || return 0
  _sent_why="the creations that got no answer cannot be read: ${_recent%/*}/jira-sent"
  [[ -d "${_recent%/*}/jira-sent" && -r "${_recent%/*}/jira-sent" && -x "${_recent%/*}/jira-sent" ]] || return 1
  now="$(date +%s)" && [[ "$now" =~ ^[0-9]+$ ]] || return 1
  for file in "${_recent%/*}/jira-sent"/*; do
    [[ -e "$file" || -L "$file" ]] || continue
    number="${file##*/}" at=''
    { IFS= read -r at <"$file"; } 2>/dev/null
    [[ "$number" =~ ^[0-9a-f]{32}$ ]] || {
      _sent_why="$file is not a note of the workflow. Remove it, then run the command again"
      return 1
    }
    # Before its time is read: a note that lost it still names its ticket
    if jira_search_creation "$number"; then
      _sent_ids+=",$_id"
      ! jira_recent_add "$_id" "$_key" || rm -f "$file" 2>/dev/null
      continue
    fi
    if [[ "$at" =~ ^[1-9][0-9]{9,11}$ && "$at" -le "$now" ]]; then
      [[ $((now - at)) -le "$JIRA_SENT_SECONDS" ]] || { rm -f "$file" 2>/dev/null; continue; }
    elif [[ -n "$(find "$file" -type f -mmin +$((JIRA_SENT_SECONDS / 60)) 2>/dev/null)" ]]; then
      # It lost its time, so the date of the file says how old it is
      rm -f "$file" 2>/dev/null
      continue
    fi
    _sent_why="Jira did not say whether it created a ticket this clone just sent, and its search does not show it yet. Wait some minutes, then run the command again. You can remove $file once a search in Jira shows the ticket, or if you looked and it is not there"
    return 1
  done
}

# ── What is asked ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

# The rules of a creation are applied by workflow-cli.sh, which alone sets the marker (#1543)
jira_routed_creation() {
  [[ "${SF_WORKFLOW_ROUTED:-}" != "$COMMAND" ]] || return 0
  jira_refuse_creation "\`$COMMAND\` goes through workflow-cli.sh, which applies the rules of ticket creation" "Run: $JIRA_WORKFLOW_CLI $COMMAND, with the same arguments"
}

# Reads the arguments ticket-rules.sh judged, exactly as it reads them: `alone` takes no value, `next` takes the next argument, `equal` also takes it after a
# `=`. Anything else is a title or a body there, `--drafting=new` for example, so it must be one here too: an option only this side saw would escape rule 8.
jira_read_creation() {
  local alone next equal name value usage words=()
  _json='' _type='' _title='' _body='' _file='' _parent='' _drafting='' _reason='' _milestone='' _labels=()
  case "$COMMAND" in
    create-ticket)
      alone='--json --ui --internal' next='--milestone --bypass-srs --drafting --body-file --complexity --nature' equal='--bypass-srs'
      usage='create-ticket <story|task|issue|spike> <title> [--body-file <file>] [--complexity <level>] [--nature <nature>] [--milestone <name>] [--ui] [--internal] [--drafting <new|update>] [--json]'
      ;;
    create-subtask)
      alone='--json --ui --internal' next='--milestone --bypass-srs --drafting --type' equal='--milestone --bypass-srs --type'
      usage='create-subtask <parent> <title> [body] [--type <story|task|issue>] [--milestone <name>] [--ui] [--internal] [--drafting <new|update>] [--json]'
      _type=story
      ;;
    *)
      alone='--json' next='--bypass-srs' equal='--bypass-srs'
      usage='create-epic <title> [body] [--json]'
      ;;
  esac
  while [[ $# -gt 0 ]]; do
    name="$1" value=''
    # No option holds a space, and a title may: it must not match two names of a list
    if [[ "$name" == --*=* && "${name%%=*}" != *[[:space:]]* && " $equal " == *" ${name%%=*} "* ]]; then
      value="${name#*=}" name="${name%%=*}"
      [[ -n "$value" ]] || jira_refuse_creation "$name takes a value"
    elif [[ "$name" == --* && "$name" != *[[:space:]]* && " $next " == *" $name "* ]]; then
      value="${2:-}"
      [[ -n "$value" ]] || jira_refuse_creation "$name takes a value"
      shift
    elif [[ "$name" != --* || "$name" == *[[:space:]]* || " $alone " != *" $name "* ]]; then
      # The rules read these as a text where the command has no such option: said, never left in a ticket as a text
      case "$name" in
        --ui) jira_refuse_creation "an Epic takes no --ui, since it goes to no review" "Mark the tickets under it." ;;
        --milestone | --milestone=*) jira_refuse_creation "create-epic takes no --milestone" "Create the Epic, then run: $JIRA_WORKFLOW_CLI milestone assign <epic> <name>" ;;
      esac
      words+=("$1")
      shift
      continue
    fi
    shift
    case "$name" in
      --json) _json=yes ;;
      --internal) _labels+=(internal) ;;
      --ui) _labels+=(ui) ;;
      --milestone) _milestone="$value" ;;
      --bypass-srs) _reason="$value" ;;
      --drafting) _drafting="srs:$value" _labels+=("srs:$value") ;;
      --body-file) _file="$value" ;;
      # Jira refuses a label with a space: a level is stored as set-complexity stores it
      --complexity) _labels+=("complexity:$value") ;;
      --nature) _labels+=("nature:$value") ;;
      --type) _type="$value" ;;
    esac
  done

  case "$COMMAND:${#words[@]}" in
    create-ticket:2) _type="${words[0]}" _title="${words[1]}" ;;
    create-subtask:[23]) _parent="${words[0]}" _title="${words[1]}" _body="${words[2]:-}" ;;
    create-epic:[12]) _type=epic _title="${words[0]}" _body="${words[1]:-}" ;;
    *) jira_die "usage: $JIRA_WORKFLOW_CLI $usage. Nothing was created." ;;
  esac
  case "$COMMAND:$_type" in
    create-ticket:story | create-ticket:task | create-ticket:issue | create-ticket:spike | create-subtask:story | create-subtask:task | create-subtask:issue | create-epic:epic) ;;
    create-*:epic) jira_refuse_creation "an Epic has no parent in Jira, and it is no ticket to deliver" "Run: $JIRA_WORKFLOW_CLI create-epic <title>" ;;
    *) jira_refuse_creation "that is not a type of ticket: write story, task, issue or, with create-ticket, spike" ;;
  esac
  for value in ${_labels[@]+"${_labels[@]}"}; do
    [[ "$value" != *[[:space:][:cntrl:]\"\\]* && ${#value} -le 255 ]] \
      || jira_refuse_creation "Jira takes no label with a space, and this adapter none with a quote, a backslash or more than 255 characters"
  done
}

# Two lines: "ok" and the title as JSON, or what is wrong with it. It is one line in Jira: what ends one becomes a space.
# shellcheck disable=SC2016
JIRA_TITLE_JQ='
  (gsub("[\\t\\n\\r\\x0b\\x0c\\x{2028}\\x{2029}]+"; " ") | text | sub("\\A +"; "") | sub(" +\\z"; "")) as $title
  | ($title | length + ([explode[] | select(. > 65535)] | length)) as $units
  | if any(explode[]; . == 65533) then "binary"
    elif $title | test("\\A[\\s\\x{ad}\\x{200c}\\x{200d}\\x{2060}]*\\z") then "blank"
    elif $units > $limit then "\($units)"
    else "ok\n" + ($title | tojson) end'

# Sets _title_json. A title of any length would be read slowly, so one that is far too long is not read.
jira_read_title() {
  local answer=''
  if [[ ${#_title} -le $((JIRA_TITLE_LIMIT * 8)) ]]; then
    answer="$(printf '%s' "$_title" | jq -Rrs --argjson limit "$JIRA_TITLE_LIMIT" "$JIRA_FACT_JQ $JIRA_ISSUE_JQ $JIRA_TITLE_JQ" 2>/dev/null)" || answer=''
  else
    answer="${#_title}"
  fi
  case "$answer" in
    $'ok\n"'*) _title_json="${answer#*$'\n'}" ;;
    blank) jira_refuse_creation "the title is empty" ;;
    binary) jira_refuse_creation "the title is not a text in UTF-8" ;;
    [1-9]*) jira_refuse_creation "the title is $answer characters long, and Jira takes $JIRA_TITLE_LIMIT at most" "Shorten it, and put the detail in the body." ;;
    *) jira_refuse_creation "the title could not be read (jq failed)" ;;
  esac
}

# The text of the ticket on stdout: the one given, else the default one, after the note of a drafting ticket. A file whose read fails here, after the check of
# jira_create_command, ends with a byte that is no UTF-8, so that a part of it is refused and never sent.
jira_creation_text() {
  [[ -z "$_drafting" ]] || jira_drafting_note "$_drafting"
  if [[ -n "$_file" ]]; then
    cat <"$_file" 2>/dev/null || printf '\377'
  elif [[ -n "$_body" ]]; then
    printf '%s\n' "$_body"
  elif [[ -n "$_drafting" ]]; then
    jira_drafting_body "$_drafting" "$_title"
  else
    jira_default_body "$_type" "$_title"
  fi
}

# ── The creation ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

# The body of the POST, from the facts on stdin. Its fields are the ones JIRA_ALWAYS_SENT names, so that `verify` and a creation cannot disagree.
# The two properties go with the issue, which is born with its type and its guarded status (live check L1 of #1579). If Jira did not keep them, take
# `properties` out of here and send each one with a PUT in jira_create_command, before the read back. A creation whose answer is lost could then no longer be
# found by its number, since the ticket would not hold it: jira_find_creation would find nothing, and the command would always say that a ticket may exist.
# shellcheck disable=SC2016
JIRA_CREATION_JQ='
  . as $in
  | {project: {key: $in.project}, issuetype: {id: $in.typeId}, summary: $in.title, description: $in.description,
      parent: (if $in.parent == null then null else {key: $in.parent} end)} as $values
  | ($in.sent.all + (if $in.typeId == $in.subtaskType then $in.sent.subtask elif $in.parent != null then ["parent"] else [] end)) as $names
  | {
      fields: (([$names[] | {key: ., value: ($values[.] // error("no value"))}] | from_entries) + (if $in.labels == [] then {} else {labels: $in.labels} end)
        + (if $in.version == null then {} else {fixVersions: [{id: $in.version}]} end)),
      properties: [{key: "sf", value: {type: $in.type, create: $in.create}}, {key: "sf.workflow", value: {status: $in.status, at: $in.at, by: "workflow-cli"}}]
    }'

# jira_search_creation <number>: the issue that was sent with this number, looked for once. Sets _id and _key, or returns 1.
# It is the one place that relies on the search giving a property and taking `created >= "-15m"` (live check L4 of #1579). If Jira did not, ask for the ids
# of the recent issues here, and read the property `sf` of each with jira_issue.
jira_search_creation() {
  local found
  # A search that fails ends its subshell only
  found="$(
    exec 2>/dev/null
    jira_end() { exit 1; }
    JIRA_DIE_JSON=''
    jira_search "project = \\\"$JIRA_KEY\\\" AND created >= \\\"-15m\\\"" '"project"' '' \
      "select((.properties.sf | objects | .create) == \"$1\") | {id: (.id | id), key: (.key | ticket)}" '"sf"'
    printf '%s' "$JIRA_FOUND" | jq -r '[.[][]] | unique | if length == 1 then "\(.[0].id) \(.[0].key)" else empty end'
  )" || found=''
  [[ "$found" == *" $JIRA_KEY-"* ]] || return 1
  _id="${found%% *}" _key="${found#* }"
}

# The same after an answer that was lost, for as long as the index may need: a search that fails is followed by another one
jira_find_creation() {
  local try from=$SECONDS
  for ((try = 1; try <= JIRA_FIND_TRIES; try++)); do
    [[ "$try" -eq 1 ]] || sleep "$JIRA_FIND_WAIT"
    [[ -z "${JIRA_STOPPED:-}" && $((SECONDS - from)) -lt "$JIRA_FIND_SECONDS" ]] || return 1
    ! jira_search_creation "$1" || return 0
  done
  return 1
}

# jira_level <type id>: "epic", "ticket", "subtask", or "none" for a type nobody mapped. By the ids of the mapping, never by a name
jira_level() {
  printf '%s' "$JIRA_MAPPING" | jq -r --arg id "$1" 'if .subtaskType == $id then "subtask" else [.types[] | select(.id == $id) | .logical] | if index("sf-epic") then "epic" elif length > 0 then "ticket" else "none" end end'
}

# What differs between the ticket Jira holds and the one that was asked, a word on each line after the kind of project and the type it reads as. $version is the
# id of its milestone, or null, and `milestones` comes from lib/milestones.sh.
# shellcheck disable=SC2016
JIRA_CREATED_JQ="$JIRA_DRIFT_JQ"'
  . as $issue
  | ('"$JIRA_TYPE_JQ"') as $read
  | (if $read == "" then "" else $read | fromjson | .name end) as $name
  | (.properties["sf.workflow"] | record) as $record
  | [ (.projectType | if IN("software", "business", "product_discovery") then . else "other" end), $name,
      (if .issuetype != $want.typeId or $name != $want.type then "type" else empty end),
      (if .parent.key != $want.parent then "parent" else empty end),
      (if logical_status(.status.id) != $want.status then "status" else empty end),
      (if $record == null or $record.status != $want.status then "record" else empty end),
      ($want.labels - [$issue.storedLabels[].stored] | .[] | "label " + .),
      (if $version != null and (.fixVersions | milestones | map(.id)) != [$version] then "milestone" else empty end) ]
  | join("\n")'

# Why the ticket has no SRS page, as a comment on it, as on GitHub. The ticket is there whatever becomes of it, so a failure is a notice.
jira_note_creation() {
  local text="$1" kind="$2"
  [[ -n "$text" ]] || return 0
  if [[ "$kind" != other ]] && (
    exec >/dev/null 2>&1
    JIRA_DIE_AGAIN='' JIRA_DIE_NEEDS=''
    jira_comment_body - < <(printf '%s\n' "$text")
    jira_own_links
    jira_send_comment "$_key"
  ); then
    return 0
  fi
  printf 'Notice: Jira did not confirm the comment that says why %s has no SRS page. If it is not on the ticket, add it by hand.\n' "$_key" >&2
}

# jira_no_inherited <why>
jira_no_inherited() {
  printf 'Notice: the new ticket takes no milestone from its parent %s: %s\nOnce it is there, put it in one with: %s milestone assign <ticket> <name>\n' "$_parent" "$1" "$JIRA_WORKFLOW_CLI" >&2
}

# Sets _version_id to the milestone of the ticket, or leaves it empty. One that was named and cannot be used ends the script. Nobody named the one of the parent
# (SF_TICKET_MILESTONE, which ticket-rules.sh read): when it cannot be used the ticket is created without it, and that is said.
jira_creation_version() {
  local answer _absent_code=2
  if [[ "$COMMAND" == create-subtask && -z "$_milestone" && -n "${SF_TICKET_MILESTONE:-}" ]]; then
    _inherited=yes
    answer="$(
      exec 2>&1
      ERR_RED='' ERR_NC=''
      jira_usable_version "$SF_TICKET_MILESTONE"
      printf '\n=%s\n%s\n%s' "$_version_id" "$_version_state" "$_version_name"
    )" || true
    if [[ "$answer" != *$'\n='[1-9]*$'\n'*$'\n'?* ]]; then
      jira_no_inherited "${answer#Error: }"
      return 0
    fi
    answer="${answer##*$'\n='}"
    _version_id="${answer%%$'\n'*}" _version_name="${answer##*$'\n'}"
    [[ "$answer" != *$'\nclosed\n'* ]] || _version_state=closed
  elif [[ -n "$_milestone" ]]; then
    JIRA_DIE_OUTCOME="Nothing was created."
    jira_usable_version "$_milestone"
    JIRA_DIE_OUTCOME=''
  fi
  [[ "$_version_state" != closed ]] || printf 'Notice: "%s" is released already.\n' "$_version_name" >&2
}

jira_create_command() {
  local _milestone _inherited='' _versions _version_id='' _version_name='' _version_state='' _version_archived version=null late='' also='' _cause
  local _json _type _title _body _file _parent _drafting _reason _labels _title_json _way _at _id='' _key='' _recent _sent=''
  local logical type_id subtask first at number read_as facts request said labels='' word answer note='' cause kind wrong=() lost=() steps='' unheld=''
  jira_routed_creation
  jira_read_creation "$@"
  if [[ -n "$_parent" ]]; then
    JIRA_DIE_NOTE="Nothing was created."
    JIRA_LEFT_CODE=2 jira_ticket_key "$_parent"
    JIRA_DIE_NOTE=''
  fi
  jira_need_mapping
  jira_project_needed
  logical="sf-$_type"
  type_id="$(jira_type_id "$logical" 2>&1)" || jira_refuse_creation "the project maps no Jira type for this ticket" "$type_id"
  jira_declared_types
  jira_read_title
  if [[ -n "$_file" ]]; then
    [[ -f "$_file" && -r "$_file" ]] && cat <"$_file" >/dev/null 2>&1 || jira_refuse_creation "the file of the body cannot be read"
  fi
  # Every refusal of the text says "Nothing was sent", and it is right: no call was made
  jira_convert_text - "$JIRA_DESCRIPTION_JQ described(tojson)" "the body of the ticket" < <(jira_creation_text)
  [[ "$_way" == ok && "$_body" == '{'* ]] || jira_refuse_creation "the body of the ticket could not be converted"

  subtask="$(printf '%s' "$JIRA_MAPPING" | jq -r .subtaskType)"
  # The first status of the workflow is the one a Jira workflow starts at: `verify` checks it
  first="$(printf '%s' "$JIRA_MAPPING" | jq -c '.statuses[0].logical')"
  jira_now || jira_refuse_creation "the date cannot be read, so the status could not be recorded"
  at="$_at"
  number="$(od -An -N16 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
  [[ "$number" =~ ^[0-9a-f]{32}$ && "$subtask" =~ ^[1-9][0-9]*$ && "$first" == '"'*'"' ]] || jira_refuse_creation "the creation could not be prepared"
  # jira_read_creation refused the labels JSON would need to escape
  for word in ${_labels[@]+"${_labels[@]}"}; do labels+=",\"$word\""; done

  jira_resolve_credentials
  jira_own_links
  if [[ -n "$_parent" ]]; then
    JIRA_DIE_NOTE="The parent $_parent was not read. Nothing was created."
    JIRA_LEFT_CODE=2
    jira_issue "$_parent" issuetype '' .issuetype
    JIRA_DIE_NOTE=''
    # From here on a ticket may exist, and exit 2 would say that nothing was sent
    JIRA_LEFT_CODE=1
    # A level-0 type under the Epic, the sub-task type under any other
    case "$(jira_level "$JIRA_ANSWER")" in
      epic) ;;
      ticket) type_id="$subtask" ;;
      subtask) jira_refuse_creation "$_parent is a sub-task, and a sub-task has no children in Jira" "Create the ticket under the parent of $_parent." ;;
      none) jira_refuse_creation "$_parent has a Jira issue type that workflow.jira does not map ($JIRA_ANSWER)" "Map it with \`sf workflow use <template>\`." ;;
      *) jira_refuse_creation "the type of $_parent could not be told (jq failed)" ;;
    esac
  fi

  # A type the project does not declare would be read back as another one, with the guards of that other one
  read_as="$(printf '%s' "{\"issuetype\":\"$type_id\",\"properties\":{\"sf\":{\"type\":\"$logical\"}}}" \
    | jq -r "$JIRA_MAPPING as \$mapping | $JIRA_DECLARED as \$declared | $JIRA_TYPE_JQ" | jq -r .name)" || read_as=''
  [[ "$read_as" == "$logical" ]] || jira_refuse_creation "the ticket would be read as ${read_as:-another type}, not as $logical" "Add $logical to workflow.issueTypes of .saasfoundry.json."

  jira_creation_version
  [[ -z "$_version_id" ]] || version="\"$_version_id\""

  facts="\"type\":\"$logical\",\"typeId\":\"$type_id\",\"parent\":$([[ -n "$_parent" ]] && printf '"%s"' "$_parent" || printf null),\"status\":$first,\"labels\":[${labels#,}]"
  request="$(printf '%s' "{$facts,\"version\":$version,\"project\":\"$JIRA_KEY\",\"subtaskType\":\"$subtask\",\"sent\":$JIRA_ALWAYS_SENT,\"title\":$_title_json,\"description\":$_body,\"create\":\"$number\",\"at\":\"$at\"}" \
    | jq -c "$JIRA_CREATION_JQ" 2>/dev/null)" && [[ "$request" == '{"fields":'* ]] || jira_refuse_creation "the creation could not be prepared (jq failed)"

  # A signal waits for the answer that is on its way: it may hold a key
  JIRA_STOPPED=''
  trap 'JIRA_STOPPED=yes' HUP INT TERM
  JIRA_DIE_OUTCOME="Nothing was created."
  JIRA_DIE_AGAIN="run the command again."
  JIRA_DIE_NEEDS="The account needs the Create issues permission, and a scoped token the scope write:jira-work. A field Jira names and the workflow does not send is required by the project: $JIRA_SELF verify says what to do."
  jira_sent_add "$number"
  jira_try POST /rest/api/3/issue "$request"
  # The create screen of a company-managed project may lack the field. A 400 created nothing, so the ticket can be sent without the milestone nobody named
  if [[ "$JIRA_STATUS" == 400 && "$version" != null ]] && printf '%s' "$JIRA_BODY" | jq -e '(.errors | objects | keys) == ["fixVersions"]' >/dev/null 2>&1; then
    if [[ -z "$_inherited" ]]; then
      JIRA_DIE_NOTE="Jira takes no milestone in a creation here. Create the ticket without --milestone, then run: $JIRA_WORKFLOW_CLI milestone assign <ticket> <name>"
      JIRA_DIE_AGAIN=''
    elif [[ -z "$JIRA_STOPPED" ]] && answer="$(printf '%s' "$request" | jq -c 'del(.fields.fixVersions)' 2>/dev/null)" && [[ "$answer" == '{"fields":'* ]]; then
      version=null late=yes
      jira_try POST /rest/api/3/issue "$answer"
    fi
  fi
  cause="${JIRA_CAUSE:-HTTP $JIRA_STATUS came back without the key of a ticket}"
  if [[ "$JIRA_STATUS" == 201 ]]; then
    answer="$(printf '%s' "$JIRA_BODY" | jq -rs "$JIRA_FACT_JQ $JIRA_ISSUE_JQ"'if length == 1 then .[0] | "\(.id | id) \(.key | ticket)" else error("shape") end' 2>/dev/null)" || answer=''
    [[ "$answer" != *" $JIRA_KEY-"* ]] || _id="${answer%% *}" _key="${answer#* }"
  fi
  if [[ -z "$_key" ]]; then
    case "$JIRA_STATUS:$cause" in
      # Not known. They come before the refusals
      408:* | 409:*) ;;
      429:*) jira_sent_answered; jira_die "$cause" ;;
      4??:*) jira_sent_answered; jira_fail_status ;;
      # No connection was made, so nothing was sent
      :*"(curl exit "[567]")") jira_sent_answered; jira_die "$cause" ;;
    esac
    JIRA_DIE_OUTCOME="A ticket may exist: Jira did not say whether it created one, and it is not sent again."
    JIRA_DIE_NOTE="Look for it before you run the command again, in Jira or with the command below. Jira can take some minutes to show a new ticket."
    [[ -n "$_sent" && -s "$_sent" ]] || JIRA_DIE_NOTE+=" It could not be noted in the Git folder of this clone, so sf srs spawn would not know of it either."
    JIRA_DIE_AGAIN="run: $JIRA_WORKFLOW_CLI list"
    [[ -z "$JIRA_STOPPED" ]] || jira_die "interrupted"
    printf 'Notice: Jira did not confirm the creation (%s). The ticket is looked for, for up to 30 seconds.\n' "$cause" >&2
    jira_find_creation "$number" || jira_die "$([[ -z "$JIRA_STOPPED" ]] && printf '%s' "$cause" || printf interrupted)"
    JIRA_STATUS=201
  fi

  # The ticket exists. Its key first, whatever comes next
  case "$COMMAND" in
    create-ticket) said="✓ Ticket $_key created" ;;
    create-subtask) said="✓ Subtask $_key linked to parent $_parent" ;;
    *) said="✓ Epic $_key created" ;;
  esac
  JIRA_DIE_OUTCOME="$_key exists, and it was not checked. Do not create it again."
  JIRA_DIE_NOTE="The command below checks its status, and writes what is missing of its record."
  first="${first#\"}" first="${first%\"}"
  jira_move_again "$_key" "$first"
  trap '' PIPE
  # /dev/null counts as closed: `env` of Ubuntu 26.04, which starts this script, opens it in place of a closed stdout, and the write then succeeds
  if [[ /dev/fd/1 -ef /dev/null ]]; then
    false
  elif [[ -n "$_json" ]]; then
    printf '{"ticket":"%s","url":null}\n' "$_key" 2>/dev/null
  else
    printf '%b%s%b\n' "$GREEN" "$said" "$NC" 2>/dev/null
  fi || printf 'Notice: nobody reads stdout. %s\n' "$said" >&2
  # The note of what was sent stays when the ticket could not be noted: the next spawn then looks for it by its number
  if jira_recent_add "$_id" "$_key"; then
    jira_sent_answered
  else
    printf 'Notice: %s could not be noted in the Git folder of this clone (is the disk full, or the folder read-only?). For some minutes list-incomplete-children and sf srs spawn can miss it: look in Jira before you close its parent, or spawn again.\n' "$_key" >&2
  fi
  if [[ -n "$_reason" ]]; then
    note="Created without an SRS source (\`--bypass-srs\`). Reason: $_reason"
  elif [[ -n "${SF_TICKET_SRS_EXEMPT:-}" ]]; then
    note="a kind the SRS ticket gate of this project exempts (\`sf srs ticket-gate status\`)"
    [[ "$SF_TICKET_SRS_EXEMPT" != spike ]] || note="an idea to explore needs no SRS page"
    note="Created without an SRS source: \`srs-exempt: $SF_TICKET_SRS_EXEMPT\`, $note."
  fi
  [[ -z "$note" ]] || JIRA_DIE_NOTE="The comment that says why it has no SRS page is not on it: add it by hand. $JIRA_DIE_NOTE"
  JIRA_DIE_NEEDS="The account needs the Browse projects permission, and a scoped token the scope read:jira-work."
  [[ -z "$JIRA_STOPPED" ]] || jira_die "interrupted"
  trap 'jira_die "interrupted"' HUP INT TERM

  [[ "$version" == null ]] || also=,fixVersions
  jira_issue "$_key" "issuetype,parent,status,labels$also" sf,sf.workflow \
    "$JIRA_MILESTONES_JQ $JIRA_MAPPING as \$mapping | $JIRA_DECLARED as \$declared | {$facts} as \$want | $version as \$version | $JIRA_CREATED_JQ"
  { IFS= read -r kind; IFS= read -r read_as; } < <(printf '%s\n' "$JIRA_ANSWER")
  while IFS= read -r word; do
    case "$word" in
      type) wrong+=("its type reads as '${read_as:-none of the workflow}', not as '$logical'") lost+=(type) ;;
      parent) wrong+=("its parent is not the one that was asked") lost+=(parent) ;;
      status) wrong+=("its status is not '$first', the first one of the workflow") unheld=yes ;;
      record) wrong+=("it has no record of its status, so it reads as moved outside the workflow") unheld=yes ;;
      'label complexity:'*) wrong+=("it lacks the label ${word#label }") steps+="Run: $JIRA_WORKFLOW_CLI retag $_key ${word#label complexity:}"$'\n' ;;
      'label ui') wrong+=("it lacks the label ui") steps+="Run: $JIRA_WORKFLOW_CLI set-ui $_key"$'\n' ;;
      # A nature decides which guards a ticket goes through
      'label nature:'*) wrong+=("it lacks the label ${word#label }") steps+="Ask the developer to add the label ${word#label } in Jira."$'\n' ;;
      'label '*) wrong+=("it lacks the label ${word#label }") steps+="Add the label ${word#label } in Jira."$'\n' ;;
      milestone)
        version=null
        wrong+=("it is not in the milestone \"$_version_name\"") steps+="Run: $JIRA_WORKFLOW_CLI milestone assign $_key <name>"$'\n'
        ;;
    esac
  done < <(printf '%s\n' "$JIRA_ANSWER" | tail -n +3)
  if [[ -n "$late" ]]; then
    if (
      exec >/dev/null 2>&1
      jira_put_in_version "$_key"
    ); then
      version="$_version_id"
    else
      jira_no_inherited "Jira took $_key without \"$_version_name\", and did not confirm it afterwards."
    fi
  fi
  # With --json, stdout is the ticket alone
  [[ "$version" == null || -n "$_json" ]] || printf '%b✓ %s → milestone "%s"%s%b\n' "$GREEN" "$_key" "$_version_name" "${_inherited:+ (inherited from $_parent)}" "$NC" 2>/dev/null || :
  jira_note_creation "$note" "$kind"
  trap - HUP INT TERM PIPE
  [[ ${#wrong[@]} -gt 0 ]] || return 0

  JIRA_DIE_OUTCOME="$_key exists, and it is not as it was asked. Do not create it again."
  [[ ${#lost[@]} -eq 0 ]] || steps="Set its $(jira_joined "${lost[@]}") right in Jira, or delete $_key there: no command of the workflow does it."$'\n'"$steps"
  JIRA_DIE_NOTE="${steps%$'\n'}"
  [[ -n "$unheld" ]] || JIRA_DIE_AGAIN=''
  jira_die "$(jira_joined "${wrong[@]}")"
}

jira_joined() {
  local all
  all="$(printf '%s, ' "$@")"
  printf '%s' "${all%, }"
}

# ── The parent of a ticket ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

# jira_parent_body <parent, empty for none>: the body of the PUT, the one place that says how a parent is set and taken away. On a real site, of both kinds of
# project, the `update` forms (`set` of `none` or of null, `remove`) answer 204 and change nothing: a 204 is never believed (live check L5 of #1579).
jira_parent_body() {
  if [[ -n "$1" ]]; then
    printf '{"fields":{"parent":{"key":"%s"}}}' "$1"
  else
    printf '{"fields":{"parent":null}}'
  fi
}

# jira_read_link <ticket>: sets _type_id to its Jira type and _under to the key of its parent, empty for none
jira_read_link() {
  jira_issue "$1" issuetype,parent '' '.issuetype + " " + (.parent.key // "")'
  _type_id="${JIRA_ANSWER%% *}" _under="${JIRA_ANSWER#* }"
}

# jira_refuse_link <why> [what to do]: before anything is sent
jira_refuse_link() {
  JIRA_DIE_NOTE="${2:-}"
  jira_die "$1. Nothing was changed." 2
}

# jira_write_parent <ticket> <parent, empty for none> <what is asked>: one PUT, then the ticket is read back, which alone says what became of it
jira_write_parent() {
  local ticket="$1" wanted="$2" asked="$3" cause
  jira_may_have_written "it is not known whether $ticket was $asked."
  # Exit 2 would say that nothing was sent
  JIRA_LEFT_CODE=1
  JIRA_DIE_NOTE="The command below reads $ticket first, so running it again is safe."
  JIRA_DIE_NEEDS="The account needs the Edit issues permission, and a scoped token the scope write:jira-work."
  jira_try PUT "/rest/api/3/issue/$ticket" "$(jira_parent_body "$wanted")"
  cause="${JIRA_CAUSE:-HTTP $JIRA_STATUS}"
  case "$JIRA_STATUS" in
    2??) ;;
    # Neither says whether it was done
    408 | 409 | 5?? | '') printf 'Notice: Jira did not confirm it (%s). %s is read again.\n' "$cause" "$ticket" >&2 ;;
    *)
      JIRA_DIE_OUTCOME="$ticket was not $asked."
      [[ -z "$JIRA_CAUSE" ]] || jira_die "$JIRA_CAUSE"
      jira_fail_status
      ;;
  esac
  jira_read_link "$ticket"
  if [[ "$_under" != "$wanted" ]]; then
    JIRA_DIE_OUTCOME="$ticket was not $asked."
    jira_die "Jira was sent the change (${cause}) and $ticket is ${_under:+under }${_under:-under no parent}"
  fi
  trap - HUP INT TERM
}

# `link-subtask` and `unlink-subtask` <parent> <child>. A ticket under another parent is refused: work never moves from one Epic to another in silence
jira_link_command() {
  local parent child level held _type_id _under
  [[ $# -eq 2 ]] || jira_die "usage: jira-cli.sh $COMMAND <parent> <child>"
  parent="$1" child="$2"
  JIRA_LEFT_CODE=2
  jira_ticket_key "$parent"
  jira_ticket_key "$child"
  jira_need_mapping
  JIRA_DIE_AGAIN="run: $JIRA_WORKFLOW_CLI $COMMAND $parent $child"
  JIRA_DIE_NEEDS="The account needs the Browse projects permission, and a scoped token the scope read:jira-work."
  jira_resolve_credentials
  jira_read_link "$child"
  level="$(jira_level "$_type_id")" || level=''
  JIRA_DIE_AGAIN=''
  if [[ "$COMMAND" == unlink-subtask ]]; then
    if [[ -z "$_under" ]]; then
      printf '%b✓ Subtask %s is not linked to parent %s%b\n' "$GREEN" "$child" "$parent" "$NC"
      return 0
    fi
    [[ "$_under" == "$parent" ]] || jira_refuse_link "$child belongs to parent $_under, not $parent, so it is not unlinked"
    [[ "$level" != subtask ]] || jira_refuse_link "$child is a sub-task, and Jira keeps none without a parent" "Delete it in Jira, or turn it there into a ticket of its own."
    JIRA_DIE_AGAIN="run: $JIRA_WORKFLOW_CLI $COMMAND $parent $child"
    jira_write_parent "$child" '' "unlinked from $parent"
    printf '%b✓ Subtask %s unlinked from parent %s%b\n' "$GREEN" "$child" "$parent" "$NC"
    return 0
  fi

  if [[ "$_under" == "$parent" ]]; then
    printf '%b✓ Subtask %s is already linked to parent %s%b\n' "$GREEN" "$child" "$parent" "$NC"
    return 0
  fi
  held="$_under"
  if [[ -n "$held" ]] && [[ "$level" == epic || "$level" == subtask || "$held" != "$JIRA_KEY"-* ]]; then
    jira_refuse_link "$child already belongs to parent $held, and it is not moved to another one" "If it must move, move it in Jira."
  fi
  case "$level" in
    ticket) ;;
    epic) jira_refuse_link "$child is an Epic, and an Epic has no parent in Jira" ;;
    # Asked to, a company-managed project moves a sub-task under an Epic with a 204: this refusal is all that stops it
    subtask) jira_refuse_link "$child is a sub-task, and Jira gives it a parent only when it is created" "Set its parent in Jira." ;;
    none) jira_refuse_link "$child has a Jira issue type that workflow.jira does not map ($_type_id)" "Map it with \`sf workflow use <template>\`." ;;
    *) jira_refuse_link "the type of $child could not be told (jq failed)" ;;
  esac
  # The parent is read before a move is told: taken out first, the ticket would stay with no parent when this one cannot take it
  JIRA_DIE_NOTE="${held:+$child belongs to parent $held. }Nothing was changed."
  jira_read_link "$parent"
  [[ "$(jira_level "$_type_id")" == epic ]] || jira_refuse_link "${held:+$child already belongs to parent $held, and }$parent is not an Epic, and Jira puts an existing ticket under an Epic only" "Name an Epic, or create a sub-task: $JIRA_WORKFLOW_CLI create-subtask $parent <title>"
  [[ -z "$held" ]] || jira_refuse_link "$child already belongs to parent $held, and it is not moved to another one" \
    "If it must move, run: $JIRA_WORKFLOW_CLI unlink-subtask $held $child"$'\n'"Then run: $JIRA_WORKFLOW_CLI link-subtask $parent $child"
  JIRA_DIE_AGAIN="run: $JIRA_WORKFLOW_CLI $COMMAND $parent $child"
  jira_write_parent "$child" "$parent" "linked to $parent"
  printf '%b✓ Subtask %s linked to parent %s%b\n' "$GREEN" "$child" "$parent" "$NC"
}

# As github-projects-cli.sh answers for a ticket that is on its board: --status, the column to add it to, is then not used
jira_add_to_project() {
  local json='' ticket='' status
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --json) json=yes ;;
      --status)
        [[ -n "${2:-}" ]] || jira_die "--status takes a status"
        shift
        ;;
      *)
        [[ -z "$ticket" && "$1" != --* ]] || jira_die "usage: jira-cli.sh add-to-project <ticket> [--status <status>] [--json]"
        ticket="$1"
        ;;
    esac
    shift
  done
  [[ -n "$ticket" ]] || jira_die "usage: jira-cli.sh add-to-project <ticket> [--status <status>] [--json]"
  JIRA_LEFT_CODE=2
  jira_ticket_key "$ticket"
  jira_need_mapping
  jira_resolve_credentials
  jira_issue "$ticket" status '' "$JIRA_MAPPING as \$mapping | $JIRA_DRIFT_JQ (logical_status(.status.id) | if . == \"\" then null else . end) // \"not mapped: \(.status.id)\" | tojson"
  if [[ -n "$json" ]]; then
    printf '{"ticket":"%s","action":"kept","status":%s}\n' "$ticket" "$JIRA_ANSWER"
    return 0
  fi
  status="$(printf '%s' "$JIRA_ANSWER" | jq -r .)"
  printf '%b✓ Ticket %s is already in project %s (status kept: %s)%b\n' "$GREEN" "$ticket" "$JIRA_KEY" "$status" "$NC"
}
