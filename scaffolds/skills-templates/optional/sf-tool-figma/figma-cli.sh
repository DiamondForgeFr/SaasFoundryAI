#!/usr/bin/env bash
# Tracing goes off before anything is read, and stays off: under `bash -x` the token would be printed (#1585).
{ set +x +v; } 2>/dev/null
# The credentials stay variables of this script: no process it starts receives them.
set +a
export -n FIGMA_API_TOKEN

# Figma CLI wrapper — replaces MCP with direct REST API calls
# Usage: figma-cli.sh <action> [args...]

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
  local TOOL_NAME="figma"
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
        read_credentials "$CREDENTIALS_FILE" FIGMA_API_TOKEN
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
    read_credentials "$SCRIPT_DIR/.env" FIGMA_API_TOKEN
  else
    echo "Error: No credentials found. Either:" >&2
    echo "  1. Run 'sf tools add $TOOL_NAME <account>' and 'sf tools use $TOOL_NAME <account>'" >&2
    echo "  2. Create $SCRIPT_DIR/.env with required credentials" >&2
    exit 1
  fi
}

load_credentials

BASE="https://api.figma.com/v1"

figma_curl() { curl_with_secret header "X-Figma-Token: $FIGMA_API_TOKEN" -s "$@"; }
figma_get() { figma_curl "$BASE$1"; }

# Arguments are data (#1666): python3 receives them as arguments, never inside its source code, where a quote would end the string and the rest would run
# as Python.

# url_encode <text>: the text as one part of a URL, a path segment or the value of a query parameter. A plain ID starts no process.
url_encode() {
  if (LC_ALL=C; [[ "$1" != *[!a-zA-Z0-9._~-]* ]]); then
    printf '%s' "$1"
  else
    python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$1"
  fi
}

# json_object <name> <text>...: a JSON object of these texts.
json_object() { python3 -c 'import json, sys; print(json.dumps(dict(zip(sys.argv[1::2], sys.argv[2::2])), separators=(",", ":")))' "$@"; }

usage() {
  cat <<'EOF'
Usage: figma-cli.sh <action> [args...]

FILES & METADATA:
  me                                     Get current user info
  file <FILE_KEY>                        Get file metadata and document tree
  file-nodes <FILE_KEY> <NODE_IDS>       Get specific nodes (comma-separated IDs like "1:2,3:4")
  images <FILE_KEY> <NODE_IDS> [FORMAT]  Export nodes as images (format: png|jpg|svg|pdf, default: png)
  image-fills <FILE_KEY>                 Get image fill URLs

COMPONENTS & STYLES:
  components <FILE_KEY>                  List components in a file
  component-sets <FILE_KEY>              List component sets in a file
  styles <FILE_KEY>                      List styles in a file
  team-components <TEAM_ID>              List team library components
  team-styles <TEAM_ID>                  List team library styles

PROJECTS:
  team-projects <TEAM_ID>               List projects in a team
  project-files <PROJECT_ID>            List files in a project

COMMENTS:
  comments <FILE_KEY>                    List comments on a file
  add-comment <FILE_KEY> "<MESSAGE>"     Add a comment to a file

VARIABLES:
  variables <FILE_KEY>                   List local variables
  variable-collections <FILE_KEY>        List variable collections

VERSIONS:
  versions <FILE_KEY>                    List version history

PARSE URL:
  parse-url "<FIGMA_URL>"               Extract fileKey and nodeId from a Figma URL
EOF
  exit 1
}

# Parse Figma URL to extract fileKey and nodeId
parse_figma_url() {
  local url="$1"
  local file_key=""
  local node_id=""

  # figma.com/design/:fileKey/:fileName?node-id=X-Y
  if [[ "$url" =~ figma\.com/design/([^/]+) ]]; then
    file_key="${BASH_REMATCH[1]}"
  # figma.com/file/:fileKey
  elif [[ "$url" =~ figma\.com/file/([^/]+) ]]; then
    file_key="${BASH_REMATCH[1]}"
  # figma.com/board/:fileKey (FigJam)
  elif [[ "$url" =~ figma\.com/board/([^/]+) ]]; then
    file_key="${BASH_REMATCH[1]}"
  fi

  # Check for branch: /branch/:branchKey/
  if [[ "$url" =~ /branch/([^/]+)/ ]]; then
    file_key="${BASH_REMATCH[1]}"
  fi

  # Extract node-id parameter (convert - to :)
  if [[ "$url" =~ node-id=([0-9]+-[0-9]+) ]]; then
    node_id="${BASH_REMATCH[1]//-/:}"
  fi

  json_object fileKey "$file_key" nodeId "$node_id"
}

