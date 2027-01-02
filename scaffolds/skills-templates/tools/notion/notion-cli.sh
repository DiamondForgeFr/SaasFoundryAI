#!/usr/bin/env bash
# Tracing goes off before anything is read, and stays off: under `bash -x` the token would be printed (#1585).
{ set +x +v; } 2>/dev/null
# The credentials stay variables of this script: no process it starts receives them.
set +a
export -n NOTION_API_TOKEN NOTION_API_VERSION

# Notion CLI wrapper — direct REST API calls, no MCP required.
# Usage: notion-cli.sh <action> [args...]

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
# Resolution order:
#   1. ~/.claude/credentials/notion/<account>.env   (account comes from .saasfoundry.json)
#   2. <skill-folder>/.env                          (dev-only fallback)
load_credentials() {
  local TOOL_NAME="notion"
  local CREDENTIALS_DIR="$HOME/.claude/credentials/$TOOL_NAME"
  local MANIFEST_PATH=".saasfoundry.json"

  if [[ -f "$MANIFEST_PATH" ]]; then
    ACCOUNT_NAME=$(python3 -c "
import json, sys
try:
    with open(sys.argv[1]) as f:
        manifest = json.load(f)
        accounts = manifest.get('skillsAccounts', {})
        print(accounts.get(sys.argv[2], ''), end='')
except: pass
" "$MANIFEST_PATH" "$TOOL_NAME" 2>/dev/null)

    if [[ -n "$ACCOUNT_NAME" ]]; then
      CREDENTIALS_FILE="$CREDENTIALS_DIR/$ACCOUNT_NAME.env"
      if [[ -f "$CREDENTIALS_FILE" ]]; then
        read_credentials "$CREDENTIALS_FILE" NOTION_API_TOKEN NOTION_API_VERSION
        return
      else
        echo "Error: Account '$ACCOUNT_NAME' configured but credentials not found at $CREDENTIALS_FILE" >&2
        echo "Run: sf tools add $TOOL_NAME $ACCOUNT_NAME" >&2
        exit 1
      fi
    fi
  fi

  if [[ -f "$SCRIPT_DIR/.env" ]]; then
    read_credentials "$SCRIPT_DIR/.env" NOTION_API_TOKEN NOTION_API_VERSION
  else
    echo "Error: No Notion credentials found. Either:" >&2
    echo "  1. Run 'sf tools add $TOOL_NAME <account>' and 'sf tools use $TOOL_NAME <account>'" >&2
    echo "  2. Create $SCRIPT_DIR/.env with NOTION_API_TOKEN + NOTION_API_VERSION" >&2
    exit 1
  fi
}

load_credentials

: "${NOTION_API_VERSION:=2022-06-28}"
BASE="https://api.notion.com/v1"

notion_curl()  { curl_with_secret header "Authorization: Bearer $NOTION_API_TOKEN" -sS -H "Notion-Version: $NOTION_API_VERSION" "$@"; }
notion_get()   { notion_curl "$BASE$1"; }
notion_post()  { notion_curl -H "Content-Type: application/json" -X POST  -d "$2" "$BASE$1"; }
notion_patch() { notion_curl -H "Content-Type: application/json" -X PATCH -d "$2" "$BASE$1"; }

# Build a JSON payload from env-var inputs. Never string-interpolate user data
# into heredocs — single quotes / newlines break out of string literals and
# allow arbitrary code to execute with the NOTION_API_TOKEN in scope.
build_json() {
  python3 - <<'PY'
import json, os, sys
mode = os.environ['JSON_MODE']
if mode == 'search':
    print(json.dumps({'query': os.environ['QUERY'], 'page_size': 20}))
elif mode == 'create-page':
    payload = {
        'parent': {'page_id': os.environ['PARENT_ID']},
        'properties': {'title': [{'text': {'content': os.environ['TITLE']}}]}
    }
    content = os.environ.get('CONTENT', '')
    if content:
        payload['children'] = [{
            'object': 'block',
            'type': 'paragraph',
            'paragraph': {'rich_text': [{'type': 'text', 'text': {'content': content}}]}
        }]
    print(json.dumps(payload))
elif mode == 'update-page':
    props = json.loads(os.environ['PROPERTIES_JSON'])
    print(json.dumps({'properties': props}))
elif mode == 'create-database':
    schema = json.loads(os.environ['SCHEMA_JSON'])
    print(json.dumps({
        'parent': {'page_id': os.environ['PARENT_ID']},
        'title': [{'text': {'content': os.environ['TITLE']}}],
        'properties': schema
    }))
elif mode == 'add-comment':
    print(json.dumps({
        'parent': {'page_id': os.environ['PAGE_ID']},
        'rich_text': [{'text': {'content': os.environ['TEXT']}}]
    }))
elif mode == 'query-database':
    try:
        print(json.dumps(json.loads(os.environ['FILTER_JSON'])))
    except ValueError as error:
        sys.exit(f'Error: the filter is not valid JSON, so nothing was sent: {error}')
else:
    print(f'Unknown JSON_MODE: {mode}', file=sys.stderr)
    sys.exit(2)
PY
}

usage() {
  cat <<'EOF'
Usage: notion-cli.sh <action> [args...]

PAGES & BLOCKS:
  search "<QUERY>"                       Search pages and databases
  page <PAGE_ID>                         Get page properties
  page-content <PAGE_ID>                 Get page block children (content)
  create-page <PARENT_ID> "<TITLE>" ["<CONTENT_MD>"]
                                         Create a page (parent = page or DB)
  update-page <PAGE_ID> '<PROPERTIES_JSON>'
                                         Update page properties
  archive-page <PAGE_ID>                 Archive (delete) a page

DATABASES:
  database <DB_ID>                       Get database schema
  query-database <DB_ID> ['<FILTER_JSON>']
                                         Query a database (optional filter)
  create-database <PARENT_ID> "<TITLE>" '<SCHEMA_JSON>'
                                         Create a database

COMMENTS:
  comments <PAGE_ID>                     Get comments on a page
  add-comment <PAGE_ID> "<TEXT>"         Add a comment to a page

USERS:
  users                                  List all users
  me                                     Get bot user info (smoke-test the token)
EOF
  exit 1
}

# Parse page ID from URL or raw ID
parse_id() {
  local input="$1"
  if [[ "$input" == *"notion.so"* ]] || [[ "$input" == *"notion.site"* ]]; then
    local hex
    hex=$(echo "$input" | grep -oE '[0-9a-f]{32}' | tail -1)
    if [[ -n "$hex" ]]; then
      echo "${hex:0:8}-${hex:8:4}-${hex:12:4}-${hex:16:4}-${hex:20:12}"
      return
    fi
  fi
  echo "$input"
}

# url_id <page or database>: its ID as one part of a URL (#1666). A plain ID starts no process.
url_id() {
  local id
  id=$(parse_id "$1") || return 1
  if (LC_ALL=C; [[ "$id" != *[!a-zA-Z0-9._~-]* ]]); then
    printf '%s' "$id"
  else
    python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$id"
  fi
}

[[ $# -lt 1 ]] && usage

ACTION="$1"; shift

case "$ACTION" in
  search)
    [[ $# -lt 1 ]] && echo "Usage: notion-cli.sh search \"<QUERY>\"" && exit 1
    PAYLOAD=$(JSON_MODE=search QUERY="$1" build_json)
    notion_post "/search" "$PAYLOAD" | python3 -c "
import json,sys; d=json.load(sys.stdin)
for r in d.get('results',[]):
    obj_type = r.get('object','')
    obj_id = r.get('id','')
    title = ''
    if obj_type == 'page':
        props = r.get('properties',{})
        for k,v in props.items():
            if v.get('type') == 'title':
                title_arr = v.get('title',[])
                title = ''.join([t.get('plain_text','') for t in title_arr])
                break
        if not title:
            title = '(untitled)'
    elif obj_type == 'database':
        title_arr = r.get('title',[])
        title = ''.join([t.get('plain_text','') for t in title_arr])
    print(f'{obj_type:10s} {obj_id}  {title}')
"
    ;;

  page)
    [[ $# -lt 1 ]] && echo "Usage: notion-cli.sh page <PAGE_ID>" && exit 1
    PAGE_ID=$(url_id "$1")
    notion_get "/pages/$PAGE_ID"
    ;;

  page-content)
    [[ $# -lt 1 ]] && echo "Usage: notion-cli.sh page-content <PAGE_ID>" && exit 1
    PAGE_ID=$(url_id "$1")
    notion_get "/blocks/$PAGE_ID/children?page_size=100"
    ;;

  create-page)
    [[ $# -lt 2 ]] && echo "Usage: notion-cli.sh create-page <PARENT_ID> \"<TITLE>\" [\"<CONTENT>\"]" && exit 1
    PARENT_ID=$(parse_id "$1")
    PAYLOAD=$(JSON_MODE=create-page PARENT_ID="$PARENT_ID" TITLE="$2" CONTENT="${3:-}" build_json)
    notion_post "/pages" "$PAYLOAD"
    ;;

  update-page)
    [[ $# -lt 2 ]] && echo "Usage: notion-cli.sh update-page <PAGE_ID> '<PROPERTIES_JSON>'" && exit 1
    PAGE_ID=$(url_id "$1")
    PAYLOAD=$(JSON_MODE=update-page PROPERTIES_JSON="$2" build_json)
    notion_patch "/pages/$PAGE_ID" "$PAYLOAD"
    ;;

  archive-page)
    [[ $# -lt 1 ]] && echo "Usage: notion-cli.sh archive-page <PAGE_ID>" && exit 1
    PAGE_ID=$(url_id "$1")
    notion_patch "/pages/$PAGE_ID" '{"archived":true}'
    ;;

  database)
    [[ $# -lt 1 ]] && echo "Usage: notion-cli.sh database <DB_ID>" && exit 1
    DB_ID=$(url_id "$1")
    notion_get "/databases/$DB_ID"
    ;;

  query-database)
    [[ $# -lt 1 ]] && echo "Usage: notion-cli.sh query-database <DB_ID> ['<FILTER_JSON>']" && exit 1
    DB_ID=$(url_id "$1"); FILTER="${2:-}"
    [[ -n "$FILTER" ]] || FILTER='{}'
    PAYLOAD=$(JSON_MODE=query-database FILTER_JSON="$FILTER" build_json)
    notion_post "/databases/$DB_ID/query" "$PAYLOAD"
    ;;

  create-database)
    [[ $# -lt 3 ]] && echo "Usage: notion-cli.sh create-database <PARENT_ID> \"<TITLE>\" '<SCHEMA_JSON>'" && exit 1
    PARENT_ID=$(parse_id "$1")
    PAYLOAD=$(JSON_MODE=create-database PARENT_ID="$PARENT_ID" TITLE="$2" SCHEMA_JSON="$3" build_json)
    notion_post "/databases" "$PAYLOAD"
    ;;

  comments)
    [[ $# -lt 1 ]] && echo "Usage: notion-cli.sh comments <PAGE_ID>" && exit 1
    PAGE_ID=$(url_id "$1")
    notion_get "/comments?block_id=$PAGE_ID"
    ;;

  add-comment)
    [[ $# -lt 2 ]] && echo "Usage: notion-cli.sh add-comment <PAGE_ID> \"<TEXT>\"" && exit 1
    PAGE_ID=$(parse_id "$1")
    PAYLOAD=$(JSON_MODE=add-comment PAGE_ID="$PAGE_ID" TEXT="$2" build_json)
    notion_post "/comments" "$PAYLOAD"
    ;;

  users)
    notion_get "/users?page_size=100" | python3 -c "
import json,sys; d=json.load(sys.stdin)
for u in d.get('results',[]):
    print(f\"{u.get('type',''):8s} {u.get('id',''):36s} {u.get('name','')}\")
"
    ;;

  me)
    notion_get "/users/me"
    ;;

  *) echo "Unknown action: $ACTION"; usage ;;
esac
