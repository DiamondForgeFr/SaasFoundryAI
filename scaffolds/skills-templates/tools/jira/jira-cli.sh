#!/usr/bin/env bash
# Tracing goes off before anything is read: under `bash -x` a variable that holds a token, an email, a site or a cloud id would be printed (FR-BRD-002). It stays off.
{ set +x +v; } 2>/dev/null
set +a
# The credentials stay shell variables here: no process this script starts receives them.
export -n ATLASSIAN_SITE ATLASSIAN_EMAIL ATLASSIAN_API_TOKEN ATLASSIAN_CLOUD_ID ATLASSIAN_TOKEN_KIND
# A name the caller exported stays exported when this script gives it a value, `local` included: the text of a ticket, or the token, would then be in the
# environment of every process it starts. Its variables are JIRA_*, _jira_* and names in lower case; only the *_proxy ones are for curl.
for name in $(compgen -e); do
  case "$name" in
    JIRA_* | _jira_*) unset "$name" ;;
    *_proxy) ;;
    [[:lower:]]* | _[[:lower:]]*) export -n "$name" ;;
  esac
done

# Jira CLI - router. Each capability lives in one file of lib/.
# Usage: ./jira-cli.sh <command>
# What it implements is in `cmd_capabilities`. workflow-cli.sh refuses every other command of a board, and sends nothing for it.

# Colors, only on a terminal and never when NO_COLOR is set (https://no-color.org, #1346): a tool that runs this
# script and reads its messages gets plain text. stdout and stderr are checked apart, since messages go to both:
# RED and the others colour what goes to stdout, ERR_RED and the others what goes to stderr.
RED='' GREEN='' NC=''
if [[ -z "${NO_COLOR:-}" && -t 1 ]]; then
  RED='\033[0;31m' GREEN='\033[0;32m' NC='\033[0m'
fi
ERR_RED='' ERR_NC=''
if [[ -z "${NO_COLOR:-}" && -t 2 ]]; then
  ERR_RED='\033[0;31m' ERR_NC='\033[0m'
fi

# What a command that stops says beside its message, set by the command and never by the environment: a second line, what stdout must hold, and for a write
# what became of the ticket (it takes the `Error:` line, the only one the summary of a sync keeps, and the message comes after it as the cause) and what
# to do next (lib/move.sh).
JIRA_DIE_NOTE='' JIRA_DIE_JSON='' JIRA_DIE_OUTCOME='' JIRA_DIE_AGAIN='' JIRA_DIE_NEEDS='' JIRA_STATUS=''

jira_end() {
  [[ -z "$JIRA_DIE_JSON" ]] || printf '%s\n' "$JIRA_DIE_JSON"
  exit "$1"
}

# jira_die <message> [exit code, 1 without one]. The message goes through %s: nothing in it is read as an escape.
jira_die() {
  printf '%b%s%b\n' "$ERR_RED" "Error: ${JIRA_DIE_OUTCOME:-$1}" "$ERR_NC" >&2
  [[ -z "$JIRA_DIE_OUTCOME" ]] || printf 'Cause: %s\n' "$1" >&2
  [[ -z "$JIRA_DIE_NOTE" ]] || printf '%s\n' "$JIRA_DIE_NOTE" >&2
  [[ -z "$JIRA_DIE_AGAIN" ]] || jira_next_step >&2
  jira_end "${2:-1}"
}

