import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { LINES_REMOTE, captureFromBranch, readBranches, type BranchesRead } from '../../../lines/branches'
import { initPushedRepo, sandboxGitEnv, type PushedRepo } from '../../helpers/pushed-git-sandbox'

// #1433 (FR-LINES-002) — the lines are branches: the resolver reads the local ones and the ones of origin, and reaches the
// network only when it is asked to (`--fetch`).

const env = sandboxGitEnv()

let dir: string
let repo: PushedRepo

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'sf-lines-branches-'))
  repo = initPushedRepo(dir, 'feature/42-add-stuff')
})

afterEach(() => {
  repo.cleanup()
  rmSync(dir, { recursive: true, force: true })
})

const read = (options: { fetch?: boolean } = {}): BranchesRead => {
  const result = readBranches(dir, { ...options, env })
  if (!result.ok) throw new Error(result.error)
  return result.read
}
const whereOf = (found: BranchesRead): Record<string, string[]> => Object.fromEntries(found.refs.map((ref) => [ref.name, ref.where]))

describe('readBranches', () => {
  it('reads the local branches and the ones of origin, each with where it is', () => {
    repo.git(['branch', 'only-here'])
    repo.git(['branch', 'only-there'])
    repo.git(['push', 'origin', 'only-there'])
    repo.git(['branch', '-D', 'only-there'])

    const found = read()

    expect(found.remote).toBe('origin')
    expect(whereOf(found)).toEqual({
      develop: ['local', 'origin'],
      'feature/42-add-stuff': ['local', 'origin'],
      'only-here': ['local'],
      'only-there': ['origin']
    })
  })

  it('keeps a branch name with slashes whole, and lists the branches sorted by name', () => {
    repo.git(['branch', 'milestone/1.7.0'])
    repo.git(['branch', 'milestone/1.8.0'])
    repo.git(['branch', 'rc-1.6.0'])

    expect(read().refs.map((ref) => ref.name)).toEqual(['develop', 'feature/42-add-stuff', 'milestone/1.7.0', 'milestone/1.8.0', 'rc-1.6.0'])
  })

  it('leaves out origin/HEAD, which is a pointer and no branch', () => {
    repo.git(['remote', 'set-head', 'origin', 'develop'])
    expect(repo.git(['for-each-ref', '--format=%(refname)', 'refs/remotes/origin/HEAD'])).toBe('refs/remotes/origin/HEAD')

    expect(read().refs.map((ref) => ref.name)).not.toContain('HEAD')
  })

  it('does not fetch: a branch pushed by someone else is not there until --fetch asks for it', () => {
    repo.git(['branch', 'rc-1.6.0', 'develop'], repo.originDir)

    expect(whereOf(read())).not.toHaveProperty(['rc-1.6.0'])
    expect(whereOf(read({ fetch: true }))).toHaveProperty(['rc-1.6.0'], ['origin'])
    // and it stays, once fetched, for a read that does not fetch
    expect(whereOf(read())).toHaveProperty(['rc-1.6.0'], ['origin'])
  })

  it('prunes on --fetch: a branch deleted on origin leaves the lines', () => {
    repo.git(['branch', 'milestone/1.7.0'])
    repo.git(['push', 'origin', 'milestone/1.7.0'])
    repo.git(['branch', '-D', 'milestone/1.7.0'])
    expect(whereOf(read())).toHaveProperty(['milestone/1.7.0'], ['origin'])
    repo.git(['branch', '-D', 'milestone/1.7.0'], repo.originDir)

    expect(whereOf(read())).toHaveProperty(['milestone/1.7.0'], ['origin'])
    expect(whereOf(read({ fetch: true }))).not.toHaveProperty(['milestone/1.7.0'])
  })

  it('says a fetch failed and still reads what the clone has', () => {
    repo.git(['remote', 'set-url', 'origin', path.join(dir, 'no-such-repository.git')])

    const found = read({ fetch: true })

    expect(found.fetchError).toEqual(expect.stringContaining('no-such-repository.git'))
    expect(whereOf(found)).toHaveProperty(['develop'], ['local', 'origin'])
  })

  it('reads the local branches only, and says there is no origin, when the repository has none', () => {
    repo.git(['remote', 'remove', 'origin'])
    repo.git(['branch', 'rc-1.6.0'])

    const found = read({ fetch: true })

    expect(found.remote).toBeNull()
    expect(found.fetchError).toBeUndefined()
    expect(whereOf(found)).toEqual({ develop: ['local'], 'feature/42-add-stuff': ['local'], 'rc-1.6.0': ['local'] })
  })

  it('reads a repository whose remote is not called origin as having no remote', () => {
    repo.git(['remote', 'rename', 'origin', 'upstream'])

    const found = read()

    expect(found.remote).toBeNull()
    expect(Object.values(whereOf(found)).every((where) => where.length === 1 && where[0] === 'local')).toBe(true)
  })

  it('refuses a directory that is no git working tree', () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'sf-lines-no-git-'))
    try {
      const result = readBranches(elsewhere, { env })
      expect(result).toEqual({ ok: false, error: expect.stringContaining('is not inside a git working tree') })
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  it('reads a repository that has no branch yet as having no line', () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'sf-lines-empty-'))
    try {
      repo.git(['init', '-b', 'develop'], empty)
      expect(readBranches(empty, { env })).toEqual({ ok: true, read: { remote: null, refs: [] } })
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })

  it('names origin as the remote it reads', () => {
    expect(LINES_REMOTE).toBe('origin')
  })
})

