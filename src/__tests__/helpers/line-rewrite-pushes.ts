/**
 * The `git push` commands of #1473, written once: the guard rule that refuses a delegated agent's push that rewrites a line is tested on them
 * (`tool-call-guard.line-rewrite.spec.ts`), and so is the filter of the hook line (`guard-hook.spec.ts`), which must let every one of them through to the guard.
 * A form added here is tested on both sides, and cannot be refused by the guard and left behind by the filter.
 *
 * They are read against `LINE_MANIFEST` with `OWN_BRANCH` checked out: the branch the agent builds its ticket on, which it may force-push.
 */

/** A project with the default lines: `milestone/{version}`, `stream/{name}`, `rc-{version}`, the working branch `develop` and the release branch `master`, and one stream. */
export const LINE_MANIFEST = {
  workflow: {
    workingBranch: 'develop',
    prTargetBranch: 'develop',
    releaseBranch: 'master',
    lines: { streams: [{ name: 'skylode', label: 'Skylode' }] }
  }
}

/** The branch an agent builds its ticket on, and the one the checkout it runs in has. */
export const OWN_BRANCH = 'feature/1473-guard-line-force-push'

export type PushSample = [name: string, command: string]

/** The pushes a delegated agent is refused, whatever the way it writes them: they rewrite or delete a line, or a branch that is never rewritten, or cannot be told from one. */
export const REFUSED_PUSHES: PushSample[] = [
  // the force, in each way git has to say it
  ['--force', 'git push --force origin HEAD:milestone/1.7.0'],
  ['-f', 'git push -f origin HEAD:milestone/1.7.0'],
  ['-f bundled with -u', 'git push -fu origin HEAD:milestone/1.7.0'],
  ['-f bundled after -u', 'git push -uf origin HEAD:milestone/1.7.0'],
  ['--force-with-lease', 'git push --force-with-lease origin HEAD:milestone/1.7.0'],
  ['--force-with-lease on the ref', 'git push --force-with-lease=milestone/1.7.0 origin HEAD:milestone/1.7.0'],
  ['--force-with-lease on the ref and the commit', 'git push --force-with-lease=milestone/1.7.0:0123456789abcdef0123456789abcdef01234567 origin HEAD:milestone/1.7.0'],
  ['--force-with-lease and --force-if-includes', 'git push --force-with-lease --force-if-includes origin HEAD:milestone/1.7.0'],
  ['--force-with-lease abbreviated', 'git push --force-w origin HEAD:milestone/1.7.0'],
  ['a + refspec', 'git push origin +HEAD:milestone/1.7.0'],
  ['a + refspec on a branch', 'git push origin +feature/1473-x:milestone/1.7.0'],
  ['a + refspec on a full ref', 'git push origin +refs/heads/feature/1473-x:refs/heads/milestone/1.7.0'],
  ['the force after the refspec', 'git push origin HEAD:milestone/1.7.0 --force'],
  ['the force between the remote and the refspec', 'git push origin --force HEAD:milestone/1.7.0'],
  ['the force behind a double dash', 'git push --force -- origin HEAD:milestone/1.7.0'],
  ['the destination as a full ref', 'git push --force origin HEAD:refs/heads/milestone/1.7.0'],
  ['a push option before it', 'git push -o ci.skip --force origin HEAD:milestone/1.7.0'],
  // the lines and the branches that are never rewritten
  ['a stream line', 'git push --force origin HEAD:stream/skylode'],
  ['a stream the manifest does not declare', 'git push --force origin HEAD:stream/ghost'],
  ['a release line', 'git push --force origin HEAD:rc-1.7.0'],
  ['the working branch', 'git push --force origin HEAD:develop'],
  ['the release branch', 'git push --force origin HEAD:master'],
  ['a trunk name', 'git push --force origin HEAD:main'],
  // the deletions
  ['--delete', 'git push --delete origin milestone/1.7.0'],
  ['-d', 'git push -d origin stream/skylode'],
  ['--delete after the branch', 'git push origin milestone/1.7.0 --delete'],
  ['--del abbreviated', 'git push --del origin milestone/1.7.0'],
  ['--delete on a full ref', 'git push --delete origin refs/heads/milestone/1.7.0'],
  ['an empty source', 'git push origin :milestone/1.7.0'],
  ['an empty source on a full ref', 'git push origin :refs/heads/rc-1.7.0'],
  ['the deletion of the working branch', 'git push origin --delete develop'],
  // what reaches every branch
  ['--mirror', 'git push --mirror origin'],
  ['--mirror abbreviated', 'git push --mir origin'],
  ['--all and --force', 'git push --all --force origin'],
  ['--all and a lease', 'git push --all --force-with-lease origin'],
  ['--all and --delete', 'git push --all --delete origin'],
  ['--prune and --all', 'git push --prune --all origin'],
  ['--prune and a pattern', 'git push --prune origin "refs/heads/*:refs/heads/*"'],
  // several refspecs, one of them a line
  ['several refspecs, the line second', `git push --force origin HEAD:${OWN_BRANCH} HEAD:milestone/1.7.0`],
  ['several refspecs, the line first', `git push --force origin HEAD:milestone/1.7.0 HEAD:${OWN_BRANCH}`],
  // the destination the guard cannot name
  ['a pattern destination, forced', 'git push --force origin "refs/heads/*:refs/heads/*"'],
  ['a pattern destination with a +', "git push origin '+refs/heads/*:refs/heads/*'"],
  ['the matching refspec, forced', 'git push --force origin :'],
  ['a variable in the destination, forced', 'git push --force origin "HEAD:$BRANCH"'],
  ['a variable as the refspec, with a lease', 'git push --force-with-lease origin $BRANCH'],
  ['a substitution in the destination, forced', 'git push -f origin "HEAD:$(git branch --show-current)"'],
  ['a variable in a + refspec', 'git push origin "+HEAD:${BRANCH}"'],
  ['a variable to delete', 'git push --delete origin $BRANCH'],
  ['push.default=matching, forced', 'git -c push.default=matching push --force origin'],
  ['push.default=upstream, forced', 'git -c push.default=upstream push --force-with-lease origin'],
  // the ways to write the command
  ['a directory of git', 'git -C subdir push --force origin HEAD:milestone/1.7.0'],
  ['a configuration of git', 'git -c core.sshCommand=ssh push --force origin HEAD:milestone/1.7.0'],
  ['a variable in front', 'GIT_SSH_COMMAND=ssh git push --force origin HEAD:milestone/1.7.0'],
  ['env', 'env GIT_TRACE=1 git push --force origin HEAD:milestone/1.7.0'],
  ['quoted words', 'git push --force "origin" "HEAD:milestone/1.7.0"'],
  ['single-quoted words', "git push --force 'origin' 'HEAD:milestone/1.7.0'"],
  ['a quoted option', 'git push "--force" origin HEAD:milestone/1.7.0'],
  ['a chain', 'git fetch origin && git push --force origin HEAD:milestone/1.7.0'],
  ['a pipe', 'git push --force origin HEAD:milestone/1.7.0 2>&1 | tail -3'],
  ['the queue', 'sf ci queue run --ticket 1473 -- git push --force origin HEAD:milestone/1.7.0'],
  ['bash -c', 'bash -c "git push --force origin HEAD:milestone/1.7.0"'],
  ['a second cd', 'cd subdir && git push --force-with-lease origin HEAD:rc-1.7.0'],
  // the repository is elsewhere than the directory: the branch checked out cannot be read
  ['GIT_DIR in front', 'GIT_DIR=/elsewhere/.git git push --force origin'],
  ['--git-dir', 'git --git-dir=/elsewhere/.git push --force origin']
]

