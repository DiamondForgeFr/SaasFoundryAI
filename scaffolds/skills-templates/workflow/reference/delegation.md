# Delegating work to another agent

How to route a step, hand a ticket over and record the delegation. Who builds a ticket, the consent and the worktree of every ticket are in the project instructions: "Session orchestration and
delegated ticket delivery" and "Parallel implementation and Git worktrees".

## Delegation routing

Name a **task kind** from the routing grid, never a model or an agent type:

| Task kind            | Typical step                                                                        |
| -------------------- | ----------------------------------------------------------------------------------- |
| `exploration`        | Analyze: codebase, documentation and web research                                   |
| `planning`           | Plan, when it is delegated                                                          |
| `scoped-edit`        | A change confined to one or two files, or a scoped `bug` or `low` delivery          |
| `multi-file-feature` | A feature spread over several files, or a decomposed `medium` or `complex` delivery |
| `bug-fix`            | Diagnosing and fixing a defect                                                      |
| `tests`              | Writing or repairing tests                                                          |
| `prose`              | Documentation and other prose                                                       |
| `review`             | Examine (security, logic, performance) and diff review                              |
| `terminal-ci`        | Shell, build and CI work, long test runs                                            |

1. **Resolve the tier.** Run `sf agents route --task <kind> --provider <current-agent>` (`claude-code`, `codex` or `kimi`) and hand the work to the `sf-<tier>` agent it names. A route that prints
   `alias <name>` (Kimi Code binds no model in an agent file) is the one exception: pass that alias, copied from the route and never composed, as the `model` of the delegation call.
2. **Decompose before delegating.** A subtask handed to a tier below the orchestrating session states its **file set** (the files it may touch), its **expected result** and its **check** (the command
   or observation that proves it). A subtask that cannot state all three is split until it can; one that still cannot stays in the session and is never handed to a lower tier.
3. **No route.** When the route fails or the agent cannot delegate, run the step in the session, sequentially, and report that a self-review is not an independent review. A refused or failed route is
   never worked around by starting another coding agent's CLI (`claude`, `codex`, or any other) or a background session of another host. A host with no worktree support (`worktrees: none` in
   `sf agents catalog --json`) delegates sub-tasks only, through its own native sub-agent tool.

## Delegated ticket delivery

