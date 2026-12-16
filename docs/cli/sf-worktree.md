# sf worktree

Prepare a Git worktree for a ticket.

Every ticket is built in a worktree of its own, and a new worktree holds the tracked files only: no `node_modules`, so the commit hooks fail or do not run there. Installing the dependencies in each
one meant extracting tens of thousands of files per worktree, at the moment several agents start together. `sf worktree deps` fills a worktree's dependencies without that extraction when it can.

## Usage

```bash
sf worktree deps [path] [--force] [--no-clone]
```

Run it from the worktree, or give a directory of it. It is the same command for every coding agent: it runs `git`, `cp` and `npm` with their arguments as a list, and no shell.

## `sf worktree deps`

| Flag         | Description                                                                                             | Default |
| ------------ | ------------------------------------------------------------------------------------------------------- | ------- |
| `[path]`     | A directory of the worktree. The root of its work tree is used                                          | `.`     |
| `--force`    | Remove the worktree's own `node_modules` first when it already has one. Without it, the command refuses | -       |
| `--no-clone` | Never clone: always run `npm ci --prefer-offline`                                                       | -       |

### Two ways to fill the dependencies

| Path     | What runs                                                            | When                                              |
| -------- | -------------------------------------------------------------------- | ------------------------------------------------- |
| `clone`  | A copy-on-write clone of the primary checkout's `node_modules`       | Every condition of the next table holds           |
| `npm-ci` | `npm ci --prefer-offline`, the shared npm cache avoiding the network | Any of them does not: the line `path:` says which |

A clone shares disk blocks with its source until one of them is written, and shares nothing else: the worktree's `node_modules` is a directory of its own, and a write on either side is invisible to
the other. The command never creates a symbolic link or a hard link to the primary checkout's `node_modules`, because a link would let one worktree's install change every other's.

The clone is taken only when all of these hold. The first that does not is the reason printed next to `npm ci`:

| Condition                                                                                                                                  | Reason when it fails    |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- |
| `--no-clone` was not given                                                                                                                 | `clone-disabled`        |
| The first entry of `git worktree list` (the primary checkout) is a work tree on disk                                                       | `no-primary-checkout`   |
| The worktree's `package-lock.json` is a JSON object                                                                                        | `lockfile-unreadable`   |
| The worktree's `package-lock.json` is byte-identical to the primary checkout's                                                             | `lockfile-differs`      |
| The primary checkout has a `node_modules` directory (not a link)                                                                           | `primary-not-installed` |
| The primary checkout's install is the lockfile's: `node_modules/.package-lock.json`, which npm writes, lists the same versions and sources | `primary-install-stale` |
| The file system can clone: APFS on one volume on macOS; a file system with reflinks (Btrfs, XFS, ZFS) on Linux. Windows has none           | `clone-unsupported`     |
| No symbolic link of the tree is absolute into the primary checkout, and none is relative and leaves the worktree once copied               | `unsafe-symlink`        |
| Every `cp` succeeds                                                                                                                        | `clone-failed`          |
| Every shim of `node_modules/.bin` resolves, and no file of the clone is the primary checkout's own file                                    | `clone-check-failed`    |

A clone is made one entry at a time (one `clonefile` or one reflink per file), and a `node_modules` has about twenty thousand entries, so one `cp` of the whole directory is bound by one core. The
command creates the directory itself, with the mode of the source, and shares its entries out among several `cp` programs working at once, a few entries each: as many as the machine has cores, eight
at the most. The first `cp` that fails stops the others from starting, and the command waits for the ones running before it removes anything.

The install check matters: a primary checkout that was pulled forward and never reinstalled would otherwise hand its stale tree to every worktree. The file system check is not the exit code of `cp`:
on macOS, `cp -c` copies the bytes when a clone is refused, so the command asks the file system first (a probe file on Linux, the volume type on macOS).

A workspace project (npm `workspaces`) also has `node_modules` directories of its own below its packages for what could not be hoisted. The lockfile names them, and each one the primary checkout has
is cloned with the root one.

A failure after the first byte is written removes the clone (only the worktree's own) and falls back to `npm ci`.

### After a clone

`npm ci` runs the root package's `install`, `postinstall` and `prepare` scripts when it has installed. A clone runs the ones the project declares, in that order, so that what they set up exists in the
worktree: for a project with husky 9, `prepare` is what installs the hooks. A script that fails stops the command with exit code 1; the clone stays in place.

### What it never does

- It never runs in the primary checkout: it refuses, and writes nothing there.
- It never removes anything outside the worktree. `--force` removes the worktree's own `node_modules` directories; a `node_modules` that is a link is unlinked, never followed.
- It handles npm only (`package-lock.json`). A project with another lockfile is told so, and the lockfile is named (Yarn, pnpm, Bun): install its dependencies with its own package manager.

## What it prints

```text
Dependencies of /path/to/worktree
  path:        clone, copy-on-write from the primary checkout (nothing is linked: the worktree has its own node_modules)
  directories: node_modules
  entries:     20,539 (18,326 files, 41 links, 2,172 directories)
  then ran:    npm run prepare
  elapsed:     7.0 s
```

On the `npm ci` path the `path:` line carries the reason, for instance `npm ci --prefer-offline (the lockfile differs from the primary checkout's)`. `elapsed` is the time from the first check to the
last write; counting the entries is not part of it.

## Exit codes

| Code | Meaning                                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The dependencies are in place, whichever path filled them                                                                                                                 |
| `1`  | Refused (the primary checkout, not a work tree, a project that is not npm, a `node_modules` already there without `--force`), `npm ci` failed, or a project script failed |

## Examples

```bash
# In a new worktree: clone when it can, install when it cannot
sf worktree deps
```

```bash
# From anywhere, for a worktree given by path
sf worktree deps ../my-project-ticket-42
```

```bash
# A worktree that already has a node_modules, filled again
sf worktree deps --force
```

```bash
# Skip the clone, for instance when a dependency bakes the checkout's path into node_modules
sf worktree deps --no-clone --force
```