[[ $# -lt 1 ]] && usage

ACTION="$1"; shift

case "$ACTION" in
  me)
    figma_get "/me"
    ;;

  file)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh file <FILE_KEY>" && exit 1
    FILE_KEY=$(url_encode "$1")
    figma_get "/files/$FILE_KEY?depth=2"
    ;;

  file-nodes)
    [[ $# -lt 2 ]] && echo "Usage: figma-cli.sh file-nodes <FILE_KEY> <NODE_IDS>" && exit 1
    FILE_KEY=$(url_encode "$1")
    NODE_IDS=$(url_encode "$2")
    figma_get "/files/$FILE_KEY/nodes?ids=$NODE_IDS"
    ;;

  images)
    [[ $# -lt 2 ]] && echo "Usage: figma-cli.sh images <FILE_KEY> <NODE_IDS> [FORMAT]" && exit 1
    FILE_KEY=$(url_encode "$1")
    NODE_IDS=$(url_encode "$2")
    FORMAT=$(url_encode "${3:-png}")
    SCALE=$(url_encode "${4:-2}")
    figma_get "/images/$FILE_KEY?ids=$NODE_IDS&format=$FORMAT&scale=$SCALE"
    ;;

  image-fills)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh image-fills <FILE_KEY>" && exit 1
    FILE_KEY=$(url_encode "$1")
    figma_get "/files/$FILE_KEY/images"
    ;;

  components)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh components <FILE_KEY>" && exit 1
    FILE_KEY=$(url_encode "$1")
    figma_get "/files/$FILE_KEY/components" | python3 -c "
import json,sys; d=json.load(sys.stdin)
for c in d.get('meta',{}).get('components',[]):
    print(f\"{c.get('node_id',''):10s} {c.get('name','')}\")
"
    ;;

  component-sets)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh component-sets <FILE_KEY>" && exit 1
    FILE_KEY=$(url_encode "$1")
    figma_get "/files/$FILE_KEY/component_sets" | python3 -c "
import json,sys; d=json.load(sys.stdin)
for c in d.get('meta',{}).get('component_sets',[]):
    print(f\"{c.get('node_id',''):10s} {c.get('name','')}\")
"
    ;;

  styles)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh styles <FILE_KEY>" && exit 1
    FILE_KEY=$(url_encode "$1")
    figma_get "/files/$FILE_KEY/styles" | python3 -c "
import json,sys; d=json.load(sys.stdin)
for s in d.get('meta',{}).get('styles',[]):
    print(f\"{s.get('node_id',''):10s} {s.get('style_type',''):10s} {s.get('name','')}\")
"
    ;;

  team-components)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh team-components <TEAM_ID>" && exit 1
    TEAM_ID=$(url_encode "$1")
    figma_get "/teams/$TEAM_ID/components"
    ;;

  team-styles)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh team-styles <TEAM_ID>" && exit 1
    TEAM_ID=$(url_encode "$1")
    figma_get "/teams/$TEAM_ID/styles"
    ;;

  team-projects)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh team-projects <TEAM_ID>" && exit 1
    TEAM_ID=$(url_encode "$1")
    figma_get "/teams/$TEAM_ID/projects" | python3 -c "
import json,sys; d=json.load(sys.stdin)
for p in d.get('projects',[]):
    print(f\"{p.get('id',''):12s} {p.get('name','')}\")
"
    ;;

  project-files)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh project-files <PROJECT_ID>" && exit 1
    PROJECT_ID=$(url_encode "$1")
    figma_get "/projects/$PROJECT_ID/files" | python3 -c "
import json,sys; d=json.load(sys.stdin)
for f in d.get('files',[]):
    print(f\"{f.get('key',''):22s} {f.get('name',''):40s} {f.get('last_modified','')}\")
"
    ;;

  comments)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh comments <FILE_KEY>" && exit 1
    FILE_KEY=$(url_encode "$1")
    figma_get "/files/$FILE_KEY/comments" | python3 -c "
import json,sys; d=json.load(sys.stdin)
for c in d.get('comments',[]):
    user = c.get('user',{}).get('handle','')
    msg = c.get('message','')[:80]
    print(f\"{user:20s} {msg}\")
"
    ;;

  add-comment)
    [[ $# -lt 2 ]] && echo "Usage: figma-cli.sh add-comment <FILE_KEY> \"<MESSAGE>\"" && exit 1
    FILE_KEY=$(url_encode "$1")
    PAYLOAD=$(json_object message "$2")
    figma_curl -H "Content-Type: application/json" \
      -X POST -d "$PAYLOAD" "$BASE/files/$FILE_KEY/comments"
    ;;

  variables)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh variables <FILE_KEY>" && exit 1
    FILE_KEY=$(url_encode "$1")
    figma_get "/files/$FILE_KEY/variables/local"
    ;;

  variable-collections)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh variable-collections <FILE_KEY>" && exit 1
    FILE_KEY=$(url_encode "$1")
    figma_get "/files/$FILE_KEY/variables/local" | python3 -c "
import json,sys; d=json.load(sys.stdin)
meta = d.get('meta',{})
for cid,c in meta.get('variableCollections',{}).items():
    print(f\"{cid:40s} {c.get('name','')}\")
"
    ;;

  versions)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh versions <FILE_KEY>" && exit 1
    FILE_KEY=$(url_encode "$1")
    figma_get "/files/$FILE_KEY/versions" | python3 -c "
import json,sys; d=json.load(sys.stdin)
for v in d.get('versions',[])[:20]:
    user = v.get('user',{}).get('handle','')
    label = v.get('label','') or '(auto)'
    print(f\"{v.get('created_at',''):25s} {user:20s} {label}\")
"
    ;;

  parse-url)
    [[ $# -lt 1 ]] && echo "Usage: figma-cli.sh parse-url \"<FIGMA_URL>\"" && exit 1
    parse_figma_url "$1"
    ;;

  *) echo "Unknown action: $ACTION"; usage ;;
esac
