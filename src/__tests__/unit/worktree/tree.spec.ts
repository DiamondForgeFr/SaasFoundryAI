import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync, lstatSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { fileSystemType } from '../../../worktree/host'
import { countTree, isBelow, isInside, removeInside, scanForClone, verifyClone } from '../../../worktree/tree'

// #1454 — the checks on a node_modules tree, on real files: what a clone would hold, which links it cannot carry over, whether the
// clone is a copy, and the removal that never leaves the worktree.

describe('paths', () => {
  it('knows what is inside a directory, itself included, and what only starts with the same letters', () => {
    expect(isInside('/a/b', '/a/b')).toBe(true)
    expect(isInside('/a/b', '/a/b/c/d')).toBe(true)
    expect(isInside('/a/b', '/a/bc')).toBe(false)
    expect(isInside('/a/b', '/a')).toBe(false)
    expect(isInside('/a/b', '/a/b/../c')).toBe(false)
    expect(isInside('/a/b', '/a/b/..c')).toBe(true)
  })

  it('knows what is below a directory, itself excluded', () => {
    expect(isBelow('/a/b', '/a/b')).toBe(false)
    expect(isBelow('/a/b', '/a/b/c')).toBe(true)
    expect(isBelow('/a/b', '/a/c')).toBe(false)
  })
})

describe('fileSystemType', () => {
  const mounts = [
    '/dev/disk3s3s1 on / (apfs, sealed, local, read-only, journaled)',
    '/dev/disk3s1 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)',
    'map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)',
    '/dev/disk5s1 on /Volumes/Backup Disk (hfs, local, nodev, nosuid, journaled)',
    '/dev/sdb1 on /mnt/data (ext4, rw,relatime)'
  ].join('\n')

  it('reads the type of the longest mount point that holds the path', () => {
    expect(fileSystemType('/Users/me/project', mounts)).toBe('apfs')
    expect(fileSystemType('/System/Volumes/Data/home/me', mounts)).toBe('autofs')
    expect(fileSystemType('/Volumes/Backup Disk/work', mounts)).toBe('hfs')
    expect(fileSystemType('/mnt/data/x', mounts)).toBe('ext4')
  })

  it('does not take a mount point for another that only starts with the same letters', () => {
    // /mnt/database is not on the ext4 volume at /mnt/data: it is on the root volume
    expect(fileSystemType('/mnt/database', mounts)).toBe('apfs')
  })

  it('knows nothing of an output it cannot read', () => {
    expect(fileSystemType('/x', '')).toBeUndefined()
    expect(fileSystemType('/x', 'garbage')).toBeUndefined()
  })
})

