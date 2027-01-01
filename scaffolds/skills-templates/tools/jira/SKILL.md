---
name: sf-tool-jira
description: >-
  Jira adapter of the workflow: creates, reads, comments on and moves the tickets of a Jira Cloud project, and checks that the project can carry the workflow. Triggers on "jira ticket",
  "update jira status", "jira issue", "jira board", "jira credentials", "jira token".
---

# Jira Tool

The tickets of a Jira Cloud project, by their key (`PROJ-12`). **Go through `workflow-cli.sh`** (`create-ticket`, `create-subtask`, `create-epic`, `status`, `update-status`, `retag`, `comment`,
`link-subtask`…): it holds the guards, and `jira-cli.sh` creates and moves nothing without them.

**A creation is sent once.** Its error says whether a ticket exists. Never create it again while one may: do what the error says. A sub-task has no children in Jira.

**Links.** `link-subtask <epic> <ticket>` never moves a ticket from one Epic to another: exit `2` names the two commands that do. Ask the developer before you run them.

**`sf srs spawn`** stops with exit `10` when a ticket could be missing from what Jira gives. Do what the message says and run it again; never create its tickets by hand.

**`edit-ticket`** exits `2` on a description with an image, a mention or a panel: comment instead.

**Spikes** go through `spike` and `decide`. A closing is a move to Done: the reason is in the record of that move, and the Jira resolution is not written.

**A shared dependency blocker** goes through `sf security ticket`, which finds or creates its one ticket. Never run `close-duplicate` yourself.

**Not there yet**: `jira-cli.sh help` names it. `workflow-cli.sh` refuses it with exit `2` and sends nothing to Jira. Never work around that with `curl` or another client: ask the developer to do it
in Jira.

Without `.github/workflows/pr-review-sync.yml`, a pull request event moves no ticket: run `update-status` once the review starts, and after the merge.

## Commands

```bash
.claude/skills/sf-tool-jira/jira-cli.sh whoami   # token kind, and whether the Jira project can be read
.claude/skills/sf-tool-jira/jira-cli.sh verify   # whether the Jira project can carry the workflow; --json, --manifest <file>
.claude/skills/sf-tool-jira/jira-cli.sh describe # the issue types and workflows of the project, as JSON
.claude/skills/sf-tool-jira/jira-cli.sh help     # every command, with what it prints and its exit codes
```

`verify` and `describe` write nothing in Jira. `verify` reads the mapping `workflow.jira` of `.saasfoundry.json` (which Jira status and issue type, by id, stand for each logical one) and checks the
project against it: permissions, issue types, statuses, transitions, start status, Done category, required fields, Fix versions, board. Each check is `pass`, `warn` or `fail` with what to do. It exits
`0` when none fails, `2` when one does, `1` when it could not run. Show the developer the failed checks and their remediation. A mapping is their choice: propose ids from `describe`, never fill it in
alone, and never change the Jira project yourself. The `translatedName` of an issue type is translated: show it, never compare it, never write it in the manifest.

**A new Jira project** is created by the developer, with `sf workflow use <template> --create-project` typed on their own terminal: the guard hook refuses it to you. You can show the plan: add `--dry-run`, with
`--project-key`, `--project-name` and `--account`. Never create a project another way, nor a second one when the first run did not end well: its message says how to go on.

`whoami` reads the project key from `workflow.ticketKey.projectKey` of `.saasfoundry.json`; without it, it only checks that the credentials sign in. Run it from the project root.

## Credentials

The developer sets them up. Never read, print or write a credentials file or a token yourself: run `whoami` and report what it says.

```bash
sf tools add atlassian <account>   # writes ~/.claude/credentials/atlassian/<account>.env, mode 0600
sf tools use jira <account>        # records skillsAccounts.jira
```

`<account>` is a label of letters, digits, `-` and `_`, never an email. The first source that holds a token gives the whole set:

1. Environment (CI): `ATLASSIAN_SITE`, `ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN`, and `ATLASSIAN_CLOUD_ID` for a scoped token.
2. OS keychain: service `saasfoundry-jira`, account `<account>`. The secret is the same `KEY=VALUE` lines as an entry, or one line of JSON.
3. The entry of `sf tools add atlassian`, refused unless its mode is 0600.
4. A `.env` at the project root, only when Git ignores it.

`ATLASSIAN_TOKEN_KIND` is `scoped` or `classic`; without it, a cloud id means scoped. A scoped token goes to `api.atlassian.com`, a classic one to `<name>.atlassian.net`, and nowhere else.

A scoped token needs the scopes `read:jira-user` and `read:jira-work`, plus `write:jira-work` to write. `verify` also needs `read:workflow:jira`, and for the board columns
`read:board-scope:jira-software`, `read:board-scope.admin:jira-software` and `read:project:jira`. An account that does not administer the project needs the _View (read-only) workflow_ permission.

## When a command fails

- **no Jira credentials found**: ask the developer to run the two commands above.
- **token expired or lacks a scope** (401): ask the developer for a new token. Do not retry.
- **a check of `verify` is `unreadable`**: Jira did not give the fact: a failure, not a pass. Give the developer the permission or the scope the remediation names.
- **a check is `not checked`** (`blocked` with `--json`): fix the check it names first.
- **not mode 0600**: ask the developer to run the `chmod 600` the message names.
- **rate limiting** (429, 503): the command already waited, up to 3 retries and 60 s. Try again later.
- **a write whose answer was lost** (network, 409, 5xx): it is not sent again. Do what the error says: a move is safe to run again; a creation or a comment is not before you look in Jira.
- **moved outside the workflow**: somebody dragged the ticket in Jira. Tell the developer the two statuses the message gives, and let them choose.

Requirements: bash, curl and jq.