# CDPATH would make `cd` print the folder, or enter another one, when the script is called by a relative path.
JIRA_LIB_DIR="$(CDPATH= cd -- "$(dirname "${BASH_SOURCE[0]}")" >/dev/null && pwd)/lib"
# shellcheck source=lib/credentials.sh
. "$JIRA_LIB_DIR/credentials.sh" || jira_die "lib/credentials.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/http.sh
. "$JIRA_LIB_DIR/http.sh" || jira_die "lib/http.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/mapping.sh
. "$JIRA_LIB_DIR/mapping.sh" || jira_die "lib/mapping.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/project.sh
. "$JIRA_LIB_DIR/project.sh" || jira_die "lib/project.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/verify.sh
. "$JIRA_LIB_DIR/verify.sh" || jira_die "lib/verify.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/board.sh
. "$JIRA_LIB_DIR/board.sh" || jira_die "lib/board.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/text.sh
. "$JIRA_LIB_DIR/text.sh" || jira_die "lib/text.sh is missing next to jira-cli.sh: run sf update"
[[ -f "$JIRA_LIB_DIR/adf.jq" ]] || jira_die "lib/adf.jq is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/search.sh
. "$JIRA_LIB_DIR/search.sh" || jira_die "lib/search.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/move.sh
. "$JIRA_LIB_DIR/move.sh" || jira_die "lib/move.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/tickets.sh
. "$JIRA_LIB_DIR/tickets.sh" || jira_die "lib/tickets.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/edit.sh
. "$JIRA_LIB_DIR/edit.sh" || jira_die "lib/edit.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/srs.sh
. "$JIRA_LIB_DIR/srs.sh" || jira_die "lib/srs.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/find.sh
. "$JIRA_LIB_DIR/find.sh" || jira_die "lib/find.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/ui.sh
. "$JIRA_LIB_DIR/ui.sh" || jira_die "lib/ui.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/milestones.sh
. "$JIRA_LIB_DIR/milestones.sh" || jira_die "lib/milestones.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/provision.sh
. "$JIRA_LIB_DIR/provision.sh" || jira_die "lib/provision.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/provision-create.sh
. "$JIRA_LIB_DIR/provision-create.sh" || jira_die "lib/provision-create.sh is missing next to jira-cli.sh: run sf update"
# shellcheck source=lib/provision-workflow.sh
. "$JIRA_LIB_DIR/provision-workflow.sh" || jira_die "lib/provision-workflow.sh is missing next to jira-cli.sh: run sf update"

# The manifest every command reads. Set here, so nothing in the environment can point it elsewhere; only --manifest does.
JIRA_MANIFEST=.saasfoundry.json

