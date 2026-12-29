# Where the Jira site, email and token come from (FR-BRD-002, DS-BRD-004). Sourced by jira-cli.sh, which gives `jira_die`.
#
# One source gives the whole set, the first that holds a token: environment, OS keychain, the 0600 entry of
# `sf tools add atlassian`, then a .env that Git ignores. A token is never sent with the site of another source.
# Every value is data: it is read as `KEY=VALUE` text, never sourced, never expanded and never printed.
{ set +x +v; } 2>/dev/null

jira_reset_values() {
  unset _jira_site _jira_email _jira_token _jira_cloud _jira_kind
  _jira_site='' _jira_email='' _jira_token='' _jira_cloud='' _jira_kind=''
}

# jira_parse_pairs <text>: the ATLASSIAN_* lines of the text. Every other line is left alone.
jira_parse_pairs() {
  local line key value
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    line="${line#export }"
    [[ "$line" == ATLASSIAN_*=* ]] || continue
    key="${line%%=*}"
    value="${line#*=}"
    # One pair of surrounding quotes, as a .env is often written. The inside is taken as it is.
    if [[ ${#value} -ge 2 ]] && { [[ "$value" == \"*\" ]] || [[ "$value" == \'*\' ]]; }; then
      value="${value:1:${#value}-2}"
    fi
    case "$key" in
      ATLASSIAN_SITE) _jira_site="$value" ;;
      ATLASSIAN_EMAIL) _jira_email="$value" ;;
      ATLASSIAN_API_TOKEN) _jira_token="$value" ;;
      ATLASSIAN_CLOUD_ID) _jira_cloud="$value" ;;
      ATLASSIAN_TOKEN_KIND) _jira_kind="$value" ;;
    esac
  done < <(printf '%s\n' "$1")
}

# jira_stop_search <state> <message> [detail]: what stops the search. `credentials` (_jira_look) gives the state instead, and a detail that names no account.
jira_stop_search() {
  [[ -z "${_jira_look:-}" ]] || jira_tell_credentials "$1" "${3:-}"
  jira_die "$2"
}

jira_is_account_label() {
  [[ "$1" =~ ^[A-Za-z0-9_-]+$ && "$1" != *[Aa][Tt][Aa][Tt][Tt]* ]]
}

# skillsAccounts.jira: a label, never an email (it names a keychain item and a file).
jira_account_label() {
  local manifest="${JIRA_MANIFEST:-.saasfoundry.json}" message
  _jira_account=''
  [[ -f "$manifest" ]] || return 0
  _jira_account="$(jq -r '.skillsAccounts.jira? // empty | tostring' "$manifest" 2>/dev/null)" || jira_die "cannot read .saasfoundry.json"
  # The label is repeated in messages and in arguments: a token pasted there is refused first
  if [[ -n "$_jira_account" ]] && ! jira_is_account_label "$_jira_account"; then
    message='skillsAccounts.jira of .saasfoundry.json must be a label of letters, digits, - and _ (an email is refused), and not a token'
    jira_stop_search invalid "$message" "$message"
  fi
}

# Whether the keychain has the item, for `credentials`: the secret is not asked for, so no window asks for a password. secret-tool has no such question: its
# `search` unlocks nothing, and what it prints goes to grep and no further.
jira_keychain_has() {
  if command -v security >/dev/null 2>&1; then
    security find-generic-password -s saasfoundry-jira -a "$1" >/dev/null 2>&1
  elif command -v secret-tool >/dev/null 2>&1; then
    secret-tool search service saasfoundry-jira account "$1" 2>/dev/null | grep -q '^\['
  else
    return 1
  fi
}

jira_keychain_secret() {
  if command -v security >/dev/null 2>&1; then
    security find-generic-password -s saasfoundry-jira -a "$1" -w 2>/dev/null
  elif command -v secret-tool >/dev/null 2>&1; then
    secret-tool lookup service saasfoundry-jira account "$1" 2>/dev/null
  fi
}

