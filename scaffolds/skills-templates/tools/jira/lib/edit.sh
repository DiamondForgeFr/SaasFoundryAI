# The title and the description of one Jira issue, rewritten (FR-BRD-005, #1579). Sourced by jira-cli.sh after lib/tickets.sh.
#
#   jira_edit_command <argument...>   `edit-ticket`: every check, one read, one PUT, then the ticket is read back
#
# What an edit promises:
# - What a person wrote is not taken away. The ticket is read just before it is written, and refused, exit 2, when it changed since the caller read it
#   (--if-revision) or when its description holds what lib/adf.jq cannot write again. The blocks the new text does not change keep the node Jira holds.
# - Jira has no lock and no "write if unchanged". What somebody saves between that read and the PUT, less than a second as a rule, is replaced, and nothing
#   here sees it: it stays in the history of the ticket in Jira. This is why the PUT is sent once, and never again after a wait.
# - Only the ticket read back says what became of it. An answer that was lost is never "nothing changed", even while the ticket still holds its old text.
# Texts stay on stdin, as in lib/text.sh. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

JIRA_EDIT_USAGE='edit-ticket <ticket> [--title <title>] [--body-file <file|->] [--if-revision <revision>] [--check] (a title, a body or both)'

# Two lines: what is written, "" when the ticket holds it already, "locked <kinds>" or "long <length>"; then what goes with it. From {ticket, title, body}: what
# Jira holds, the title as JSON or null, the ADF of the text or null. A text that reads the same as the one that is there is not written.
# shellcheck disable=SC2016
JIRA_EDIT_JQ="$JIRA_COUNT_JQ"'
  .ticket as $held
  | (if .title == null or .title == $held.summary then null else .title end) as $title
  | (if .body == null or (.body | adf_reading) == ($held.description | adf_reading) then null else .body end) as $sent
  | (if $sent == null then null else {held: $held.description, $sent} | adf_over end) as $new
  | if $sent != null and $held.locked != [] then "locked \($held.locked | join(", "))\n"
    elif $new != null and ($new.doc | counted) > $limit then "long \($new.doc | counted)\n"
    elif $title == null and $new == null then "same\n"
    else "write\n\($new.lost // [] | join(", "))\n"
      + ({fields: ((if $title == null then {} else {summary: $title} end) + (if $new == null then {} else {description: $new.doc} end))} | tojson) end'

# jira_read_content <ticket>: sets _content to its title and its text, and _revision
jira_read_content() {
  jira_issue "$1" summary,description '' "{$JIRA_CONTENT_JQ} | tojson"
  _content="$JIRA_ANSWER"
  jira_revision "$_content"
}

