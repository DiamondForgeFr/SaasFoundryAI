# The text of one Jira issue (FR-BRD-004, #1578): its description and its comments. Sourced by jira-cli.sh after lib/board.sh.
#
#   jira_show_ticket <key> [--json]     `get-ticket`: the title and the description; with --json, every comment too
#   jira_comment <key> <file|->         `comment`: the text is converted and measured, the project is read, then one POST
#   jira_normal_text <file|->           `normal-text`: the text as Jira will give it back. Calls nothing
#
# Jira holds ADF, the workflow Markdown: lib/adf.jq converts both ways. A text is data: it goes from a file, stdin or an answer to jq and to curl, on their
# stdin. It is no argument, no format, no part of a program, and in no temporary file, so a script that is killed leaves none.
# Comments read in part are never given: a page that fails, a total that disagrees or a comment deleted meanwhile is exit 1 with nothing on stdout.
# A comment is sent once, and said to be recorded only when Jira gave its id. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

JIRA_ADF='include "adf";'
JIRA_COMMENT_PAGE=50
# Jira keeps 5000 comments on an issue
JIRA_MAX_COMMENT_PAGES=200
# The most Jira takes in one comment, counted here on the JSON of its ADF
JIRA_COMMENT_LIMIT=32767
# A longer text is not even converted
JIRA_COMMENT_MAX_BYTES=1048576

# The one place that says whose text is believed: a revision of a spike, a sync comment, a ticket that says which decision created it. In the words of the
# contract, MEMBER is believed and NONE is not. Every person of the site with an Atlassian account is: commenting takes a permission of the project. An app, a
# customer of a service desk and nobody (Jira can let people comment without an account) are not, neither as the author nor as the last one who edited.
# shellcheck disable=SC2016
JIRA_AUTHOR_JQ='
  def association($people): if ($people | length > 0 and all(.[]; type == "object" and .accountType == "atlassian")) then "MEMBER" else "NONE" end;'