show_help() {
  cat <<'HELP'
Usage: jira-cli.sh <command>

Commands:
  whoami   Token kind, and whether the Jira project can be read
  credentials [--json]   which source below holds them and whether it can be used. Calls nothing, does not open the keychain. Exits 2 when none can be
  verify   Whether the Jira project can carry the workflow of .saasfoundry.json. Writes nothing in Jira
             --json              the report as JSON
             --manifest <file>   read this manifest instead of .saasfoundry.json
             exits 0 when no check fails (a warning is not a failure), 2 when one does, 1 when it could not run
  describe The issue types and workflows of the project, as JSON (--json is accepted; --manifest <file> as above)
  provision --name <name> --account <setup account> --dry-run
           Whether a Jira project can be created with the key and the statuses of .saasfoundry.json, and the calls that would do it. It only reads. Without
           --dry-run it is refused: only a person on a terminal creates a project, with sf workflow use <template> --create-project. The setup account comes
           from sources 2 and 3 below only, and is another one than skillsAccounts.jira
             --json              one object instead of the calls; its outcome is exists when an earlier run created the project
             --manifest <file>   as above
             exits 0 when it can, 2 when it is refused, with what to do, 1 when Jira gave no answer
  help     This text

Reads of one ticket, by its key (PROJ-12). They write nothing, and exit 1 when Jira gave no whole answer:
  status <ticket> [--json]   title, state, status of the workflow, labels; whether it was moved outside the workflow (--json)
  get-labels <ticket>        one label per line
  get-complexity <ticket>    bug, low, medium, complex or (none)
  get-issue-type <ticket>    {"name","id"}: the type of the workflow, and the id of the Jira one
  get-parent <ticket>        {"number","title"}; exits 1 with nothing on stdout when there is none
  get-ticket <ticket> [--json]   title and description, as Markdown; with --json the state, labels, status and every comment too, or exit 1. `revision` changes
             with the title or the description, and `bodyLocked` names what edit-ticket would destroy in the description, when there is something

Its text. Markdown in, and a comment is never sent twice:
  comment <ticket> <file|->  add a comment. Exits 2 with nothing sent when the text cannot be one, or when customers could read it
  normal-text <file|->       the text as Jira will give it back, on stdout. Needs no credentials and calls nothing. Exits 2 when it is too long or not UTF-8, or stdin is closed

Reads of several tickets. They write nothing, and exit 1 with nothing on stdout when one page was not read whole:
  list-incomplete-children <ticket>   [{"number","title","status"}]: the children outside the Done category; status is null when the workflow does not map it
  list-children <ticket>              [{"number"}]: every child, finished or not
  inspect-srs-tickets <parent|--no-parent> --fr <FR-ID>=<page-url> [--fr ...] [--with-parent]
             the children of the parent and every ticket that names one of the FRs, as JSON, for sf srs spawn. Exits 1 when a ticket could be missing
  find-tickets ((--contains <text> | --type <issue type>) [--since <UTC time>] [--state open|closed|all] | --ticket <ticket> [--with-edits])
             the tickets whose description holds the text, or that have the type, as JSON, newest first. `complete` is false when one could be missing.
             A ticket with `indexed` false is one this clone created or sent, which the search of Jira does not name yet
  list [status]                       KEY [status] title, one line each. Jira's search can be late by seconds to minutes

Creations. Run them through workflow-cli.sh, which has the rules: refused (exit 2) otherwise. A ticket is sent once, and its key is printed as soon as
Jira gives it. Exit 2: refused, and no ticket was sent. Exit 1, and the message says which: a wrong usage, a parent that is not found or a refusal of Jira
(nothing was created); a lost answer (a ticket may exist, and no key is printed); a ticket that exists and is not whole (its key is printed):
  create-ticket <story|task|issue> <title> [--body-file <file>] [--complexity <level>] [--nature <nature>] [--milestone <name>] [--ui] [--internal]
             [--drafting <new|update>] [--json]
  create-subtask <parent> <title> [body] [--type <story|task|issue>] [--milestone <name>] [--ui] [--internal] [--drafting <new|update>] [--json]
             under an Epic, a ticket of that type; under any other ticket, a Jira sub-task; under a sub-task, refused. Without --milestone, it takes the one of
             its parent; when that one cannot be used, the ticket is created without it, and a notice says so. One that is named must be there, and not archived
  create-epic <title> [body] [--json]
  add-to-project <ticket> [--json]   the status the ticket has: a Jira ticket is always in its project. Writes nothing

Writes on one ticket. They read it first, so running one again is safe. An error says what may have been written, and what to run next:
  update-status <ticket> <status>    move it and record the move. Run it through workflow-cli.sh, which has the guards: refused (exit 2) otherwise
  close-ticket <ticket> --reason <completed|not-planned>
             move it to Done and record the reason. Run by `workflow-cli.sh decide`: refused (exit 2) otherwise. A project whose workflow has no direct
             transition is crossed status by status
  close-duplicate <ticket> --of <ticket> [--comment <text>]
             comment on it, move it to Done and record that it is a duplicate. Run by `sf security ticket` on the ticket it created. Exits 2 with nothing sent
             when somebody started the ticket, or when the other one is closed. Run again, it finishes a closing this clone left halfway
  set-complexity <ticket> <level>    bug, low, medium or complex. The other labels are kept
  edit-ticket <ticket> [--title <title>] [--body-file <file|->] [--if-revision <revision>] [--check]
             rewrite the title, the description or both. Exits 2 with nothing changed when the ticket is not at that revision, and when the description holds
             what a Markdown text cannot say (an image, a mention, a panel), marks of Markdown typed by hand (they would be code or a list), or two lists in a row.
             --check does everything but the write, and names after "Loses:" what the new text cannot keep. Jira has no lock: what somebody saves
             in the instant between the read and the write is replaced, and only the history of the ticket keeps it
  link-subtask <epic> <ticket>       put a ticket that has no parent under an Epic. Exits 2 when it has another parent: it is never moved
  unlink-subtask <epic> <ticket>     take it out of that Epic. Exits 2 when it is under another one, or is a sub-task, which Jira keeps under its parent

The mockup of a ticket that changes the user interface. The guard of the review reads the record, which is a property of the ticket:
  set-ui <ticket>                      put the label ui, unless one is there. UI and Ui are the same marker
  clear-ui <ticket>                    remove it, however it is written
  record-ui-validation <ticket> (--mockup <link-or-path> --approved-by <name> | --supplied "<what>") [--date <YYYY-MM-DD>]
             record what the developer validated or supplied, then show it in a comment. Exits 2 with nothing sent where customers could read a comment
  get-ui-validation <ticket>           the record as one line of JSON, and nothing when there is none. Exits 1 when it could not be read
  ensure-label <name>                  already: Jira makes a label when a ticket takes it. Exits 2 for a label with a space or over 255 characters. Calls nothing

The releases of the project. A milestone is a version of Jira, and a ticket is in it by its Fix version. A version is open until it is released or archived.
Creating one, linking its page and recording a reason take the permission Administer projects, or Administer Jira, and manage:jira-project with a scoped token:
  milestone create <name> [--description <text>] [--due <YYYY-MM-DD>] [--version <page>]
             exits 2 with nothing created when the name is taken, whatever its capitals. --version links an SRS page, as associate does
  milestone assign <ticket> <name>    set the Fix version of a ticket. Exits 2 with nothing changed when it has several, or when the version is archived
  milestone associate <name> <page>   link an SRS page to the version. A page linked already is left as it is
  milestone readiness <name> [--acknowledge <reason>]   what is finished, what is open, and how the scope moved. Exits 0 when all is closed, 2 when a ticket is
             open or there is none. With a reason, exits 0 once it is recorded and 1 when it is not. It does not pass the gate of a line
  milestone list [--state open|closed|all] [--json]   the open ones without --state; with --json [{"id","title","state","dueOn"}]. Never exits 2
  milestone show <name>               state, date, SRS pages, description, and the progress as Jira counts it, which can be late
  milestone scope <name>              KEY, open or closed, title: every ticket of the version
  milestone open-tickets <name> [--json]   the ones outside the Done category; with --json [{"ticket","title","url","parent"}], url always null. Exits 1 with
             nothing on stdout when one could be missing: Jira counts more tickets than it lists, or a creation of this clone got no answer. Never exits 2
  milestone of <ticket>               the version of a ticket, and nothing when it has none. An archived one counts only when there is no other. Exits 2 when there are several
  milestone progress <ticket>         one line when the release of a finished ticket is complete or passed a quarter. Silent otherwise. Always exits 0

Credentials, first source that holds a token (never a mix of two):
  1. environment: ATLASSIAN_SITE, ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN, ATLASSIAN_CLOUD_ID (scoped token)
  2. OS keychain: service saasfoundry-jira, account = skillsAccounts.jira of .saasfoundry.json
  3. the entry `sf tools add atlassian <account>` writes, mode 0600
  4. a .env at the project root, only when Git ignores it

Not there yet: turning a ticket into a spike. workflow-cli.sh refuses it, and sends nothing to Jira.
  `capabilities` prints what is there, as JSON: it reads no credentials and calls nothing.
HELP
}

