# The one way to call Jira (FR-BRD-002, DS-BRD-004, DS-BRD-010). Sourced by jira-cli.sh after lib/credentials.sh.
#
#   jira_request <method> <path> [json]   sets JIRA_STATUS and JIRA_BODY; 429 is retried, 503 when it is safe
#   jira_fail_status                      exits 1 with the message of JIRA_STATUS
#   jira_call <method> <path> [json]      both: exits 1 unless the answer is 2xx
#
# The URL, the user, the token and the body are written to curl's stdin (`-K -`), never to its arguments.
# No response body and no Jira message is ever printed: both can hold emails and names.
{ set +x +v; } 2>/dev/null

JIRA_MAX_RETRIES=3
JIRA_MAX_WAIT=60

# A value inside double quotes in a curl config file. No value holds a new line.
# Escaped by sed, on stdin (printf is a builtin, the value is in no argument): `${value//…}` leaves backslashes as
# they are on bash 5.2, and takes cubic time on bash 3.2.
jira_config_value() {
  local value
  value="$(printf '%s' "$1" | LC_ALL=C sed 's/[\\"]/\\&/g')" || jira_die "cannot prepare the request (sed failed)"
  printf '"%s"' "$value"
}

jira_curl_config() {
  local method="$1" url="$2" body="$3"
  printf 'url = %s\n' "$(jira_config_value "$url")"
  printf 'user = %s\n' "$(jira_config_value "$_jira_email:$_jira_token")"
  printf 'request = %s\n' "$(jira_config_value "$method")"
  printf 'header = "Accept: application/json"\n'
  if [[ -n "$body" ]]; then
    printf 'header = "Content-Type: application/json"\n'
    printf 'data-raw = %s\n' "$(jira_config_value "$body")"
  fi
  # No `location`: a redirect is answered, never followed.
  printf 'proto = "=https"\n'
  printf 'globoff\nsilent\ninclude\nsuppress-connect-headers\n'
  printf 'connect-timeout = 10\nmax-time = 60\n'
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

# One request, no retry. The sentinel keeps the trailing blank lines a command substitution would drop.
jira_send() {
  local url="$1" method="$2" body="$3" response code line blank=$'\r\n\r\n'
  response="$(
    jira_curl_config "$method" "$url" "$body" | curl -q -K - 2>/dev/null
    code=$?
    printf x
    exit "$code"
  )"
  code=$?
  response="${response%x}"
  # curl's own message names the host: only its exit code is reported.
  [[ "$code" -eq 0 ]] || jira_die "could not reach Jira (curl exit $code)"

  while :; do
    [[ "$response" == HTTP/* && "$response" == *"$blank"* ]] || jira_die "Jira gave no readable HTTP answer"
    _jira_headers="${response%%"$blank"*}"
    response="${response#*"$blank"}"
    line="${_jira_headers%%$'\r'*}"
    line="${line#* }"
    JIRA_STATUS="${line%% *}"
    [[ "$JIRA_STATUS" =~ ^[0-9]{3}$ ]] || jira_die "Jira gave no readable HTTP status"
    [[ "$JIRA_STATUS" == 1?? ]] || break
  done
  JIRA_BODY="$response"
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
    body="$(printf '%s' "$body" | jq -c . 2>/dev/null)" || jira_die "the request body is not JSON"
  fi

  while :; do
    jira_send "$url" "$method" "$body"
    [[ "$JIRA_STATUS" == 429 || "$JIRA_STATUS" == 503 ]] || return 0
    # A 429 was not processed. A 503 may have been: a write is sent again only when Jira asks for it (DS-BRD-010).
    if [[ "$JIRA_STATUS" == 503 && "$method" != GET ]] && ! jira_header Retry-After >/dev/null; then
      jira_die "Jira is unavailable (HTTP 503): the $method was not sent again, since it may have been applied. Check in Jira before retrying."
    fi
    [[ "$retries" -lt "$JIRA_MAX_RETRIES" ]] || break
    delay="$(jira_retry_delay "$((retries + 1))")"
    [[ $((waited + delay)) -le "$JIRA_MAX_WAIT" ]] || break
    sleep "$delay"
    waited=$((waited + delay))
    retries=$((retries + 1))
  done
  jira_die "Jira is rate limiting or unavailable (HTTP $JIRA_STATUS): gave up after $retries retries and ${waited}s. Try again later."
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
