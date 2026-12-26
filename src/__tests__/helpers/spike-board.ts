import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/**
 * The board of the specs on spikes (#1530, #1531): a `gh` that keeps the tickets, their comments and their board status in the files `issue-<n>.json`,
 * `status-<n>` and `type-<n>` of the project folder, one level above its own. A variable FAKE_FAIL names the one call that fails.
 */
export const SPIKE_GH = `#!/bin/bash
here=$(cd "$(dirname "$0")/.." && pwd)
all="$*"
printf '%s\\n' "$all" >> "$here/gh-calls.log"
[ -z "$FAKE_FAIL" ] || case "$all" in $FAKE_FAIL) echo "HTTP 502" >&2; exit 1 ;; esac
edit() { jq -c "$2" "\${@:3}" "$here/issue-$1.json" > "$here/tmp" && mv "$here/tmp" "$here/issue-$1.json"; }
case "$1 $2" in
  "repo view") echo "FakeOrg/FakeRepo" ;;
  "project view") echo '{"id":"PVT_FAKE"}' ;;
  "project field-list") echo '{"fields":[{"id":"F","name":"Status","options":[{"id":"Backlog","name":"Backlog"},{"id":"In progress","name":"In progress"},{"id":"Done","name":"Done"}]}]}' ;;
  "project item-add") echo "PVTI_\${all##*/}" | cut -d' ' -f1 ;;
  "project item-edit") item=\${4#PVTI_}; printf '%s' "\${10}" > "$here/status-$item"; echo '{}' ;;
  "issue create")
    n=45; while [ -f "$here/issue-$n.json" ]; do n=$((n + 1)); done
    shift 2; title="" body="" labels='[]'
    while [ $# -gt 0 ]; do
      case "$1" in --title) title=$2 ;; --body) body=$2 ;; --body-file) body=$(cat "$2") ;; --label) labels=$(jq -c --arg l "$2" '. + [{name: $l}]' <<<"$labels") ;; esac
      shift 2
    done
    jq -nc --argjson n $n --arg t "$title" --arg b "$body" --argjson l "$labels" '{number: $n, title: $t, body: $b, state: "OPEN", stateReason: "", url: "u", labels: $l, comments: []}' > "$here/issue-$n.json"
    [ -z "$FAKE_TWIN" ] || jq -c '.number += 1' "$here/issue-$n.json" > "$here/issue-$((n + 1)).json"
    [ -z "$FAKE_DIES_AFTER_CREATE" ] || exit 1
    echo "https://github.com/FakeOrg/FakeRepo/issues/$n" ;;
  "issue view")
    [ -f "$here/issue-$3.json" ] || exit 1
    case "$all" in *"--jq .id"*) echo "I_$3" ;; *"--jq .state"*) jq -r .state "$here/issue-$3.json" ;; *"--jq .url"*) echo "https://github.com/FakeOrg/FakeRepo/issues/$3" ;; *) cat "$here/issue-$3.json" ;; esac ;;
  "issue comment")
    if [ "$4" = --body-file ]; then cat "$5" > "$here/note"; else printf '%s' "$5" > "$here/note"; fi
    edit "$3" '.comments += [{body: $b, authorAssociation: "OWNER"}]' --rawfile b "$here/note" ;;
  "issue close")
    # As GitHub: a closed issue keeps the reason it was closed with
    [ "$(jq -r .state "$here/issue-$3.json")" = CLOSED ] || edit "$3" '.state = "CLOSED" | .stateReason = ($r | ascii_upcase | gsub(" "; "_"))' --arg r "$5" ;;
  "issue reopen") edit "$3" '.state = "OPEN" | .stateReason = "REOPENED"' ;;
  "issue edit") [ "$4" != --add-label ] || edit "$3" '.labels += [{name: $l}]' --arg l "$5" ;;
  "pr list") if [ -f "$here/prs.json" ]; then cat "$here/prs.json"; exit 0; fi; case "$all" in *"--state \${FAKE_PR_STATE:-none}"*) echo '[{"number":7,"title":"t","headRefName":"feature/12-offline","headRefOid":"0","headRepository":{"name":"FakeRepo"},"headRepositoryOwner":{"login":"FakeOrg"},"isCrossRepository":false,"baseRefName":"develop","body":"Resolves #12","mergedAt":"2026-01-01T00:00:00Z","mergeCommit":{"oid":"0"},"closingIssuesReferences":[]}]' ;; *) echo '[]' ;; esac ;;
  "api graphql")
    n=$(grep -oE '(n|number)=[0-9]+' <<<"$all" | head -n 1 | cut -d= -f2)
    case "$all" in
      *"issueTypes(first"*) echo '{"data":{"organization":{"issueTypes":{"nodes":[{"id":"IT_sf-spike","name":"sf-spike"},{"id":"IT_sf-task","name":"sf-task"},{"id":"IT_sf-issue","name":"sf-issue"}]}}}}' ;;
      *updateIssueIssueType*)
        n=$(grep -oE 'iid=I_[0-9]+' <<<"$all" | cut -d_ -f2); type=$(grep -oE 'tid=IT_[a-z-]+' <<<"$all" | cut -d_ -f2)
        printf '%s' "$type" > "$here/type-$n"
        printf '{"data":{"updateIssueIssueType":{"issue":{"number":%s,"issueType":{"name":"%s"}}}}}' "$n" "$type" ;;
      *"issueType{name}"*)
        type=$(cat "$here/type-$n" 2>/dev/null)
        [ "$n" != 12 ] || type=\${FAKE_TYPE:-\${type:-sf-spike}}
        jq -nc --arg t "$type" '{data: {repository: {issue: {issueType: (if $t == "" then null else {name: $t} end)}}}}' ;;
      *) status=$(cat "$here/status-$n" 2>/dev/null)
         jq -c --arg n "$n" --arg s "$status" '{data: {repository: {issue: {title, state, projectItems: {nodes: (if $s == "" then [] else [{id: "PVTI_\\($n)", project: {number: 42}, fieldValueByName: {name: $s}}] end)}}}}}' "$here/issue-$n.json" ;;
    esac ;;
  *)
    case "$all" in
      *"/issues/12/sub_issues"*) echo "\${FAKE_CHILDREN:-[[]]}" ;;
      *"/issues/50/sub_issues"*) echo '[[{"number":12}]]' ;;
      *"/sub_issues"*) echo '[[]]' ;;
      *"/issues/12/parent"*) [ -f "$here/issue-50.json" ] || exit 1; echo '{"number":50}' ;;
      *"/milestones"*) printf '{"title":"v2.0","state":"open","id":"1","dueOn":null}\\n{"title":"v1.0","state":"closed","id":"2","dueOn":null}\\n' ;;
      *"/issues?state=all"*) [ -z "$FAKE_LIST_EMPTY" ] || exit 0
        for file in "$here"/issue-*.json; do
          n=\${file##*issue-}; n=\${n%.json}; type=$(cat "$here/type-$n" 2>/dev/null)
          [ "$n" != 12 ] || type=\${FAKE_TYPE:-sf-spike}
          jq -c --arg t "$type" '{number, title, body, state, author_association: "OWNER", user: {login: "dev"}, type: (if $t == "" then null else {name: $t} end)}' "$file"
        done | jq -cs . ;;
      *) echo '{}' ;;
    esac ;;
esac
`