# The contract workflow-cli.sh reads before it sends anything (#1503). It names every command of a board this script answers, and no other: a command
# added here without the code behind it would reach the adapter instead of being refused. `sf status` reads this heredoc as text.
cmd_capabilities() {
  [[ $# -eq 0 || ($# -eq 1 && "$1" == --json) ]] || jira_die "capabilities takes --json only"
  cat <<'JSON'
{
  "contract": 1,
  "commands": [
    "status",
    "update-status",
    "get-labels",
    "get-issue-type",
    "get-parent",
    "list-incomplete-children"
  ],
  "optional": {
    "ticket": ["create-ticket", "create-subtask", "create-epic", "add-to-project", "get-ticket", "edit-ticket", "comment", "list"],
    "text": ["normal-text"],
    "hierarchy": ["link-subtask", "unlink-subtask", "list-children"],
    "srs": ["inspect-srs-tickets"],
    "find-or-create": ["find-tickets", "close-duplicate"],
    "close": ["close-ticket"],
    "complexity": ["set-complexity", "get-complexity"],
    "ui": ["set-ui", "clear-ui", "record-ui-validation", "get-ui-validation"],
    "label": ["ensure-label"],
    "milestone": ["milestone"]
  }
}
JSON
}

# The project the manifest declares (workflow.ticketKey.projectKey), empty when it declares none.
jira_project_key() {
  [[ -f .saasfoundry.json ]] || return 0
  jq -r '.workflow.ticketKey? | objects | .projectKey // empty | strings' .saasfoundry.json 2>/dev/null
}

cmd_whoami() {
  jira_resolve_credentials
  printf 'Token kind: %s\n' "$_jira_kind"
  printf 'Credentials: %s\n' "$_jira_source"

  local key
  key="$(jira_project_key)" || jira_die "cannot read .saasfoundry.json"
  if [[ -n "$key" && ! "$key" =~ ^[A-Z][A-Z0-9_]+$ ]]; then
    jira_die "workflow.ticketKey.projectKey of .saasfoundry.json is not a Jira project key"
  fi

  # Proves the credentials first: on a project, Jira can answer a bad token with 404.
  jira_call GET /rest/api/3/myself

  if [[ -z "$key" ]]; then
    printf 'Signed in: yes\n'
    printf 'Project access: not checked (.saasfoundry.json declares no workflow.ticketKey.projectKey)\n'
    return 0
  fi

  jira_request GET "/rest/api/3/project/$key"
  case "$JIRA_STATUS" in
    2??) printf 'Project access: yes (%s)\n' "$key" ;;
    403 | 404)
      printf 'Project access: no (%s)\n' "$key"
      jira_fail_status
      ;;
    *) jira_fail_status ;;
  esac
}