describe('on real trees', () => {
  let root: string
  let primary: string
  let worktree: string

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'sf-worktree-tree-')))
    primary = path.join(root, 'primary')
    worktree = path.join(root, 'worktree')
    mkdirSync(path.join(primary, 'node_modules/a/lib'), { recursive: true })
    mkdirSync(path.join(primary, 'node_modules/.bin'))
    mkdirSync(worktree)
    writeFileSync(path.join(primary, 'node_modules/a/index.js'), 'x')
    writeFileSync(path.join(primary, 'node_modules/a/lib/b.js'), 'x')
    symlinkSync('../a/index.js', path.join(primary, 'node_modules/.bin/a'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const scan = () => scanForClone(path.join(primary, 'node_modules'), path.join(worktree, 'node_modules'), { primaryRoots: [primary], worktree })

  describe('scanForClone and countTree', () => {
    it('counts the directories (the root included), the files and the links', async () => {
      const { count, problems } = await scan()
      expect(count).toEqual({ files: 2, symlinks: 1, directories: 4 })
      expect(problems).toEqual([])
      expect(await countTree(path.join(primary, 'node_modules'))).toEqual(count)
    })

    it('finds an absolute link into the primary checkout, whatever it points at', async () => {
      symlinkSync(path.join(primary, 'src'), path.join(primary, 'node_modules/to-src'))
      const { problems } = await scan()
      expect(problems).toEqual([`to-src -> ${path.join(primary, 'src')} (into the primary checkout)`])
    })

    it('finds a relative link that would leave the worktree, and lets one that stays inside it be', async () => {
      symlinkSync('../../sibling', path.join(primary, 'node_modules/sibling'))
      // from the clone's place, ../../worktree/apps/api is the worktree's own apps/api, and so is ../apps/api
      symlinkSync('../../worktree/apps/api', path.join(primary, 'node_modules/api'))
      symlinkSync('../apps/api', path.join(primary, 'node_modules/api2'))
      expect((await scan()).problems).toEqual(['sibling -> ../../sibling (leaves the worktree)'])
    })

    it('lets an absolute link outside the primary checkout be, and one into the worktree itself', async () => {
      symlinkSync('/usr/bin/env', path.join(primary, 'node_modules/env'))
      symlinkSync(path.join(worktree, 'apps'), path.join(primary, 'node_modules/mine'))
      expect((await scan()).problems).toEqual([])
    })

    it('reports a handful of problems, not thousands', async () => {
      for (let index = 0; index < 20; index += 1) symlinkSync('../../out', path.join(primary, `node_modules/out${index}`))
      expect((await scan()).problems).toHaveLength(5)
    })
  })

  describe('verifyClone', () => {
    const makeClone = () => {
      mkdirSync(path.join(worktree, 'node_modules/.bin'), { recursive: true })
      mkdirSync(path.join(worktree, 'node_modules/a'), { recursive: true })
      writeFileSync(path.join(worktree, 'node_modules/a/index.js'), 'x')
      symlinkSync('../a/index.js', path.join(worktree, 'node_modules/.bin/a'))
    }

    it('finds nothing wrong with a clone whose shims resolve and whose files are its own', async () => {
      writeFileSync(path.join(primary, 'node_modules/.package-lock.json'), '{}')
      makeClone()
      writeFileSync(path.join(worktree, 'node_modules/.package-lock.json'), '{}')
      expect(await verifyClone(primary, worktree, ['node_modules'])).toBeUndefined()
    })

    it('finds a node_modules that is a link, a missing one, and a shim that points nowhere', async () => {
      expect(await verifyClone(primary, worktree, ['node_modules'])).toBe('node_modules is not a directory in the worktree')
      symlinkSync(path.join(primary, 'node_modules'), path.join(worktree, 'node_modules'))
      expect(await verifyClone(primary, worktree, ['node_modules'])).toBe('node_modules is not a directory in the worktree')
      rmSync(path.join(worktree, 'node_modules'))
      makeClone()
      symlinkSync('../gone/cli.js', path.join(worktree, 'node_modules/.bin/gone'))
      expect(await verifyClone(primary, worktree, ['node_modules'])).toBe('node_modules/.bin/gone does not resolve')
    })
  })

  describe('removeInside', () => {
    it('removes a tree below the root', async () => {
      await removeInside(root, primary)
      expect(existsSync(primary)).toBe(false)
    })

    it('unlinks a link and leaves its target alone', async () => {
      symlinkSync(path.join(primary, 'node_modules'), path.join(worktree, 'node_modules'))
      await removeInside(worktree, path.join(worktree, 'node_modules'))
      expect(lstatSync(path.join(primary, 'node_modules/a/index.js')).isFile()).toBe(true)
      expect(existsSync(path.join(worktree, 'node_modules'))).toBe(false)
    })

    it('refuses the root itself, a sibling, and a path that climbs out', async () => {
      await expect(removeInside(worktree, worktree)).rejects.toThrow('not inside')
      await expect(removeInside(worktree, primary)).rejects.toThrow('not inside')
      await expect(removeInside(worktree, path.join(worktree, '..', 'primary', 'node_modules'))).rejects.toThrow('not inside')
      expect(existsSync(path.join(primary, 'node_modules/a/index.js'))).toBe(true)
    })

    it('is not troubled by what is not there', async () => {
      await expect(removeInside(worktree, path.join(worktree, 'nothing'))).resolves.toBeUndefined()
    })
  })
})
