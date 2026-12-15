import { mkdirSync, writeFileSync } from 'fs'
import path from 'path'

import type { PushedRepo } from './pushed-git-sandbox'

/**
 * What a rebase, a cherry-pick and a squash do to the commits of a line, on a real repository (#1441).
 *
 * `initPushedRepo` gives a checkout with `develop` and one branch of work pushed to a bare `origin`. This turns it into
 * lines of release work that are rewritten the way `sync rebase` and a GitHub merge rewrite them: a branch rebased onto
 * another, a commit copied to a branch that never had it, a pull request squashed, rebased or merged into a line, and a
 * line landed on `develop`. Every rewrite gives the work new commit ids, so `behindById` (what a check by hash counts)
 * stays above zero where the content is already there, which is what the content checks of the workflow CLI must see through.
 *
 * A copy made on the same parent in the same second would get the same id back, so a test always moves the work to a
 * different parent. The branch checked out is whatever the last call left: every call names its branch.
 */
export interface ContentLines {
  repo: PushedRepo
  /** Writes `file` on `branch` and commits it, returns the commit id. */
  commitOn: (branch: string, file: string, content?: string, message?: string) => string
  /** Creates `branch` at `base` (a local branch, `origin/…` included) and pushes it. */
  branchFrom: (branch: string, base: string) => void
  /** Pushes `branch` to origin, replacing origin's copy when `force` (a rewritten line is pushed like that). */
  publish: (branch: string, force?: boolean) => void
  /** Replays `branch` on `onto`, as `sync rebase` does, and pushes the result over origin's copy. */
  rebase: (branch: string, onto: string) => void
  /** The same, for a replay that conflicts: the conflict is resolved by writing `content` into `file`, which changes the patch. */
  rebaseResolving: (branch: string, onto: string, file: string, content: string) => void
  /** Copies `commit` to the top of `branch` (a hotfix brought to the next line); returns the copy's id. */
  cherryPick: (branch: string, commit: string) => string
  /** Lands the commits `from` has over `into` as ONE commit, as GitHub's squash and merge does; returns it. */
  squashMerge: (into: string, from: string, message: string) => string
  /** Lands them as copies, one per commit, as GitHub's rebase and merge does; returns the last copy. */
  rebaseMerge: (into: string, from: string) => string
  /** Lands them with a merge commit, as GitHub's create a merge commit does; returns it. */
  mergeCommit: (into: string, from: string, message: string) => string
  /** Moves `branch` to where `to` is and pushes it: landing a line on `develop`. */
  fastForward: (branch: string, to: string) => void
  /** Commits `branch` has over `base` by id, merges left out: the count a check by hash makes. */
  behindById: (base: string, branch: string) => number
}

export function contentLines(repo: PushedRepo): ContentLines {
  const git = repo.git
  const write = (file: string, content: string): void => {
    mkdirSync(path.dirname(path.join(repo.dir, file)), { recursive: true })
    writeFileSync(path.join(repo.dir, file), content)
  }
  const head = (): string => git(['rev-parse', 'HEAD'])

  return {
    repo,
    commitOn: (branch, file, content = `${file}\n`, message = `chore: ${file}`) => {
      git(['checkout', branch])
      write(file, content)
      git(['add', file])
      git(['commit', '-m', message])
      return head()
    },
    branchFrom: (branch, base) => {
      git(['checkout', '-b', branch, base])
      git(['push', 'origin', branch])
    },
    publish: (branch, force = false) => {
      git(['push', ...(force ? ['--force'] : []), 'origin', branch])
    },
    rebase: (branch, onto) => {
      git(['checkout', branch])
      git(['rebase', onto])
      git(['push', '--force', 'origin', branch])
    },
    rebaseResolving: (branch, onto, file, content) => {
      git(['checkout', branch])
      try {
        git(['rebase', onto])
      } catch {
        // the conflict that the next lines resolve
      }
      write(file, content)
      git(['add', file])
      git(['-c', 'core.editor=true', 'rebase', '--continue'])
      git(['push', '--force', 'origin', branch])
    },
    cherryPick: (branch, commit) => {
      git(['checkout', branch])
      git(['cherry-pick', commit])
      return head()
    },
    squashMerge: (into, from, message) => {
      git(['checkout', into])
      git(['merge', '--squash', from])
      git(['commit', '-m', message])
      git(['push', 'origin', into])
      return head()
    },
    rebaseMerge: (into, from) => {
      git(['checkout', into])
      const commits = git(['rev-list', '--reverse', '--no-merges', `${into}..${from}`])
        .split('\n')
        .filter(Boolean)
      for (const commit of commits) git(['cherry-pick', commit])
      git(['push', 'origin', into])
      return head()
    },
    mergeCommit: (into, from, message) => {
      git(['checkout', into])
      git(['merge', '--no-ff', '-m', message, from])
      git(['push', 'origin', into])
      return head()
    },
    fastForward: (branch, to) => {
      git(['checkout', branch])
      git(['merge', '--ff-only', to])
      git(['push', 'origin', branch])
    },
    behindById: (base, branch) => Number(git(['rev-list', '--count', '--no-merges', `${base}..${branch}`]))
  }
}
