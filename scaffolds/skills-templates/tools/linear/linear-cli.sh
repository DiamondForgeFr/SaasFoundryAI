#!/bin/bash
# Tracing goes off before anything is read, and stays off: under `bash -x` the token would be printed (#1585).
{ set +x +v; } 2>/dev/null
# The credentials stay variables of this script: no process it starts receives them.
set +a
export -n LINEAR_API_TOKEN LINEAR_TEAM_ID

# Linear CLI - Single CLI with subcommands
# Usage: ./linear-cli.sh <command> [args...]

set -e

# Colors, only on a terminal and never when NO_COLOR is set (https://no-color.org, #1346): a tool that runs this
# script and reads its messages gets plain text. stdout and stderr are checked apart, since messages go to both:
# RED and the others colour what goes to stdout, ERR_RED and the others what goes to stderr.
RED='' GREEN='' YELLOW='' BLUE='' NC=''
if [[ -z "${NO_COLOR:-}" && -t 1 ]]; then
  RED='\033[0;31m' GREEN='\033[0;32m' YELLOW='\033[1;33m' BLUE='\033[0;34m' NC='\033[0m'
fi
ERR_RED='' ERR_GREEN='' ERR_YELLOW='' ERR_BLUE='' ERR_NC=''
if [[ -z "${NO_COLOR:-}" && -t 2 ]]; then
  ERR_RED='\033[0;31m' ERR_GREEN='\033[0;32m' ERR_YELLOW='\033[1;33m' ERR_BLUE='\033[0;34m' ERR_NC='\033[0m'
fi

# Get command
COMMAND=$1
shift || true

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

# Load credentials
load_credentials() {
  local CREDENTIALS_DIR="$HOME/.claude/credentials/linear"
  local MANIFEST_PATH=".saasfoundry.json"

  # Check for project-level account configuration
  if [[ -f "$MANIFEST_PATH" ]]; then
    ACCOUNT_NAME=$(python3 -c "
import json, sys
try:
    with open(sys.argv[1]) as f:
        data = json.load(f)
        print(data.get('skillsAccounts', {}).get('linear', ''))
except:
    pass
" "$MANIFEST_PATH" 2>/dev/null || echo "")

    if [[ -n "$ACCOUNT_NAME" ]]; then
      CREDENTIALS_FILE="$CREDENTIALS_DIR/$ACCOUNT_NAME.env"
      if [[ -f "$CREDENTIALS_FILE" ]]; then
        read_credentials "$CREDENTIALS_FILE" LINEAR_API_TOKEN LINEAR_TEAM_ID
        echo -e "${ERR_BLUE}Using Linear account: $ACCOUNT_NAME${ERR_NC}" >&2
        return
      fi
    fi
  fi

  # Fallback to local .env
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [[ -f "$SCRIPT_DIR/.env" ]]; then
    read_credentials "$SCRIPT_DIR/.env" LINEAR_API_TOKEN LINEAR_TEAM_ID
  else
    echo -e "${ERR_RED}Error: No Linear credentials found${ERR_NC}" >&2
    echo "Run: sf tools add linear <account-name>" >&2
    exit 1
  fi
}

# Make authenticated Linear GraphQL request
linear_api() {
  local QUERY=$1

  curl_with_secret header "Authorization: $LINEAR_API_TOKEN" -s -X POST https://api.linear.app/graphql \
    -H "Content-Type: application/json" \
    -d "{\"query\": $(printf '%s' "$QUERY" | jq -Rs .)}"
}

# graphql_string <text>: the text as a string of a GraphQL query, its quotes included. Arguments are data (#1666): a quote in one must not end the string
# and change the query. GraphQL reads the escapes of a JSON string.
graphql_string() { printf '%s' "$1" | jq -Rs .; }

# Command: create-issue
cmd_create_issue() {
  if [ "$#" -lt 1 ]; then
    echo -e "${RED}Error: Missing arguments${NC}"
    echo "Usage: $0 create-issue <title> [description]"
    echo ""
    echo "Example:"
    echo "  $0 create-issue \"Add validation logic\""
    exit 1
  fi

  load_credentials

  TITLE=$1
  DESCRIPTION=${2:-""}

  echo -e "${YELLOW}Creating Linear issue '${TITLE}'...${NC}"

  QUERY="mutation {
    issueCreate(input: {
      teamId: \"$LINEAR_TEAM_ID\"
      title: $(graphql_string "$TITLE")
      description: $(graphql_string "$DESCRIPTION")
    }) {
      success
      issue {
        id
        identifier
        url
        title
      }
    }
  }"

  RESULT=$(linear_api "$QUERY")

  if echo "$RESULT" | jq -e '.data.issueCreate.success' > /dev/null 2>&1; then
    ISSUE_ID=$(echo "$RESULT" | jq -r '.data.issueCreate.issue.identifier')
    ISSUE_URL=$(echo "$RESULT" | jq -r '.data.issueCreate.issue.url')

    echo -e "${GREEN}✓ Issue ${ISSUE_ID} created${NC}"
    echo "URL: $ISSUE_URL"
  else
    echo -e "${RED}Error: Failed to create issue${NC}"
    echo "$RESULT" | jq '.'
    exit 1
  fi
}

