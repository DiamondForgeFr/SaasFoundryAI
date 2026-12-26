# Which Jira status and issue type stand for each logical one (FR-BRD-003, #1577): `workflow.jira` of .saasfoundry.json. Sourced by jira-cli.sh.
#
#   jira_mapping_read [manifest]   sets JIRA_MAPPING_STATE (ok | absent | refused), JIRA_MAPPING and JIRA_MAPPING_FAULTS; prints nothing
#   jira_mapping_load [manifest]   the same, and returns 2 with each fault on stderr when the block does not hold
#   jira_status_id <logical>       the id of a status of the workflow, its ASCII case ignored
#   jira_logical_status <id>       the status an id stands for; returns 1 when it stands for none
#   jira_type_id <logical>         the id of a type; returns 2, and says what to add, when it has none
#
# Ids decide. A `name` is there for the reader of the manifest: it is checked, and never compared.
# The same reader in TypeScript is src/workflow/jira-mapping.ts of the CLI. One table of cases runs through both, and both use the same words.
# A value of the block is never part of a message, and a name is only when it looks like one (`shown`). A lone surrogate (`"\ud800"`) in the manifest is
# refused here, where jq cannot read the file, and taken by TypeScript. Works with bash 3.2 and jq 1.7.
{ set +x +v; } 2>/dev/null

JIRA_MAPPING_STATE='' JIRA_MAPPING='' JIRA_MAPPING_FAULTS='[]'

# What the adapter puts in every ticket it creates, and in every sub-task besides: a field Jira requires has to be one of these, or to have a default.
JIRA_ALWAYS_SENT='{"all":["project","issuetype","summary","description"],"subtask":["parent"]}'

# What the manifest may hold, for every jq program of the adapter
JIRA_NAME_JQ='
  def is_label: type == "string" and length >= 1 and length <= 255
    # No control character. U+202A to U+202E, U+2066 to U+2069, U+200E and U+200F turn the direction of a text, U+200B, U+2060 and U+FEFF show nothing
    # and count as such. U+200C and U+200D do not: real languages need them
    and (explode | all(.[]; . >= 32 and (. < 127 or . > 159) and (. < 8234 or . > 8238) and (. < 8294 or . > 8297)
      and . != 8203 and . != 8206 and . != 8207 and . != 8288 and . != 65279))
    and (test("://|@|[^ .]\\.[A-Za-z]{2,}(?![A-Za-z0-9])|[Aa][Tt][Aa][Tt][Tt]") | not);
  # A text of the manifest in a message. A run of more than 32 characters with no space reads like a secret, whoever issued it.
  def is_shown: is_label and (test("[^ ]{33}") | not);
  def shown: if is_shown then "\"" + . + "\"" else "(a name that is not shown)" end;
  # A key the manifest does not know may be anything, so only a plain word is repeated
  def shown_key: if test("\\A[A-Za-z][A-Za-z0-9_-]{0,31}\\z") then shown else "(a name that is not shown)" end;
  def is_id: type == "string" and test("\\A[1-9][0-9]*\\z");'

