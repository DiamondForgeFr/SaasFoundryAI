import { pushRewrites, type PushContext, type PushRewrite } from '../../../harness/git-push'

// #1473 — what a `git push` rewrites or deletes on the remote, read from its words. The guard hook refuses a delegated agent's push that does so to a line;
// this is the reading, with no file and no process: the branch checked out is asked only when a push names none.

const OWN = 'feature/1473-guard-line-force-push'

interface Reading {
  rewrites: PushRewrite[]
  asked: number
}

const read = (args: string[], context: Partial<PushContext> = {}): Reading => {
  let asked = 0
  const rewrites = pushRewrites(args, {
    config: [],
    currentBranch: () => {
      asked++
      return OWN
    },
    ...context
  })
  return { rewrites, asked }
}

/** What a push rewrites, as one word each: the branch (`~` marks a deletion), `every-branch` or `unresolved`. */
const summary = (args: string[], context: Partial<PushContext> = {}): string[] =>
  read(args, context).rewrites.map((rewrite) => (rewrite.kind === 'branch' ? `${rewrite.deletes ? '~' : ''}${rewrite.branch}` : rewrite.kind))

describe('a push that rewrites a branch it names', () => {
  it.each([
    ['--force', ['--force', 'origin', 'HEAD:milestone/1.7.0']],
    ['-f', ['-f', 'origin', 'HEAD:milestone/1.7.0']],
    ['--force-with-lease', ['--force-with-lease', 'origin', 'HEAD:milestone/1.7.0']],
    ['--force-with-lease with a ref', ['--force-with-lease=milestone/1.7.0', 'origin', 'HEAD:milestone/1.7.0']],
    ['--force-with-lease with a ref and the commit it expects', ['--force-with-lease=milestone/1.7.0:abc1234', 'origin', 'HEAD:milestone/1.7.0']],
    ['--force-with-lease with --force-if-includes', ['--force-with-lease', '--force-if-includes', 'origin', 'HEAD:milestone/1.7.0']],
    ['a + refspec', ['origin', '+HEAD:milestone/1.7.0']],
    ['a + refspec on a full ref', ['origin', '+refs/heads/feature/x:refs/heads/milestone/1.7.0']],
    ['a + refspec with no colon, which names the branch it is', ['origin', '+milestone/1.7.0']],
    ['the destination as a full ref', ['--force', 'origin', 'HEAD:refs/heads/milestone/1.7.0']],
    ['the option after the remote', ['origin', '--force', 'HEAD:milestone/1.7.0']],
    ['the option after the refspec', ['origin', 'HEAD:milestone/1.7.0', '--force']],
    ['the options on both sides of the remote', ['--force', '-u', 'origin', '--no-verify', 'HEAD:milestone/1.7.0']],
    ['--no-verify and --atomic around it', ['--no-verify', '--atomic', '--force', 'origin', 'HEAD:milestone/1.7.0']],
    ['a refspec behind a double dash', ['--force', '--', 'origin', 'HEAD:milestone/1.7.0']],
    ['the whole push behind a double dash', ['--', 'origin', '+HEAD:milestone/1.7.0']]
  ])('reads %s', (_form, args) => {
    expect(summary(args)).toEqual(['milestone/1.7.0'])
  })

  describe('with the short flags bundled', () => {
    it.each([['-fu'], ['-uf'], ['-vf'], ['-fv'], ['-qfu'], ['-u4f']])('reads %s as a force', (flags) => {
      expect(summary([flags, 'origin', 'HEAD:milestone/1.7.0'])).toEqual(['milestone/1.7.0'])
    })

    it.each([['-fn'], ['-nf'], ['-vnf']])('reads %s as a forced dry run, which sends nothing', (flags) => {
      expect(summary([flags, 'origin', 'HEAD:milestone/1.7.0'])).toEqual([])
    })

    it('reads -force as -f and -o rce: git does', () => {
      expect(summary(['-force', 'origin', 'HEAD:milestone/1.7.0'])).toEqual(['milestone/1.7.0'])
    })
  })

  describe('with a long option abbreviated, as git accepts it', () => {
    it.each([['--force-w'], ['--force-with'], ['--force-with-l'], ['--force-with-lea=milestone/1.7.0']])('reads %s as --force-with-lease', (option) => {
      expect(summary([option, 'origin', 'HEAD:milestone/1.7.0'])).toEqual(['milestone/1.7.0'])
    })

    it.each([['--mirr'], ['--mir'], ['--m']])('reads %s as --mirror', (option) => {
      expect(summary([option, 'origin'])).toEqual(['every-branch'])
    })

    it.each([['--de'], ['--del'], ['--dele'], ['--delet']])('reads %s as --delete', (option) => {
      expect(summary([option, 'origin', 'milestone/1.7.0'])).toEqual(['~milestone/1.7.0'])
    })

    it('does not guess an ambiguous abbreviation, which git refuses: --forc, --d and --f name several options', () => {
      for (const option of ['--forc', '--d', '--f', '--for']) expect(summary([option, 'origin', 'HEAD:milestone/1.7.0'])).toEqual([])
    })
  })

  describe('with an option that takes a value', () => {
    it.each([
      ['-o x', ['-o', 'x']],
      ['-ox', ['-ox']],
      ['--push-option x', ['--push-option', 'x']],
      ['--push-option=x', ['--push-option=x']],
      ['--receive-pack x', ['--receive-pack', 'x']],
      ['--exec x', ['--exec', 'x']],
      ['--repo x', ['--repo', 'x']],
      ['--signed=if-asked', ['--signed=if-asked']],
      ['--recurse-submodules=check', ['--recurse-submodules=check']],
      // git takes the next word for the value of --recurse-submodules: `--recurse-submodules no origin` has `origin` for the remote (git 2.50)
      ['--recurse-submodules no', ['--recurse-submodules', 'no']],
      ['--recurse-submodules check', ['--recurse-submodules', 'check']],
      ['--recurse-submodules on-demand', ['--recurse-submodules', 'on-demand']],
      ['--recurse-submodules only', ['--recurse-submodules', 'only']],
      ['--recurse-submodules abbreviated', ['--recurse', 'no']],
      ['--recurse-submodules abbreviated to the end', ['--recurse-s', 'no']]
    ])('does not leave the value of %s as a refspec', (_option, option) => {
      // a value left as an operand would be read as the remote, and `origin` as one more refspec: the push below rewrites one branch, not two
      expect(summary(['--force', ...option, 'origin', 'HEAD:feature/a'])).toEqual(['feature/a'])
    })

    it('reads the push that names no refspec, after --recurse-submodules and its value, as the one that goes where the checked-out branch goes', () => {
      for (const value of ['no', 'check', 'on-demand', 'only']) expect({ value, summary: summary(['--force', '--recurse-submodules', value, 'origin']) }).toEqual({ value, summary: [OWN] })
    })

    it('does not take the next word for the value of an option that has none apart', () => {
      // `--force-with-lease`, `--signed` and `--force-if-includes` take a value after an `=` only: git reads `--signed no` with `no` for the remote
      expect(summary(['--force-with-lease', 'origin', 'HEAD:milestone/1.7.0'])).toEqual(['milestone/1.7.0'])
      expect(summary(['--force', '--signed', 'origin', 'HEAD:feature/a'])).toEqual(['feature/a'])
      expect(summary(['--force', '--signed', 'no', 'origin'])).toEqual(['origin'])
      expect(summary(['--force', '--force-if-includes', 'origin', 'HEAD:feature/a'])).toEqual(['feature/a'])
    })

    it.each([['--no-exec'], ['--no-receive-pack'], ['--no-repo'], ['--no-push-option'], ['--no-recurse-submodules'], ['--no-recurse']])('takes no value for %s, which resets the option', (option) => {
      // `--no-<option>` clears what the option set: git reads no word after it, and `origin` stays the remote
      expect({ option, summary: summary(['--force', option, 'origin', 'HEAD:milestone/1.7.0']) }).toEqual({ option, summary: ['milestone/1.7.0'] })
      expect({ option, summary: summary(['--force', option, 'origin']) }).toEqual({ option, summary: [OWN] })
    })

    it('reads the first operand as the remote, whatever --repo says: git does, and --repo only serves a push that names none', () => {
      expect(summary(['--repo', 'origin', '+HEAD:milestone/1.7.0'])).toEqual([])
      expect(summary(['--repo=origin', '+HEAD:milestone/1.7.0'])).toEqual([])
      expect(summary(['--repo', 'origin', 'upstream', '+HEAD:milestone/1.7.0'])).toEqual(['milestone/1.7.0'])
      expect(summary(['--force', '--repo=origin'])).toEqual([OWN])
    })
  })

  it('reads every refspec a push names, in order', () => {
    expect(summary(['--force', 'origin', `HEAD:${OWN}`, 'HEAD:milestone/1.7.0', '+HEAD:rc-1.7.0'])).toEqual([OWN, 'milestone/1.7.0', 'rc-1.7.0'])
  })

  it('forces only the refspec that carries a +, when no flag forces', () => {
    expect(summary(['origin', 'HEAD:milestone/1.7.0', `+HEAD:${OWN}`])).toEqual([OWN])
  })

  it('names the form it found, to quote it', () => {
    const forms = (args: string[]): string[] => read(args).rewrites.map((rewrite) => rewrite.form)
    expect(forms(['--force', 'origin', 'HEAD:x'])).toEqual(['a forced push (`--force`)'])
    expect(forms(['-fu', 'origin', 'HEAD:x'])).toEqual(['a forced push (`-f`)'])
    expect(forms(['--force-with-lease=x:abc', 'origin', 'HEAD:x'])).toEqual(['a forced push (`--force-with-lease`)'])
    expect(forms(['origin', '+HEAD:x'])).toEqual(['a `+` refspec'])
    expect(forms(['--delete', 'origin', 'x'])).toEqual(['a deletion (`--delete`)'])
    expect(forms(['origin', ':x'])).toEqual(['a deletion (an empty source, `:<branch>`)'])
    expect(forms(['--mirror', 'origin'])).toEqual(['`--mirror`'])
  })
})

