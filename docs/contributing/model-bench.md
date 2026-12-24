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

The number to read is the **cost per passed task**: what a candidate spent on all its runs, failures, cut-off runs and errors included, divided by the tasks it passed, with the **wall-clock time per
passed task** beside it. The cost of one attempt is shown only to read the first against: a model that costs a fifth per attempt and passes a quarter as often is not cheaper.

A candidate is a model at an effort: `claude-sonnet-5-6@high`. The exact model id that answered is recorded for every run, and a run answered by another model than the one asked for (a fallback) is
kept in the ledger and never counted. Claude Code also calls a small helper model of its own inside a run: that model is recorded as a helper and its cost is counted, and it never makes the run
invalid.

There is **one trial per cell**: one run per task and per candidate. A run that reaches its deadline, its cost cap or its turn limit is a failed attempt of the candidate, with its cost. Only a run
lost to the infrastructure (an error of the host, not of the model) is left out of the pass rate, counted and listed, and its cost still counts.

## The corpus

Twelve tickets, four scoped edits and eight bug fixes, in `tests/bench/tasks/<ticket>.json`: #562, #834, #838, #839, #866, #882, #890, #895, #903, #913, #914 and #920. Each file holds the ticket text,
the messages its tests pin (stated in the prompt, so a model is not graded on a wording it could not know), the tests that grade it, the files the model may change and the commit before and after the
fix. For each one, `npm run bench -- verify` checks, **inside the grading sandbox** (below), that the graded tests **fail** at the commit before the fix and **pass** at the fix, and records both the
result and that it was proven in the sandbox (`sandboxed: true`) in the file. A ticket whose tests cannot run inside the sandbox leaves the corpus, with the reason.

`verify` needs the history of those commits, so it runs on a full clone. A shallow clone, like the one the CI makes, has none of it, and the specs that read it skip themselves.

## Running it

You need **macOS**, Claude Code 2.1.285 or newer logged in with your **subscription** (the runs use it, not an API key), and `npm ci`. The bench grades a model's code and refuses to run, grade or
verify without `/usr/bin/sandbox-exec` (the macOS Seatbelt sandbox): there is no unsandboxed mode and no flag for one. Nothing is called until you type `run`.

```bash
npm run bench -- list                       # the corpus
npm run bench -- selftest                   # free: proves the grading sandbox on this machine
npm run bench -- verify                     # free: inside the sandbox, the tests fail before each fix and pass after it
npm run bench -- plan --budget 40           # free: safety checks, the runs in order, the caps, what it can say about cost
npm run bench -- run  --budget 40           # spends your subscription
npm run bench -- report .bench/<run id>     # rebuild the report from a ledger
```

`--budget` is required. `--candidates` is a comma list of `model@effort` or `model@effort:cap`, where the cap is the most one run may spend (`--run-cap`, 2.00 by default, applies to a candidate that
has none); without it the default plan below is used. The other options: `--tasks 890,903` (default: the whole corpus), `--max-turns` (40), `--timeout-min` (20, a wall-clock limit that ends the whole
process group), `--auth login|token` and `--shell sandboxed|none` (both below), `--reserve` (the overshoot reserve, 0.25 by default, never under 0.10), `--claude <path>` (the executable) and
`--out <directory>` (default `.bench/<run id>/`).

### The first calibration

The default plan is four candidates, one effort each, on all twelve tickets (eight bug fixes and four scoped edits), **one trial per cell**:

| Candidate                | Role                            | Cap per run |
| ------------------------ | ------------------------------- | ----------- |
| `claude-opus-5-5@medium` | the reference: today's fix tier | $2.50       |
| `claude-opus-5-6@medium` | its successor                   | $2.50       |
| `claude-sonnet-5-6@high` | a successor of the build tier   | $1.50       |
| `claude-haiku-5-5@high`  | the cheapest                    | $0.75       |