JIRA_MAPPING_JQ="$JIRA_NAME_JQ"'
  def listed: map(shown) | join(", ");
  def fault($code; $issue; $remediation): {code: $code, issue: $issue, remediation: $remediation};
  # The first of each group that differs by ASCII case only, in order
  def unique_names: reduce .[] as $name ([]; if any(.[]; ascii_downcase == ($name | ascii_downcase)) then . else . + [$name] end);
  def names: [arrays | .[] | if type == "object" then .name else . end | strings | select(length > 0)];

  def entry_faults($path; $keys):
    (if $keys | index("name") then "Write {\"id\":\"10001\"}, with an optional \"name\"." else "Write {\"id\":\"10001\"}." end) as $expected
    | if type != "object" then fault("shape"; $path + " is missing or is not an object"; $expected)
      else . as $entry
        | (keys_unsorted | sort[] | select(. as $key | $keys | index($key) | not)
            | fault("unknown-key"; $path + " holds " + shown_key + ", which is not part of the mapping"; "Remove it. " + $expected)),
          (select(.id | is_id | not)
            | fault("id"; $path + ".id is not a Jira id"; "Write the numeric id as a string, for example \"10001\", and never a name.")),
          (select(($keys | index("name")) and ($entry | has("name")) and ($entry.name | is_label | not))
            | fault("name"; $path + ".name is not a name the manifest may hold";
                "Remove it: it is optional. It takes 1 to 255 characters, with no control character, and nothing like a URL, a site, an email or an Atlassian token."))
      end;

  def structure_faults:
    if type != "object" then fault("shape"; "workflow.jira is not an object"; "Write the statuses, types and subtaskType of the mapping, or remove the block.")
    else . as $jira
      | (keys[] | select(. as $key | ["statuses", "types", "subtaskType"] | index($key) | not)
          | fault("unknown-key"; "workflow.jira holds " + shown_key + ", which is not part of the mapping";
              "Remove it: the block holds statuses, types and subtaskType, and no site, account or token.")),
        (("statuses", "types") as $part | $jira[$part]
          | if type != "object" then fault("shape"; "workflow.jira." + $part + " is missing or is not an object"; "Write one {\"id\":\"10001\"} for each name.")
            else to_entries | sort_by(.key)[] | . as $entry
              | if $entry.key | is_label | not then fault("unknown-key"; "workflow.jira." + $part + " holds a key that is not a name";
                    "Remove it. A name takes 1 to 255 characters, with no control character, and nothing like a URL, a site, an email or an Atlassian token.")
                else $entry.value | entry_faults("workflow.jira." + $part + "[" + ($entry.key | shown) + "]"; if $part == "statuses" then ["id", "name"] else ["id"] end)
                end
            end),
        ($jira.subtaskType | entry_faults("workflow.jira.subtaskType"; ["id"]))
    end;

  def status_faults($declared):
    . as $statuses | keys as $keys
    | (select($declared | length == 0)
        | fault("status-unmapped"; "workflow.statuses declares no status, so none can be mapped"; "Apply a workflow template with `sf workflow use <template>`.")),
      ([$declared[] | select(ascii_downcase as $name | any($keys[]; ascii_downcase == $name) | not)] | select(length > 0)
        | fault("status-unmapped"; "workflow.jira.statuses has no entry for " + listed;
            if all(.[]; is_label) then "Add one {\"id\":\"10001\"} for each of them, with the id of its Jira status."
            else "Rename in workflow.statuses each status whose name looks like a URL, a site, an email or an Atlassian token, then add one {\"id\":\"10001\"} for each of them." end)),
      (($keys | unique_names) as $first
        | [$keys[] | select((ascii_downcase as $name | any($declared[]; ascii_downcase == $name) | not) or (. as $key | $first | index($key) | not))]
        | select(length > 0)
        | fault("status-unknown"; "workflow.jira.statuses holds " + listed + ", which the workflow does not declare, or declares under another entry";
            "Remove it, or write the name as workflow.statuses has it.")),
      ((reduce $keys[] as $key ([]; $statuses[$key].id as $id | if index($id) then . else . + [$id] end))[] as $id
        | [$keys[] | select($statuses[.].id == $id)] | select(length > 1)
        | fault("status-shared"; "workflow.jira.statuses gives the id " + $id + " to " + listed;
            "Give each status its own Jira status: a move between two of them would change nothing."));

  # The guards of the workflow read a type without its case, and an Epic and a spike have guards of their own: each keeps one spelling and one Jira type
  def type_faults($subtask; $declared):
    . as $types | [keys[] | select(. != "sf-epic")] as $others | $types["sf-epic"].id as $epic
    | [$others[] | select(ascii_downcase == "sf-spike")][0] as $spike
    | ([("sf-epic", "sf-story", "sf-task", "sf-issue") | select(. as $name | $types | has($name) | not)] | select(length > 0)
        | fault("type-required"; "workflow.jira.types has no entry for " + listed; "Add one {\"id\":\"10001\"} for each of them, with the id of its Jira issue type.")),
      (keys + $declared | unique | group_by(ascii_downcase)[] | select(length > 1)
        | fault("type-case"; "workflow.issueTypes and workflow.jira.types write one type in several ways: " + listed;
            "Write it in one way everywhere: the workflow reads a type without its case.")),
      ([($others[] | select($types[.].id == $epic) | shown), (if $subtask == $epic then "subtaskType" else empty end)] | select(length > 0)
        | fault("epic-shared"; "workflow.jira gives the id " + $epic + " to \"sf-epic\" and to " + join(", ");
            "Give sf-epic an issue type of its own: an Epic is one level above the others in Jira.")),
      (select($spike != null) | $types[$spike].id as $id
        | [$others[] | select($types[.].id == $id and ascii_downcase != "sf-spike")] | select(length > 0)
        | fault("spike-shared"; "workflow.jira gives the id " + $id + " to \"" + $spike + "\" and to " + listed;
            "Give \"" + $spike + "\" an issue type of its own, or remove its entry: a spike that shares one is read as the other type. Without an entry, no spike can be created in Jira.")),
      ([$others[] | select($types[.].id == $subtask)] | select(length > 0)
        | fault("subtask-shared"; "workflow.jira gives the id " + $subtask + " to subtaskType and to " + listed;
            "Give subtaskType the sub-task type of the project, which no other type may use."));

  def refused: {state: "refused", faults: .};
  if type != "object" or (.workflow != null and (.workflow | type) != "object")
  then [fault("unreadable"; ".saasfoundry.json could not be read as a manifest"; "Fix the manifest, or run `sf status` to see what is wrong with it.")] | refused
  else (.workflow // {}) as $workflow
    | if $workflow | has("jira") | not then {state: "absent"}
      elif $workflow.tool != "jira"
      then [fault("tool"; "workflow.jira is set and workflow.tool is not \"jira\", so the mapping is not used";
          "Remove workflow.jira, or set workflow.tool to jira with `sf workflow use <template>`.")] | refused
      else $workflow.jira as $jira
        | [$jira | structure_faults]
        | if length > 0 then refused
          else ($workflow.statuses | names | unique_names) as $declared
            | [($jira.statuses | status_faults($declared)), ($jira.types | type_faults($jira.subtaskType.id; [$workflow.issueTypes | names[]]))]
            | if length > 0 then refused
              else {
                state: "ok",
                mapping: {
                  statuses: [$declared[] as $name | {logical: $name, id: ($jira.statuses | to_entries | map(select((.key | ascii_downcase) == ($name | ascii_downcase)))[0].value.id)}],
                  types: [$jira.types | to_entries | sort_by(.key)[] | {logical: .key, id: .value.id}],
                  subtaskType: $jira.subtaskType.id,
                  unmappedTypes: (reduce ($workflow.issueTypes | names | .[]) as $name ([]; if index($name) then . else . + [$name] end)
                    | map(select(. as $name | $jira.types | has($name) | not)))
                }
              }
              end
          end
      end
  end'

jira_mapping_read() {
  local manifest="${1:-.saasfoundry.json}" verdict='{"state":"absent"}'
  JIRA_MAPPING_STATE='' JIRA_MAPPING='' JIRA_MAPPING_FAULTS='[]'
  # A link to nothing is a manifest that cannot be read, not one that is absent
  if [[ -e "$manifest" || -L "$manifest" ]]; then
    verdict="$(jq -c "$JIRA_MAPPING_JQ" "$manifest" 2>/dev/null)" || verdict=''
    # No document, or two of them: not a manifest
    [[ -n "$verdict" && "$verdict" != *$'\n'* ]] || verdict="$(jq -nc "null | $JIRA_MAPPING_JQ")"
  fi
  JIRA_MAPPING_STATE="$(printf '%s' "$verdict" | jq -r .state)"
  case "$JIRA_MAPPING_STATE" in
    ok) JIRA_MAPPING="$(printf '%s' "$verdict" | jq -c .mapping)" ;;
    absent) ;;
    *)
      JIRA_MAPPING_STATE=refused
      JIRA_MAPPING_FAULTS="$(printf '%s' "$verdict" | jq -c .faults)"
      ;;
  esac
}