/** The real GitHub adapter behind a board that takes keys and answers with keys: PROJ-12, never #12. */
const KEY_STYLE_ADAPTER = `#!/bin/bash
args=()
for a in "$@"; do [[ ! "$a" =~ ^PROJ-[0-9]+$ ]] || a=\${a#PROJ-}; args+=("$a"); done
err=$(mktemp)
out=$("$(dirname "$0")/../sf-tool-github-projects/github-projects-cli.sh" "\${args[@]}" 2>"$err")
status=$?
case "$1" in
  create-ticket) sed -E 's/#([0-9]+)/PROJ-\\1/g; s/"ticket": ?"([0-9]+)"/"ticket":"PROJ-\\1"/' <<<"$out" ;;
  get-ticket | find-tickets | get-parent | list-incomplete-children | list-children) jq -c 'walk(if type == "object" and has("number") then .number |= "PROJ-\\(.)" else . end)' <<<"$out" ;;
  *) [ -z "$out" ] || sed -E 's/#([0-9]+)/PROJ-\\1/g' <<<"$out" ;;
esac
sed -E 's/#([0-9]+)/PROJ-\\1/g' "$err" >&2
rm -f "$err"
exit $status
`

/**
 * A board that gives texts back written another way, as one that keeps them in a format of its own does (#1579): `* one` comes back as `- one` and
 * `[address](address)` as the address, in a comment as in a description; quoted, `+ one` too comes back as `- one`. It declares `normal-text`, which
 * says so without a call. To put in front of a real adapter (`$real`). FAKE_NORMAL is an exit code of `normal-text`, FAKE_MAX the bytes of the
 * longest text it takes; each call to `normal-text`, `comment` and `close-ticket` is logged in `text-calls.log`, with the marker it received.
 */
export const CHANGES_TEXTS = `
held='def held: split("\\n") | map((if startswith("> * ") or startswith("> + ") then "> - " + .[4:] elif startswith("* ") then "- " + .[2:] else . end)
  | gsub("\\\\[(?<a>https?://[^\\\\]]+)\\\\]\\\\((?<b>https?://[^)]+)\\\\)"; if .a == .b then .a else "[\\(.a)](\\(.b))" end)) | join("\\n");'
case "$1" in normal-text | comment | close-ticket) echo "$1 routed=$SF_WORKFLOW_ROUTED" >> text-calls.log ;; esac
case "$1" in
  capabilities) "$real" "$@" | jq -c '.optional.text = ["normal-text"]'; exit ;;
  normal-text)
    [ -z "$FAKE_NORMAL" ] || { echo "Error: the text was not converted" >&2; exit "$FAKE_NORMAL"; }
    [ "$(wc -c < "$2")" -le "\${FAKE_MAX:-1000000}" ] || { echo "Error: the text is too long" >&2; exit 2; }
    jq -nj --rawfile text "$2" "$held"' $text | held'; exit ;;
  get-ticket | find-tickets)
    out=$("$real" "$@") || exit
    jq -c "$held"' (.. | objects | select((.body? | type) == "string") | .body) |= held' <<<"$out"; exit ;;
esac
`

/** Installs the key-style adapter in `dir` as the adapter of the tool `jira`. */
export function installKeyStyleAdapter(dir: string): void {
  const skill = path.join(dir, '.claude/skills/sf-tool-jira')
  mkdirSync(skill, { recursive: true })
  writeFileSync(path.join(skill, 'jira-cli.sh'), KEY_STYLE_ADAPTER)
  chmodSync(path.join(skill, 'jira-cli.sh'), 0o755)
}
