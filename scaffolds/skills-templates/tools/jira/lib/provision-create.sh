# The creation of a Jira project and its removal (FR-BRD-007, #1581). Sourced by jira-cli.sh after lib/provision.sh.
#
#   jira_provision_create <key> <name> <statuses>   one POST, then the workflow (lib/provision-workflow.sh), then one line that says what is there
#
# What a run promises:
# - The project is created by one POST, never sent again. When its answer is lost, the project is looked for by its key, and is ours only with the text this
#   run wrote in its description: that text holds a random number, and the creation itself writes it.
# - A project is removed by the run that created it and by nothing else: no option, no file and no later run does it. It is removed only while its workflow is
#   not in place, only when six facts read right before all hold (jira_provision_undo), by its id, once, and to the trash of Jira, never for good.
# - A signal removes nothing. Whatever stops the run, the message names the project it leaves.
# Every function here reads the variables of jira_provision_create. Nothing of an answer is printed but ids and the names of refused fields: an answer can
# hold the name of somebody else's project. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

JIRA_PROVISION_TEMPLATE=com.pyxis.greenhopper.jira:gh-simplified-agility-kanban
# How the description of a project starts until it is whole
JIRA_PROVISION_MARK='SaaSFoundry is setting up this project.'
# How long after its creation a project may still be written by the steps that build it, and removed: the clock tells a laptop that slept
JIRA_PROVISION_SECONDS=600
JIRA_PROVISION_OLD='the creation was sent more than 10 minutes ago, or the clock of this computer changed'
# How often and how long a creation whose answer was lost is looked for, and a busy Jira is asked again
JIRA_PROVISION_WAIT=3
JIRA_PROVISION_PATIENCE=60

# ── What is said ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

# jira_provision_report <outcome>: the answer of --json. `created` is a whole project, `removed` one in the trash, `left` one that is there and not finished,
# `unknown` one that may be there, `nothing` none. `exists` is one an earlier run created: this one created none (lib/provision.sh). Every value is an id, a key, a status of a preset or a text of this file: none needs to be escaped.
jira_provision_report() {
  local project=null removed=null left=null
  [[ -z "$_id" ]] || project="{\"id\":\"$_id\",\"key\":\"$_key\"}"
  case "$1" in
    removed) removed="\"$_key\"" ;;
    left | unknown) left="\"$_key\"" ;;
    exists) [[ -z "$_unfinished" ]] || left="\"$_key\"" ;;
  esac
  printf '{"provisionVersion":1,"outcome":"%s","project":%s,"statuses":[%s],"removed":%s,"left":%s,"warnings":[%s]}' \
    "$1" "$project" "$_made" "$removed" "$left" "${_warnings#,}"
}

# jira_provision_now <outcome> <what became of the project>: what a run that ends here, whatever ends it, says beside its error
jira_provision_now() {
  local nl=$'\n'
  _note="$2"
  # With what a run that is cut would otherwise not say: the statuses of the site nobody compared, and the warnings so far
  JIRA_DIE_NOTE="$2"
  [[ -z "$_unchecked" ]] || JIRA_DIE_NOTE+="$nl$_unchecked"
  [[ -z "$_said" ]] || JIRA_DIE_NOTE+="$nl${_said%"$nl"}"
  [[ -z "$_json" ]] || JIRA_DIE_JSON="$(jira_provision_report "$1")"
}

# On stderr, one line for each step: a run takes up to a minute
jira_provision_step() {
  printf '%s\n' "- $1" >&2
}

# A step that failed once the project is good: it is said, and the run goes on. <name> <what is wrong> <what to do>
jira_provision_warn() {
  _warnings+=",{\"name\":\"$1\",\"detail\":\"$2\",\"remediation\":\"$3\"}"
  _said+="! $2."$'\n'"  $3"$'\n'
  jira_provision_now left "$_note"
}

# Why the last request failed, in words that hold nothing of the answer but field names
jira_provision_cause() {
  local said
  if [[ -n "$JIRA_CAUSE" ]]; then
    printf '%s' "$JIRA_CAUSE"
  elif [[ "$JIRA_STATUS" == 2?? ]]; then
    printf 'Jira gave an answer that cannot be read (HTTP %s)' "$JIRA_STATUS"
  elif [[ "$JIRA_STATUS" == 409 ]]; then
    printf 'Jira was busy with another change of statuses or workflows (HTTP 409)'
  else
    said="$(
      JIRA_DIE_OUTCOME='' JIRA_DIE_NOTE='' JIRA_DIE_JSON='' JIRA_DIE_AGAIN='' ERR_RED='' ERR_NC=''
      jira_fail_status 2>&1
    )"
    printf '%s' "${said#Error: }"
    [[ "$_jira_kind" != scoped || ("$JIRA_STATUS" != 401 && "$JIRA_STATUS" != 403) ]] || printf '. A scoped token needs manage:jira-project and manage:jira-configuration'
  fi
}

