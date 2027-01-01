# `verify` (FR-BRD-003, #1577): whether the Jira project can carry the workflow. Sourced by jira-cli.sh after lib/project.sh.
#
# It reads the facts first, then runs every check on them, and writes nothing in Jira. Every check is always listed:
#   pass   the fact was read, and it holds
#   warn   it does not stop the workflow
#   fail   it does; the reason is `missing`, `wrong`, `invalid`, `unreadable` (the fact could not be read) or `blocked` (another check has to pass first)
# A fact that could not be read is never a pass. Ids are compared, names are only shown. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

# The moves of the workflow, from the statuses in order: each to the next, any to the first, then the ones a guard or a rollup makes.
# shellcheck disable=SC2016
JIRA_MOVES_JQ='
  # The input is [{logical, id}], in the order of the workflow; the output is [{from, to}] of the same objects
  def moves:
    . as $statuses
    | def pair($from; $to): [$statuses[] | select((.logical | ascii_downcase) == $from)] as $a | [$statuses[] | select((.logical | ascii_downcase) == $to)] as $b
        | if ($a | length) == 1 and ($b | length) == 1 then {from: $a[0], to: $b[0]} else empty end;
    [
      (range(1; $statuses | length) as $i | {from: $statuses[$i - 1], to: $statuses[$i]}),
      (range(1; $statuses | length) as $i | {from: $statuses[$i], to: $statuses[0]}),
      pair("ai testing"; "in progress"),
      pair("in review"; "ai testing"),
      pair("in progress"; "done"),
      pair("ai testing"; "done"),
      pair("backlog"; "in progress"),
      pair("ai testing"; "in review"),
      pair("human testing"; "ai testing"),
      pair("in review"; "human testing")
    ]
    | reduce .[] as $move ([]; if index($move) then . else . + [$move] end);'

