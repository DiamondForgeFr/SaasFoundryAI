import { chmodSync, mkdirSync, writeFileSync } from 'fs'
import path from 'path'

import { fetchBranch, originSha, originUrls, pushNewBranch } from '../../../lines/cut'
import { linesRepo, type LinesRepo } from '../../helpers/lines-git-fixture'

// #1437 (FR-LINES-006) — cutting a branch on origin, on a real checkout and a real bare origin: a line is cut at what origin has,
// atomically, and the checkout never gets a branch of it.

describe('cutting a line on origin', () => {
  let fixture: LinesRepo
  const options = () => ({ env: fixture.env })
  const refs = (cwd: string, pattern: string): string => fixture.repo.git(['for-each-ref', '--format=%(refname) %(objectname)', pattern], cwd)

  beforeEach(() => {
    fixture = linesRepo()
  })
  afterEach(() => fixture.cleanup())

  const hook = (name: string, body: string, dir = fixture.repo.originDir): void => {
    const hooks = path.join(dir, 'hooks')
    mkdirSync(hooks, { recursive: true })
    writeFileSync(path.join(hooks, name), `#!/bin/sh\n${body}\n`)
    chmodSync(path.join(hooks, name), 0o755)
  }

  describe('originSha', () => {
    it('is the commit origin has, not the local branch with a commit that was never pushed (AC-1e)', () => {
      const published = fixture.repo.git(['rev-parse', 'origin/develop'])
      fixture.repo.commit('unpushed.txt')

      const result = originSha(fixture.dir, 'develop', options())

      expect(fixture.repo.git(['rev-parse', 'develop'])).not.toBe(published)
      expect(result).toEqual({ ok: true, sha: published })
    })

    it('says so when origin has no such branch, and never falls back to a local one', () => {
      fixture.localOnly('milestone/1.7.0')

      expect(originSha(fixture.dir, 'milestone/1.7.0', options())).toEqual({
        ok: false,
        error: 'origin/milestone/1.7.0 is not a commit this clone knows: fetch origin, or publish the branch first'
      })
    })

    it('reads a base that is a line, with a slash in its name', () => {
      fixture.pushed('milestone/1.7.0')

      expect(originSha(fixture.dir, 'milestone/1.7.0', options())).toEqual({ ok: true, sha: fixture.repo.git(['rev-parse', 'origin/milestone/1.7.0']) })
    })
  })

  describe('pushNewBranch', () => {
    it('creates the branch on origin at the commit, and no branch and no checkout in this clone', () => {
      const sha = fixture.repo.git(['rev-parse', 'origin/develop'])
      const localBefore = refs(fixture.dir, 'refs/heads')
      const head = fixture.repo.git(['symbolic-ref', 'HEAD'])

      const outcome = pushNewBranch(fixture.dir, sha, 'milestone/1.8.0', options())

      expect(outcome).toEqual({ kind: 'created' })
      expect(refs(fixture.repo.originDir, 'refs/heads/milestone')).toBe(`refs/heads/milestone/1.8.0 ${sha}`)
      expect(refs(fixture.dir, 'refs/heads')).toBe(localBefore)
      expect(fixture.repo.git(['symbolic-ref', 'HEAD'])).toBe(head)
      expect(fixture.repo.git(['status', '--porcelain'])).toBe('')
    })

    it('is atomic: a second push finds the branch there, and leaves it where it is', () => {
      const sha = fixture.repo.git(['rev-parse', 'origin/develop'])
      expect(pushNewBranch(fixture.dir, sha, 'milestone/1.8.0', options())).toEqual({ kind: 'created' })
      const later = fixture.repo.commit('later.txt')
      fixture.repo.git(['push', 'origin', 'develop'])

      expect(pushNewBranch(fixture.dir, later, 'milestone/1.8.0', options())).toEqual({ kind: 'exists' })
      expect(refs(fixture.repo.originDir, 'refs/heads/milestone')).toBe(`refs/heads/milestone/1.8.0 ${sha}`)
    })

    it('finds a branch someone else created since it was read: it is already there, and is not moved', () => {
      const sha = fixture.repo.git(['rev-parse', 'origin/develop'])
      const other = fixture.repo.commit('other.txt')
      fixture.repo.git(['push', 'origin', `${other}:refs/heads/stream/skylode`])

      expect(pushNewBranch(fixture.dir, sha, 'stream/skylode', options())).toEqual({ kind: 'exists' })
      expect(refs(fixture.repo.originDir, 'refs/heads/stream')).toBe(`refs/heads/stream/skylode ${other}`)
    })

    it('reports what the remote said when it refuses, without the URL it was talking to or a credential', () => {
      const sha = fixture.repo.git(['rev-parse', 'origin/develop'])
      hook('pre-receive', 'echo "refused: see https://user:s3cret@example.test/rules" >&2\nexit 1')

      const outcome = pushNewBranch(fixture.dir, sha, 'milestone/1.8.0', options())

      expect(outcome.kind).toBe('failed')
      const message = outcome.kind === 'failed' ? outcome.message : ''
      expect(message).toContain('refused: see https://example.test/rules')
      expect(message).not.toContain('s3cret')
      expect(message).not.toContain(fixture.repo.originDir)
      expect(refs(fixture.repo.originDir, 'refs/heads/milestone')).toBe('')
    })

    it('does not run the hooks of the project: the push adds no commit, and a hook that asks or guards names is not its business', () => {
      const sha = fixture.repo.git(['rev-parse', 'origin/develop'])
      hook('pre-push', 'echo "branch guard: refused" >&2\nexit 1', path.join(fixture.dir, '.git'))

      expect(pushNewBranch(fixture.dir, sha, 'milestone/1.8.0', options())).toEqual({ kind: 'created' })
    })

    it('creates a release branch and a stream branch the same way', () => {
      const sha = fixture.repo.git(['rev-parse', 'origin/develop'])

      expect(pushNewBranch(fixture.dir, sha, 'rc-1.6.0', options())).toEqual({ kind: 'created' })
      expect(pushNewBranch(fixture.dir, sha, 'stream/skylode', options())).toEqual({ kind: 'created' })
      expect(refs(fixture.repo.originDir, 'refs/heads/rc-1.6.0')).toBe(`refs/heads/rc-1.6.0 ${sha}`)
    })

    it('says so when origin cannot be reached', () => {
      const sha = fixture.repo.git(['rev-parse', 'origin/develop'])
      fixture.repo.git(['remote', 'set-url', 'origin', path.join(fixture.dir, 'no-such-origin.git')])

      const outcome = pushNewBranch(fixture.dir, sha, 'milestone/1.8.0', options())

      expect(outcome.kind).toBe('failed')
      expect(outcome.kind === 'failed' ? outcome.message : '').not.toBe('')
    })
  })

  describe('fetchBranch', () => {
    it('brings origin/<branch> into this clone, and nothing else', () => {
      const sha = fixture.repo.git(['rev-parse', 'origin/develop'])
      fixture.repo.git(['branch', 'milestone/1.8.0', sha], fixture.repo.originDir)
      fixture.repo.git(['branch', 'milestone/1.9.0', sha], fixture.repo.originDir)

      expect(fetchBranch(fixture.dir, 'milestone/1.8.0', options())).toEqual({ ok: true })

      expect(refs(fixture.dir, 'refs/remotes/origin/milestone')).toBe(`refs/remotes/origin/milestone/1.8.0 ${sha}`)
    })

    it('says so when the branch is not on origin', () => {
      const outcome = fetchBranch(fixture.dir, 'milestone/9.9.9', options())

      expect(outcome.ok).toBe(false)
    })
  })

  describe('originUrls', () => {
    it('gives the URL git uses and the one that was configured, when a rewrite makes them differ', () => {
      fixture.repo.git(['remote', 'set-url', 'origin', 'https://github.com/example/lines.git'])
      fixture.repo.git(['config', `url.${fixture.repo.originDir}.insteadOf`, 'https://github.com/example/lines.git'])

      expect(originUrls(fixture.dir, options())).toEqual([fixture.repo.originDir, 'https://github.com/example/lines.git'])
    })

    it('gives one URL when there is nothing to rewrite, and none without an origin', () => {
      expect(originUrls(fixture.dir, options())).toEqual([fixture.repo.originDir])

      fixture.repo.git(['remote', 'remove', 'origin'])

      expect(originUrls(fixture.dir, options())).toEqual([])
    })
  })
})
