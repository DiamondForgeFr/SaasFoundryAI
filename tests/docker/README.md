# Docker lifecycle validation

The Docker suite has one typed source of truth: `ci-lanes.ts`. It replaces the former priority/count matrix with stable lifecycle checks that exercise browser → API → PostgreSQL.

## Lanes

| Lane        | Stable check                    | Scenario                  | Browser depth | Outer budget |
| ----------- | ------------------------------- | ------------------------- | ------------- | ------------ |
| normal/full | `new-monorepo-full`             | `new-monorepo`            | full          | 40 min       |
| normal/full | `new-multirepo-full`            | `new-multirepo`           | full          | 40 min       |
| normal      | `update-previous-release-smoke` | `update-previous-release` | smoke         | 40 min       |
| full        | `update-previous-release-full`  | `update-previous-release` | full          | 40 min       |
| full        | `update-current-monorepo-full`  | `update-current-monorepo` | full          | 40 min       |

Ordinary non-draft pull requests run `normal`. Weekly schedules, manual dispatches, and `rc-*` tag pushes run `full`. Ordinary branch pushes retain the fast non-Docker jobs only.

The lifecycle itself has a 30-minute global deadline, including post-boot audit and generated-project tests. Execution stops 30 seconds early to reserve supervised teardown. The larger CI timeout
deliberately leaves headroom for ownership normalization and artifact upload, and a contract compares each scenario's real budget with its outer timeout.

## Local commands

```bash
npm run test:pre-push
npm run test:docker:normal
npm run test:docker:full
npm run test:docker:list -- --lane full
npm run test:docker:scenario -- update-previous-release --depth smoke
```

The local runner builds the image once, uses `--init --ipc=host`, mounts diagnostics and the npm cache volume below, and executes lane entries sequentially.

## npm inside the lifecycle containers

The generated project's dependencies are installed by the CLI itself: `sf new` and `sf update` shell out to `npm install` in the generated project, and the lifecycle passes them only an allowlisted
environment. Settings on the lane's own processes never reached those installs, so a registry reset failed a scenario, and a stalled install held it until the 1800 s budget expired (#908, #1198).

Every `npm` the container runs goes through the lane's wrapper, `lifecycle/npm-lane/npm`, which `Dockerfile.test` puts first on `PATH`. It changes nothing generated projects ship.