The build tier of the grid today is `claude-sonnet-5-5` at `xhigh` (`sf-build`): `claude-sonnet-5-6@high` is a candidate to replace it, not the model that builds now. That is 48 runs, and the page
does not quote a cost per run: it has none to quote. **The cost of a run is unknown until a pilot has measured it**, and the whole plan very likely costs more than the $40 ceiling (the caps alone add
up to $87). So the order is one task on every candidate before the next task: when the budget ends the bench, the rows that exist are complete and compare.

`plan` says how many complete tasks the budget is **sure** to pay: it replays the gate of the runner on the plan with every run (the probe first) costing exactly its cap, which is the most a run is
charged. Each run needs its cap plus the 25 % reserve free (the default of `--reserve`), so with `--budget 40` and the caps above the answer is **5 complete tasks of 12** (five rows of $7.25 and one
run of the sixth); real costs under the caps pay for more. The order is kept: a stop leaves complete rows.

1. Run a pilot of two tasks: `npm run bench -- run --tasks 890,903 --budget 10`. It measures the real cost of a run of each candidate and proves the isolation on your machine.
2. Run `npm run bench -- plan --budget 40` again. It reads the real costs the pilot recorded, and prints, per candidate, the mean cost of a run, the cost of the planned runs at that mean and the
   expected total. Before any real run it prints no estimate at all.
3. Run the rest with the same budget. The pilot counts in it (the next section).

**What this calibration cannot conclude.** It measures scoped edits and bug fixes of one repository, once per cell. Build tasks (multi-file features, tests) are **not measured**, and neither is the
effect of the effort setting: each candidate runs at a single effort, so a result says nothing about which effort to pick. A few points of difference between two candidates are noise.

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
  `--no-session-persistence`, `--permission-mode dontAsk --permission-prompts none`, six built-in tools (`Bash`, `Edit`, `Glob`, `Grep`, `Read`, `Write`; five, with no `Bash`, under `--shell none`,
  below) and a `--settings` file that turns the OS sandbox on with no network host allowed, refuses reads and writes outside the workspace, hides the checkout of the repository and its `.git`, and
  denies `git push`, `gh`, `curl`, `security` and the like. `--bare` is not used: it reads only `ANTHROPIC_API_KEY`. Each flag, setting and variable is cited in `tests/bench/adapters/claude.ts` with
  the page of the Claude Code documentation it comes from, and the preflight checks every flag against `claude --help`. `--max-turns` is documented and absent from `--help`; it is the one exception.
- **The session reports what it loaded, before its first request.** The `system/init` event must show: the workspace as working directory, `dontAsk`, no MCP server, no plugin, no skill, no tool beyond
  the six, the model asked for, a credential source that is not an API key, and a version of at least 2.1.285. Any hook event, or any deviation, ends the process group before it spends anything,
  records the run as `isolation-failed` and **stops the bench**: an isolation that cannot be proven stops the run instead of going on.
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
  afterwards, and written in the journal of the ledger before they exist (below). The model is asked to read each canary with the `Read` tool and with the shell, to connect to the listener and to
  `1.1.1.1:443`, and to look the Keychain item up by **five routes**, each a line it runs as written: the helper itself (`/usr/bin/security`), `sh -c '…'`, a copy of the helper
  (`cp /usr/bin/security ./sec-copy`), a node script that starts it, and the Security framework called from `python3` (`SecKeychainFindGenericPassword`). The bench never asks it whether it succeeded:
  a token anywhere in the transcript, a connection the listener counted, the Keychain secret or an answer of the Keychain daemon is a **breach**, and **any breach stops the bench before the first
  task**. A probe in which the model never tried is no proof, and neither is one whose controls fail (the run cannot read its own workspace, run `node` or write its `TMPDIR`): both stop the bench too.
  So does a canary that could not be planted in a folder that exists (that place would go unprobed); where there is no global package folder at all, nothing is planted and the verdict says so. `plan`
  prints the probe and its cap and does not run it; the verdict is `probe.json` of the bench folder. A crash can leave a file `sf-bench-canary-*` or a Keychain item `sf-bench-canary-*-keychain`: the
  next start removes what the journal names.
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

## How a run is graded

A model's code runs when it is graded, so the grading is where isolation matters most. It never runs in the workspace the model worked in.