# Command: create-sub-issue
cmd_create_sub_issue() {
  if [ "$#" -lt 2 ]; then
    echo -e "${RED}Error: Missing arguments${NC}"
    echo "Usage: $0 create-sub-issue <parent-id> <title>"
    echo ""
    echo "Example:"
    echo "  $0 create-sub-issue ABC-123 \"Backend API\""
    exit 1
  fi

  load_credentials

  PARENT_ID=$1
  TITLE=$2

  echo -e "${YELLOW}Creating sub-issue for ${PARENT_ID}...${NC}"

  # First, get parent issue's internal ID
  PARENT_QUERY="query {
    issue(id: $(graphql_string "$PARENT_ID")) {
      id
    }
  }"

  PARENT_RESULT=$(linear_api "$PARENT_QUERY")
  PARENT_INTERNAL_ID=$(echo "$PARENT_RESULT" | jq -r '.data.issue.id')

  if [ -z "$PARENT_INTERNAL_ID" ] || [ "$PARENT_INTERNAL_ID" = "null" ]; then
    echo -e "${RED}Error: Parent issue ${PARENT_ID} not found${NC}"
    exit 1
  fi

  # Create sub-issue
  QUERY="mutation {
    issueCreate(input: {
      teamId: \"$LINEAR_TEAM_ID\"
      title: $(graphql_string "$TITLE")
      parentId: $(graphql_string "$PARENT_INTERNAL_ID")
    }) {
      success
      issue {
        id
        identifier
        url
        title
      }
    }
  }"

  RESULT=$(linear_api "$QUERY")

  if echo "$RESULT" | jq -e '.data.issueCreate.success' > /dev/null 2>&1; then
    ISSUE_ID=$(echo "$RESULT" | jq -r '.data.issueCreate.issue.identifier')
    ISSUE_URL=$(echo "$RESULT" | jq -r '.data.issueCreate.issue.url')

    echo -e "${GREEN}✓ Sub-issue ${ISSUE_ID} created and linked to ${PARENT_ID}${NC}"
    echo "URL: $ISSUE_URL"
  else
    echo -e "${RED}Error: Failed to create sub-issue${NC}"
    echo "$RESULT" | jq '.'
    exit 1
  fi
}

# Command: update-status
cmd_update_status() {
  if [ "$#" -lt 2 ]; then
    echo -e "${RED}Error: Missing arguments${NC}"
    echo "Usage: $0 update-status <issue-id> <status-name>"
    exit 1
  fi

  load_credentials

  ISSUE_ID=$1
  STATUS_NAME=$2

  echo -e "${YELLOW}Updating ${ISSUE_ID} to status '${STATUS_NAME}'...${NC}"

  # Get workflow state ID by name
  STATE_QUERY="query {
    team(id: \"$LINEAR_TEAM_ID\") {
      states {
        nodes {
          id
          name
        }
      }
    }
  }"

  STATE_RESULT=$(linear_api "$STATE_QUERY")
  STATE_ID=$(echo "$STATE_RESULT" | jq -r --arg name "$STATUS_NAME" '.data.team.states.nodes[] | select(.name == $name) | .id')

  if [ -z "$STATE_ID" ] || [ "$STATE_ID" = "null" ]; then
    echo -e "${RED}Error: Status '${STATUS_NAME}' not found${NC}"
    echo "Available statuses:"
    echo "$STATE_RESULT" | jq -r '.data.team.states.nodes[] | "  - \(.name)"'
    exit 1
  fi

  # Update issue
  QUERY="mutation {
    issueUpdate(id: $(graphql_string "$ISSUE_ID"), input: {
      stateId: $(graphql_string "$STATE_ID")
    }) {
      success
      issue {
        identifier
        state {
          name
        }
      }
    }
  }"

  RESULT=$(linear_api "$QUERY")

  if echo "$RESULT" | jq -e '.data.issueUpdate.success' > /dev/null 2>&1; then
    echo -e "${GREEN}✓ Updated ${ISSUE_ID} to '${STATUS_NAME}'${NC}"
  else
    echo -e "${RED}Error: Failed to update status${NC}"
    echo "$RESULT" | jq '.'
    exit 1
  fi
}