# One page. Each one after the first starts on the last comment already read: when another one is there, a comment was deleted meanwhile, and one that nobody
# read has taken its place. A comment added meanwhile comes at the end, and `total` counts it.
# shellcheck disable=SC2016
JIRA_COMMENTS_JQ="$JIRA_AUTHOR_JQ"'
  def comments($start; $last; $before):
    (.startAt | shape("number")) as $at | (.total | shape("number")) as $total
    | [.comments | shape("array")[] | {id: (.id | id), body: (.body | shape("object") | to_markdown), authorAssociation: association([.author, .updateAuthor])}
        # A person wrote it, and what it says now is not theirs
        + (if association([.author, .updateAuthor]) == "NONE" and association([.author]) == "MEMBER" then {editedByOther: true} else {} end)]
    | (if $last == "" then . else .[1:] end) as $new
    | ($before + ($new | length)) as $read
    | if $at != $start or ($last != "" and .[0].id != $last) then error("another page")
      elif $read > $total or ($read < $total and $new == []) then error("total")
      else {read: $read, total: $total, last: (.[-1].id // ""), comments: $new} end;'

# jira_read_comments <key>: sets JIRA_COMMENTS to an array of pages. The start is asked by what was read, so a page shorter than asked skips nothing.
jira_read_comments() {
  local read=0 total last='' start pages=0
  JIRA_COMMENTS=''
  while :; do
    [[ "$pages" -lt "$JIRA_MAX_COMMENT_PAGES" ]] || jira_die "$1 has more than $JIRA_MAX_COMMENT_PAGES pages of comments"
    pages=$((pages + 1))
    start=$((read > 0 ? read - 1 : 0))
    jira_fact "$JIRA_COMMENTS_JQ comments($start; \"$last\"; $read)" GET "/rest/api/3/issue/$1/comment?startAt=$start&maxResults=$JIRA_COMMENT_PAGE&orderBy=created"
    [[ "$JIRA_STATUS" == 2?? ]] || jira_fail_status
    IFS=' ' read -r read total last < <(printf '%s' "$JIRA_FACT" | jq -r '.data | objects | "\(.read) \(.total) \(.last)"')
    [[ "$read" =~ ^[0-9]+$ && "$total" =~ ^[0-9]+$ ]] || jira_die "Jira did not give page $pages of the comments whole: it is cut or has another shape, its total disagrees, or a comment was deleted meanwhile"
    JIRA_COMMENTS+=",$JIRA_FACT"
    [[ "$read" -lt "$total" ]] || break
  done
  JIRA_COMMENTS="[${JIRA_COMMENTS#,}]"
}

# Who wrote a comment is told by its association alone: an account is not printed. The address would name the site.
# `revision` stands for the title and the description that were read: `edit-ticket --if-revision` writes only while the ticket still has them. `bodyLocked`
# names what edit-ticket would destroy in the description, and is left out when there is nothing.
# shellcheck disable=SC2016
JIRA_TICKET_JQ=".mapping as \$mapping | $JIRA_DRIFT_JQ"'
  [.pages[].data.comments[]] as $comments
  | if ($comments | map(.id) | length != (unique | length)) then error("a comment twice") else .issue end
  | {
      number: .key,
      title: .summary,
      body,
      state: .status.state,
      stateReason: closed_as(.status.state; logical_status(.status.id); .properties["sf.workflow"] | record),
      url: null,
      labels,
      # Never null: a reader takes null for a ticket nobody started, and a Story in progress would have its body rewritten
      boardStatus: (.status.id as $id | first($mapping.statuses[] | select(.id == $id) | .logical) // "not mapped: \($id)"),
      comments: [$comments[] | del(.id)],
      revision: $revision
    } + (if .locked == [] then {} else {bodyLocked: .locked} end)'

# What a rewrite reads, and what a revision is made of. `description` is the document itself, as Jira gives it
JIRA_CONTENT_JQ='summary, description, body: (.description | to_markdown), locked: (.description | adf_locked)'

# jira_revision <json with the content>: sets _revision to the size and the sum of the title and the description. It tells two readings of one ticket apart, and is
# no protection against a person who would want two texts to have the same sum. Not `updated`, the date Jira gives: a comment changes it too.
jira_revision() {
  local content sum size rest
  _revision=''
  content="$(printf '%s' "$1" | jq -cS -L "$JIRA_LIB_DIR" "$JIRA_ADF [.summary, (.description | adf_plain)]" 2>/dev/null)" || content=''
  [[ "$content" == '["'*']' ]] && read -r sum size rest < <(printf '%s' "$content" | cksum 2>/dev/null)
  [[ "${sum:-}" =~ ^[0-9]+$ && "${size:-}" =~ ^[0-9]+$ ]] || jira_die "the text of the ticket could not be summed up (jq or cksum failed)"
  _revision="$size-$sum"
}

jira_show_ticket() {
  local json='' argument _revision rest=()
  for argument in "$@"; do
    if [[ "$argument" == --json ]]; then json=yes; else rest+=("$argument"); fi
  done
  [[ ${#rest[@]} -eq 1 ]] || jira_die "usage: jira-cli.sh get-ticket <ticket> [--json]"
  jira_one_ticket "${rest[0]}"
  [[ -z "$json" ]] || jira_need_mapping
  jira_resolve_credentials
  JIRA_FACT_INCLUDE="$JIRA_ADF"
  if [[ -z "$json" ]]; then
    # The dot keeps the line ends a command substitution would drop: an empty description is an empty line, as the GitHub adapter prints it
    jira_issue "$_ticket" summary,description '' '"Title: \(.summary)\nDescription:\n\(.description | to_markdown)."'
    printf '%s\n' "${JIRA_ANSWER%.}"
    return 0
  fi

  jira_issue "$_ticket" summary,description,status,labels sf.workflow "{key, status, labels, properties, $JIRA_CONTENT_JQ} | tojson"
  jira_revision "$JIRA_ANSWER"
  JIRA_DIE_NOTE="The comments of $_ticket were not all read. This is a failure, not a ticket with none."
  jira_read_comments "$_ticket"
  JIRA_ANSWER="$(printf '%s' "{\"mapping\":$JIRA_MAPPING,\"issue\":$JIRA_ANSWER,\"pages\":$JIRA_COMMENTS}" | jq -c "\"$_revision\" as \$revision | $JIRA_TICKET_JQ" 2>/dev/null)" || JIRA_ANSWER=''
  [[ "$JIRA_ANSWER" == "{"*"}" ]] || jira_die "the comments could not be put together: Jira gave one of them twice, or jq failed"
  printf '%s\n' "$JIRA_ANSWER"
}

# The length of an ADF as it is sent, in the units of Java, where an emoji counts for two.
# shellcheck disable=SC2016
JIRA_COUNT_JQ='
  def units: tojson | length + ([explode[] | select(. > 65535)] | length);
  # What Jira counts for a description: its ADF, until a real site says that it is the text alone (live check L2 of #1579). A creation, an edit and `normal-text`
  # ask here
  def counted: units;'

# What every text given to a command goes through first
# shellcheck disable=SC2016
JIRA_TEXT_JQ="$JIRA_COUNT_JQ"'
  def refused:
    if ($text | utf8bytelength) > $bytes then "huge"
    # jq reads what is not UTF-8 as this character: a text that holds it lost something, here or before
    elif any($text | explode[]; . == 0 or . == 65533) then "binary"
    else null end;
  # A text of characters nobody sees is an empty one: soft hyphen, joiners, word joiner, byte order mark
  def unseen: $text | adf_clean | test("\\A[\\s\u00ad\u200c\u200d\u2060\ufeff]*\\z");'

# Two lines: what became of the text, and the body to send. "as-is" is the ADF of the text, "as-code" the whole text in one block of code, which costs little
# more than its characters; a number is the length of that block, too long as well.
# shellcheck disable=SC2016
JIRA_COMMENT_JQ='
  if refused != null then refused
  elif unseen then "blank"
  else
    ($text | adf_clean | rtrimstr("\n")) as $clean
    | {version: 1, type: "doc", content: [$clean | adf_code_node("markdown")]} as $code
    | (if ($text | length) > 4 * $limit then null else $text | to_adf | if units <= $limit then . else null end end) as $rich
    | if $rich != null then "as-is\n" + ({body: $rich} | tojson)
      elif ($code | units) <= $limit then "as-code\n" + ({body: $code} | tojson)
      else $code | units | tostring end
  end'

# jira_convert_text <file|-> <program> <what the text is>: sets _way to the first line jq gives and _body to the rest, or ends the script with nothing sent. The
# text goes through a pipe, which jq opens as a file: no copy of it is made. A text every command refuses is refused here.
jira_convert_text() {
  local answer
  JIRA_DIE_NOTE="Give the path of a text file you can read, or - to give the text on stdin."
  if [[ "$1" == - ]]; then
    # On a closed stdin, the pipe below would wait for ever. Copied to another descriptor: bash takes 0 to 0 for nothing to do
    { : 3<&0; } 2>/dev/null || jira_die "stdin is closed, so there is no text to read. Nothing was sent." 2
  else
    [[ -e "$1" ]] || jira_die "the file of $3 does not exist. Nothing was sent."
    [[ ! -d "$1" ]] || jira_die "the file of $3 is a directory. Nothing was sent."
    [[ -r "$1" ]] || jira_die "the file of $3 cannot be read. Nothing was sent."
    exec 0<"$1" || jira_die "the file of $3 cannot be read. Nothing was sent."
  fi
  JIRA_DIE_NOTE=''
  # The dot keeps the line ends a command substitution would drop
  answer="$(
    set -o pipefail
    head -c "$((JIRA_COMMENT_MAX_BYTES + 1))" 2>/dev/null |
      jq -nj -L "$JIRA_LIB_DIR" --rawfile text /dev/stdin --argjson bytes "$JIRA_COMMENT_MAX_BYTES" --argjson limit "$JIRA_COMMENT_LIMIT" "$JIRA_ADF $JIRA_TEXT_JQ ($2) + \"\\n.\"" 2>/dev/null
  )" || jira_die "$3 could not be read or converted. Nothing was sent." 2
  [[ "$answer" == *$'\n.' ]] || jira_die "$3 could not be converted. Nothing was sent." 2
  answer="${answer%$'\n.'}"
  _way="${answer%%$'\n'*}"
  _body="${answer#*$'\n'}"
  case "$_way" in
    binary) jira_die "$3 is not a text in UTF-8: it holds a NUL, or a character that was lost. Save it as UTF-8. Nothing was sent." 2 ;;
    huge | raw\ * | [1-9]*)
      JIRA_DIE_NOTE="Shorten it, or put the detail in a page and link to it."
      case "$_way" in
        huge) _way="over $JIRA_COMMENT_MAX_BYTES bytes" ;;
        raw*) _way="${_way#raw } characters long" ;;
        *) _way="$_way characters long in the format of Jira" ;;
      esac
      jira_die "$3 is $_way, and Jira takes $JIRA_COMMENT_LIMIT characters at most. Nothing was sent." 2
      ;;
  esac
}