# The keychain item holds the KEY=VALUE lines of an entry, or the same names as one line of JSON.
jira_parse_secret() {
  local secret="$1" decoded='' i
  # macOS prints a secret that holds new lines as hexadecimal.
  if [[ "$secret" =~ ^([0-9a-fA-F][0-9a-fA-F])+$ ]]; then
    for ((i = 0; i < ${#secret}; i += 2)); do decoded+="\\x${secret:i:2}"; done
    printf -v secret '%b' "$decoded"
  fi
  if [[ "$secret" == "{"* ]]; then
    secret="$(printf '%s' "$secret" | jq -r 'if type == "object" and all(.[]; type == "string" and (test("[[:cntrl:]]") | not)) then to_entries[] | "\(.key)=\(.value)" else error("shape") end' 2>/dev/null)" \
      || jira_die "the keychain item saasfoundry-jira is not a JSON object of one-line strings"
  fi
  jira_parse_pairs "$secret"
}

jira_file_mode() {
  stat -L -c %a "$1" 2>/dev/null || stat -L -f %Lp "$1" 2>/dev/null
}

jira_env_is_ignored() {
  (
    unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
    git check-ignore -q -- .env >/dev/null 2>&1
  )
}

jira_in_git_repository() {
  (
    unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
    git rev-parse --is-inside-work-tree >/dev/null 2>&1
  )
}

jira_no_credentials() {
  local account="${_jira_account:-<account>}" message env_file='' looked='skillsAccounts.jira of .saasfoundry.json names no account.'
  [[ -z "$_jira_account" ]] || looked='The account of skillsAccounts.jira is not in the keychain and has no entry.'
  message="no Jira credentials found. Run: sf tools add atlassian $account"
  message+=", then: sf tools use jira $account"
  message+=". In CI, set ATLASSIAN_SITE, ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN (and ATLASSIAN_CLOUD_ID for a scoped token)."
  case "$1" in
    not-ignored) env_file=" The .env at the project root was not read: Git does not ignore it (add .env to .gitignore)." ;;
    no-repository) env_file=" The .env at the project root was not read: this folder is not a Git repository, so nothing shows that the file is kept out of one." ;;
  esac
  jira_stop_search missing "$message$env_file" "$looked$env_file"
}

# jira_find_stored <account>: its values from the keychain, else from its 0600 entry. Returns 1 when neither holds it.
jira_find_stored() {
  local account="$1" secret='' entry content
  if [[ -n "${_jira_look:-}" ]]; then
    _jira_source='keychain'
    ! jira_keychain_has "$account" || jira_tell_credentials not-opened
    _jira_source=''
  else
    secret="$(jira_keychain_secret "$account")" || secret=''
  fi
  if [[ -n "$secret" ]]; then
    _jira_source='keychain'
    jira_parse_secret "$secret"
    return 0
  fi

  entry="${HOME:-}/.claude/credentials/atlassian/$account.env"
  [[ -f "$entry" ]] || return 1
  _jira_source='credentials entry'
  if [[ "$(jira_file_mode "$entry")" != 600 ]]; then
    jira_stop_search unsafe-mode "the credentials entry of account '$account' is not mode 0600, so it was not used. Run: chmod 600 ~/.claude/credentials/atlassian/$account.env"
  fi
  content="$(<"$entry")" || jira_stop_search invalid "cannot read the credentials entry of account '$account'" 'the credentials entry cannot be read'
  jira_parse_pairs "$content"
}

jira_find_credentials() {
  local content env_refused=''
  jira_reset_values
  _jira_source='' _jira_account=''

  # Copied, then unset before anything is started: no child process inherits the token.
  if [[ -n "${ATLASSIAN_API_TOKEN:-}" ]]; then
    _jira_source='environment'
    _jira_site="${ATLASSIAN_SITE:-}"
    _jira_email="${ATLASSIAN_EMAIL:-}"
    _jira_token="$ATLASSIAN_API_TOKEN"
    _jira_cloud="${ATLASSIAN_CLOUD_ID:-}"
    _jira_kind="${ATLASSIAN_TOKEN_KIND:-}"
  fi
  unset ATLASSIAN_SITE ATLASSIAN_EMAIL ATLASSIAN_API_TOKEN ATLASSIAN_CLOUD_ID ATLASSIAN_TOKEN_KIND
  [[ -z "$_jira_source" ]] || return 0

  jira_account_label
  if [[ -n "$_jira_account" ]] && jira_find_stored "$_jira_account"; then return 0; fi

  if [[ -f .env ]]; then
    if jira_env_is_ignored; then
      content="$(<.env)" || jira_die "cannot read .env"
      jira_parse_pairs "$content"
      if [[ -n "$_jira_token" ]]; then
        _jira_source='.env'
        return 0
      fi
      jira_reset_values
    elif jira_in_git_repository; then
      env_refused=not-ignored
    else
      env_refused=no-repository
    fi
  fi

  jira_no_credentials "$env_refused"
}

# Refuses, by name and never by value, what cannot go into a request. Leaves the site as a bare host.
jira_check_values() {
  local name value from="from the $_jira_source"
  for name in ATLASSIAN_SITE:"$_jira_site" ATLASSIAN_EMAIL:"$_jira_email" ATLASSIAN_API_TOKEN:"$_jira_token" ATLASSIAN_CLOUD_ID:"$_jira_cloud" ATLASSIAN_TOKEN_KIND:"$_jira_kind"; do
    value="${name#*:}"
    [[ "$value" != *[[:cntrl:]]* ]] || jira_die "${name%%:*} $from holds a control character"
  done

  case "$_jira_kind" in
    scoped | classic) ;;
    '') if [[ -n "$_jira_cloud" ]]; then _jira_kind=scoped; else _jira_kind=classic; fi ;;
    *) jira_die "ATLASSIAN_TOKEN_KIND $from must be 'scoped' or 'classic'" ;;
  esac

  [[ -n "$_jira_token" ]] || jira_die "the $_jira_source holds no ATLASSIAN_API_TOKEN (an entry written by an older sf is removed and added again: sf tools add atlassian <account>)"
  [[ -n "$_jira_email" ]] || jira_die "ATLASSIAN_EMAIL is missing $from"
  [[ "$_jira_email" != *:* ]] || jira_die "ATLASSIAN_EMAIL $from is not an email"

  if [[ "$_jira_kind" == scoped ]]; then
    [[ -n "$_jira_cloud" ]] || jira_die "a scoped token needs ATLASSIAN_CLOUD_ID, missing $from"
    [[ "$_jira_cloud" =~ ^[A-Za-z0-9-]+$ ]] || jira_die "ATLASSIAN_CLOUD_ID $from is not a cloud id"
    return 0
  fi

  [[ -n "$_jira_site" ]] || jira_die "ATLASSIAN_SITE is missing $from"
  _jira_site="${_jira_site#https://}"
  _jira_site="${_jira_site%/}"
  _jira_site="$(printf '%s' "$_jira_site" | tr '[:upper:]' '[:lower:]')"
  [[ "$_jira_site" == *.* ]] || _jira_site="$_jira_site.atlassian.net"
  # The token goes to a Jira Cloud host and nowhere else.
  [[ "$_jira_site" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?\.atlassian\.net$ ]] || jira_die "ATLASSIAN_SITE $from is not a Jira Cloud site: give the site name, or <name>.atlassian.net"
}

