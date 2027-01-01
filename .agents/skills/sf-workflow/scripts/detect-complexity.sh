#!/bin/bash

# Script to auto-suggest complexity level for a ticket
# Usage: detect-complexity.sh <ticket-number>

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Colors, only on a terminal and never when NO_COLOR is set (https://no-color.org, #1346): a tool that runs this
# script and reads its messages gets plain text. stdout and stderr are checked apart, since messages go to both:
# RED and the others colour what goes to stdout, ERR_RED what goes to stderr.
RED='' GREEN='' YELLOW='' BLUE='' PURPLE='' NC=''
if [[ -z "${NO_COLOR:-}" && -t 1 ]]; then
  RED='\033[0;31m' GREEN='\033[0;32m' YELLOW='\033[1;33m' BLUE='\033[0;34m' PURPLE='\033[0;35m' NC='\033[0m'
fi
ERR_RED='' ERR_NC=''
if [[ -z "${NO_COLOR:-}" && -t 2 ]]; then
  ERR_RED='\033[0;31m' ERR_NC='\033[0m'
fi

# Check arguments
if [[ $# -lt 1 ]]; then
  echo "Usage: detect-complexity.sh <ticket-number>" >&2
  exit 1
fi

TICKET_NUMBER=$1

# Load configuration
if [[ ! -f ".saasfoundry.json" ]]; then
  echo -e "${ERR_RED}Error: .saasfoundry.json not found${ERR_NC}" >&2
  exit 1
fi

WORKFLOW_TOOL=$(jq -r '.workflow.tool // empty' .saasfoundry.json)

if [[ -z "$WORKFLOW_TOOL" ]]; then
  echo -e "${ERR_RED}Error: No workflow tool configured${ERR_NC}" >&2
  exit 1
fi

# What a message puts before a ticket (`#` before a number, nothing before a key), from the ticket key grammar (#1575). The `.` tells an
# empty answer from no answer: a grammar that cannot be read refuses, as it does in workflow-cli.sh
TICKET_REF=$(source "$SKILL_DIR/lib/ticket-key.sh" 2>/dev/null && ticket_key_load && printf '%s.' "$TICKET_REF")
if [[ "$TICKET_REF" != *. ]]; then
  echo -e "${ERR_RED}Error: how this project writes a ticket cannot be read (${SKILL_DIR}/lib/ticket-key.sh). Nothing was analyzed. If the file is missing, run: sf update${ERR_NC}" >&2
  exit 2
fi
TICKET_REF=${TICKET_REF%.}

echo -e "${BLUE}Analyzing ticket ${TICKET_REF}${TICKET_NUMBER}...${NC}"
echo ""

# Get ticket details through workflow-cli.sh, which finds the tool CLI and asks it only for a command it declares (#1503): an adapter
# without `get-ticket` is refused there, naming the command (exit 2), instead of answering with something that scores as an empty title
TICKET_DATA=$("$SKILL_DIR/workflow-cli.sh" get-ticket "$TICKET_NUMBER" 2>&1)
FETCH_STATUS=$?

if [[ $FETCH_STATUS -ne 0 ]]; then
  echo -e "${ERR_RED}Error fetching ticket${ERR_NC}" >&2
  echo "$TICKET_DATA" >&2
  exit "$FETCH_STATUS"
fi

# Extract title and description
TITLE=$(echo "$TICKET_DATA" | grep "^Title:" | sed 's/^Title: //')
DESCRIPTION=$(echo "$TICKET_DATA" | grep -A 100 "^Description:" | tail -n +2)

# A ticket that answered without a title is not scored: the answer is not what `get-ticket` is declared to print
if [[ -z "$TITLE" ]]; then
  echo -e "${ERR_RED}Error: the '${WORKFLOW_TOOL}' adapter answered \`get-ticket ${TICKET_NUMBER}\` with no \`Title:\` line, so there is nothing to score.${ERR_NC}" >&2
  echo "$TICKET_DATA" >&2
  exit 2
fi

echo -e "${PURPLE}Title:${NC} $TITLE"
echo ""

# Complexity scoring
SCORE=0
REASONS=()

# Check for bug keywords
if echo "$TITLE $DESCRIPTION" | grep -iE "(bug|fix|error|broken|issue|regression)" >/dev/null; then
  REASONS+=("🐛 Bug-related keywords detected")
  SCORE=$((SCORE - 10))  # Negative score = lower complexity
fi

# Check for simple keywords
if echo "$TITLE $DESCRIPTION" | grep -iE "(typo|doc|readme|comment|rename|format)" >/dev/null; then
  REASONS+=("🟢 Simple task keywords detected")
  SCORE=$((SCORE - 5))
fi

# Check for complex/critical keywords
if echo "$TITLE $DESCRIPTION" | grep -iE "(auth|security|payment|oauth|encryption|migration|refactor)" >/dev/null; then
  REASONS+=("🔴 Complex/critical keywords detected")
  SCORE=$((SCORE + 15))
fi

# Check for integration keywords
if echo "$TITLE $DESCRIPTION" | grep -iE "(integration|api|third-party|service|webhook)" >/dev/null; then
  REASONS+=("🟡 Integration keywords detected")
  SCORE=$((SCORE + 5))
fi

# Estimate file impact based on description length and detail
DESC_LENGTH=${#DESCRIPTION}
if [[ $DESC_LENGTH -gt 500 ]]; then
  REASONS+=("📝 Detailed description suggests multiple components")
  SCORE=$((SCORE + 5))
fi

# Check for multi-file indicators
if echo "$DESCRIPTION" | grep -iE "(frontend|backend|database|api|ui)" | wc -l | grep -E "[2-9]|[1-9][0-9]" >/dev/null; then
  REASONS+=("📦 Multiple layers/components mentioned")
  SCORE=$((SCORE + 5))
fi

# Determine complexity based on score
if [[ $SCORE -le -5 ]]; then
  SUGGESTED="bug"
  LABEL="🐛 Bug Fix"
  COLOR=$RED
elif [[ $SCORE -le 5 ]]; then
  SUGGESTED="low"
  LABEL="🟢 Low Complexity"
  COLOR=$GREEN
elif [[ $SCORE -le 15 ]]; then
  SUGGESTED="medium"
  LABEL="🟡 Medium Complexity"
  COLOR=$YELLOW
else
  SUGGESTED="complex"
  LABEL="🔴 Complex / Critical"
  COLOR=$PURPLE
fi

# Display analysis
echo -e "${YELLOW}Analysis:${NC}"
for reason in "${REASONS[@]}"; do
  echo "  - $reason"
done
echo ""

echo -e "${COLOR}Suggested Complexity: ${LABEL}${NC}"
echo ""

# Load complexity config
CONFIG_FILE="$SKILL_DIR/complexity/${SUGGESTED}.yml"
if [[ -f "$CONFIG_FILE" ]]; then
  # Either quote style: the formatted copies of the profiles use single quotes.
  DESCRIPTION=$(grep "^description:" "$CONFIG_FILE" | sed -E "s/^description: *//; s/^\"(.*)\" *$/\1/; s/^'(.*)' *$/\1/")
  echo -e "${BLUE}What this means:${NC} $DESCRIPTION"
  echo ""
fi

# Output as JSON for programmatic use
echo ""
echo -e "${BLUE}JSON Output:${NC}"
echo "{\"suggested\": \"$SUGGESTED\", \"label\": \"$LABEL\", \"score\": $SCORE}"

exit 0