# Gives the links of _body that name an issue by its key alone the address of this site (adf_own_host of lib/adf.jq), after jira_resolve_credentials and before
# anything is sent. Jira's own text is given with the key in place of that address, and would else go back with a link that leads nowhere. The site goes to jq
# on stdin and into the request: it is in no argument, and nothing prints it.
jira_own_links() {
  local linked
  [[ "$_body" == *'"href":"https://---'* ]] || return 0
  linked="$(printf '%s' "{\"site\":\"$_jira_site\",\"body\":$_body}" | jq -c -L "$JIRA_LIB_DIR" "$JIRA_ADF"' .site as $site | .body | adf_linked($site)' 2>/dev/null)" && [[ "$linked" == '{'* ]] \
    || jira_die "the links of the text could not be prepared (jq failed). Nothing was sent." 2
  _body="$linked"
}

# jira_comment_body <file|->: sets _body, or ends the script with nothing sent.
jira_comment_body() {
  local _way
  jira_convert_text "$1" "$JIRA_COMMENT_JQ" "the comment"
  case "$_way" in
    as-is) ;;
    as-code) printf 'Notice: with its formatting the comment is longer than the %s characters Jira takes. It is sent whole, as one block of code.\n' "$JIRA_COMMENT_LIMIT" >&2 ;;
    blank) jira_die "the comment is empty. Nothing was sent." 2 ;;
    *) jira_die "the comment could not be converted. Nothing was sent." 2 ;;
  esac
}

