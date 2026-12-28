# The statuses and the workflow of a project that was just created (FR-BRD-007, #1581). Sourced by jira-cli.sh after lib/provision-create.sh.
{ set +x +v; } 2>/dev/null

jira_provision_shared_changed() { :; }

jira_provision_build() {
  jira_provision_next "Read the project again"
  jira_provision_fact "$(jira_provision_ours_jq)" GET "/rest/api/3/project/$_id" || jira_provision_fail "The new project could not be read"
  [[ "$JIRA_FACT" == '"ours"' ]] || jira_provision_fail "The new project is not as it was sent" "Jira did not keep its key, its kind or the text of its description"
  jira_provision_fail "The workflow could not be built" "this version of the adapter builds none yet"
}