describe('a push that deletes a branch', () => {
  it.each([
    ['--delete', ['--delete', 'origin', 'milestone/1.7.0']],
    ['-d', ['-d', 'origin', 'milestone/1.7.0']],
    ['--delete after the remote', ['origin', '--delete', 'milestone/1.7.0']],
    ['--delete after the branch', ['origin', 'milestone/1.7.0', '--delete']],
    ['an empty source', ['origin', ':milestone/1.7.0']],
    ['an empty source on a full ref', ['origin', ':refs/heads/milestone/1.7.0']],
    ['--delete on a full ref', ['--delete', 'origin', 'refs/heads/milestone/1.7.0']],
    ['-d bundled with other flags', ['-qd', 'origin', 'milestone/1.7.0']],
    ['an empty source with a +', ['origin', '+:milestone/1.7.0']]
  ])('reads %s', (_form, args) => {
    expect(summary(args)).toEqual(['~milestone/1.7.0'])
  })

  it('reads every branch it deletes', () => {
    expect(summary(['--delete', 'origin', 'feature/a', 'stream/skylode'])).toEqual(['~feature/a', '~stream/skylode'])
  })

  it('has nothing to delete with --delete alone, which git refuses', () => {
    expect(summary(['--delete', 'origin'])).toEqual([])
  })
})