# described(f): "ok" and what f makes of the ADF of the text, or the length that is too much. A description or a record is never sent as one block of code, as
# a comment is: the markers in it would no longer be read.
# shellcheck disable=SC2016
JIRA_DESCRIPTION_JQ='
  def described(f):
    if refused != null then refused
    # Not even converted, as for a comment: that could take a minute
    elif ($text | length) > 4 * $limit then "raw \($text | length)"
    else
      ($text | to_adf) as $adf
      | if ($adf | counted) > $limit then $adf | counted | tostring else "ok\n" + ($adf | f) end
    end;'

# `normal-text`: no credentials, no manifest and no call. A caller writes its own text, never this one, which has lost links: to know its text
# again later, it compares the normal form of both.
jira_normal_text() {
  local _way _body
  [[ $# -eq 1 ]] || jira_die "usage: jira-cli.sh normal-text <file|->"
  jira_convert_text "$1" "$JIRA_DESCRIPTION_JQ described(to_markdown)" "the text"
  [[ "$_way" == ok ]] || jira_die "the text could not be converted. Nothing was sent." 2
  printf '%s\n' "$_body"
}

# Sends the comment once, in a subshell, and prints why it did not go well. Exit 0 when Jira gave the id of the comment; 200 and more when Jira refused it, so
# that nothing was recorded (the HTTP status less 200); anything else when that is not known. A timeout (408) and a conflict (409) do not say.
jira_send_comment() {
  local id
  ERR_RED='' ERR_NC='' JIRA_DIE_NOTE='' JIRA_DIE_OUTCOME=''
  jira_end() {
    case "$JIRA_STATUS" in
      408 | 409) ;;
      4[0-4][0-9]) exit $((JIRA_STATUS - 200)) ;;
      4[0-9][0-9]) exit 200 ;;
    esac
    exit 1
  }
  jira_call POST "/rest/api/3/issue/$1/comment" "$_body" 2>&1
  id="$(printf '%s' "$JIRA_BODY" | jq -rs "$JIRA_FACT_JQ"'if length == 1 then .[0].id | id else error("shape") end' 2>/dev/null)"
  [[ "$JIRA_STATUS" == 201 && -n "$id" ]] || jira_die "HTTP $JIRA_STATUS came back without the id of a comment" 2>&1
}