describe('captureFromBranch', () => {
  it.each([
    ['rc-{version}', '{version}', 'rc-1.6.0', '1.6.0'],
    ['rc-{version}', '{version}', 'rc-v1.6.0', 'v1.6.0'],
    ['rc-{version}', '{version}', 'rc-feature', 'feature'],
    ['milestone/{version}', '{version}', 'milestone/1.7.0', '1.7.0'],
    ['milestone/{version}', '{version}', 'milestone/next', 'next'],
    ['{version}', '{version}', '1.7.0', '1.7.0'],
    ['release/{version}-line', '{version}', 'release/1.7.0-line', '1.7.0'],
    ['stream/{name}', '{name}', 'stream/skylode-2', 'skylode-2'],
    ['stream/{name}', '{name}', 'stream/a/b', 'a/b']
  ] as const)('reads %s on %s as %s', (pattern, placeholder, branch, expected) => {
    expect(captureFromBranch(pattern, placeholder, branch)).toBe(expected)
  })

  it.each([
    ['rc-{version}', 'arc-1.6.0'],
    ['rc-{version}', 'rc-'],
    ['rc-{version}', 'develop'],
    ['milestone/{version}', 'milestones/1.7.0'],
    ['release/{version}-line', 'release/1.7.0'],
    ['release/{version}-line', 'release/1.7.0-line-2x']
  ])('does not read %s on %s: the match is anchored on both ends', (pattern, branch) => {
    expect(captureFromBranch(pattern, '{version}', branch)).toBeNull()
  })

  it('takes the dots and the plus of a pattern as text, not as regular expression', () => {
    expect(captureFromBranch('rc.{version}+x', '{version}', 'rc.1.6.0+x')).toBe('1.6.0')
    expect(captureFromBranch('rc.{version}', '{version}', 'rcX1.6.0')).toBeNull()
  })

  it('matches nothing for a pattern that does not hold its placeholder exactly once', () => {
    expect(captureFromBranch('rc-1.6.0', '{version}', 'rc-1.6.0')).toBeNull()
    expect(captureFromBranch('{version}/{version}', '{version}', '1.6.0/1.6.0')).toBeNull()
    expect(captureFromBranch('stream/{name}', '{version}', 'stream/skylode')).toBeNull()
  })
})