describe('a push that rewrites what it does not name', () => {
  it.each([
    ['--mirror', ['--mirror', 'origin']],
    ['--mirror with a refspec', ['--mirror', 'origin', 'HEAD:feature/a']],
    ['--all --force', ['--all', '--force', 'origin']],
    ['--all with a lease', ['--all', '--force-with-lease', 'origin']],
    ['--all with -f bundled', ['-fu', '--all', 'origin']],
    ['--branches --force', ['--branches', '--force', 'origin']],
    ['--all --delete', ['--all', '--delete', 'origin']],
    ['--prune with --all', ['--prune', '--all', 'origin']],
    ['--prune with a pattern', ['--prune', 'origin', 'refs/heads/*:refs/heads/*']],
    ['--prune with the matching refspec', ['--prune', 'origin', ':']],
    ['the matching refspec, forced', ['--force', 'origin', ':']],
    ['the matching refspec with a +', ['origin', '+:']]
  ])('reads %s as every branch', (_form, args) => {
    expect(summary(args)).toContain('every-branch')
  })

  it.each([
    ['a pattern destination, forced', ['--force', 'origin', 'refs/heads/*:refs/heads/*']],
    ['a pattern destination with a +', ['origin', '+refs/heads/*:refs/heads/*']],
    ['a pattern that names part of the namespace', ['--force', 'origin', 'refs/heads/feature/*:refs/heads/feature/*']],
    ['a pattern with a deletion', ['--delete', 'origin', 'refs/heads/*']]
  ])('reads %s as a destination it cannot name', (_form, args) => {
    expect(summary(args)).toEqual(['unresolved'])
  })

  it('says why, to quote it', () => {
    const [rewrite] = read(['--force', 'origin', 'refs/heads/*:refs/heads/*']).rewrites
    expect(rewrite).toMatchObject({ kind: 'unresolved', why: expect.stringContaining('is a pattern') })
  })

  // an expansion is a branch the shell names and the guard does not evaluate: a forced or deleting push at it cannot be told from one at a line
  it.each([
    ['a variable in the destination, forced', ['--force', 'origin', 'HEAD:$BRANCH']],
    ['a braced variable', ['--force', 'origin', 'HEAD:${BRANCH}']],
    ['a variable as the whole refspec', ['--force', 'origin', '$BRANCH']],
    ['a substitution', ['--force', 'origin', '$(git branch --show-current)']],
    ['a backtick substitution', ['--force', 'origin', 'HEAD:`git branch --show-current`']],
    ['a + refspec', ['origin', '+HEAD:$BRANCH']],
    ['a deletion', ['--delete', 'origin', '$BRANCH']],
    ['an empty source', ['origin', ':$BRANCH']]
  ])('reads %s as a destination it cannot name', (_form, args) => {
    expect(summary(args)).toEqual(['unresolved'])
    expect(read(args).rewrites[0]).toMatchObject({ kind: 'unresolved', why: expect.stringContaining('holds an expansion') })
  })

  it('leaves a push that does not force or delete alone, whatever its refspec holds', () => {
    for (const args of [
      ['origin', 'HEAD:$BRANCH'],
      ['origin', '$(git branch --show-current)'],
      ['-u', 'origin', '$BRANCH']
    ])
      expect({ args, summary: summary(args) }).toEqual({ args, summary: [] })
  })
})

