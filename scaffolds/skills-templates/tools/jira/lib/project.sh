# What a Jira project holds (FR-BRD-003, #1577): its issue types and their workflows. Sourced by jira-cli.sh after lib/mapping.sh.
#
#   jira_fact <filter> <method> <path> [json]   one read, cut to the fields the filter names; sets JIRA_FACT to {status} or {status, data}
#   jira_read_project <key>                     sets JIRA_PROJECT_FACT and JIRA_PROJECT_ID
#   jira_read_workflows <ids>                   sets JIRA_WORKFLOWS_FACT, for a JSON array of issue type ids
#   jira_describe                               `describe`: the types and workflows of the project, as JSON
#
# Everything here only reads. The one POST, `workflows/preview`, writes nothing: it gives each type its statuses, its transitions and its start status.
# An answer holds names, emails and hosts: only its cut is kept, and an answer that is not the promised shape gives no data, so it is never a pass.
# A status name comes from `rawName`, which Jira does not translate. A type has a translated name only. Both are shown and never compared, and one that looks
# like a site, an email or a token is left out. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

JIRA_FACT_JQ="$JIRA_NAME_JQ"'
  def shape($expected): if type == $expected then . else error("shape") end;
  def id: if is_id then . else error("shape") end;'

# The feature of a team-managed project behind Releases. Seen on a real site, not documented by Atlassian.
JIRA_RELEASES_FEATURE=jsw.agility.releases

# What every filter may use beside the above, for a command that sets it: `include "adf";` in lib/text.sh. jq wants it first.
JIRA_FACT_INCLUDE=''

jira_fact() {
  local filter="$1" data=''
  shift
  # Never in a subshell: a refusal of jira_request has to end the script
  jira_request "$@"
  if [[ "$JIRA_STATUS" == 2?? ]]; then
    data="$(printf '%s' "$JIRA_BODY" | jq -c -L "$JIRA_LIB_DIR" --arg project "$JIRA_PROJECT_ID" "$JIRA_FACT_INCLUDE $JIRA_FACT_JQ $filter" 2>/dev/null)" || data=''
    [[ "$data" != *$'\n'* ]] || data=''
  fi
  JIRA_BODY=''
  JIRA_FACT="{\"status\":$JIRA_STATUS}"
  [[ -z "$data" ]] || JIRA_FACT="{\"status\":$JIRA_STATUS,\"data\":$data}"
}

jira_read_project() {
  JIRA_PROJECT_ID=''
  # shellcheck disable=SC2016
  jira_fact '
    {
      id: (.id | id),
      kind: (if .style == "next-gen" then "team-managed" elif .style == "classic" then "company-managed" else error("shape") end),
      # Absent on a live project. Anything else than a boolean cannot be judged
      archived: (if has("archived") then .archived | shape("boolean") else false end),
      types: [.issueTypes | shape("array")[] | {id: (.id | id), level: (.hierarchyLevel | shape("number")), translatedName: (.name | if is_shown then . else null end)}],
      openVersions: ([.versions | shape("array")[] | select(.archived != true)] | length)
    }' GET "/rest/api/3/project/$1"
  JIRA_PROJECT_FACT="$JIRA_FACT"
  JIRA_PROJECT_ID="$(printf '%s' "$JIRA_PROJECT_FACT" | jq -r '.data.id // empty')"
}