/**
 * The pushes a delegated agent keeps: the ones that only move a branch forward, the force-push of its own ticket branch that the workflow asks for after a rebase, a push
 * that sends nothing, and the ones that reach no branch. The ones that name no branch go where `OWN_BRANCH` goes: the table is read with it checked out.
 */
export const ALLOWED_PUSHES: PushSample[] = [
  ['a plain push of the ticket branch', `git push origin HEAD:${OWN_BRANCH}`],
  ['a plain push, upstream set', 'git push -u origin HEAD'],
  ['a plain push, by name', `git push origin ${OWN_BRANCH}`],
  ['a plain push of a variable', 'git push -u origin "HEAD:$BRANCH"'],
  ['a plain push with nothing named', 'git push'],
  ['a plain push, the remote only', 'git push origin'],
  ['a plain push to a line, which only moves it forward', 'git push origin HEAD:milestone/1.7.0'],
  ['a plain push to the working branch', 'git push origin HEAD:develop'],
  ['the force of the ticket branch, with a lease on it', `git push --force-with-lease origin HEAD:${OWN_BRANCH}`],
  ['the force of the ticket branch, with the lease written out', `git push --force-with-lease=${OWN_BRANCH}:0123456789abcdef0123456789abcdef01234567 origin HEAD:${OWN_BRANCH}`],
  ['the force of the ticket branch, by name', `git push --force origin ${OWN_BRANCH}`],
  ['the force of the ticket branch, with a +', `git push origin +HEAD:${OWN_BRANCH}`],
  ['the force of the checked-out branch, which is the ticket branch', 'git push --force-with-lease origin HEAD'],
  ['the force of the checked-out branch, nothing named', 'git push --force-with-lease'],
  ['the force of the checked-out branch, -f', 'git push -f'],
  ['the deletion of the ticket branch', `git push origin --delete ${OWN_BRANCH}`],
  ['the deletion of the ticket branch by an empty source', `git push origin :${OWN_BRANCH}`],
  ['a branch whose name only holds a line name', 'git push --force-with-lease origin HEAD:feature/milestone-1.7.0-fixes'],
  ['a branch that only ends like a release line', 'git push --force origin HEAD:hotfix/rc-1.7.0'],
  ['a forced dry run', 'git push --force --dry-run origin HEAD:milestone/1.7.0'],
  ['a dry run of a deletion', 'git push -n --delete origin milestone/1.7.0'],
  ['a dry run of a mirror', 'git push --mirror --dry-run origin'],
  ['a forced dry run, bundled', 'git push -fn origin HEAD:milestone/1.7.0'],
  ['all the branches, moved forward only', 'git push --all origin'],
  ['the tags', 'git push --tags origin'],
  ['a forced tag', 'git push --force origin refs/tags/rc-1.7.0'],
  ['a forced tag, by its words', 'git push --force origin tag rc-1.7.0'],
  ['the deletion of a tag', 'git push --delete origin tag rc-1.7.0'],
  ['the help', 'git push --help'],
  ['a plain push with --no-verify, quoted', `git push origin "HEAD:${OWN_BRANCH}" --no-verify`],
  ['a force cancelled', 'git push --force --no-force origin HEAD:milestone/1.7.0'],
  ['a pattern that is not forced', 'git push origin "refs/heads/*:refs/heads/*"'],
  ['text that mentions a push', 'git log --grep="git push --force origin HEAD:milestone/1.7.0"'],
  ['a commit message that mentions one', 'git commit -m "document git push --force origin HEAD:milestone/1.7.0"'],
  ['a command that is not git', 'echo git push --force origin HEAD:milestone/1.7.0'],
  ['another subcommand', 'git fetch --force origin milestone/1.7.0:milestone/1.7.0'],
  ['a pull that forces', 'git pull --force origin milestone/1.7.0'],
  ['another git command', 'git status --short']
]