# jira_holds <title as JSON> <ADF of the text>: whether _content, just read, says both. An empty one was not asked for
jira_holds() {
  [[ "$(printf '%s' "{\"ticket\":$_content,\"title\":${1:-null},\"body\":${2:-null}}" | jq -r -L "$JIRA_LIB_DIR" "$JIRA_ADF"'
    (.title == null or .title == .ticket.summary) and (.body == null or (.body | adf_reading) == (.ticket.description | adf_reading))' 2>/dev/null)" == true ]]
}

jira_edit_command() {
  local ticket='' has_title='' has_body='' file='' wanted='' check='' what cause before request lost answer
  local _title='' _title_json='' _way='' _body='' _content='' _revision=''
  JIRA_NOT_DONE="Nothing was changed."
  JIRA_DIE_NOTE="$JIRA_NOT_DONE"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --check) check=yes ;;
      --title | --body-file | --if-revision)
        [[ $# -ge 2 ]] || jira_die "usage: $JIRA_WORKFLOW_CLI $JIRA_EDIT_USAGE"
        case "$1" in
          --title) _title="$2" has_title=yes ;;
          --body-file) file="$2" has_body=yes ;;
          *) wanted="$2" ;;
        esac
        shift
        ;;
      *)
        [[ -z "$ticket" && "$1" != -* ]] || jira_die "usage: $JIRA_WORKFLOW_CLI $JIRA_EDIT_USAGE"
        ticket="$1"
        ;;
    esac
    shift
  done
  [[ -n "$ticket" && -n "$has_title$has_body" ]] || jira_die "usage: $JIRA_WORKFLOW_CLI $JIRA_EDIT_USAGE"
  JIRA_LEFT_CODE=2
  jira_ticket_key "$ticket"
  [[ -z "$wanted" || "$wanted" =~ ^[0-9]+-[0-9]+$ ]] || jira_refuse_creation "--if-revision takes the \`revision\` that get-ticket $ticket --json gives"
  [[ -z "$has_title" ]] || jira_read_title
  if [[ -n "$has_body" ]]; then
    jira_convert_text "$file" "$JIRA_DESCRIPTION_JQ if refused == null and unseen then \"blank\" else described(tojson) end" "the text of the ticket"
    [[ "$_way" != blank ]] || jira_refuse_creation "the text of the ticket is empty" "To empty a description on purpose, do it in Jira."
    [[ "$_way" == ok && "$_body" == '{'* ]] || jira_refuse_creation "the text of the ticket could not be converted"
  fi
  what="${has_title:+title}${has_title:+${has_body:+ and }}${has_body:+body}"

  jira_resolve_credentials
  jira_own_links
  JIRA_FACT_INCLUDE="$JIRA_ADF"
  JIRA_DIE_NOTE="$ticket was not read. $JIRA_NOT_DONE"
  jira_read_content "$ticket"
  before="$_revision"
  [[ -z "$wanted" || "$wanted" == "$before" ]] || jira_refuse_creation "$ticket was changed since it was read" "Read it again: $JIRA_WORKFLOW_CLI get-ticket $ticket --json"
  answer="$(printf '%s' "{\"ticket\":$_content,\"title\":${_title_json:-null},\"body\":${_body:-null}}" \
    | jq -r -L "$JIRA_LIB_DIR" --argjson limit "$JIRA_COMMENT_LIMIT" "$JIRA_ADF $JIRA_EDIT_JQ" 2>/dev/null)" || answer=''
  case "$answer" in
    write$'\n'*$'\n{"fields":'*) ;;
    same*)
      # Without --check too: run again after a lost answer, it has nothing left to do
      printf '%b✓ %s of %s already as asked: nothing to write%b\n' "$GREEN" "$what" "$ticket" "$NC"
      return 0
      ;;
    locked\ *)
      answer="${answer%%$'\n'*}"
      answer="${answer#locked }"
      [[ "$answer" != markdown ]] || jira_refuse_creation "the description of $ticket would not read the same once it is written again (markdown): marks of Markdown were typed in it in Jira, such as a line of three backticks or a \`1.\`, or two lists follow each other" "Take them out in Jira, or edit it there. A comment can say what to change: $JIRA_WORKFLOW_CLI comment $ticket <file|->"
      jira_refuse_creation "the description of $ticket holds what this adapter cannot write again ($answer), and a rewrite would destroy it" "Edit it in Jira. A comment can say what to change: $JIRA_WORKFLOW_CLI comment $ticket <file|->"
      ;;
    long\ *)
      answer="${answer%%$'\n'*}"
      jira_refuse_creation "the text of the ticket is ${answer#long } characters long in the format of Jira, and Jira takes $JIRA_COMMENT_LIMIT characters at most" "Shorten it, or put the detail in a page and link to it."
      ;;
    *) jira_refuse_creation "the change could not be prepared (jq failed)" ;;
  esac
  request="${answer#*$'\n'}"
  lost="${request%%$'\n'*}" request="${request#*$'\n'}"
  if [[ -n "$check" ]]; then
    printf '%b✓ %s of %s can be rewritten%b\n' "$GREEN" "$what" "$ticket" "$NC"
    # For a caller, one line with names of lib/adf.jq: what the write would take away, and only say
    [[ -z "$lost" ]] || printf 'Loses: %s\n' "$lost"
    return 0
  fi
  [[ -z "$lost" ]] || printf 'Notice: the text that is replaced had what the new one cannot have (%s). The history of %s in Jira keeps it.\n' "$lost" "$ticket" >&2

  jira_may_have_written "it is not known whether the $what of $ticket was rewritten."
  # Exit 2 would say that nothing was sent
  JIRA_LEFT_CODE=1
  JIRA_DIE_NOTE="Read it first: $JIRA_SELF get-ticket $ticket"
  JIRA_DIE_AGAIN="run the command again if it still holds the old text."
  JIRA_DIE_NEEDS="The account needs the Edit issues permission, and a scoped token the scope write:jira-work."
  JIRA_ONCE=yes
  jira_try PUT "/rest/api/3/issue/$ticket" "$request"
  JIRA_ONCE=''
  cause="${JIRA_CAUSE:-HTTP $JIRA_STATUS}"
  case "$JIRA_STATUS:$cause" in
    2??:*) ;;
    # They do not say whether it was done
    408:* | 409:* | 5??:*) ;;
    # No connection was made, so nothing was sent
    4??:* | :*"(curl exit "[567]")")
      JIRA_DIE_OUTCOME="the $what of $ticket was not rewritten."
      JIRA_DIE_NOTE='' JIRA_DIE_AGAIN="run the command again."
      case "$JIRA_STATUS" in
        # Sent again as it is, it would be refused again, and no permission changes that
        413) JIRA_DIE_NOTE="Shorten the text, or put the detail in a page and link to it." JIRA_DIE_AGAIN='' ;;
        400) JIRA_DIE_NOTE="Jira does not take this $what as it is: too long, or against a rule of the project. Change it, or edit the ticket in Jira." JIRA_DIE_AGAIN='' ;;
      esac
      [[ -z "$JIRA_CAUSE" ]] || jira_die "$cause"
      jira_fail_status
      ;;
  esac
  [[ "$JIRA_STATUS" == 2?? ]] || printf 'Notice: Jira did not confirm the change (%s). %s is read again.\n' "$cause" "$ticket" >&2
  answer="$JIRA_STATUS"
  jira_read_content "$ticket"
  if ! jira_holds "$_title_json" "$_body"; then
    if [[ "$answer" != 2?? && "$_revision" == "$before" ]]; then
      # It may still be on its way: the ticket holds its old text, which proves nothing
      JIRA_DIE_NOTE="$ticket held its old text just now, and Jira may still apply the change. Read it again in a minute: $JIRA_SELF get-ticket $ticket"
      jira_die "$cause"
    fi
    [[ "$answer" != 2?? ]] || JIRA_DIE_OUTCOME="$ticket was sent its new $what, and holds something else now."
    JIRA_DIE_NOTE="Somebody may have changed it at the same moment. The history of the ticket in Jira tells every change. Read it before you write it again: $JIRA_SELF get-ticket $ticket"
    JIRA_DIE_AGAIN="make the change on what it holds now."
    jira_die "what Jira gives back is not what was sent ($cause)"
  fi
  trap - HUP INT TERM
  printf '%b✓ %s of %s rewritten%b\n' "$GREEN" "$what" "$ticket" "$NC"
}