jira_comment() {
  local _body
  [[ $# -eq 2 ]] || jira_die "usage: jira-cli.sh comment <ticket> <file|->"
  jira_ticket_key "$1"
  jira_comment_body "$2"
  jira_resolve_credentials
  jira_own_links
  jira_post_comment "$1"
  # The comment is there: a closed stdout, a reader that left or a late signal does not make a failure of it, or it would be sent a second time
  trap '' HUP INT TERM PIPE
  printf '%b✓ Comment recorded on %s%b\n' "$GREEN" "$1" "$NC" 2>/dev/null || :
}

# jira_post_comment <key>: _body, on the ticket, once; the script ends when Jira does not say it is there. It leaves its trap and its messages set.
jira_post_comment() {
  local kind why code
  # The ticket is still in the project, and what is written there stays between its members
  JIRA_DIE_NOTE="$1 was not read, so the comment was not sent."
  jira_issue "$1" '' '' '.projectType | shape("string") | if IN("software", "business", "product_discovery", "service_desk") then . else "other" end'
  kind="$JIRA_ANSWER"
  JIRA_DIE_NOTE="Write the comment in Jira yourself, as an internal note."
  case "$kind" in
    software | business | product_discovery) ;;
    service_desk) jira_die "$JIRA_KEY is a service desk project, where customers can read a comment. Nothing was sent." 2 ;;
    *) jira_die "$JIRA_KEY is a kind of project where customers might read a comment. Nothing was sent." 2 ;;
  esac

  # From here on the comment may be there: whatever ends the script, a signal included, says so
  JIRA_DIE_OUTCOME="it is not known whether the comment was recorded on $1. It is not sent again."
  JIRA_DIE_NOTE="Read the ticket before you run the command again: .claude/skills/sf-tool-jira/jira-cli.sh get-ticket $1 --json"
  trap 'jira_die "interrupted"' HUP INT TERM
  why="$(jira_send_comment "$1")"
  code=$?
  why="${why#Error: }"
  if [[ "$code" -ge 200 ]]; then
    JIRA_DIE_OUTCOME="the comment was not recorded on $1."
    JIRA_DIE_NOTE=''
    case "$code" in
      200 | 213) JIRA_DIE_NOTE="If the text is long, shorten it, or put the detail in a page and link to it." ;;
      203 | 204) JIRA_DIE_NOTE="The account needs the Add comments permission, and a scoped token the scope write:jira-work." ;;
    esac
  fi
  [[ "$code" -eq 0 ]] || jira_die "${why:-no answer}"
}
