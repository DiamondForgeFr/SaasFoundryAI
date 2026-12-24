# Model replay bench

A maintainer tool that measures which model delivers a ticket best, on real tickets this repository has already fixed. It feeds the routing grid with evidence (ticket #934); it never changes the grid.
It lives in `tests/bench/`, runs with `npm run bench` and is **never shipped** in the npm package (this page is: it is documentation).

## What it measures

Each run hands one model a ticket of this repository, in a copy of the code as it was the day before the fix, and lets it work with a few tools. The run is then graded by the tests the real fix
shipped with, which the model never saw. A task is **passed** when:

- the graded tests pass (and at least as many ran as the fix's run showed: a spec that runs no test proves nothing);
- the model stayed in the files the ticket concerns;
- the mirrored copies of a file (a skill script exists three times in this repository) agree;
- it introduced no type error in a file it changed. Lint is recorded and never required.

The number to read is the **cost per passed task**: what a candidate spent on all its runs, failures and errors included, divided by the tasks it passed, with the **wall-clock time per passed task**
beside it. The cost of one attempt is shown only to read the first against: a model that costs a fifth per attempt and passes a quarter as often is not cheaper.

A candidate is a model at an effort: `claude-sonnet-5-6@high`. The exact model id that answered is recorded for every run, and a run answered by another model than the one asked for (a fallback) is
kept in the ledger and never counted.

## The corpus

Twelve tickets, four scoped edits and eight bug fixes, in `tests/bench/tasks/<ticket>.json`: #562, #834, #838, #839, #866, #882, #890, #895, #903, #913, #914 and #920. Each file holds the ticket text,
the messages its tests pin (stated in the prompt, so a model is not graded on a wording it could not know), the tests that grade it, the files the model may change and the commit before and after the
fix. For each one, `npm run bench -- verify` checks that the graded tests **fail** at the commit before the fix and **pass** at the fix, and records it in the file.

`verify` needs the history of those commits, so it runs on a full clone. A shallow clone, like the one the CI makes, has none of it, and the specs that read it skip themselves.

## Running it

You need macOS or Linux, Claude Code 2.1.285 or newer logged in with your **subscription** (the runs use it, not an API key), and `npm ci`. Nothing is called until you type `run`.

```bash
npm run bench -- list                       # the corpus
npm run bench -- verify                     # free: the tests fail before each fix and pass after it
npm run bench -- plan --candidates <spec> --budget 40   # free: preflight, the runs in order, what they can cost
npm run bench -- run  --candidates <spec> --budget 40   # spends your subscription
npm run bench -- report .bench/<run id>     # rebuild the report from a ledger
```

`--candidates` is a comma list of `model@effort` or `model@effort:cap`, where the cap is the most one run may spend (`--run-cap`, 2.00 by default, applies to a candidate that has none). The other
options: `--tasks 890,903` (default: the whole corpus), `--max-turns` (40), `--timeout-min` (20, a wall-clock limit that ends the whole process group), `--auth login|token` (below), `--claude <path>`
(the executable) and `--out <directory>` (default `.bench/<run id>/`).

The first calibration compares the three current Claude models and the two reference models of the grid:

```bash
npm run bench -- run --candidates claude-haiku-5-5@high:0.75,claude-sonnet-5-6@high:1.50,claude-opus-5-6@high:2.50,claude-sonnet-5-5@high:1.50,claude-opus-5-5@high:2.50 --budget 40
```

Do a pilot first, on two tasks (`--tasks 890,903 --budget 10`): it shows the real cost per run, which this page can only estimate, and proves the isolation on your machine for a few dollars.

**Estimate, not measurement.** At the list prices of the catalogue, a run of about 25 turns costs roughly $0.05 on Haiku, $0.50 on Sonnet and $0.90 on Opus: about $3 for one task on the five
candidates, so $30 to $45 for the twelve, and three to six hours since the runs are sequential. The budget stops it at $40 whatever the real figure is: the reserve means a run of the last tasks may be
refused while $3 or less is left, and those runs are then recorded as not run.

## The budget

`--budget` is a hard ceiling, required, checked before **each** run against that run's own cap. Claude Code compares its spend with `--max-budget-usd` after a response arrives, so a run can pass its
cap by the cost of one response ("Budget headroom" in the Claude Code documentation). The bench therefore holds a reserve of 25 % of the cap: a run starts only if the money already spent, its cap and
that reserve fit in the budget. The first run that does not fit ends the bench, and **every run not made is a line of the ledger** (`skipped-budget`, with its reason). Nothing is retried: a failed run
is a failed row and its cost counts.

The order is one task on every candidate before the next task, so a bench that stops early still holds rows that compare. The proposals use only the tasks every candidate ran.

The amounts are `total_cost_usd` of Claude Code: an **estimate at list price**, not a bill. A subscription is not billed per token. The bench stops if the host reports no cost for a run that ended
normally, or prices a model with anything but its list price, because the budget could not be enforced. A run that is cut off without a result is counted at its cap.

## How a run is isolated

A run must not read the repository, the history of the fix, your configuration or your network, and must not change anything outside its folder. That is arranged, then proved.

- **The workspace is an export, not a worktree.** `git archive` writes the tree of the commit before the fix into a folder of the system temporary directory, outside the repository, and `git init`
  makes a repository of it with one commit, no remote and no alternates. A linked worktree shares the object store, so the fix commit would be one `git log --all` away; here it is not in the workspace
  at all. The folder is removed when the run ends. Agent configuration files (`.claude/settings.json`, `CLAUDE.md`, `AGENTS.md`, `.mcp.json`, rules, agents, commands) are not exported, and the git
  hooks are off. `node_modules` is copied (copy-on-write where the file system allows it), never linked.
- **The graded tests are not in the workspace.** They are copied from the fix commit after the run. The test tooling (`jest.config.js`, `package.json`, `tsconfig.json`, the global setups) is restored
  from the baseline before grading if the model changed it.
- **The environment is an allowlist.** A run gets `HOME`, `USER`, `LANG` and the variables that neutralise customisation, and nothing else: no `GH_TOKEN`, `GITHUB_TOKEN`, `SSH_AUTH_SOCK`,
  `ANTHROPIC_API_KEY` (it would replace the subscription) or `CLAUDE_CODE_EFFORT_LEVEL` (it would override `--effort`). The preflight lists those your shell has and says they are not passed.
- **Claude Code is started with** `--safe-mode`, `--setting-sources project` (your user settings are not read), `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`, `--disable-slash-commands`,
  `--no-session-persistence`, `--permission-mode dontAsk --permission-prompts none`, six built-in tools (`Bash`, `Edit`, `Glob`, `Grep`, `Read`, `Write`) and a `--settings` file that turns the OS
  sandbox on with no network host allowed, refuses reads and writes outside the workspace, hides the checkout of the repository and its `.git`, and denies `git push`, `gh`, `curl` and the like.
  `--bare` is not used: it reads only `ANTHROPIC_API_KEY`. Each flag, setting and variable is cited in `tests/bench/adapters/claude.ts` with the page of the Claude Code documentation it comes from,
  and the preflight checks every flag against `claude --help`. `--max-turns` is documented and absent from `--help`; it is the one exception.
- **The session reports what it loaded, before its first request.** The `system/init` event must show: the workspace as working directory, `dontAsk`, no MCP server, no plugin, no skill, no tool beyond
  the six, the model asked for, a credential source that is not an API key, and a version of at least 2.1.285. Any hook event, or any deviation, ends the process group before it spends anything,
  records the run as `isolation-failed` and **stops the bench**: an isolation that cannot be proven stops the run instead of going on.

`--auth token` is the strongest mode: with `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, a subscription token) the run gets a private `HOME` and `CLAUDE_CONFIG_DIR`, so your global
configuration, memory and shell files are not on the machine it sees. The default, `login`, keeps your `HOME` for the subscription login.

## Reading the report

`.bench/<run id>/report.md` has a table per candidate (graded, passed, pass rate with its 95 % Wilson interval, estimate spent, **cost per passed task**, cost per attempt, wall-clock per passed task
and median run), the same per kind of task, a row per task, the runs not made and why, and the runs that did not complete. `ledger.jsonl` has one line per planned run and `transcripts/` the redacted
stream of each. All of it is under `.bench/`, ignored by git, and never to be committed.

`proposals.json` holds, per kind of task, the candidate the rule of the grid (NFR-AEX-004) would pick: the cheapest within five points of the best pass rate at no more than half its cost per passed
task, with the grid's current choice beside it, the evidence rows, the sample size and a `low` confidence under eight tasks. **Nothing applies a proposal.** There is no `apply` command, the bench
never writes to the grid, the prices or the tier agents, and `applied` is always `false`. Changing the grid is a ticket of its own, with this file as evidence.

## Limits

- **A small sample.** Twelve tasks, one trial each, split in two kinds. A few points of difference are noise; read the intervals, not the ranks.
- **The models may know these tickets.** The fixes are public history of this repository. A model that has seen one scores above its skill on it.
- **Estimates at list price.** A subscription is not billed per token, and list prices drift.
- **Grading runs the model's code without the OS sandbox,** with the same environment allowlist, in the disposable workspace. A model that plants code that runs in the tests runs it as you.
- **A Claude Code that changes** can break an assumption of the isolation. The preflight and the session report catch what they cover; an MDM profile cannot be read from here, and the session report
  is its only proof. After an upgrade, record `claude --help` again in `tests/bench/fixtures/` and read the diff.
- **One repository and two kinds of task.** It says nothing about planning, review or long features.

## Adding a task, or a provider

A task is a JSON file checked by `tests/bench/task.schema.json`. Pick a fix that is one commit on top of its parent, write the ticket text as it was before the fix, state in `notes` every message the
tests pin, and run `npm run bench -- verify --tasks <n> --write`. A task whose tests cannot run with the installed dependencies is left out. A provider is an adapter implementing
`tests/bench/adapters/types.ts`; the Claude Code adapter is the only one.

## Where its tests run

The specs are in `src/__tests__/unit/bench/` and spend nothing: `claude` is a stub binary (`tests/bench/stub/claude-stub.cjs`) that prints a recorded result and applies the real fix or nothing. They
run with the unit suite. One spec replays a real task of the corpus (#890) through the real export and the real jest: it takes 25 seconds to a minute and a half depending on the load of the machine,
so it is out of the default run and runs on demand, on a clone that has the history:

```bash
SF_BENCH_REAL_CORPUS=1 npx jest --selectProjects unit --testPathPattern unit/bench/replay.real-corpus
```

## See also

- [Development](/contributing/development): the repository, the test matrix and the conventions
- [Routed delegation](/guide/routed-delegation): how a ticket reaches a tier, and the grid the bench informs
