# Core Skills

**Core skills** ship in every generated project. They have no external dependencies, need no credentials, and cover the day-to-day developer loop: commits, pull requests, merges, error fixing, and the
workflow that ties them together.

There are seven of them.

## The catalogue

| Skill                                               | Auto-trigger keywords                                             | What it does                                                            |
| --------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------- |
| [`sf-git-commit`](#sf-git-commit)                   | "commit", "save changes"                                          | Generates a conventional commit message and pushes                      |
| [`sf-git-create-pr`](#sf-git-create-pr)             | "open a PR", "create a pull request"                              | Opens a PR targeting your release branch with an auto-written body      |
| [`sf-git-fix-pr-comments`](#sf-git-fix-pr-comments) | "implement the review comments", "address the PR feedback"        | Applies the open review threads, pushes, replies and resolves           |
| [`sf-git-merge`](#sf-git-merge)                     | "update my branch", "resolve conflicts"                           | Rebase on the PR target branch, deterministic conflicts only            |
| [`sf-utils-fix-errors`](#sf-utils-fix-errors)       | "fix errors", "fix typescript", "fix eslint"                      | Fans out across the codebase to resolve ESLint + TS errors              |
| [`sf-utils-fix-grammar`](#sf-utils-fix-grammar)     | "fix grammar", "spellcheck the docs"                              | Grammar / spelling pass on markdown and comments (preserves formatting) |
| [`sf-workflow`](#sf-workflow)                       | "workflow status", "next step", "complexity", "detect complexity" | Runs the configured lifecycle and its transition guards                 |

## `sf-git-commit`

**Philosophy**: speed over perfection. It analyses the working tree, generates one good conventional-commit message, commits, and pushes — no questions asked.

**Typical invocation**:

```
User: "commit these changes"
AI: [auto-stages if nothing is staged]
    [writes `feat(#42): add /api/version endpoint`]
    [git commit && git push]
```

**Commit format** follows `.saasfoundry.json → workflow.commitFormat.pattern`:

```
<type>(#<ticket>): <description>
```

Types: the manifest's `workflow.commitFormat.types`, by default `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `chore`, `ci`, `build`, `revert`. When `requireTicket` is true, the ticket
number, or the key (`PROJ-12`, written without `#`), comes from the branch (`feature/<N>-…`); without one, the skill stops instead of inventing it. Without a configured workflow it falls back to
conventional commits. The pre-commit hook (Prettier + ESLint + tsc + Jest) runs before the push — if anything fails, the commit is blocked. The skill respects that, never uses `--no-verify`.

**When to override**: if you want to write the message yourself, just commit manually. `sf-git-commit` never fights you.

## `sf-git-create-pr`

Opens a pull request from the current feature branch to `.saasfoundry.json → workflow.prTargetBranch` (usually `develop`).

**What the generated PR includes**:

- Title in the same conventional-commit format: `feat(#42): add /api/version endpoint`
- Body with a summary, the commit list, and a test-plan checklist
- A back-link to the workflow ticket
- The appropriate CI trigger for a draft or review-ready PR

**Preconditions it enforces**:

- Working tree is clean (no uncommitted changes)
- Current branch has been pushed
- Base branch exists on remote
- The ticket has completed AI testing before the Team workflow opens its draft PR for functional validation

If any precondition fails, the skill explains what's missing and stops. It does not bypass the workflow. In the Team preset, the same draft PR is marked ready after functional validation and before
the ticket enters code review. In the Solo preset, PR review is the human gate.

## `sf-git-fix-pr-comments`

When reviewers leave comments on your PR, this skill fetches the ones still open, groups them by file and works through each one, then commits and pushes the changes. After the push it answers the
reviewer on every thread it addressed.

**Typical invocation**: `"implement the review comments"` — or explicitly `/sf-git-fix-pr-comments`.

Under the hood:

- it finds the PR of the current branch with `gh pr view --json number,headRefName,url`;
- it lists the review threads with their state through GitHub's GraphQL API (`reviewThreads`, with `isResolved`, `isOutdated`, `path`, `line` and the comments), and skips the resolved ones. The
  review-level comments come from `gh pr view <N> --json reviews,comments`;
- after the push, it replies in each thread with `addPullRequestReviewThreadReply`: what changed and the commit SHA, or why the comment was not applied, in the ticket language of the project
  (`language.tickets` in `.saasfoundry.json`). It resolves a thread with `resolveReviewThread` only when the fix is complete; a comment it did not apply stays open for you. Review-level comments get
  one answer with `gh pr comment`.

Each GraphQL document is written to a file and passed with `gh api graphql -F query=@<file>`, so every call is one plain command. Replying and resolving are part of In Review: the skill never merges,
never approves, never takes a PR out of draft and never moves a ticket.

## `sf-git-merge`

Brings the current ticket branch up to date with the pull request target branch (`workflow.prTargetBranch` in `.saasfoundry.json`): it rebases on it and pushes with `--force-with-lease`. It resolves
only the conflicts with one right answer — a lockfile is regenerated, a generated file is rebuilt, two distinct additions to the same list are both kept. Any other conflict aborts the rebase and is
handed back to you with both versions of each hunk.

It never merges a pull request: on a SaaSFoundryAI workflow, that is the developer's step on the forge. Reach for it before opening a pull request, or when one reports conflicts.

## `sf-utils-fix-errors`

Runs `npm run lint`, `npm run type-check`, and parses the output. For each diagnostic, it edits the offending file to resolve it — respecting project conventions (no `any`, no unused imports, no
bypass comments).

**What it will do**:

- Add missing imports
- Fix wrong generic parameters
- Rename variables to match conventions
- Fix obvious ESLint warnings

**What it will not do**:

- Suppress an error with `// @ts-expect-error` or `// eslint-disable-next-line`
- Change public API signatures
- Rewrite a function's logic

If the only way to fix an error is to rewrite logic, the skill flags it and hands back to you with a one-line summary.

## `sf-utils-fix-grammar`

Grammar, spelling and clarity pass on markdown, JSDoc blocks, and string literals in your translations. Preserves formatting (code fences, tables, front-matter) and never rewrites technical terms.

**Typical use**: after a round of feature work, run `"grammar pass on docs/"` to tidy before PR.

## `sf-workflow`

The most important core skill — and the one you will invoke least often explicitly, because the others call it implicitly.

**What it does**:

- Reads the ticket's complexity label (`bug` / `low` / `medium` / `complex`) and adjusts ceremony
- Reads the configured preset: Team uses seven statuses and Solo uses five; Custom stores an advanced status configuration
- Reads one document per status, with its steps and its exit conditions, for the Team and Solo presets
- Enforces the guarded Team or Solo route — an agent cannot invent an unapproved shortcut
- Invokes the relevant **workflow tool skill** (`sf-tool-github-projects`, `sf-tool-jira`, etc.) to actually move the ticket on your board

**Explicit usage**:

```bash
/sf-workflow status 42                # What status is ticket 42 in? What's next?
/sf-workflow detect-complexity 42     # Suggest a complexity tag based on the description
/sf-workflow next 42                  # What's the exact next action?
```

**What the skill contains**: a short `SKILL.md` (how to move a ticket, the guards, the nature axis, the ticket hierarchy, the draft pull request rule), one document per status under `statuses/`, and
the files an agent opens only when a case needs them: `reference/delegation.md` (handing work to another agent), `reference/ui-gate.md` (tickets labelled `ui`), `reference/pull-requests.md` (several
tickets in one pull request, stacked pull requests, release tickets, the review listener) and `escape-hatches.md` (the hatches that belong to the developer).

**Configuration is in `.saasfoundry.json`** — branch names, PR target, status names, commit format. Branch and target policy is read from that contract. In v1, arbitrary renamed statuses also require
matching status documents and guard extensions; changing the manifest alone does not generate them.

The Team preset separates **Human testing**, the functional validation of a draft PR, from **In review**, the code review of a ready PR. Solo removes the separate Human testing status and uses PR
review as its human gate.

See [Workflow System](/workflow/introduction) for all three workflow choices and [Team 7-Status System](/workflow/7-status-system) for the complete preset.

## Checking a skill's source

Every core skill is human-readable:

```bash
cat .claude/skills/sf-git-commit/SKILL.md        # Multirepo: apps/api/.claude/…
```

The front-matter at the top of each `SKILL.md` declares:

- `name` — the identifier used for `/name` invocation
- `description` — what the skill does + auto-trigger keywords
- optional host-specific metadata, such as a preferred model
- `allowed-tools`, when the host supports it — what the skill may invoke (`Bash(git :*)`, `Bash(npm :*)`, …)

These files are the source of truth. Reading them is the fastest way to understand what a skill will actually do before you run it. Every host reads the project instructions from `AGENTS.md`; skill
discovery depends on the host: Claude Code uses `.claude/skills`, while Codex uses `.agents/skills`.

## Next steps

- [Tool Skills](/skills/tool-skills) — the opt-in skills for external services
- [Creating Skills](/skills/creating-skills) — write your own
- [`sf skill` reference](/cli/sf-skill) — CLI for skill management
