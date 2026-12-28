# The one way to call Jira (FR-BRD-002, DS-BRD-004, DS-BRD-010). Sourced by jira-cli.sh after lib/credentials.sh.
#
#   jira_request <method> <path> [json]   sets JIRA_STATUS and JIRA_BODY; 429 is retried, 503 when it is safe
#   jira_fail_status                      exits 1 with the message of JIRA_STATUS
#   jira_call <method> <path> [json]      both: exits 1 unless the answer is 2xx
#   jira_try <method> <path> [json]       jira_request for a run that must go on: where that one ends the script, it returns 1 and sets JIRA_CAUSE
#
# The URL, the user, the token and the body are written to curl's stdin (`-K -`), never to its arguments.
# No response body and no Jira message is ever printed: both can hold emails and names.
{ set +x +v; } 2>/dev/null

JIRA_MAX_RETRIES=3
JIRA_MAX_WAIT=60
# Set by a write that replaces what was just read (lib/edit.sh): it is sent once whatever the answer, a 429 included. Sent again after a wait, it would take away
# what somebody saved meanwhile.
JIRA_ONCE=''

# Sets _jira_value to the value inside double quotes, as a curl config file reads it. No value holds a new line.
# Escaped by sed, on stdin (printf is a builtin, the value is in no argument): `${value//…}` leaves backslashes as
# they are on bash 5.2, and takes cubic time on bash 3.2.
# It sets a variable and is never called in `$(…)`: there, jira_die would only leave the subshell.
jira_config_value() {
  _jira_value="$(printf '%s' "$1" | LC_ALL=C sed 's/[\\"]/\\&/g')" || jira_die "cannot prepare the request (sed failed)"
  _jira_value="\"$_jira_value\""
}

# Sets _jira_config to the whole config, before anything is sent.
jira_curl_config() {
  local method="$1" url="$2" body="$3" nl=$'\n'
  jira_config_value "$url"
  _jira_config="url = $_jira_value$nl"
  jira_config_value "$_jira_email:$_jira_token"
  _jira_config+="user = $_jira_value$nl"
  jira_config_value "$method"
  _jira_config+="request = $_jira_value$nl"
  _jira_config+="header = \"Accept: application/json\"$nl"
  if [[ -n "$body" ]]; then
    _jira_config+="header = \"Content-Type: application/json\"$nl"
    jira_config_value "$body"
    _jira_config+="data-raw = $_jira_value$nl"
  fi
  # No `location`: a redirect is answered, never followed.
  _jira_config+="proto = \"=https\"$nl"
  _jira_config+="globoff${nl}silent${nl}include${nl}suppress-connect-headers$nl"
  _jira_config+="connect-timeout = 10${nl}max-time = 60$nl"
}

# jira_header <name>: the value of a response header, any case.
jira_header() {
  local line found=1
  shopt -s nocasematch
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" == "$1:"* ]]; then
      line="${line#*:}"
      printf '%s' "${line#"${line%%[![:space:]]*}"}"
      found=0
      break
    fi
  done < <(printf '%s\n' "$_jira_headers")
  shopt -u nocasematch
  return "$found"
}

# Why Jira gave no answer that can be used: ends the script, or returns 1 under jira_try. JIRA_STATUS is then empty when no whole answer came, else 429 or 503.
jira_give_up() {
  [[ -n "${_jira_returns:-}" ]] || jira_die "$1"
  JIRA_CAUSE="$1"
  return 1
}

