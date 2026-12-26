#!/bin/bash

# The ticket key grammar of the workflow scripts (#1575): how a ticket is written, in number style (`#12`, a GitHub issue) or in key style
# (`PROJ-12`, one project key per repository). `workflow.ticketKey` of .saasfoundry.json says which; absent means number style.
#
# Sourced, never run alone. `ticket_key_load [manifest]` reads the manifest once and sets:
#   TICKET_KEY_STYLE    number | key
#   TICKET_PROJECT_KEY  the project key, empty in number style
#   TICKET_REF          what a message puts before a ticket: `#`, or nothing
#   TICKET_ARG          how a usage text names a ticket: ticket-number, or ticket-key
#   TICKET_ERE          the expression of a ticket identifier, for `[[ =~ ]]`, `sed -E` and `grep -E`
#   TICKET_JQ_DEFS      the jq definitions, to put in front of a jq program
# It returns 2, with the refusal on stderr, when the field does not hold: a guard that cannot read the style is never skipped, and a field that
# does not hold is never read as number style. Only a validated project key reaches an expression or the text of a jq program.
#
# The same grammar in TypeScript is src/workflow/ticket-key.ts of the CLI; one table of cases runs through both. Works with bash 3.2 (macOS).

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  echo "ticket-key.sh is sourced by the workflow scripts, it does not run alone." >&2
  exit 1
fi

TICKET_KEY_STYLE="" TICKET_PROJECT_KEY="" TICKET_REF="" TICKET_ARG="" TICKET_ERE="" TICKET_JQ_DEFS=""

# One word per verdict: number, key:<project key>, or the fault. `\A` and `\z`, because jq's `$` accepts a trailing newline.
TICKET_KEY_READ_JQ='
  if type != "object" or (.workflow != null and (.workflow | type) != "object") then "unreadable"
  else (if .workflow == null then {} else .workflow end) as $workflow | $workflow.ticketKey as $field
    | if $field == null then "number"
      elif ($field | type) != "object" then "shape"
      elif $field.style == "number" then "number"
      elif $field.style != "key" then "style"
      elif ($field.projectKey | type) != "string" or ($field.projectKey | test("\\A[A-Z][A-Z0-9_]+\\z") | not) then "projectKey"
      elif $workflow.tool == "github-projects" then "tool"
      else "key:" + $field.projectKey
      end
  end'

