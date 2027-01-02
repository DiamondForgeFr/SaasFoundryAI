# Tool Skills

**Tool skills** connect your project's AI agent to external services — library docs, ticket systems, design files, workspaces. They are installed on demand (`sf new` or
`sf update --add-modules <skill>`), and the ones that require authentication use SaaSFoundryAI's **multi-account credentials system** so you can flip between personal / client / work identities with
one command.

## Two flavours of tool skill

| Flavour           | Credentials                 | Switchable between accounts | Examples                                               |
| ----------------- | --------------------------- | --------------------------- | ------------------------------------------------------ |
| **Public API**    | None (anonymous tier)       | N/A                         | `sf-tool-context7`                                     |
| **Authenticated** | Per-service token / API key | Yes, via `sf tools use`     | `sf-tool-atlassian`, `sf-tool-notion`, `sf-tool-figma` |

Workflow adapters are a third category. GitHub Projects implements the complete v1 delivery contract. The Jira adapter [covers part of it](#what-works-on-jira-today). The Linear adapter is
experimental. Notion implements the complete v1 SRS backend, but is not a complete delivery-board adapter. See [Workflow System](/workflow/introduction) for the exact support matrix.

## Available tool skills

| Skill                                     | Use case                                      | Credentials                 |
| ----------------------------------------- | --------------------------------------------- | --------------------------- |
| [`sf-tool-context7`](#sf-tool-context7)   | Fresh library docs (React, NestJS, Prisma, …) | None — free public API      |
| [`sf-tool-atlassian`](#sf-tool-atlassian) | Jira issues + Confluence wiki                 | Atlassian email + API token |
| [`sf-tool-notion`](#sf-tool-notion)       | Notion workspace pages / databases            | Notion integration token    |
| [`sf-tool-figma`](#sf-tool-figma)         | Figma design files + metadata                 | Figma personal access token |

## Installing a tool skill

During project creation:

```bash
sf new
# When prompted:
? Select advanced skills
→ [x] sf-tool-context7 [free, no credentials]
→ [x] sf-tool-atlassian
# [Atlassian credentials prompted here]
```

After the fact:

```bash
sf update --add-modules sf-skill-atlassian \
  --atlassian-email you@example.com \
  --atlassian-api-token $ATLASSIAN_TOKEN \
  --atlassian-domain yourcompany.atlassian.net
```

`sf update` writes the skill directory, references it from the generated agent instructions, and stores credentials in the integration's user-level credentials directory. Secrets stay outside the
repository.

## Multi-account credentials

Authenticated tool skills use a **centralised credentials directory** — `~/.claude/credentials/<tool>/<account>.env` — so you can keep multiple accounts side by side:

```
~/.claude/credentials/
├── atlassian/
│   ├── work.env           # work@company.com
│   ├── client-acme.env    # consulting for ACME
│   └── personal.env
├── notion/
│   └── personal.env
└── figma/
    └── work.env
```

Each project's `.saasfoundry.json` points to the active account per tool:

```jsonc
{
  "skillsAccounts": {
    "atlassian": "work",
    "notion": "personal",
    "figma": "work"
  }
}
```

### The `sf tools` CLI

```bash
sf tools list                       # Which tool skills are installed and which account they use
sf tools accounts atlassian         # What accounts exist for Atlassian
sf tools add atlassian client-acme  # Register a new account (prompts for creds)
sf tools use atlassian client-acme  # Switch the current project to that account
sf tools current atlassian          # Echo the active account for Atlassian
```

No shell magic, no re-editing `.env` files by hand. One command to flip context.

See the [`sf tools` reference](/cli/sf-tools) for the full flag table.

### The credentials file is data

The Atlassian, Notion, Figma and Linear scripts read this file, they never run it. The token goes to `curl` on its standard input, so it shows neither in the process list nor under `bash -x`.

Write one `NAME=value` per line, with or without `export`. Quotes, backslash escapes, comments and spaces inside quotes read as in a shell. These no longer work, if you edited a file by hand:

- `$NAME`, `$(command)` and backticks are taken as they are written. To take a token from a password manager, export the variable before you call the script and leave it out of the file.
- Two assignments on one line, or a line that ends with `;`, stop the script with a message that names the variable.
- Only the variables of the tool itself (`ATLASSIAN_*`, `NOTION_API_*`, `FIGMA_API_TOKEN`, `LINEAR_*`) are read. Any other, such as `HTTPS_PROXY`, belongs in your environment.

### Arguments are data

The Atlassian, Notion, Figma, Linear and Context7 scripts send the text you give them as it is: quotes, backslashes, new lines, `$(command)` and accents reach the API unchanged, and nothing in them is
run. Your own shell still reads the line you type, so put a text that holds `$` or backticks between single quotes.

An argument that is itself JSON (`jira edit`, and the properties, schema and filter of the Notion script) must be valid JSON: otherwise the script stops and sends nothing.

Up to version 1.6.0, the Atlassian, Figma and Context7 scripts ran a crafted argument as Python code. `sf update` replaces them. If you edited one, the new script is beside yours as
`<script>.saasfoundry.new`: merge it.

## `sf-tool-context7`

Real-time, version-specific documentation for 1000+ libraries via the [Context7](https://context7.com) public API. **No credentials**, no account, no rate-limit beyond the anonymous tier.

**Auto-triggers** on questions like "how do I use `useEffect` in React 19?" or "show me the Prisma driver-adapter setup". Also triggers on the literal phrase "use context7".

**CLI**:

```bash
~/.claude/skills/sf-tool-context7/context7-cli.sh search "react"
~/.claude/skills/sf-tool-context7/context7-cli.sh docs reactjs/react.dev "useEffect"
~/.claude/skills/sf-tool-context7/context7-cli.sh docs prisma/prisma
```

Library IDs follow the `owner/repo` convention (no leading slash). When the agent isn't sure, it calls `search` first to resolve the ID, then `docs` for focused content.

**When NOT to use it**: plain JavaScript / TypeScript syntax, your project's internal code, or APIs so stable they do not need to be re-checked (e.g., `Array.prototype.map`).

## `sf-tool-atlassian`

Read and write access to Jira + Confluence via their REST APIs. Auto-triggers on `atlassian.net` URLs and on mentions of "Jira", "Confluence", "ticket", "sprint", "board", "epic", "wiki".

**Jira commands**:

```bash
atlassian-cli.sh jira projects
atlassian-cli.sh jira issue SW-123
atlassian-cli.sh jira search "project = SW AND status = 'In Progress'"
atlassian-cli.sh jira create SW Task "Summary" --desc "Details"
atlassian-cli.sh jira transition SW-123 31
atlassian-cli.sh jira comment SW-123 "Ready for review"
atlassian-cli.sh jira worklog SW-123 2h
```

**Confluence commands**:

```bash
atlassian-cli.sh confluence spaces
atlassian-cli.sh confluence pages <SPACE_ID>
atlassian-cli.sh confluence page <PAGE_ID>
atlassian-cli.sh confluence search "text ~ 'keyword'"
atlassian-cli.sh confluence create <SPACE_ID> "Title" "<p>Body</p>"
```

**Required credentials**:

```env
ATLASSIAN_EMAIL="you@example.com"
ATLASSIAN_API_TOKEN="ATATT..."
ATLASSIAN_SITE="yourcompany.atlassian.net"
ATLASSIAN_CLOUD_ID="00000000-0000-0000-0000-000000000000"
```

Generate the API token at https://id.atlassian.com/manage-profile/security/api-tokens. `sf tools add atlassian <account>` writes these for you ([`sf tools`](/cli/sf-tools#what-add-writes)).

**Where it shines**: multi-project consultancies where you context-switch between client Jiras several times a day. `sf tools use atlassian <client>` flips the skill's identity in a single command, no
browser sign-in ritual.

## `sf-tool-notion`

Notion workspace access for pages, databases, and comments. Auto-triggers on `notion.so` URLs and on mentions of "Notion", "workspace", "page", "database".

Three typical flows:

- **Read a page**: auto-triggered when you paste a Notion URL
- **Query a database**: search by property, filter, fetch rows
- **Create a page**: useful for auto-drafting release notes from ticket commits

**Required credentials**:

```env
NOTION_API_TOKEN="secret_..."
```

Create a Notion integration at https://www.notion.so/my-integrations, then share the target pages/databases with that integration.

**Gotcha**: Notion's permission model is opt-in — an integration can only read / write pages that have been explicitly shared with it. If a command fails with "object not found", the page likely was
not shared.

**Also the default SRS backend** : the same integration token powers the [SRS module](/modules/srs), where Notion is the V1 backend for Epic / FR page hierarchies. Confluence and local-markdown
backends are on the roadmap. See the [SRS lifecycle](/srs/lifecycle) and [walkthrough](/srs/walkthrough) for how this plays with the drafting workflow.

## `sf-tool-figma`

Read-only access to Figma files + frames + metadata. Auto-triggers on `figma.com/file/...` URLs.

Typical uses:

- Fetch a frame's size / colour tokens / text content to implement it accurately in React
- Resolve a component's auto-layout into Tailwind classes
- Extract design tokens for a design-system migration

**Required credentials**:

```env
FIGMA_API_TOKEN="figd_..."
```

Generate the personal access token under Figma → Settings → Personal access tokens.

**Limitation**: the skill is read-only. It does not edit Figma files back.

## Workflow tool skills

One workflow tool skill is installed per project, chosen at `sf new` time:

| Board tool      | Skill / responsibility              | Authentication           | Availability                         |
| --------------- | ----------------------------------- | ------------------------ | ------------------------------------ |
| GitHub Projects | `sf-tool-github-projects`           | `gh auth login`          | Complete v1 workflow                 |
| Jira            | `sf-tool-jira`                      | Atlassian API token      | [In part](#what-works-on-jira-today) |
| Linear          | `sf-tool-linear`                    | Linear API key           | Experimental, not selectable yet     |
| Notion          | SRS backend, not a workflow adapter | Notion integration token | Complete v1 SRS backend              |

::: info What ships today

`sf-tool-github-projects` is the reference implementation of the complete delivery workflow. Jira creates tickets and moves them through it, milestones included. Linear remains experimental: its
adapter does not declare its [contract](/workflow/github-integration#the-adapter-contract) yet, so `sf workflow use` and `sf new --tracker` refuse it. Notion is production-ready for the SRS lifecycle,
but that does not make it a complete status-board adapter.

:::

These skills are **not opt-in** in the same way as `sf-tool-context7` — they are the plumbing `sf-workflow` relies on to move tickets across statuses, create sub-issues, post test-plan comments, and
open PRs from the CLI. You do not call them directly; `sf-workflow` calls them for you.

The `sf-tool-github-projects` CLI is worth reading even if you never invoke it yourself — it links native sub-issues, reports every child whose project-board Status is not `Done`, and gives
`sf-workflow` the data used for parent completion guards and Epic status roll-up.

Its `SKILL.md` stays a short command reference: the lifecycle (statuses, and who takes a pull request out of draft) belongs to `sf-workflow`, and the label catalogue to
`.claude/docs/github-labels.md`. Each fact has one owner, as the [writing standard](/skills/creating-skills) asks of every skill.

See [GitHub Integration](/workflow/github-integration) for how the skill talks to Projects V2.

## Connecting to Jira

The Jira adapter connects to a Jira Cloud project. Jira can be the workflow tool of a project: [`sf workflow use`](/cli/sf-workflow#setting-up-a-jira-project-use) sets it up.

### What works on Jira today

A ticket goes through the whole workflow, from its creation to Done, with the same guards as on GitHub Projects. The code stays on GitHub.

| What you do                                                                 | On Jira                                                                                                                                  |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Read and list tickets, comment, set the complexity                          | Works: `status`, `next`, `get-ticket`, `list`, `comment`, `retag`                                                                        |
| Move a ticket, with its guards, and roll its parent up                      | Works: `update-status`                                                                                                                   |
| Open the pull request of a ticket and take it out of draft                  | Works: `create-pr`, `ready-pr`                                                                                                           |
| See that a ticket was dragged in Jira                                       | Works: `status` and `next` say so                                                                                                        |
| Create a ticket, a sub-task or an Epic                                      | Works: `create-ticket`, `create-subtask`, `create-epic`. See [creating a ticket](#creating-a-ticket)                                     |
| Create the Epic and the Stories of an SRS version (`sf srs spawn`)          | Works, `--milestone` included. See [Stories from the SRS](#stories-from-the-srs)                                                         |
| Put a ticket under an Epic, or take it out                                  | Works: `link-subtask`, `unlink-subtask`. See [the parent of a ticket](#the-parent-of-a-ticket)                                           |
| Edit the title or the description of a ticket                               | Works: `edit-ticket`. See [editing a ticket](#editing-a-ticket)                                                                          |
| Read the releases of the project and their open tickets                     | Works: `milestone list`, `show`, `scope`, `open-tickets`, `of`. See [reading the releases](#reading-the-releases)                        |
| Create a milestone, put a ticket in it, release lines that wait for one     | Works: `milestone create`, `assign`, `associate`, `readiness`, and `--milestone` at a creation                                           |
| Rewrite a Story after its FR changed (`sf srs resync-story`)                | Works. A Story whose description holds an image, a mention or a panel gets a comment instead                                             |
| Spikes: `create-ticket spike`, `spike`, `decide`                            | Works, once the project has a type for them. See [spikes on Jira](#spikes-on-jira)                                                       |
| File a shared dependency blocker (`sf security ticket`), and follow its fix | Works. See [what differs on Jira](/cli/sf-security#on-jira)                                                                              |
| Turn a ticket into a spike (`spike convert`)                                | Not yet: open a spike that links to it                                                                                                   |
| Mark a ticket `ui` and record the validation of its mockup                  | Works: `--ui`, `set-ui`, `clear-ui`, `record-ui-validation`. See [the mockup of a ticket](#the-mockup-of-a-ticket)                       |
| Make a label (`label ensure`)                                               | Works: Jira makes a label when a ticket first takes it, so the answer is `already`                                                       |
| Move a ticket by itself when its pull request leaves draft or is merged     | Works once you install the job. See [pull requests that move tickets](#pull-requests-that-move-tickets). Without it, run `update-status` |

`workflow-cli.sh` refuses a command that is not there yet with exit `2`, names what is missing, and sends nothing to Jira.

### Signing in

```bash
sf tools add atlassian my-account   # the label of the account, never an email
sf tools use jira my-account        # records skillsAccounts.jira
.claude/skills/sf-tool-jira/jira-cli.sh whoami
```

`whoami` prints the token kind, where the credentials came from, and whether the project of `workflow.ticketKey.projectKey` can be read. It prints no site, email, account id or name.
`jira-cli.sh credentials` only says which source holds them and whether it can be used: it calls nothing and does not open the keychain. [`sf status`](/cli/sf-status#configuration) reports the same,
and with the network runs `whoami` then `verify`.

The site, the email and the token stay outside the repository. The first of these that holds a token gives the whole set:

1. The environment, which is how CI passes secrets: `ATLASSIAN_SITE`, `ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN`, and `ATLASSIAN_CLOUD_ID` for a scoped token.
2. The OS keychain: service `saasfoundry-jira`, account `<account>`. The secret is the `KEY=VALUE` lines of an entry, or the same names as one line of JSON (the macOS Keychain Access form holds one
   line).
3. The entry of `sf tools add atlassian`, refused unless its mode is 0600.
4. A `.env` at the project root, only when Git ignores it.

A scoped token goes to the Atlassian gateway (`api.atlassian.com`) with the cloud id, and needs the scopes `read:jira-user` and `read:jira-work`, and `write:jira-work` to write. A classic token goes
to `<name>.atlassian.net`. The token is sent to no other host, no redirect is followed, and it never appears in a command line or in the output.

A request answered 429 is retried, up to 3 times and 60 s in all. A 503 is retried the same way for a read; a write is sent again only when Jira asks for it with `Retry-After`, since it may already
have been applied. A creation, a move and a comment are never sent again after a 503. An edit is sent once, even after a 429: sent later, it could replace what somebody saved meanwhile.

### Checking the project

`workflow.jira` of `.saasfoundry.json` says which Jira status and which issue type, by id, stand for each one of the workflow. [`sf workflow use`](/cli/sf-workflow#setting-up-a-jira-project-use)
writes it; `sf workflow validate` checks its shape. `jira-cli.sh verify` then reads the Jira project and says whether it can carry the workflow. It writes nothing in Jira.

```bash
.claude/skills/sf-tool-jira/jira-cli.sh describe   # the ids of the issue types and statuses, as JSON
.claude/skills/sf-tool-jira/jira-cli.sh verify     # add --json for a report a program reads
```

The logical types may share a Jira type, except three: `sf-epic`, `sf-spike` and the sub-task type each have their own. A spike has rules of its own (no branch, no review), and one that shared the
type of a story would be read as a story. If the project has no type to spare, leave `sf-spike` out of `workflow.jira.types`: `verify` warns, nothing else changes, and no spike can be created in Jira.

`describe` gives each issue type its `translatedName`, the name Jira shows, in whatever language that is. It helps you tell a story from a task. `sf workflow use` proposes a type of the same name, or
of its French name, and you confirm it: nothing else compares it.

Done is the status of the workflow named `Done`, or the last one when none has that name. It must be in the Done category of Jira, and the statuses before it must not. A status after it, such as
`Cancelled`, may be in that category or not.

`verify` checks the permissions of the account, the issue types and their level, that every mapped status is in the workflow of every mapped type, that every move of the workflow has a transition, the
start status, the Done category, the required fields, Fix versions and the board columns. Each check passes, warns or fails, and says what to change in Jira. A fact Jira refuses to give is never a
pass. It exits `0` when no check fails, `2` when one does and `1` when it could not run.

About releases, `verify` also warns, and does not fail, when:

- an open ticket has several Fix versions that are not archived, or several that all are. It names 20 tickets at most. It reads the first 1,000 open tickets that have a Fix version, and says when
  there are more;
- in a company-managed project, the create screen of the sub-task type lacks `fixVersions`. A team-managed project never lists that field and accepts it, so only its Releases feature is checked;
- the account has neither the **Administer projects** permission, nor **Administer Jira**. Creating a version, linking its SRS page and acknowledging its open work need one of the two.

`verify` never turns the Releases feature on.

It needs more access than `whoami`:

- an account that does not administer the project needs the **View (read-only) workflow** project permission;
- a scoped token also needs `read:workflow:jira` (in beta at Atlassian), and `read:board-scope:jira-software`, `read:board-scope.admin:jira-software` and `read:project:jira` for the board columns. Its
  write scope cannot be read without writing, so `verify` always warns about it.

### What a creation needs

[`sf workflow use <template> --create-project`](/cli/sf-workflow#creating-the-jira-project-use-create-project) creates the Jira project of a workflow, once you typed its key on your terminal. Add
`--dry-run` to check that it can, and to see the calls it would send: it then only reads, and writes nothing in Jira or on your machine. It runs `jira-cli.sh provision`, which refuses to create
anything when you call it yourself.

A new project takes a key of 2 to 10 capital letters and digits, and the statuses of the Solo or the team preset, in their order. For other statuses, create the project in Jira yourself, then map it
with [`sf workflow use`](/cli/sf-workflow#setting-up-a-jira-project-use).

The name takes 80 characters at most. It may hold a dot, as in `Node.js app`, but no URL, Jira site, email or token.

Two accounts take part, on the same Jira site:

- **The setup account**, named by `--account`, needs the **Administer Jira** permission. It is read from the OS keychain or from its entry, never from the environment or a `.env`, so a daily token
  cannot take its place unnoticed. Its scoped token needs `read:jira-user`, `read:jira-work`, `manage:jira-project` and `manage:jira-configuration`.
- **The daily account**, `skillsAccounts.jira`, runs the project afterwards. It must be another one: the command refuses the same label, and warns when both hold the same token.

The command signs in with both accounts, compares their sites, reads the permission of the setup account, then asks Jira whether the key and the name are free. A key can be held by a project you
cannot see, by a project that was renamed, or by one in the trash. It exits `0` when a creation could start, `2` when something is refused, with what to do, and `1` when Jira gave no answer. Jira
cannot judge the calls themselves before the project exists.

### Reading and writing the text of a ticket

```bash
.claude/skills/sf-tool-jira/jira-cli.sh get-ticket PROJ-12          # title and description, as Markdown
.claude/skills/sf-tool-jira/jira-cli.sh get-ticket PROJ-12 --json   # the state, labels, status and every comment too
.claude/skills/sf-tool-jira/jira-cli.sh comment PROJ-12 report.md   # or - to read the text on stdin
.claude/skills/sf-tool-jira/jira-cli.sh normal-text report.md       # the text as Jira will give it back; - reads stdin
```

You write Markdown, and the adapter converts it to the format of Jira (ADF) and back. Headings, lists, code, bold and `http`, `https` or `mailto` links keep their formatting. A table is a block of
code in Jira, and is read back as the table you wrote. Everything else stays text: `@name` notifies nobody. What somebody else wrote in Jira is read the same way: a mention gives `@someone`, a file
gives `[attachment]`.

Some texts come back written another way: `* one` as `- one`, a tab as four spaces, `[address](address)` as the address, a link to a Jira issue as its key, a table in a fence with no language as the
table alone, an indented table inside a fence. `normal-text` prints that form. A program that has to recognise its own text later writes the text as it is, and compares the normal form of both: the
normal form itself has lost links. The command needs no credentials and calls nothing. It exits `2` when the text is not UTF-8, or passes 32,767 characters once converted.

`get-ticket --json` gives every comment, or exits `1` and prints nothing. That is the case when a page cannot be read, or when a comment is deleted while it reads: run it again. It never names who
wrote a comment, only whether it counts: `authorAssociation` is `MEMBER` for a person with an Atlassian account, `NONE` for an app, a customer or nobody. Nor does it give the address of the ticket. A
status the workflow does not map gives `not mapped: <id>`, with the id of the Jira one.

`comment` needs the _Add comments_ permission, and the scope `write:jira-work` for a scoped token. It sends one comment, never a mention, and these cases differ from GitHub:

| What happens                                                 | What the command does                                                                                                   |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| The text passes 32,767 characters once converted             | Sends the whole text as one block of code, which costs less, and says so                                                |
| It is still too long                                         | Exits `2` and sends nothing: shorten it, or link to a page that holds the detail                                        |
| It is empty, holds a NUL or is not UTF-8                     | Exits `2` and sends nothing                                                                                             |
| The project is a service desk, or of a kind it does not know | Exits `2` and sends nothing, since customers could read the comment: write it in Jira yourself, as an internal note     |
| Jira refuses it                                              | Exits `1`, and says that nothing was recorded and why                                                                   |
| Jira's answer is lost (network, timeout, 409, 5xx, a signal) | Exits `1`, and says that it does not know. It never sends the comment again: read the ticket before you run the command |

### Editing a ticket

```bash
.claude/skills/sf-workflow/workflow-cli.sh edit-ticket PROJ-12 --title "Export an invoice as PDF"
.claude/skills/sf-workflow/workflow-cli.sh edit-ticket PROJ-12 --body-file story.md   # or - to read the text on stdin
```

The new text replaces the whole description. The command reads the ticket, sends one change, then reads the ticket again. The parts your text does not change stay as Jira holds them, with their links
and colours. It needs the _Edit issues_ permission, and the scope `write:jira-work` for a scoped token.

| What happens                                                                                                                                                        | What the command does                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The description holds an image, a file, a mention, a panel, a table made in Jira, a card, a status…                                                                 | Exits `2`, names what it found, and changes nothing: Markdown cannot say it, so a rewrite would destroy it. Edit it in Jira, or leave a comment                                                                  |
| Somebody typed marks of Markdown in the description in Jira: a line of three backticks, or paragraphs that start with `1.` and `2.`. Or two lists follow each other | Exits `2` with the kind `markdown`, and changes nothing: written again, the text below would become code, or the paragraphs, or both lists, one list. Take the marks out in Jira, or put words between the lists |
| The text is empty, is not UTF-8 or passes 32,767 characters once converted, or the title passes 255                                                                 | Exits `2`. Nothing was sent                                                                                                                                                                                      |
| `--if-revision <revision>` is given, and the ticket has another one                                                                                                 | Exits `2` and changes nothing: somebody edited the ticket since `get-ticket --json` gave that `revision`. Comments and moves do not change a revision                                                            |
| `--check` is given                                                                                                                                                  | Makes every check, the read of the ticket included, and writes nothing. A line `Loses: …` names what the new text could not keep                                                                                 |
| The ticket holds that text already                                                                                                                                  | Says so and sends nothing                                                                                                                                                                                        |
| The replaced text was in italics, coloured, underlined or centred, or its link leads to an address the new text cannot say                                          | Rewrites it, and says what is lost. The history of the ticket keeps the old text                                                                                                                                 |
| Jira refuses the change, or answers 429                                                                                                                             | Exits `1`, and says that nothing was rewritten and why. A 400 or a 413 is about the text: change it before you try again                                                                                         |
| Jira's answer is lost (network, timeout, 409, 5xx)                                                                                                                  | Never sends it again. It reads the ticket: exit `0` when it holds the new text, else exit `1`, which says that the outcome is not known                                                                          |

**Jira has no lock.** It cannot be asked to write only if nothing changed. If somebody saves the same ticket in the instant between the read and the write, usually less than a second, their text is
replaced and nothing tells you. The history of the ticket in Jira keeps it.

A link to an issue is given back as `[its text](PROJ-7)`: the site is not printed. Leave it so in your text, here, in a new ticket or in a comment: it is sent as a link to that issue. The key alone,
`PROJ-7`, stays plain text.

`get-ticket --json` lists what blocks an edit in `bodyLocked`, and has no such field when nothing does.

### Spikes on Jira

A [spike](/workflow/github-integration#spikes-the-sf-spike-type) works as on GitHub, from its creation to its decision and its revival. Three things are particular to Jira:

- **Closing is a move to Done.** The reason (completed, or not planned) is kept with the last guarded move, in a property of the ticket that Jira does not show. The resolution of Jira is not written.
- **A closing may go through other statuses.** When the Jira workflow has no transition from where the spike is to Done, the command goes through In progress and says so. A revival does the same.
- **A revision counts when its author has an Atlassian account.** One written by an app, a customer of a service desk or an anonymous visitor is left out. When one of these edits a revision that a
  person wrote, the commands stop and name the comment: a person of the team puts back what was changed and saves it.
- **`spike search` can miss a spike a colleague created a moment ago**, since the search of Jira can be late by seconds to minutes. The spikes this clone created in the last hour are always found.
  Before you open a spike for an idea, ask the team, or search again a few minutes later.

Anyone may type words in a comment or a description, in the editor of Jira. If that touches the line that opens a revision, the first lines of its decision, or the line that ties a ticket to its
spike, the commands stop and say which line to put back. They never take it for another decision, nor create a second ticket. A line break or bold inside that last line changes nothing: the ticket is
still recognised.

The title of a ticket holds 255 characters, one less than on GitHub.

### Listing tickets

```bash
.claude/skills/sf-tool-jira/jira-cli.sh list "In progress"                  # the tickets of the project; without a status, all of them
.claude/skills/sf-tool-jira/jira-cli.sh list-incomplete-children PROJ-4     # the children of a ticket that are not finished, as JSON
```

A child is finished when its status is in the Done category of Jira, whatever its name: one in `Cancelled` counts as finished if you put that status in the category. A child in another project counts
too, under its own key.

The search of Jira can be late, by seconds to minutes. `list` shows what it holds. `list-incomplete-children` asks Jira to read each child again, so one just finished or just reopened is right, and it
counts the tickets this clone created in the last hour. One case stays: a ticket just moved under an Epic, or just created there by somebody else, may not be listed yet, so wait a few minutes before
you close that Epic or its last open ticket.

Jira also hides the tickets the account may not see: give the account of the token the right to browse the whole project. A sub-task it may not read can still be named by its parent. It then stays in
the list with the status the parent gives, until it is finished. An open child in an archived project is not listed and does not hold its parent, since the search of Jira leaves archived projects out.

When a page of the search cannot be read whole, both commands exit `1` and print no list, not even the part that was read. They stop after 50 pages, which is about 5,000 tickets: name a status to
`list` in a larger project.

### Reading the releases

A milestone is a version of the Jira project, and a ticket is in it by its Fix version.

```bash
.claude/skills/sf-workflow/workflow-cli.sh milestone list                    # the open versions; --state closed or all, --json
.claude/skills/sf-workflow/workflow-cli.sh milestone show v1.6.0             # state, progress, date, description
.claude/skills/sf-workflow/workflow-cli.sh milestone scope v1.6.0            # every ticket, open or closed
.claude/skills/sf-workflow/workflow-cli.sh milestone open-tickets v1.6.0     # the tickets that are not finished; --json
.claude/skills/sf-workflow/workflow-cli.sh milestone of PROJ-12              # the version of a ticket, and nothing when it has none
.claude/skills/sf-workflow/workflow-cli.sh milestone create v1.6.0           # --description, --due, --version <page>
.claude/skills/sf-workflow/workflow-cli.sh milestone assign PROJ-12 v1.6.0   # moves it from the version it has
```

`create`, `associate` and `readiness --acknowledge` need the _Administer projects_ permission, or _Administer Jira_, and the scope `manage:jira-project` for a scoped token. The SRS pages and the
acknowledgements are kept in a property of the project, which Jira shows nowhere. Release and archive a version in Jira itself.

A version is open until it is released or archived. A ticket is open while its status is outside the Done category, whatever its resolution. Write a name as Jira has it, capitals included.

**One version per ticket.** `milestone of` exits `2` and names them when a ticket has several: keep one in Jira. An archived version does not count beside another one, since Jira keeps it on the
ticket until it is no longer archived.

**`open-tickets` gives the whole list or none.** The search of Jira can be late, so each ticket is read again, and so is each one this clone created in the last hour. The command then asks Jira how
many tickets the version has. When that is more than it found, it exits `1` and prints no list: a ticket was just added, or your account cannot see it. Try again in a minute, then use an account that
sees the whole project. It also waits, for up to 15 minutes, while a ticket this clone sent may exist and was not found.

**What it can miss.** Only that count tells of a ticket somebody put in the version from another machine, or in Jira, a moment ago. If the count is late too, the ticket can be missing for some
minutes, with no notice. Before a release, wait a few minutes after the last change and run the command again. The progress `list` and `show` print is what Jira counts, and can be late as well.

### Creating a ticket

```bash
.claude/skills/sf-workflow/workflow-cli.sh create-epic "Billing - v1.0.0"
.claude/skills/sf-workflow/workflow-cli.sh create-ticket story "Export an invoice" --body-file story.md --complexity low
.claude/skills/sf-workflow/workflow-cli.sh create-subtask PROJ-4 "Add the export button" --type task
```

The rules of `workflow-cli.sh` run first, as on GitHub, so `jira-cli.sh` called on its own refuses, with exit `2`. The account needs the _Create issues_ permission, and the scope `write:jira-work` for
a scoped token. The Jira type of a child depends on its parent, read from the ids of `workflow.jira`:

| The parent is                   | The new ticket is                                               |
| ------------------------------- | --------------------------------------------------------------- |
| An Epic                         | A ticket of the type you ask for                                |
| A story, a task or an issue     | A Jira sub-task, which keeps the type you ask for in a property |
| A sub-task                      | Refused with exit `2`: a sub-task has no children in Jira       |
| Of a type `workflow.jira` lacks | Refused with exit `2`, with the id of that type                 |

The adapter sends the ticket once, with two properties: `sf` (its type, and a random number) and `sf.workflow` (its first status, as a move records it). It prints the key as soon as Jira gives it,
then reads the ticket back.

| What happens                                                                                             | What the command does                                                                                                 |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| The title is empty or passes 255 characters, the text passes 32,767 once converted, a type is not mapped | Exits `2`. Nothing was sent                                                                                           |
| `--milestone` or `--ui` on an Epic                                                                       | Exits `2`: put the Epic in a milestone once it exists, with `milestone assign`. An Epic goes to no review             |
| `--milestone` names no version of the project, or an archived one                                        | Exits `2`. Nothing was created                                                                                        |
| The parent is not found, or the command is not well written                                              | Exits `1`. Nothing was created                                                                                        |
| Jira refuses it, for a field the project requires for example                                            | Exits `1`, names the fields, and says that nothing was created                                                        |
| Jira's answer is lost (network, timeout, 409, 5xx)                                                       | Never sends the ticket again. It looks for it by its random number for about 30 seconds, and goes on when it finds it |
| The ticket is not found either                                                                           | Exits `1` with no key: a ticket may exist. Look in Jira before you run it again                                       |
| The ticket exists and is not whole                                                                       | Exits `1` with the key of the ticket, what is wrong, and the command that finishes it. Do not create it again         |
| The command is stopped                                                                                   | Exits `1`: with the key when Jira's answer came, and with no key when it was lost, since a ticket may then exist      |

The key and the id of each ticket are noted in `.git/saasfoundry/jira-created`, for all the worktrees of the clone, and count for an hour, since the search of Jira does not know a new ticket at once.
The file holds no site, account or title. When it cannot be written, the creation says so: look in Jira before you close the parent of that ticket. When it cannot be read, when Git does not open the
clone, or when one of its lines is not `<id> <key> <time>`, `list-incomplete-children` exits `1` and says what to do, so the parent stays open. A ticket made in another clone, or by hand in Jira, is
not in that file: for some minutes the search can miss it, so look in Jira before you close its parent. The same goes for a ticket of this clone when the clock was set forward by more than an hour
after its creation: its line then reads as old, with no notice.

`add-to-project` changes nothing: a Jira ticket is always in its project. It prints the status the ticket has.

### The mockup of a ticket

[The UI mockup gate](/guide/workflow-system#the-ui-mockup-gate) works as on GitHub: `create-ticket … --ui` or `set-ui` puts the label `ui`, and `update-status` refuses the ticket on its way to your
review until the validation of its mockup is recorded.

```bash
.claude/skills/sf-workflow/workflow-cli.sh set-ui PROJ-12
.claude/skills/sf-workflow/workflow-cli.sh record-ui-validation PROJ-12 --mockup docs/mockups/login.html --approved-by "Ada Lovelace"
```

- **The marker.** Jira keeps `ui`, `UI` and `Ui` as three labels. Each is the marker, and `clear-ui` removes them all.
- **The record** is the property `sf.ui-validation` of the ticket, which Jira does not show on its page. A comment shows the same facts to people, and the guard never reads it: editing or deleting
  that comment changes nothing. The latest record replaces the one before.
- **When something fails.** The record is saved and read back first, then the comment is sent. With no confirmed record the command exits `1` and sends no comment: run it again. With a record and no
  confirmed comment it exits `0`, and gives you the text to add by hand.
- **A service desk project** gets no record, with exit `2`, since customers could read the comment.
- **A property that cannot be read**, or that lacks a field, keeps the ticket out of the review. Record the validation again.

Whoever may edit a ticket in Jira can write that property too, as whoever may comment on a GitHub issue can write the comment the guard reads there.

`workflow-cli.sh label ensure <label>` creates nothing: it answers `already`, and exits `2` for a label Jira cannot hold, with a space or more than 255 characters.

### Stories from the SRS

`sf srs spawn` works as on GitHub: it creates the Epic of a version and one Story for each FR, and a second run creates only what is missing. Before it creates anything, it converts every text for
Jira. A text that Jira cannot hold stops the run with exit `2`, and the FR is named.

**A run never creates a ticket twice**, even when the first run was cut or an answer was lost. The search of Jira knows a new ticket only after some time, so the clone keeps two notes in
`.git/saasfoundry`: the tickets it created (`jira-created`), and the ones it sent and got no answer for (`jira-sent`, one file for each, which holds only the time).

| What happens                                                              | What `spawn` does                                                                                                                                                                  |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Story exists and the search does not show it yet                        | Finds it from the note, and reuses it                                                                                                                                              |
| Jira never said whether it created a ticket, and the search has no answer | Exits `10` and creates nothing. Run it again some minutes later. You can remove the file the message names once a search in Jira shows the ticket, or if the ticket is not in Jira |
| The same, 14 minutes after the ticket was sent                            | Believes the search                                                                                                                                                                |
| An FR got another id since its Story was created                          | Finds the Story through its Epic, which links the page of the FR, and reuses it                                                                                                    |
| A Story that exists has no complexity label, and its FR states a level    | Names it at the end, with the command that sets the label. It writes nothing                                                                                                       |
| A page of the search fails, or Jira gives a ticket in part                | Exits `10` and creates nothing                                                                                                                                                     |
| A Story has no parent                                                     | Links it under the Epic                                                                                                                                                            |
| A Story is under another Epic                                             | Exits `10` and names it. It is never moved                                                                                                                                         |

These notes belong to one clone. If somebody spawns the same version from another clone, or creates its Stories by hand, wait some minutes before you spawn it. A Story under no Epic whose FR got
another id is not found: put it under its Epic first. For now, a duplicate that is closed in Jira still counts as a ticket of its FR: delete it, or take the FR page out of its text.

### The parent of a ticket

`workflow-cli.sh link-subtask <epic> <ticket>` puts an existing ticket under an Epic, and `workflow-cli.sh unlink-subtask <epic> <ticket>` takes it out. Each reads the ticket, sends one change and
reads the ticket again. They need the _Edit issues_ permission.

| What happens                                       | What the command does                                                                                                                        |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| The ticket is already where you ask                | Says so and sends nothing                                                                                                                    |
| The ticket is under another Epic                   | Exits `2` and names that Epic, with the two commands that move it when the new parent can take it. It is never moved without being taken out |
| The parent is not an Epic                          | Exits `2`: Jira puts an existing ticket under an Epic only. `create-subtask` creates a sub-task                                              |
| The parent is not there                            | Exits `1`, like any ticket that cannot be read, and changes nothing                                                                          |
| The ticket is a sub-task                           | Exits `2`: Jira keeps no sub-task without a parent. Move it in Jira                                                                          |
| Jira refuses the change                            | Exits `1`, names the ticket, says why, and gives the command that finishes                                                                   |
| Jira's answer is lost (network, timeout, 409, 5xx) | Reads the ticket, which says whether the change was made. The same command is safe to run again                                              |

### Moving a ticket

A move goes through `workflow-cli.sh update-status`, which runs the guards first. `jira-cli.sh update-status` called on its own refuses, with exit `2`, and names the command to run. It needs the
_Transition issues_ and _Edit issues_ permissions, and the scope `write:jira-work` for a scoped token.

The adapter reads the ticket, sends one transition, reads the ticket again, and only then says that the move was made. It records the move in a property of the Jira issue, `sf.workflow`: the status,
the date, and `workflow-cli`. A ticket whose status is not the recorded one was moved outside the workflow, by a drag on the board or an automation. A move by hand then goes on with a notice, since
the guards ran; a move made by the sync of a pull request is refused. To accept the status a ticket has, run `update-status` to that same status: nothing moves, and the record is written.

Anyone who can edit the issue can edit that property. It shows accidents and automations; it does not stop somebody who wants to forge it.

| What happens                                               | What the command does                                                                                                       |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Several transitions lead to the status                     | Takes one that asks for no field, the lowest id first                                                                       |
| Every one asks for a field, a resolution for example       | Sends nothing and names the fields. It never makes up a value: fill the field in Jira, or take it off the transition screen |
| No transition leads there                                  | Sends nothing. The workflow of the project has none, or the account may not move tickets: run `verify`                      |
| Jira refuses the move                                      | Says that nothing moved and why                                                                                             |
| Jira's answer is lost (network, timeout, 409, 5xx)         | Never sends the move again. It reads the ticket; if it is elsewhere, it says that the outcome is not known                  |
| Another person or an automation moves the ticket meanwhile | Exits `1` and records nothing                                                                                               |
| The move was made and its record was not                   | Exits `1`. The same command, run again, only writes the record                                                              |

An error says first what became of the ticket, then why, then the command to run next. Running it again is safe: it reads the ticket first. If Jira refuses the record each time (403), the account
lacks _Edit issues_, or the status forbids every edit (its workflow property `jira.issue.editable`): the ticket is where you moved it, and it reads as moved outside the workflow until that is fixed in
Jira.

### Pull requests that move tickets

A job on GitHub can move the ticket for you: to In review when its pull request leaves draft, to Done when it is merged. It runs `workflow-cli.sh sync-pr-review`, so the guards run too. It is not
installed unless you ask, because it needs a Jira token in the secrets of GitHub.

::: warning Anybody who can push a branch can read that token

GitHub gives [everybody with write access to a repository](https://docs.github.com/en/actions/reference/security/secure-use) read access to the secrets of its Actions: a branch with a changed workflow
is enough. GitHub hides a secret in the logs, but does not guarantee it. Install the job only if you would give that token to everybody who can push.

:::

**To install it**, run `sf workflow use <template>` on a terminal and answer the question it ends with, or add [`--pr-listener`](/cli/sf-workflow#the-job-that-follows-pull-requests). Then, in each
repository that got `.github/workflows/pr-review-sync.yml`:

1. **Take the right token.** Create an [API token with scopes](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/) for Jira: `read:jira-user`,
   `read:jira-work` and `write:jira-work`, and no other. Create it with an account made for this, which may browse, edit and move the tickets of this project only: a token can do what its account can.
   A classic token opens everything its owner can do in Jira and Confluence, so avoid it. A
   [service account](https://support.atlassian.com/user-management/docs/manage-api-tokens-for-service-accounts/) can hold a scoped token too; we have not tried one here.
2. **Set the secrets.** Each command asks for the value. Never type a token on a command line, where the history of the shell keeps it.

   ```bash
   gh secret set ATLASSIAN_EMAIL
   gh secret set ATLASSIAN_API_TOKEN
   ```

   For a scoped token:

   ```bash
   gh secret set ATLASSIAN_CLOUD_ID
   ```

   For a classic token, the site instead of the cloud id, such as `your-domain.atlassian.net`:

   ```bash
   gh secret set ATLASSIAN_SITE
   ```

3. **Commit the file** and bring it to the branch your pull requests target.
4. **Note the end of the token.** It lasts a year at most. Atlassian also revokes a personal token that is
   [not used for 90 days](https://support.atlassian.com/atlassian-account/docs/what-happens-to-inactive-api-tokens/). Create a new one, then set the secret again.

The secrets reach the one step that moves the ticket. The token of GitHub in that job only reads. The job prints no secret and no ticket title.

**What to turn off in Jira.** Two robots must not move the same ticket. Look for these three, and turn off the ones that change a status:

- **An automation rule** (or flow) started by [a pull request, a branch or a commit](https://support.atlassian.com/cloud-automation/docs/jira-automation-triggers/). Turn it off in the list of the
  rules.
- **A trigger on a transition** of the workflow, such as "Pull request merged". It exists in
  [company-managed projects only](https://support.atlassian.com/jira-cloud-administration/docs/configure-workflow-triggers/), and
  [ignores the conditions and the permissions](https://support.atlassian.com/jira-cloud-administration/docs/understand-workflow-triggers/) of the transition.
- **[Smart Commits](https://support.atlassian.com/jira-software-cloud/docs/process-issues-with-smart-commits/)**: `PROJ-12 #done` in a commit message moves the ticket. It is
  [an option of each linked repository](https://support.atlassian.com/jira-cloud-administration/docs/enable-smart-commits/).

We read these in the pages of Atlassian and did not try them. The sign to look for is always the same: a ticket that moved with no record of the workflow. The job then refuses to move it and names
both statuses. Turn off what moved it, then do what the run prints: it depends on where the ticket stood in the workflow. A ticket sent to Done before its tests goes back, and follows the workflow.

| The run says                              | What to do                                                                                                                         |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| These Actions secrets are not set         | Set the ones it names, then run the job again                                                                                      |
| The token expired or lacks a scope (401)  | It ended, was revoked, lacks one of the three scopes, or does not go with the email. Create one, set the secret, run the job again |
| Jira refused the move or the record (403) | Give the account the permissions of [a move](#moving-a-ticket). A scoped token needs `write:jira-work`                             |
| The ticket was moved outside the workflow | See above                                                                                                                          |
| Nothing: there is no run                  | The pull request has a conflict, or the file is not on the branch it targets                                                       |
| The job is skipped                        | The pull request is a draft, comes from a fork or from Dependabot, which get no secret, or was closed without a merge              |
| Could not reach Jira, or gave up          | Look at the ticket in Jira, then run the job again                                                                                 |
| No verified closing association           | Write `Resolves PROJ-12`, alone on its line, in the text of the pull request, then run the job again                               |
| The branch names no single ticket         | Move the ticket yourself: the job finds it by the name of the branch                                                               |
| Children are not Done                     | Finish them, then run the job again                                                                                                |
| No transition, or one that asks a field   | Run `jira-cli.sh verify`, correct the workflow in Jira, then run the job again                                                     |
| Jira did not confirm its record           | Run the command the message gives, on your machine: it writes the record only. The job itself would refuse the ticket              |
| Green, `Part of PROJ-12`                  | Nothing: this pull request delivers a part of the ticket, which stays where it is                                                  |
| Green, the ticket is not In review        | Nothing moved, since a merge does not replace the review. You decide what comes next                                               |
| Green, the Epic could not be rolled up    | The ticket is Done and its Epic is not. Run `workflow-cli.sh update-status <epic> "Done"`                                          |

The lines of a failed run say what became of the ticket and what to do. Follow them, then run the job again. This table comes from the code of the job and its tests: no pull request of a real project
went through it yet.

**To do without a Jira token in GitHub**, delete the file: no command puts it back. Then run `workflow-cli.sh update-status <ticket> "In review"` once the pull request has left draft, and
`workflow-cli.sh update-status <ticket> "Done"` after the merge. Delete the secrets, and revoke the token in Atlassian.

### The complexity labels

Jira refuses a label with a space, so `complexity: medium` is stored as `complexity:medium`, and read in any case. `workflow-cli.sh retag` removes and adds these labels by name, and never sends the
whole list: a label somebody adds at the same time is kept.

In a mapped project, `complexity:bug`, `complexity:low`, `complexity:medium` and `complexity:complex` belong to the workflow. If the project already uses one of them for something else, rename it
first. Other labels, `complexity:high` included, are never changed.

### Coming from the first Jira script

The earlier `jira-cli.sh` read its secrets from `~/.claude/credentials/jira/` and from `.claude/skills/sf-tool-jira/.env`. Neither is read any more: once `whoami` answers with the new source, delete
both. `sf tools add` could not set up its commands (`create-subtask`, `update-status`, `transition`, `status`, `list`). An adapter of that time is refused by `workflow-cli.sh` until `sf update`
refreshes it. All were rewritten but `transition`, which is removed and says what replaces it.

## Upgrading tool skills

Tool skills participate in the three-way merge handled by `sf update` (see [Updating Projects](/guide/updating-projects)). If the upstream skill evolves (new subcommand, new auth flow) but you have
not customised the CLI script, `sf update` auto-applies the upgrade. If you customised it (e.g. added a company-specific `jira-epic` shortcut), the upgrade lands as a `.saasfoundry.new` sidecar you
review and merge by hand.

**What `sf update` never touches**:

- Your credentials in `~/.claude/credentials/`
- The active account recorded in `.saasfoundry.json → skillsAccounts`

So upgrades are safe — the worst that can happen is a merge conflict on a CLI script, never a credentials wipe.

## Next steps

- [Creating Skills](/skills/creating-skills) — build your own
- [`sf tools` reference](/cli/sf-tools) — CLI for account management
- [`sf skill` reference](/cli/sf-skill) — add/remove skills