# ── The requests: none ends the script, since something may have to be undone ──────────────────────────────────────────────────────────────────────────

# jira_provision_fact <filter> <method> <path> [json]: a read cut by the filter. Sets JIRA_FACT to its result, or returns 1 with the reason in JIRA_CAUSE.
jira_provision_fact() {
  local _jira_returns=yes
  JIRA_CAUSE='' JIRA_STATUS=''
  jira_fact "$@"
  if [[ "$JIRA_FACT" == *',"data":'* ]]; then
    JIRA_FACT="${JIRA_FACT#*,\"data\":}"
    JIRA_FACT="${JIRA_FACT%\}}"
    return 0
  fi
  JIRA_FACT=''
  JIRA_CAUSE="$(jira_provision_cause)"
  return 1
}

# jira_provision_write <method> <path> [json] [prepare]: a write after the creation. With a 409 or a 429 Jira did nothing: it is sent again, for a minute.
# The waits are here and not in jira_request, because what allowed the write may not hold after one: `prepare` runs before every try, reads what it needs
# again, and sets _body or returns 1 with JIRA_CAUSE. Leaves the answer in JIRA_BODY, or returns 1 with the reason in JIRA_CAUSE.
jira_provision_write() {
  local waited=0 from=$SECONDS retries=0 delay _body="${3:-}"
  while :; do
    [[ -z "${4:-}" ]] || "$4" || return 1
    # Right before each try, and after every wait and every read
    if [[ -n "$JIRA_STOPPED" ]]; then
      JIRA_CAUSE=interrupted
      return 1
    fi
    if [[ -n "$_building" ]] && ! jira_provision_young; then
      JIRA_CAUSE="$JIRA_PROVISION_OLD"
      return 1
    fi
    JIRA_ONCE=yes
    jira_try "$1" "$2" "$_body"
    JIRA_ONCE=''
    case "$JIRA_STATUS" in
      2??) return 0 ;;
      409) delay="$JIRA_PROVISION_WAIT" JIRA_CAUSE='' ;;
      429)
        retries=$((retries + 1))
        delay="$(jira_retry_delay "$retries")"
        JIRA_CAUSE='Jira is rate limiting (HTTP 429)'
        [[ "$retries" -le "$JIRA_MAX_RETRIES" ]] || return 1
        ;;
      *) break ;;
    esac
    [[ $((waited + delay)) -le "$JIRA_PROVISION_PATIENCE" && $((SECONDS - from)) -lt "$JIRA_PROVISION_PATIENCE" ]] || break
    [[ -n "$JIRA_STOPPED" ]] || sleep "$delay"
    waited=$((waited + delay))
  done
  JIRA_CAUSE="$(jira_provision_cause)"
  return 1
}

# Whether the creation was sent less than ten minutes ago. A clock that went back does not tell, so it is no.
jira_provision_young() {
  local now
  now="$(date +%s)" && [[ "$now" =~ ^[0-9]+$ && "$now" -ge "$_sent" && $((now - _sent)) -lt "$JIRA_PROVISION_SECONDS" ]]
}

# ── The removal ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