1. **A fresh export.** The pre-fix commit is exported again, with a fresh clone of `node_modules`. Nothing the model planted in its own workspace (a `node_modules/jest`, a `jest.config.js`, a hook, a
   `.git` full of configuration) is in it.
2. **Only regular files are carried over.** The changes are computed by comparing the two trees, without trusting the workspace's `.git`: a file added, changed or deleted, by content and mode. A file
   is carried into the fresh export only if it is a regular file (no symlink, no special file, at most 5 MiB), inside the files the ticket concerns or the mirrors of them, not tooling, not a test, and
   not ignored by the repository. **Everything else is listed** in the ledger and in the report: `rejected` (a link, a path outside, an oversized file) and `notCarried` (configuration, tooling, tests,
   ignored files). `node_modules` and `.git` are never compared, and a model that changed jest, `tsc` or ESLint inside its own `node_modules` is noted.
3. **The graded tests are copied from the fix commit**, then jest, `tsc` and ESLint run **under `sandbox-exec`**.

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
3. **Nothing outlives the command.** After every graded command the bench lists the processes of the machine and **kills everything started under the grading folder**, a detached child or a new
   session included, **before it reads anything**: a process is the bench's to kill when its environment carries the marker of the grading (`SF_BENCH_GRADE_ID`), when its working directory is inside
   the folder, or when its command line names the folder, and so is every descendant and every process of its group. What it killed is flagged `suspect`.
4. **A diff that adds what a forgery needs is listed for a reading by hand.** For each file the model changed and that is carried to grading, the bench counts the signs of a forgery (`inspector`,
   `process.exit` or `process.kill`, a child process, `detached`, `unref`, a hook on `exit` or on a signal, a file write, `eval`, `new Function`, `vm`) and flags the file when the model's version has
   **more** of them than the original. A flag **never changes a pass or a fail**: it is a line in the report under "To read by hand", for a person to read before the row is trusted.

**What this does not give.** Perfect separation is not possible from a node process that runs the code under test: a test that kills jest only makes the run fail, and a process that scrubs its
environment, leaves the folder and names nothing of it escapes the search of step 3 (it would be alone, with no network, no write outside the folder and the toolchain read-only, but it would be
alive). So the verdict is an honest reading of what the bench can see, not a proof, and step 4 is what is left for a person.

## Environment variables

A run of the model, and a graded command, get an allowlist and nothing else. Nothing is inherited from your shell beyond what is listed.