# A status reference only joins the parts of one answer, so it is turned into an id here. A transition with a rule is one Jira may refuse.
# shellcheck disable=SC2016
JIRA_WORKFLOWS_JQ='
  def rules: (.validators // [] | length > 0) or .transitionScreen != null
    or ([.conditions | .. | objects | .conditions | arrays | .[]] | length > 0);
  (.statuses | shape("array") | map({key: (.statusReference | shape("string")), value: (.id | id)}) | from_entries) as $ids
  | def status_id: $ids[shape("string")] // error("shape");
  {
    statuses: [.statuses[] | {id, name: (.rawName | if is_shown then . else null end),
      category: (.statusCategory | if IN("TODO", "IN_PROGRESS", "DONE") then . else error("shape") end)}],
    workflows: [.workflows | shape("array")[] | {
      typeIds: [.queryContext | shape("array")[] | select((.project | tostring) == $project) | .issueTypes | shape("array")[] | id],
      statuses: [.statuses | shape("array")[] | .statusReference | status_id],
      # A transition that loops on a status has no target: it is no move between two of them
      transitions: [.transitions | shape("array")[] | select(.toStatusReference != null) | {
        type: (.type | if IN("INITIAL", "GLOBAL", "DIRECTED") then . else error("shape") end),
        to: (.toStatusReference | status_id),
        from: [.links // [] | .[] | .fromStatusReference | select(. != null) | status_id],
        rules: rules
      }]
    }]
  }'

# The types of one workflow can come in two answers: the same workflow is listed once. One of another project, or of no type asked for, is left out.
# shellcheck disable=SC2016
JIRA_MERGED_JQ='
  def merged: reduce (.[] | select(.typeIds | length > 0)) as $one ([]; (map(del(.typeIds)) | index([$one | del(.typeIds)])) as $at
    | if $at then .[$at].typeIds |= (. + $one.typeIds | unique) else . + [$one | .typeIds |= unique] end);'

jira_read_workflows() {
  local ids="$1" body status=200 all='{"statuses":[],"workflows":[]}'
  # 25 types at most in a call
  while IFS= read -r body; do
    [[ -n "$body" ]] || continue
    jira_fact "$JIRA_WORKFLOWS_JQ" POST /rest/api/3/workflows/preview "$body"
    all="$(printf '%s\n%s' "$all" "$JIRA_FACT" | jq -sc "$JIRA_MERGED_JQ"'.[0] as $all | .[1].data | if . == null then empty else {statuses: ($all.statuses + .statuses | unique_by(.id)), workflows: ($all.workflows + .workflows | merged)} end')"
    status="$JIRA_STATUS"
    [[ -n "$all" ]] || break
  done < <(printf '%s' "$ids" | jq -c --arg project "$JIRA_PROJECT_ID" '. as $ids | range(0; length; 25) as $from | {projectId: $project, issueTypeIds: $ids[$from:$from + 25]}')
  JIRA_WORKFLOWS_FACT="{\"status\":$status,\"data\":${all:-null}}"

  JIRA_ACCESS_FACT=null
  if [[ -z "$all" ]]; then
    # Which of the two permissions the account has tells a missing permission from a missing scope: the status code does not
    jira_fact '.permissions | shape("object") | {access: (.ADMINISTER_PROJECTS.havePermission == true or .VIEW_READONLY_WORKFLOW.havePermission == true)}' \
      GET "/rest/api/3/mypermissions?projectId=$JIRA_PROJECT_ID&permissions=ADMINISTER_PROJECTS,VIEW_READONLY_WORKFLOW"
    JIRA_ACCESS_FACT="$JIRA_FACT"
  fi
}

# finding: what is wrong and what to do. `verify` lists findings under its checks, `describe` prints the one that stops it.
# shellcheck disable=SC2016
JIRA_FINDINGS_JQ="$JIRA_NAME_JQ"'
  def finding($level; $reason; $detail; $remediation): {level: $level, reason: $reason, detail: $detail, remediation: $remediation};
  # An answer that cannot be used: $what is what was read, $scopes what a scoped token needs for it
  def unreadable($level; $fact; $token; $what; $scopes):
    finding($level; "unreadable";
      $what + " could not be read (HTTP " + ($fact.status | tostring) + (if $fact.status < 300 then ", an answer of another shape)" else ")" end);
      if ($fact.status == 401 or $fact.status == 403) and $token == "scoped" then "The token may lack a scope: create one that also has " + $scopes + "."
      elif $fact.status == 401 or $fact.status == 403 then "Check that the account of the token may read it."
      elif $fact.status == 404 then "Check that the account of the token can see it in Jira."
      else "Run the command again. If it says the same, update SaaSFoundry with `sf update`." end);
  def project_unreadable($fact; $token; $key):
    if $fact.status == 403 or $fact.status == 404
    then finding("fail"; "unreadable"; "project " + $key + " could not be read (HTTP " + ($fact.status | tostring) + ")";
      "Project " + $key + " does not exist, is archived, or this account cannot see it: check workflow.ticketKey.projectKey, and give the account of the token the Browse projects permission.")
    else unreadable("fail"; $fact; $token; "project " + $key; "`read:jira-work`") end;
  def workflows_unreadable($fact; $access; $token):
    if $fact.status >= 300 and $access.data.access == false
    then finding("fail"; "unreadable"; "the workflows could not be read (HTTP " + ($fact.status | tostring) + ")";
      "Ask a project administrator for the View (read-only) workflow permission, or have an administrator run the command.")
    else unreadable("fail"; $fact; $token; "the workflows"; "`read:workflow:jira`") end;'

# The key the manifest declares, in key style and well formed, or nothing.
jira_declared_key() {
  # shellcheck disable=SC2016
  jq -r "$JIRA_NAME_JQ"'.workflow? | objects | .ticketKey | objects | select(.style == "key") | .projectKey | strings | select(is_shown and test("\\A[A-Z][A-Z0-9_]+\\z"))' "$JIRA_MANIFEST" 2>/dev/null
}

# --manifest <file>: another manifest than the one of the project, a candidate `sf workflow use` has not written yet.
jira_use_manifest() {
  JIRA_MANIFEST="$1"
  [[ "$JIRA_MANIFEST" != -* ]] || JIRA_MANIFEST="./$JIRA_MANIFEST"
}

jira_manifest_readable() {
  [[ -f "$JIRA_MANIFEST" ]] || jira_die "no manifest to read: run this from the project root, where .saasfoundry.json is"
  jq -se 'length == 1 and (.[0] | type == "object")' "$JIRA_MANIFEST" >/dev/null 2>&1 || jira_die "the manifest is not a JSON object that can be read"
}

# Prints the first finding on stderr and returns 2.
jira_refuse() {
  jq -r "$JIRA_FINDINGS_JQ $1"' | "✗ \(.detail).\n  \(.remediation)"' >&2
  return 2
}

jira_describe() {
  local key facts
  jira_manifest_readable
  key="$(jira_declared_key)"
  if [[ -z "$key" ]]; then
    printf '✗ workflow.ticketKey holds no Jira project key.\n  Run `sf workflow set-ticket-key <KEY>`.\n' >&2
    return 2
  fi
  jira_resolve_credentials
  jira_call GET /rest/api/3/myself
  jira_read_project "$key"
  if [[ -z "$JIRA_PROJECT_ID" ]]; then
    printf '%s' "{\"fact\":$JIRA_PROJECT_FACT,\"token\":\"$_jira_kind\",\"key\":\"$key\"}" | jira_refuse 'project_unreadable(.fact; .token; .key)'
    return 2
  fi
  jira_read_workflows "$(printf '%s' "$JIRA_PROJECT_FACT" | jq -c '[.data.types[].id]')"
  facts="{\"project\":$JIRA_PROJECT_FACT,\"workflows\":$JIRA_WORKFLOWS_FACT,\"access\":$JIRA_ACCESS_FACT,\"token\":\"$_jira_kind\",\"key\":\"$key\"}"
  # shellcheck disable=SC2016
  if printf '%s' "$facts" | jq -e '.workflows.data == null' >/dev/null; then
    printf '%s' "$facts" | jira_refuse 'workflows_unreadable(.workflows; .access; .token)'
    return 2
  fi
  # shellcheck disable=SC2016
  if printf '%s' "$facts" | jq -e '[.workflows.data.workflows[].typeIds[]] as $read | any(.project.data.types[]; .id as $id | $read | index($id) | not)' >/dev/null; then
    printf '%s' "$facts" | jira_refuse 'finding("fail"; "unreadable"; "Jira gave no workflow for some issue types of project " + .key; "Check in Jira that each issue type has a workflow, then run the command again.")'
    return 2
  fi
  # shellcheck disable=SC2016
  if printf '%s' "$facts" | jq -e '[.workflows.data.workflows[].typeIds[]] | length != (unique | length)' >/dev/null; then
    printf '%s' "$facts" | jira_refuse 'finding("fail"; "unreadable"; "Jira gave more than one workflow for an issue type of project " + .key; "Check in Jira that each issue type has one workflow, then run the command again.")'
    return 2
  fi
  [[ "$JIRA_PROJECT_FACT" != *'"archived":true'* ]] || printf '! project %s is archived: restore it in Jira, or name another one in workflow.ticketKey.projectKey.\n' "$key" >&2
  # shellcheck disable=SC2016
  printf '%s' "$facts" | jq '
    .workflows.data.statuses as $statuses
    | {
        describeVersion: 1,
        project: .key,
        kind: .project.data.kind,
        archived: .project.data.archived,
        types: .project.data.types,
        workflows: [.workflows.data.workflows[] | {
          typeIds,
          initialStatusId: ([.transitions[] | select(.type == "INITIAL") | .to] | unique | if length == 1 then .[0] else null end),
          statuses: [.statuses[] as $id | $statuses[] | select(.id == $id)]
        }]
      }'
}