describe('a push that only moves a branch forward, or sends nothing', () => {
  it.each([
    ['a branch', ['origin', 'HEAD:milestone/1.7.0']],
    ['a branch by name', ['origin', 'milestone/1.7.0']],
    ['the current branch', ['origin', 'HEAD']],
    ['the current branch with the upstream set', ['-u', 'origin', 'HEAD']],
    ['no refspec', ['origin']],
    ['nothing at all', []],
    ['several branches, atomically', ['--atomic', 'origin', 'a', 'b']],
    ['all branches', ['--all', 'origin']],
    ['tags', ['--tags', 'origin']],
    ['tags that are followed', ['--follow-tags', 'origin']],
    ['a pattern, not forced', ['origin', 'refs/heads/*:refs/heads/*']],
    ['the matching refspec, not forced', ['origin', ':']],
    ['--no-verify', ['--no-verify', 'origin', 'HEAD:feature/a']],
    ['--porcelain and --progress', ['--porcelain', '--progress', 'origin', 'HEAD:feature/a']],
    ['--set-upstream', ['--set-upstream', 'origin', 'HEAD:feature/a']],
    ['a lease cancelled', ['--force-with-lease', '--no-force-with-lease', 'origin', 'HEAD:milestone/1.7.0']],
    ['a force cancelled', ['--force', '--no-force', 'origin', 'HEAD:milestone/1.7.0']],
    ['--force-if-includes alone, which forces nothing', ['--force-if-includes', 'origin', 'HEAD:milestone/1.7.0']],
    ['--prune with a plain refspec, which has nothing to prune', ['--prune', 'origin', 'HEAD:feature/a']],
    ['--delete with nothing named after it', ['--delete', 'origin']]
  ])('reads %s as no rewrite', (_form, args) => {
    expect(summary(args)).toEqual([])
  })

  describe('a dry run', () => {
    it.each([
      ['--dry-run', ['--force', '--dry-run', 'origin', 'HEAD:milestone/1.7.0']],
      ['-n', ['-f', '-n', 'origin', 'HEAD:milestone/1.7.0']],
      ['--dry-run before the force', ['--dry-run', '--delete', 'origin', 'milestone/1.7.0']],
      ['--dry-run after the refspec', ['--force', 'origin', 'HEAD:milestone/1.7.0', '--dry-run']],
      ['--mirror', ['--mirror', '--dry-run', 'origin']],
      ['--dry-run abbreviated', ['--force', '--dry', 'origin', 'HEAD:milestone/1.7.0']]
    ])('reads %s as a push that sends nothing', (_form, args) => {
      expect(summary(args)).toEqual([])
    })

    it('reads --dry-run with a value as no dry run: it takes none, and the reading does not rely on git refusing it', () => {
      expect(summary(['--force', '--dry-run=false', 'origin', 'HEAD:milestone/1.7.0'])).toEqual(['milestone/1.7.0'])
    })

    it('reads a dry run that is cancelled as a push again', () => {
      expect(summary(['--force', '--dry-run', '--no-dry-run', 'origin', 'HEAD:milestone/1.7.0'])).toEqual(['milestone/1.7.0'])
    })

    it('reads --dry-run after a double dash as a refspec, not an option', () => {
      expect(summary(['--force', 'origin', '--', '--dry-run'])).toEqual(['--dry-run'])
    })
  })

  describe('a tag, which is no branch', () => {
    it.each([
      ['the words tag and its name', ['--force', 'origin', 'tag', 'rc-1.7.0']],
      ['a full tag ref', ['--force', 'origin', 'HEAD:refs/tags/rc-1.7.0']],
      ['a full tag ref with a +', ['origin', '+refs/tags/v1:refs/tags/v1']],
      ['a deleted tag, by its words', ['--delete', 'origin', 'tag', 'rc-1.7.0']],
      ['a deleted tag, by its ref', ['origin', ':refs/tags/rc-1.7.0']],
      ['a note', ['--force', 'origin', 'refs/notes/commits:refs/notes/commits']],
      ['--tags with --force and no refspec', ['--force', '--tags', 'origin']]
    ])('reads %s as no branch', (_form, args) => {
      expect(summary(args)).toEqual([])
    })
  })
})

