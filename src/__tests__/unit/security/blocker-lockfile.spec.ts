import { compareNpmPackage, LOCKFILE_MAX_ENTRIES, readNpmLockfile, type NpmLockfile } from '../../../security/blocker/npm-lockfile'
import { lockfile, lockPackage, type LockEntry } from '../../helpers/blocker-forge'

// #1522 (AC-3) — "its package appears only because of a dependency file the diff changes", for npm: the package in the lockfile of the merge base and in the
// one of the head. It is shared only when it is there as it is now, in every place it sits, and reached from the same workspaces. Whatever cannot be
// compared, or differs, is the pull request's own.

const read = (text: string): NpmLockfile => {
  const result = readNpmLockfile(Buffer.from(text))
  if (!result.ok) throw new Error(result.reason)
  return result.lockfile
}

const packages = (...entries: Array<[string, LockEntry]>): Record<string, LockEntry> => Object.fromEntries(entries)
const root = (dependencies: string[], extra: LockEntry = {}): LockEntry => ({ dependencies: Object.fromEntries(dependencies.map((name) => [name, '*'])), ...extra })

/** The comparison of `lodash@4.17.20` between two lockfiles. */
const compare = (base: string, head: string, name = 'lodash', version = '4.17.20') => compareNpmPackage(read(base), read(head), name, version)

