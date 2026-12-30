# Pull requests beyond one ticket, one branch

The rule for every ticket is in `SKILL.md` ("Draft PR lifecycle").

These four commands run through `github-pr-cli.sh`, the code host's script: they need an `origin` on GitHub, not a particular ticket tool.

## One pull request, several tickets

A pull request that delivers several tickets carries one line per ticket (`Resolves #170`, `Resolves #171`, …). A ticket with no pull request of its own finds that one, opened from another ticket's
branch into the PR target in this repository, through its `Resolves #<ticket>` line or GitHub's closing reference: `ai-status`, `ready-pr`, `draft-pr`, `local-ci-gate`, the pushed-commits guard (which
checks that branch), the PR-state and PR-merged guards. A ticket's own branch always wins. `sync-pr-review` moves every ticket the pull request resolves and ends with one line per ticket it did not
move, naming the cause.

## A stacked pull request

A ticket's own pull request is found by its head branch (`feature/<N>-…`, `fix/<N>-…`), whatever it targets: stacked on another ticket's branch, or into a line or a work stream, it is still the
ticket's pull request for `ai-status`, `ready-pr`, `draft-pr`, `local-ci-gate`, the PR-state guard and the PR-merged guard's open-PR check. It must come from this repository and not target the release
branch. With several open, `update-status` checks each and names those that fail; `ready-pr`, `draft-pr`, `local-ci-gate` take `--pr <number>`. The PR-merged guard asks for a merge into the delivery
branch or the ticket's line.

`create-pr` opens a ticket of a stream or a milestone with a line against that line, which `workflow-cli.sh base-branch <ticket>` prints. Lines that cannot be told fall back to the PR target with a
warning; a line missing from origin refuses the pull request.

## A release ticket

Its work is the RC branch (`workflow.branchNaming.release`) and that branch's pull request into the release branch: the title names the ticket (`chore(#<ticket>): …`) and the body has one line that
reads exactly `Closes #<ticket>`. Move the ticket while both exist:

- **In progress** when the RC branch is cut (`sf workflow line create --freeze --ticket <N>`, gated), **AI testing** once it is pushed, **In review** when its pull request is ready (the listener moves
  a ticket already in AI testing).
- After the merge, with a merge commit, synchronize the release branch back into the working branch with a pull request that closes no ticket, merged by the developer with `gh pr merge <N> --merge`:
  name the method, because the GitHub button keeps the last one used, and a rebase or squash of identical trees merges nothing.
- Then **Done**. Its guard ignores a synchronization pull request that did not merge the release commit and requires exactly one that did.
- A ticket that did not move in time still reaches Done: its RC branch is deleted, so the AI testing and In review guards accept its RC pull request verified merged into the release branch (merge
  commit, RC head and tree, ticket in the title, no open pull request of the ticket). A GitHub answer that fails, and any ambiguity, still refuses.
- Human testing still asks for an open draft: a late release ticket there takes the `nature:internal` route, the developer's label.

## Content identity

A rebase renames commits and a squash lands a ticket as one, so an ancestry check reads such work as missing. The release checks, the Done sync-back, the RC-branch ties and the pushed-commits guard
read content instead: ancestry, then patch identity (`git cherry`). A guard refuses on cannot-tell, and a rebase resolved by hand reads absent. `workflow-cli.sh work-present <ticket> [<branch>]` (exit
0 present, 1 absent, 2 cannot tell) and `content-behind <line> <previous>` show the result. When origin's commits are all here under other ids, the pushed-commits guard names
`git push --force-with-lease=<branch>:<origin commit>`, not "integrate origin first".

## The review listener

`.github/workflows/pr-review-sync.yml` listens to `ready_for_review` (and to `opened` / `reopened` when it is not a draft) and calls `workflow-cli.sh sync-pr-review <PR>`. The button is the
developer's approval to enter review; the guards still run.

- A click before the ticket awaits review (in AI testing with Human testing required, or earlier) moves nothing and leaves a notice, not a failing check.
- A pull request merged into the PR target or a line moves its ticket to Done through the guards (closing the issue, rolling an Epic up); a ticket not yet In Review stays put.
- The PR must close the ticket named by its configured feature/fix branch convention, and closes the others it resolves the same way. Fork and Dependabot PRs are skipped.
- GitHub Projects: set the Actions secret `SF_PROJECTS_TOKEN` (a dedicated token, scopes `repo` and `project`, write access to the organization Project): the default `GITHUB_TOKEN` cannot reach
  Projects. Never put credentials in the manifest or a PR.
- Jira: only if the developer agrees to a Jira token in the Actions secrets, which anybody who can push reads: `sf workflow use <template> --pr-listener`.
- It runs on `pull_request` (GitHub blocks `pull_request_target` in public repositories) with the PR merged into its target: write access is the trust boundary, and a conflicting PR runs nothing.
  Commit it to the default branch first: earlier clicks are not processed. A run that lacked credentials can be rerun.
- `installWorkflowSkill` keeps an existing listener; `sf update` replaces an unedited one, or writes `pr-review-sync.yml.saasfoundry.new`. A skill refresh updates neither external CI configuration nor
  custom push hooks: draft PRs skip test and build CI, and the ready PR runs full CI.
