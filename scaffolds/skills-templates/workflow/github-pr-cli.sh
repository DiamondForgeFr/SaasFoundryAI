#!/bin/bash

# GitHub pull request CLI - the code-host layer of the workflow skill (#1513).
# Usage: ./github-pr-cli.sh <command> [args...]
#
# create-pr, ready-pr, draft-pr and local-ci-gate work on the pull request of a ticket, whatever tool holds the
# tickets (GitHub Projects, Jira, none): the code stays on GitHub, so they read git, the `gh` CLI and
# .saasfoundry.json, and never the board. Before #1513 they lived in the GitHub Projects board adapter, which left a
# project whose tickets are elsewhere with no pull request command. github-projects-cli.sh keeps the four commands as
# forwarding shims for one release, and workflow-cli.sh routes to this script.

set -e

# >>> the code host (#1513). This block is the same in workflow-cli.sh and github-pr-cli.sh: a spec compares them.
#
# Where `origin` points is read the way git uses it: the URL `git remote get-url origin` prints, a rewrite (`url.<base>.insteadOf`)
# applied. The question "is the code on GitHub?" and the GH_REPO that gh is pointed at below both read that one URL (sf_origin_url),
# so gh is never sent to a host the question did not look at. A URL that git does not use (the one configured before a rewrite)
# decides nothing, except where the URL git uses names no host at all: a rewrite to a local mirror or a path cannot point gh anywhere,
# and the repository is then the one the configured URL names, whose host is checked the same way.
#
# sf_remote_parts <url>: sets SF_REMOTE_HOST (lower case), SF_REMOTE_OWNER and SF_REMOTE_NAME (without .git) of a URL of one of the
# two shapes a remote takes, scheme://[user@]host[:port]/owner/name and [user@]host:owner/name; returns 1 for any other.
sf_remote_parts() {
  local url=$1 word='[A-Za-z0-9_.-]+'
  local url_form="^(https?|git|ssh)://([^/@]+@)?([^/:@]+)(:[0-9]+)?/(${word})/(${word})/?$" scp_form="^([^/@:]+@)?([^/:@]+):(${word})/(${word})/?$"
  if [[ "$url" =~ $url_form ]]; then
    SF_REMOTE_HOST=${BASH_REMATCH[3]} SF_REMOTE_OWNER=${BASH_REMATCH[5]} SF_REMOTE_NAME=${BASH_REMATCH[6]}
  elif [[ "$url" =~ $scp_form ]]; then
    SF_REMOTE_HOST=${BASH_REMATCH[2]} SF_REMOTE_OWNER=${BASH_REMATCH[3]} SF_REMOTE_NAME=${BASH_REMATCH[4]}
  else
    return 1
  fi
  SF_REMOTE_HOST=$(printf '%s' "$SF_REMOTE_HOST" | tr '[:upper:]' '[:lower:]')
  SF_REMOTE_NAME=${SF_REMOTE_NAME%.git}
}

# The URL of `origin` that the code host and GH_REPO are read from: the one git uses, else (when that names no host) the configured one.
sf_origin_url() {
  local used configured
  used=$(git remote get-url origin 2>/dev/null || true)
  if ! sf_remote_parts "$used"; then
    configured=$(git config --get remote.origin.url 2>/dev/null || true)
    if sf_remote_parts "$configured"; then used=$configured; fi
  fi
  printf '%s' "$used"
}

# Is the code of this project on GitHub? The URL of its `origin` is a repository of github.com, or of the host GH_HOST names (a
# GitHub Enterprise Server). A project whose tickets are GitHub issues (`workflow.tool: github-projects`) has its code there by
# construction, whatever its clone says: it keeps working as it did. Needs WORKFLOW_TOOL (load_config).
code_host_is_github() {
  [[ "${WORKFLOW_TOOL:-}" == github-projects ]] && return 0
  sf_remote_parts "$(sf_origin_url)" || return 1
  [[ "$SF_REMOTE_HOST" == github.com ]] && return 0
  [[ -n "${GH_HOST:-}" && "$SF_REMOTE_HOST" == "$(printf '%s' "$GH_HOST" | tr '[:upper:]' '[:lower:]')" ]]
}

# The refusal of a command that needs the code on GitHub, on stderr (the caller exits 2: "this host cannot", not "this broke").
refuse_not_github() {
  local command=$1 where="it is not set, or not a URL this script reads"
  if sf_remote_parts "$(sf_origin_url)"; then where="it is on ${SF_REMOTE_HOST}"; fi
  echo -e "${ERR_RED}✗ ${command} needs the code on GitHub, and the origin of this project is not: ${where}.${ERR_NC}" >&2
  echo "  The pull request commands read git, gh and .saasfoundry.json, whatever tool holds the tickets, but only for a repository of GitHub (a GitHub Enterprise Server host counts when GH_HOST names it). Nothing was sent to GitHub." >&2
}
# <<< the code host

# >>> the ticket key (#1575). This block is the same in workflow-cli.sh and github-pr-cli.sh: a spec compares them.
#
# How a ticket is written (`#12` or `PROJ-12`) is the grammar of lib/ticket-key.sh, next to this script, which reads `workflow.ticketKey`.
# load_ticket_key <command>: loads it, or exits 2 before anything is read or changed. A guard that cannot read the style is never
# skipped, and a style that does not hold is never taken for numbers.
TICKET_KEY_HELPER="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/ticket-key.sh"
load_ticket_key() {
  local command=$1 loaded=""
  # In a subshell first: a copy that calls `exit` while loading would end this script with its exit code, `0` included
  if [[ -f "$TICKET_KEY_HELPER" ]]; then
    loaded=$({ source "$TICKET_KEY_HELPER" && declare -F ticket_key_load ticket_is_valid ticket_expected_form >/dev/null && echo loaded; } 2>/dev/null) || loaded=""
  fi
  # shellcheck source=lib/ticket-key.sh
  if [[ "$loaded" != loaded ]] || ! source "$TICKET_KEY_HELPER" 2>/dev/null; then
    echo -e "${ERR_RED}✗ ${command} refused: the ticket key grammar (${TICKET_KEY_HELPER}) is missing, or cannot be loaded.${ERR_NC}" >&2
    echo "  A guard that cannot be read is never skipped, so nothing was done. Run: sf update   (it restores the workflow skill, this file included; a copy you edited is kept, and the new one is written next to it as <file>.saasfoundry.new: merge it)." >&2
    exit 2
  fi
  ticket_key_load || {
    echo "  ${command} refused: how this project writes a ticket cannot be read, so nothing was done." >&2
    exit 2
  }
}
# <<< the ticket key

# Every gh call targets the repository the project lives in: its `origin`
# remote. gh otherwise follows its own default repository, which a conventional
# `upstream` remote silently retargets — "Could not find issue #3", or a pull
# request opened against the upstream project (#840). An explicit GH_REPO wins.
if [[ -z "${GH_REPO:-}" ]] && sf_remote_parts "$(sf_origin_url)"; then
  if [[ "$SF_REMOTE_HOST" == github.com ]]; then export GH_REPO="$SF_REMOTE_OWNER/$SF_REMOTE_NAME"; else export GH_REPO="$SF_REMOTE_HOST/$SF_REMOTE_OWNER/$SF_REMOTE_NAME"; fi
fi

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

# A refusal never teaches how to get past its guard. An escape hatch is the developer's to apply
# (the workflow skill's escape-hatches.md, ground rule 2), and a guard hook refuses an agent call that
# sets one. A refusal that used to print the hatch ends with this line instead: it names the guard, so
# that the matching section of the catalogue is easy to find, and sends the agent back to the developer.
# This script sits in the workflow skill, next to the catalogue; a copy that runs without it gets the
# file's name only.
ESCAPE_HATCHES_DOC="the workflow skill's escape-hatches.md"
_sf_skill_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"
if [[ -n "$_sf_skill_dir" && -f "${_sf_skill_dir}/escape-hatches.md" ]]; then
  ESCAPE_HATCHES_DOC="$(cd "${_sf_skill_dir}" && pwd -P)/escape-hatches.md"
  ESCAPE_HATCHES_DOC="${ESCAPE_HATCHES_DOC#"$(pwd -P)"/}"
fi
unset _sf_skill_dir
developer_hatch_line() {
  echo "  If this guard cannot be satisfied, stop and ask the developer: an escape hatch is theirs to apply (${ESCAPE_HATCHES_DOC}, \"$1\")." >&2
}

