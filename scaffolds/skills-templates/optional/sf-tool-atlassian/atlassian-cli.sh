#!/usr/bin/env bash
# Tracing goes off before anything is read, and stays off: under `bash -x` the token would be printed (#1585).
{ set +x +v; } 2>/dev/null
# The credentials stay variables of this script: no process it starts receives them.
set +a
export -n ATLASSIAN_EMAIL ATLASSIAN_API_TOKEN ATLASSIAN_CLOUD_ID

# Atlassian CLI wrapper — replaces MCP with direct REST API calls
# Usage: atlassian-cli.sh <service> <action> [args...]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# --- Credentials as data (#1585): begin ---
# The same block is in atlassian-cli.sh, figma-cli.sh, notion-cli.sh and linear-cli.sh, each deposited on its own. Change the four together.

# credential_value <text after the =>: sets _cred_value to what the shell would read there (quotes, escapes, a comment at the end), but expands and
# runs nothing: $NAME, $(...) and backticks stay as written. Returns 1 when the text is not one value.
credential_value() {
  local _cred_rest="$1" _cred_char _cred_quote='' _cred_ended=''
  _cred_value=''
  while [[ -n "$_cred_rest" ]]; do
    _cred_char="${_cred_rest:0:1}"
    _cred_rest="${_cred_rest:1}"
    if [[ -z "$_cred_quote" && "$_cred_char" == [[:space:]] ]]; then
      _cred_ended=yes
    elif [[ -n "$_cred_ended" ]]; then
      if [[ "$_cred_char" == '#' ]]; then return 0; fi
      return 1
    elif [[ -z "$_cred_quote" && "$_cred_char" == ';' && ( -z "$_cred_rest" || "$_cred_rest" == [[:space:]]* ) ]]; then
      return 1
    elif [[ "$_cred_char" == "\\" && -n "$_cred_rest" && ( -z "$_cred_quote" || ( "$_cred_quote" == '"' && "$_cred_rest" == [\"\\\$\`]* ) ) ]]; then
      _cred_value+="${_cred_rest:0:1}"
      _cred_rest="${_cred_rest:1}"
    elif [[ -n "$_cred_quote" && "$_cred_char" == "$_cred_quote" ]]; then
      _cred_quote=''
    elif [[ -z "$_cred_quote" && ( "$_cred_char" == '"' || "$_cred_char" == "'" ) ]]; then
      _cred_quote="$_cred_char"
    else
      _cred_value+="$_cred_char"
    fi
  done
  [[ -z "$_cred_quote" ]]
}

# read_credentials <file> <name>...: gives these variables the values of the file, `NAME=value` or `export NAME=value` lines. The file is read, never
# run, and its other lines are left alone. An error names the variable, never the value.
read_credentials() {
  local _cred_file="$1" _cred_line _cred_name _cred_value
  shift
  while IFS= read -r _cred_line || [[ -n "$_cred_line" ]]; do
    _cred_line="${_cred_line#"${_cred_line%%[![:space:]]*}"}"
    if [[ "$_cred_line" == export[[:space:]]* ]]; then
      _cred_line="${_cred_line#export}"
      _cred_line="${_cred_line#"${_cred_line%%[![:space:]]*}"}"
    fi
    for _cred_name in "$@"; do
      [[ "$_cred_line" == "$_cred_name="* ]] || continue
      if ! credential_value "${_cred_line#*=}"; then
        echo "Error: cannot read $_cred_name in $_cred_file: write one NAME=value per line, and quote a value that holds spaces or quotes" >&2
        exit 1
      fi
      printf -v "$_cred_name" '%s' "$_cred_value"
    done
  done < "$_cred_file"
}

# curl_with_secret <option> <value> <curl argument>...: curl with one more option, `user` or `header`, written to its stdin and never to its arguments,
# which every process of the machine can read.
curl_with_secret() {
  local _cred_option="$1" _cred_value="$2"
  shift 2
  # A new line would end the option and start another one.
  if [[ "$_cred_value" == *[[:cntrl:]]* ]]; then
    echo "Error: the credentials hold a control character, so nothing was sent" >&2
    return 1
  fi
  _cred_value="$(printf '%s' "$_cred_value" | LC_ALL=C sed 's/[\\"]/\\&/g')" || return 1
  printf '%s = "%s"\n' "$_cred_option" "$_cred_value" | curl -K - "$@"
}
# --- Credentials as data (#1585): end ---

# --- Multi-Account Credentials Support ---
# Load credentials from centralized location if project is configured
load_credentials() {
  local TOOL_NAME="atlassian"
  local CREDENTIALS_DIR="$HOME/.claude/credentials/$TOOL_NAME"
  local MANIFEST_PATH=".saasfoundry.json"

  # Check if we're in a SaaSFoundryAI project
  if [[ -f "$MANIFEST_PATH" ]]; then
    # Read configured account from manifest
    ACCOUNT_NAME=$(python3 -c "
import json, sys
try:
    with open(sys.argv[1]) as f:
        manifest = json.load(f)
        accounts = manifest.get('skillsAccounts', {})
        print(accounts.get(sys.argv[2], ''), end='')
except: pass
" "$MANIFEST_PATH" "$TOOL_NAME" 2>/dev/null)

    # Load centralized credentials if account is configured
    if [[ -n "$ACCOUNT_NAME" ]]; then
      CREDENTIALS_FILE="$CREDENTIALS_DIR/$ACCOUNT_NAME.env"
      if [[ -f "$CREDENTIALS_FILE" ]]; then
        read_credentials "$CREDENTIALS_FILE" ATLASSIAN_EMAIL ATLASSIAN_API_TOKEN ATLASSIAN_CLOUD_ID
        return
      else
        echo "Error: Account '$ACCOUNT_NAME' configured but credentials not found at $CREDENTIALS_FILE" >&2
        echo "Run: sf tools add $TOOL_NAME $ACCOUNT_NAME" >&2
        exit 1
      fi
    fi
  fi

  # Fallback to local .env file
  if [[ -f "$SCRIPT_DIR/.env" ]]; then
    read_credentials "$SCRIPT_DIR/.env" ATLASSIAN_EMAIL ATLASSIAN_API_TOKEN ATLASSIAN_CLOUD_ID
  else
    echo "Error: No credentials found. Either:" >&2
    echo "  1. Run 'sf tools add $TOOL_NAME <account>' and 'sf tools use $TOOL_NAME <account>'" >&2
    echo "  2. Create $SCRIPT_DIR/.env with required credentials" >&2
    exit 1
  fi
}

load_credentials

JIRA_BASE="https://api.atlassian.com/ex/jira/$ATLASSIAN_CLOUD_ID/rest/api/3"
CONFLUENCE_BASE="https://api.atlassian.com/ex/confluence/$ATLASSIAN_CLOUD_ID/api/v2"

# --- Helpers ---
atlassian_curl() { curl_with_secret user "$ATLASSIAN_EMAIL:$ATLASSIAN_API_TOKEN" -s "$@"; }

jira_get()  { atlassian_curl -H "Accept: application/json" "$JIRA_BASE$1"; }
jira_post() { atlassian_curl -H "Content-Type: application/json" -H "Accept: application/json" -X POST -d "$2" "$JIRA_BASE$1"; }
jira_put()  { atlassian_curl -H "Content-Type: application/json" -H "Accept: application/json" -X PUT -d "$2" "$JIRA_BASE$1"; }

confluence_get()  { atlassian_curl -H "Accept: application/json" "$CONFLUENCE_BASE$1"; }
confluence_post() { atlassian_curl -H "Content-Type: application/json" -H "Accept: application/json" -X POST -d "$2" "$CONFLUENCE_BASE$1"; }
confluence_put()  { atlassian_curl -H "Content-Type: application/json" -H "Accept: application/json" -X PUT -d "$2" "$CONFLUENCE_BASE$1"; }

# Arguments are data (#1666): python3 receives them as arguments or environment variables, never inside its source code, where a quote would end the
# string and the rest would run as Python.

# url_encode <text>: the text as one part of a URL, a path segment or the value of a query parameter. A plain ID starts no process.
url_encode() {
  if (LC_ALL=C; [[ "$1" != *[!a-zA-Z0-9._~-]* ]]); then
    printf '%s' "$1"
  else
    python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$1"
  fi
}

# build_json: the body of the request JSON_MODE names, from the environment variables the caller sets for this one call.
build_json() {
  python3 - <<'PY'
import json, os, sys

def rich_text(text):
    return {'type': 'doc', 'version': 1, 'content': [{'type': 'paragraph', 'content': [{'type': 'text', 'text': text}]}]}

mode = os.environ['JSON_MODE']
if mode == 'create-issue':
    fields = {'project': {'key': os.environ['PROJECT']}, 'issuetype': {'name': os.environ['TYPE']}, 'summary': os.environ['SUMMARY']}
    if os.environ['DESC']:
        fields['description'] = rich_text(os.environ['DESC'])
    body = {'fields': fields}
elif mode == 'edit-issue':
    try:
        body = {'fields': json.loads(os.environ['FIELDS_JSON'])}
    except ValueError as error:
        sys.exit(f'Error: the fields are not valid JSON, so nothing was sent: {error}')
elif mode == 'transition':
    body = {'transition': {'id': os.environ['TRANSITION_ID']}}
elif mode == 'comment':
    body = {'body': rich_text(os.environ['TEXT'])}
elif mode == 'worklog':
    body = {'timeSpent': os.environ['TIME_SPENT']}
elif mode == 'create-page':
    body = {
        'spaceId': os.environ['SPACE_ID'],
        'title': os.environ['TITLE'],
        'body': {'representation': 'storage', 'value': os.environ['BODY_HTML']},
        'status': 'current'
    }
elif mode == 'update-page':
    try:
        version = int(os.environ['VERSION'])
    except ValueError:
        sys.exit('Error: the version of the page must be a whole number, so nothing was sent')
    body = {
        'id': os.environ['PAGE_ID'],
        'version': {'number': version},
        'title': os.environ['TITLE'],
        'body': {'representation': 'storage', 'value': os.environ['BODY_HTML']},
        'status': 'current'
    }
else:
    sys.exit(f'Unknown JSON_MODE: {mode}')
print(json.dumps(body))
PY
}

usage() {
  cat <<'EOF'
Usage: atlassian-cli.sh <service> <action> [args...]

JIRA:
  jira projects                          List all projects
  jira issue <KEY>                       Get issue details
  jira search "<JQL>"                    Search issues with JQL
  jira create <PROJECT> <TYPE> "<SUMMARY>" [--desc "<DESC>"]
                                         Create an issue
  jira edit <KEY> "<JSON_FIELDS>"        Edit an issue
  jira transitions <KEY>                 List available transitions
  jira transition <KEY> <TRANSITION_ID>  Transition an issue
  jira comment <KEY> "<BODY>"            Add a comment
  jira worklog <KEY> <TIME_SPENT>        Add worklog (e.g. "2h")

CONFLUENCE:
  confluence spaces                      List all spaces
  confluence pages <SPACE_ID>            List pages in a space
  confluence page <PAGE_ID>              Get page content (markdown)
  confluence search "<CQL>"              Search with CQL
  confluence create <SPACE_ID> "<TITLE>" "<BODY_HTML>"
                                         Create a page
  confluence update <PAGE_ID> <VERSION> "<TITLE>" "<BODY_HTML>"
                                         Update a page
  confluence comments <PAGE_ID>          Get page comments
EOF
  exit 1
}

[[ $# -lt 2 ]] && usage

SERVICE="$1"; shift
ACTION="$1"; shift

case "$SERVICE" in
  jira)
    case "$ACTION" in
      projects)
        jira_get "/project/search?maxResults=50" | python3 -c "
import json,sys; d=json.load(sys.stdin)
for p in d.get('values',[]):
    print(f\"{p['key']:15s} {p['name']:45s} ({p.get('style','')})\")"
        ;;
      issue)
        [[ $# -lt 1 ]] && echo "Usage: jira issue <KEY>" && exit 1
        KEY=$(url_encode "$1")
        jira_get "/issue/$KEY?expand=renderedFields"
        ;;
      search)
        [[ $# -lt 1 ]] && echo "Usage: jira search \"<JQL>\"" && exit 1
        JQL=$(url_encode "$1")
        MAX=$(url_encode "${2:-50}")
        jira_get "/search?jql=$JQL&maxResults=$MAX"
        ;;
      create)
        [[ $# -lt 3 ]] && echo "Usage: jira create <PROJECT> <TYPE> \"<SUMMARY>\" [--desc \"<DESC>\"]" && exit 1
        DESC=""
        [[ "${4:-}" == "--desc" ]] && DESC="$5"
        PAYLOAD=$(JSON_MODE=create-issue PROJECT="$1" TYPE="$2" SUMMARY="$3" DESC="$DESC" build_json)
        jira_post "/issue" "$PAYLOAD"
        ;;
      edit)
        [[ $# -lt 2 ]] && echo "Usage: jira edit <KEY> '<JSON_FIELDS>'" && exit 1
        KEY=$(url_encode "$1")
        PAYLOAD=$(JSON_MODE=edit-issue FIELDS_JSON="$2" build_json)
        jira_put "/issue/$KEY" "$PAYLOAD"
        ;;
      transitions)
        [[ $# -lt 1 ]] && echo "Usage: jira transitions <KEY>" && exit 1
        KEY=$(url_encode "$1")
        jira_get "/issue/$KEY/transitions" | python3 -c "
import json,sys; d=json.load(sys.stdin)
for t in d.get('transitions',[]):
    print(f\"{t['id']:6s} {t['name']}\")"
        ;;
      transition)
        [[ $# -lt 2 ]] && echo "Usage: jira transition <KEY> <TRANSITION_ID>" && exit 1
        KEY=$(url_encode "$1")
        PAYLOAD=$(JSON_MODE=transition TRANSITION_ID="$2" build_json)
        jira_post "/issue/$KEY/transitions" "$PAYLOAD"
        ;;
      comment)
        [[ $# -lt 2 ]] && echo "Usage: jira comment <KEY> \"<BODY>\"" && exit 1
        KEY=$(url_encode "$1")
        PAYLOAD=$(JSON_MODE=comment TEXT="$2" build_json)
        jira_post "/issue/$KEY/comment" "$PAYLOAD"
        ;;
      worklog)
        [[ $# -lt 2 ]] && echo "Usage: jira worklog <KEY> <TIME>" && exit 1
        KEY=$(url_encode "$1")
        PAYLOAD=$(JSON_MODE=worklog TIME_SPENT="$2" build_json)
        jira_post "/issue/$KEY/worklog" "$PAYLOAD"
        ;;
      *) echo "Unknown jira action: $ACTION"; usage ;;
    esac
    ;;

  confluence)
    case "$ACTION" in
      spaces)
        confluence_get "/spaces?limit=50" | python3 -c "
import json,sys; d=json.load(sys.stdin)
for s in d.get('results',[]):
    print(f\"{s['id']:12s} {s['key']:10s} {s['name']}\")"
        ;;
      pages)
        [[ $# -lt 1 ]] && echo "Usage: confluence pages <SPACE_ID>" && exit 1
        SPACE=$(url_encode "$1")
        confluence_get "/spaces/$SPACE/pages?limit=50" | python3 -c "
import json,sys; d=json.load(sys.stdin)
for p in d.get('results',[]):
    print(f\"{p['id']:12s} {p['title']}\")"
        ;;
      page)
        [[ $# -lt 1 ]] && echo "Usage: confluence page <PAGE_ID>" && exit 1
        PAGE=$(url_encode "$1")
        confluence_get "/pages/$PAGE?body-format=atlas_doc_format"
        ;;
      search)
        [[ $# -lt 1 ]] && echo "Usage: confluence search \"<CQL>\"" && exit 1
        CQL=$(url_encode "$1")
        # Use v1 API for CQL search
        atlassian_curl -H "Accept: application/json" \
          "https://api.atlassian.com/ex/confluence/$ATLASSIAN_CLOUD_ID/rest/api/content/search?cql=$CQL&limit=25"
        ;;
      create)
        [[ $# -lt 3 ]] && echo "Usage: confluence create <SPACE_ID> \"<TITLE>\" \"<BODY_HTML>\"" && exit 1
        PAYLOAD=$(JSON_MODE=create-page SPACE_ID="$1" TITLE="$2" BODY_HTML="$3" build_json)
        confluence_post "/pages" "$PAYLOAD"
        ;;
      update)
        [[ $# -lt 4 ]] && echo "Usage: confluence update <PAGE_ID> <VERSION> \"<TITLE>\" \"<BODY_HTML>\"" && exit 1
        PAGE=$(url_encode "$1")
        PAYLOAD=$(JSON_MODE=update-page PAGE_ID="$1" VERSION="$2" TITLE="$3" BODY_HTML="$4" build_json)
        confluence_put "/pages/$PAGE" "$PAYLOAD"
        ;;
      comments)
        [[ $# -lt 1 ]] && echo "Usage: confluence comments <PAGE_ID>" && exit 1
        PAGE=$(url_encode "$1")
        confluence_get "/pages/$PAGE/footer-comments?limit=25"
        ;;
      *) echo "Unknown confluence action: $ACTION"; usage ;;
    esac
    ;;

  *) echo "Unknown service: $SERVICE"; usage ;;
esac
