import { installStaleness, nodeModulesDirectories, parseLockfile } from '../../../worktree/lockfile'
import { hiddenLockfile, lockfile } from '../../helpers/worktree-deps-fixture'

// #1454 — what `sf worktree deps` reads of an npm lockfile: where the installs are, and whether an install is the lockfile's.

describe('parseLockfile', () => {
  it('reads a JSON object, and nothing else', () => {
    expect(parseLockfile('{"lockfileVersion":3}')).toEqual({ lockfileVersion: 3 })
    expect(parseLockfile(Buffer.from('{"packages":{}}'))).toEqual({ packages: {} })
    for (const bytes of ['not json', '[]', 'null', '12', '']) expect(parseLockfile(bytes)).toBeUndefined()
    expect(parseLockfile(undefined)).toBeUndefined()
  })
})

describe('nodeModulesDirectories', () => {
  it('is the root node_modules when no workspace has one of its own', () => {
    expect(nodeModulesDirectories(lockfile())).toEqual(['node_modules'])
    expect(nodeModulesDirectories(undefined)).toEqual(['node_modules'])
  })

  it('adds the node_modules of each workspace package that holds packages the root could not hoist, once each', () => {
    const lock = lockfile({
      'apps/api': { name: 'api' },
      'apps/api/node_modules/a': { version: '1.0.0' },
      'apps/api/node_modules/b': { version: '1.0.0' },
      'apps/api/node_modules/b/node_modules/c': { version: '1.0.0' },
      'packages/ui/node_modules/@scope/d': { version: '1.0.0' },
      'node_modules/e/node_modules/f': { version: '1.0.0' }
    })
    expect(nodeModulesDirectories(lock)).toEqual(['node_modules', 'apps/api/node_modules', 'packages/ui/node_modules'])
  })

  it('ignores a key that leaves the project or is absolute: it is not a directory of this checkout', () => {
    const lock = lockfile({ '../outside/node_modules/a': { version: '1.0.0' }, 'a/../../b/node_modules/c': { version: '1.0.0' }, '/abs/node_modules/d': { version: '1.0.0' } })
    expect(nodeModulesDirectories(lock)).toEqual(['node_modules'])
  })
})

describe('installStaleness', () => {
  const lock = lockfile()

  it('finds an install that is the lockfile: the optional package that was not installed is no difference', () => {
    expect(installStaleness(lock, hiddenLockfile(lock))).toBeUndefined()
  })

  it('finds an install made of workspace links', () => {
    const workspaces = lockfile({
      'apps/api': { name: 'api', version: '1.0.0' },
      'node_modules/api': { resolved: 'apps/api', link: true }
    })
    expect(installStaleness(workspaces, hiddenLockfile(workspaces))).toBeUndefined()
  })

  it.each<[string, Record<string, string>]>([
    ['version', { version: '1.0.1' }],
    ['resolved', { resolved: 'https://registry.npmjs.org/dep-a/-/dep-a-9.tgz' }],
    ['integrity', { integrity: 'sha512-other' }]
  ])("finds an installed package whose %s is not the lockfile's", (field, change) => {
    const installed = hiddenLockfile(lock)
    installed.packages['node_modules/dep-a'] = { ...installed.packages['node_modules/dep-a'], ...change }
    expect(installStaleness(lock, installed)).toBe(`node_modules/dep-a is installed with another ${field} than the lockfile's`)
  })

  it('finds an installed package that the lockfile no longer has', () => {
    const installed = hiddenLockfile(lock)
    installed.packages['node_modules/gone'] = { version: '1.0.0' }
    expect(installStaleness(lock, installed)).toBe('node_modules/gone is installed but not in the lockfile')
  })

  it('finds a locked package that is not installed, unless it is optional', () => {
    const installed = hiddenLockfile(lock)
    delete installed.packages['node_modules/dep-a']
    expect(installStaleness(lock, installed)).toBe('node_modules/dep-a is in the lockfile but not installed')

    const devOptional = lockfile({ 'node_modules/dep-x': { version: '1.0.0', devOptional: true } })
    expect(installStaleness(devOptional, hiddenLockfile(devOptional, ['node_modules/dep-opt', 'node_modules/dep-x']))).toBeUndefined()
  })

  it('does not read the workspace sources and the root project as installed packages', () => {
    const workspaces = lockfile({ 'apps/api': { name: 'api', version: '1.0.0' } })
    const installed = hiddenLockfile(workspaces)
    delete installed.packages['apps/api']
    expect(installStaleness(workspaces, installed)).toBeUndefined()
  })

  it('cannot verify an install without its hidden lockfile, or a lockfile without a packages map', () => {
    expect(installStaleness(lock, undefined)).toContain('cannot be verified')
    expect(installStaleness({ lockfileVersion: 1 }, hiddenLockfile(lock))).toContain('lockfileVersion 1')
  })
})