# Which fact of the project does not hold, or `ours`. Compared here, and never printed: the project may be somebody else's by now.
jira_provision_ours_jq() {
  printf 'if (.id | id) != "%s" then "id" elif .key != "%s" then "key" elif .description != "%s" then "description"
    elif .style != "next-gen" or (.archived // false) != false or (.deleted // false) != false then "kind" else "ours" end' "$_id" "$_key" "$_mark"
}

# Moves the project to the trash when the six facts hold, read again right before. Sets _removed (yes | no | unknown) and _why.
jira_provision_undo() {
  local reads=1 refused=''
  _removed=no
  # 1. The id came from the answer to the creation, or from the project that holds the text of this run
  if [[ -z "$_id" ]]; then _why="its id is not known"; return 0; fi
  if [[ -n "$JIRA_STOPPED" ]]; then _why="the command was interrupted"; return 0; fi
  # 2. No ticket. An answer that is not a whole, empty list counts as one
  if ! jira_provision_fact 'if (.warnings // []) == [] and .isLast == true and .nextPageToken == null then .issues | shape("array") | length else error("shape") end' \
    POST /rest/api/3/search/jql "{\"jql\":\"project = $_id\",\"fields\":[\"id\"],\"maxResults\":1}"; then
    _why="Jira did not say whether it holds a ticket ($JIRA_CAUSE)"
    return 0
  fi
  if [[ "$JIRA_FACT" != 0 ]]; then _why="it holds a ticket"; return 0; fi
  # 3 to 5. The project of this id has the key and the description of this run, and is of the kind it created
  if ! jira_provision_fact "$(jira_provision_ours_jq)" GET "/rest/api/3/project/$_id"; then
    _why="it could not be read again ($JIRA_CAUSE)"
    return 0
  fi
  case "$JIRA_FACT" in
    '"ours"') ;;
    '"key"') _why="its key was changed"; return 0 ;;
    '"description"') _why="its description is not the one this run wrote"; return 0 ;;
    *) _why="it is not the project this run created"; return 0 ;;
  esac
  # 6. Right before the removal: the reads above may have waited, and the computer may have slept
  if ! jira_provision_young; then _why="it was created more than 10 minutes ago, or the clock of this computer changed"; return 0; fi
  if [[ -n "$JIRA_STOPPED" ]]; then _why="the command was interrupted"; return 0; fi

  jira_provision_step "Move $_key to the trash of Jira"
  if jira_try DELETE "/rest/api/3/project/$_id?enableUndo=true" && [[ "$JIRA_STATUS" == 2?? ]]; then
    # Jira can accept a write and change nothing: the project is read, a few times
    _removed=unknown _why="Jira accepted the removal, and it was not seen" reads=4
  else
    _why="$(jira_provision_cause)"
    # A refusal is an answer. Without one, a project that is still there may leave a moment later
    case "$JIRA_STATUS" in
      408) _removed=unknown ;;
      404) ;;
      4??) refused=yes ;;
      *) _removed=unknown ;;
    esac
  fi
  # Never sent again. Its statuses and its workflow still answer from the trash, so only the project itself tells
  while :; do
    # shellcheck disable=SC2016
    if jira_provision_fact 'if (.id | id) == $project then .deleted == true else error("shape") end' GET "/rest/api/3/project/$_id"; then
      [[ "$JIRA_FACT" != true ]] || _removed=yes
    # After a refusal it says that the account does not see the project any more, not that it left
    elif [[ "$JIRA_STATUS" == 404 && -z "$refused" ]]; then
      _removed=yes
    else
      _removed=unknown
    fi
    reads=$((reads - 1))
    [[ "$_removed" != yes && "$reads" -gt 0 ]] || return 0
    sleep "$JIRA_PROVISION_WAIT"
  done
}

# jira_provision_fail <what could not be done> [cause]: undoes what may be undone, says what is left, and ends the run. Only before the workflow is in place.
jira_provision_fail() {
  local what="$1" cause="${2:-$JIRA_CAUSE}" first='' _removed _why='' delete
  jira_provision_now left "Project $_key is still there, and it is not finished. Look at it in Jira."
  # Set by lib/provision-workflow.sh once the workflow was written: a change to a status of the whole site is the first thing to say
  if [[ -z "$JIRA_STOPPED" ]]; then
    first="$(jira_provision_shared_changed)"
    _unchecked=''
  fi
  # Before the removal, which jq can end at once
  JIRA_DIE_OUTCOME="$first$what"
  jira_provision_now left "$_note"
  jira_provision_undo
  # The signal can have cut the read that then failed: it is the reason, whatever that read said
  [[ -z "$JIRA_STOPPED" ]] || cause=interrupted _why="the command was interrupted"
  delete="If nobody uses it, delete it in Jira: Space settings, then Delete space."
  case "$_removed" in
    yes)
      jira_provision_now removed "Project $_key was moved to the trash of Jira, with its workflow and the statuses made for it. An administrator can restore it for 60 days.
Its key stays taken until then: use another key, or delete the project for good in the trash first."
      ;;
    no) jira_provision_now left "Project $_key is still there, and it is not finished, because $_why. Nothing was removed. $delete" ;;
    *) jira_provision_now unknown "Project $_key may still be there: Jira did not confirm that it went to the trash ($_why). Look in Jira, in the spaces and in the trash. $delete" ;;
  esac
  jira_die "$cause"
}

# ── The creation ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