describe('reading an npm lockfile (#1522)', () => {
  it('reads version 2 and version 3, with the root, the workspaces it declares and every package', () => {
    const text = lockfile(
      packages(
        lockPackage('lodash', '4.17.20'),
        ['packages/ui', { name: 'ui', version: '1.0.0' }],
        ['packages/other', { name: 'other' }],
        ['node_modules/ui', { resolved: 'packages/ui', link: true }]
      ),
      {
        workspaces: ['packages/*', '!packages/other']
      }
    )
    for (const version of [2, 3]) {
      const result = readNpmLockfile(Buffer.from(text.replace('"lockfileVersion": 3', `"lockfileVersion": ${version}`)))
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.lockfile.workspaces).toEqual(['packages/ui'])
        expect(result.lockfile.entries.size).toBe(5)
      }
    }
  })

  it.each([
    ['lockfile version 1', JSON.stringify({ lockfileVersion: 1, dependencies: { lodash: { version: '4.17.20' } } })],
    ['no lockfile version', JSON.stringify({ packages: {} })],
    ['a lockfile version of the future', JSON.stringify({ lockfileVersion: 4, packages: {} })],
    ['no packages map', JSON.stringify({ lockfileVersion: 3 })],
    ['packages that is a list', JSON.stringify({ lockfileVersion: 3, packages: [] })],
    ['an entry that is not an object', JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/a': 'x' } })],
    ['a version that is not a text', JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/a': { version: 4 } } })],
    ['a flag that is not a boolean', JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/a': { version: '1.0.0', dev: 'yes' } } })],
    ['dependencies that is a list', JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/a': { dependencies: ['b'] } } })],
    ['a control character in a path', JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/a\u001b[2J': { version: '1.0.0' } } })],
    ['a control character in a field', JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/a': { version: '1.0.0\u0007' } } })],
    ['text that is not JSON', '{ "lockfileVersion": 3, "packages": '],
    ['JSON that is not an object', '[1, 2]']
  ])('does not read %s', (_, text) => {
    expect(readNpmLockfile(Buffer.from(text)).ok).toBe(false)
  })

  it('does not read bytes that are not UTF-8, a file over the size limit, or one with too many entries', () => {
    expect(readNpmLockfile(Buffer.from([0x7b, 0xff, 0xfe, 0x7d])).ok).toBe(false)
    expect(readNpmLockfile(Buffer.alloc(9 * 1024 * 1024, 0x20)).ok).toBe(false)
    const many = Object.fromEntries(Array.from({ length: LOCKFILE_MAX_ENTRIES + 1 }, (_, index) => [`node_modules/p${index}`, { version: '1.0.0' }]))
    expect(readNpmLockfile(Buffer.from(JSON.stringify({ lockfileVersion: 3, packages: many }))).ok).toBe(false)
  })

  it('keeps a key named __proto__ as a path, never as the prototype of anything', () => {
    const result = readNpmLockfile(Buffer.from('{"lockfileVersion":3,"packages":{"node_modules/__proto__":{"version":"1.0.0"},"":{"dependencies":{"__proto__":"*"}}}}'))
    expect(result.ok).toBe(true)
    expect(({} as Record<string, unknown>).version).toBeUndefined()
    if (result.ok) expect([...result.lockfile.entries.keys()]).toEqual(['node_modules/__proto__', ''])
  })
})

describe('is the package in the head lockfile as it was at the merge base (#1522, AC-3)', () => {
  const base = lockfile(packages(lockPackage('lodash', '4.17.20'), lockPackage('left-pad', '1.0.0')), { root: root(['lodash', 'left-pad']) })

  it('is the same when the pull request changes something else of the lockfile: a package that is not the advisory\u2019s, a range, another entry', () => {
    const head = lockfile(packages(lockPackage('lodash', '4.17.20'), lockPackage('left-pad', '1.3.0'), lockPackage('new-dep', '2.0.0')), { root: root(['lodash', 'left-pad', 'new-dep']) })
    expect(compare(base, head)).toBe('same')
  })

  it('is the same for the whole lockfile when nothing changed but a field that decides nothing for the package', () => {
    expect(compare(base, base.replace('"version": "1.0.0"', '"version": "1.0.1"'))).toBe('same')
  })

  it('is changed when the version of the package is not the one it had: the pull request brings it', () => {
    const before = lockfile(packages(lockPackage('lodash', '4.17.19')), { root: root(['lodash']) })
    expect(compare(before, base)).toBe('changed')
  })

  it('is changed when the package is new to the lockfile: it is added by the pull request, or by a transitive dependency of what it adds', () => {
    const before = lockfile(packages(lockPackage('left-pad', '1.0.0')), { root: root(['left-pad']) })
    expect(compare(before, base)).toBe('changed')
  })

  it.each([
    ['its resolved', { resolved: 'https://evil.example/lodash-4.17.20.tgz' }],
    ['its integrity', { integrity: 'sha512-other' }]
  ])('is changed when the pull request changes %s: the same version is not the same bytes', (_, change) => {
    const [key, entry] = lockPackage('lodash', '4.17.20')
    const head = lockfile(packages(lockPackage('left-pad', '1.0.0'), [key, { ...entry, ...change }]), { root: root(['lodash', 'left-pad']) })
    expect(compare(base, head)).toBe('changed')
  })

  it.each(['dev', 'optional', 'devOptional', 'peer', 'inBundle'])('is changed when the %s flag of the package is not the one it had', (name) => {
    const head = lockfile(packages(lockPackage('lodash', '4.17.20', { [name]: true }), lockPackage('left-pad', '1.0.0')), { root: root(['lodash', 'left-pad']) })
    expect(compare(base, head)).toBe('changed')
    expect(compare(head, base)).toBe('changed')
  })

  it('is changed when the same version is elsewhere in the tree and the pull request adds a new path to it', () => {
    // lodash 4.17.20 was only the root's; now another package carries its own copy of the same version
    const head = lockfile(packages(lockPackage('lodash', '4.17.20'), lockPackage('left-pad', '1.0.0'), ['node_modules/left-pad/node_modules/lodash', lockPackage('lodash', '4.17.20')[1]]), {
      root: root(['lodash', 'left-pad'])
    })
    expect(compare(base, head)).toBe('changed')
    // the other way round (a path that goes away) leaves the places that remain as they were
    expect(compare(head, base)).toBe('same')
  })

  it('is changed when a path the package had moves: hoisted to another directory of node_modules', () => {
    const before = lockfile(packages(lockPackage('left-pad', '1.0.0'), ['node_modules/left-pad/node_modules/lodash', lockPackage('lodash', '4.17.20')[1]]), { root: root(['left-pad']) })
    expect(compare(before, base)).toBe('changed')
  })

  it('is cannot when the package is not in the head lockfile at that version at all: the scanned tree is not the one of the head', () => {
    expect(compare(base, base, 'lodash', '4.17.21')).toBe('cannot')
    expect(compare(base, base, 'not-there', '1.0.0')).toBe('cannot')
  })

  it('finds the real name of an aliased package, and a scoped one', () => {
    const aliased = (version: string) =>
      lockfile(packages(['node_modules/my-lodash', { name: 'lodash', version, resolved: 'r', integrity: 'i' }], lockPackage('@scope/pkg', '1.0.0')), { root: root(['my-lodash', '@scope/pkg']) })
    expect(compare(aliased('4.17.20'), aliased('4.17.20'))).toBe('same')
    expect(compare(aliased('4.17.19'), aliased('4.17.20'))).toBe('changed')
    expect(compare(base, base, '@scope/pkg', '1.0.0')).toBe('cannot')
    const scoped = lockfile(packages(lockPackage('@scope/pkg', '1.0.0')), { root: root(['@scope/pkg']) })
    expect(compare(scoped, scoped, '@scope/pkg', '1.0.0')).toBe('same')
  })

  describe('the reach of the package, which decides whether the scan blocks on it', () => {
    // docs/ is a documentation workspace (a policy the scan reads), packages/app ships: a package only the documentation reaches does not block
    const workspaces = ['docs', 'packages/app']
    const make = (appDependencies: string[]) =>
      lockfile(
        packages(
          lockPackage('lodash', '4.17.20'),
          lockPackage('left-pad', '1.0.0'),
          ['docs', { name: 'docs', dependencies: { lodash: '*' } }],
          ['packages/app', { name: 'app', dependencies: Object.fromEntries(appDependencies.map((name) => [name, '*'])) }]
        ),
        { workspaces }
      )

    it('is changed when a workspace that ships gains an edge to a package the documentation alone reached: the entry is the same and the scan now blocks', () => {
      expect(compare(make(['left-pad']), make(['left-pad', 'lodash']))).toBe('changed')
    })

    it('is the same when the edges that change are not the ones that reach the package', () => {
      expect(compare(make([]), make(['left-pad']))).toBe('same')
      expect(compare(make(['left-pad', 'lodash']), make(['lodash']))).toBe('same')
    })

    it('is changed when the edge is removed from the workspace that reached it: the reach is not the one it had', () => {
      expect(compare(make(['lodash']), make(['left-pad']))).toBe('changed')
    })

    it('is changed when the workspaces themselves are not the same: one is added, removed or moved', () => {
      const moved = make(['lodash']).replace('"docs"', '"documentation"').replace('"docs":', '"documentation":')
      expect(compare(make(['lodash']), moved)).toBe('changed')
      const added = lockfile(
        packages(lockPackage('lodash', '4.17.20'), ['docs', { name: 'docs', dependencies: { lodash: '*' } }], ['packages/app', { name: 'app' }], ['packages/new', { name: 'new' }]),
        {
          workspaces: ['docs', 'packages/app', 'packages/new']
        }
      )
      expect(compare(make([]), added)).toBe('changed')
    })

    it('follows a linked workspace, and an optional peer is no production edge', () => {
      const linked = (edge: string) =>
        lockfile(packages(lockPackage('lodash', '4.17.20'), ['packages/lib', { name: 'lib', [edge]: { lodash: '*' } }], ['node_modules/lib', { resolved: 'packages/lib', link: true }]), {
          root: { dependencies: { lib: '*' } },
          workspaces: ['packages/*']
        })
      expect(compare(linked('devDependencies'), linked('dependencies'))).toBe('changed')
      expect(compare(linked('dependencies'), linked('dependencies'))).toBe('same')
      const peer = (optional: boolean) =>
        lockfile(packages(lockPackage('lodash', '4.17.20'), ['packages/lib', { name: 'lib', peerDependencies: { lodash: '*' }, peerDependenciesMeta: { lodash: { optional } } }]), {
          workspaces: ['packages/*']
        })
      expect(compare(peer(true), peer(false))).toBe('changed')
    })

    it('is cannot when the reach is more work than the bound, never the same', () => {
      // a chain of packages each reaching the next, from the root and 20 workspaces
      const chain = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`node_modules/c${index}`, { version: '1.0.0', dependencies: index + 1 < 300 ? { [`c${index + 1}`]: '*' } : {} }]))
      const spaces = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`ws/w${index}`, { name: `w${index}`, dependencies: { c0: '*' } }]))
      const heavy = lockfile({ ...chain, ...spaces }, { workspaces: ['ws/*'], root: { dependencies: { c0: '*' } } })
      expect(compareNpmPackage(read(heavy), read(heavy), 'c10', '1.0.0')).toBe('same')
      expect(compareNpmPackage(read(heavy), read(heavy), 'c10', '1.0.0', 1000)).toBe('cannot')
    })
  })
})