describe('a forced push that names no refspec', () => {
  it.each([
    ['--force and the remote', ['--force', 'origin']],
    ['--force alone', ['--force']],
    ['-f alone', ['-f']],
    ['--force-with-lease alone', ['--force-with-lease']],
    ['--force-with-lease and the remote', ['--force-with-lease', 'origin']],
    ['the remote and --force-with-lease with a ref', ['origin', '--force-with-lease=feature/a:abc']],
    ['HEAD', ['--force', 'origin', 'HEAD']],
    ['@', ['--force', 'origin', '@']],
    ['+HEAD', ['origin', '+HEAD']]
  ])('goes where the branch checked out goes: %s', (_form, args) => {
    expect(summary(args)).toEqual([OWN])
  })

  it('does not ask which branch is checked out when the push names a branch, or does not force', () => {
    for (const args of [['--force', 'origin', 'HEAD:milestone/1.7.0'], ['origin'], ['-u', 'origin', 'HEAD'], ['--force', '--tags', 'origin'], ['--delete', 'origin', 'x']]) {
      expect({ args, asked: read(args).asked }).toEqual({ args, asked: 0 })
    }
  })

  it('cannot name the destination when the checked-out branch cannot be read', () => {
    for (const args of [['--force', 'origin'], ['--force'], ['--force', 'origin', 'HEAD'], ['origin', '+HEAD']]) {
      expect({ args, summary: summary(args, { currentBranch: () => undefined }) }).toEqual({ args, summary: ['unresolved'] })
    }
    const [rewrite] = read(['--force', 'origin'], { currentBranch: () => undefined }).rewrites
    expect(rewrite).toMatchObject({ kind: 'unresolved', why: expect.stringContaining('detached HEAD') })
  })

  it('reads a destination called HEAD, after a colon, as the branch of that name, and not as the one checked out', () => {
    expect(summary(['--force', 'origin', 'feature/a:HEAD'])).toEqual(['HEAD'])
  })
})

