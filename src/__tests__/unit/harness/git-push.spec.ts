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
      ['--signed=if-asked', ['--signed=if-asked']],
      ['--recurse-submodules=check', ['--recurse-submodules=check']]
    ])('does not leave the value of %s as a refspec', (_option, option) => {
      // a value left as an operand would be read as the remote, and `origin` as one more refspec: the push below rewrites one branch, not two
      expect(summary(['--force', ...option, 'origin', 'HEAD:feature/a'])).toEqual(['feature/a'])
    })

    it('reads --repo as the remote: every operand is then a refspec', () => {
      expect(summary(['--repo', 'origin', '+HEAD:milestone/1.7.0'])).toEqual(['milestone/1.7.0'])
      expect(summary(['--repo=origin', '+HEAD:milestone/1.7.0'])).toEqual(['milestone/1.7.0'])
    })

    it('does not take the next word for the value of --force-with-lease, which has none apart', () => {
      expect(summary(['--force-with-lease', 'origin', 'HEAD:milestone/1.7.0'])).toEqual(['milestone/1.7.0'])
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
})
