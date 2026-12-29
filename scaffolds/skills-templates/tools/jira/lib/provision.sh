# The creation of a Jira project that carries the workflow (FR-BRD-007, #1581). Sourced by jira-cli.sh after lib/project.sh.
#
#   jira_provision --name <name> --account <setup account> [--dry-run] [--json]     `provision`: the checks, then the creation (lib/provision-create.sh), or
#                                                                                   with --dry-run every call it would send (with --json, the answer only)
#
# This file only reads: it sends six kinds of GET and nothing else. A run without --dry-run is refused before any credentials are read, but with the marker
# SF_WORKFLOW_ROUTED=provision, which stands for a person who said yes on a terminal. `sf workflow use --create-project` alone sets it, after that yes.
# Two accounts take part. The setup one, named by --account, has administration rights and is read from its own entry only, never from the environment or a
# .env. The daily one is skillsAccounts.jira, read as for every other command. A message names them by their label, and never tells the site.
# Exit 2 is a refusal, with what to do; exit 1 is an answer Jira did not give. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

# A refusal: what is wrong, then what to do
jira_provision_refuse() {
  printf '✗ %s.\n  %s\n  Nothing was created.\n' "$1" "$2" >&2
  jira_end 2
}

# The statuses of the manifest with their category and description, as JSON, or null when they are not those of a preset, in its order: verify wants the first one as the
# start status, and the category of any other status would be a guess.
# shellcheck disable=SC2016
JIRA_PRESET_STATUSES_JQ='
  ["Backlog", "In Progress", "AI Testing", "In Review", "Done"] as $solo
  | ["Backlog", "Ready", "In Progress", "AI Testing", "Human Testing", "In Review", "Done"] as $team
  | def folded: map(ascii_downcase);
  [.workflow? | objects | .statuses | arrays | .[] | if type == "object" then . else {name: .} end] as $statuses
  | [$statuses[].name] as $names
  | if ($names | all(.[]; type == "string")) and ($names | folded | . == ($solo | folded) or . == ($team | folded))
    then [$statuses[] | {
      name,
      category: (.name | ascii_downcase | if . == "backlog" or . == "ready" then "TODO" elif . == "done" then "DONE" else "IN_PROGRESS" end),
      description: (.description | if type == "string" then .[0:1000] else "" end)
    }]
    else null end'

# 80 characters is what people report as the limit of Jira, which Atlassian does not document (#1581). A project may be called after a product, "Node.js" or
# "example.com": a dot is no address here, unlike in a name of the manifest.
JIRA_PROJECT_NAME_JQ="$JIRA_NAME_JQ"'
  length <= 80 and (test("atlassian\\.net"; "i") | not) and (gsub("\\."; "-") | is_shown) and (test("\\A | \\z") | not)'

# "<label>" (<source>) for the account in use: the daily one may come from the environment, and its label alone would then blame an entry nobody read
jira_provision_who() {
  printf '"%s" (%s)' "$_jira_account" "$_jira_source"
}

# jira_provision_read <setup | daily> <filter> <path>: one read with that account, cut by the filter into JIRA_FACT. It ends the script when Jira does not
# give the fact.
jira_provision_read() {
  jira_use_account "$1"
  JIRA_DIE_NOTE="The account was $(jira_provision_who), the $1 one. Nothing was created."
  jira_fact "$2" GET "$3"
  if [[ "$JIRA_STATUS" != 2?? ]]; then
    if [[ "$1" == setup && "$_jira_kind" == scoped && ("$JIRA_STATUS" == 401 || "$JIRA_STATUS" == 403) ]]; then
      JIRA_DIE_NOTE+=" Its token needs read:jira-user, read:jira-work, manage:jira-project and manage:jira-configuration."
    fi
    jira_fail_status
  fi
  [[ "$JIRA_FACT" == *',"data":'* ]] || jira_die "Jira gave an answer that cannot be read"
}

# The address of the site, in _jira_value, to compare two of them. It is never printed.
jira_provision_site() {
  jira_provision_read "$1" '.baseUrl | shape("string") | ascii_downcase | sub("/+$"; "") | if startswith("https://") then . else error("shape") end' /rest/api/3/serverInfo
  _jira_value="$(printf '%s' "$JIRA_FACT" | jq -r .data)"
  [[ -n "$_jira_value" ]] || jira_die "the address of the site could not be read (jq failed)"
}

