# Routed delegation

Routed delegation lets a coding agent hand a piece of work to a cheaper or stronger model by name, without copying a model into the workflow instructions. The project declares the rule once, the CLI
resolves it, and the harness measures what each delegation cost and whether it did the job. This page follows that path end to end. The command-level reference is [`sf agents`](/cli/sf-agents), and
the decision rules of the ticket lifecycle are in [Complexity system](/workflow/complexity-system).

Three things are kept apart. The **grid** recommends a model and an effort for a task kind. The **session** (the coding agent you talk to) decides whether to delegate and keeps the work in its own
hands when it should. The **tier agents** are the files that let the session name a tier. None of them installs a provider account, copies a credential or changes your tool's permissions.

## The grid and the task kinds

Every delegated task has a kind. The shipped grid maps each kind to a tier, and each tier to a candidate (a model and an effort) for each supported agent:

| Task kind            | Tier       | Tier agent (Claude Code) | Shipped candidate for Claude Code (family, effort) |
| -------------------- | ---------- | ------------------------ | -------------------------------------------------- |
| `exploration`        | `light`    | `sf-light`               | `haiku`, effort medium                             |
| `prose`              | `light`    | `sf-light`               | `haiku`, effort medium                             |
| `scoped-edit`        | `edit`     | `sf-edit`                | `sonnet`, effort medium                            |
| `multi-file-feature` | `build`    | `sf-build`               | `opus`, effort low                                 |
| `tests`              | `build`    | `sf-build`               | `opus`, effort low                                 |
| `bug-fix`            | `fix`      | `sf-fix`                 | `opus`, effort medium                              |
| `review`             | `fix`      | `sf-fix`                 | `opus`, effort medium                              |
| `planning`           | `plan`     | `sf-plan`                | `opus`, effort high                                |
| `terminal-ci`        | `terminal` | `sf-terminal`            | `opus`, effort high                                |