# A delegated agent works in a worktree under .claude/worktrees/ or .codex/worktrees/ (#1106). It never applies
# an escape hatch and never marks a pull request ready: the developer, or the coordinating session, runs those
# from the primary checkout. The guard hook refuses the Bash calls that say so; this refusal holds against what a
# hook cannot read (a script, a variable, an encoded command) and on every host, as long as the command runs in
# the worktree. The same refusal is in workflow-cli.sh, which routes to this script, and in github-projects-cli.sh,
# whose shims forward to it.
in_delegated_worktree() {
  local where
  for where in "$(pwd -P)" "$(git rev-parse --show-toplevel 2>/dev/null || true)"; do
    case "$where/" in
      */.claude/worktrees/* | */.codex/worktrees/*) return 0 ;;
    esac
  done
  return 1
}

# refuse_in_delegated_worktree <command> [argument...]: exits 2 when the command applies a hatch or marks a pull
# request ready from a delegated worktree; returns 0 otherwise. The SRS hatch is the one transition-drafting sets
# itself, and the reason switches nothing off.
refuse_in_delegated_worktree() {
  local command=$1 var arg why=""
  shift
  in_delegated_worktree || return 0
  for var in $(compgen -v SF_WORKFLOW_BYPASS_); do
    [[ "$var" == "SF_WORKFLOW_BYPASS_REASON" || "$var" == "SF_WORKFLOW_BYPASS_SRS_GUARD" ]] && continue
    [[ "${!var}" == "1" ]] && why="an escape hatch is set in the environment"
  done
  for arg in "$@"; do
    [[ "$arg" == "--skip-local-ci" || "$arg" == "--skip-local-ci="* ]] && why="the local CI gate is skipped"
  done
  [[ "$command" == "ready-pr" ]] && why="the pull request is marked ready"
  [[ -z "$why" ]] && return 0
  echo -e "${ERR_RED}✗ ${command} refused: ${why}, and a delegated worktree never does that.${ERR_NC}" >&2
  echo "  This checkout is the worktree of a delegated agent. An escape hatch, and taking a pull request out of draft, belong to the developer or the coordinating session: they run it from the primary checkout." >&2
  echo "  Stop with the ticket in AI Testing, report this refusal and ask the developer." >&2
  exit 2
}

COMMAND=$1
shift || true

# ───────────────────────────────────────────────────────────────────────────
# Configuration
# ───────────────────────────────────────────────────────────────────────────

load_config() {
  if [ ! -f ".saasfoundry.json" ]; then
    echo -e "${ERR_RED}Error: .saasfoundry.json not found${ERR_NC}" >&2
    echo "This command must be run from the project root." >&2
    exit 1
  fi

  # The ticket tool is read for one thing: a project whose tickets are GitHub issues has its code on GitHub (code_host_is_github)
  WORKFLOW_TOOL=$(jq -r '.workflow.tool // empty' .saasfoundry.json 2>/dev/null || true)
  WORKING_BRANCH=$(jq -r '.workflow.workingBranch // "develop"' .saasfoundry.json)
  DELIVERY_TARGET_BRANCH=$(jq -r '.workflow.prTargetBranch // .workflow.workingBranch // "develop"' .saasfoundry.json)
  RELEASE_BRANCH=$(jq -r '.workflow.releaseBranch // .mainBranch // "master"' .saasfoundry.json)
}

# Resolve the current repo as "owner/name". Cached in-process to avoid repeat
# `gh repo view` calls within a single script invocation.
_GH_REPO_CACHE=""
get_repo_owner_name() {
  if [ -z "$_GH_REPO_CACHE" ] && [[ "${GH_REPO:-}" =~ ([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$ ]]; then
    _GH_REPO_CACHE=${BASH_REMATCH[1]}
  fi
  if [ -z "$_GH_REPO_CACHE" ]; then
    _GH_REPO_CACHE=$(gh repo view --json nameWithOwner --jq '.nameWithOwner' 2>/dev/null)
  fi
  echo "$_GH_REPO_CACHE"
}

# ───────────────────────────────────────────────────────────────────────────
# Command: create-pr
# ───────────────────────────────────────────────────────────────────────────

# The commit a branch holds on origin: empty when the branch is not there, failure when origin
# cannot be read. Asked of the remote itself rather than of a local tracking ref, which may be stale.
remote_branch_tip() {
  local heads
  heads=$(git ls-remote --heads origin "refs/heads/$1" 2>/dev/null) || return 1
  awk -v ref="refs/heads/$1" '$2 == ref { print $1; exit }' <<<"$heads"
}

# The branches of origin that match the ticket's delivery patterns (feature, fix) and hold exactly
# the commit $1, one per line. Release branches are never searched: they carry no ticket number.
remote_ticket_branches_at() {
  local commit=$1 feature=$2 fix=$3 heads sha ref name
  heads=$(git ls-remote --heads origin 2>/dev/null) || return 1
  while IFS=$'\t' read -r sha ref; do
    [[ "$sha" == "$commit" && "$ref" == refs/heads/* ]] || continue
    name=${ref#refs/heads/}
    if [[ "$name" =~ $feature || "$name" =~ $fix ]]; then printf '%s\n' "$name"; fi
  done <<<"$heads"
}

# Sets PR_CONTEXT_KIND (and PR_TARGET_BRANCH for a release) when branch $1 is one of the ticket's
# branches; fails otherwise. $2 allows the release convention, $3-$5 are the three patterns.
classify_pr_branch() {
  local branch=$1 allow_release=$2 feature=$3 fix=$4 release=$5
  if [[ "$branch" =~ $feature || "$branch" =~ $fix ]]; then
    PR_CONTEXT_KIND=delivery
  elif [[ "$allow_release" == true && "$branch" =~ $release ]]; then
    PR_CONTEXT_KIND=release
    PR_TARGET_BRANCH=$(jq -r '.workflow.releaseBranch // .mainBranch // "master"' .saasfoundry.json)
  else
    return 1
  fi
}

# The ticket branch of a checkout that is not on it (#1036). A Claude Code agent started with
# `isolation: "worktree"` works on `worktree-agent-<id>` and pushes `HEAD:feature/<N>-…`: the host
# owns the local branch name, and the ticket branch exists only on origin. It is accepted when
# origin holds it at the commit of the local HEAD, so the work has been pushed in full and the
# pull request carries exactly what is checked out. Another developer's branch is never accepted.
#   --head <branch>  names the branch (feature, fix or, where allowed, release convention)
#   no --head        looks for the one delivery branch of the ticket that origin holds at HEAD
# Sets CURRENT_BRANCH to the ticket branch and PR_HEAD_REMOTE=true.
resolve_remote_ticket_branch() {
  local ticket=$1 allow_release=$2 feature=$3 fix=$4 release=$5 requested=${PR_HEAD_OPTION:-}
  local local_head short tip matches count host_branch=$CURRENT_BRANCH
  local_head=$(git rev-parse HEAD 2>/dev/null) || { echo "Error: could not read the local HEAD commit." >&2; return 1; }
  short=${local_head:0:8}
  if [[ -n "$requested" ]]; then
    classify_pr_branch "$requested" "$allow_release" "$feature" "$fix" "$release" || {
      echo "Error: --head ${requested} does not match ticket ${TICKET_REF}${ticket}'s configured branch naming." >&2
      return 1
    }
    tip=$(remote_branch_tip "$requested") || {
      echo "Error: could not read origin to check --head ${requested}. Retry once origin is reachable." >&2
      return 1
    }
    if [[ -z "$tip" ]]; then
      echo "Error: --head ${requested}: origin has no such branch. Push the work first: git push origin HEAD:${requested}" >&2
      return 1
    fi
    if [[ "$tip" != "$local_head" ]]; then
      echo "Error: --head ${requested}: origin/${requested} is at ${tip:0:8}, not at the local HEAD ${short}. Push the work first: git push origin HEAD:${requested}" >&2
      return 1
    fi
    CURRENT_BRANCH=$requested
  else
    matches=$(remote_ticket_branches_at "$local_head" "$feature" "$fix") || {
      echo "Error: current branch does not match ticket ${TICKET_REF}${ticket}'s configured branch naming, and origin could not be read to look for the pushed branch. Retry once origin is reachable, or name the branch with --head <branch>." >&2
      return 1
    }
    count=$(grep -c . <<<"$matches" || true)
    if [[ "$count" -eq 0 ]]; then
      echo "Error: current branch does not match ticket ${TICKET_REF}${ticket}'s configured branch naming, and no branch of origin that matches it is at the local HEAD ${short}. Push the work to the ticket branch (git push origin HEAD:<branch>) or name that branch with --head <branch>." >&2
      return 1
    fi
    if [[ "$count" -gt 1 ]]; then
      echo "Error: several branches of origin match ticket ${TICKET_REF}${ticket} at the local HEAD ${short}: $(paste -sd ',' - <<<"$matches" | sed 's/,/, /g'). Name the one to use with --head <branch>." >&2
      return 1
    fi
    CURRENT_BRANCH=$matches
    classify_pr_branch "$CURRENT_BRANCH" false "$feature" "$fix" "$release" || return 1
  fi
  PR_HEAD_REMOTE=true
  echo -e "${BLUE}→ This checkout is on ${host_branch}: using origin/${CURRENT_BRANCH} as ticket ${TICKET_REF}${ticket}'s branch, it holds the same commit as HEAD (${short}).${NC}"
}

# ready-pr and draft-pr from a checkout that is not on the ticket branch (#1125). With delegated
# delivery, the session takes a ticket's draft pull request out of draft from the primary checkout,
# on the working branch: the ticket branch lives in the agent's worktree, and the local HEAD says
# nothing about it. The pull request is looked up on GitHub instead: the one open pull request of
# this repository whose head branch follows the ticket's delivery naming (feature, fix), whatever
# branch it targets (#1280: a pull request stacked on another ticket's branch is the ticket's own),
# or the one --head names (release convention allowed) or --pr picks. Several candidates are refused and
# listed. verify_pr_head_on_origin then checks its head commit against origin, and the local CI
# gate reads that commit. Another ticket's pull request is accepted only when it resolves this ticket
# (#1093): one pull request into the delivery branch that delivers several tickets, with one body line
# per ticket that reads exactly `Resolves #<ticket>` or GitHub's closing reference to it. The ticket's
# own branch always wins over such a pull request.
# Sets CURRENT_BRANCH to the PR's head branch, PR_RESOLVED_NUMBER and PR_ORIGIN_RESOLVED=true.
resolve_ticket_pr_on_origin() {
  local ticket=$1 allow_release=$2 feature=$3 fix=$4 release=$5 host_branch=$CURRENT_BRANCH
  local payload number branch resolves found_number="" found_branch="" found_resolves=false head_own=false
  local -a candidates=() resolving=() resolving_numbers=() resolving_branches=()
  if [[ -n "${PR_HEAD_OPTION:-}" ]] && classify_pr_branch "$PR_HEAD_OPTION" "$allow_release" "$feature" "$fix" "$release"; then
    head_own=true
  fi
  payload=$(gh pr list --state open --limit 200 --json number,headRefName,baseRefName,isCrossRepository,body,closingIssuesReferences 2>/dev/null) || {
    echo "Error: unable to read open PRs. Retry after restoring GitHub access." >&2; return 1;
  }
  echo "$payload" | jq -e 'type == "array"' >/dev/null 2>&1 || {
    echo "Error: unreadable open PR list; no pull request was changed." >&2; return 1;
  }
  while IFS=$'\t' read -r number branch resolves; do
    [[ -n "$number" && -n "$branch" ]] || continue
    if [[ -n "${PR_NUMBER_OPTION:-}" ]]; then
      [[ "$number" == "$PR_NUMBER_OPTION" ]] || continue
    elif [[ -n "${PR_HEAD_OPTION:-}" ]]; then
      [[ "$branch" == "$PR_HEAD_OPTION" ]] || continue
    elif ! [[ "$branch" =~ $feature || "$branch" =~ $fix ]]; then
      if [[ "$resolves" == true ]]; then
        resolving+=("#${number} (${branch})")
        resolving_numbers+=("$number")
        resolving_branches+=("$branch")
      fi
      continue
    fi
    candidates+=("#${number} (${branch})")
    found_number=$number
    found_branch=$branch
    found_resolves=$resolves
  done < <(echo "$payload" | jq -r --arg t "$ticket" --arg base "$DELIVERY_TARGET_BRANCH" "${TICKET_JQ_DEFS}"'
    .[] | select(.isCrossRepository == false and (.number | type) == "number" and (.headRefName | type) == "string")
    | (.baseRefName == $base
       and ((((.body | body_tickets("resolves"))
             # GitHub links issues, which the tickets of a project in key style are not (#1575)
             + (if ticket_ref == "#" then [(.closingIssuesReferences // [])[] | .number | select(type == "number") | tostring] else [] end))
           | index($t)) != null)) as $resolves
    | "\(.number)\t\(.headRefName)\t\($resolves)"')
  # No pull request of its own: the one that resolves it among other tickets
  if [[ ${#candidates[@]} -eq 0 && ${#resolving[@]} -gt 0 ]]; then
    candidates=("${resolving[@]}")
    found_number=${resolving_numbers[${#resolving_numbers[@]}-1]}
    found_branch=${resolving_branches[${#resolving_branches[@]}-1]}
    found_resolves=true
  fi
  if [[ ${#candidates[@]} -eq 0 ]]; then
    if [[ -n "${PR_NUMBER_OPTION:-}" ]]; then
      echo "Error: --pr ${PR_NUMBER_OPTION}: no open pull request of this repository has that number." >&2
    elif [[ -n "${PR_HEAD_OPTION:-}" ]]; then
      echo "Error: --head ${PR_HEAD_OPTION}: no open pull request of this repository has that head branch. Open it first with create-pr ${ticket} --draft." >&2
    else
      echo "Error: this checkout is on ${host_branch}, and no open pull request of this repository has a head branch that follows ticket ${TICKET_REF}${ticket}'s configured branch naming. Open it first with create-pr ${ticket} --draft, or name it with --pr <number>." >&2
    fi
    return 1
  fi
  if [[ ${#candidates[@]} -gt 1 ]]; then
    local list
    list=$(printf '%s\n' "${candidates[@]}" | paste -sd ',' - | sed 's/,/, /g')
    echo "Error: several open pull requests match ticket ${TICKET_REF}${ticket}: ${list}. Name the one to use with --pr <number>." >&2
    return 1
  fi
  local via_resolves=false
  if [[ -n "${PR_NUMBER_OPTION:-}" ]]; then
    if ! classify_pr_branch "$found_branch" "$allow_release" "$feature" "$fix" "$release"; then
      [[ "$found_resolves" == true ]] || {
        echo "Error: --pr ${PR_NUMBER_OPTION}: its head branch ${found_branch} does not match ticket ${TICKET_REF}${ticket}'s configured branch naming, and its body has no line that reads exactly 'Resolves ${TICKET_REF}${ticket}'." >&2
        return 1
      }
      via_resolves=true
    fi
  elif [[ -n "${PR_HEAD_OPTION:-}" ]]; then
    if [[ "$head_own" != true ]]; then
      [[ "$found_resolves" == true ]] || {
        echo "Error: --head ${PR_HEAD_OPTION} does not match ticket ${TICKET_REF}${ticket}'s configured branch naming, and its pull request #${found_number} does not resolve ${TICKET_REF}${ticket}." >&2
        return 1
      }
      via_resolves=true
    fi
  elif ! classify_pr_branch "$found_branch" false "$feature" "$fix" "$release"; then
    [[ "$found_resolves" == true ]] || return 1
    via_resolves=true
  fi
  # A pull request of another ticket branch that resolves this one is an ordinary delivery PR
  [[ "$via_resolves" == true ]] && PR_CONTEXT_KIND=delivery PR_TARGET_BRANCH=$DELIVERY_TARGET_BRANCH
  CURRENT_BRANCH=$found_branch
  PR_RESOLVED_NUMBER=$found_number
  PR_ORIGIN_RESOLVED=true
  if [[ "$via_resolves" == true ]]; then
    echo -e "${BLUE}→ This checkout is on ${host_branch}: using origin/${CURRENT_BRANCH}, the head of open pull request #${found_number}, which resolves ticket ${TICKET_REF}${ticket}.${NC}"
  else
    echo -e "${BLUE}→ This checkout is on ${host_branch}: using origin/${CURRENT_BRANCH}, the head of ticket ${TICKET_REF}${ticket}'s open pull request #${found_number}.${NC}"
  fi
}

# Resolve only the ticket's own branch. Never promote another developer's PR.
# The current branch when it follows the ticket's naming; otherwise, for create-pr, the branch
# pushed from this checkout (resolve_remote_ticket_branch), named by --head (PR_HEAD_OPTION) or
# found on origin at HEAD; for ready-pr and draft-pr (mode `origin`), the ticket's open pull
# request found on GitHub (resolve_ticket_pr_on_origin), which --pr may name.
pr_branch_context() {
  local ticket=$1 allow_release=${2:-false} mode=${3:-local}
  PR_ORIGIN_RESOLVED=false
  PR_RESOLVED_NUMBER=""
  if [[ "$TICKET_KEY_STYLE" == key ]]; then
    ticket_is_valid "$ticket" || { printf 'Error: %q is not a ticket of this project. It takes %s.\n' "$ticket" "$(ticket_expected_form)" >&2; exit 2; }
  else
    [[ "$ticket" =~ ^[1-9][0-9]*$ ]] || { echo "Error: ticket must be a positive issue number." >&2; return 1; }
  fi
  load_config
  CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD) || return 1
  PR_HEAD_REMOTE=false
  local feature fix release branch_patterns
  # One message per fault, where the shared definitions drop a pattern they cannot use
  branch_patterns=$(jq -ce --arg ticket "$ticket" "${TICKET_JQ_DEFS}"'
    def checked_delivery_pattern:
      if type != "string" then error("delivery branch pattern must be a string")
      elif ([scan("\\{(?:N|ticket|number|issue-number)\\}")] | length) != 1
        then error("delivery branch pattern requires exactly one ticket placeholder")
      elif ([scan("\\{(?:description|name)\\}")] | length) > 1
        then error("delivery branch pattern allows at most one description placeholder")
      else ticket_pattern($ticket) end;
    def checked_release_pattern:
      if type != "string" then error("release branch pattern must be a string")
      elif (split("{version}") | length) != 2
        then error("release branch pattern requires exactly one {version}")
      else release_pattern end;
    [(.workflow.branchNaming.feature // "feature/{N}-{description}" | checked_delivery_pattern),
     (.workflow.branchNaming.fix // "fix/{N}-{description}" | checked_delivery_pattern),
     (.workflow.branchNaming.release // "rc-{version}" | checked_release_pattern)]
    | if length == 3 and all(.[]; type == "string") then .
      else error("incomplete branch naming contract") end
  ' .saasfoundry.json) || {
    echo "Error: invalid workflow.branchNaming contract: feature/fix require exactly one ticket placeholder and at most one description placeholder; release requires exactly one {version}." >&2
    return 1
  }
  feature=$(jq -r '.[0]' <<< "$branch_patterns")
  fix=$(jq -r '.[1]' <<< "$branch_patterns")
  release=$(jq -r '.[2]' <<< "$branch_patterns")
  PR_TICKET=$ticket
  PR_CONTEXT_KIND=""
  PR_TARGET_BRANCH=$DELIVERY_TARGET_BRANCH
  if [[ "$mode" == origin ]]; then
    # On the ticket branch itself, with nothing named: the checkout is the work, checked as before
    if [[ -z "${PR_NUMBER_OPTION:-}" && ( -z "${PR_HEAD_OPTION:-}" || "$PR_HEAD_OPTION" == "$CURRENT_BRANCH" ) ]] \
        && classify_pr_branch "$CURRENT_BRANCH" "$allow_release" "$feature" "$fix" "$release"; then
      return 0
    fi
    resolve_ticket_pr_on_origin "$ticket" "$allow_release" "$feature" "$fix" "$release" || return 1
    return 0
  fi
  if [[ -z "${PR_HEAD_OPTION:-}" || "$PR_HEAD_OPTION" == "$CURRENT_BRANCH" ]]; then
    if ! classify_pr_branch "$CURRENT_BRANCH" "$allow_release" "$feature" "$fix" "$release"; then
      if [[ -n "${PR_HEAD_OPTION:-}" ]]; then
        echo "Error: --head ${PR_HEAD_OPTION} does not match ticket ${TICKET_REF}${ticket}'s configured branch naming." >&2
        return 1
      fi
      # Not on a ticket branch: a checkout that pushed to one is accepted, a stranger's branch is not
      resolve_remote_ticket_branch "$ticket" "$allow_release" "$feature" "$fix" "$release" || return 1
    fi
  else
    resolve_remote_ticket_branch "$ticket" "$allow_release" "$feature" "$fix" "$release" || return 1
  fi
}

# Empty JSON array is a known absence; failed/malformed/ambiguous reads are errors.
read_branch_pr() {
  local payload
  payload=$(gh pr list --head "$CURRENT_BRANCH" --state open --limit 100 --json number,url,title,headRefName,headRefOid,isDraft,baseRefName,isCrossRepository,body,closingIssuesReferences 2>/dev/null) || {
    echo "Error: unable to read open PRs. Retry after restoring GitHub access." >&2; return 1;
  }
  BRANCH_PRS=$(echo "$payload" | jq -ce --arg branch "$CURRENT_BRANCH" '
    if type != "array" then error("Expected PR array") else
      [.[] | select(.headRefName == $branch)] end
    | if length > 1 then error("Ambiguous PRs") else . end
    | if all(.[]; (.number | type) == "number" and (.url | type) == "string" and (.title | type) == "string"
        and (.headRefOid | type) == "string" and (.isDraft | type) == "boolean")
      then . else error("Incomplete PR state") end') || {
    echo "Error: ambiguous or incomplete PR state for ${CURRENT_BRANCH}." >&2; return 1;
  }
  # A release PR targets the release branch and closes exactly the ticket. A delivery PR comes from this
  # repository and targets the delivery branch or whatever branch it is stacked on, another ticket's or a
  # work stream's (#1280): the base is not hardcoded, and only the release branch is refused, which a
  # delivery branch never goes to directly.
  if ! echo "$BRANCH_PRS" | jq -e \
      --arg base "$PR_TARGET_BRANCH" --arg ticket "$PR_TICKET" --arg kind "$PR_CONTEXT_KIND" --arg release "$RELEASE_BRANCH" "${TICKET_JQ_DEFS}"'
        length == 0
        or (length == 1
          and .[0].isCrossRepository == false
          and (if $kind == "release"
            then .[0].baseRefName == $base
              and (.[0] | title_names_ticket($ticket))
              and (.[0].body | body_tickets("closes")) == [$ticket]
              # Where #12 is no ticket, GitHub still closes its own issue on `Closes #12`: a second thing this release would close
              and (ticket_ref == "#" or ((.[0].body // "") | test("(?im)^\\s*closes\\s+#[1-9][0-9]*\\s*$") | not))
            else .[0].baseRefName == $base
              or ((.[0].baseRefName | type) == "string" and (.[0].baseRefName | length) > 0 and .[0].baseRefName != $release)
            end))
      ' >/dev/null 2>&1; then
    if [[ "$PR_CONTEXT_KIND" == release ]]; then
      echo "Error: release PR must target ${PR_TARGET_BRANCH}, use a [${TICKET_REF}${PR_TICKET}] or type(${TICKET_REF}${PR_TICKET}): title, and contain exactly 'Closes ${TICKET_REF}${PR_TICKET}'." >&2
    else
      echo "Error: delivery PR must come from this repository and target ${PR_TARGET_BRANCH} or the branch it is stacked on, never the release branch ${RELEASE_BRANCH}." >&2
    fi
    return 1
  fi
}

verify_pr_head() {
  local pr_head
  pr_head=$(echo "$BRANCH_PRS" | jq -r '.[0].headRefOid')
  LOCAL_HEAD=$(git rev-parse HEAD) || return 1
  REMOTE_HEAD=$(git ls-remote --heads origin "$CURRENT_BRANCH" 2>/dev/null | cut -f1) || return 1
  if [[ -z "$REMOTE_HEAD" || "$LOCAL_HEAD" != "$REMOTE_HEAD" || "$pr_head" != "$LOCAL_HEAD" ]]; then
    echo "Error: PR, local branch and remote head do not match. Push and retry before marking ready." >&2
    return 1
  fi
  PR_HEAD_COMMIT=$LOCAL_HEAD
}

# ready-pr and draft-pr on a pull request found on GitHub (#1125): this checkout holds another
# branch, so the local HEAD is not compared. The PR's head commit must be the commit origin holds
# for its head branch, and that commit is the one the local CI gate checks (PR_HEAD_COMMIT).
verify_pr_head_on_origin() {
  local pr_head pr_number
  pr_head=$(echo "$BRANCH_PRS" | jq -r '.[0].headRefOid')
  pr_number=$(echo "$BRANCH_PRS" | jq -r '.[0].number')
  if [[ -n "${PR_RESOLVED_NUMBER:-}" && "$pr_number" != "$PR_RESOLVED_NUMBER" ]]; then
    echo "Error: the open pull request of ${CURRENT_BRANCH} is #${pr_number}, not #${PR_RESOLVED_NUMBER}. Retry after checking GitHub." >&2
    return 1
  fi
  REMOTE_HEAD=$(remote_branch_tip "$CURRENT_BRANCH") || {
    echo "Error: could not read origin to check origin/${CURRENT_BRANCH}. Retry once origin is reachable." >&2
    return 1
  }
  if [[ -z "$REMOTE_HEAD" ]]; then
    echo "Error: origin has no branch ${CURRENT_BRANCH}, the head of pull request #${pr_number}." >&2
    return 1
  fi
  if [[ "$pr_head" != "$REMOTE_HEAD" ]]; then
    echo "Error: pull request #${pr_number} is at ${pr_head:0:8}, but origin/${CURRENT_BRANCH} is at ${REMOTE_HEAD:0:8}. Retry once GitHub has the last push." >&2
    return 1
  fi
  PR_HEAD_COMMIT=$pr_head
}

# The project's local CI gate (#918, #1104). A project that verifies pull requests locally has
# its local CI publish commit statuses, and a pull request opened for review, marked ready or
# moved to Human Testing needs every required one green on its exact head commit. An agent once
# ran a narrower check, judged a one-file diff did not need more, and opened a PR that waited
# forever for statuses nobody would publish. No diff is too small. A draft is allowed — it is
# opened early and waits for them. `--skip-local-ci "<reason>"` is the explicit escape hatch,
# recorded on the pull request.
#
# Which statuses are required comes from one place, resolve_local_ci_required, in this order:
#   manifest  workflow.localCi.requiredStatuses (a list; an empty list is a deliberate "no local CI")
#   molten    the jobs of .molten/project.json, published as `local-<job>` ("ci.statuses": "github")
#   agent     neither: the status `AI testing / Local CI` the agent publishes with
#             `workflow-cli.sh ai-status <ticket> "Local CI" success` after the project's suite ran
# The gate never passes silently for a project that declares nothing: it asks for the agent status.
LOCAL_CI_SKIP_REASON=""
LOCAL_CI_SKIPPED=false
LOCAL_CI_REQUIRED=""
LOCAL_CI_SOURCE=""
LOCAL_CI_MOLTEN_NOTE=""
LOCAL_CI_AGENT_CONTEXT="AI testing / Local CI"
MOLTEN_PROJECT_FILE=".molten/project.json"

# The CI jobs `.molten/project.json` declares, one name per line: the entries of `ci.jobs` that carry
# a non-blank name, the reading of src/molten-pipeline.ts (a pipeline with no job is no pipeline, #1155).
molten_job_names() {
  jq -r '(.ci // {}) as $ci
    | if ($ci | type) == "object" and ($ci.jobs | type) == "array"
      then $ci.jobs[] | select(type == "object" and (.name | type) == "string" and (.name | gsub("\\s"; "") | length) > 0) | .name
      else empty end' "$MOLTEN_PROJECT_FILE"
}

# Sets LOCAL_CI_REQUIRED (one status context per line), LOCAL_CI_SOURCE (manifest | manifest-none |
# molten | agent) and, when a Molten pipeline exists that the gate cannot read, LOCAL_CI_MOLTEN_NOTE.
# Returns 1 with the reason on stderr when a declaration cannot be read: a broken file never
# silently weakens the gate.
resolve_local_ci_required() {
  local kind jobs err
  LOCAL_CI_REQUIRED=""
  LOCAL_CI_SOURCE=""
  LOCAL_CI_MOLTEN_NOTE=""
  kind=$(jq -r '.workflow.localCi.requiredStatuses
    | if . == null then "absent"
      elif type == "array" and all(.[]; type == "string" and length > 0) then "list"
      else "invalid" end' .saasfoundry.json 2>/dev/null) || {
    echo -e "${ERR_RED}✗ Could not read workflow.localCi.requiredStatuses from .saasfoundry.json.${ERR_NC}" >&2
    return 1
  }
  case "$kind" in
    list)
      LOCAL_CI_REQUIRED=$(jq -r '.workflow.localCi.requiredStatuses[]' .saasfoundry.json)
      if [[ -n "$LOCAL_CI_REQUIRED" ]]; then LOCAL_CI_SOURCE=manifest; else LOCAL_CI_SOURCE=manifest-none; fi
      return 0
      ;;
    invalid)
      echo -e "${ERR_RED}✗ workflow.localCi.requiredStatuses in .saasfoundry.json must be a list of commit status contexts (strings).${ERR_NC}" >&2
      echo "  Record it with: sf workflow set-local-ci <context...>   (or --from-molten, --none, --clear)" >&2
      return 1
      ;;
  esac
  if [[ -f "$MOLTEN_PROJECT_FILE" ]]; then
    err=$(jq -e 'type == "object"' "$MOLTEN_PROJECT_FILE" 2>&1 >/dev/null) || {
      echo -e "${ERR_RED}✗ Could not read ${MOLTEN_PROJECT_FILE}: ${err:-it is not a JSON object}${ERR_NC}" >&2
      echo "  Fix the file, or record the required statuses with: sf workflow set-local-ci <context...>" >&2
      return 1
    }
    jobs=$(molten_job_names) || {
      echo -e "${ERR_RED}✗ Could not read the CI jobs of ${MOLTEN_PROJECT_FILE}.${ERR_NC}" >&2
      return 1
    }
    if [[ -n "$jobs" ]]; then
      if [[ "$(jq -r '.ci.statuses // ""' "$MOLTEN_PROJECT_FILE")" == github ]]; then
        LOCAL_CI_REQUIRED=$(printf '%s\n' "$jobs" | sed 's/^/local-/')
        LOCAL_CI_SOURCE=molten
        return 0
      fi
      LOCAL_CI_MOLTEN_NOTE="${MOLTEN_PROJECT_FILE} declares a pipeline but not \"ci\": { \"statuses\": \"github\" }, so its verdicts are not published as commit statuses the gate can read. Adding it would make the gate require local-<job> instead."
    fi
  fi
  LOCAL_CI_REQUIRED=$LOCAL_CI_AGENT_CONTEXT
  LOCAL_CI_SOURCE=agent
}

# Where the required statuses come from, for the refusal and the success line.
local_ci_source_label() {
  local count
  count=$(grep -c . <<<"$LOCAL_CI_REQUIRED" || true)
  case "$LOCAL_CI_SOURCE" in
    manifest) echo "${count} status(es) of workflow.localCi.requiredStatuses (.saasfoundry.json)" ;;
    molten) echo "${count} job(s) of ${MOLTEN_PROJECT_FILE} (local-<job>; workflow.localCi.requiredStatuses is not set)" ;;
    agent) echo "${LOCAL_CI_AGENT_CONTEXT} (no workflow.localCi.requiredStatuses and no Molten pipeline publishing to GitHub)" ;;
  esac
}

# The suite the project declares in package.json, for the agent source's refusal.
local_ci_declared_suite() {
  local suite=""
  if [[ -f package.json ]]; then
    if jq -e '.scripts.test // empty' package.json >/dev/null 2>&1; then suite="npm test"; fi
    if jq -e '.scripts["test:pre-push"] // empty' package.json >/dev/null 2>&1; then
      suite="${suite:+${suite} and }npm run test:pre-push"
    fi
  fi
  printf '%s' "${suite:-the build and test suite the project declares}"
}

# What to do about a gate that is not green: the command that produces the statuses.
print_local_ci_remedy() {
  local ticket=$1 branch=$2 pr=$3
  case "$LOCAL_CI_SOURCE" in
    molten)
      echo "  Run: molten ci run ${branch:-<branch>}   (or \`molten ci run\` in the worktree that holds it), then retry." >&2
      ;;
    manifest)
      if [[ -f "$MOLTEN_PROJECT_FILE" ]] && [[ -n "$(molten_job_names 2>/dev/null)" ]]; then
        echo "  Run: molten ci run ${branch:-<branch>}   (or \`molten ci run\` in the worktree that holds it), then retry." >&2
      else
        echo "  Run the project's local CI on this exact commit so that it publishes these statuses, then retry." >&2
      fi
      ;;
    agent)
      echo "  Run $(local_ci_declared_suite) on this exact commit, then publish the verdict and retry:" >&2
      echo "    workflow-cli.sh ai-status ${ticket:-<ticket>} \"Local CI\" success \"<command, commit, result>\"" >&2
      [[ -z "$pr" ]] && echo "  A pull request must exist to carry that status: open it first with workflow-cli.sh create-pr ${ticket:-<ticket>} --draft." >&2
      [[ -n "$LOCAL_CI_MOLTEN_NOTE" ]] && echo "  Note: ${LOCAL_CI_MOLTEN_NOTE}" >&2
      echo "  A project with no local CI records that with: sf workflow set-local-ci --none" >&2
      ;;
  esac
  developer_hatch_line "Local CI guard"
}

# Where a required status ran (#1456): a status published from a run of the same commit on the overflow
# target says so in its description, which starts with `ran on `; any other description, or none, is a
# status published from this computer. The description is the remote's text, so the projection of
# local_ci_gate keeps printable ASCII only before it reaches this function. The gate shows it, and since
# #1417 it also refuses a green status that says it ran where the placement does not allow
# (pr_ready_provenance_ok): the description can only refuse, never make a head green.
local_ci_ran_where() {
  local stated='^ran on [^[:space:]]'
  if [[ "$1" =~ $stated ]]; then printf '%s' "$1"; else printf '%s' "this computer (not stated)"; fi
}

# ───────────────────────────────────────────────────────────────────────────
# The pull-request-ready gate follows the placement (#1417, FR-CIP-003)
#
# `ci.placement.prReady` of .saasfoundry.json says where the check that makes a pull request ready runs, and the gate reads
# it (resolve_pr_ready_placement):
#   local (or nothing recorded)      statuses mode: the local statuses of today (resolve_local_ci_required), published from
#                                    this computer, or from the target `ci.overflow` declares
#   a machine an executor drives     statuses mode: the same statuses, published by the executor from that machine
#   github, or a machine registered  forge mode: the required status checks of the base branch on GitHub, read for the
#   as a self-hosted runner          exact head (forge_checks_gate)
#
# The placement is read through the CLI (`sf ci placement --json`), never from the manifest alone: the reader applies the
# constraints of the CI to what is recorded, and the manifest keeps the old value while it reports that a recorded placement
# no longer holds (a machine that stopped being trusted, a check no resource can take). While the reader reports such a state
# issue about the pull-request-ready check itself (path ci.placement.prReady) the gate refuses (PR_READY_STATE,
# refuse_pr_ready_state), and it never guesses where the check was meant to run. A state issue about another kind of work, or
# about the pull requests of a fork (ci.placement.forkPullRequests, which this gate never serves), does not stop it. A manifest
# with no `ci` block is not asked: absence is the placement of before the placement existed, this computer, and no constraint
# reads it. A reader that reports a value that does not hold (a shape issue) falls back to local with a warning.
#
# The gate fails closed when the reader cannot be asked (no CLI, a CLI that fails, an answer this gate does not know): the
# local statuses are the weaker evidence, since any checkout can publish them, so it falls back to them only when the manifest
# itself puts the check on this computer (ci.placement.prReady, else ci.policy.resource, is `local` or absent). Anything else
# is refused (PR_READY_UNREADABLE, refuse_pr_ready_unreadable), naming where the manifest puts the check and how to make the
# CLI readable.
#
# A pull request from a fork never reaches this gate: read_branch_pr and resolve_ticket_pr_on_origin refuse a pull request that
# does not come from this repository, whatever the placement, so that no status from this computer or from a lent machine is
# ever read for one. This is the shell twin of src/ci/pr-ready-gate.ts (resolvePrReadyGate), which reads the same placement in
# process: the specs run both on the same fixtures.
# ───────────────────────────────────────────────────────────────────────────
PR_READY_RESOURCE=local   # github | local | <machine label>
PR_READY_MODE=statuses    # statuses | forge
PR_READY_VIA=""           # executor | runner, when the resource is a machine
PR_READY_OVERFLOW=""      # the usable ci.overflow.to, or empty
PR_READY_RECORDED=""      # "recorded" when .saasfoundry.json records a placement the reader could use
PR_READY_NOTE=""          # why the placement fell back to local, or empty
PR_READY_STATE=""         # one `path<TAB>issue<TAB>remediation` line per state issue about the check the reader reports: the gate refuses while there is one
PR_READY_UNREADABLE=""    # why the reader could not be asked, when the manifest puts the check anywhere but on this computer: the gate refuses
PR_READY_RAW=""           # where the manifest puts the check (printable ASCII), for that refusal
PR_READY_CLI=()

# The CLI the project resolves, in the order of workflow-cli.sh (resolve_sf_cli): fills PR_READY_CLI and returns 0, or
# returns 1 with it empty when the project has none.
resolve_pr_ready_cli() {
  PR_READY_CLI=()
  if [[ -x "./node_modules/.bin/saasfoundryai" ]]; then
    PR_READY_CLI=("./node_modules/.bin/saasfoundryai")
  elif [[ -x "./node_modules/.bin/sf" ]]; then
    PR_READY_CLI=("./node_modules/.bin/sf")
  elif [[ -f "./bin/sf.js" ]] && grep -q '"name": "saasfoundryai-cli"' ./package.json 2>/dev/null; then
    PR_READY_CLI=(node "./bin/sf.js")
  elif command -v saasfoundryai >/dev/null 2>&1; then
    PR_READY_CLI=(saasfoundryai)
  else
    return 1
  fi
}

# The reader could not be asked, or its answer is not one this gate knows: fail closed unless the manifest itself puts the
# check on this computer. The raw value is read with jq alone: `ci.placement.prReady`, else `ci.policy.resource`; `local` or
# nothing (or a `ci` that is not an object, which the reader reads as the default) keeps the local statuses with a warning,
# anything else (a machine, github, a value that is not a name) is refused, because the statuses of this computer are the
# weaker evidence and the manifest says the check was meant to run elsewhere.
pr_ready_reader_unreadable() {
  local why=$1 raw
  PR_READY_RESOURCE=local PR_READY_MODE=statuses PR_READY_VIA="" PR_READY_OVERFLOW="" PR_READY_RECORDED="" PR_READY_STATE=""
  raw=$(jq -r '
    (.ci | if type == "object" then ((.placement | if type == "object" then .prReady else null end) // (.policy | if type == "object" then .resource else null end)) else null end) as $raw
    | if $raw == null then "local"
      elif ($raw | type) == "string" then ($raw | explode | map(select(. >= 32 and . < 127)) | implode | if length > 80 then .[0:80] + "..." else . end)
      else "a value that is not a name" end' .saasfoundry.json 2>/dev/null) || raw=""
  if [[ "$raw" == local ]]; then
    PR_READY_NOTE="The placement of the pull-request-ready check was not read: ${why}, and .saasfoundry.json puts the check on this computer, so the gate checks the local CI."
    return 0
  fi
  PR_READY_NOTE=""
  PR_READY_UNREADABLE=$why
  PR_READY_RAW=${raw:-an unreadable value}
}

# Sets the PR_READY_* variables above. Never fails: a manifest that cannot be read leaves the defaults, and local_ci_gate
# says so when it reads the same file, so that nothing weakens.
resolve_pr_ready_placement() {
  local json out line index=0 has_ci
  PR_READY_RESOURCE=local PR_READY_MODE=statuses PR_READY_VIA="" PR_READY_OVERFLOW="" PR_READY_RECORDED="" PR_READY_NOTE="" PR_READY_STATE="" PR_READY_UNREADABLE="" PR_READY_RAW=""
  has_ci=$(jq -r 'if type == "object" and has("ci") then "yes" else "no" end' .saasfoundry.json 2>/dev/null) || return 0
  [[ "$has_ci" == yes ]] || return 0
  if ! resolve_pr_ready_cli; then
    pr_ready_reader_unreadable "no SaaSFoundryAI CLI was found (node_modules/.bin/saasfoundryai, bin/sf.js or saasfoundryai on the PATH)"
    return 0
  fi
  json=$("${PR_READY_CLI[@]}" ci placement --json 2>/dev/null </dev/null) || {
    pr_ready_reader_unreadable "sf ci placement --json failed"
    return 0
  }
  # what `sf ci placement --json` says (placementVersion 1), one field per line: the resource, the mode, how a machine is
  # driven, the overflow target, whether a placement is recorded, the note of a placement that does not hold, then one
  # tab-separated line per state issue about the pull-request-ready check itself (path ci.placement.prReady: the issues about
  # another kind of work, and the one about the pull requests of a fork, ci.placement.forkPullRequests, do not concern this
  # gate), everything printable ASCII: a label, a path or a remediation is hand-edited text
  out=$(jq -r '
    def printable: tostring | explode | map(select(. >= 32 and . < 127)) | implode;
    def text: printable | if length > 400 then .[0:400] + "..." else . end;
    def one_of($set): . as $v | any($set[]; . == $v);
    if (type == "object" and .placementVersion == 1 and (.kinds | type) == "array") | not then empty else
      . as $p
      | ([$p.kinds[] | select(type == "object" and .kind == "prReady")] | .[0]) as $k
      | if $k == null then empty else
        (if ($p.issues | type) == "array" then [$p.issues[] | select(type == "object")] else [] end) as $issues
        | ($issues | map(select(.kind == "state" and .path == "ci.placement.prReady"))) as $state
        | ([$issues[] | select(.kind != "state" and ((.path // "") | one_of(["ci", "ci.placement", "ci.placement.prReady"])))] | .[0]) as $fallback
        | (if ($k.resource | type) == "string" then $k.resource else null end) as $res
        | (if $res == null and ($state | map(select(.path == "ci.placement.prReady")) | length) == 0 then [{path: "ci.placement.prReady", issue: "The pull-request-ready check cannot be placed: no resource can take it.", remediation: "Run sf ci placement to see which constraint leaves it none."}] else [] end) as $unplaced
        | ((if ($p.resources.machines | type) == "array" then $p.resources.machines else [] end) | map(select(type == "object" and .label == $res)) | .[0]) as $machine
        | (if $machine != null then ($machine.via // "executor") else "" end) as $via
        | (if ($p.overflow | type) == "object" and ($p.overflow.to | type) == "string" then $p.overflow.to else "" end) as $overflow
        | ($res // "local") as $resource
        | (if $resource == "github" or $via == "runner" then "forge" else "statuses" end) as $mode
        | ([$resource, $mode, $via, $overflow,
            (if $p.source == "manifest" and $fallback == null then "recorded" else "" end),
            (if $fallback != null then ($fallback.issue | text) + " The gate checks the local CI (sf ci placement says why)." else "" end)]
           + (($state + $unplaced) | map([(.path // "" | text), (.issue // "" | text), (.remediation // "" | text)] | join("\t"))))
        | .[]
      end
    end' <<<"$json" 2>/dev/null) || out=""
  if [[ -z "$out" ]]; then
    pr_ready_reader_unreadable "sf ci placement --json gave an answer this gate does not know"
    return 0
  fi
  while IFS= read -r line; do
    case $index in
      0) PR_READY_RESOURCE=$line ;;
      1) PR_READY_MODE=$line ;;
      2) PR_READY_VIA=$line ;;
      3) PR_READY_OVERFLOW=$line ;;
      4) PR_READY_RECORDED=$line ;;
      5) PR_READY_NOTE=$line ;;
      *) [[ -z "$line" ]] || PR_READY_STATE+="${line}"$'\n' ;;
    esac
    index=$((index + 1))
  done <<<"$out"
  if [[ -z "$PR_READY_RESOURCE" || ( "$PR_READY_MODE" != statuses && "$PR_READY_MODE" != forge ) ]]; then
    pr_ready_reader_unreadable "sf ci placement --json gave an answer this gate does not know"
  fi
}


# Whether a green status may say what it says of where it ran, given where the check is placed (#1417, rule P). The
# description is the publisher's word: it is read to refuse and never to accept, so that a head is never made green by
# text. A status that states nothing, or `ran on local`, ran on this computer; `ran on <label>` names its place, compared
# without regard to case. Placed on this computer, a status may come from this computer or from the overflow target;
# placed on a machine an executor drives, only from that machine. A status that says it ran on something that is not a
# label (`ran on (...)`) is refused: it says it ran elsewhere and not where.
pr_ready_provenance_ok() {
  local desc=$1 stated='^ran on [^[:space:]]' token='^ran on ([A-Za-z0-9]+([_-][A-Za-z0-9]+)*)' where=""
  if [[ "$desc" =~ $stated ]]; then
    [[ "$desc" =~ $token ]] || return 1
    where=$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')
  else
    where=local
  fi
  if [[ "$PR_READY_RESOURCE" == local ]]; then
    [[ "$where" == local ]] && return 0
    [[ -n "$PR_READY_OVERFLOW" && "$where" == "$(printf '%s' "$PR_READY_OVERFLOW" | tr '[:upper:]' '[:lower:]')" ]]
    return
  fi
  [[ "$where" == "$(printf '%s' "$PR_READY_RESOURCE" | tr '[:upper:]' '[:lower:]')" ]]
}

# The placement a refusal of the statuses mode names (#1417): where the check is placed, so that the refusal names it. A
# project that records no placement keeps its refusal as it was, unless a status ran where the placement does not allow.
print_pr_ready_placement() {
  local misplaced=${1:-false} overflow=""
  [[ "$PR_READY_RECORDED" == recorded || "$misplaced" == true || "$PR_READY_RESOURCE" != local ]] || return 0
  if [[ -n "$PR_READY_OVERFLOW" ]]; then
    overflow=", with ci.overflow naming ${PR_READY_OVERFLOW}"
  elif [[ "$misplaced" == true ]]; then
    overflow=", and ci.overflow declares no usable target"
  fi
  if [[ "$PR_READY_RESOURCE" == local ]]; then
    echo "  Placed on: this computer${overflow} (ci.placement.prReady; sf ci placement shows it)." >&2
  else
    echo "  Placed on: ${PR_READY_RESOURCE}, a machine an executor drives (ci.placement.prReady; sf ci placement shows it): only a status that ran there counts." >&2
  fi
  [[ "$misplaced" == true ]] && echo "  Rerun the job where the placement puts it, or ask the developer to declare that target in ci.overflow." >&2
  return 0
}

# local_ci_gate <head-sha> [<ticket> <branch> [<pr-number>]]: 0 when the gate is green, skipped or
# not applicable, 1 when it refuses. Sets LOCAL_CI_SKIPPED when --skip-local-ci bypassed a real gate.
# The statuses mode of the pull-request-ready gate (pr_ready_gate).
local_ci_gate() {
  local head=$1 ticket=${2:-} branch=${3:-} pr=${4:-} statuses name state desc misplaced=false
  local -a failing=() ran=()
  LOCAL_CI_SKIPPED=false
  resolve_local_ci_required || return 1
  if [[ "$LOCAL_CI_SOURCE" == manifest-none ]]; then
    echo -e "${ERR_YELLOW}⚠ Local CI gate: workflow.localCi.requiredStatuses is an empty list, so this project declares no local CI and nothing is checked.${ERR_NC}" >&2
    return 0
  fi
  if [[ -n "$LOCAL_CI_SKIP_REASON" ]]; then
    echo -e "${ERR_YELLOW}⚠ Local CI gate skipped: ${LOCAL_CI_SKIP_REASON}${ERR_NC}" >&2
    LOCAL_CI_SKIPPED=true
    return 0
  fi
  statuses=$(gh api "repos/$(get_repo_owner_name)/commits/${head}/status?per_page=100" --jq '[.statuses[] | {context, state, description}]' 2>/dev/null) || {
    echo -e "${ERR_RED}✗ Could not read the commit statuses of ${head:0:8}, so the local CI gate cannot be checked.${ERR_NC}" >&2
    return 1
  }
  while IFS= read -r name; do
    [[ -z "$name" ]] && continue
    # state and description, tab apart; the description keeps printable ASCII only (U+0020 to U+007E), because any
    # process that can publish a status chooses its text: no escape sequence, no line break, and none of the
    # characters that reorder or hide text (bidirectional overrides, zero-width, U+2028/2029, tags) gets through
    IFS=$'\t' read -r state desc < <(jq -r --arg c "$name" '
      (map(select(.context == $c))[0]) as $s
      | [($s.state // "missing"),
         (($s.description // "") | tostring | explode | map(select(. >= 32 and . < 127)) | implode)]
      | join("\t")' <<<"$statuses") || true
    [[ -n "$state" ]] || state=unreadable
    if [[ "$state" == success ]]; then
      if pr_ready_provenance_ok "$desc"; then
        ran+=("${name}: $(local_ci_ran_where "$desc")")
      else
        # green, but it says it ran where the placement does not allow (rule P): refused, naming what it says
        failing+=("${name}: ${state}, $(local_ci_ran_where "$desc"), which the placement does not allow")
        misplaced=true
      fi
    elif [[ "$state" == missing || "$state" == unreadable ]]; then
      failing+=("${name}: ${state}")
    else
      failing+=("${name}: ${state}, $(local_ci_ran_where "$desc")")
    fi
  done <<<"$LOCAL_CI_REQUIRED"
  if [[ ${#failing[@]} -gt 0 ]]; then
    local where=""
    [[ -n "$branch" ]] && where=" (${branch}"
    [[ -n "$where" && -n "$pr" ]] && where+=", PR #${pr}"
    [[ -n "$where" ]] && where+=")"
    echo -e "${ERR_RED}✗ The project's local CI is not green on ${head:0:8}${where}:${ERR_NC}" >&2
    printf '    %s\n' "${failing[@]}" >&2
    echo "  Required statuses: $(local_ci_source_label)." >&2
    print_pr_ready_placement "$misplaced"
    print_local_ci_remedy "$ticket" "$branch" "$pr"
    return 1
  fi
  echo -e "${GREEN}✓ Local CI green on ${head:0:8}: $(local_ci_source_label)${NC}"
  # what a status says of where it ran is its publisher's word: shown, not verified (and, since #1417, refused above when
  # the placement does not allow it)
  [[ ${#ran[@]} -eq 0 ]] || { echo "  where each ran, as its publisher states (not verified):"; printf '    %s\n' "${ran[@]}"; }
}

# The pull-request-ready gate (#1417): the check placed by ci.placement.prReady, read on the exact head.
#   pr_ready_gate <head-sha> [<ticket> <branch> [<pr-number> [<is-draft> [<base-branch>]]]]
# 0 when green, skipped or not applicable, 1 when it refuses. `is-draft` is `true` for a pull request that is a draft or
# does not exist yet, and `base-branch` is the branch the pull request targets: forge mode reads its required checks.
# --skip-local-ci "<reason>" skips the placed gate whatever its mode, and is recorded on the pull request.
pr_ready_gate() {
  LOCAL_CI_SKIPPED=false
  resolve_pr_ready_placement
  [[ -z "$PR_READY_NOTE" ]] || echo -e "${ERR_YELLOW}⚠ ${PR_READY_NOTE}${ERR_NC}" >&2
  # the reader says the recorded placement no longer holds: nothing is checked until it is fixed, as nothing says where the check runs
  if [[ -n "$PR_READY_STATE" && -z "$LOCAL_CI_SKIP_REASON" ]]; then
    refuse_pr_ready_state "$1" "${3:-}" "${4:-}"
    return 1
  fi
  # the reader cannot be asked and the manifest puts the check anywhere but on this computer: the local statuses are not what it asked for
  if [[ -n "$PR_READY_UNREADABLE" && -z "$LOCAL_CI_SKIP_REASON" ]]; then
    refuse_pr_ready_unreadable "$1" "${3:-}" "${4:-}"
    return 1
  fi
  if [[ "$PR_READY_MODE" == forge ]]; then
    forge_checks_gate "$@"
  else
    local_ci_gate "${@:1:4}"
  fi
}

# The refusal while `sf ci placement` reports where the recorded placement stands against the constraints (#1417): a machine
# that stopped being trusted, a kind no resource can take. The manifest keeps the old value, so the gate does not read the
# placement from it, and it does not guess where the check was meant to run: it names what the reader says and where to look.
refuse_pr_ready_state() {
  local head=$1 branch=${2:-} pr=${3:-} where="" path issue remediation
  [[ -n "$branch" ]] && where=" (${branch}"
  [[ -n "$where" && -n "$pr" ]] && where+=", PR #${pr}"
  [[ -n "$where" ]] && where+=")"
  echo -e "${ERR_RED}✗ The pull-request-ready check cannot be checked on ${head:0:8}${where}: the placement recorded in .saasfoundry.json no longer holds against the constraints of the CI.${ERR_NC}" >&2
  while IFS=$'\t' read -r path issue remediation; do
    [[ -n "$issue" ]] || continue
    echo "    ${issue}" >&2
    [[ -z "$remediation" ]] || echo "      ${remediation}" >&2
  done <<<"$PR_READY_STATE"
  echo "  Run sf ci placement to see where each kind stands: the gate does not guess where the check was meant to run." >&2
  developer_hatch_line "Local CI guard"
}

# The refusal while the reader of the placement cannot be asked and the manifest puts the check anywhere but on this computer
# (#1417): the local statuses are the weaker evidence (any checkout can publish them), so they are not what stands in for a
# check that was meant to run on GitHub or on a machine. The gate names where the manifest puts the check and how to make the
# CLI readable; it does not guess, and it does not weaken.
refuse_pr_ready_unreadable() {
  local head=$1 branch=${2:-} pr=${3:-} where=""
  [[ -n "$branch" ]] && where=" (${branch}"
  [[ -n "$where" && -n "$pr" ]] && where+=", PR #${pr}"
  [[ -n "$where" ]] && where+=")"
  echo -e "${ERR_RED}✗ The pull-request-ready check cannot be checked on ${head:0:8}${where}: .saasfoundry.json puts it on ${PR_READY_RAW} (ci.placement.prReady, else ci.policy.resource), and the placement could not be read.${ERR_NC}" >&2
  echo "    ${PR_READY_UNREADABLE}" >&2
  echo "  The gate does not fall back to the local statuses here: any checkout can publish them, and the manifest does not say the check runs on this computer." >&2
  echo "  Make the CLI readable: run npm ci (node_modules/.bin/saasfoundryai) or put saasfoundryai on the PATH, and check that sf ci placement --json answers in this checkout." >&2
  echo "  Or place the check on this computer: sf ci policy set fixed local." >&2
  developer_hatch_line "Local CI guard"
}

# What the callers call the gate in their own refusal: "the local CI gate" as it always was, the pull-request-ready gate in forge mode
# and when the placement does not hold or could not be read.
pr_ready_gate_name() {
  if [[ "$PR_READY_MODE" == forge || -n "$PR_READY_STATE" || -n "$PR_READY_UNREADABLE" ]]; then printf '%s' "pull-request-ready gate"; else printf '%s' "local CI gate"; fi
}

# Forge mode (#1417): the verdict of each check the base branch requires, from what GitHub reports of the exact head. The
# program reads the required checks, the check runs, the workflow runs and the commit statuses of the head, and prints one
# `V<TAB>check<TAB>verdict<TAB>detail` line per required check (verdict: green, pending, red, deferred, selfmade or missing),
# a `W<TAB>check` line for a check a commit status satisfies with no app bound to it, and, when a run of the head produced one
# of them, `H<TAB>workflow file`. It accepts what GitHub's own merge protection accepts and no more: a check bound to an app
# (`integration_id`) is satisfied only by a check run of that app, so a commit status of the same name publishes nothing; the
# most recent counting verdict decides, a queued run (no start time yet) being the newest; and a GitHub Actions run of the
# `pull_request` events does not count while the pull request is a draft or does not exist yet, nor, once it is ready, when it
# was created before the pull request was taken out of draft (`$readyAt`): the harness workflows defer the validation on a draft
# and their required gate goes green having validated nothing, and that run is still the latest green one until the run that
# taking the pull request out of draft starts has reported. A check run is a GitHub Actions run when a workflow run is linked
# to its check suite (no app id is assumed: GitHub Enterprise Server numbers its apps differently). A check bound to no app may
# be satisfied by a commit status, which any token can post: it is refused when the account that runs the gate posted it (or
# cannot be told from it, `$me` being empty), and reported otherwise. Everything printed is printable ASCII, since a check
# name, a workflow path or a login is text a publisher chose.
FORGE_VERDICT_JQ=''
IFS= read -r -d '' FORGE_VERDICT_JQ <<'JQ' || true
def printable: tostring | explode | map(select(. >= 32 and . < 127)) | implode;
def rank: if . == "green" then 0 elif . == "pending" then 1 else 2 end;
$required[0] as $required | $runs[0] as $runs | $wruns[0] as $wruns | $statuses[0] as $statuses
| ($me | ascii_downcase) as $mine
| [ $required[] as $req
    | ( [ $runs[]
          | select(.name == $req.context and ($req.app == null or .app == $req.app))
          | . as $c
          | ([$wruns[] | select(.suite == $c.suite)][0]) as $w
          | (($w != null) and ($w.event == "pull_request" or $w.event == "pull_request_target")) as $prRun
          | { at: (if .started_at != null then .started_at elif .status != "completed" then "~" else ($w.created_at // "") end),
              state: (if .status != "completed" then "pending" elif .conclusion == "success" then "green" else "red" end),
              what: (if .status != "completed" then (.status // "pending") else (.conclusion // "unknown") end),
              counts: (if $prRun then (($draft | not) and ($readyAt == "" or ($w.created_at // "") >= $readyAt)) else true end),
              kind: "run",
              who: "",
              source: (if $w != null then "GitHub Actions run \($w.id) (\($w.event), \($w.path))" else "check run of app \(.app // "unknown")" end) } ]
        + (if $req.app == null
           then [ $statuses[] | select(.context == $req.context)
                  | { at: (.at // ""),
                      state: (if .state == "success" then "green" elif .state == "pending" then "pending" else "red" end),
                      what: .state,
                      counts: true,
                      kind: "status",
                      who: (.creator // ""),
                      source: "commit status from \(.creator // "unknown")" } ]
           else [] end) ) as $cands
    | ($cands | map(select(.counts))) as $counting
    | if ($counting | length) > 0
      then ($counting | sort_by([.at, (.state | rank)]) | last) as $d
           | if $d.kind == "status" and $d.state == "green"
             then (if $mine == "" or ($d.who | ascii_downcase) == $mine
                   then {ctx: $req.context, verdict: "selfmade",
                         detail: ("a commit status from " + (if $d.who == "" then "an unknown account" else $d.who end) + (if $mine == "" then ", and the account that runs the gate could not be read, so it cannot be told from one of yours: no app is bound to this check" else ", the account that runs the gate: no app is bound to this check, and a status anyone with a token can post does not show that GitHub ran it" end)),
                         warn: false}
                   else {ctx: $req.context, verdict: "green", detail: ($d.source + " (no app is bound to this check, so any token could have posted it)"), warn: true} end)
             else {ctx: $req.context, verdict: $d.state,
                   detail: (if $d.state == "green" then $d.source elif $d.state == "pending" then "pending (" + $d.what + ")" else $d.what end),
                   warn: false} end
      elif ($cands | length) > 0
      then {ctx: $req.context, verdict: "deferred",
            detail: (if $draft then "only a draft run, which defers the validation" else "only a run from before the pull request was ready, which defers the validation" end),
            warn: false}
      else {ctx: $req.context, verdict: "missing", detail: "missing", warn: false} end
  ] as $verdicts
| ($verdicts[] | ["V", .ctx, .verdict, .detail] | map(printable) | join("\t")),
  ($verdicts[] | select(.warn) | ["W", .ctx] | map(printable) | join("\t")),
  ([$wruns[] | select(.suite as $s | any($runs[]; .suite == $s and (. as $r | any($required[]; .context == $r.name)))) | .path] | first // empty | ["H", printable] | join("\t"))
JQ

# One list read from GitHub as a JSON array: the items the `--jq` expression prints, one per line, slurped. A read that fails
# fails here, which an empty answer (no check run yet) does not.
forge_read_list() {
  local out
  out=$(gh api "$@" 2>/dev/null) || return 1
  jq -sc '.' <<<"$out" 2>/dev/null
}

# The command that runs the full validation of the exact head on GitHub: the workflow file of the run that produced the
# required check, else the workflows of .github/workflows that declare workflow_dispatch.
forge_run_command() {
  local branch=${1:-<branch>} hint=${2:-} file="" names=""
  if [[ "$hint" =~ ^[A-Za-z0-9_./-]+$ ]]; then file=${hint##*/}; fi
  if [[ -n "$file" ]]; then
    echo "gh workflow run ${file} --ref ${branch}   (the full validation of this exact commit)"
    return 0
  fi
  names=$(grep -l '^[[:space:]]*workflow_dispatch' .github/workflows/*.yml .github/workflows/*.yaml 2>/dev/null | sed 's|.*/||' | paste -sd ' ' - || true)
  if [[ -n "$names" ]]; then
    echo "gh workflow run <workflow> --ref ${branch}   (one of: ${names}; it runs the full validation of this exact commit)"
  else
    echo "no workflow of .github/workflows declares workflow_dispatch: add it to the workflow that produces the required check, push, then run that workflow on ${branch}"
  fi
}