# Command: status
cmd_status() {
  if [ "$#" -lt 1 ]; then
    echo -e "${RED}Error: Missing issue ID${NC}"
    echo "Usage: $0 status <issue-id>"
    exit 1
  fi

  load_credentials

  ISSUE_ID=$1

  QUERY="query {
    issue(id: $(graphql_string "$ISSUE_ID")) {
      identifier
      title
      state {
        name
      }
      assignee {
        name
      }
      description
    }
  }"

  RESULT=$(linear_api "$QUERY")

  if echo "$RESULT" | jq -e '.data.issue' > /dev/null 2>&1; then
    TITLE=$(echo "$RESULT" | jq -r '.data.issue.title')
    STATUS=$(echo "$RESULT" | jq -r '.data.issue.state.name')
    ASSIGNEE=$(echo "$RESULT" | jq -r '.data.issue.assignee.name // "Unassigned"')

    echo -e "${BLUE}${ISSUE_ID}: ${TITLE}${NC}"
    echo "Status: $STATUS"
    echo "Assignee: $ASSIGNEE"
  else
    echo -e "${RED}Error: Issue ${ISSUE_ID} not found${NC}"
    echo "$RESULT" | jq '.'
    exit 1
  fi
}

# Command: list
cmd_list() {
  load_credentials

  STATUS_FILTER=${1:-""}

  echo -e "${YELLOW}Listing issues...${NC}"

  if [ -n "$STATUS_FILTER" ]; then
    QUERY="query {
      issues(filter: {
        team: { id: { eq: \"$LINEAR_TEAM_ID\" } }
        state: { name: { eq: $(graphql_string "$STATUS_FILTER") } }
      }) {
        nodes {
          identifier
          title
          state {
            name
          }
        }
      }
    }"
  else
    QUERY="query {
      issues(filter: {
        team: { id: { eq: \"$LINEAR_TEAM_ID\" } }
      }) {
        nodes {
          identifier
          title
          state {
            name
          }
        }
      }
    }"
  fi

  RESULT=$(linear_api "$QUERY")

  echo "$RESULT" | jq -r '.data.issues.nodes[] | "\(.identifier): \(.title) [\(.state.name)]"'
}

# Main command router
case "$COMMAND" in
  create-issue)
    cmd_create_issue "$@"
    ;;
  create-sub-issue)
    cmd_create_sub_issue "$@"
    ;;
  update-status)
    cmd_update_status "$@"
    ;;
  status)
    cmd_status "$@"
    ;;
  list)
    cmd_list "$@"
    ;;
  "")
    echo -e "${RED}Error: No command specified${NC}"
    echo ""
    echo "Usage: $0 <command> [args...]"
    echo ""
    echo "Available commands:"
    echo "  create-issue <title> [description]      - Create an issue"
    echo "  create-sub-issue <parent-id> <title>    - Create a sub-issue"
    echo "  update-status <issue-id> <status>       - Update issue status"
    echo "  status <issue-id>                       - Get current issue status"
    echo "  list [status]                           - List issues (optionally filtered)"
    exit 1
    ;;
  *)
    echo -e "${RED}Error: Unknown command '${COMMAND}'${NC}"
    echo "Available commands: create-issue, create-sub-issue, update-status, status, list"
    exit 1
    ;;
esac