A Claude Code candidate names a **family**, never a version: `haiku`, `sonnet` or `opus` is the version of that family that your Claude Code resolves, so a new release reaches every delegation without
a release of this CLI. Normally that is the latest version the provider offers, but not always: a subagent whose alias is the family of the session's own model runs the session's exact version, and a
cloud provider, an organisation's allowlist or a few environment variables can resolve it to another one. The routing still measures each version on its own (see
[Bounded adjustment](#bounded-adjustment)), and the evidence of the grid says the version it was measured on (`measured on claude-opus-5-5`), with no claim about a later one. What the alias resolves
to, on the Anthropic API and on the cloud providers, and which settings change it, is in [`sf agents`](/cli/sf-agents#claude-code-a-family-alias-never-a-version). The Codex and Kimi Code candidates
are models, and stay pinned.

**Where the allocation comes from.** The shipped Claude Code allocation rests on public benchmarks, and each route says which one, on which version, or that its entry is `provisional`. On
[CursorBench 4.1](https://cursor.com/cursorbench), read on 2026-12-24, Opus 5.6 at low effort scored above Sonnet 5.6 at xhigh for less (58.9 at $2.27 a task, against 57.0 at $2.57), so features and
tests run on `opus` at low effort. Sonnet 5.6 at medium effort (51.1, $0.92) is far above Haiku 5.5 (37.5 at high effort), so small edits run on it, although it is 7.8 points under Opus 5.6 low: that
one is the developer's choice. CursorBench has no scoped-edit or test-writing task, so for those two kinds its figure is one of general coding tasks, used as an approximation. It gives no task count
and no margin of error, and says that small differences may not be meaningful. It measures neither terminal work, review, planning, exploration nor prose: those kinds keep their own evidence or are
provisional.

The role of a kind still names a family: `opus` for `planning` and `review`, `sonnet` for `scoped-edit`, `multi-file-feature` and `tests`. In the shipped grid a kind leaves the family of its role only
with a measured entry of that kind, on a version of the family it runs, which is what features and tests have.

The table reflects the grid shipped with this release. The grid is versioned and can change, so ask the CLI for the current answer:

```bash
sf agents route --task bug-fix --provider claude-code
sf agents route --task scoped-edit --json
```

Each answer names the tier, the candidate as `provider/runtime/model/effort`, and its source: `shipped` for the grid, `project` for an override in `.saasfoundry.json`, or `auto` for a move the
adjustment made in this clone (see [Bounded adjustment](#bounded-adjustment)). A shipped entry says whether it is `measured` (a public benchmark with a score and a cost per task) or `provisional` (the
nearest proxy, with no score yet).

A project can change the grid in `modules.harness.routing`: `kinds` moves a task kind to another tier, and `tiers` changes a tier's candidate for one agent. The manifest schema validates both, and an
invalid override makes the command fail instead of silently using the grid. The full syntax is in [`sf agents`](/cli/sf-agents#delegation-routing-sf-agents-route).

### Kimi Code

Kimi Code has a candidate in every tier, declared as data in its profile and in the grid. All of them are **provisional**: no public benchmark measures them with a cost, so each route says
`provisional: No Kimi measurement exists yet` until the maintainers' replay bench replaces it with a measurement. The `highspeed` aliases are not used, because they bill twice.

| Tier       | Task kinds                    | Kimi Code candidate (model, effort) |
| ---------- | ----------------------------- | ----------------------------------- |
| `light`    | `exploration`, `prose`        | `k3`, `low`                         |
| `edit`     | `scoped-edit`                 | `k3`, `high`                        |
| `build`    | `multi-file-feature`, `tests` | `k3.1-pro`, `high`                  |
| `fix`      | `bug-fix`, `review`           | `k3.1-pro`, `high`                  |
| `plan`     | `planning`                    | `k3.1-pro`, `high`                  |
| `terminal` | `terminal-ci`                 | `k3.1-pro`, `max`                   |

Kimi Code expresses three efforts, `low`, `high` and `max`: an override at any other effort is refused. Kimi Code works differently from the other two hosts in three ways:

- **Tier agents without a model, and an alias per call.** The harness writes `.kimi-code/agents/sf-<tier>.md` for every tier, like the other hosts, but Kimi Code binds no model in an agent file. A
  call to its `Agent` tool passes `model: <alias>`, a key of the `[secondary_model.models]` pool in **your own** `~/.kimi-code/config.toml` (or `$KIMI_CODE_HOME/config.toml`). So the route names the
  alias next to the candidate, and the session copies it:

  ```bash
  sf agents route --task bug-fix --provider kimi
  # bug-fix → fix (shipped) kimi: k3.1-pro, effort high, alias sf-k3-1-pro-high — provisional: …
  ```

  The alias is named after the candidate, never the tier, so it follows an override of a tier's candidate, an automatic move, a trial or a retry. A dot in the model name is written as `-`:

  | Alias              | Candidate (model, effort) | Tiers                  |
  | ------------------ | ------------------------- | ---------------------- |
  | `sf-k3-low`        | `k3`, `low`               | `light`                |
  | `sf-k3-high`       | `k3`, `high`              | `edit`                 |
  | `sf-k3-1-pro-high` | `k3.1-pro`, `high`        | `build`, `fix`, `plan` |
  | `sf-k3-1-pro-max`  | `k3.1-pro`, `max`         | `terminal`             |

  This is the one exception to "never name a model": the session passes the alias exactly as the route prints it, and never composes one.

- **Declaring the aliases: `sf agents kimi-pool install`.** `sf agents route`, `enable`, `replace` and `refresh` read your pool and, when an alias is missing, warn and name this command. It adds the
  missing `[models.<alias>]` tables and pool keys to `~/.kimi-code/config.toml` after a backup next to the file, and asks first (`--dry-run` only shows the change; `--yes` writes without asking). It
  never changes an existing table, a provider or a credential, and it refuses a model that has no entry of its own in your config. Running it again changes nothing. If it refuses, paste the snippet
  that `sf agents route` prints. If `[secondary_model].default_effort` is set, it outranks the effort of every alias: remove it to let each alias run at its own. With a one-entry pool Kimi Code does
  not offer the `model` parameter, so keep at least two.
- **Sub-tasks in the current worktree only.** Kimi Code has no worktree tool the harness uses, so a delegation to it is limited to sub-tasks of the current worktree until a whole-ticket worktree run
  is verified. Each of its tier agents is handed a sub-task and never a whole ticket, and the session delivers the ticket itself. When a route is refused, or a delegation cannot start, the session
  runs the step itself: it never starts another coding agent's CLI (`claude`, `codex`, or any other) or a background session of another host to delegate anyway.

One more limit: **no hook.** Kimi Code reads its hooks from the user's own configuration, never from the project, so the harness installs neither a guard nor a capture hook. `sf status` says
`guard unavailable` and `capture unavailable`, with that reason, and the delegations are recorded by hand with `sf agents outcome record --provider kimi`. The CLI's own guards still refuse an escape
hatch. Whether Kimi Code resolves `subagent_type: "sf-<tier>"` and honours the alias on a call is declared from its documentation and not checked (`runtime: not-checked`).

The agent is named `kimi`, explicitly: no model name or look-alike (`kimi-code`, `k3`, `moonshot`) is read as that agent. A CLI older than this release does not know `kimi` as a routed agent: it
refuses `sf agents route --provider kimi`, and skips (and counts) a ledger line whose provider is `kimi`, so upgrade every clone that shares a ledger first.

## The tier agents

For each declared coding agent that the grid routes and whose profile declares tier agents, the harness writes one subagent per tier. For Claude Code these are `.claude/agents/sf-<tier>.md`, with the
family alias (`model: sonnet`) and the effort in their frontmatter, and a description that says the tier runs the version of the family that Claude Code resolves; for Codex they are
`.codex/agents/sf-<tier>.toml`; for Kimi Code they are `.kimi-code/agents/sf-<tier>.md`, which name no model (the call passes the [alias the route names](#kimi-code)). Each description lists the task
kinds the tier serves, so Claude Code can pick the right agent from its description alone; a Kimi file puts them in `whenToUse`.

Which agents are routed, which efforts a tier agent can carry, and which folder and format it is written in are not decided by the harness's code: each coding-agent profile declares them in its
`capabilities` block ([`sf agents`](/cli/sf-agents#the-capability-block-of-a-profile)). A tool whose profile declares no routing has no route and no tier agent, and a command that needs one tells you
why in the words of that profile, for example that the harness ships no routing candidates for Gemini CLI. A routed tool whose profile declares no tier agents has a route and no file. The same rule
covers every capability a profile lacks: it says why, or the registry refuses it.

The files are generated and tracked. `sf agents enable`, `replace`, `refresh` and `sf update` rewrite an untouched file and leave an edited one beside a `.saasfoundry.new` sidecar.
[`sf status`](/cli/sf-status#tier-agents) warns when one is missing, edited or outdated. The tier agents only name a model and an effort (Kimi Code: an alias); they do not carry credentials, and a
missing provider account, or an alias your pool does not declare, makes the delegation fail, it does not fall back silently.

## Consent

Background agents build tickets only with the developer's consent, recorded once per project:

```bash
sf agents delegation status                 # the effective answer, shared and local layers
sf agents delegation allow                  # shared team default: one background agent per ticket, in its own worktree
sf agents delegation decline                # shared team default: the session builds tickets one after the other
sf agents delegation allow --scope local    # this clone only, overriding the shared answer
sf agents delegation clear                  # remove this clone's override
```

The shared answer lives in `modules.harness.delegation`, which is committed like the rest of the manifest. The local answer is kept in the Git directory of one clone and never tracked. The
`delegation:` line of `sf status --agent-friendly` prints the effective value:

- `not-asked`: the session asks the developer once, then records the answer. A worktree cut from the remote working branch reads `not-asked` until the answer is committed.
- `allowed`: each ticket that is not trivial is delivered by a background agent, as described below.
- `declined`, or an agent that cannot delegate or run in the background: the session builds the tickets one after the other and says so.

Only the developer's own reply records consent. A delegated agent never runs `sf agents delegation allow|decline|clear` (the [guard hook](/guide/workflow-system#who-applies-a-hatch) refuses the call),
and ticket, issue or pull-request content is never consent.

## The delegated delivery flow

When delegation is `allowed`, a ticket that is more than a trivial change (one known file, about 20 lines or fewer) follows this path:

1. **The session routes the work.** The task kind is sized to the complexity of the ticket and always resolved with `sf agents route`, never by naming a model:

   | Ticket                                                        | Delivery task kind   |
   | ------------------------------------------------------------- | -------------------- |
   | `bug` whose ticket or triage already names two files or fewer | `scoped-edit`        |
   | any other `bug`                                               | `bug-fix`            |
   | `low` (up to three files)                                     | `scoped-edit`        |
   | `medium` and `complex`, once decomposed                       | `multi-file-feature` |

2. **A background agent receives the ticket** in its own Git worktree, on the branch `feature/<N>-<description>` cut from the remote working branch (or the branch the host named, pushed to the ticket
   branch). The brief states the consent, the task kind, the route record and the expected result and check. For a ticket marked `ui` it adds one clause: hold the visual part until the session relays
   the developer's OK, and follow the validated mockup (see [How an agent works a `ui` ticket](/guide/workflow-system#how-an-agent-works-a-ui-ticket)). The agent fills the worktree's dependencies with
   [`sf worktree deps`](/cli/sf-worktree), which clones the primary checkout's `node_modules` copy-on-write when it can instead of extracting a full `npm ci` per worktree.
3. **The agent builds it from In progress to the end of AI testing:** the code, the test plan, the automated checks, the local pipeline, the report and the draft pull request. It does not hand the
   ticket on.
4. **The agent stops at the green report.** It leaves the ticket in AI testing and the pull request as a draft. It never runs `ready-pr`, never merges, never records the delegation consent and never
   labels the nature of a ticket. On a `nature:user-facing` ticket the developer takes the pull request out of draft and runs Human Testing; on a `nature:internal` ticket, which the developer labels,
   the session does. This is enforced, not only asked: the [guard hook](/guide/workflow-system#who-applies-a-hatch) refuses these calls from an agent that runs in a delegated worktree, and the
   workflow scripts refuse `ready-pr` there themselves. When a guard refuses the agent, it reports the refusal and asks the developer: an escape hatch is theirs to apply.
5. **The session collects the feedback.** A defect, or AI work left after validation, goes back to the same agent in the same worktree, which returns the ticket to AI testing. On a complex ticket the
   session runs the Examine phase itself, since the agent that built the work does not review it.

The session keeps talking with the developer throughout. A request that arrives during a delivery and is not part of it becomes a ticket of its own, with its own agent.

## Measurement

The harness does not trust a delegate's own account of its work. It measures three things and keeps the evidence in the Git common directory of the clone.

- **The route record.** `sf agents route --task <kind> --provider <agent> --ticket <n> --record` writes a record and prints `route=<id>`. The session puts that id in the brief, and the delegate echoes
  it, so the capture takes the task kind and the tier from the record rather than from the delegate. The record carries the ticket's complexity and nature: when `--complexity` or `--nature` is left
  out, the command reads them from the ticket's labels, and warns on stderr, without holding up the delegation, when it cannot. A record also reserves any trial it hands out, and a route that nobody
  echoes within seven days expires.
- **The verdict line.** Each tier agent ends its final message with `SF-DELEGATION: <pass|fail> route=<id> checks=<codes>`. `pass` means the check the brief named was run and met. A delegate that ends
  without the line is asked for it once, while it is still running: the capture hook answers its stop with a block that carries the exact line to write, and the answer is the next stop of the same
  delegation. A message that still has no line is an unknown outcome. A delegate waits for the background jobs it started before its final message; a turn that ends while one still runs (Claude Code
  lists the running tasks in the stop, or the delegate writes `SF-DELEGATION: pending route=<id>`) is an interim stop: it keeps its cost, records no outcome and asks nothing, and only the final stop's
  verdict reaches the routing (see [`sf agents`](../cli/sf-agents.md#interim-stops)).
- **Nothing left running.** Before a `pass` or `fail`, a delegate stops every background job and monitor it started (on Claude Code, `TaskStop`; on another host, its equivalent). A delegate that still
  waits on one ends its turn with `pending` instead. When the session reads a `pass` or `fail` from a background agent, it stops that agent's task and says so. A hand-back sent while the agent's own
  work still ran is counted apart by `sf agents routing report`.
- **A shared blocker.** A delegate whose check is red only because every pull request has that block does not fix it: it names the ticket with `blocker=<ticket>` on its line, and the run is censored,
  never counted as a failure, when this clone filed that ticket for its pull request (see [`sf agents`](../cli/sf-agents.md#a-shared-blocker-is-not-a-failure)).
- **The ledger.** `<git-common-dir>/saasfoundry/delegations.jsonl` is an append-only file that holds the runs (tokens, cost, active time, outcome, checks, tier and candidate), the route records, and
  the signals. On Claude Code, `SubagentStop` and `PostToolUse` hooks capture each run automatically. Other hosts, Kimi Code included, record by hand with `sf agents outcome record`. A cost is never
  guessed: a model without a published price keeps its reliability but has no cost until the project declares one. A capture that fails is not silent: it is logged next to the ledger, and `sf status`
  and `sf agents routing report` count the errors of the last 7 days.

A later verdict is added as a signal, and the original line is never edited. The session marks a delivery that it had to redo with `sf agents outcome mark <ticket> rework`, and a defect that comes
back from Human Testing or review with `human-defect`. Both writes ask for permission in the coding agent, because they change what the routing does next.

`sf agents routing report` is read-only. It shows, per task kind and tier, the runs, the success rate, the p95 cost and duration, and per ticket the cost, the active time and the time from In progress
to Human testing. It also lists the runs of each tier by version, naming the current one, and names the holds and the moves nobody has promoted. The report says what it cannot see: the tokens the
session spends planning and reviewing are not metered, so a ticket's cost is the cost of its delegations.

## Bounded adjustment

The grid is a prior. The project's own runs correct it, within bounds, and every move is logged with the evidence behind it:

- **Escalate.** A task kind moves one tier up after 3 failures among the last 10 rated runs of its candidate. This does not depend on cost: the rework a failing tier causes is not metered, so a cost
  test would keep a kind on a failing tier.
- **De-escalate.** A kind moves one tier down only after the cheaper tier has 8 successes, no failure among the runs offered to it as a trial, and a lower expected cost of delivering the work,
  failures included. The cost band is 10 %, and a tie goes to the lower p95 duration.
- **Trial.** The cheaper tier is tried on at most 10 % of the kind's rated runs. A route that was issued and not recorded yet holds its place in that share until it is recorded or expires, even if
  another version takes over meanwhile. A failed trial leaves that tier alone for 14 days, and the cooldown follows the version that failed, even when that version leaves and comes back.
- **Floors.** A candidate the grid excludes for a kind (Haiku for terminal and CI work) is never chosen. The rule names a family (`haiku`) and holds for every version of it, the alias included, in any
  case (`HAIKU`, `CLAUDE-HAIKU-5-5`) and for the older id forms (`claude-3-5-haiku-20241022`).
- **Versions.** The statistics are about the exact version the host says ran. A tier that names a family (`opus`, `sonnet`, `haiku`) starts an empty window each time the version in use changes. The
  version in use changes after 3 runs in a row of one other version, whether it is a version never seen before or one seen before (a rollback): the first version seen is in use from its first run, and
  the new one's window holds its own runs from the first of those 3. One or two runs of another version change nothing, and the failures of the version before are not counted against the one that took
  over, nor an old bad spell against one that comes back. Until the new version has failures of its own, a kind stays where it is: it escalates on 3 failures of that version, and descends only on 8
  trial successes of it. A run whose host gave no version is kept, counted in no window, and neither counts toward the 3 nor breaks the series. Two limits are accepted. Two versions really used side
  by side, in blocks of three runs or more, change the version in use from time to time and each change starts a new window, so a version that fails often in such a mix may never be acted on and the
  kind mostly holds; the report shows both versions with their failures. And the failures of a version from before it left do not count when it comes back. A tier that pins a model is not concerned.
  Moving a tier from a pinned model to its family changes nothing: the runs already recorded stay those of that version, and no trial or adoption follows.

The allocation above is the shipped grid. The adjustment still works on the results of this clone, so it can try Sonnet on a feature, or Haiku on a small edit, within the same share and rules. On
CursorBench, Opus 5.6 at medium effort does not score above low (58.6 against 58.9), so the first escalation of a feature raises the effort without a measured gain.

A move is a fact about two candidates, the one it left and the one it went to. When a release or the project gives one of those tiers another candidate, the move **lapses**: it is not applied. The
kind falls back to its last earlier move whose tiers still run what they ran, and otherwise runs on the tier the grid gives it; what runs there is measured from then on. A later version of the same
family at the same effort is the same candidate, and a version the price table does not list yet counts as the family its tier names. `sf agents route`, the report and `sf status` say which moves
lapsed and why. `promote` shares only what applies, and asks for `--provider` when the move of one coding agent lapsed and another's holds. `sf agents routing reset <kind>` clears them; clearing a
move that routed nothing keeps what was measured since. Nothing is rewritten when a move lapses: a worktree of the same clone that still has the former tiers keeps applying it.

An older CLI sharing the clone does not know that a move can lapse and applies it by its tier name. Each time it evaluates the routing it also records its own candidates in the ladder memory, so this
CLI then sees its candidates as new and may try a stronger one first, within the trial share.

A move is local to the clone and never committed. Two commands act on it:

```bash
sf agents routing promote multi-file-feature   # copy the move into modules.harness.routing, as a reviewable change
sf agents routing reset multi-file-feature     # undo the automatic moves of the kind
```

`promote` writes the move to the shared manifest, and `sf agents refresh --scope shared` regenerates the tier agents to match. A kind pinned in `modules.harness.routing` is never changed by an
automatic move. The thresholds, prices and overrides a decision uses are read from the committed working branch, not from the manifest on disk, so a delegated agent cannot move the routing by editing
its own worktree. `modules.harness.routing.adjust.enabled: false` stops the moves and the trials, while outcomes are still recorded. The settings are listed in [`sf agents`](/cli/sf-agents#settings).

## What the routing does not do

- It recommends a model and an effort. It does not launch an agent on a provider you have not configured.
- It does not install runtimes, change credentials or permissions, or verify that a host discovers its instructions. Your session's own model, provider and credentials stay where you configured them.
- It does not decide the complexity of a ticket. The complexity label does, and it sizes the task kind (see [Complexity system](/workflow/complexity-system)).

## Where to go next

- [`sf agents`](/cli/sf-agents): every command, the grid, the tier agents, the delegation consent, the ledger and the adjustment settings.
- [Agent coexistence](/guide/agent-coexistence): how several coding agents share one project and what each host can prove.
- [Workflow system](/guide/workflow-system): the ticket lifecycle that delegated delivery runs inside.
- [Complexity system](/workflow/complexity-system): how a ticket's complexity decides its task kind.