# One function for each check, and the table that orders them: a new check is one function and one row. A check gives findings, and none is a pass.
# shellcheck disable=SC2016
JIRA_CHECKS_JQ="$JIRA_FINDINGS_JQ $JIRA_MOVES_JQ"'
  . as $facts
  # A name of the manifest is repeated under the rule of `shown`; a long one is never one the moves look for
  | def told: if is_shown then . else "(a name that is not shown)" end;
  ($facts.mapping.mapping | if . == null then null else .statuses[].logical |= told | .types[].logical |= told end) as $mapping
  | ($facts.project.data) as $project
  | ($facts.workflows.data) as $workflows
  | ($facts.token) as $token
  # The Jira issue types of the mapping, each once, with the logical names that share it
  | (if $mapping == null then [] else
      reduce ($mapping.types[], {logical: "subtaskType", id: $mapping.subtaskType}) as $type ([];
        (map(.id) | index($type.id)) as $at | if $at then .[$at].names += [$type.logical] else . + [{id: $type.id, names: [$type.logical]}] end)
      | map(.id as $id | . + {
          level: (first($project.types[]? | select(.id == $id) | .level) // null),
          # Two workflows for one type: which of them holds cannot be told
          flows: [$workflows.workflows[]? | select(.typeIds | index($id))],
          # Every create screen of Jira has the summary: one without it was not read whole
          fields: ($facts.fields.data[$id]? | if any(.[]?; .id == "summary") then . else null end)
        } | .flow = (if (.flows | length) == 1 then .flows[0] else null end))
    end) as $types
  # `by` names the check to fix first
  | def blocked($level; $check): finding($level; "blocked"; "not checked: the " + $check + " check has to pass first"; "Fix the " + $check + " check, then run verify again.") + {by: $check};
    def named: map(.names[]) | join(", ");
    def category($id): first($workflows.statuses[]? | select(.id == $id) | .category) // null;
    # An untranslated name with its id, or the id alone
    def jira($id): (first($workflows.statuses[]? | select(.id == $id) | .name) // null) as $name | if $name == null then $id else "\"" + $name + "\" (" + $id + ")" end;
    def on_project(findings): if $project == null then blocked("fail"; "project") else findings end;
    def on_mapping(findings): if $mapping == null then blocked("fail"; "mapping") else findings end;
    # The findings of the types whose fact is there, then one for each type it misses for: neither hides the other
    def on_types($what; present; findings; unread):
      on_mapping(on_project(
        if $facts[$what].data == null then unread
        else findings,
          ([$types[] | select(.level == null)] | select(length > 0) | finding("fail"; "blocked"; "not checked for " + named + ": the types check has to pass first"; "Fix the types check, then run verify again.") + {by: "types"}),
          ([$types[] | select(.level != null) | select(present | not)] | select(length > 0)
            | (map(select($what == "workflows" and (.flows | length) > 1)) | select(length > 0)
                | finding("fail"; "unreadable"; "Jira gave more than one workflow for " + named; "Check in Jira that each of these issue types has one workflow, then run verify again.")),
              (map(select($what != "workflows" or (.flows | length) == 0)) | select(length > 0)
                | finding("fail"; "unreadable"; "Jira gave " + (if $what == "workflows" then "no workflow" else "no create screen with a summary" end) + " for " + named; "Check in Jira that these issue types have a workflow and a create screen, then run verify again.")))
        end));
    def on_workflows(findings): on_types("workflows"; .flow != null; findings; workflows_unreadable($facts.workflows; $facts.access; $token));
    def on_fields(findings): on_types("fields"; .fields != null; findings; unreadable("fail"; $facts.fields; $token; "the create fields"; "`read:jira-work`"));
    def flows: $types[] | select(.level != null and .flow != null);
    def screens: $types[] | select(.level != null and .fields != null);

    def check_mapping:
      (select($facts.key == null)
        | finding("fail"; "invalid"; "workflow.ticketKey holds no Jira project key"; "Run `sf workflow set-ticket-key <KEY>`.")),
      ($facts.mapping.faults[] | finding("fail"; "invalid"; .issue; .remediation)),
      (select($facts.mapping.state == "absent") | finding("fail"; "missing"; "No Jira mapping (workflow.jira is missing)"; "Run `sf workflow use <template>`."));

    def check_project:
      if $facts.key == null then blocked("fail"; "mapping")
      elif $project == null then project_unreadable($facts.project; $token; $facts.key)
      elif $project.archived then finding("fail"; "wrong"; "project " + $facts.key + " is archived"; "Restore project " + $facts.key + " in Jira, or name another one in workflow.ticketKey.projectKey.")
      else empty end;

    def check_permissions:
      on_project(
        if $facts.permissions.data == null then unreadable("fail"; $facts.permissions; $token; "the permissions of the account"; "`read:jira-work`")
        else [$facts.permissions.data | del(.ADMINISTER_PROJECTS, .ADMINISTER) | to_entries[] | select(.value | not) | .key] | select(length > 0) | join(", ")
          | finding("fail"; "missing"; "the account lacks " + .; "Give the account of the token: " + . + " on " + $facts.key + ".")
        end);

    def check_token_scopes:
      select($token == "scoped")
      | finding("warn"; "unreadable"; "whether the token has `write:jira-work` cannot be read without writing"; "Check that the token has `write:jira-work`. The first write will tell.");

    def check_types:
      on_mapping(on_project(
        ($mapping.types[], {logical: "subtaskType", id: $mapping.subtaskType}) as $type
        | (if $type.logical == "sf-epic" then 1 elif $type.logical == "subtaskType" then -1 else 0 end) as $level
        | first(($project.types[] | select(.id == $type.id) | .level), null) as $found
        | select($found != $level)
        | [$project.types[] | select(.level == $level) | .id] as $candidates
        | finding("fail"; (if $found == null then "missing" else "wrong" end);
            $type.logical + " is mapped to the issue type " + $type.id + (if $found == null then ", which the project does not have" else ", at level \($found) and not \($level)" end);
            if ($candidates | length) > 0 then "Map " + $type.logical + " to one of " + ($candidates | join(", ")) + "."
            else "Add an issue type at level \($level) to the project, then map " + $type.logical + " to it." end)));

    def check_optional_types:
      on_mapping($mapping.unmappedTypes[] | shown
        | finding("warn"; "missing"; . + " has no Jira issue type"; "Add " + . + ": { \"id\": \"<Jira type id>\" } to workflow.jira.types. Until then, creating one is refused."));

    def check_workflow_statuses:
      on_workflows(
        $mapping.statuses[] as $status
        | [flows | select(.flow.statuses | index($status.id) | not)] | select(length > 0) | named
        | finding("fail"; "missing"; $status.logical + ": " + jira($status.id) + " is not in the workflow of " + .;
            "Add " + jira($status.id) + " to the workflow of " + . + ", or map " + $status.logical + " to a status it has."));

    def holds($move): .type == "GLOBAL" or (.type == "DIRECTED" and (.from | index($move.from.id)) != null);
    def ways($move): [.flow.transitions[] | select(.to == $move.to.id and holds($move))];
    # A type whose workflow lacks one of the two statuses is the workflow-statuses check, not a missing transition
    def travels($move): (.flow.statuses | index($move.from.id)) != null and (.flow.statuses | index($move.to.id)) != null;

    def check_transitions:
      on_workflows(
        ($mapping.statuses | moves | .[]) as $move
        | [flows | select(travels($move)) | select(ways($move) | length == 0)] | select(length > 0) | named
        | finding("fail"; "missing"; $move.from.logical + " -> " + $move.to.logical + ": no transition from " + jira($move.from.id) + " to " + jira($move.to.id) + " for " + .;
            "In the workflow of " + . + ", add a transition to " + jira($move.to.id) + " from " + jira($move.from.id) + ", or from any status.")),
      (select($workflows != null and $mapping != null)
        | select(any(flows; .flow.statuses as $has | any($mapping.statuses[]; .id as $id | $has | index($id) | not)))
        | blocked("fail"; "workflow-statuses"));

    def check_initial_status:
      on_workflows(
        $mapping.statuses[0] as $first
        | ([flows | select(any(.flow.transitions[]; .type == "INITIAL") | not)] | select(length > 0) | named
            | finding("fail"; "unreadable"; "the start status of " + . + " is not in the answer of Jira"; "Check in Jira that the workflow of " + . + " has a start status.")),
          ([flows | {names, to: (.flow.transitions[] | select(.type == "INITIAL") | .to)} | select(.to != $first.id)] | group_by(.to)[]
            | .[0].to as $start | named
            | finding("fail"; "wrong"; "new " + . + " start in " + jira($start) + ", and " + $first.logical + " is mapped to " + jira($first.id);
                "Map " + $first.logical + " to " + jira($start) + ", or change the start status of the workflow.")));

    def check_done_category:
      on_workflows(
        # The status named Done, as the workflow scripts tell it; without one, the last. What comes after it may close a ticket too.
        ($mapping.statuses | (map(.logical | ascii_downcase | gsub("^ +| +$"; "")) | index("done")) // (length - 1)) as $last
        | (range(0; $mapping.statuses | length) as $i | $mapping.statuses[$i] as $status | category($status.id) as $category
            | if $category == null then blocked("fail"; "workflow-statuses")
              elif $i == $last and $category != "DONE" then finding("fail"; "wrong"; $status.logical + ": " + jira($status.id) + " is not in the Done category"; "Map " + $status.logical + " to a status of the Done category.")
              elif $i < $last and $category == "DONE" then finding("fail"; "wrong"; $status.logical + ": " + jira($status.id) + " is in the Done category"; "Map " + $status.logical + " to a status outside the Done category.")
              else empty end),
          ($workflows.statuses[] | select(.category == "DONE") | .id | select(. as $id | $mapping.statuses | map(.id) | index($id) | not)
            | finding("note"; null; jira(.) + " is in the Done category and is not mapped: a ticket there counts as closed"; null)));

    def check_transition_rules:
      on_workflows(
        ($mapping.statuses | moves | .[]) as $move
        | [flows | select(travels($move)) | select(ways($move) | length > 0 and all(.[]; .rules))] | select(length > 0) | named
        | finding("warn"; "wrong"; $move.from.logical + " -> " + $move.to.logical + ": the transition has a condition, a validator or a screen for " + .;
            "Jira may refuse a move whose transition has a rule: remove the rule, or expect it."));

    def check_required_fields:
      on_fields(
        ([screens | . as $type | .fields[] | select(.required and (.hasDefault | not)) | .id
            | select(. as $id | $facts.alwaysSent.all + (if $type.level == -1 then $facts.alwaysSent.subtask else [] end) | index($id) | not)
            | {field: ., names: $type.names}] | group_by(.field)[]
          | .[0].field as $field | named
          | finding("fail"; "wrong"; $field + " is required for " + . + ", and the workflow does not always send it"; "Make " + $field + " optional for " + . + ", or give it a default value.")),
        (("labels", "description") as $field
          | [screens | select(.fields | map(.id) | index($field) | not)] | select(length > 0) | named
          | finding("warn"; "missing"; $field + " is not on the create screen of " + .; "Add " + $field + " to the create screen of " + . + ".")));

    def check_fix_versions:
      (if ($project.openVersions // 0) > 0 then "fail" else "warn" end) as $level
      | on_fields(
          if $project.kind == "team-managed" and $facts.features.data == null then unreadable("fail"; $facts.features; $token; "the features of the project"; "`read:jira-work`")
          elif $project.kind == "team-managed" and ($facts.features.data.releases | not)
          then finding($level; "missing"; "the Releases feature is off, so a ticket takes no milestone"; "Turn on Releases in the features of the project.")
          # A team-managed project never lists the field, and takes it all the same (live check L3 of #1580): only the feature tells
          elif $project.kind == "team-managed" then empty
          else [screens | select(.fields | map(.id) | index("fixVersions") | not)]
            | (map(select(.level == 0)) | select(length > 0) | named
                | finding($level; "missing"; "fixVersions is not on the create screen of " + . + ", so they take no milestone"; "Add Fix versions to the create screen of " + . + ".")),
              (map(select(.level == -1)) | select(length > 0) | named
                | finding("warn"; "missing"; "fixVersions is not on the create screen of " + . + ", so a sub-task cannot be created in the release of its parent"; "Add Fix versions to the create screen of " + . + "."))
          end);

    # Said and never a failure: a team that backports has such tickets, and only the commands that need the release of one refuse it
    def check_one_release:
      if $project == null or $project.archived then blocked("warn"; "project")
      # An account that cannot browse gets an empty answer, which is no proof
      elif $facts.permissions.data.BROWSE_PROJECTS != true then blocked("warn"; "permissions")
      elif $facts.several.data == null then unreadable("warn"; $facts.several; $token; "the open tickets that have a Fix version"; "`read:jira-work`")
      else $facts.several.data
        | (.keys | select(length > 0)
            | finding("warn"; "wrong";
                "\(length) open " + (if length == 1 then "ticket has" else "tickets have" end) + " several Fix versions: " + (.[:20] | join(", ")) + (if length > 20 then " and \(length - 20) more" else "" end)
                  + ". A command that needs the release of such a ticket refuses it";
                "In Jira, leave on each one version that is not archived, the one it ships in. An archived version beside it may stay.")),
          (select(.cut)
            | finding("warn"; "unreadable"; "not every open ticket that has a Fix version was read: only the first " + (.read | tostring | if length > 3 then .[:-3] + "," + .[-3:] else . end) + " were read";
                "For another ticket, run `jira-cli.sh milestone of <ticket>`: it says when there are several."))
      end;

    def check_release_rights:
      if $project == null then blocked("warn"; "project")
      # Either right is enough: an administrator of the site who has no role in the project can do the three (seen on a real site)
      else ($facts.permissions.data | [.ADMINISTER_PROJECTS, .ADMINISTER]) as $rights
        | if any($rights[]; . == true) then empty
          elif any($rights[]; . == null) then unreadable("warn"; $facts.permissions; $token; "whether the account administers the project or the site"; "`read:jira-work`")
          else finding("warn"; "missing"; "the account administers neither the project nor the site, so it cannot create a version, link the SRS page of one or acknowledge its open work";
            "Give the account of the token the Administer projects permission on " + $facts.key + ", or have an administrator do these three.")
          end
      end;

    def check_board_columns:
      if $mapping == null then blocked("warn"; "mapping")
      elif $project == null then blocked("warn"; "project")
      elif $facts.board.data == null then unreadable("warn"; $facts.board; $token; "the board"; "`read:board-scope:jira-software`, `read:board-scope.admin:jira-software` and `read:project:jira`")
      elif $facts.board.data.board == null then finding("warn"; "missing"; "the project has no board"; "Create a board in Jira to see the tickets move.")
      else $facts.board.data as $board
        | [$mapping.statuses[] | . + {column: (.id as $id | [$board.columns | to_entries[] | select(.value | index($id)) | .key][0])}] as $placed
        | ($placed[] | select(.column == null)
            | finding("warn"; "missing"; .logical + ": " + jira(.id) + " is in no column of board \($board.board)"; "Put " + jira(.id) + " in a column of the board.")),
          ([$placed[] | select(.column != null)] | select(map(.column) != (map(.column) | sort))
            | finding("warn"; "wrong"; "the columns of board \($board.board) are not in the order of the workflow"; "Order the columns as " + (map(.logical) | join(", ")) + "."))
      end;

    def unique_findings: reduce .[] as $finding ([]; if any(.[]; . == $finding) then . else . + [$finding] end);
    def result($name; findings):
      [findings] | unique_findings as $all
      | (if any($all[]; .level == "fail") then "fail" elif any($all[]; .level == "warn") then "warn" else "pass" end) as $status
      | {name: $name, status: $status}
        + (if $status == "pass" then {} else ([$all[] | select(.level == $status) | .reason] | {reason: (map(select(. != "blocked")) + .)[0]}) end)
        + {details: [$all[].detail]}
        + (if any($all[]; .by) then {blockedBy: ([$all[].by | strings] | unique)} else {} end)
        + (if $status == "pass" then {} else {remediation: (reduce ($all[].remediation | strings) as $text ([]; if index($text) then . else . + [$text] end) | join("\n"))} end);

    [
      result("mapping"; check_mapping),
      result("project"; check_project),
      result("permissions"; check_permissions),
      result("token-scopes"; check_token_scopes),
      result("types"; check_types),
      result("optional-types"; check_optional_types),
      result("workflow-statuses"; check_workflow_statuses),
      result("transitions"; check_transitions),
      result("initial-status"; check_initial_status),
      result("done-category"; check_done_category),
      result("transition-rules"; check_transition_rules),
      result("required-fields"; check_required_fields),
      result("fix-versions"; check_fix_versions),
      result("one-release"; check_one_release),
      result("release-rights"; check_release_rights),
      result("board-columns"; check_board_columns)
    ] as $checks
    | {
        verifyVersion: 1,
        project: $facts.key,
        kind: $project.kind,
        ok: (all($checks[]; .status != "fail")),
        checks: $checks,
        mapping: (if $mapping == null then null else {
          statuses: [$mapping.statuses[] | .id as $id | . + {name: (first($workflows.statuses[]? | select(.id == $id) | .name) // null), category: category($id)}],
          types: [$types[] | .names[] as $logical | {logical: $logical, id, level}]
        } end)
      }'

# The fields of the create screen of each type, page after page. One type that cannot be read is enough: the fact has no data.
jira_read_fields() {
  local id start total page all='{}'
  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    start=0 total=null
    while :; do
      # shellcheck disable=SC2016
      jira_fact '
        {
          # With none, the answer is the first page, whatever was asked
          startAt: (if has("startAt") then .startAt | shape("number") else 0 end),
          total: (.total | shape("number")),
          fields: [.fields | shape("array")[] | {
            id: (.fieldId | if type == "string" and test("\\A[A-Za-z0-9_.-]+\\z") then . else error("shape") end),
            required: (.required | shape("boolean")),
            hasDefault: (.hasDefaultValue == true)
          }]
        }' GET "/rest/api/3/issue/createmeta/$1/issuetypes/$id?startAt=$start&maxResults=200"
      # The page asked for, of the same list: a page that answers for another one would hide a field
      page="$(printf '%s' "$JIRA_FACT" | jq -r --argjson start "$start" --argjson total "$total" '.data
        | if . == null or .startAt != $start or .total != ($total // .total) then "unread" else ($start + (.fields | length)) as $next
        | if $next >= .total then "last" elif $next == $start then "unread" else $next end end')"
      if [[ "$page" == unread ]]; then
        JIRA_FIELDS_FACT="{\"status\":$JIRA_STATUS}"
        return 0
      fi
      all="$(printf '%s\n%s' "$all" "$JIRA_FACT" | jq -sc --arg id "$id" '.[1].data.fields as $fields | .[0] | .[$id] += $fields')"
      [[ "$page" != last ]] || break
      start="$page" total="$(printf '%s' "$JIRA_FACT" | jq .data.total)"
    done
  done < <(printf '%s' "$2" | jq -r '.[]')
  JIRA_FIELDS_FACT="{\"status\":200,\"data\":$all}"
}

# The open tickets that have several Fix versions, by the rule of lib/milestones.sh. The search reads the first 10 pages, and says when there are more. One page
# that cannot be read is enough: the fact has no data. The status is judged again here, on what the ticket holds.
jira_read_several() {
  local next=null seen=$'\n' pages=0 cut=false page read='' data
  while :; do
    pages=$((pages + 1))
    # shellcheck disable=SC2016
    jira_fact "$JIRA_PAGE_JQ $JIRA_MILESTONES_JQ"'
      page({
        key: (.key | ticket),
        open: ([.fields.status.statusCategory | objects | .key] != ["done"]),
        several: ([.fields.fixVersions | shape("array")[] | {archived: (.archived | shape("boolean"))}] | milestones | length > 1)
      })
      | {next, read: (.issues | length), keys: [.issues[] | select(.open and .several) | .key]}' POST /rest/api/3/search/jql \
      "{\"jql\":\"project = \\\"$1\\\" AND fixVersion is not EMPTY AND statusCategory != Done ORDER BY key\",\"fields\":[\"status\",\"fixVersions\"],\"maxResults\":100$([[ "$next" == null ]] || printf ',"nextPageToken":%s' "$next")}"
    page="$(printf '%s' "$JIRA_FACT" | jq -r '.data | objects | (.next | tojson), tojson' 2>/dev/null)" || page=''
    next="${page%%$'\n'*}"
    # Without the page, or with a token already seen, what was read is not the whole answer
    if [[ -z "$page" || "$seen" == *$'\n'"$next"$'\n'* ]]; then
      JIRA_SEVERAL_FACT="{\"status\":$JIRA_STATUS}"
      return 0
    fi
    read+=",${page#*$'\n'}"
    seen+="$next"$'\n'
    [[ "$next" != null ]] || break
    if [[ "$pages" -ge 10 ]]; then
      cut=true
      break
    fi
  done
  data="$(printf '%s' "[${read#,}]" | jq -c --argjson cut "$cut" '{cut: $cut, read: (map(.read) | add), keys: (map(.keys) | add | unique | sort_by(split("-")[1] | tonumber))}' 2>/dev/null)" || data=''
  JIRA_SEVERAL_FACT="{\"status\":200,\"data\":${data:-null}}"
}

jira_read_board() {
  local board
  jira_fact '{board: (.values | shape("array") | if length == 0 then null else .[0].id | shape("number") end)}' GET "/rest/agile/1.0/board?projectKeyOrId=$1"
  JIRA_BOARD_FACT="$JIRA_FACT"
  board="$(printf '%s' "$JIRA_FACT" | jq -r '.data.board // empty')"
  [[ -n "$board" ]] || return 0
  if [[ ! "$board" =~ ^[0-9]+$ ]]; then
    JIRA_BOARD_FACT="{\"status\":$JIRA_STATUS}"
    return 0
  fi
  jira_fact '{board: '"$board"', columns: [.columnConfig.columns | shape("array")[] | [.statuses | shape("array")[] | .id | id]]}' GET "/rest/agile/1.0/board/$board/configuration"
  JIRA_BOARD_FACT="$JIRA_FACT"
}

# jira_verify <json: yes | empty>: returns 0 when no check fails, 2 when one does. What stops it before the checks ends the script with 1.
jira_verify() {
  local json="$1" key ids='[]' facts report
  local project=null permissions=null fields=null features=null board=null
  JIRA_WORKFLOWS_FACT=null JIRA_ACCESS_FACT=null JIRA_SEVERAL_FACT=null
  jira_manifest_readable
  jira_mapping_read "$JIRA_MANIFEST"
  key="$(jira_declared_key)"

  jira_resolve_credentials
  # Proves the credentials first: on a project, Jira can answer a bad token with 404.
  jira_call GET /rest/api/3/myself

  if [[ -n "$key" ]]; then
    jira_read_project "$key"
    project="$JIRA_PROJECT_FACT"
  fi
  if [[ -n "$key" && -n "$JIRA_PROJECT_ID" ]]; then
    # The last two are only warned of, so an answer without them still tells the others
    # shellcheck disable=SC2016
    jira_fact '.permissions | shape("object") | . as $has
      | reduce ("BROWSE_PROJECTS", "CREATE_ISSUES", "EDIT_ISSUES", "TRANSITION_ISSUES", "ADD_COMMENTS") as $name ({}; .[$name] = ($has[$name].havePermission | shape("boolean")))
      | reduce ("ADMINISTER_PROJECTS", "ADMINISTER") as $name (.; .[$name] = ([$has[$name].havePermission? | booleans][0]))' \
      GET "/rest/api/3/mypermissions?projectKey=$key&permissions=BROWSE_PROJECTS,CREATE_ISSUES,EDIT_ISSUES,TRANSITION_ISSUES,ADD_COMMENTS,ADMINISTER_PROJECTS,ADMINISTER"
    permissions="$JIRA_FACT"
    jira_read_several "$key"
    if [[ "$JIRA_MAPPING_STATE" == ok ]]; then
      # The mapped types the project has: Jira refuses a whole read for one it does not know
      # shellcheck disable=SC2016
      ids="$(printf '%s\n%s' "$JIRA_MAPPING" "$project" | jq -sc '[.[1].data.types[].id] as $has | [.[0] | .types[].id, .subtaskType | select(. as $id | $has | index($id))] | unique')"
      jira_read_workflows "$ids"
      jira_read_fields "$key" "$ids"
      fields="$JIRA_FIELDS_FACT"
      if [[ "$project" == *'"kind":"team-managed"'* ]]; then
        jira_fact '{releases: ([.features | shape("array")[] | select(.feature == "'"$JIRA_RELEASES_FEATURE"'") | .state][0] | shape("string") == "ENABLED")}' \
          GET "/rest/api/3/project/$key/features"
        features="$JIRA_FACT"
      fi
      jira_read_board "$key"
      board="$JIRA_BOARD_FACT"
    fi
  fi

  facts='{"key":null'
  [[ -z "$key" ]] || facts="{\"key\":\"$key\""
  facts+=",\"token\":\"$_jira_kind\",\"alwaysSent\":$JIRA_ALWAYS_SENT"
  facts+=",\"mapping\":{\"state\":\"$JIRA_MAPPING_STATE\",\"faults\":$JIRA_MAPPING_FAULTS,\"mapping\":${JIRA_MAPPING:-null}}"
  facts+=",\"project\":$project,\"permissions\":$permissions,\"workflows\":$JIRA_WORKFLOWS_FACT,\"access\":$JIRA_ACCESS_FACT"
  facts+=",\"several\":$JIRA_SEVERAL_FACT,\"fields\":$fields,\"features\":$features,\"board\":$board}"
  report="$(printf '%s' "$facts" | jq "$JIRA_CHECKS_JQ" 2>/dev/null)"
  [[ -n "$report" ]] || jira_die "verify could not judge the facts it read: report it with \`sf feedback bug\`"

  if [[ -n "$json" ]]; then
    printf '%s\n' "$report"
  else
    # The checks that only wait for another one are one line for each cause: the failure to fix stays in sight
    # shellcheck disable=SC2016
    printf '%s' "$report" | jq -r '
      def waits: .reason == "blocked";
      def count($status): map(select(.status == $status and (waits | not))) | length;
      "Project: " + (.project // "none") + (if .kind then " (" + .kind + ")" else "" end),
      (.checks[] | select(waits | not)
        | .status + "  " + .name + (if .reason then " (" + .reason + ")" else "" end),
          (.details[] | "      " + .),
          (.remediation // empty | split("\n")[] | "      -> " + .)),
      (reduce (.checks[] | select(waits)) as $check ([]; (map(.by) | index([$check.blockedBy])) as $at
          | if $at then .[$at].names += [$check.name] else . + [{by: $check.blockedBy, names: [$check.name]}] end)
        | .[] | "not checked  " + (.names | join(", ")) + " (fix " + (.by | join(", ")) + " first)"),
      # What such a check did find is still said
      (.checks[] | select(waits) | .name as $name | .details[] | select(startswith("not checked") | not) | "      " + $name + ": " + .),
      (.checks | "\(length) checks: \(count("pass")) passed, \(count("warn")) to look at, \(count("fail")) failed, \(map(select(waits)) | length) not checked")'
  fi
  [[ "$(printf '%s' "$report" | jq -r .ok)" == true ]] || return 2
}
