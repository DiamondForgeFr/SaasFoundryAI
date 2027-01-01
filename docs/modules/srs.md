# SRS harness capability (Software Requirements Specifications)

SRS is part of the development harness. It keeps your Epic → FR → DS → TC hierarchy in a backend of your choice (Notion today; Confluence and local markdown on the roadmap) and drives ticket creation
from it. It adds collaboration tooling to the project, not runtime code to the generated application.

## Overview

The SRS module wires a living requirements surface into the generator:

- ✅ **Backend-agnostic by construction** — every call goes through an `SrsAdapter` resolved from `tools.srs.backend` in your manifest, so switching from Notion to Confluence or local markdown later
  is a skill swap, not a rewrite.
- ✅ **Notion-first** — V1 ships the `NotionSrsAdapter` end-to-end: templates for Epic / FR pages, an ingestion drafter for existing notes, a spawner that turns FR pages into GitHub Stories, and a
  conversational eval hook.
- ✅ **Integrated with the workflow** — `srs:drafting` / `srs:update` / `srs:new` labels unlock a dedicated lifecycle (`ai-draft → human-review → spawning`) inside the existing `In progress` board
  column, so SRS and code tickets share a single board.
- ✅ **Ticket hand-off** — once an Epic page tree is drafted, `srs spawn` enumerates the FR pages and creates one GitHub sub-issue per FR, each rendered from `renderStoryTicketBody` and linked to the
  canonical page.
- ✅ **Continuous evaluation** — when a conversation turn looks like a new UR / FR / DS / TC, or like a change to an existing FR, Claude proposes a diff and (on accept) applies it through the
  configured backend: a new item is added where `write` would have put it, and an existing FR is changed in place, on its page and in the tables that list it. A UR, DS, TC or NFR can only be added for
  now.

## What the module actually ships

Enabling SRS at `sf new` or `sf update` time does three things:

1. **Installs the agnostic `sf-srs` skill** (`.claude/skills/sf-srs/`) — page + ticket templates, the `srs-cli.sh` orchestrator, the `SrsAdapter` dispatch.
2. **Installs the chosen backend skill** — `sf-tool-notion` today, with its credentials prompt and tool-specific adapter (`NotionSrsAdapter`).
3. **Stamps the manifest** — `.saasfoundry.json → tools.srs.*` records which backend is in use, the parent page, and (if requested) the one-shot `pendingIngestion` flag that tells Claude to ingest
   existing notes on next open.

No runtime code is added to your app — SRS is a collaboration layer, not a feature module.

```jsonc
{
  "tools": {
    "srs": {
      "enabled": true,
      "backend": "notion",
      "rootPage": {
        "id": "...",
        "url": "https://www.notion.so/...",
        "name": "My project — SRS root"
      },
      "pendingIngestion": {
        "sourceBackend": "notion",
        "sourceParent": { "id": "...", "url": "...", "name": "Existing notes" },
        "createdAt": "2026-04-21T10:00:00.000Z"
      }
    }
  }
}
```

`pendingIngestion` is ephemeral — it's cleared the first time Claude finishes drafting `DraftCandidate[]` into the backend.

## Installation

### During project creation

```bash
sf new
# When prompted:
? Do you want to enable the SRS module?
→ Yes
? Which backend should host your specs?
→ notion
? Paste the Notion parent page URL (or ID):
→ https://www.notion.so/...
? Ingest existing notes from another parent page?
→ Yes
? Paste the source parent page URL (or ID):
→ https://www.notion.so/legacy-notes-...
```

Scripted equivalent:

Set `NOTION_API_TOKEN` in the shell running `sf new` (for example, through your secret manager). Do not pass the token as a CLI argument or paste it into an assistant chat.

```bash
sf new --non-interactive \
  --project-name my-saas \
  --structure monorepo \
  --srs-enable \
  --srs-backend notion \
  --srs-parent-page-input "https://www.notion.so/..." \
  --srs-ingest-enable \
  --srs-ingest-parent-input "https://www.notion.so/legacy-notes-..."
```