# --json and --manifest <file>, for the commands that read the project. Sets _json.
jira_read_options() {
  _json=''
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --json) _json=yes ;;
      --manifest)
        [[ -n "${2:-}" ]] || jira_die "--manifest takes a file"
        jira_use_manifest "$2"
        shift
        ;;
      *) jira_die "$COMMAND takes --json and --manifest <file> only" ;;
    esac
    shift
  done
}

COMMAND=${1:-}
[[ $# -gt 0 ]] && shift

case "$COMMAND" in
  capabilities) cmd_capabilities "$@" ;;
  whoami)
    [[ $# -eq 0 ]] || jira_die "whoami takes no argument"
    cmd_whoami
    ;;
  credentials) jira_show_credentials "$@" ;;
  verify)
    jira_read_options "$@"
    jira_verify "$_json"
    ;;
  describe)
    jira_read_options "$@"
    jira_describe
    ;;
  provision) jira_provision "$@" ;;
  status) jira_show_status "$@" ;;
  get-labels) jira_show_labels "$@" ;;
  get-complexity) jira_show_complexity "$@" ;;
  get-issue-type) jira_show_issue_type "$@" ;;
  get-parent) jira_show_parent "$@" ;;
  get-ticket) jira_show_ticket "$@" ;;
  comment) jira_comment "$@" ;;
  normal-text) jira_normal_text "$@" ;;
  list-incomplete-children) jira_show_children "$@" ;;
  list-children) jira_show_children "$@" ;;
  inspect-srs-tickets) jira_inspect_srs "$@" ;;
  find-tickets) jira_find_tickets "$@" ;;
  link-subtask) jira_link_command "$@" ;;
  unlink-subtask) jira_link_command "$@" ;;
  list) jira_list "$@" ;;
  create-ticket) jira_create_command "$@" ;;
  create-subtask) jira_create_command "$@" ;;
  create-epic) jira_create_command "$@" ;;
  add-to-project) jira_add_to_project "$@" ;;
  edit-ticket) jira_edit_command "$@" ;;
  update-status) jira_move "$@" ;;
  close-ticket) jira_close "$@" ;;
  close-duplicate) jira_close_duplicate "$@" ;;
  set-complexity) jira_set_complexity "$@" ;;
  set-ui) jira_mark_ui "$@" ;;
  clear-ui) jira_mark_ui "$@" ;;
  record-ui-validation) jira_record_ui "$@" ;;
  get-ui-validation) jira_show_ui "$@" ;;
  ensure-label) jira_ensure_label "$@" ;;
  milestone) jira_milestone "$@" ;;
  help | --help | -h)
    show_help
    ;;
  "")
    show_help
    exit 1
    ;;
  transition)
    # A command of the first sketch: a removed command says so instead of "unknown"
    jira_die '`transition` was removed from jira-cli.sh. Use `workflow-cli.sh update-status`.'
    ;;
  *)
    printf '%b%s%b\n' "$RED" "Error: Unknown command '${COMMAND}'" "$NC"
    echo "Available commands: capabilities, whoami, credentials, verify, describe, provision, status, get-labels, get-complexity, get-issue-type, get-parent, get-ticket, edit-ticket, comment, normal-text, list-incomplete-children, list-children, inspect-srs-tickets, find-tickets, list, link-subtask, unlink-subtask, create-ticket, create-subtask, create-epic, add-to-project, update-status, close-ticket, close-duplicate, set-complexity, set-ui, clear-ui, record-ui-validation, get-ui-validation, ensure-label, milestone, help"
    exit 1
    ;;
esac