The delivery of one ticket to one agent, from In progress to the end of AI Testing, once the `delegation:` line says `allowed` (the states and who records them are in the project instructions). A
`native` host opens the worktree for its delegate (Claude Code's `isolation: "worktree"`); a `manual` one (`sf agents catalog --json`) opens it with git, as "Parallel implementation and Git worktrees"
says, and hands the delegate its path; the delegate fills its dependencies there with `sf worktree deps`.

The delivery task kind is sized to the work. The complexity profile declares it (`steps.execute.taskKind`):

| Ticket                                                                        | Delivery task kind                                                    |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `bug` whose ticket or triage already names the files to change (two or fewer) | `scoped-edit` (`steps.execute.scopedTaskKind`)                        |
| any other `bug`: the files are known only after the diagnosis                 | `bug-fix`                                                             |
| `low` (it may touch up to three files; the delivery stays a `scoped-edit`)    | `scoped-edit`                                                         |
| `medium`, `complex`                                                           | `multi-file-feature`, once decomposed (planning stays in the session) |

1. **Brief the agent** with the ticket, its approved plan, the branch name, its base and its worktree, the decomposition (file set, expected result and check per child), the consent
   (`delegation: allowed` and where it comes from: a worktree cut from a remote branch reads `not-asked` until the answer is committed) and the stop line below. The base is what
   `workflow-cli.sh base-branch <ticket>` prints (the line of its stream or milestone, else the working branch): the worktree is cut from `origin/<base>`. For a ticket marked `ui` the brief carries
   one more clause: **hold the visual part until the session relays the developer's OK, and follow the validated mockup** ([ui-gate.md](ui-gate.md), "Working a `ui` ticket"); when the developer has
   already approved the mockup, the brief names it and there is nothing to hold. Resolve the tier with `sf agents route` and never name a model (the alias a route prints excepted). The agent that
   receives the ticket builds it itself: it does not hand the whole ticket on again, and it creates its own branch inside its worktree (In progress status document). When the host names the worktree
   branch itself (Claude Code's `isolation: "worktree"` gives `worktree-agent-<id>`), the brief names the ticket branch and the agent pushes to it (`git push origin HEAD:<ticket branch>`): `create-pr`
   accepts that branch when `origin` holds it at the local `HEAD`, found on its own or passed as `--head <ticket branch>`.
2. **The agent's line.** It follows the In progress and AI Testing status documents, which hold the test strategy (the brief does not restate it): it delivers the children, posts the test plan, runs
   the automated and heavy checks, posts the `## Test report` comment and opens the draft PR, then stops with the ticket still in AI Testing. It never merges, never runs `ready-pr` and never records
   the delegation consent. The session takes it from there: the Examine of a `complex` ticket, then the transition the AI Testing status document names. It runs `ready-pr <ticket>` and
   `draft-pr <ticket>` from the primary checkout, on the working branch, never in the agent's worktree: they find the ticket's one open pull request and check its head on origin (`--pr <number>` picks
   one of several).
3. **One agent per ticket.** Several tickets may be in flight, each with its own agent and worktree. A request outside the running ticket becomes a ticket of its own, handed to its own agent.
4. **Hand-backs.** A defect reported in review or testing, or the AI work the validation leaves (non-regression tests, follow-ups), goes back to the same ticket's agent in the same worktree, which
   returns the ticket to AI Testing when the change calls for retesting.

## Measured delegations

Every routed delegation is recorded in the clone's ledger, and the routing adjusts itself from it (`sf agents routing report` shows what it did). What a delegate says about itself is not believed: the
task kind, the tier, the ticket and whether the run is a trial come from a **route record** the session issues.

- Issue it when you route the work: `sf agents route --task <kind> --provider <current-agent> --ticket <n> --record`. It prints `route=<id>` (`--json` gives `routeId`): put that id in the brief. The
  complexity and the nature of the ticket are read from its labels, so `--complexity <level>` and `--nature <nature>` are optional: pass one when the ticket has no such label, or when the command
  warns on stderr that it could not read it (the record then carries none). A route read without `--record` records nothing. An id serves one agent for seven days, and a trial it hands out holds its
  place in the share until the delegation is recorded; a run echoing an id unused for seven days is censored.
- The tier agent closes its final message with `SF-DELEGATION: <pass|fail> route=<id> checks=<codes>`; a hook records the cost, the active time and that verdict. A delegate that ends without the line
  is asked for it once, while it is still running: its answer is the next stop of the same delegation. A run with no id, or one not issued for that tier, is censored. A `pass` needs a real check among
  the codes; `self-review` alone is not one.
- **Nothing left running.** Before a `pass` or `fail`, the agent stops every background job and monitor it started (Claude Code: `TaskStop`; elsewhere the host's equivalent), or ends with
  `SF-DELEGATION: pending` while it waits on one. On a `pass` or `fail` from a background agent, the session stops its task (Claude Code: `TaskStop`) and says so; the routing report counts a verdict
  sent while its work ran.
- When a delegation fails and you retry it on a stronger tier, route the retry with `--retry-of <route id>` (with `--record`): it answers one tier above the one the failed run used and is never a
  trial; that link alone says the earlier run did not do the job.
- A resumed agent is one delegation: the cost and active time of all its stops are added.
- Run `sf agents outcome mark <ticket> rework` when the session had to rework what an agent delivered, and `sf agents outcome mark <ticket> human-defect` when a defect comes back from Human Testing or
  review: the delegation then counts as a failure. It marks the kind that delivered the ticket (`multi-file-feature`, `scoped-edit`, `bug-fix`, `tests`, `terminal-ci`) and never a `review`;
  `--kind <kind>` names another.
- When `sf agents route` answers `trial: true`, delegate to the tier it names: the route record already says the run is a trial, and only the trials it offers count toward moving a kind down.
- `sf agents outcome record` records a run by hand, for a host without hooks. It asks permission, is shown in the report and never moves the routing. A developer override in `modules.harness.routing`
  is never changed by the routing.