Prerequisite — the Notion integration token in `NOTION_API_TOKEN` must have access to the parent page. The same token powers `sf-tool-notion` and the SRS adapter. See
[`sf-tool-notion`](/skills/tool-skills#sf-tool-notion) for the setup steps.

### Adding it to an existing project

Set `SF_UPDATE_NOTION_API_TOKEN` in the environment before running:

```bash
sf update --add-modules srs \
  --srs-backend notion \
  --srs-parent-page-input "https://www.notion.so/..."
```

Or run `sf update` interactively and pick **SRS** from the module menu. See [Updating Projects → Enable SRS on an existing project](/guide/updating-projects#enable-srs-on-an-existing-project).

The installer will:

1. Install the `sf-srs` skill (templates, scripts, dispatcher) under `.claude/skills/sf-srs/`
2. Install the backend skill (`sf-tool-notion`) if not already present
3. Bootstrap the Epic root page on the backend via `adapter.init()`
4. Write `tools.srs.*` into `.saasfoundry.json`
5. (Opt-in) stamp `pendingIngestion` so the next conversational session can pick existing notes to draft from

## Usage

### Choose the interface, keep the same guardrails

Every SRS operation is available as a deterministic `sf srs` command and through the installed agent skill. The agent path is useful when the task needs repository context or an explanation; the CLI
path is useful for automation and inspection. Both resolve the same configured adapter and preserve the same preview and human-approval boundaries.

| Goal                                         | CLI path                                       | Agent path                                                                                          |
| -------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Check the configured specification backend   | `sf srs validate`                              | “Check whether this project's SRS backend is ready, without changing it.”                           |
| Draft requirements from the codebase         | `sf srs draft --from codebase --path .`        | “Draft the missing requirements from this codebase, then show me the proposal without applying it.” |
| Preview tickets for an Epic                  | `sf srs spawn --epic <url-or-id> --dry-run`    | “Preview the tickets this SRS Epic would create. Do not create them yet.”                           |
| Apply an approved update                     | `sf srs apply-update --patch <path>`           | “Apply this approved SRS patch and report exactly what changed.”                                    |
| Preview a change to an existing FR           | `sf srs apply-update --patch <path> --dry-run` | “Show me what this FR amendment would change in the SRS. Do not apply it yet.”                      |
| Preview the re-sync of an amended FR's Story | `sf srs resync-story --fr <id> --dry-run`      | “Show me what re-syncing the Story of this amended FR would change. Do not apply it yet.”           |

Natural-language requests do not waive confirmation. Drafting, previewing and applying remain distinct actions, and the agent must wait at the same approval gates documented by the SRS lifecycle.

### The four primary flows

| Flow                    | Trigger                                                                                          | Entry point                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| **Draft from notes**    | `pendingIngestion` is set (one-shot) or you explicitly ask for a draft                           | `srs-cli.sh browse` → `srs-cli.sh draft --from notion-pages`    |
| **Draft from codebase** | The code already exists and you want to bootstrap SRS from the source tree                       | `srs-cli.sh draft --from codebase [--path <repo>]`              |
| **Spawn tickets**       | An Epic page tree (Main spec + FR-001…FR-N) is ready for ticket creation                         | `srs-cli.sh spawn --ticket <parent> --epic <url-or-id>`         |
| **Evolve the spec**     | A conversation turn looks like a new UR / FR / DS / TC, or a change to an FR → Claude interjects | `srs-cli.sh apply-update` (`add-*`, `update-fr`, `update-epic`) |

All three go through the `SrsAdapter` interface — the Notion vs. Confluence vs. local-markdown choice never leaks into the skill or the CLI.

### CLI reference — `srs-cli.sh`

`.claude/skills/sf-srs/scripts/srs-cli.sh` is the only entrypoint you (or Claude) invoke directly:

```bash
# Smoke-test the configured backend
srs-cli.sh validate

# Browse the children of a backend page (tree navigation helper)
srs-cli.sh browse --parent <id>

# Draft Epic / FR specs from selected source pages
srs-cli.sh draft --from notion-pages --ids id1,id2,...

# Draft from the codebase (five scanners → ScannerFinding[] envelope)
srs-cli.sh draft --from codebase [--path <repo>]

# Apply a drafted spec (creates Epic + FR pages, clears pendingIngestion)
srs-cli.sh write --spec /tmp/candidates.json

# Spawn GitHub Stories from a drafted Epic
srs-cli.sh spawn --ticket 57 --epic <epic-page-url>

# Spawn the one Story of an srs:update ticket, from the "Changed for #N" lines of the FR pages
srs-cli.sh spawn --epic <feature-page-url> --amendment --drafting-ticket 57 [--fr FR-A,FR-B]

# Apply a conversational patch: add a UR / FR / DS / TC / NFR, or change an FR, a feature or a version in place
srs-cli.sh apply-update < patch.json

# Preview an update-fr or update-epic patch first: the old → new value of every cell, nothing written
srs-cli.sh apply-update --dry-run < patch.json

# Bring the Story spawned from an amended FR back in line: preview first, nothing written
srs-cli.sh resync-story --fr FR-AEX-014 --dry-run

# (Coming soon, SUB-16) compute a freshness score across the SRS
srs-cli.sh eval
```

`apply-update` never writes to a ticket: the Story spawned from an amended FR keeps the old text until `resync-story` re-syncs it. It rewrites what the SRS wrote and no one has since, holds what the
developer wrote, records every change in a comment, and only comments on a Story that is past the first status. See [`sf srs`](/cli/sf-srs#re-syncing-a-story-after-its-fr-is-amended).

Every action honours a shared exit-code contract (`0` success, `2` bad input, `3` missing backend, `4` unknown backend, `5` runtime, `6` partial write, `7` pendingIngestion clear failed).
`sf srs help` prints it, and the skill's [`SKILL.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/skills/sf-srs/SKILL.md) says what an agent does when a write or a spawn exits
with one of them.

### Spec-to-ticket bridge (Rule 8)

When `tools.srs.backend` is set, a ticket that carries a product requirement **must** be spawned from its canonical FR page: `workflow-cli.sh create-ticket`, `create-subtask` and `create-epic` refuse
a story or an epic and exit with code 2 unless the developer passes `--bypass-srs <reason>`.

A ticket that maps to no SRS page passes without the hatch when the project exempts its kind. By default:

- a **bug**: type `issue` (the bug report), or a `task` created with `--complexity bug`;
- an **internal task**: a `task` created with `--internal` (a harness or dependency upgrade, infrastructure, tooling), which puts the `internal` label on it. Any session may set it: it is not a nature
  label, and it skips no testing step. The developer's `--nature internal` counts too.

The CLI posts the kind on the new ticket as a grep-able token (`srs-exempt: bug`, `srs-exempt: internal-task`), so the audit trail stays. A plain `task` and a subtask of type `task` stay refused,
since nothing says they are internal. The developer narrows or widens the list with `sf srs ticket-gate exempt <bug|internal-task|task...|none>`, which records it in `tools.srs.ticketGate.exempt`
(`task` exempts every task); `sf srs ticket-gate status` and `sf status` print the effective rule. A story and an epic are never exempt.

A ticket that drafts or amends the SRS cannot come from an SRS page, since it writes one. `create-ticket task "<title>" --drafting <new|update>` (and `create-subtask … --type task --drafting …`)
creates it with its `srs:new` or `srs:update` label and a body that says it drafts the SRS, whatever the exempt kinds are, and without a hatch. The label puts it under the drafting guards from its
creation: it moves with `transition-drafting`, never through the testing statuses, and its spawning phase files the delivery tickets.

`--bypass-srs <reason>` stays for the remaining cases. Legitimate reasons are limited to:

- Meta tickets that don't map to an FR page and are not an exempt kind (tooling subtasks, drafter refactors, eval polish)
- Bootstrapping an Epic's own SUBs during rollout, before the page tree exists

Typing the reason is the audit trail — pick something a reviewer can grep for (`spawned-from-srs`, `meta-srs-tooling`…). If the ticket represents a product requirement, the answer is always **"go
draft it first, then spawn"**.

## Configuration

### `.saasfoundry.json → tools.srs.*`

| Key                      | Type                                                            | Purpose                                                                         |
| ------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `enabled`                | `boolean`                                                       | Activates the conversational eval hook + Rule 8 gate                            |
| `backend`                | `'notion'` (today ; `'confluence'`, `'local-markdown'` roadmap) | Drives adapter dispatch                                                         |
| `rootPage.{id,url,name}` | `object`                                                        | The Epic root where new Epic pages land                                         |
| `pendingIngestion`       | `{ sourceBackend, sourceParent, createdAt }` or absent          | One-shot — signals "ingest existing notes on next open", cleared after drafting |
| `ticketGate.exempt`      | `('bug' \| 'internal-task' \| 'task')[]` or absent              | Ticket kinds created without an SRS page; absent means bug and internal-task    |

Never hand-edit `pendingIngestion` — the CLI owns it. `ticketGate` is written by `sf srs ticket-gate` only.

### Environment (Notion backend)

```env
NOTION_API_TOKEN="secret_..."
# Optional, defaults to 2025-09-03 :
NOTION_API_VERSION="2025-09-03"
```

The token is created at https://www.notion.so/my-integrations ; the integration must be explicitly shared with the parent page (and with the source parent page if ingestion is enabled).

## Roadmap

- **Confluence backend** — `ConfluenceSrsAdapter` with identical page + story rendering
- **Local-markdown backend** — file-system backend for teams that want SRS in git instead of a SaaS
- **Migration command** — `sf srs migrate` to port an existing SRS across backends (#187)
- **Freshness scoring** — `srs-cli.sh eval` returns a drift report comparing the SRS to the codebase (#202)
- **Editing a UR / DS / TC / NFR in place** — an existing FR is changed in place by `update-fr` (its page, the version and feature FR tables, the Related FR cells of the UR, DS and TC rows its
  references name, one change line); the other requirement types and deletion are not supported yet

## Troubleshooting

### "Backend not declared in the manifest" (exit 3)

`tools.srs` is missing from `.saasfoundry.json`. Either you haven't enabled the module (`sf update --add-modules srs`) or the manifest was rewritten without `tools.srs`. Re-run the installer or
restore the block from git history.

### "Unknown backend 'xyz'" (exit 4)

`tools.srs.backend` is set to a value the registry doesn't recognise. Valid options today: `notion`. Roadmap: `confluence`, `local-markdown`. Fix the manifest.

### `create-ticket` or `create-subtask` refuses my ticket with "Rule 8" error

You're on an SRS-enabled project and the ticket you're creating is not an exempt kind. If it maps to a product requirement, draft the FR on the backend first, then use `srs-cli.sh spawn` to create it.
If it is a bug, create it as type `issue` or with `--complexity bug`; an internal task, as a `task` with `--nature internal`. If it is genuinely meta (SRS tooling, drafter, etc.), the developer passes
`--bypass-srs <reason>`.

### `pendingIngestion` didn't clear after drafting

`write` exited with code 7 — pages were created, but the manifest write failed. Check file permissions on `.saasfoundry.json` and re-run `srs-cli.sh write --no-clear-pending` is **not** the fix ;
instead retry `write` or clear `pendingIngestion` by hand once you've verified the pages exist on the backend.

### Claude never interjects with an SRS proposal during conversation

Check `tools.srs.enabled === true` in the manifest. The hook is advisory — the skill documents detection heuristics (see `sf-srs/SKILL.md`). If `enabled` is false, the hook is intentionally muted.

## What happens when you run `sf update` on an SRS-enabled project

The `sf update` three-way merge treats the skill directory like any other set of files : if you edit `sf-srs/SKILL.md` locally, subsequent updates propose a conflict rather than overwriting. Keep your
customisations in project-specific docs (not in the skill files) if you want clean upgrades.

The backend adapter code lives under `src/tools/<backend>/srs.adapter.ts` in your generated project — it's the shipped adapter, also auto-upgraded by `sf update` unless you've forked it.

## Next steps

- [SRS lifecycle](/srs/lifecycle) — the full `Backlog → ai-draft → human-review → spawning → done` flow
- [SRS walkthrough](/srs/walkthrough) — end-to-end tutorial: enable, draft, spawn
- [Scanner findings reference](/srs/scanner-findings) — JSON shape emitted by `draft --from codebase`
- [Updating Projects](/guide/updating-projects#enable-srs-on-an-existing-project) — adding SRS after the fact
- [Skills System → Tool skills → `sf-tool-notion`](/skills/tool-skills#sf-tool-notion) — Notion credentials setup

## Related commands

- [`sf new --srs-enable`](/cli/sf-new) — project creation with SRS bootstrapped
- [`sf update --add-modules srs`](/cli/sf-update) — add SRS after the fact