# One request, no retry. The sentinel keeps the trailing blank lines a command substitution would drop.
jira_send() {
  local url="$1" method="$2" body="$3" response code line blank=$'\r\n\r\n'
  # The status of an earlier try is never the one of this request
  JIRA_STATUS='' JIRA_BODY=''
  jira_curl_config "$method" "$url" "$body"
  response="$(
    printf '%s' "$_jira_config" | curl -q -K - 2>/dev/null
    code=$?
    printf x
    exit "$code"
  )"
  code=$?
  response="${response%x}"
  # curl's own message names the host: only its exit code is reported.
  [[ "$code" -eq 0 ]] || { jira_give_up "could not reach Jira (curl exit $code)"; return 1; }

  while :; do
    [[ "$response" == HTTP/* && "$response" == *"$blank"* ]] || { jira_give_up "Jira gave no readable HTTP answer"; return 1; }
    _jira_headers="${response%%"$blank"*}"
    response="${response#*"$blank"}"
    line="${_jira_headers%%$'\r'*}"
    line="${line#* }"
    line="${line%% *}"
    [[ "$line" =~ ^[0-9]{3}$ ]] || { jira_give_up "Jira gave no readable HTTP status"; return 1; }
    [[ "$line" == 1?? ]] || break
  done
  JIRA_STATUS="$line" JIRA_BODY="$response"
}

# Seconds to wait before retry number $1: Retry-After, else the reset of the RateLimit header, else 1, 2, 4.
jira_retry_delay() {
  local after limit
  after="$(jira_header Retry-After)"
  if [[ ! "$after" =~ ^[0-9]+$ ]]; then
    limit="$(jira_header RateLimit)"
    after=''
    [[ "$limit" =~ \;[[:space:]]*t=([0-9]+) ]] && after="${BASH_REMATCH[1]}"
  fi
  [[ -n "$after" ]] || after=$((1 << ($1 - 1)))
  # More digits than any wait we would accept: keep the arithmetic small.
  [[ ${#after} -le 6 ]] || after=999999
  printf '%s' "$((10#$after))"
}

# Whether sending the request twice changes nothing: a GET, or one of the two POSTs that only read.
jira_only_reads() {
  case "$1 $2" in
    "GET "* | "POST /rest/api/3/workflows/preview" | "POST /rest/api/3/search/jql") return 0 ;;
  esac
  return 1
}

# The creation and the removal of a project (#1581). Each is sent once whatever the answer, a 429 included. Jira would refuse a second creation for the key
# the first one took, and that would read as "nothing was created". A removal is proved right just before it is sent, and a wait would undo that proof.
jira_sent_once() {
  case "$1 $2" in
    "POST /rest/api/3/project" | "POST /rest/api/3/project?"* | "DELETE /rest/api/3/project/"*) return 0 ;;
  esac
  return 1
}

# Whether a request answered 503 may be sent again. A write is only when Jira asks for it (DS-BRD-010). Some never are, since the first one may have been
# applied: a ticket or a comment would be there twice (lib/tickets.sh looks for the ticket instead), Jira refuses the second move, which would read as
# "not made" (lib/move.sh reads the ticket instead), and it refuses a second status of the same name or the same version of a workflow.
jira_may_resend() {
  jira_only_reads "$1" "$2" && return 0
  jira_sent_once "$1" "$2" && return 1
  [[ -z "$JIRA_ONCE" ]] || return 1
  case "$1 $2" in
    "POST /rest/api/3/statuses" | "POST /rest/api/3/workflows/update") return 1 ;;
  esac
  case "$2" in
    /rest/api/3/issue | /rest/api/3/issue\?* | */comment | */transitions) return 1 ;;
  esac
  jira_header Retry-After >/dev/null
}

# Only a request that could not be prepared, so that was not sent, still ends the script here.
jira_try() {
  local _jira_returns=yes
  JIRA_CAUSE=''
  jira_request "$@"
}

jira_request() {
  local method="$1" path="$2" body="${3:-}" base url delay retries=0 waited=0
  # A path that does not start with / could change the host of the URL.
  [[ "$path" == /* && "$path" != *[[:cntrl:][:space:]]* ]] || jira_die "not a Jira API path"
  if [[ "$_jira_kind" == scoped ]]; then
    base="https://api.atlassian.com/ex/jira/$_jira_cloud"
  else
    base="https://$_jira_site"
  fi
  url="$base$path"
  if [[ -n "$body" ]]; then
    # Nothing, with exit 0, is no body either: a write is never sent without the one it was given
    body="$(printf '%s' "$body" | jq -c . 2>/dev/null)" && [[ -n "$body" ]] || jira_die "the request body is not JSON"
  fi

  while :; do
    jira_send "$url" "$method" "$body" || return 1
    [[ "$JIRA_STATUS" == 429 || "$JIRA_STATUS" == 503 ]] || return 0
    # A 429 was not processed. A 503 may have been.
    if [[ "$JIRA_STATUS" == 503 ]] && ! jira_may_resend "$method" "$path"; then
      jira_give_up "Jira is unavailable (HTTP 503): the $method was not sent again, since it may have been applied. Check in Jira before retrying."
      return 1
    fi
    [[ -z "$JIRA_ONCE" ]] && ! jira_sent_once "$method" "$path" || break
    [[ "$retries" -lt "$JIRA_MAX_RETRIES" ]] || break
    delay="$(jira_retry_delay "$((retries + 1))")"
    [[ $((waited + delay)) -le "$JIRA_MAX_WAIT" ]] || break
    # Set by a trap that lets a write end (lib/tickets.sh): nothing is sent for somebody who stopped the command, before the wait or during it
    [[ -n "${JIRA_STOPPED:-}" ]] || sleep "$delay"
    [[ -z "${JIRA_STOPPED:-}" ]] || break
    waited=$((waited + delay))
    retries=$((retries + 1))
  done
  jira_give_up "Jira is rate limiting or unavailable (HTTP $JIRA_STATUS): gave up after $retries retries and ${waited}s. Try again later."
}

jira_fail_status() {
  local fields
  case "$JIRA_STATUS" in
    401) jira_die "token expired or lacks a scope (HTTP 401). Stop and ask the developer for a new token." ;;
    403) jira_die "permission denied (HTTP 403): the account or the token may not do this" ;;
    404) jira_die "not found (HTTP 404): it does not exist, or the account cannot see it" ;;
    410) jira_die "this Jira endpoint was removed (HTTP 410): update SaaSFoundry with sf update" ;;
    3??) jira_die "Jira answered a redirect (HTTP $JIRA_STATUS), which is not followed" ;;
    *)
      # The names of the refused fields only, never the localized messages.
      fields="$(printf '%s' "$JIRA_BODY" | jq -r '[.errors | objects | keys[] | select(test("^[A-Za-z0-9_.-]+$"))] | join(", ")' 2>/dev/null)" || fields=''
      jira_die "Jira refused the request (HTTP $JIRA_STATUS)${fields:+, fields: $fields}"
      ;;
  esac
}

jira_call() {
  jira_request "$@"
  [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
}