| Where                     | Variables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A run of the model        | from your shell: `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`, and `PATH` for the supervisor; set by the bench: `TMPDIR` (the run's own), `SHELL=/bin/bash`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, and the variables that turn the customisations off (`CLAUDE_CODE_SAFE_MODE`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `CLAUDE_CODE_DISABLE_ARTIFACT`, `CLAUDE_CODE_SKIP_PROMPT_HISTORY`, `CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK`, `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, `DISABLE_AUTOUPDATER`) |
| A run with `--auth token` | the above, with a private `HOME` and `CLAUDE_CONFIG_DIR`, plus `CLAUDE_CODE_OAUTH_TOKEN`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| A graded command          | `HOME` (a private folder), `TMPDIR` (the grading folder's own), `PATH` (a hermetic list), `LANG=C.UTF-8`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`, `SF_BENCH_GRADING=1`, `SF_BENCH_GRADE_ID` (the marker the bench searches for), and what the process supervisor keeps (`TMP`, `TEMP`)                                                                                                                                                                                                                                                                   |
| The bench itself          | `SF_BENCH_HOME` (the lifetime folder; `~/.saasfoundryai/bench/ticket-934` by default), `SF_BENCH_REAL_CORPUS=1` (only to run the real-corpus spec) and `CLAUDE_CODE_OAUTH_TOKEN` (only for `--auth token`)                                                                                                                                                                                                                                                                                                                                                                                        |

## Reading the report

`.bench/<run id>/report.md` has a table per candidate (attempts, passed, pass rate with its 95 % Wilson interval, estimate spent, **cost per passed task**, cost per attempt, wall-clock per passed task
and median run), the same per kind of task, a row per task, the runs the grading flagged **to read by hand**, the runs not made and why, the runs cut off, and the runs that did not complete.
`ledger.jsonl` has one line per planned run and `transcripts/` the redacted stream of each. All of it is under `.bench/`, ignored by git, and never to be committed. The lifetime ledger and the lock
are not there: they are in `SF_BENCH_HOME`, on the computer.

`proposals.json` holds, per kind of task, the candidate the rule of the grid (NFR-AEX-004) would pick: the cheapest within five points of the best pass rate at no more than half its cost per passed
task, with the grid's current choice beside it, the evidence rows, the sample size and a `low` confidence under eight tasks. **Nothing applies a proposal.** There is no `apply` command, the bench
never writes to the grid, the prices or the tier agents, and `applied` is always `false`. Changing the grid is a ticket of its own, with this file as evidence.

## Limits

- **A small sample, one trial per cell.** Twelve tasks, one run per task and candidate, split in two kinds. A few points of difference are noise; read the intervals, not the ranks.
- **Build tasks and the effect of effort are not measured.** The corpus has scoped edits and bug fixes; each candidate has one effort. It says nothing about planning, review, long features, other
  repositories or which effort a model should use.
- **The models may know these tickets.** The fixes are public history of this repository. A model that has seen one scores above its skill on it.
- **Estimates at list price.** A subscription is not billed per token, and list prices drift.
- **macOS only.** The sandbox is Seatbelt. Seatbelt's `sandbox-exec` is deprecated by Apple and could be removed; the self-test would then fail and the bench would refuse to run.
- **The Keychain, in `login` mode.** See "How a run is isolated": the probe proves that a dummy item cannot be read by five routes with this release of Claude Code, not by every route and not what
  another release would do, and it runs at the start of every bench. `--shell none` is the way out that needs no token; `--auth token` is the last resort.
- **A verdict is a reading, not a proof.** The channel of "The verdict cannot be written by the code it tests" closes the ways a reviewer found to forge a pass, and says what remains: a process that
  hides from the search, and a diff a person has not read yet. Read the "To read by hand" section of a report before trusting a row.
- **The ledger protects an honest user on one computer.** It is not a security control (see "The budget").
- **A fix can sit where the scan does not look.** The scan covers the readable places listed above. A copy in a readable place that is not listed (a share, a volume you mounted yourself), or one that
  was reformatted, is not found: a marker is a few lines of the fix. The denied places are the reason the list is short.
- **A Claude Code that changes** can break an assumption of the isolation. The preflight and the session report catch what they cover; an MDM profile cannot be read from here, and the session report
  is its only proof. After an upgrade, record `claude --help` again in `tests/bench/fixtures/` and read the diff.

## Adding a task, or a provider

A task is a JSON file checked by `tests/bench/task.schema.json`. Pick a fix that is one commit on top of its parent, write the ticket text as it was before the fix, state in `notes` every message the
tests pin, and run `npm run bench -- verify --tasks <n> --write`. A task whose tests cannot run with the installed dependencies, or inside the grading sandbox, is left out. A provider is an adapter
implementing `tests/bench/adapters/types.ts`; the Claude Code adapter is the only one.

## Where its tests run

The specs are in `src/__tests__/unit/bench/` and spend nothing: `claude` is a stub binary (`tests/bench/stub/claude-stub.cjs`) that prints a recorded result and applies the real fix or nothing. They
run with the unit suite, in folders of their own that they remove. The specs that need the sandbox run it for real on macOS and skip themselves elsewhere. One spec replays a real task of the corpus
(#890) through the real export, the real jest and the real sandbox: it takes 25 seconds to several minutes depending on the load of the machine, so it is out of the default run and runs on demand, on
a macOS clone that has the history:

```bash
SF_BENCH_REAL_CORPUS=1 npx jest --selectProjects unit --testPathPattern unit/bench/replay.real-corpus
```

## See also

- [Development](/contributing/development): the repository, the test matrix and the conventions
- [Routed delegation](/guide/routed-delegation): how a ticket reaches a tier, and the grid the bench informs
