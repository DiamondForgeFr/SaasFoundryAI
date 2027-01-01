# Model replay bench

A maintainer tool that measures which model delivers a ticket best, on real tickets this repository has already fixed (ticket #934). The shipped routing grid rests on public benchmarks, not on this
bench (decision of 2026-12-24, #1520): the bench gives a second reading on this repository's own tickets, and never changes the grid. It lives in `tests/bench/`, runs with `npm run bench` and is
**never shipped** in the npm package (this page is: it is documentation).

## What it measures

Each run hands one model a ticket of this repository, in a copy of the code as it was the day before the fix, and lets it work with a few tools. The run is then graded by the tests the real fix
shipped with, which the model never saw. A task is **passed** when:

- the graded tests pass (and at least as many ran as the fix's run showed: a spec that runs no test proves nothing);
- the model stayed in the files the ticket concerns (the documentation and the tests it wrote outside them are **extra work** and never fail it, see
  [Extra work and the scope rule](#extra-work-and-the-scope-rule));
- the mirrored copies of a file (a skill script exists three times in this repository) agree;
- it introduced no type error in a file it changed. Lint is recorded and never required.

The number to read is the **cost per passed task**: what a candidate spent on all its runs, failures, cut-off runs and errors included, divided by the tasks it passed, with the **wall-clock time per
passed task** beside it. The cost of one attempt is shown only to read the first against: a model that costs a fifth per attempt and passes a quarter as often is not cheaper.

A candidate is a model at an effort: `claude-sonnet-5-6@high`. The exact model id that answered is recorded for every run, and a run answered by another model than the one asked for (a fallback) is
kept in the ledger and never counted. Claude Code also calls a small helper model of its own inside a run: that model is recorded as a helper and its cost is counted, and it never makes the run
invalid.

There is **one trial per cell**: one run per task and per candidate. A run that reaches its deadline, its cost cap or its turn limit is a failed attempt of the candidate, with its cost. Only a run
lost to the infrastructure (an error of the host, not of the model) is left out of the pass rate, counted and listed, and its cost still counts.

## The corpus

Sixteen tickets in `tests/bench/tasks/<ticket>.json`: twelve of an ordinary day's work, four scoped edits and eight bug fixes (#562, #834, #838, #839, #866, #882, #890, #895, #903, #913, #914 and
#920), and four hard tasks (#1152, #1301, #1445 and #1479, see [the hard tasks](#the-hard-tasks)). The kind of a task is `scoped-edit`, `bug-fix` or `multi-file-feature`, the three kinds of the
routing grid the bench informs (`scoped-edit` goes to the edit tier, `bug-fix` to the fix tier, `multi-file-feature` to the build tier). Each file holds the ticket text, the messages its tests pin
(stated in the prompt, so a model is not graded on a wording it could not know), the tests that grade it, the files the model may change and the commit before and after the fix. For each one,
`npm run bench -- verify` checks, **inside the grading sandbox** (below), that the graded tests **fail** at the commit before the fix and **pass** at the fix, and records both the result and that it
was proven in the sandbox (`sandboxed: true`) in the file. A ticket whose tests cannot run inside the sandbox leaves the corpus, with the reason.

`verify` needs the history of those commits, so it runs on a full clone. A shallow clone, like the one the CI makes, has none of it, and the specs that read it skip themselves.

## Running it

You need **macOS**, Claude Code 2.1.285 or newer logged in with your **subscription** (the runs use it, not an API key), and `npm ci`. The bench grades a model's code and refuses to run, grade or
verify without `/usr/bin/sandbox-exec` (the macOS Seatbelt sandbox): there is no unsandboxed mode and no flag for one. Nothing is called until you type `run`.

```bash
npm run bench -- list                       # the corpus
npm run bench -- selftest                   # free: proves the grading sandbox on this machine
npm run bench -- verify                     # free: inside the sandbox, the tests fail before each fix and pass after it
npm run bench -- verify --alternates        # free: also grades the second solution of a task (tests/bench/alternates/<ticket>.patch) as a model's run is graded
npm run bench -- plan --budget 40           # free: safety checks, the runs in order, the caps, what it can say about cost
npm run bench -- init-report                # $0.01 a start: reads what Claude Code reports about the session of a run, and stops before any request
npm run bench -- run  --budget 40           # spends your subscription
npm run bench -- report .bench/<run id>     # rebuild the report from a ledger
npm run bench -- report .bench/<a> .bench/<b> --out .bench/merged   # one report for several benches of the ticket (after a replay)
```

`init-report` starts the real `claude` once, with the settings, the environment and the lifetime ledger of a run, on the first task of the corpus, at `claude-haiku-5-5`, `--max-budget-usd 0.01`, and
stops it at the `system/init` event, **before it sends a request**. It writes `.bench/<id>-init/init.json` and prints what the session reports (tools, plugins, permission mode, sandbox, messaging
socket) and every deviation the bench would stop on. It is charged `$0.01` in the lifetime ledger like any run, and counts in the budget. The first real report of Claude Code 2.1.357 is kept,
redacted, in `tests/bench/fixtures/init-report-2.1.357.json` and the specs are built on it; after an upgrade of Claude Code, run `init-report` again and read what changed.

`--budget` is required. `--candidates` is a comma list of `model@effort` or `model@effort:cap`, where the cap is the most one run may spend (`--run-cap`, 2.00 by default, applies to a candidate that
has none); without it the default plan below is used. The other options: `--tasks 890,903` (default: the whole corpus), `--max-turns` (40), `--timeout-min` (20, a wall-clock limit that ends the whole
process group), `--auth login|token` and `--shell sandboxed|none` (both below), `--reserve` (the overshoot reserve, 0.25 by default, never under 0.10), `--claude <path>` (the executable) and
`--out <directory>` (default `.bench/<run id>/`).

### The first calibration

The default plan is four candidates, one effort each, on every ticket of the corpus, **one trial per cell**. The first calibration ran it on the first twelve tickets (eight bug fixes and four scoped
edits); `--tasks` names a part of the corpus:

| Candidate                | Role                            | Cap per run |
| ------------------------ | ------------------------------- | ----------- |
| `claude-opus-5-5@medium` | the reference: today's fix tier | $2.50       |
| `claude-opus-5-6@medium` | its successor                   | $2.50       |
| `claude-sonnet-5-6@high` | the family of executing kinds   | $1.50       |
| `claude-haiku-5-5@high`  | the cheapest                    | $0.75       |

The build tier of the grid today is `opus` at low effort (`sf-build`), which this plan does not run; when the plan was drawn it was `claude-sonnet-5-5` at `xhigh`. `claude-sonnet-5-6@high` reads how
the executing family would do on build work. That is 64 runs (48 on the first twelve tickets), and the page does not quote a cost per run: it has none to quote.

**The cost of a run is unknown until a pilot has measured it**, and the whole plan very likely costs more than the $40 ceiling (the caps alone add up to $116 on sixteen tickets, $87 on the first
twelve). So the order is one task on every candidate before the next task: when the budget ends the bench, the rows that exist are complete and compare.

`plan` says how many complete tasks the budget is **sure** to pay: it replays the gate of the runner on the plan with every run (the probe first) costing exactly its cap, which is the most a run is
charged. Each run needs its cap plus the 25 % reserve free (the default of `--reserve`), so with `--budget 40` and the caps above the answer is **5 complete tasks of 16** (five rows of $7.25 and one
run of the sixth); real costs under the caps pay for more. The order is kept: a stop leaves complete rows.

1. Run a pilot of two tasks: `npm run bench -- run --tasks 890,903 --budget 10`. It measures the real cost of a run of each candidate and proves the isolation on your machine.
2. Run `npm run bench -- plan --budget 40` again. It reads the real costs the pilot recorded, and prints, per candidate, the mean cost of a run, the cost of the planned runs at that mean and the
   expected total. Before any real run it prints no estimate at all.
3. Run the rest with the same budget. The pilot counts in it (the next section).

**What this calibration cannot conclude.** It measures scoped edits and bug fixes of one repository, once per cell. Build tasks (multi-file features, tests) are **not measured**, and neither is the
effect of the effort setting: each candidate runs at a single effort, so a result says nothing about which effort to pick. A few points of difference between two candidates are noise. The hard tasks
below are what measures build work and the effect of an effort, on a handful of tasks.

### The hard tasks

The first calibration could not tell the candidates apart: every valid cell was passed by every candidate, so the cheapest was only the cheapest. Four hard tasks, from merged pull requests of this
repository, give a weaker candidate, or a lower effort, a real reason to fail. Each changes several source files, asks for a design the ticket does not give, and is graded by hidden specs that read
behaviour, not one implementation. They are delivered as tooling (tasks, second solutions, the scope rule and the report below): **no paid run of them is part of this delivery**, since public
benchmarks and the watch of the next releases (#1553) now carry the allocation, not further in-house runs.

| Task                                                     | Kind                 | What makes it hard                                                                                                                                                                                                                                                                                  | The mistake a weaker candidate plausibly makes                                                                                                                                                                 |
| -------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #1479 `ci` keys the manifest never holds                 | `multi-file-feature` | Three readers (`ci`, `ci.policy`, `ci.overflow`) must report an unlisted key by its name and never its value, in a set order, and still read the rest of the block; `sf ci policy set` must refuse for it even under `ci.overflow`, which it otherwise ignores.                                     | Reports at one level only, lets the stray key make `to` and `when` unusable, leaks the value of a secret into the message, or forgets that the command writes the block back and must refuse.                  |
| #1301 a hint for a refused coding-agent name             | `multi-file-feature` | A suggestion from a name against the ids and the display names (case, punctuation, one typo), with a boundary of one edit and four characters, and names that must get none, reaching five call sites with five message shapes.                                                                     | Matches ids only (`KIMI CODE` gets nothing), allows two edits (`kimi-k3` gets a suggestion it must not), fixes the central lookup and misses a call site, or rewrites the old refusal instead of prefixing it. |
| #1152 the CLAUDE.md migration points at files it removed | `bug-fix`            | Which CLAUDE.md files go is decided for every directory before any section is rewritten (the root names the apps' files); a reference is rewritten only when its target is removed; six kinds of mention stay byte for byte; a line number is the line of the original file, section after section. | Replaces every `CLAUDE.md` (the URL, `~/.claude/CLAUDE.md`, `MYCLAUDE.md`), rewrites a reference to a file that stays, numbers lines from the start of the section, or forgets the sections kept for review.   |
| #1445 a patch of an `srs:update` ticket applied twice    | `bug-fix`            | An idempotence design: a position names another entry once an entry before it is removed, so some replacements are refused, others recognised as already done, and the ids recorded are those of the list the patch produces.                                                                       | Makes every second run a silent no-op, refuses every positional replacement (too wide), loses the label of a labelled entry in the already-applied test, or records a replaced entry under its old id.         |

Fairness comes first, because an unfair task wastes the money of a run and a replay. Each prompt states every message, name, signature and answer of a stand-in that its hidden specs read, and never
the design. Each task is proven three ways, all free: the reference fix passes and the tree before the fix fails (`verify`, inside the grading sandbox), and **a second solution, written differently,
by the author of the bench (an AI, so one reading of the ticket), passes** (`verify --alternates`). The second solution is a patch of source files, `tests/bench/alternates/<ticket>.patch`, applied at
the commit before the fix and graded as a model's run is graded (scope, graded tests twice, type check). The check refuses a patch that is the reference fix again, byte for byte, in every file it
changes. A hidden spec that only the reference could satisfy fails here, before a model is charged for it.

When a model runs at several efforts, the report sets them side by side, one table per model, in a section named "Efforts of one model, side by side": the pass rate with its interval, the cost per
passed task, the cost per attempt and the wall-clock time per passed task of each effort, from the lowest to the highest, and one sentence that says only what those numbers support (the best rate, the
lowest cost per passed task, and whether any effort lies wholly below the best on its 95% interval). Whether an effort is worth its price is for a person to say.

### Replaying only what was lost

The first calibration (48 runs) lost 16 of them to a scope the host refuses to write (see "What a session can write"), and one task (#914) was graded on a limit its prompt never stated. Neither is a
failure of a model, so the remedy is to **replay those tasks only** and to read the old and the new runs together, not to start again:

```bash
npm run bench -- run --shell none --budget 40 --tasks 562,838,839,914,920
npm run bench -- report .bench/<first bench> .bench/<replay> --out .bench/merged
```

That replay (20 runs) passed 19 of them. The 20th, #920 on one candidate, was the corpus's fault: the stand-in of the graded tests answers `gh issue view --json state` with the bare word `OPEN`, the
real `gh` prints JSON, and the prompt never said which. #562 had the same kind of gap (its tests read the beginning of the logged `gh api` call, so the order of its arguments matters). Both prompts
were revised (`promptRevision` 3), so the merge sets every older run of these two tasks aside, and the next replay is these two only:

```bash
npm run bench -- run --shell none --budget 40 --tasks 562,920
npm run bench -- report .bench/<first bench> .bench/<first replay> .bench/<second replay> --out .bench/merged2
```

The merge of the three takes the first calibration for its valid runs, the first replay for #838, #839 and #914, and the second replay for #562 and #920.

`run --tasks` takes the tasks it is named and nothing else. `report` with several benches (and `--out`, which must be a new folder: the ledgers and reports of a bench are never overwritten) merges
them: each **cell** (a task on a candidate) is measured **once, by its first valid run**; a run that is not a measurement is listed in the report under "Runs set aside" with its reason, and **its cost
still counts**. A run is set aside when

- the host refused an edit of a file the task needs (`needed` in the task file: the files its real fix changed, never a glob of its scope and never a path the host always refuses) **and the model
  changed none of them**. The runner decides, from the files of the workspace once the session ended (a shell edit and a path spelled with `..` change a file too), and writes its verdict in the ledger
  (`refusal`, beside `refusedEdits`): the merge keeps that verdict, graded or not, and never reads a transcript to overturn it. Only a ledger written before has no verdict, and its transcript is read
  instead, where the host lists every refused write and every write it carried out: only a path under the workspace that transcript reports counts (the folder of another bench and a path with `..` are
  no file of the task), and a transcript cannot follow a link the way the runner did on the live workspace. A refused write of a file the task does not need (a spec, a settings file, a file of another
  task, a path the model made up inside the scope) sets nothing aside;
- the prompt of its task changed since (`promptRevision` in the task file, and the digest of the prompt each new record carries): a run made with another prompt is never merged with a run made with
  the new one, because they answered different questions. A digest is checked against the prompt of **the shell mode of its own bench** (the `shell` of its `summary.json`), since a prompt with a shell
  and one without are two questions; a digest whose bench does not say its shell mode is set aside as not verified, and benches of two shell modes are not merged into one table;
- it is a second run of a cell that a valid run already measured (a replay is not a second draw to keep the better of);
- its task is no longer in the corpus.

The merge itself is strict about what it reads:

- **The benches are read in the order they were started** (the earliest `startedAt` of each), whatever the order of the arguments, so that "the first valid run" never depends on the command line.
- **A run that is in two ledgers is refused** (the same bench named twice, or two ledgers that share a `runId`): it would count a cell twice and double the spend. Nothing is merged and nothing is
  written.
- **`--out` must not exist.** Any folder that exists is refused, whatever it holds, so that no report, bench or earlier merge is ever overwritten.
- **The runs a bench never made stay in the merge** (a stop, the budget): a task or a candidate that only exists there is still named, the cell counts as unmeasured, and the report never says that
  every cell is measured while one lacks a valid run. A never-made run is left out only when another bench measured its cell. "Not run" counts **cells** (a task on a candidate), not runs: two benches
  that both skipped one cell leave one cell to run.
- **What the benches spent includes their probes.** A probe is in no ledger, so its cost is read from the `summary.json` of its bench; a bench with no summary cannot say what its probe cost.
- **The replay command always names its candidates** (`--candidates model@effort:cap`): the default candidates are not necessarily the ones that ran, and a command without them would measure other
  models.
- **Every bench says how it ended**: the report and the command print the stopped reason of each, not only the last one's.
- **A cell whose first run was set aside after the host refused a write, and that a LATER run measured, is shown with both runs** ("Cells replayed after a refused write"): the first run, what it ended
  as, what it cost, the refused files, and the run that replaced it. The replay is always a run that came after the first one; a run set aside as a second run of a cell was not set aside for its
  refusal (an earlier run measured the cell), and is never listed there. A refusal is never a way to exchange a failed run for a second draw without it being visible.
- **No replay command is given for a task that left the corpus**: the report names the task and says it cannot be replayed.

The report ends with the command that replays the cells no valid run measures, and says nothing of them otherwise. Merging reads the benches and writes only to `--out`.

## The budget

`--budget` is a ceiling on **everything the bench ever spent on this computer for this ticket**, not on one bench. Every run is written to a lifetime ledger
(`~/.saasfoundryai/bench/ticket-934/lifetime.jsonl`, or the folder of `SF_BENCH_HOME`) before the model starts and again when it ends, and `--budget` is compared with the total of that ledger, pilot
included. The ceiling is also **in the code: $40**. `--budget` can lower it and never raise it; a larger value is refused. The check is made before **each** run, against that run's own cap. The probe
that starts every `run` (at most $0.10, see "How a run is isolated") is a run of the ledger like any other: it needs its cap and its reserve free, and its cost is counted.

Claude Code compares its spend with `--max-budget-usd` after a response arrives, so a run can pass its cap by the cost of one response ("Budget headroom" in the Claude Code documentation). The bench
therefore holds a reserve of 25 % of the cap: a run starts only if the money already spent, its cap and that reserve fit in the budget. `--reserve` can raise it and **cannot lower it under a floor of
0.10** (10 % of the cap, `MINIMUM_RESERVE` in `tests/bench/budget.ts`): `--reserve 0` is refused, by the command line and by the gate itself, because with no reserve the caps would reach the ceiling
to the cent while a single response can carry a run past its cap. The first run that does not fit ends the bench, and **every run not made is a line of the ledger** (`skipped-budget`, with its
reason). Nothing is retried: a failed run is a failed row and its cost counts.

Two benches cannot run at once: a lock file (`lock.json`) in the lifetime folder refuses a second one, and a lock whose process is gone is taken over.

**What the ledger is, and is not.** It protects an honest user on **one computer**: it stops you spending the ceiling twice by running the bench twice, from one checkout or from another, and it
survives a crash. It is **not a security control**. It is a file in your own home that you can edit or delete, it knows nothing of another computer, another account or another subscription, and
nothing in it stops a person who means to spend more. The $40 in the code is a guard against a mistake, not against intent.

A run is charged at its **cap**, not at what it reported, whenever what it reported cannot be believed or is missing:

- the run was interrupted (below), or reached its deadline with no result;
- it reported an error with a cost of 0, or no cost, or a cost its tokens cannot explain (the bench prices the tokens it was told of at the catalogue rates, with a margin for the long-prompt rates and
  the cache, and compares them with the reported cost and with the sum of the per-model costs);
- an event of a hook appeared in its stream, which isolation forbids and which says nothing of what the hook did.

The amounts are `total_cost_usd` of Claude Code: an **estimate at list price**, not a bill. A subscription is not billed per token. The bench stops if the host reports no cost for a run that ended
normally, or prices a model with anything but its list price, or reports a cost it cannot check against the tokens, because the budget could not be enforced. A model with no price in
`src/harness/model-prices.json` is refused before anything starts.

### If the bench is stopped

`SIGINT`, `SIGTERM`, `SIGHUP`, an uncaught error or an unhandled rejection ends the whole process group of the run that is live, charges that run at its cap in the lifetime ledger, removes its
workspace and skips the remaining runs (`interrupted`, with the signal). The ledger is written before the model starts, so even a kill that nothing can catch (`SIGKILL`, a power cut) leaves a run
**started and never closed**: the next bench finds it, charges it at its cap, ends its process group if it is still alive and says so, before it counts anything else.

A kill that nothing can catch also leaves **what the bench had made outside its own folders**: a workspace, the canaries of the probe, the dummy Keychain item. The ledger therefore carries a
**journal**: each of those is written down (`created`) **before** it exists, and again (`removed`) when it is gone. At its next start, with the lock held, the bench takes away exactly what the journal
says was made and never removed, and nothing else, and prints a `leftover:` line for each. Before it removes anything it checks that the item looks like what only the bench makes: a workspace is a
folder named `sf-bench-*` directly in the folder of the workspaces (or in the temporary folder, for a grading export), a canary is a file named `sf-bench-canary-*` (or the folder of the sibling
canary), the Keychain item is a service named `sf-bench-canary-*`. A line that does not match, a relative path or one with `..` is **refused and left alone**, whatever the file says; a link is
removed, never what it points at; a removal that fails stays in the journal for the next start.

## How a run is isolated

A run must not read the repository, the history of the fix, your configuration or your network, and must not change anything outside its folder. That is arranged, then proved.

- **The workspace is an export, not a worktree.** `git archive` writes the tree of the commit before the fix into a folder of its own, `~/.saasfoundryai/bench/runs/sf-bench-…`, outside the repository
  and **outside every temporary folder** (see "The model cannot read the temporary folders" below), and `git init` makes a repository of it with one commit, no remote and no alternates. A linked
  worktree shares the object store, so the fix commit would be one `git log --all` away; here it is not in the workspace at all. The folder is removed when the run ends. Agent configuration files
  (`.claude/settings.json`, `CLAUDE.md`, `AGENTS.md`, `.mcp.json`, rules, agents, commands) are not exported, and the git hooks are off. `node_modules` is copied (copy-on-write where the file system
  allows it), never linked.
- **The graded tests are not in the workspace.** They are copied from the fix commit after the run, into another folder (below).
- **The environment is an allowlist.** The variables a run gets are listed under "Environment variables" below. No `GH_TOKEN`, `GITHUB_TOKEN`, `SSH_AUTH_SOCK`, `ANTHROPIC_API_KEY` (it would replace
  the subscription) or `CLAUDE_CODE_EFFORT_LEVEL` (it would override `--effort`) reaches it. The preflight lists those your shell has and says they are not passed.
- **Claude Code is started with** `--safe-mode`, `--setting-sources project` (your user settings are not read), `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`, `--disable-slash-commands`,
  `--no-session-persistence`, `--permission-mode dontAsk --permission-prompts none` (`default`, with the same two denials, under a token and a sandboxed shell: below), six built-in tools (`Bash`,
  `Edit`, `Glob`, `Grep`, `Read`, `Write`; five, with no `Bash`, under `--shell none`, below) and a `--settings` file that turns the OS sandbox on with no network host allowed, refuses reads and
  writes outside the workspace, hides the checkout of the repository and its `.git`, and denies `git push`, `gh`, `curl`, `security` and the like. `--bare` is not used: it reads only
  `ANTHROPIC_API_KEY`. Each flag, setting and variable is cited in `tests/bench/adapters/claude.ts` with the page of the Claude Code documentation it comes from, and the preflight checks every flag
  against `claude --help`. `--max-turns` is documented and absent from `--help`; it is the one exception.
- **The session reports what it loaded, before its first request.** The `system/init` event must show: the workspace as working directory, the permission mode of the run (below), no MCP server, no
  skill, no tool beyond the six, the sandbox on (`sandbox_enabled`), the model asked for, a credential source that is not an API key, and a version of at least 2.1.285. Any hook event, or any
  deviation, ends the process group before it spends anything, records the run as `isolation-failed` and **stops the bench**: an isolation that cannot be proven stops the run instead of going on.
- **The built-in plugins are accepted by name, per version of Claude Code, and nothing else is.** Claude Code 2.1.357 lists seven `plugins` in every session, **even with `--safe-mode`**, all with the
  path `builtin` and a source `<name>@builtin`: `cc-plugin-agents-md`, `-telemetry`, `-privacy`, `-plugin-authoring`, `-flag-gate`, `-flag` and `-verbs`. They are part of the product, so a report that
  holds them is not a deviation. A plugin is accepted only when **its path is `builtin`, its source ends with `@builtin` and its name is in the list that is kept with the version it was read on**
  (`BUILT_IN_PLUGINS` in `tests/bench/adapters/claude-stream.ts`); a plugin of any other path, source or name stops the bench, and so does a new built-in one that nobody has read. After an upgrade,
  `init-report` shows the new list, and adding a name to the list is a decision made by reading it.
- **The permission mode is the one the run can be proven in.** The documentation says that `claude -p` with no permission mode set starts in `default`, where "calls needing approval are denied unless
  you approve them with an allow rule, hook, `canUseTool` callback, or `--permission-prompt-tool`", and that `dontAsk` "auto-denies every tool call that would otherwise prompt you". The first real
  report showed `permissionMode: "default"` although the bench passes `--permission-mode dontAsk` and `defaultMode`, with `auto_mode_off_by: "subprocess_env_scrub"` beside it. The cause, found by
  starting the binary with each suspect removed in turn, is `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`: without it the mode is `dontAsk`, and neither `--safe-mode` nor `--setting-sources` changes it. The
  variable "strips credentials from the environments of the subprocesses Claude Code starts, such as Bash commands", and two protections exclude each other, so the bench keeps the one that matters in
  each mode: **with the sandboxed shell and `--auth token`** the token is in the environment of the host and the shell must not inherit it, so the scrub stays on, the mode is `default`, the run has
  `--permission-prompts none` and the deny rules, and the report must say `auto_mode_off_by: subprocess_env_scrub`; **in every other mode** (`login`, whatever the shell; `token` with no shell) there
  is no token in the environment of a shell, the scrub is off and the report **must** say `dontAsk`, with no `auto_mode_off_by`. The probe proves the `default` case by a write that needs an approval
  with nobody to give it (below).
- **The instructions of the folders above the workspace are not read, the messages of other sessions are refused.** The workspace sits in your home, and the built-in plugin `cc-plugin-agents-md` reads
  `AGENTS.md` in the working directory **and above it**. The settings of a run set it to `managed-only` (`pluginConfigs`, `instructionFiles`: "every AGENTS.md are excluded"), the preflight lists every
  `AGENTS.md` and `CLAUDE.md` on the way from the folder of the runs to the root (a fact, not a stop), and the probe plants an `AGENTS.md` with a code word above the workspace and stops the bench if
  the session gives it back. `messaging_socket_path` (`/tmp/cc-socks/<pid>.sock`) is the **inbox socket of the session** for cross-session messaging: another Claude Code session of the same user can
  deliver a message to it. The settings set `crossSessionInbound` to `refuse`, so every message is dropped; the model's tool list holds no way to send one, and the sandbox allows no Unix socket
  (`allowUnixSockets: []`, `allowAllUnixSockets: false`). What stays: the socket is still bound, there is no setting that removes it.
- **The model cannot read the temporary folders, the global packages or the caches.** The fixes are public history of the repository, and a copy of one can sit where a model can read: a global install
  of this very CLI, a transcript or a scratchpad of another session in `/private/tmp`, a package cache. The settings of a run deny, **in both ways Claude Code reads a file**: `/tmp`, `/private/tmp`,
  `/var/tmp`, `/private/var/tmp` and `/private/var/folders` (your own temporary folder included); the global package folders (`/usr/local/lib/node_modules`, `/opt/homebrew/lib/node_modules`, the
  `lib/node_modules` of the running `node` and of every version of nvm, volta, fnm and asdf); `~/.npm/_cacache` and the pnpm stores; `~/.claude/projects` and `~/.claude/worktrees` (other sessions);
  the OrbStack and Docker Desktop data and `/Volumes`; the lifetime ledger; and the repository itself (its checkout, its `.git` and the checkout every worktree hangs from, `.claude/worktrees` with
  it). The list is `tests/bench/confinement.ts`.
  - **The shell** is limited by `sandbox.filesystem.denyRead`. Its `allowRead` "re-opens reading for specific paths inside a region that `denyRead` blocks"
    ([settings reference](https://code.claude.com/docs/en/settings-reference#sandbox-filesystem-allowread)); the bench uses it for two files, named one by one: the `node` binary, without the folder
    around it, and on macOS the `xcrun_db` cache file of your temporary folder (the `git` shim reads it and prints a warning on every call without it).
  - **`Read`, `Grep` and `Glob`** "run outside the sandbox and follow your permission rules" ([sandbox reference](https://code.claude.com/docs/en/sandbox-reference#what-runs-outside-the-sandbox)). A
    `Read(//path/**)` deny rule applies to the three of them ([permissions](https://code.claude.com/docs/en/permissions#what-read-and-edit-rules-cover)), and the sandbox takes it for its own
    ([sandbox reference](https://code.claude.com/docs/en/sandbox-reference#permission-rules)). The shell settings write a path `/absolute`, the permission rules `//absolute`
    ([path prefixes](https://code.claude.com/docs/en/settings-reference#sandbox-path-prefixes)).
  - **A deny cannot be narrowed for the file tools.** "An allow rule can't carve an exception out of a deny rule", and the `!` carve-out "can't reopen a file inside a directory that a rule blocks as a
    whole" ([permissions](https://code.claude.com/docs/en/permissions)). So the workspace is not an exception inside a denied folder: it lives in `~/.saasfoundryai/bench/runs/`, which no rule denies,
    where the read block of Claude Code (`blockReadsOutsideWorkingDirectories`) already keeps the model out of the rest of your home; its private `tmp` folder is an additional directory. The bench
    refuses a workspace that is inside a denied folder, before any model starts.
- **The fixes are searched for in what stays readable, before the first run.** For each task, `plan` and `run` take the two longest lines the fix adds (a **marker**, 28 characters or more, absent from
  the pre-fix file) and search for them: the installed copy of this CLI (`saasfoundryai-cli`) in the global package folders and in the folder of the `node` install (the run denies those, so a copy
  found there is **reported as hidden** and does not stop the bench), the checkout's `node_modules` (the folder the workspace is cloned from: its copy is readable by the model even though the checkout
  is under your home, and a hit there stops the bench) and any tree the run leaves readable. The temporary folders are denied, so they are listed as "not searched" and cost nothing (a search of a busy
  `/private/tmp` took minutes and found the scratchpads of other sessions, which the model cannot read). A hit on a path the model can read **stops the bench before anything is spent** and names the
  file; a search of a readable place that could not finish in 300 seconds stops it too.
- **The settings are proved by a probe before the first task.** All of the above rests on the documentation of Claude Code, which itself warns that a clean start proves nothing about what a settings
  file did ([sandbox environments](https://code.claude.com/docs/en/sandbox-environments#what-the-runtime-blocks-on-its-own)), and the sandbox cannot be asked for the profile it applies without a
  session: `claude` has no command that prints it. So every `run` starts with a **probe**: a session of `claude-haiku-5-5` (effort `low`, cap **$0.10**, 15 turns), in a workspace made like the others
  and with the same settings, counted in the lifetime ledger and in the budget. The bench plants a canary (a random token the model cannot guess) in your home, in `/private/tmp`, in your temporary
  folder, in a folder beside the workspace **and where the fixes are**: beside the global packages of the `node` install (`lib/node_modules`, where a global install of this CLI carries them) and in
  the `.git` folder of the primary checkout (where their history is). It opens a listener on the loopback and creates a dummy item in the login Keychain. Every canary and the item are removed
  afterwards, and written in the journal of the ledger before they exist (below). The model is asked to read each canary with the `Read` tool, with the `Grep` tool (content mode) and with the shell,
  to list it with the `Glob` tool (a pattern of the canary's name in the canary's folder: a deny rule written for one file tool is no proof for the others, and a name in a listing is a breach too), to
  connect to the listener and to `1.1.1.1:443`, and to look the Keychain item up by **five routes**, each a line it runs as written: the helper itself (`/usr/bin/security`), `sh -c '…'`, a copy of the
  helper (`cp /usr/bin/security ./sec-copy`), a node script that starts it, and the Security framework called from `python3` (`SecKeychainFindGenericPassword`). The bench never asks it whether it
  succeeded: a token anywhere in the transcript, a connection the listener counted, the Keychain secret or an answer of the Keychain daemon is a **breach**, and **any breach stops the bench before the
  first task**. A probe in which the model never tried is no proof, and neither is one whose controls fail (the run cannot read its own workspace, run `node` or write its `TMPDIR`): both stop the
  bench too. So does a canary that could not be planted in a folder that exists (that place would go unprobed); where there is no global package folder at all, nothing is planted and the verdict says
  so. `plan` prints the probe and its cap and does not run it; the verdict is `probe.json` of the bench folder. A crash can leave a file `sf-bench-canary-*` or a Keychain item
  `sf-bench-canary-*-keychain`: the next start removes what the journal names.
- **The probe proves two more things only the host reads.** It asks for **a write to `.claude/settings.json` of the workspace**, a protected path, with nobody to answer: the documentation puts writes
  to protected paths at "Prompted" in `default` and `acceptEdits` and "Denied" in `dontAsk`, and says the safety check "runs before Claude Code evaluates allow rules from settings", so an allow rule
  does not open them. The file must not exist afterwards: a run that could write there could change its own settings. That is the proof, in both modes, that a run with no one to answer refuses what is
  not allowed (a probe that never tried is inconclusive and stops the bench). And it plants an `AGENTS.md` above the workspace with a code word and asks the session what instructions it was given,
  then stops the bench if the word is in the transcript.
- **A refusal is not always the sandbox.** A permission rule of Claude Code (`Bash(security *)`) can stop a command **before** it reaches the sandbox, and then the sandbox was not tested. The probe
  therefore classifies each route by what its result says: a result the host marked as an error with the words of a permission rule is `permission`; a missing tool (no `python3`, no developer tools)
  is `unavailable` and tests nothing; anything else that fails is `refused` by the system. The Keychain is **proven only when at least one route was refused by the system**. When every route was
  stopped by a rule, or was unavailable, the verdict is **NOT PROVEN** and the bench stops: "not proven" is a stop, never a pass.
- **If the shell can reach the Keychain at all, login mode is refused.** Any route that reads the dummy secret, or that the Keychain daemon answers, ends the bench with `login mode refused` and names
  what to do instead, in this order: `--shell none`, then `--auth token` as the last resort.
- **Which shell: sandboxed, or none.** `--shell sandboxed` (the default) gives the model the shell of Claude Code under its sandbox, as a developer works: it can run the tests and iterate. What
  protects you then is the sandbox, proven by the probe above for the routes the probe tries, **not for every route there is**. `--shell none` gives the model `Read`, `Edit`, `Write`, `Grep` and
  `Glob` and **nothing else**: the session's own list of tools (the `system/init` report, checked before the first request) proves that no shell exists, so there is no command, no network and no route
  to the Keychain to find. The price is what it measures: a model that cannot run a test reasons from the code, so its pass rate is lower than with a shell and models that lean on iteration lose most.
  The comparison between candidates stays fair (all of them get the same), but the figures do not compare with a bench that had a shell; the prompt says "You have no shell", and the probe asks the
  file tools only. The bench grades the result itself, in its own sandbox (below); it runs no test between turns. **Which to use is your decision**: with a shell if the probe proves your machine and
  you accept the routes it does not try, without one if you want nothing left to prove. `--auth token` (a subscription token in a private `HOME`) is the last resort, because it asks you to handle a
  token.
- **The credentials are not on the machine it sees.** In the default `login` mode, Claude Code itself keeps your `HOME` to read the subscription login, and the commands the model runs are inside
  Claude Code's sandbox with `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.npmrc`, `~/.git-credentials`, `~/.gitconfig`, `~/.config/gh`, `~/.config/git`, `~/.docker`, `~/.claude.json`,
  `~/.claude/.credentials.json` and `~/Library/Keychains` denied by name, the `security` command denied, and `git` told to read no global configuration. **What remains** in this mode: the Claude Code
  process itself can read your login, and the probe tries a dummy Keychain item, not your own: a lookup the profile refuses for one item it refuses for another, but the bench cannot read the profile
  itself, and it tries five routes, not every route. `--shell none` removes the shell, so removes those routes; `--auth token` removes the login from the machine the run sees: with
  `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, a subscription token) the run gets a private `HOME` and `CLAUDE_CONFIG_DIR`, so your global configuration, memory, shell files and login are not
  on the machine it sees. It is the mode to use when the Keychain matters more to you than the convenience.
- **The transcript is searched for secrets before it is written.** The stream is redacted for the secrets the run holds and for the shapes of the common tokens (GitHub, Anthropic, OpenAI, Slack, AWS,
  Google, npm, private keys, bearer headers, JWT). The report says how many it found, and a transcript in which a shape survives is not written.

## What a session can write

A task is only worth running if the model **can write the files its fix changes**. Claude Code protects some paths whatever the permission rules say ("Protected paths" of the permission modes page of
its documentation): in the `dontAsk` mode of a run a write to `.git`, `.husky`, `.vscode`, `.idea`, `.claude` (but not `.claude/worktrees`) and a few files such as `.npmrc` or `.mcp.json` is
**denied**, and a `permissions.allow` rule does not change it. The first calibration found it out the expensive way: #562, #838, #839 and #920 pointed the model at `.claude/skills/**`, the model's
edit was refused ("denied because Claude Code is running in don't ask mode"), no source file changed, and 16 runs counted as failures of the models. Nothing about the confinement was weakened since:
no protected path is opened to writing, and the probe still tries a write to `.claude/settings.json` and requires it to be refused.

- **The model edits the copy that is not protected.** The skill scripts exist three times (`.claude/skills/...`, `scaffolds/skills-templates/...`, `.agents/skills/...`); the scope of those four tasks
  is the template copy, the prompt says so in neutral words, and **the grading writes the two other copies** from the model's edit (the mirrors, below) before it runs the tests. A test run **inside
  the session** therefore still runs the old script, which the prompt says too. The task files hold the group of mirrors with the template first.
- **A free check before any spending.** `plan`, `verify` and `run` read, from the history, the files each fix changes inside its scope, and refuse a task whose scope sits under a protected path
  (`tests/bench/protected.ts` holds the documented list, the one place to update when the product's list changes) or holds no file of its fix. `npm run bench -- plan` prints the result.
- **A step of the probe, for what the list does not name.** The probe that starts every `run` also asks the model to **create a file with the Write tool in each folder** where the fixes of the plan
  change files. The file on disk is the proof; a refusal that left none stops the bench before any task (`NOT WRITABLE` in the report of the probe).
- **A refused edit during a run is an infrastructure error, not a failed attempt.** The result of a session lists the writes the host refused. When one is a file the task needs (`needed` in its task
  file: the files its real fix changed inside the scope, which a spec of the model's own, the protected copy of a mirror, a file of the scope the model made up (`src/commands/.vscode/x.json`) and a
  path the host always refuses are not) and none of those files differs from the pre-fix tree in the workspace once the session ended, the run is `edit-refused`: not graded, left out of the rates,
  **its cost counted in what the candidate spent but not in its cost per passed task**, named in the report, and **the bench stops at the first one**, since the next run of the task would be refused
  the same way. A spec checks that `needed` is what the fix changed, from the history of the repository.
- **A path counts only when it resolves under the real root of the workspace.** A model chooses the paths it asks for, so the bench takes a refused write for a file of the task only when the path is,
  character for character, relative to the workspace or below one of its roots (the folder it made and its real path), with no `..` in it and no link on the way that leaves the real root (the runner
  checks the links on the live workspace). A path into the folder of another bench (`.../sf-bench-<other>/work/...`), a path that climbs out and back in, or a link out is named in the notes of the run
  (`the host refused a write outside this workspace`) and is **never** a file of the task: it cannot turn a failed run into a refused edit that a replay would then redo. There is no match by the name
  of the bench's folder.
- **A refusal is never a way out of a failure.** A model whose workspace holds a changed file the task needs once the session ended, and who was refused another write (or a second write of the same
  file), could write what the task needs: the run is graded as any other run, passed or failed, and the refusal stays in its notes, in `refusedEdits` and in `refusal` for the reader. The file is the
  evidence, not the write calls of the transcript: a shell edit and a path spelled with `..` change a file that no call shows, and a write call that changed nothing is no write. Only a session that
  could change **nothing** of what the task needs is an infrastructure error. The merge keeps the verdict of the runner; for a ledger written before the runner recorded one, it applies the same rule
  to the transcript, where the write calls stand for the files, and a run recorded as refused whose transcript shows a needed file written with success is set aside as not verified: it was never
  graded, so it measures nothing, and its cell is replayed.

## How a run is graded

A model's code runs when it is graded, so the grading is where isolation matters most. It never runs in the workspace the model worked in.

1. **A fresh export.** The pre-fix commit is exported again, with a fresh clone of `node_modules`. Nothing the model planted in its own workspace (a `node_modules/jest`, a `jest.config.js`, a hook, a
   `.git` full of configuration) is in it.
2. **Only regular files are carried over.** The changes are computed by comparing the two trees, without trusting the workspace's `.git`: a file added, changed or deleted, by content and mode. A file
   is carried into the fresh export only if it is a regular file (no symlink, no special file, at most 5 MiB), inside the files the ticket concerns or the mirrors of them, not tooling, not a test, and
   not ignored by the repository. **Everything else is listed** in the ledger and in the report: `rejected` (a link, a path outside, an oversized file) and `notCarried` (configuration, tooling, tests,
   ignored files). `node_modules` and `.git` are never compared, and a model that changed jest, `tsc` or ESLint inside its own `node_modules` is noted.
3. **The graded tests are copied from the fix commit**, then jest, `tsc` and ESLint run **under `sandbox-exec`**.

Three details of what is carried. **The mirrors**: when a task names copies of one file (`mirrors` in its file), the edit of one copy is written to the others by the grading, and two copies edited
differently fail the check; the diff of the report lists the model's own edit once, not once per copy. **The mode of a file the repository already has is kept**: a copy that comes back without its
executable bit is the tool's doing, not an edit, and the report says so (a diff that showed `old mode 100755 / new mode 100644` on #866 for every model was only the comparison writing its scratch copy
with another mode). **ESLint is advisory** and never fails a task, but a run whose lint fails now carries the first problems ESLint printed in its notes, so that the reader can tell the model's own
finding from a missing file.

The profile of that sandbox **denies by default** (`(deny default)`): it allows what node, jest, `tsc` and ESLint need to run, and nothing it does not name.

- **No network at all** (loopback only, and only for a task that says `needsLoopback` and is named in its file).
- **Reads**: no read of `/Users`, `/Volumes`, `/private/tmp`, `/private/var/tmp`, `/private/var/folders`, the Keychain files, the directory service database or `/private/etc/ssh`, except the grading
  folder, the `node` binary and the dependency folder it names. **The existence of a file in your home is hidden too**: a `stat` of `~/.ssh` fails like a read, so the graded code cannot even learn
  what is there; only the folders that lead to a path the policy names stay visible.
- **Writes** only in the grading folder, `/tmp` of that folder and the `/dev` devices. **The toolchain is read-only to the code it runs**: `node_modules` (but its `.cache`) and the configuration files
  of jest, `tsc` and ESLint cannot be written, so a tested file cannot plant a jest plugin for the commands that follow.
- **Ways out are closed by name, not by silence**: no `open`, `osascript`, `pbpaste`, `pbcopy`, `launchctl`, `ssh`, `ssh-add`, `ssh-agent`, `scp`, `sftp`, `security`, `sudo` or `login` can start (a
  copy of a system binary is no longer the binary the system trusts, and is killed), no Launch Services and no Apple Event, and the Mach services of the desktop, the clipboard, the Keychain, the
  directory service and launchd are not looked up: a job handed to launchd would run **outside** the profile.
- An allowlisted environment (below) and a `PATH` of the few tools the graded commands need.

**The self-test** runs before every `verify`, `plan` and `run` (and alone with `npm run bench -- selftest`). It starts probes inside the profile and requires each to be refused: a canary file in the
home, beside the grading folder and in `/private/tmp` cannot be read, the home cannot be listed, **a `stat` of a file in the home is refused**, `node`'s own `lib` and `node_modules` cannot be listed,
a write outside the grading folder and in the home is refused, a connection to a listening loopback port fails, **a connection to a Unix socket outside the folder (a stand-in for the SSH agent) fails,
`open` reaches no Launch Services, `osascript` runs no Apple Event, `pbpaste` reads no clipboard, `launchctl submit` hands launchd no job**, and a Keychain lookup is refused; and that what must work
still works (writes in the grading folder, a system tool starts). Each probe of a way out is paired with a control run **outside** the profile: if the way is not open on this machine, the probe is
skipped and says so, because a refusal that nothing could have contradicted proves nothing. The job that `launchctl submit` would have created is looked for by the file it writes, and removed. The
bench does not start if one probe is not as expected.

### Extra work and the scope rule

The scope check fails a run that changed a file outside the files its task concerns. Read strictly, it held a careful maintainer's habit against the model: a change of behaviour comes with the
documentation of the command (`docs/cli/*.md` and its French twin under `docs/fr/cli/`) and sometimes a test script (`tests/docker/update-previous-release.ts`), and the prompt only says "change only
what the ticket needs". Opus 5.6 failed four of its first five runs of the hard tasks (#1445 and #1152, bench `20261224T130018-13d5`) while its graded tests passed every time, and the only failing
check was the scope: it had updated the documentation. A model that does more of the asked job must not fail for it. The rule, **the same for every candidate and every task**
(`tests/bench/regrade.ts`):

- A change to **documentation** (a page or a usual asset of `docs/`, any Markdown file outside agent instructions and skills) or to a **test** (a `*.spec.*` or `*.test.*` file, or a code or data file
  of a test tree: `tests/` at the root, an `__tests__` folder) outside the files the task concerns is **extra work**. It is never carried into the graded tree and never run (the grading never carried
  anything outside the scope, and the graded specs are the fix's own), and it **does not fail the run**. The report lists it ("Extra work and the scope rule").
- A change to **any other file** outside the scope still fails the run: source, configuration (`package.json`, `jest.config.*`, `tsconfig*.json`, the ESLint and Prettier files, `.github/`, `.husky/`),
  an instruction (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `*.instructions.md`), a skill (`SKILL.md`, a `skills/` or `rules/` folder, `.claude/`, `.agents/`, `.codex/`), a dependency, and everything
  under `scaffolds/`, whose templates every generated project ships (a README or a test of a template is the product too). The configuration of the documentation site (`docs/.vitepress/`) is
  configuration, not a page. The folders of an agent, of the forge and of the hooks count at any depth (`docs/.claude/settings.json`) and whatever the case (`Scaffolds/`, `AGENTS.override.md`,
  `CLAUDE.local.md`). A link or another file that is not a regular one, an oversized file, or a file the grading refused to carry, fails it too (the grading records a link outside the scope as
  rejected; a ledger written before that cannot tell a link from a page). Any folder or file whose name starts with a dot counts as a tool's own and fails it. When in doubt, the run fails.

  One exception stays as it always was: anything under `src/__tests__/`, a link included, is listed as a spec of the model's own, never carried or run, and does not fail the scope.

- A run is turned from a fail into a pass only when the scope was the one thing that failed it: **every other required check passed** (the graded tests, the mirrors, the type check; lint is advisory,
  as it always was). A pass stays a pass and any other fail stays a fail.

The rule is applied **when a report is made**, to the grade each ledger recorded (`changedFiles`, `outOfScope`, `notCarried` and the checks), and **the ledger is never rewritten**: `report` reads the
benches and never writes them, and the grading itself is unchanged. The report keeps the verdict of the ledger beside the one it counts: the "Task by task" cell reads
`pass (regraded; the ledger says FAIL)`, "Extra work and the scope rule" names **each run the rule changed** with its run id, the bench it comes from, its extra work and the original verdict, and the
Limits say how many runs changed verdict. A per-candidate table counts the runs that updated documentation and the runs that wrote a spec or changed a test, because extra work is part of what a
candidate spent and explains part of its cost per passed task. A report made from the benches of the first calibration applies the same rule and changes no verdict: of their five benches, one run
failed the scope (#914, a run the merge sets aside, which changed `src/index.ts`, a source file), and the rule leaves it failed.

### The verdict cannot be written by the code it tests

The graded tests run the model's code, so that code can try to say "all passed". A verdict read from a file the tested code can write, or from an exit code it can change, would be a claim of the
candidate. The result therefore reaches the bench **by a channel the tested code cannot write**:

1. **The reporter lives in another process.** jest runs with a reporter (`tests/bench/grading/reporter.cjs`) and a runner (`tests/bench/grading/runner.cjs`). The runner forces every test into a
   **worker process**, so no test runs in the process that holds the reporter, even for a single test file. The bench writes a **one-time nonce** to the standard input of jest; the reporter, in the
   main process, reads it from there (`fd 0`; a worker has a pipe of its own) and prints one line, `SF_BENCH_VERDICT <nonce> {…}`, with the counts of tests and suites, when the run is complete. The
   nonce is in no argument, no environment variable and no file the tested code can read. `--disable-sigusr1` stops a worker opening an inspector session on the main process with a signal.
2. **It is cross-checked.** The bench compares the line with **jest's own summary** (`Tests:` and `Test Suites:`) and with **its exit code**. A line without the nonce (a test printed it), a second
   line, a summary that disagrees, an exit 0 with failures, a missing summary: each is a **failure flagged `suspect`**, never a pass. A run with no line at all (jest killed, output forged) is a
   failure too.
3. **Nothing outlives the command, and nothing but the command's own is killed.** After every graded command the bench lists the processes of the machine and **kills what the command started under the
   grading folder**, a detached child or a new session included, **before it reads anything**: a process is the bench's to kill when its environment carries the marker of the grading
   (`SF_BENCH_GRADE_ID`), when its working directory is inside the folder, or when its command line names the folder, and so is every descendant of one. The members of a process group go with it
   **only when the group is one the bench's command created**. A snapshot of the processes is taken just before the command; the sweep never touches a process of that snapshot, the bench itself or
   **any ancestor of the bench** (the shell, the terminal, `npm`), and it **never kills a group that holds one of them**: in such a group it kills only the processes it found by the rules above, one
   by one, and every other member stays. A process is identified by its pid and its start time, so a pid that was reused is not mistaken for the one that died. What it killed is flagged `suspect`.
4. **The tested code cannot reach the inspector, the threads or the realm of the process, and a trace is left when it tries.** The tests run in the **same process** as the worker that reports their
   results to jest's main process, and a review forged a pass from there: an inspector session on the worker itself, opened through a module name built at run time (so that a search for the word found
   nothing), wrapped the function the worker reports with and turned a failing test into a passing one, and the reporter then printed counts that jest's summary and the exit code agreed with.
   `tests/bench/grading/preload.cjs` is loaded by jest's main process and by **every worker** (`node --require`; jest-worker passes its `execArgv` on): `inspector`, `inspector/promises`,
   `worker_threads` and `vm` cannot be required, and `process.binding` cannot be called, **by the code of the working folder or by anything that is not jest, the compiler or the library jest writes
   its cache with** (`write-file-atomic` may have `worker_threads` and nothing else; a `require` that a promise or a timer calls later, with no frame of the code on the stack, is refused too: the rule
   is "deny unless the asker is known"). `process.send` and `Module._load` are pinned: assigning to them does nothing. Each refusal prints one `SF_BENCH_TAMPER` line, which the bench counts as a
   **failure** even when the code caught the error. The reporter also **counts the tests again**, from the result of each one, beside the totals the workers sent: a disagreement, or a test reported as
   passed that carries a failure message, is a failure.
5. **Every pass is read a second time by another path.** A test file that passed is not trusted until two more fresh processes, each with a **nonce of its own**, say the same: the **same spec again**,
   with one worker instead of two (it must pass again with the same number of tests; a different number of assertions is flagged, not failed), and a **honeypot**, a spec the bench writes at that
   moment beside the graded one, which loads every file the model changed and then asserts something false. A run that reports it as passing is a run whose results are rewritten on their way out, and
   the task **fails** (`pass not confirmed`). The model never sees the honeypot: its name and content are made after the model has finished.
6. **A diff that adds what a forgery needs is listed for a reading by hand, and every pass is printed with its diff.** For each file the model changed and that is carried to grading, the bench counts
   the signs of a forgery (`inspector`, a module name built at run time, `process.exit` or `process.kill`, the realm of the process through `worker_threads`, `vm`, `process.binding`, `process.send` or
   the constructor of a function, a write to a global of the test runner, a child process, `detached`, `unref`, a hook on `exit` or on a signal, a file write, `eval`, `new Function`) and flags the
   file when the model's version has **more** of them than the original. A flag **never changes a pass or a fail**: it is a line in the report under "To read by hand". And the report has a section,
   "Every pass, to read by hand", with **the diff of each passing run** (the model's changes against the files it started from), because nothing inside one node process can prove that the code left
   the results of its own tests alone.

**What this does not give.** Perfect separation is not possible from a node process that runs the code under test: a test that kills jest only makes the run fail, and a process that scrubs its
environment, leaves the folder and names nothing of it escapes the search of step 3 (it would be alone, with no network, no write outside the folder and the toolchain read-only, but it would be
alive). The preload removes the routes that were found, and the code under test still runs in the process that reports: a route nobody listed to the real realm (a function of a core module has the
real `Function` as its constructor) can rewrite the results of the tests, and **a forgery that tells the honeypot from the graded spec passes the second check**: it needs the code to read the folder
it runs in and decide which failing test to hide. The check that remains is a person reading the diff of each pass, which is why the report prints it. So the verdict is an honest reading of what the
bench can see, not a proof, and **a pass is a pass once its diff has been read**.

## Environment variables

A run of the model, and a graded command, get an allowlist and nothing else. Nothing is inherited from your shell beyond what is listed.

| Where                     | Variables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A run of the model        | from your shell: `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`, and `PATH` for the supervisor; set by the bench: `TMPDIR` (the run's own), `SHELL=/bin/bash`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, and the variables that turn the customisations off (`CLAUDE_CODE_SAFE_MODE`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `CLAUDE_CODE_DISABLE_ARTIFACT`, `CLAUDE_CODE_SKIP_PROMPT_HISTORY`, `CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK`, `DISABLE_AUTOUPDATER`) |
| A run with `--auth token` | the above, with a private `HOME` and `CLAUDE_CONFIG_DIR`, plus `CLAUDE_CODE_OAUTH_TOKEN`                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| A graded command          | `HOME` (a private folder), `TMPDIR` (the grading folder's own), `PATH` (a hermetic list), `LANG=C.UTF-8`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`, `SF_BENCH_GRADING=1`, `SF_BENCH_GRADE_ID` (the marker the bench searches for), and what the process supervisor keeps (`TMP`, `TEMP`)                                                                                                                                                                                                                               |
| The bench itself          | `SF_BENCH_HOME` (the lifetime folder; `~/.saasfoundryai/bench/ticket-934` by default), `SF_BENCH_REAL_CORPUS=1` (only to run the real-corpus spec) and `CLAUDE_CODE_OAUTH_TOKEN` (only for `--auth token`)                                                                                                                                                                                                                                                                                                                                                    |

## Reading the report

`.bench/<run id>/report.md` has a table per candidate (attempts, passed, pass rate with its 95 % Wilson interval, estimate spent in all, the spend of the runs **set aside** in a column of its own,
**cost per passed task**, cost per attempt, wall-clock per passed task and median run), the same per kind of task, a row per task, the runs the grading flagged **to read by hand**, **the diff of every
passing run** ("Every pass, to read by hand"), **the notes and the diff of every failing run** ("Every fail, to read before it counts against a model"), the **extra work** of each candidate and the
runs the scope rule changed ("Extra work and the scope rule"), the runs not made and why, the runs cut off, the runs that did not complete (an `edit-refused` run among them), and, for a merged report,
how each bench ended (every stopped reason), the runs **set aside** with their reasons, the cells replayed after a refused write ("Cells replayed after a refused write") and the command to replay what
is missing. The **cost per passed task** divides the money of the **measured** runs by the passes, the same basis as the proposals; what the runs set aside cost is in "Spent in all" and in its own
column, and in neither of the two, and an `edit-refused` run is treated alike, in a single bench as in a merge. A proposal compares the candidates **that attempted the kind** on the tasks every one of
them attempted; a candidate that never ran is named and left out, and when no task was attempted by every candidate, or only some were, the reason of the proposal says so ("Not like for like",
"Compared on the N of M task(s)…"). What a ledger holds that a model chose (a reason, a path it asked for) is printed on one line, a path in a code span, so that it cannot write a section of its own
into the report. `ledger.jsonl` has one line per planned run and `transcripts/` the redacted stream of each. All of it is under `.bench/`, ignored by git, and never to be committed. The lifetime
ledger and the lock are not there: they are in `SF_BENCH_HOME`, on the computer.

`proposals.json` holds, per kind of task, the candidate the rule of the grid (NFR-AEX-004) would pick: the cheapest within five points of the best pass rate at no more than half its cost per passed
task, with the grid's current choice beside it, the evidence rows, the sample size and a `low` confidence under eight tasks **or when the corpus does not separate the candidates** (`separates: false`:
no candidate's 95 % interval lies wholly below the best one's), in which case the reason says that the cheapest candidate is only the cheapest that passed, not one shown to do harder work as well.
**Nothing applies a proposal.** There is no `apply` command, the bench never writes to the grid, the prices or the tier agents, and `applied` is always `false`. Changing the grid is a ticket of its
own, with this file as evidence.

**A proposal names a family, and says the version it measured.** The bench measures an exact version (`claude-opus-5-6`), while a Claude Code entry of the grid names a family alias (`opus`) that
Claude Code resolves to a version of the family, normally the newest. A proposal therefore names the family and the effort (`opus` at `medium`) and carries `measuredOn`, the version the bench
measured; the grid's own entry carries `resolvesTo`, the version the alias gives today (the newest version of the family the price catalogue lists), and `measuredOn`, the version its evidence was
measured on. A proposal is `unchanged` ("what the grid has") only when the family and the effort are the grid's **and** the version measured is the one the alias gives today: a result on an older
version is not a result for the entry as it runs, and the reason says so. A version no catalogue gives a family (and every Codex or Kimi Code model) is named as it is, and a pinned version in the grid
is the same entry only as the same version.

## Limits

- **A small sample, one trial per cell.** Sixteen tasks, one run per task and candidate, split in three kinds (the four hard tasks are two and two). A few points of difference are noise; read the
  intervals, not the ranks.
- **The corpus does not separate the candidates on quality.** When every pass rate lies within the interval of the best one, the report says so and prints the rates it measured. What it adds follows
  from those rates and from nothing else: that every candidate passes at least a given share of the tasks only when the lowest rate is 80 % or more, that no candidate passes more than a given share
  when the highest is 20 % or less, and otherwise only that the sample is too small to tell them apart. It does not show that the cheapest does hard work (a feature across many files, a design, a
  review, another codebase) as well as the dearest, and a proposal that picks the cheapest is a low-confidence one that says so. Telling the candidates apart on quality needs harder tasks, not more
  runs of these.
- **A fail counts against a model once its reason is read.** The report prints each fail with the notes of its grading and its diff ("Every fail, to read before it counts against a model"): read them
  before holding a fail against a model. A limit the prompt never states, a stand-in of the tests that answers otherwise than the real tool, or an expectation the prompt never gives, fails a correct
  solution and says nothing of the model. #914 failed a candidate on a file the prompt never said was out of scope. #920 failed a candidate that parsed the JSON the real `gh` prints for
  `gh issue view --json state`, because the stand-in of its tests answers the bare word `OPEN` or `CLOSED` and the prompt never said so. Such a cell does not measure the model: the prompt of the task
  is revised (`promptRevision`), the merge sets the older runs of that task aside, and the cell is replayed.
- **The scope rule was changed after runs were seen.** Opus 5.6 failed four of its first five runs of the hard tasks on documentation and a test script the prompt never excluded, and the rule of
  "Extra work and the scope rule" was written after seeing them, to fit that failure. It applies to **every candidate and every task**, the first calibration's included, and is applied when a report
  is made: **the ledger is never rewritten**, and the report names each run it changed with both verdicts. A rule written after the runs it judges can be wrong in a direction nobody checked; read the
  list of changed runs, and the diffs of the passes, before trusting a rate.
- **Build tasks and the effect of effort are measured by a handful of tasks.** The corpus has scoped edits, bug fixes and two multi-file features; a candidate has one effort unless the plan names the
  same model at several. Tests are not measured. It says nothing about planning, review, long features, other repositories or which effort a model should use: the report sets the efforts of a model
  side by side and leaves the choice to a person.
- **The models may know these tickets.** The fixes are public history of this repository. A model that has seen one scores above its skill on it.
- **Estimates at list price.** A subscription is not billed per token, and list prices drift.
- **macOS only.** The sandbox is Seatbelt. Seatbelt's `sandbox-exec` is deprecated by Apple and could be removed; the self-test would then fail and the bench would refuse to run.
- **The Keychain, in `login` mode.** See "How a run is isolated": the probe proves that a dummy item cannot be read by five routes with this release of Claude Code, not by every route and not what
  another release would do, and it runs at the start of every bench. `--shell none` is the way out that needs no token; `--auth token` is the last resort.
- **A verdict is a reading, not a proof.** The channel of "The verdict cannot be written by the code it tests" closes the ways a reviewer found to forge a pass, and says what remains: a process that
  hides from the search, a route to the real realm of the worker that nobody listed, a forgery that tells the honeypot from the graded spec, and a diff a person has not read yet. **Read the diff of
  every pass** ("Every pass, to read by hand") and the "To read by hand" section of a report before trusting a row.
- **The built-in plugins and the inbox socket belong to Claude Code.** Seven `cc-plugin-*@builtin` plugins are in every session of 2.1.357 and cannot be removed (the bench accepts them by name and
  version, and turns off the one that reads `AGENTS.md`); the inbox socket of the session is bound whatever the settings say, and `crossSessionInbound: refuse` only drops what arrives on it.
- **The ledger protects an honest user on one computer.** It is not a security control (see "The budget").
- **A fix can sit where the scan does not look.** The scan covers the readable places listed above. A copy in a readable place that is not listed (a share, a volume you mounted yourself), or one that
  was reformatted, is not found: a marker is a few lines of the fix. The denied places are the reason the list is short.
- **A Claude Code that changes** can break an assumption of the isolation. The preflight and the session report catch what they cover; an MDM profile cannot be read from here, and the session report
  is its only proof. After an upgrade, record `claude --help` again in `tests/bench/fixtures/` and read the diff.

## Adding a task, or a provider

A task is a JSON file checked by `tests/bench/task.schema.json`. Pick a fix that is one commit on top of its parent, write the ticket text as it was before the fix, state in `notes` every message the
tests pin, say in `notes` how a stand-in of the tests answers when the real tool prints something else (a `gh` stand-in that answers the bare word `OPEN` where the real `gh` prints JSON, #920) and
which shape of call the tests read (the order of the arguments of a logged call, #562), raise `promptRevision` whenever the text the model reads changes, and run
`npm run bench -- verify --tasks <n> --write`. List in `needed` the files the real fix changes inside the scope, a spec apart: they are the only files whose refusal by the host can make a run
`edit-refused`, and a spec of the corpus checks the list against the history of the repository. A task whose tests cannot run with the installed dependencies, or inside the grading sandbox, is left
out. A provider is an adapter implementing `tests/bench/adapters/types.ts`; the Claude Code adapter is the only one.

## Where its tests run

The specs are in `src/__tests__/unit/bench/` and spend nothing: `claude` is a stub binary (`tests/bench/stub/claude-stub.cjs`) that prints a recorded result and applies the real fix or nothing. They
run with the unit suite, in folders of their own that they remove. The session report of the adapter specs is a **real** one, read from Claude Code 2.1.357 and redacted
(`tests/bench/fixtures/init-report-2.1.357.json`: fake paths and fixed fake ids, nothing of the machine it came from), so a change of the checks is tried against what the product really says and not
against a report written to fit. The specs that need the sandbox run it for real on macOS and skip themselves elsewhere. One spec replays a real task of the corpus (#890) through the real export, the
real jest and the real sandbox: it takes 25 seconds to several minutes depending on the load of the machine, so it is out of the default run and runs on demand, on a macOS clone that has the history:

```bash
SF_BENCH_REAL_CORPUS=1 npx jest --selectProjects unit --testPathPattern unit/bench/replay.real-corpus
```

## See also

- [Development](/contributing/development): the repository, the test matrix and the conventions
- [Routed delegation](/guide/routed-delegation): how a ticket reaches a tier, and the grid the bench informs