# Built on ticket_re, ticket_scan_re and ticket_ref, which ticket_key_load writes for the style.
#   body_pattern($verb), body_tickets($verb)  the tickets of the body lines `<verb> <ticket>`; the input of body_tickets is the body
#   title_pattern, title_ticket               the ticket a title or a commit subject names (`[ref] …`, `type(ref): …`)
#   title_names_ticket($t)                    whether the title of a pull request names $t
#   literal, usable, *_pattern                the delivery and release branches of workflow.branchNaming
TICKET_KEY_JQ_BODY='
  def body_pattern($verb): "(?im)^\\s*" + $verb + "\\s+" + ticket_ref + "(" + ticket_scan_re + ")\\s*$";
  def body_tickets($verb): [(. // "") | scan(body_pattern($verb)) | .[0]];
  def title_pattern: "^\\[" + ticket_ref + "(?<a>" + ticket_re + ")\\](?:\\s|$)|^[[:alnum:]_.-]+\\(" + ticket_ref + "(?<b>" + ticket_re + ")\\)!?:";
  def title_ticket: (. // "") | capture(title_pattern) | (.a // .b);
  def title_names_ticket($t): (.title // "") | type == "string"
    and test("^\\[" + ticket_ref + $t + "\\](?:\\s|$)|^[[:alnum:]_.-]+\\(" + ticket_ref + $t + "\\)!?:");
  def literal: explode | map(. as $c | if [92,46,94,36,124,63,42,43,40,41,91,93,123,125] | index($c)
    then [92,$c] else [$c] end) | flatten | implode;
  def usable: select(type == "string")
    | select(([scan("\\{(?:N|ticket|number|issue-number)\\}")] | length) == 1)
    | select(([scan("\\{(?:description|name)\\}")] | length) <= 1);
  def ticket_pattern($ticket): usable
    | gsub("\\{(?:N|ticket|number|issue-number)\\}"; $ticket)
    | gsub("\\{(?:description|name)\\}"; "\u0000")
    | split("\u0000") | map(literal) | join(".+") | "^" + . + "$";
  def any_ticket_pattern: usable
    | gsub("\\{(?:N|ticket|number|issue-number)\\}"; "\u0001")
    | gsub("\\{(?:description|name)\\}"; "\u0000")
    | split("\u0000") | map(split("\u0001") | map(literal) | join(ticket_re)) | join(".+") | "^" + . + "$";
  def ticket_capture_pattern: usable
    | gsub("\\{(?:N|ticket|number|issue-number)\\}"; "\u0001")
    | gsub("\\{(?:description|name)\\}"; "\u0000")
    | split("\u0000") | map(split("\u0001") | map(literal) | join("(?<ticket>" + ticket_re + ")")) | join(".+") | "^" + . + "$";
  def release_pattern: select(type == "string") | select((split("{version}") | length) == 2)
    | split("{version}") | map(literal) | join(".+") | "^" + . + "$";
'

ticket_key_refuse() {
  local issue remediation
  local expected='Write {"style":"number"} or {"style":"key","projectKey":"PROJ"}, or remove the field.'
  case "$1" in
    shape) issue='workflow.ticketKey is not an object' remediation=$expected ;;
    style) issue='workflow.ticketKey.style is neither "number" nor "key"' remediation=$expected ;;
    projectKey)
      issue='workflow.ticketKey.projectKey is not a project key'
      remediation='With style "key", it matches ^[A-Z][A-Z0-9_]+$, for example PROJ.'
      ;;
    tool)
      issue='workflow.ticketKey.style is "key" and workflow.tool is "github-projects", whose tickets are GitHub issue numbers'
      remediation='Remove workflow.ticketKey, or set workflow.tool to the tool that holds the keys.'
      ;;
    *)
      issue='.saasfoundry.json could not be read as a manifest'
      remediation='Fix the manifest, or run `sf status` to see what is wrong with it.'
      ;;
  esac
  printf '✗ %s.\n  %s\n' "$issue" "$remediation" >&2
}

ticket_key_load() {
  local manifest=${1:-.saasfoundry.json} verdict="number" scan
  TICKET_KEY_STYLE="" TICKET_PROJECT_KEY="" TICKET_REF="" TICKET_ARG="" TICKET_ERE="" TICKET_JQ_DEFS=""
  # A link to nothing is a manifest that cannot be read, not one that is absent
  if [ -e "$manifest" ] || [ -L "$manifest" ]; then
    verdict=$(jq -r "$TICKET_KEY_READ_JQ" "$manifest" 2>/dev/null) || verdict="unreadable"
  fi
  case "$verdict" in
    number)
      TICKET_KEY_STYLE="number" TICKET_REF="#" TICKET_ARG="ticket-number" TICKET_ERE="[1-9][0-9]*"
      scan=$TICKET_ERE
      ;;
    # Two documents in the file give two verdicts, on two lines: not a manifest
    *$'\n'*)
      ticket_key_refuse unreadable
      return 2
      ;;
    key:*)
      TICKET_KEY_STYLE="key" TICKET_PROJECT_KEY=${verdict#key:} TICKET_ARG="ticket-key"
      TICKET_ERE="${TICKET_PROJECT_KEY}-[1-9][0-9]*"
      # The body scans ignore case, for `resolves`: a key does not
      scan="(?-i:${TICKET_ERE})"
      ;;
    *)
      ticket_key_refuse "$verdict"
      return 2
      ;;
  esac
  TICKET_JQ_DEFS="
  def ticket_re: \"${TICKET_ERE}\";
  def ticket_scan_re: \"${scan}\";
  def ticket_ref: \"${TICKET_REF}\";${TICKET_KEY_JQ_BODY}"
}

# ticket_is_valid <value>: whether it is a ticket of the project, as an argument is written. Needs ticket_key_load.
ticket_is_valid() {
  # A range such as [A-Z] follows the locale in some C libraries
  local LC_ALL=C pattern="^(${TICKET_ERE})\$"
  [ -n "$TICKET_ERE" ] && [[ "${1:-}" =~ $pattern ]]
}

ticket_expected_form() {
  if [ "$TICKET_KEY_STYLE" = "key" ]; then
    printf 'a ticket key such as %s-12' "$TICKET_PROJECT_KEY"
  else
    printf 'a ticket number such as 12'
  fi
}