| Setting                             | Value    | Effect                                                                                                                  |
| ----------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| `npm_config_fetch_retries`          | `5`      | npm retries a failed request five times (its default is 2)                                                              |
| `npm_config_fetch_retry_mintimeout` | `10000`  | first back-off, in ms                                                                                                   |
| `npm_config_fetch_retry_maxtimeout` | `60000`  | longest back-off, in ms                                                                                                 |
| `npm_config_fetch_timeout`          | `120000` | one request is abandoned and retried after 2 min (npm's default holds a dead socket for 5)                              |
| `npm_config_update_notifier`        | `false`  | no registry call to check for a newer npm                                                                               |
| `SF_SKIP_PLAYWRIGHT_INSTALL`        | `1`      | the generated web postinstall skips `npx playwright install --with-deps` (183 MiB from Playwright's CDN, plus apt)      |
| `SF_LANE_NPM_INSTALL_TIMEOUT_MS`    | `600000` | budget of one `npm install` / `npm ci`; a stalled install is stopped with its process group, exit 124                   |
| `SF_LANE_NPM_INSTALL_ATTEMPTS`      | `2`      | an install that failed on `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, `ECONNREFUSED` or `network aborted` runs once more    |
| `SF_LANE_NPM_PUBLISH_ATTEMPTS`      | `4`      | runs of an install that failed on `ETARGET` for a range only a dependency asks for, or on a file npm does not serve yet |
| `SF_LANE_NPM_PUBLISH_PAUSE_MS`      | `120000` | pause before each of those runs, in ms                                                                                  |

The stalls were mostly not the npm registry. With `CI=true`, the generated web's `postinstall` downloaded Playwright's browsers and ran apt inside every `sf new` (`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD`
does not stop an explicit `playwright install`). On a loaded machine that download outlived the scenario budget. The lane drives the browsers the image already carries (`lifecycle/live-suite.ts`), so
the wrapper sets `SF_SKIP_PLAYWRIGHT_INSTALL=1`, the switch the generated scripts and the generated CI workflow already use. A generated project's own CI install is unchanged, and a unit test runs
both web postinstalls with and without the lane environment.

The wrapper sets each value only when the caller did not; `lifecycle/npm-network.ts` holds the same values for the lane's own `npm ci` calls, and a unit test keeps the two equal. A stalled install is
not run again: a second stall would take the rest of the scenario budget.

While a large package set is being published, npm lists a package as the latest before the ones it needs, and an install fails with `ETARGET` (#1644). The wrapper reads which range npm did not find:

- a dependency asks for it: the wrapper waits and runs the install again, up to six minutes of pauses in all, and has npm ask the registry again instead of reading its five-minute cache. If the
  version is still missing, the failure is one of the environment and names the package and the range;
- a `package.json` of the project (its `overrides` included) or the install's command line asks for it: the CLI or a template wrote a wrong version. The install fails at once, as a product failure.

npm can also list a version before it serves its file: an install, or an `npm ci` from a lock that names the version, then fails with `E404` on the address of that file (#1675). The wrapper reads the
package and the version in the address, `<registry>/<name>/-/<name>-<version>.tgz`, and waits the same way. Both cases share the same count of runs, so an install that meets one after the other does
not wait longer. Two cases fail at once, as product failures:

- a `package.json` of the project or the command line asks for that exact version, or for the address of its file. A range such as `^2.9.0` is waited for: it names no wrong version, npm chose the one
  it does not serve yet;
- the `E404` is on any other address: the registry does not know the package.

When a step fails on a registry error, a stopped install or a version npm is still publishing, the lifecycle says so: the step reads
`failed on the environment (npm install), not on the product under test`, and `FINAL RESULTS` marks the scenario `ENVIRONMENT FAILURE at "<step>"`. Rerun the lane; a product failure never carries that
mark.

`run-docker-tests.sh` mounts one named volume, `saasfoundry-lifecycle-npm-cache`, at `/root/.npm` in every scenario container, so a tarball is downloaded once across scenarios and runs. npm checks
each cached tarball's integrity and still revalidates registry metadata, so the cache changes how much is fetched, not what is installed. Set `SF_DOCKER_NPM_CACHE_VOLUME=` (empty) to run without it,
or another name to isolate a run; `docker volume rm saasfoundry-lifecycle-npm-cache` empties it. CI runs each scenario on its own runner and mounts no cache.

`src/__tests__/unit/docker/npm-lane.spec.ts` checks the wrapper without a real outage: a stalled fake install is stopped at its budget, and a real `npm install` against a local registry that resets
its first three connections fails without retries, and succeeds with the retries the wrapper adds (npm's default of 2 would not survive three). The same registry then publishes a dependency between
two attempts, and lists a version before it serves its file.

## Production images

The lifecycle lanes run the generated API and web through `npm run`, never through their Dockerfiles. `npm run test:docker:images` (after `npm run build`) covers the production images instead: it
generates a monorepo and a multirepo with this checkout's CLI, builds both images of each, runs `npm run db:update` from the API image against PostgreSQL, starts the containers on the project network,
and checks each image's own `HEALTHCHECK`, the SPA routes, the `/api` proxy, that the web container logs no token of the links sent by email, and that the proxy survives an API redeploy on a new
address. Pass `monorepo` or `multirepo` to check one topology; `SF_KEEP_IMAGES_WORKDIR=1` keeps the generated projects for inspection. The `Production images` workflow runs it on ready pull requests
that change a Dockerfile, a compose file, `nginx.conf`, a builder or the script itself.

## Evidence

Every lifecycle writes a versioned timing document under `timings/` with its declared budget, teardown reserve, total duration, status, and named phase durations. Runtime failures may also retain
bounded, redacted logs, events, screenshots, and traces. CI uploads timings on success or failure for 14 days and failure diagnostics for 7 days. Browser captures are failure-only and classified as
sensitive evidence.

### A product process that dies

When the generated API or web process ends before the lane is done with it, the failure names the process, the signal and the last line it printed on each stream. `npm run` starts the script through
`sh`, which reports a child killed by signal N as exit status 128 + N: `before-update api ... crashed on SIGSEGV (status=139, signal=null ...)`. The previous-release lane then keeps that phase's
`logs/<phase>-api.log` and `logs/<phase>-web.log`, and `events/lifecycle-failure.json` records each process's end and the runtime the phase booted on (Node, OpenSSL, platform, the locked
`@prisma/client` and its engine).

A product that locks Prisma before 7 runs its Rust query engine out of process (`PRISMA_CLIENT_ENGINE_TYPE=binary`, from `npm ci` to the boot). Loaded into node, that engine is the best-supported
cause of two SIGSEGVs of the 1.0.0-beta API in about a hundred boots, in the window where it connects to PostgreSQL (#1422). Prisma 7 has no Rust engine and is left as it is.

### Memory

A lifecycle container runs PostgreSQL, the generated API and web app, and Playwright's three browsers. A lifecycle prints one `[sf-memory]` line every 15 seconds, and every 5 seconds while memory is
tight, from a sampler process of its own (`lifecycle/memory-watch.ts`): the lane runs its long steps through `execSync`, which would keep a timer in its own process silent. Each line gives the
machine's available memory, swap and shared memory, memory pressure (`psi`, the share of the last ten seconds tasks spent stalled on memory), the container's cgroup usage (split into `anon`, what the
processes hold, and `file`, page cache the kernel reclaims before any kill), peak, limit and `oom_kill` count, and the three largest process groups by name (never a command line). The same samples go
to `memory/<scenario>.jsonl`, and each phase of the timing document carries a `memory` summary: the lowest available memory, the container's peak and anonymous peak, the worst pressure and the
`oom_kill` count. `SF_TEST_MEMORY_INTERVAL_SECONDS` changes the interval; `0` turns the sampler off.

The first sampled run (local, `new-multirepo-full`, 2026-11-28) showed where the memory goes: the lane stays under 2.6 GiB until the WebKit project of the web E2E suite, where one `WPEWebProcess` grew
from 0.5 to 9.4 GiB in about 30 seconds, then fell back when its test ended; the container peaked at 10.6 GiB and the machine had 2.5 of 15.7 GiB left.

The live log matters because a hosted runner that is lost mid-step (`The runner has received a shutdown signal`, exit 137 or 143, #1279) runs none of its post steps, so it uploads no artifact. Read
the last `[sf-memory]` lines before the kill:

- available memory near zero, swap used up, pressure climbing, or an `oom_kill` above zero: the lane ran out of memory;
- plenty of memory available and no pressure: the runner was stopped from outside, and a rerun is the remedy.

In CI the container's memory limit is 2 GiB below the runner's, swap included: a blow-up is then killed inside the container, the lane fails with its own report, the post steps upload the evidence,
and the step prints the kernel's OOM records. Local runs set no limit.

The workflow builds/exports the image once in its preparation job. Matrix children only load that image, so there is one cache writer and no duplicate Playwright image build.

## Legacy signal replacement

`legacy-signal-replacements.ts` freezes all 23 retired scenario identifiers and maps every signal to an active lifecycle check or a named fast Jest file. The integration guard fails when a scenario is
missing, a lifecycle target is inactive, or a Jest file disappears.

The consolidated fresh lifecycles retain production boot, OpenAPI/client regeneration, PWA distribution artifacts, the dependency scan the generated project carries
(`scripts/saasfoundry/dependency-scan.cjs` and its policy `security/dependencies.json`, with the npm the policy pins, instead of an audit of the lane's own; the lane runs it with `--out`, checks
`report.json` against `scripts/saasfoundry/dependency-report.schema.json` and decides on the report's `exitCode`), generated API unit tests, the generated web E2E suite in CI mode (Playwright serving
a build the pipeline makes, with the PWA service worker registered; #979), placeholder scans, topology-specific shared/inline assertions, real CLI placement, and a real harness run on a non-empty
repository. Update lifecycles retain minimal-before/full-after builds, PostgreSQL and user-file canaries, late modules, browser inventory, and repeated-update idempotence.