describe('what git is configured to push', () => {
  it('takes the refspec of remote.<name>.push as the refspec of a push that names none', () => {
    expect(summary(['origin'], { config: ['remote.origin.push=+HEAD:milestone/1.7.0'] })).toEqual(['milestone/1.7.0'])
    expect(summary(['--force', 'origin'], { config: ['remote.origin.push=HEAD:milestone/1.7.0'] })).toEqual(['milestone/1.7.0'])
    expect(summary(['origin'], { config: ['Remote.Origin.Push=+refs/heads/*:refs/heads/*'] })).toEqual(['unresolved'])
  })

  it('does not use it when the push names a refspec', () => {
    expect(summary(['--force', 'origin', `HEAD:${OWN}`], { config: ['remote.origin.push=HEAD:milestone/1.7.0'] })).toEqual([OWN])
  })

  it('cannot name the destination of a forced push when push.default sends more than the current branch', () => {
    for (const mode of ['matching', 'upstream', 'tracking', 'MATCHING']) {
      expect({ mode, summary: summary(['--force', 'origin'], { config: [`push.default=${mode}`] }) }).toEqual({ mode, summary: ['unresolved'] })
    }
    expect(summary(['origin'], { config: ['push.default=matching'] })).toEqual([])
  })

  it('goes on to the current branch for the other values, and for any other configuration', () => {
    for (const config of [['push.default=current'], ['push.default=simple'], ['user.name=a'], ['core.sshCommand=ssh -i x'], ['remote.origin.url=x']]) {
      expect({ config, summary: summary(['--force', 'origin'], { config }) }).toEqual({ config, summary: [OWN] })
    }
  })

  // `--config-env=<name>=<variable>` gives git a value from the environment, which is no word of the line: the name is known, and what it holds is not
  describe('read from the environment', () => {
    const from = (...environmentConfig: string[]): Partial<PushContext> => ({ environmentConfig })

    it('cannot name the refspec of a push that names none, whatever it forces', () => {
      for (const args of [['--force', 'origin'], ['origin'], ['--force-with-lease'], []]) {
        expect({ args, summary: summary(args, from('remote.origin.push')) }).toEqual({ args, summary: ['unresolved'] })
      }
      expect(read(['origin'], from('Remote.Fork.Push')).rewrites[0]).toMatchObject({ kind: 'unresolved', why: expect.stringContaining('environment') })
    })

    it('cannot name where a forced push goes when push.default is read from it, and leaves a push that does not force', () => {
      expect(summary(['--force', 'origin'], from('push.default'))).toEqual(['unresolved'])
      expect(summary(['origin'], from('push.default'))).toEqual([])
    })

    it('has nothing to say when the push names a refspec, or when the name has to do with no refspec', () => {
      expect(summary(['--force', 'origin', `HEAD:${OWN}`], from('remote.origin.push', 'push.default'))).toEqual([OWN])
      for (const name of ['user.name', 'core.sshCommand', 'remote.origin.url', 'push.followTags'])
        expect({ name, summary: summary(['--force', 'origin'], from(name)) }).toEqual({ name, summary: [OWN] })
    })
  })
})

// A destination is resolved by git against the refs of the remote (`refs/heads/<name>` is `<name>`, `heads/<name>`, `refs/heads/<name>`): measured on a local bare
// repository with git 2.50, `HEAD:heads/develop` and `HEAD:heads/milestone/1.6.0` rewrote `refs/heads/develop` and `refs/heads/milestone/1.6.0`.
describe('a destination git resolves against the refs of the remote', () => {
  it.each([
    ['the short name', 'HEAD:milestone/1.7.0'],
    ['the full ref', 'HEAD:refs/heads/milestone/1.7.0'],
    ['heads/ and the name', 'HEAD:heads/milestone/1.7.0'],
    ['heads/ and the name, with a +', '+HEAD:heads/milestone/1.7.0'],
    ['a source of the same form', 'heads/feature/a:heads/milestone/1.7.0'],
    ['heads/ and the name, no colon', 'heads/milestone/1.7.0'],
    ['the full ref, no colon', 'refs/heads/milestone/1.7.0'],
    ['heads/ and the name, no colon, with a +', '+heads/milestone/1.7.0']
  ])('reads %s as the branch', (_form, refspec) => {
    expect(summary(['--force', 'origin', refspec])).toEqual(['milestone/1.7.0'])
  })

  it.each([
    ['an empty source and heads/', ['origin', ':heads/milestone/1.7.0']],
    ['--delete and heads/', ['--delete', 'origin', 'heads/milestone/1.7.0']],
    ['-d and heads/', ['-d', 'origin', 'heads/milestone/1.7.0']],
    ['an empty source with a +, and heads/', ['origin', '+:heads/milestone/1.7.0']]
  ])('reads %s as the deletion of the branch', (_form, args) => {
    expect(summary(args)).toEqual(['~milestone/1.7.0'])
  })

  it('removes one heads/ and no more: refs/heads/heads/x is the branch heads/x, which git keeps apart from x', () => {
    expect(summary(['--force', 'origin', 'HEAD:refs/heads/heads/milestone/1.7.0'])).toEqual(['heads/milestone/1.7.0'])
    expect(summary(['--force', 'origin', 'HEAD:heads/heads/milestone/1.7.0'])).toEqual(['heads/milestone/1.7.0'])
  })

  it.each([['HEAD:refs/tags/rc-1.7.0'], ['HEAD:refs/remotes/origin/develop'], ['HEAD:refs/notes/commits'], ['HEAD:refs/for/develop']])('reads %s as no branch', (refspec) => {
    expect(summary(['--force', 'origin', refspec])).toEqual([])
  })

  it('leaves the other short names as the branch of that name, which git creates when the remote has none: tags/x and remotes/x are not a line', () => {
    expect(summary(['--force', 'origin', 'HEAD:tags/milestone/1.7.0'])).toEqual(['tags/milestone/1.7.0'])
    expect(summary(['--force', 'origin', 'HEAD:remotes/milestone/1.7.0'])).toEqual(['remotes/milestone/1.7.0'])
  })
})