# Whether Jira gives this name back. Its answer is a text, and was no JSON on a real site: it is compared as a text first, then without the quotes of JSON.
jira_provision_name_free() {
  local text decoded
  jira_use_account setup
  JIRA_DIE_NOTE="The account was $(jira_provision_who), the setup one. Nothing was created."
  jira_request GET "/rest/api/3/projectvalidate/validProjectName?name=$(printf '%s' "$1" | jq -sRr @uri)"
  [[ "$JIRA_STATUS" != 404 ]] || return 1
  [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
  # Without the line ends that follow it
  text="$(printf '%s' "$JIRA_BODY")"
  [[ "$text" != "$1" ]] || return 0
  if [[ "$text" == '"'*'"' ]]; then
    decoded="$(printf '%s' "$text" | jq -r strings 2>/dev/null)" && [[ -n "$decoded" ]] || jira_die "Jira gave an answer that cannot be read"
    [[ "$decoded" == "$1" ]]
    return
  fi
  # Nothing, a page, or JSON that is no text: that is no other name
  if [[ -z "$text" || "$text" == '<'* ]] || printf '%s' "$text" | jq -e '. == null or type == "object" or type == "array"' >/dev/null 2>&1; then
    jira_die "Jira gave an answer that cannot be read"
  fi
  return 1
}

# Refuses a key that is held by a project an earlier run created: the way on is to map that one, never to create a second. Its description tells, by one of the
# two texts of a run, and is not printed. Returns when it is another project, a former key, or a project that cannot be read.
jira_provision_held() {
  local again="\`sf workflow use <template> --project-key $1\`" held _id='' _key="$1" _made='' _warnings='' _unfinished=''
  # shellcheck disable=SC2016
  jira_provision_fact "$(printf 'if .key != "%s" then "other" elif .description == "%s" then "whole \\(.id | id)"
    elif (.description | type == "string" and startswith("%s")) then "unfinished \\(.id | id)" else "other" end' "$1" "$JIRA_PROVISION_DESCRIPTION" "$JIRA_PROVISION_MARK")" \
    GET "/rest/api/3/project/$1" || return 0
  held="${JIRA_FACT//\"/}"
  [[ "$held" != other ]] || return 0
  _id="${held#* }"
  [[ "$held" != unfinished* ]] || _unfinished=yes
  [[ -z "$_json" ]] || JIRA_DIE_JSON="$(jira_provision_report exists)"
  [[ -z "$_unfinished" ]] || jira_provision_refuse "the project $1 is there already, and its description says that SaaSFoundry is still setting it up" \
    "A run is at work on it, or was stopped. Look at it in Jira. If it has the statuses of the workflow, map it with $again; if not, and nobody uses it, delete it there. Do not create a second one before."
  jira_provision_refuse "the project $1 is there already, and SaaSFoundry created it" "Map it with $again: it needs no other one. If it belongs to another team, choose another key."
}

jira_provision_check() {
  local key="$1" name="$2" setup="$3" site who

  jira_provision_read setup '.accountId | shape("string") | if length > 0 then . else error("shape") end' /rest/api/3/myself
  # The lead of the project, as a JSON string. It is never printed
  _lead="${JIRA_FACT#*,\"data\":}"
  _lead="${_lead%\}}"
  jira_provision_read daily '.accountId | shape("string") | if length > 0 then true else error("shape") end' /rest/api/3/myself

  jira_provision_site setup
  site="$_jira_value" who="$(jira_provision_who)"
  jira_provision_site daily
  [[ "$site" == "$_jira_value" ]] || jira_provision_refuse "the accounts $who and $(jira_provision_who) are not on the same Jira site" \
    "The project is created with the first and used with the second: name two accounts of one site."

  jira_provision_read setup '.permissions | shape("object") | .ADMINISTER | shape("object") | .havePermission | shape("boolean")' '/rest/api/3/mypermissions?permissions=ADMINISTER'
  [[ "$JIRA_FACT" == *',"data":true}' ]] || jira_provision_refuse "the account \"$setup\" does not have the Administer Jira permission" \
    "Name another account with --account, or ask an administrator of the site for that permission."

  # The answer is 200 in both cases. Its text is translated and holds the name of the project that has the key, so it is never printed: only whether there is
  # one counts. A key in use, one of a project in the trash and a former one all read the same.
  jira_provision_read setup '(.errors | shape("object") | length > 0) or (.errorMessages // [] | shape("array") | length > 0)' "/rest/api/3/projectvalidate/key?key=$key"
  if [[ "$JIRA_FACT" != *',"data":false}' ]]; then
    jira_provision_held "$key"
    jira_provision_refuse "Jira does not accept $key as the key of a new project" \
      "It is most likely in use: by a project, maybe one you cannot see, by a project that had this key before it was renamed, or by one in the trash. Choose another key."
  fi

  # Jira gives the name back when it is free, another one when it is not, and 404 when it finds none
  jira_provision_name_free "$name" || jira_provision_refuse "Jira does not accept that name for a new project" \
    "Another project most likely has it. If you created it with this command, map it with \`sf workflow use <template> --project-key <KEY>\`. Else choose another name."
}

# One call of the plan: its method and path, then what it sends
jira_provision_call() {
  _jira_step=$((_jira_step + 1))
  printf '%3d. %s\n       %s\n' "$_jira_step" "$1" "$2"
}

# Every call that would write, in the order of DS-BRD-009. An id that does not exist yet is a name in braces.
jira_provision_plan() {
  local key="$1" name="$2" statuses="$3" status category first last names rows
  # All of it before the first line: a plan cut in the middle would read as a whole one
  first="$(printf '%s' "$statuses" | jq -r '.[0].name')" \
    && names="$(printf '%s' "$statuses" | jq -r 'map(.name) | join(", ")')" \
    && rows="$(printf '%s' "$statuses" | jq -r '.[] | [.name, .category] | @tsv')" \
    && [[ -n "$first" && -n "$names" && -n "$rows" ]] \
    || jira_die "the plan could not be made (jq failed)"

  printf 'Dry run: nothing was created, changed or deleted in Jira, and nothing was written on this machine.\n\n'
  printf '  Key and name   %s, "%s"\n' "$key" "$name"
  printf '  Kind           team-managed, Kanban\n'
  printf '  Statuses       %s\n' "$names"
  printf '  Setup account  %s (%s, %s token)\n' "$_jira_setup_account" "$_jira_setup_source" "$_jira_setup_kind"
  printf '  Daily account  %s (%s, %s token)\n\n' "$_jira_daily_account" "$_jira_daily_source" "$_jira_daily_kind"
  printf 'Checked: both accounts sign in to one site, "%s" administers Jira, and the key and the name are free for now.\n\n' "$_jira_setup_account"
  printf 'A creation would send these calls, in this order:\n'

  _jira_step=0
  jira_provision_call 'POST /rest/api/3/project' "creates $key, \"$name\", led by the setup account, with a description that marks it as being set up"
  jira_provision_call 'PUT /rest/api/3/statuses' 'gives the statuses of the template a neutral name, those of this project only'
  while IFS=$'\t' read -r status category; do
    jira_provision_call 'POST /rest/api/3/statuses' "creates \"$status\" in this project, category $category"
  done < <(printf '%s\n' "$rows")
  jira_provision_call 'POST /rest/api/3/workflows/update' "puts these statuses in the workflow: it starts at {status:$first}, and each one can be reached from any other"
  last="$_jira_step"
  jira_provision_call 'DELETE /rest/api/3/statuses?id={statuses of the template}' 'deletes the statuses renamed in step 2, one call each'
  jira_provision_call "PUT /rest/api/3/project/{project}/features/$JIRA_RELEASES_FEATURE" 'turns Releases on'
  jira_provision_call 'PUT /rest/api/3/project/{project}' 'takes the mark out of the description'

  printf '\nIf a step from 2 to %s failed, or if the workflow read back was not the one sent, this call would come next, and nothing after it:\n' "$last"
  printf '     DELETE /rest/api/3/project/{project}?enableUndo=true\n       moves the project to the trash of Jira for 60 days, once it is proved to be the one just created\n\n'
  printf 'Not checked: Jira cannot judge these calls before the project exists, nor tell whether a scoped token has manage:jira-project and manage:jira-configuration.\n'
}

jira_provision() {
  local name='' account='' dry='' key statuses daily _json='' _lead=''
  local usage='usage: jira-cli.sh provision --name <name> --account <setup account> [--dry-run] [--json] [--manifest <file>]'
  JIRA_DIE_NOTE='Nothing was created.'
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run) dry=yes ;;
      --json) _json=yes ;;
      --name | --account | --manifest)
        [[ -n "${2:-}" && "$2" != --* ]] || jira_die "$1 takes a value. $usage"
        case "$1" in
          --name) name="$2" ;;
          --account) account="$2" ;;
          --manifest) jira_use_manifest "$2" ;;
        esac
        shift
        ;;
      # Not repeated: what was typed may be a token
      *) jira_die "$usage" ;;
    esac
    shift
  done
  [[ -n "$name" && -n "$account" ]] || jira_die "$usage"
  [[ -z "$_json" ]] || JIRA_DIE_JSON='{"provisionVersion":1,"outcome":"nothing","project":null,"statuses":[],"removed":null,"left":null,"warnings":[]}'
  [[ -n "$dry" || "${SF_WORKFLOW_ROUTED:-}" == provision ]] \
    || jira_provision_refuse "only a person on a terminal creates a Jira project, with \`sf workflow use <template> --create-project\`" \
      "Add --dry-run to check the accounts, the key and the name, and to see the calls."
  command -v jq >/dev/null 2>&1 || jira_die "jq is required"

  jira_manifest_readable
  key="$(jira_declared_key)"
  [[ -n "$key" ]] || jira_provision_refuse "workflow.ticketKey holds no Jira project key" "Run \`sf workflow set-ticket-key <KEY>\` with the key the project will have."
  # Jira is stricter for a new project than for the ones it already has
  [[ "$key" =~ ^[A-Z][A-Z0-9]{1,9}$ ]] || jira_provision_refuse "$key cannot be the key of a new project" "It takes 2 to 10 capital letters and digits, a letter first."
  printf '%s' "$name" | jq -sRe "$JIRA_PROJECT_NAME_JQ" >/dev/null 2>&1 \
    || jira_provision_refuse "--name is not a name the project may have" \
      "It takes 1 to 80 characters, no control character, no space at either end, no run of more than 32 characters without a space, and no URL, Jira site, email or token."
  jira_is_account_label "$account" && [[ "$account" != -* ]] \
    || jira_provision_refuse "--account is not the label of an account" "It takes letters, digits, - and _, as in \`sf tools add atlassian <account>\`, and never an email or a token."
  statuses="$(jq -c "$JIRA_PRESET_STATUSES_JQ" "$JIRA_MANIFEST" 2>/dev/null)" && [[ -n "$statuses" ]] || jira_die "the statuses of the manifest could not be read (jq failed)"
  [[ "$statuses" == "["* ]] || jira_provision_refuse "workflow.statuses is not the list of a SaaSFoundry preset, Solo or team, in its order" \
    "Create the project in Jira yourself, then map it with \`sf workflow use <template>\`."

  # Judged in a subshell first: for the other commands a label that is none is an error, here it is a refusal like the one of --account
  (jira_account_label) >/dev/null 2>&1 \
    || jira_provision_refuse "skillsAccounts.jira is not the label of an account" \
      "Run \`sf tools use jira <account>\`: a label takes letters, digits, - and _, and is never an email or a token."
  jira_account_label
  daily="$_jira_account"
  [[ -n "$daily" ]] || jira_provision_refuse "skillsAccounts.jira names no account for the daily work" "Run \`sf tools use jira <account>\`, with another account than the setup one."
  # Without their case: on macOS both labels would open one file
  [[ "$(printf '%s' "$daily" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$account" | tr '[:upper:]' '[:lower:]')" ]] \
    || jira_provision_refuse "--account names the account of the daily work, skillsAccounts.jira" \
      "Administration rights are for the setup only: name another account, added with \`sf tools add atlassian <account>\`."

  # The daily one first: it takes the environment and unsets it
  JIRA_DIE_NOTE="The account was \"$daily\", the daily one. Nothing was created."
  jira_need_tools
  jira_find_credentials
  _jira_account="$daily"
  JIRA_DIE_NOTE="The account was $(jira_provision_who), the daily one. Nothing was created."
  jira_check_values
  jira_keep_account daily
  JIRA_DIE_NOTE="The account was \"$account\", the setup one. Nothing was created."
  jira_resolve_named_credentials "$account"
  jira_keep_account setup
  # shellcheck disable=SC2154
  [[ "$_jira_setup_token" != "$_jira_daily_token" ]] \
    || printf '! The accounts "%s" and "%s" hold the same token: the daily work would keep the administration rights of the setup.\n' "$account" "$daily" >&2

  jira_provision_check "$key" "$name" "$account"
  if [[ -n "$dry" && -n "$_json" ]]; then
    printf '%s\n' "$JIRA_DIE_JSON"
  elif [[ -n "$dry" ]]; then
    jira_provision_plan "$key" "$name" "$statuses"
  else
    jira_provision_create "$key" "$name" "$statuses"
  fi
}