jira_need_tools() {
  command -v jq >/dev/null 2>&1 || jira_die "jq is required"
  command -v curl >/dev/null 2>&1 || jira_die "curl is required"
}

jira_resolve_credentials() {
  jira_need_tools
  jira_find_credentials
  jira_check_values
}

# `credentials [--json]` (#1582): which source the other commands would take, and whether they could use it. It calls nothing and does not open the keychain:
# when that one then refuses its secret, or gives an empty one, the other commands go on with the next source.
# `usable` and `not-opened` (the keychain) exit 0; `unsafe-mode`, `invalid` and `missing` exit 2. It never names the account, the site or the email.
jira_show_credentials() {
  local detail _jira_look=yes
  [[ $# -eq 0 || ($# -eq 1 && "$1" == --json) ]] || jira_die "credentials takes --json only"
  _jira_look_json="${1:-}"
  jira_need_tools
  jira_find_credentials
  detail="$(ERR_RED='' ERR_NC='' && jira_check_values 2>&1)" || jira_tell_credentials invalid "${detail#Error: }"
  # Again, for the kind it sets: the first one ran in a subshell
  jira_check_values
  jira_tell_credentials usable
}

# jira_tell_credentials <state> [detail]: the answer of `credentials`, and its end.
jira_tell_credentials() {
  local kind=''
  [[ "$1" != usable ]] || kind="$_jira_kind"
  if [[ -n "$_jira_look_json" ]]; then
    # shellcheck disable=SC2016
    jq -n --arg state "$1" --arg source "$_jira_source" --arg kind "$kind" --arg detail "${2:-}" \
      'def told: if . == "" then null else . end; {credentialsVersion: 1, state: $state, source: ($source | told), kind: ($kind | told), detail: ($detail | told)}' \
      || jira_die "credentials could not write its answer (jq failed)"
  else
    printf 'Credentials: %s\nState: %s\n' "${_jira_source:-none}" "$1"
    [[ -z "$kind" ]] || printf 'Token kind: %s\n' "$kind"
    [[ -z "${2:-}" ]] || printf '%s\n' "$2"
  fi
  case "$1" in usable | not-opened) exit 0 ;; esac
  exit 2
}

# The account of this label and no other (#1581), for the setup of a project: a daily token in the environment or in a .env never stands in for it.
# The caller checked the label.
jira_resolve_named_credentials() {
  jira_need_tools
  jira_reset_values
  _jira_source='' _jira_account="$1"
  jira_find_stored "$1" \
    || jira_die "no Jira credentials found for the account '$1' in the OS keychain nor in its entry. Run: sf tools add atlassian $1. The environment and a .env are not read for this account."
  jira_check_values
}

# Two accounts in one run: `keep` puts the current values aside under a name, `use` takes them back for the next requests.
jira_keep_account() {
  local part value
  for part in site email token cloud kind source account; do
    value="_jira_$part"
    printf -v "_jira_${1}_$part" '%s' "${!value}"
  done
}

jira_use_account() {
  local part value
  for part in site email token cloud kind source account; do
    value="_jira_${1}_$part"
    printf -v "_jira_$part" '%s' "${!value}"
  done
}
