import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import type { BranchPlace, BranchesRead } from '../../lines/branches'
import type { Milestone, MilestoneRead, MilestoneSource, MilestoneState } from '../../lines/milestones'
import { initPushedRepo, sandboxGitEnv, type PushedRepo } from './pushed-git-sandbox'

/**
 * The lines of a repository, for the specs of the line resolver (#1433).
 *
 * A line is a branch, so the fixtures are branches: `linesRepo` is a real checkout with `develop` and a bare `origin`, on which
 * a test creates the branches of the lines it describes, pushed, local only or on origin only. The remote-tracking refs a
 * `git push` leaves are what the resolver reads, so nothing here fetches. The pure side (`resolveLines`) takes the same shapes
 * the readers return, which `branchesRead` and the milestone builders write by hand.
 */

export interface LinesRepo {
  repo: PushedRepo
  /** The checkout, with `develop` checked out and clean. */
  dir: string
  /** The environment of the git commands the resolver runs: no `GIT_*` of the suite's own repository, an identity of its own. */
  env: NodeJS.ProcessEnv
  /** Creates each branch at `develop` and pushes it: it is local and on origin. */
  pushed: (...names: string[]) => void
  /** Creates each branch at `develop`, not pushed. */
  localOnly: (...names: string[]) => void
  /** Pushes each branch and drops the local one: it is on origin only. */
  remoteOnly: (...names: string[]) => void
  cleanup: () => void
}

export function linesRepo(): LinesRepo {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-lines-repo-'))
  // the feature branch of the sandbox is noise the resolver has to ignore, like every ticket branch of a real project
  const repo = initPushedRepo(dir, 'feature/1433-find-the-lines')
  repo.git(['checkout', 'develop'])
  const create = (names: string[]) => names.forEach((name) => repo.git(['branch', name, 'develop']))
  const push = (names: string[]) => names.forEach((name) => repo.git(['push', 'origin', name]))
  return {
    repo,
    dir,
    env: sandboxGitEnv(),
    pushed: (...names) => {
      create(names)
      push(names)
    },
    localOnly: (...names) => create(names),
    remoteOnly: (...names) => {
      create(names)
      push(names)
      names.forEach((name) => repo.git(['branch', '-D', name]))
    },
    cleanup: () => {
      repo.cleanup()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

/** What `readBranches` returns for these names: each on `where` (local and origin by default), under a remote called origin. */
export function branchesRead(names: string[], where: BranchPlace[] = ['local', 'origin'], remote: BranchesRead['remote'] = 'origin'): BranchesRead {
  return { remote, refs: [...names].sort().map((name) => ({ name, where: remote === null ? ['local'] : where })) }
}

/** An open milestone titled `title` with its due date; its id is its title, which is as opaque as a real one. */
export const milestone = (title: string, dueOn: string | null = null, state: Milestone['state'] = 'open'): Milestone => ({ id: `id-${title}`, title, state, dueOn })

export const milestonesRead = (...milestones: Milestone[]): MilestoneRead => ({ ok: true, milestones })

/**
 * A source that answers `read`, as the adapter behind the ticket tool would: a list is cut to the state that was asked
 * (`all` keeps both), a failure is the answer of every call. Each call is recorded in `asked`, in order.
 */
export const milestoneSource = (read: MilestoneRead): MilestoneSource & { asked: MilestoneState[] } => {
  const asked: MilestoneState[] = []
  return {
    asked,
    list: async (state) => {
      asked.push(state)
      return read.ok ? { ok: true, milestones: read.milestones.filter((entry) => state === 'all' || entry.state === state) } : read
    }
  }
}