# The project that holds the key, after an answer that was lost. Sets _id when it is ours, and returns 1 with the reason in _why when it is not or was not seen.
jira_provision_find() {
  local waited=0 from=$SECONDS filter
  filter="$(printf '{id: (.id | id), key: (.key | shape("string") == "%s"), ours: (.description == "%s")} | "\\(.id) \\(.key) \\(.ours)"' "$_key" "$_mark")"
  while :; do
    if [[ -n "$JIRA_STOPPED" ]]; then _why=interrupted; return 1; fi
    if jira_provision_fact "$filter" GET "/rest/api/3/project/$_key"; then
      JIRA_FACT="${JIRA_FACT//\"/}"
      case "$JIRA_FACT" in
        *' true true') _id="${JIRA_FACT%% *}"; return 0 ;;
        # Jira answers a former key with the project that had it. Neither this one nor one with another text is known to be ours
        *) _why=other; return 1 ;;
      esac
    fi
    [[ "$waited" -lt "$JIRA_PROVISION_PATIENCE" && $((SECONDS - from)) -lt "$JIRA_PROVISION_PATIENCE" ]] || break
    sleep "$JIRA_PROVISION_WAIT"
    waited=$((waited + JIRA_PROVISION_WAIT))
  done
  _why=''
  return 1
}

jira_provision_create() {
  local _key="$1" _name="$2" _statuses="$3" _id='' _made='' _warnings='' _said='' _why='' _mark _sent number body answer cause
  # Until the workflow is in place; what a run says of the statuses of the site while they are not compared; what became of the project
  local _building=yes _unchecked='' _note=''
  number="$(od -An -N16 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
  [[ "$number" =~ ^[0-9a-f]{32}$ ]] || jira_die "the creation could not be prepared (no random number)"
  _mark="$JIRA_PROVISION_MARK Please do not use it yet. Run $number"
  body="$(printf '%s' "$_name" | jq -Rs . 2>/dev/null)" && [[ "$body" == '"'*'"' ]] || jira_die "the creation could not be prepared (jq failed)"
  body="{\"key\":\"$_key\",\"name\":$body,\"description\":\"$_mark\",\"projectTypeKey\":\"software\",\"projectTemplateKey\":\"$JIRA_PROVISION_TEMPLATE\",\"leadAccountId\":$_lead}"
  _sent="$(date +%s)" && [[ "$_sent" =~ ^[0-9]+$ ]] || jira_die "the creation could not be prepared (the date cannot be read)"

  jira_use_account setup
  # A signal waits for the answer that is on its way: it may hold the id of a project. From here on it removes nothing
  JIRA_STOPPED=''
  trap 'JIRA_STOPPED=yes' HUP INT TERM
  # A reader that left does not end a run that has something to undo
  trap '' PIPE
  jira_provision_step "Create project $_key"
  [[ -z "$JIRA_STOPPED" ]] || jira_die interrupted
  jira_try POST /rest/api/3/project "$body"
  cause="${JIRA_CAUSE:-HTTP $JIRA_STATUS came back without the id of the project}"
  if [[ "$JIRA_STATUS" == 2?? ]]; then
    answer="$(printf '%s' "$JIRA_BODY" | jq -rs "$JIRA_FACT_JQ"'if length == 1 then .[0] | "\(.id | tostring | id) \(.key | shape("string"))" else error("shape") end' 2>/dev/null)" || answer=''
    [[ "$answer" != *" $_key" ]] || _id="${answer%% *}"
  fi
  if [[ -z "$_id" ]]; then
    case "$JIRA_STATUS:$cause" in
      # Not known. They come before the refusals
      408:* | 409:*) ;;
      429:*) jira_die "$cause" ;;
      4??:*) jira_die "$(jira_provision_cause)" ;;
      # No connection was made, so nothing was sent
      :*"(curl exit "[567]")") jira_die "$cause" ;;
    esac
    jira_provision_now unknown "A project $_key may exist: Jira did not say whether it created one, and it is not sent again. Nothing was removed.
Look for it in Jira before you run this again."
    [[ -n "$JIRA_STOPPED" ]] || printf 'Notice: Jira did not confirm the creation (%s). The project is looked for, for up to a minute.\n' "$cause" >&2
    if ! jira_provision_find; then
      case "$_why" in
        interrupted) jira_die interrupted ;;
        other)
          jira_provision_now unknown "The key $_key belongs to a project that does not hold the mark of this run: it is somebody else's, or it was changed since. It was not touched.
Look at it in Jira before you run this again, or take another key."
          jira_die "$cause"
          ;;
        *) jira_die "$cause" ;;
      esac
    fi
  fi

  JIRA_PROJECT_ID="$_id"
  jira_provision_now left "Project $_key was created, and it is not finished. Nothing was removed. Look at it in Jira."
  jira_provision_build
}

# Before each step that writes in the project, until its workflow is in place: a run that was stopped, or that slept, goes no further
jira_provision_next() {
  [[ -z "$JIRA_STOPPED" ]] || jira_provision_fail "The project could not be set up" interrupted
  jira_provision_young || jira_provision_fail "The project could not be set up" "$JIRA_PROVISION_OLD"
  jira_provision_step "$1"
}