// The shell expands a brace or a glob before git reads the words, so what the guard sees is not what git is given. A word that holds one cannot be read: the
// push is unresolved when it forces or deletes, and also when the word could be an option (it starts like one), since the expansion can hold the force itself.
describe('a word the shell expands', () => {
  const why = (args: string[], context: Partial<PushContext> = {}): string => {
    const [rewrite] = read(args, context).rewrites
    return rewrite?.kind === 'unresolved' ? rewrite.why : ''
  }

  describe('in a push that forces or deletes', () => {
    it.each([
      ['a brace expansion in the destination', ['--force', 'origin', 'HEAD:{develop,feature/1473-x}']],
      ['a brace expansion with the line second', ['--force', 'origin', `HEAD:{${OWN},develop}`]],
      ['a brace expansion inside a name', ['--force', 'origin', 'HEAD:milestone/1.{6,7}.0']],
      ['a brace range', ['--delete', 'origin', 'milestone/{1..3}.0.0']],
      ['a brace range with a step', ['--force', 'origin', 'HEAD:milestone/1.{0..9..2}.0']],
      ['nested braces', ['--force', 'origin', 'HEAD:{a,{develop,c}}']],
      ['a brace expansion with a +', ['origin', '+HEAD:{develop,x}']],
      ['a brace expansion with an empty source', ['origin', ':{develop,x}']],
      ['a brace expansion for the remote, which adds a refspec', ['--force', '{origin,upstream}', `HEAD:${OWN}`]],
      ['a brace expansion for the source', ['--force', 'origin', '{HEAD,main}:feature/a']],
      ['a brace pair of empty alternatives', ['--force', 'origin', `HEAD:${OWN}{,}`]],
      ['a glob in the destination', ['--force', 'origin', 'HEAD:develo?']],
      ['a glob class in the destination', ['--force', 'origin', 'HEAD:[d]evelop']],
      ['a glob in a deletion', ['--delete', 'origin', 'milestone/1.7.?']]
    ])('cannot name where it goes: %s', (_form, args) => {
      expect(summary(args)[0]).toBe('unresolved')
    })

    it('says what the shell does with it, to quote it', () => {
      expect(why(['--force', 'origin', 'HEAD:{develop,x}'])).toContain('brace expansion')
      expect(why(['--force', 'origin', 'HEAD:{develop,x}'])).toContain('HEAD:{develop,x}')
      expect(why(['--force', 'origin', 'HEAD:develo?'])).toContain('pattern')
    })
  })

  describe('where an option can be', () => {
    it.each([
      ['a brace expansion that holds the force', ['{--force,--atomic}', 'origin', 'HEAD:feature/a']],
      ['a brace expansion that holds a short flag', ['{-f,-u}', 'origin', 'HEAD:feature/a']],
      ['a brace expansion that completes an option', ['origin', 'HEAD:feature/a', '--forc{e,}']],
      ['a brace expansion that holds a force, behind a dash', ['-{f,u}', 'origin', 'HEAD:feature/a']],
      ['a glob that could be an option', ['--for*', 'origin', 'HEAD:feature/a']],
      ['a glob that begins with a class', ['[-]-force', 'origin', 'HEAD:feature/a']]
    ])('cannot be read, though nothing forces yet: %s', (_form, args) => {
      expect(summary(args)[0]).toBe('unresolved')
      expect(why(args)).toContain('could be an option')
    })

    it('is the only thing it reads, when no flag is left to force', () => {
      expect(summary(['{--force,--atomic}', 'origin', 'HEAD:feature/a'])).toEqual(['unresolved'])
    })

    it('does not reach a word that cannot be an option', () => {
      // a brace in the middle of a refspec of a push that only moves a branch forward: it adds branches to push, and no flag
      for (const args of [
        ['origin', 'HEAD:feature/{a,b}'],
        ['origin', 'feature/{a,b}'],
        ['--atomic', 'origin', 'x{1..3}']
      ])
        expect({ args, summary: summary(args) }).toEqual({ args, summary: [] })
    })

    it('does not reach what a dry run sends: nothing', () => {
      expect(summary(['--dry-run', '--force', 'origin', 'HEAD:{develop,x}'])).toEqual([])
      expect(summary(['-n', '{-f,-u}', 'origin', 'HEAD:feature/a'])).toEqual([])
    })
  })

  describe('that is no expansion', () => {
    it.each([
      ['a reflog selector', 'HEAD@{1}:feature/a', 'feature/a'],
      ['an upstream selector', '@{u}:feature/a', 'feature/a'],
      ['an upstream selector with a long name', '@{upstream}:feature/a', 'feature/a'],
      ['a date selector', 'HEAD@{2.days.ago}:feature/a', 'feature/a'],
      ['an unbalanced brace', 'HEAD:feature/{a,b', 'feature/{a,b'],
      ['a lone closing brace', 'HEAD:feature/a,b}', 'feature/a,b}'],
      ['a brace pair with no comma and no range', 'HEAD:feature/{a}', 'feature/{a}'],
      ['the empty pair, which xargs replaces and the shell leaves', 'HEAD:feature/{}', 'feature/{}'],
      ['a comma that is no brace', 'HEAD:feature/a,b', 'feature/a,b']
    ])('is read as the name it is: %s', (_form, refspec, branch) => {
      expect(summary(['--force', 'origin', refspec])).toEqual([branch])
    })
  })
})

