---
name: sf-tool-jira
description: >-
  Jira adapter of the workflow: connection to a Jira Cloud project (`jira-cli.sh whoami`). Triggers on "jira ticket", "create jira subtask", "update jira status", "jira issue", "jira board", "jira
  credentials", "jira token".
---

# Jira Tool

Connection to Jira Cloud. **Board commands are not available yet**: Jira cannot be selected as the workflow tool, and `sf workflow use` refuses it. Never work around that with `curl` or another client;
tell the developer.

## Commands

```bash
.claude/skills/sf-tool-jira/jira-cli.sh whoami   # token kind, and whether the Jira project can be read
.claude/skills/sf-tool-jira/jira-cli.sh help
```

`whoami` reads the project key from `workflow.ticketKey.projectKey` of `.saasfoundry.json`; without it, it only checks that the credentials sign in. Run it from the project root.

## Credentials

The developer sets them up. Never read, print or write a credentials file or a token yourself: run `whoami` and report what it says.

```bash
sf tools add atlassian <account>   # writes ~/.claude/credentials/atlassian/<account>.env, mode 0600
sf tools use jira <account>        # records skillsAccounts.jira
```

`<account>` is a label of letters, digits, `-` and `_`, never an email. The first source that holds a token gives the whole set:

1. Environment (CI): `ATLASSIAN_SITE`, `ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN`, and `ATLASSIAN_CLOUD_ID` for a scoped token.
2. OS keychain: service `saasfoundry-jira`, account `<account>`. The secret is the same `KEY=VALUE` lines as an entry, or those names as one line of JSON.
3. The entry of `sf tools add atlassian`, refused unless its mode is 0600.
4. A `.env` at the project root, only when Git ignores it.

`ATLASSIAN_TOKEN_KIND` is `scoped` or `classic`; without it, a cloud id means scoped. A scoped token goes to `api.atlassian.com`, a classic one to `<name>.atlassian.net`, and nowhere else.

A scoped token needs the scopes `read:jira-user` and `read:jira-work`, plus `write:jira-work` for the board commands to come.

## When a command fails

- **no Jira credentials found**: ask the developer to run the two commands above.
- **token expired or lacks a scope** (401): stop and ask the developer for a new token. Do not retry.
- **not mode 0600**: ask the developer to run the `chmod 600` the message names.
- **rate limiting** (429, 503): the command already waited, up to 3 retries and 60 s. Try again later. A write answered 503 with no `Retry-After` is not sent again: check in Jira first.

Requirements: bash, curl and jq.