# forge_checks_gate <head-sha> [<ticket> <branch> [<pr-number> [<is-draft> [<base-branch>]]]]: the forge mode of
# pr_ready_gate. The required checks are those of the base branch (rulesets, then classic branch protection); a base that
# requires none is refused, because GitHub would merge a pull request with no verdict.
forge_checks_gate() {
  local head=$1 ticket=${2:-} branch=${3:-} pr=${4:-} draft=${5:-true} base=${6:-}
  local repo enc rules classic required runs wruns statuses verdicts expected=0 seen=0 kind ctx verdict detail hint="" where=""
  local need_run=false need_wait=false need_bind=false was_before_ready=false placed events ready_at="" me=""
  local -a failing=() ran=() unbound=()
  LOCAL_CI_SKIPPED=false
  placed=$PR_READY_RESOURCE
  [[ "$PR_READY_VIA" != runner ]] || placed="${PR_READY_RESOURCE}, a self-hosted runner"
  if [[ -n "$LOCAL_CI_SKIP_REASON" ]]; then
    echo -e "${ERR_YELLOW}⚠ Pull-request-ready gate skipped (placed on ${placed}): ${LOCAL_CI_SKIP_REASON}${ERR_NC}" >&2
    LOCAL_CI_SKIPPED=true
    return 0
  fi
  [[ "$draft" == false ]] || draft=true
  if [[ -z "$base" ]]; then
    echo -e "${ERR_RED}✗ Could not tell which branch the pull request targets, so the pull-request-ready gate cannot read its required checks.${ERR_NC}" >&2
    return 1
  fi
  repo=$(get_repo_owner_name)
  enc=$(jq -rn --arg b "$base" '$b | @uri')
  rules=$(forge_read_list "repos/${repo}/rules/branches/${enc}?per_page=100" --paginate --jq '.[] | select(.type == "required_status_checks") | (.parameters.required_status_checks // [])[] | {context, app: (if (.integration_id // -1) == -1 then null else .integration_id end)}') || rules=""
  classic=$(forge_read_list "repos/${repo}/branches/${enc}" --jq '(.protection.required_status_checks // {}) as $r | if (($r.checks // []) | length) > 0 then ($r.checks[] | {context, app: (if (.app_id // -1) == -1 then null else .app_id end)}) else (($r.contexts // [])[] | {context: ., app: null}) end') || classic=""
  if [[ -z "$rules" || -z "$classic" ]]; then
    echo -e "${ERR_RED}✗ Could not read the required checks of ${base}, so the pull-request-ready gate cannot be checked.${ERR_NC}" >&2
    return 1
  fi
  required=$(jq -nc --argjson a "$rules" --argjson b "$classic" '($a + $b) | map(select((.context | type) == "string" and (.context | length) > 0)) | unique_by([.context, .app])' 2>/dev/null) || required=""
  expected=$(jq -r 'length' <<<"$required" 2>/dev/null) || expected=0
  if [[ -z "$required" || "$expected" -eq 0 ]]; then
    echo -e "${ERR_RED}✗ The pull-request-ready check is placed on ${placed}, but ${base} requires no status check: GitHub would merge a pull request with no verdict.${ERR_NC}" >&2
    echo "  Placed on: ${placed} (ci.placement.prReady; sf ci placement shows it)." >&2
    echo "  Add a ruleset on ${base} that requires the check of your workflow, or place the check on this computer: sf ci policy set fixed local." >&2
    developer_hatch_line "Local CI guard"
    return 1
  fi
  runs=$(forge_read_list "repos/${repo}/commits/${head}/check-runs?per_page=100&filter=all" --paginate --jq '.check_runs[] | {name, status, conclusion, app: .app.id, suite: .check_suite.id, started_at}') || runs=""
  wruns=$(forge_read_list "repos/${repo}/actions/runs?head_sha=${head}&per_page=100" --paginate --jq '.workflow_runs[] | {suite: .check_suite_id, id, event, path, created_at}') || wruns=""
  statuses=$(gh api "repos/${repo}/commits/${head}/status?per_page=100" --jq '[.statuses[] | {context, state, creator: (.creator.login // ""), at: (.updated_at // .created_at // "")}]' 2>/dev/null) || statuses=""
  if [[ -z "$runs" || -z "$wruns" || -z "$statuses" ]]; then
    echo -e "${ERR_RED}✗ Could not read the checks GitHub reports for ${head:0:8}, so the pull-request-ready gate cannot be checked.${ERR_NC}" >&2
    return 1
  fi
  # A pull request that is ready counts the runs of the `pull_request` events created after it was taken out of draft: the runs from
  # before defer the validation. A pull request that was never a draft has no such event, and none of its runs is deferred.
  if [[ "$draft" == false && -n "$pr" ]]; then
    events=$(forge_read_list "repos/${repo}/issues/${pr}/events?per_page=100" --paginate --jq '.[] | select(.event == "ready_for_review") | {at: .created_at}') \
      && ready_at=$(jq -r '[.[]? | select(type == "object") | .at? | select(type == "string")] | max // ""' <<<"$events" 2>/dev/null) || {
      echo -e "${ERR_RED}✗ Could not read when pull request #${pr} was taken out of draft, so the pull-request-ready gate cannot be checked.${ERR_NC}" >&2
      return 1
    }
  fi
  # who posts the statuses the gate reads: a status of that account says nothing of what GitHub ran (only when a check is bound to no app)
  if jq -e 'any(.[]; .app == null)' <<<"$required" >/dev/null 2>&1; then
    me=$(gh api user --jq '.login' 2>/dev/null) || me=""
    me=$(printf '%s' "$me" | tr -d '[:space:]')
  fi
  verdicts=$(jq -nr --argjson draft "$draft" --arg readyAt "$ready_at" --arg me "$me" --slurpfile required <(printf '%s' "$required") --slurpfile runs <(printf '%s' "$runs") --slurpfile wruns <(printf '%s' "$wruns") --slurpfile statuses <(printf '%s' "$statuses") "$FORGE_VERDICT_JQ" 2>/dev/null) || verdicts=""
  while IFS=$'\t' read -r kind ctx verdict detail; do
    case "$kind" in
      V)
        seen=$((seen + 1))
        if [[ "$verdict" == green ]]; then
          ran+=("${ctx}: ${detail}")
        else
          failing+=("${ctx}: ${detail}")
          case "$verdict" in
            pending) need_wait=true ;;
            selfmade) need_bind=true ;;
            deferred) need_run=true; [[ "$draft" == true ]] || was_before_ready=true ;;
            *) need_run=true ;;
          esac
        fi
        ;;
      W) unbound+=("$ctx") ;;
      H) hint=$ctx ;;
    esac
  done <<<"$verdicts"
  if [[ "$seen" -ne "$expected" ]]; then
    echo -e "${ERR_RED}✗ Could not read the checks GitHub reports for ${head:0:8}, so the pull-request-ready gate cannot be checked.${ERR_NC}" >&2
    return 1
  fi
  if [[ ${#failing[@]} -gt 0 ]]; then
    [[ -n "$branch" ]] && where=" (${branch}"
    [[ -n "$where" && -n "$pr" ]] && where+=", PR #${pr}"
    [[ -n "$where" ]] && where+=")"
    echo -e "${ERR_RED}✗ The pull-request-ready check is not green on ${head:0:8}${where}:${ERR_NC}" >&2
    printf '    %s\n' "${failing[@]}" >&2
    echo "  Placed on: ${placed} (ci.placement.prReady; sf ci placement shows it)." >&2
    echo "  Required checks: ${expected} check(s) required by ${base} (rulesets and branch protection)." >&2
    [[ "$need_wait" != true ]] || echo "  Wait for the pending check(s) to finish, then retry." >&2
    [[ "$was_before_ready" != true ]] || echo "  A run that taking the pull request out of draft started counts once it is green: wait for it if it is on its way." >&2
    [[ "$need_bind" != true ]] || echo "  Bind the check to the app that runs it (the integration of its required status check in the ruleset of ${base}): only a check run of that app then counts, and no status can stand in for it." >&2
    [[ "$need_run" != true ]] || echo "  Run: $(forge_run_command "$branch" "$hint"), then retry." >&2
    developer_hatch_line "Local CI guard"
    return 1
  fi
  echo -e "${GREEN}✓ Pull-request-ready check green on ${head:0:8} (placed on ${placed}): ${expected} check(s) required by ${base}${NC}"
  echo "  where each ran, as GitHub reports it:"
  printf '    %s\n' "${ran[@]}"
  # a check no app is bound to is satisfied by a commit status here, which any token can post: green as GitHub merges it, but not as proof that GitHub ran it
  if [[ ${#unbound[@]} -gt 0 ]]; then
    printf '%s\n' "${unbound[@]}" | while IFS= read -r ctx; do
      echo -e "${ERR_YELLOW}⚠ ${ctx} is satisfied by a commit status, and no app is bound to it in the ruleset of ${base}: any token can post such a status, so it does not show that GitHub ran the check. Bind the check to the app that runs it (the integration of its required status check) to close that.${ERR_NC}" >&2
    done
  fi
}

# `--skip-local-ci "<reason>"`, `--head <branch>` (#1036), `--pr <number>` (#1125, ready-pr and
# draft-pr only), `--base <branch>` (#1434, create-pr only) and the remaining positional arguments,
# for create-pr, ready-pr and draft-pr. In key style, `--title <text>` as well (#1575, create-pr only): in number style the title
# is the issue's, and the option stays what it always was, an argument too many.
parse_local_ci_args() {
  PR_TITLE_OPTION=""
  PR_ARGS=()
  PR_HEAD_OPTION=""
  PR_NUMBER_OPTION=""
  PR_BASE_OPTION=""
  while [[ "$#" -gt 0 ]]; do
    if [[ "$1" == "--base" ]]; then
      [[ -n "${2:-}" && "${2:-}" != --* ]] || { echo "Error: --base requires the name of the branch the pull request targets" >&2; return 1; }
      [[ -z "$PR_BASE_OPTION" ]] || { echo "Error: --base can be given only once" >&2; return 1; }
      PR_BASE_OPTION=$2
      shift 2
    elif [[ "$1" == "--pr" ]]; then
      [[ "${2:-}" =~ ^[1-9][0-9]*$ ]] || { echo "Error: --pr requires the number of the ticket's open pull request" >&2; return 1; }
      [[ -z "$PR_NUMBER_OPTION" ]] || { echo "Error: --pr can be given only once" >&2; return 1; }
      PR_NUMBER_OPTION=$2
      shift 2
    elif [[ "$1" == "--skip-local-ci" ]]; then
      [[ -n "${2:-}" && "${2:-}" != --* ]] || { echo "Error: --skip-local-ci requires a reason" >&2; return 1; }
      LOCAL_CI_SKIP_REASON=$2
      shift 2
    elif [[ "$1" == "--head" ]]; then
      [[ -n "${2:-}" && "${2:-}" != --* ]] || { echo "Error: --head requires the name of the ticket branch pushed to origin" >&2; return 1; }
      [[ -z "$PR_HEAD_OPTION" ]] || { echo "Error: --head can be given only once" >&2; return 1; }
      PR_HEAD_OPTION=$2
      shift 2
    elif [[ "$1" == "--title" && "$TICKET_KEY_STYLE" == key ]]; then
      [[ "$COMMAND" == create-pr ]] || { echo "Error: --title applies to create-pr; the pull request of the ticket already has its title." >&2; return 1; }
      [[ -z "$PR_TITLE_OPTION" ]] || { echo "Error: --title can be given only once" >&2; return 1; }
      # A title is any text, one that starts with -- included; a control character, a newline among them, is a space
      PR_TITLE_OPTION=${2:-}
      PR_TITLE_OPTION=${PR_TITLE_OPTION//[[:cntrl:]]/ }
      [[ "$PR_TITLE_OPTION" == *[![:space:]]* ]] || { echo "Error: --title requires the title of the ticket" >&2; return 1; }
      shift 2
    else
      PR_ARGS+=("$1")
      shift
    fi
  done
}

cmd_create_pr() {
  parse_local_ci_args "$@" || return 1
  set -- ${PR_ARGS[@]+"${PR_ARGS[@]}"}
  if [[ "$#" -lt 1 || "$#" -gt 2 || ( "$#" -eq 2 && "$2" != "--draft" ) ]]; then
    echo "Usage: $0 create-pr <${TICKET_ARG:-ticket-number}>$([[ "$TICKET_KEY_STYLE" != key ]] || echo ' --title "<title>"') [--draft] [--head <branch>] [--base <branch>] [--skip-local-ci \"<reason>\"]" >&2
    return 1
  fi
  if [[ -n "$PR_NUMBER_OPTION" ]]; then
    echo "Error: --pr applies to ready-pr and draft-pr; create-pr opens the pull request of the ticket branch (--head <branch>)." >&2
    return 1
  fi
  local TICKET_NUMBER=$1
  local draft_args=() head_args=()
  [[ "${2:-}" == "--draft" ]] && draft_args=(--draft)
  # GitHub holds no issue for a key, so the title of the ticket is the caller's to give
  if [[ "$TICKET_KEY_STYLE" == key && -z "$PR_TITLE_OPTION" ]] && ticket_is_valid "$TICKET_NUMBER"; then
    echo "Error: create-pr needs the title of ${TICKET_REF}${TICKET_NUMBER}, which is not an issue of GitHub: give it with --title \"<title>\". No pull request was created." >&2
    exit 2
  fi
  pr_branch_context "$TICKET_NUMBER" true || return 1
  # The line a ticket belongs to, found by workflow-cli.sh (base-branch) and passed here (#1434): the pull request of a
  # delivery branch targets it. A release pull request always goes to the release branch, and a delivery one never does.
  if [[ -n "$PR_BASE_OPTION" && "$PR_CONTEXT_KIND" != release ]]; then
    if [[ "$PR_BASE_OPTION" == "$RELEASE_BRANCH" ]]; then
      echo "Error: --base ${PR_BASE_OPTION} is the release branch, which a delivery pull request never targets." >&2
      return 1
    fi
    PR_TARGET_BRANCH=$PR_BASE_OPTION
  fi
  # A checkout on a host-owned branch (`worktree-agent-<id>`) has nothing of that name to push
  # or to open the pull request from: the ticket branch is already on origin at HEAD (#1036)
  [[ "$PR_HEAD_REMOTE" == true ]] && head_args=(--head "$CURRENT_BRANCH")
  if [[ "$TICKET_KEY_STYLE" == key ]]; then
    ISSUE_TITLE=$PR_TITLE_OPTION
  else
    ISSUE_TITLE=$(gh issue view "$TICKET_NUMBER" --json title --jq ".title" 2>/dev/null) || return 1
  fi
  [[ -n "$ISSUE_TITLE" ]] || { echo "Error: Could not find issue ${TICKET_REF}${TICKET_NUMBER}" >&2; return 1; }

  # The push is read, and then confirmed.
  #
  # `set -e` did abort here, but silently: the last line the operator saw was the pre-push
  # hook's "All pre-push checks passed. Proceeding with push...", which is printed BEFORE
  # the push and never corrected by it. Three times in one day that read as success while
  # no PR existed (#603) — twice after a four-minute hook run.
  PUSH_STATUS=0
  if [[ "$PR_HEAD_REMOTE" == true ]]; then
    : # Nothing to push: origin already holds the ticket branch at HEAD, which is what was resolved
  else
    git push -u origin "$CURRENT_BRANCH" || PUSH_STATUS=$?
  fi
  if [ "$PUSH_STATUS" -ne 0 ]; then
    echo -e "${ERR_RED}✗ The push failed (exit ${PUSH_STATUS}), so no pull request was created.${ERR_NC}" >&2
    echo -e "  Your commits are still here — nothing was lost. Re-run this command once the push works." >&2
    exit 1
  fi

  # Exit 0 is the push's own report; this is the branch's. The whole point of this ticket
  # is that a step which says it succeeded is not the same as one that did.
  REMOTE_HEAD=$(git ls-remote --heads origin "$CURRENT_BRANCH" 2>/dev/null | cut -f1)
  LOCAL_HEAD=$(git rev-parse HEAD 2>/dev/null)
  if [ "$REMOTE_HEAD" != "$LOCAL_HEAD" ]; then
    echo -e "${ERR_RED}✗ The push reported success, but origin/${CURRENT_BRANCH} does not carry your commits.${ERR_NC}" >&2
    echo -e "  remote: ${REMOTE_HEAD:-<branch absent>}" >&2
    echo -e "  local:  ${LOCAL_HEAD}" >&2
    echo -e "  No pull request was created. Re-run this command once the branch is on the remote." >&2
    exit 1
  fi

  read_branch_pr || return 1
  if [[ $(echo "$BRANCH_PRS" | jq length) -eq 1 ]]; then
    verify_pr_head || return 1
    echo "✓ Pull request already exists; its draft state was preserved."
    echo "$BRANCH_PRS" | jq -r '.[0].url'
    return 0
  fi

  # A PR opened for review needs the verdict of the check the placement names; a draft waits for it. There is no pull
  # request yet, so a run that a draft defers does not count (#1417)
  if [[ ${#draft_args[@]} -eq 0 ]]; then
    pr_ready_gate "$LOCAL_HEAD" "$TICKET_NUMBER" "$CURRENT_BRANCH" "" true "$PR_TARGET_BRANCH" || { echo "  No pull request was created." >&2; return 1; }
  fi

  local PR_CREATE_STATUS=0 PR_OUTPUT PR_URL PR_BODY
  PR_BODY="Resolves ${TICKET_REF}${TICKET_NUMBER}"
  [[ "$PR_CONTEXT_KIND" == release ]] && PR_BODY="Closes ${TICKET_REF}${TICKET_NUMBER}"
  [[ "$LOCAL_CI_SKIPPED" == true ]] && PR_BODY+=$'\n\n'"Local CI gate skipped: ${LOCAL_CI_SKIP_REASON}"
  PR_OUTPUT=$(gh pr create --title "[${TICKET_REF}${TICKET_NUMBER}] $ISSUE_TITLE" \
    --body "$PR_BODY" --base "$PR_TARGET_BRANCH" ${head_args[@]+"${head_args[@]}"} "${draft_args[@]}" 2>&1) || PR_CREATE_STATUS=$?
  PR_URL=$(echo "$PR_OUTPUT" | grep -oE 'https://[^[:space:]]+/pull/[0-9]+' | head -n 1 || true)
  if [[ "$PR_CREATE_STATUS" -eq 0 && -n "$PR_URL" ]]; then
    echo -e "${GREEN}✓ Pull request created${NC}"
    echo "$PR_URL"
  else
    echo -e "${RED}Error creating PR (gh exit ${PR_CREATE_STATUS}):${NC}"
    echo "$PR_OUTPUT"
    return 1
  fi
}

# The ticket's one open pull request and its verified head commit, for ready-pr, draft-pr and
# local-ci-gate (#1125): from the ticket branch itself, or from any other checkout through the
# pull request found on GitHub. Sets CURRENT_BRANCH, BRANCH_PRS and PR_HEAD_COMMIT.
resolve_ticket_pr_with_head() {
  pr_branch_context "$1" true origin || return 1
  read_branch_pr || return 1
  [[ $(echo "$BRANCH_PRS" | jq length) -eq 1 ]] || { echo "Error: no open PR for ticket ${TICKET_REF}$1 on ${CURRENT_BRANCH}." >&2; return 1; }
  if [[ "$PR_ORIGIN_RESOLVED" == true ]]; then
    verify_pr_head_on_origin || return 1
  else
    verify_pr_head || return 1
  fi
}

# local-ci-gate <ticket> [--head <branch> | --pr <number>] [--skip-local-ci "<reason>"] (#1104):
# the local CI gate of ready-pr, run on its own. It reads the head commit of the ticket's open pull
# request the way ready-pr does, from the ticket worktree or from the primary checkout, and changes
# no pull request state. `update-status <ticket> "Human testing"` calls it. Exit 0 when the required
# statuses are green on that head, or the gate was skipped with a recorded reason; 1 when it refuses.
cmd_local_ci_gate() {
  parse_local_ci_args "$@" || return 1
  set -- ${PR_ARGS[@]+"${PR_ARGS[@]}"}
  if [[ "$#" -ne 1 ]]; then
    echo "Usage: $0 local-ci-gate <${TICKET_ARG:-ticket-number}> [--head <branch> | --pr <number>] [--skip-local-ci \"<reason>\"]" >&2
    return 1
  fi
  if [[ -n "$PR_NUMBER_OPTION" && -n "$PR_HEAD_OPTION" ]]; then
    echo "Error: name the pull request with --pr <number> or its branch with --head <branch>, not both." >&2
    return 1
  fi
  if [[ -n "$PR_BASE_OPTION" ]]; then
    echo "Error: --base applies to create-pr; the pull request of the ticket already has its base." >&2
    return 1
  fi
  resolve_ticket_pr_with_head "$1" || return 1
  local pr_number is_draft base_branch
  pr_number=$(echo "$BRANCH_PRS" | jq -r '.[0].number')
  is_draft=$(echo "$BRANCH_PRS" | jq -r '.[0].isDraft')
  base_branch=$(echo "$BRANCH_PRS" | jq -r '.[0].baseRefName // ""')
  pr_ready_gate "$PR_HEAD_COMMIT" "$1" "$CURRENT_BRANCH" "$pr_number" "$is_draft" "$base_branch" || { echo "  Pull request #${pr_number} has not passed the $(pr_ready_gate_name)." >&2; return 1; }
  if [[ "$LOCAL_CI_SKIPPED" == true ]]; then
    gh pr comment "$pr_number" --body "Local CI gate skipped: ${LOCAL_CI_SKIP_REASON}" >/dev/null || {
      echo -e "${ERR_YELLOW}⚠ The skip could not be recorded on pull request #${pr_number}; add the comment by hand.${ERR_NC}" >&2
    }
  fi
}

cmd_set_pr_draft() {
  local desired_draft=$1 action=$2
  shift 2
  parse_local_ci_args "$@" || return 1
  set -- ${PR_ARGS[@]+"${PR_ARGS[@]}"}
  if [[ "$#" -ne 1 ]]; then
    echo "Usage: $0 ${action}-pr <${TICKET_ARG:-ticket-number}> [--head <branch> | --pr <number>]$([[ "$action" == ready ]] && echo ' [--skip-local-ci "<reason>"]')" >&2
    return 1
  fi
  if [[ -n "$PR_NUMBER_OPTION" && -n "$PR_HEAD_OPTION" ]]; then
    echo "Error: name the pull request with --pr <number> or its branch with --head <branch>, not both." >&2
    return 1
  fi
  if [[ -n "$PR_BASE_OPTION" ]]; then
    echo "Error: --base applies to create-pr; the pull request of the ticket already has its base." >&2
    return 1
  fi
  resolve_ticket_pr_with_head "$1" || return 1
  local pr_number state_args=() is_draft base_branch
  pr_number=$(echo "$BRANCH_PRS" | jq -r '.[0].number')
  # Marking ready asks for review: the verdict of the check the placement names must be on the head first (#918, #1417)
  if [[ "$desired_draft" == false ]]; then
    is_draft=$(echo "$BRANCH_PRS" | jq -r '.[0].isDraft')
    base_branch=$(echo "$BRANCH_PRS" | jq -r '.[0].baseRefName // ""')
    pr_ready_gate "$PR_HEAD_COMMIT" "$1" "$CURRENT_BRANCH" "$pr_number" "$is_draft" "$base_branch" || { echo "  Pull request #${pr_number} stays a draft." >&2; return 1; }
    [[ "$LOCAL_CI_SKIPPED" == true ]] && gh pr comment "$pr_number" --body "Local CI gate skipped: ${LOCAL_CI_SKIP_REASON}" >/dev/null
  fi
  [[ "$desired_draft" == true ]] && state_args=(--undo)
  if [[ $(echo "$BRANCH_PRS" | jq -r '.[0].isDraft') != "$desired_draft" ]]; then
    gh pr ready "$pr_number" "${state_args[@]}" || { echo "Error: changing PR draft state failed." >&2; return 1; }
    read_branch_pr || return 1
    if ! echo "$BRANCH_PRS" | jq -e --argjson n "$pr_number" --argjson draft "$desired_draft" 'length == 1 and .[0].number == $n and .[0].isDraft == $draft' >/dev/null; then
      echo "Error: PR draft state could not be confirmed. Retry after checking GitHub." >&2
      return 1
    fi
    if [[ "$PR_ORIGIN_RESOLVED" == true ]]; then
      verify_pr_head_on_origin || return 1
    else
      verify_pr_head || return 1
    fi
  fi
  if [[ "$desired_draft" == true ]]; then
    echo "✓ Pull request #${pr_number} is a draft for Human Testing."
  else
    echo "✓ Pull request #${pr_number} is ready for review."
  fi
  echo "$BRANCH_PRS" | jq -r '.[0].url'
}

cmd_ready_pr() { cmd_set_pr_draft false ready "$@"; }
cmd_draft_pr() { cmd_set_pr_draft true draft "$@"; }

# ───────────────────────────────────────────────────────────────────────────
# Router
# ───────────────────────────────────────────────────────────────────────────

case "$COMMAND" in
  create-pr | ready-pr | local-ci-gate) refuse_in_delegated_worktree "$COMMAND" "$@" ;;
esac

# Called on its own, through a shim or through workflow-cli.sh, the script points gh at no host that is not GitHub (#1513): the
# GH_REPO above was read from the origin URL, and when that URL names a host, the same URL decides here, with the words of
# workflow-cli.sh. An origin that names no host (a path, a file URL) sets no GH_REPO and leaves gh to resolve the repository as it
# always did; workflow-cli.sh, which routes here, is the one that asks that the code be on GitHub.
case "$COMMAND" in
  create-pr | ready-pr | draft-pr | local-ci-gate)
    load_config
    if sf_remote_parts "$(sf_origin_url)" && ! code_host_is_github; then
      refuse_not_github "$COMMAND"
      exit 2
    fi
    load_ticket_key "$COMMAND"
    ;;
esac

print_usage() {
  echo "Usage: $0 <command> [args...]"
  echo ""
  echo "The pull request commands of a ticket. They read git, gh and .saasfoundry.json, and never the board: they work the same"
  echo "whatever tool holds the tickets, as long as the code is on GitHub (an \`origin\` on github.com)."
  echo ""
  echo "Available commands:"
  echo "  help | --help | -h                       Print this usage"
  echo "  create-pr <ticket> [--draft] [--head <branch>] [--base <branch>]"
  echo "                                           Open PR for the ticket branch (current branch, else the ticket branch pushed at HEAD)"
  echo "                                           --head names the ticket branch pushed to origin when the checkout is on another"
  echo "                                           branch (a worktree agent's host branch); origin must hold it at the local HEAD"
  echo "                                           --base is the line the PR targets (workflow-cli.sh create-pr passes it); a release PR ignores it"
  echo "  ready-pr <ticket> [--head <branch> | --pr <number>]"
  echo "                                           Mark the ticket PR ready for review"
  echo "  draft-pr <ticket> [--head <branch> | --pr <number>]"
  echo "                                           Return the ticket PR to draft"
  echo "                                           Off the ticket branch (the primary checkout), the ticket's one open PR is found"
  echo "                                           on GitHub from the branch naming; its head must be origin's commit for that branch"
  echo "  local-ci-gate <ticket> [--head <branch> | --pr <number>] [--skip-local-ci \"<reason>\"]"
  echo "                                           Check the required local CI statuses on the ticket PR head (changes nothing)"
}

case "$COMMAND" in
  help | --help | -h) print_usage ;;
  create-pr)          cmd_create_pr "$@" ;;
  ready-pr)           cmd_ready_pr "$@" ;;
  draft-pr)           cmd_draft_pr "$@" ;;
  local-ci-gate)      cmd_local_ci_gate "$@" ;;
  "")
    echo -e "${RED}Error: No command specified${NC}"
    echo ""
    print_usage
    exit 1
    ;;
  *)
    echo -e "${RED}Error: Unknown command '${COMMAND}'${NC}"
    echo "Available: help, create-pr, ready-pr, draft-pr, local-ci-gate"
    exit 1
    ;;
esac