// `xargs` adds the words it reads to the push it runs, and the guard reads the words the line writes: a push that xargs completes can be any push.
describe('a push that a wrapper completes', () => {
  it.each([
    ['a forced push', ['--force', 'origin']],
    ['a forced push that names a branch', ['--force', 'origin', `HEAD:${OWN}`]],
    ['a deletion', ['--delete', 'origin']],
    ['a push that forces nothing, whose words could hold the force', ['origin']],
    ['a push with nothing named', []],
    ['a dry run, which the words it adds could cancel', ['--dry-run', 'origin']]
  ])('cannot be read, whatever the words say: %s', (_form, args) => {
    expect(summary(args, { appended: 'xargs' })).toEqual(['unresolved'])
  })

  it('names the wrapper and what it does, to quote it', () => {
    const [rewrite] = read(['--force', 'origin'], { appended: 'xargs' }).rewrites
    expect(rewrite).toMatchObject({ kind: 'unresolved', form: expect.stringContaining('xargs'), why: expect.stringContaining('xargs adds') })
  })

  it('is no reading at all when nothing completes it', () => {
    expect(summary(['--force', 'origin'], { appended: undefined })).toEqual([OWN])
  })
})

// A line cut at a backtick: the words after it are what a command prints, and the guard reads the command that comes before it.
describe('a push the line cut at a backtick expansion', () => {
  const cut: Partial<PushContext> = { cut: true }

  it.each([
    ['a forced push', ['--force', 'origin', 'HEAD:']],
    ['a forced push with nothing after the remote', ['--force', 'origin']],
    ['a forced push that names the ticket branch, whose words go on', ['--force', 'origin', `HEAD:${OWN}`]],
    ['a lease', ['--force-with-lease', 'origin']],
    ['a deletion', ['--delete', 'origin']],
    ['a + refspec', ['origin', '+']],
    ['an empty source', ['origin', ':']],
    ['the mirror', ['--mirror', 'origin']]
  ])('cannot be read, when it forces or deletes: %s', (_form, args) => {
    expect(summary(args, cut)).toContain('unresolved')
  })

  it('says what cut it, to quote it', () => {
    const rewrites = read(['--force', 'origin', 'HEAD:'], cut).rewrites
    expect(rewrites).toContainEqual(expect.objectContaining({ kind: 'unresolved', why: expect.stringContaining('backtick') }))
  })

  it.each([
    ['a push that only moves a branch forward', ['origin', 'HEAD:']],
    ['a push with nothing named', ['origin']],
    ['a dry run', ['--force', '--dry-run', 'origin', 'HEAD:']],
    ['a tag', ['--tags', 'origin']]
  ])('leaves it alone when it does not force or delete: %s', (_form, args) => {
    expect(summary(args, cut)).not.toContain('unresolved')
  })
})