jira_mapping_load() {
  jira_mapping_read "$@"
  [[ "$JIRA_MAPPING_STATE" == refused ]] || return 0
  printf '%s' "$JIRA_MAPPING_FAULTS" | jq -r '.[] | "✗ \(.issue).\n  \(.remediation)"' >&2
  return 2
}

# The helpers below read what jira_mapping_load found.
jira_mapping_needed() {
  [[ "$JIRA_MAPPING_STATE" != ok ]] || return 0
  printf 'No Jira mapping: .saasfoundry.json holds no workflow.jira that can be used. Run `sf workflow use <template>`.\n' >&2
  return 2
}

jira_status_id() {
  local id
  jira_mapping_needed || return 2
  id="$(printf '%s' "$JIRA_MAPPING" | jq -r --arg name "$1" '.statuses[] | select((.logical | ascii_downcase) == ($name | ascii_downcase)) | .id')"
  if [[ -z "$id" ]]; then
    printf 'That status is not one of the workflow: see workflow.statuses of .saasfoundry.json.\n' >&2
    return 2
  fi
  printf '%s\n' "$id"
}

jira_logical_status() {
  jira_mapping_needed || return 2
  printf '%s' "$JIRA_MAPPING" | jq -er --arg id "$1" 'first(.statuses[] | select(.id == $id) | .logical) // empty' || return 1
}

jira_type_id() {
  local id
  jira_mapping_needed || return 2
  id="$(printf '%s' "$JIRA_MAPPING" | jq -r --arg name "$1" '.types[] | select(.logical == $name) | .id')"
  if [[ -z "$id" ]]; then
    jq -nr --arg name "$1" "$JIRA_NAME_JQ"'
      if $name | is_shown and test("\\A[A-Za-z0-9][A-Za-z0-9 _-]*\\z")
      then "\($name) is not mapped. Add \"\($name)\": { \"id\": \"<Jira type id>\" } to workflow.jira.types of .saasfoundry.json, then run jira-cli.sh verify."
      else "That type is not mapped: see workflow.jira.types of .saasfoundry.json." end' >&2
    return 2
  fi
  printf '%s\n' "$id"
}
