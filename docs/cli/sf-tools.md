# sf tools

Manage multi-account credentials for external services (Atlassian, Notion, Figma) used by advanced Claude Code skills.

## Usage

```bash
sf tools [subcommand] [options]
```

## Options

| Flag                   | Description                                  | Default |
| ---------------------- | -------------------------------------------- | ------- |
| `list`                 | Show all tools and their account count       | -       |
| `accounts <tool>`      | List accounts for a specific tool            | -       |
| `add <tool> <account>` | Add a new account for a tool                 | -       |
| `use <tool> <account>` | Set which account to use for current project | -       |
| `current`              | Show accounts used by current project        | -       |

## Examples

```bash
# List all available tools
sf tools list
```

```bash
# Add a new Atlassian account
sf tools add atlassian my-account
```

```bash
# Use a specific account for current project
sf tools use atlassian my-account
```

```bash
# Show current project accounts
sf tools current
```

## What `add` writes

The entry is `~/.claude/credentials/<tool>/<account>.env`, one `NAME=value` per line, readable by you only (mode 0600).

For `atlassian`, the account name is a label of letters, digits, `-` and `_` (an email is refused). `add` asks for your email, the API token (masked), its kind and your site, then reads the cloud id
from the site: `ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN`, `ATLASSIAN_TOKEN_KIND` (`scoped` or `classic`), `ATLASSIAN_SITE` and `ATLASSIAN_CLOUD_ID`.

An Atlassian, Notion or Figma entry written by an earlier version has other names (`ATLASSIANAPITOKEN`, `NOTIONAPITOKEN`, `FIGMAAPITOKEN`) and a wider mode, and no reader understands it: delete the
file and run `add` again.

`sf tools use jira <account>` records an `atlassian` account as the one the Jira adapter reads ([Connecting to Jira](/skills/tool-skills#connecting-to-jira)).

## See Also

- [CLI Commands](/cli/sf-new)
- [Getting Started](/getting-started/quick-start)
