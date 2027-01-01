import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applyCarried, compareTrees, MAX_CARRIED_BYTES, readCarried } from '../../../../tests/bench/tree'

// #934 — what the model changed is read from its files, never from its git, and a link is never followed.

describe('comparing the model folder with a fresh export', () => {
  let scratch: string
  let fresh: string
  let model: string

  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-tree-')))
    fresh = join(scratch, 'fresh')
    model = join(scratch, 'model')
    for (const root of [fresh, model]) {
      mkdirSync(join(root, 'src'), { recursive: true })
      mkdirSync(join(root, '.git'), { recursive: true })
      writeFileSync(join(root, 'src/a.js'), 'one\n')
      writeFileSync(join(root, 'src/b.js'), 'two\n')
      writeFileSync(join(root, '.git/HEAD'), 'ref\n')
    }
  })
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  it('reports nothing for two identical folders', async () => {
    expect(await compareTrees(fresh, model)).toEqual({ changes: [], skipped: ['.git'] })
  })

  it('reports a modified, an added and a deleted file, sorted, with their types', async () => {
    writeFileSync(join(model, 'src/a.js'), 'changed\n')
    writeFileSync(join(model, 'src/new.js'), 'new\n')
    rmSync(join(model, 'src/b.js'))
    const { changes } = await compareTrees(fresh, model)
    expect(changes).toEqual([
      { path: 'src/a.js', kind: 'modified', type: 'file', executable: false, wasExecutable: false },
      { path: 'src/b.js', kind: 'deleted', type: 'file', executable: false },
      { path: 'src/new.js', kind: 'added', type: 'file', executable: false }
    ])
  })

  it('sees a change of mode alone, and a file replaced by a link', async () => {
    chmodSync(join(model, 'src/a.js'), 0o755)
    rmSync(join(model, 'src/b.js'))
    symlinkSync('/etc/hosts', join(model, 'src/b.js'))
    const { changes } = await compareTrees(fresh, model)
    expect(changes).toEqual([
      // `wasExecutable` is the mode of the file in the fresh export: the grading keeps it for a file the model edited (grade.ts).
      { path: 'src/a.js', kind: 'modified', type: 'file', executable: true, wasExecutable: false },
      { path: 'src/b.js', kind: 'modified', type: 'symlink', executable: false, wasExecutable: false }
    ])
  })

  it('never reads the .git or the node_modules of the model, at any depth, and names them as not compared', async () => {
    mkdirSync(join(model, 'node_modules/pkg'), { recursive: true })
    writeFileSync(join(model, 'node_modules/pkg/index.js'), 'planted')
    mkdirSync(join(model, 'src/node_modules'), { recursive: true })
    writeFileSync(join(model, 'src/node_modules/x.js'), 'planted')
    writeFileSync(join(model, '.git/info'), 'anything')
    const comparison = await compareTrees(fresh, model)
    expect(comparison.changes).toEqual([])
    expect(comparison.skipped).toEqual(['.git', 'node_modules', 'src/node_modules'])
  })

  it('does not follow a link to a folder: the link itself is the change', async () => {
    symlinkSync(scratch, join(model, 'src/loop'))
    const { changes } = await compareTrees(fresh, model)
    expect(changes).toEqual([{ path: 'src/loop', kind: 'added', type: 'symlink', executable: false }])
  })
})

describe('carrying a file of the model into the grading folder', () => {
  let scratch: string
  let model: string
  let target: string

  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-carry-')))
    model = join(scratch, 'model')
    target = join(scratch, 'target')
    mkdirSync(join(model, 'src'), { recursive: true })
    mkdirSync(join(target, 'src'), { recursive: true })
  })
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  it('reads a regular file with its bytes and its executable bit', async () => {
    writeFileSync(join(model, 'src/run.sh'), '#!/bin/sh\n')
    chmodSync(join(model, 'src/run.sh'), 0o755)
    const read = await readCarried(model, { path: 'src/run.sh', kind: 'modified', type: 'file', executable: true })
    expect(read).toMatchObject({ path: 'src/run.sh', executable: true })
    expect((read as { content: Buffer }).content.toString()).toBe('#!/bin/sh\n')
  })

  it('rejects a link, a file that is not regular, and a file too large', async () => {
    expect(await readCarried(model, { path: 'src/l', kind: 'added', type: 'symlink', executable: false })).toEqual({ rejected: 'src/l is a symlink, not a regular file' })
    expect(await readCarried(model, { path: 'src/p', kind: 'added', type: 'other', executable: false })).toEqual({ rejected: 'src/p is a other, not a regular file' })
    writeFileSync(join(model, 'src/big.bin'), Buffer.alloc(MAX_CARRIED_BYTES + 1))
    expect(await readCarried(model, { path: 'src/big.bin', kind: 'added', type: 'file', executable: false })).toMatchObject({ rejected: expect.stringContaining('more than the') })
  })

  it('carries a deletion as no content', async () => {
    expect(await readCarried(model, { path: 'src/gone.js', kind: 'deleted', type: 'file', executable: false })).toEqual({ path: 'src/gone.js', content: null, executable: false })
  })

  it('writes a file, an executable bit, a deletion and a new folder; drops setuid', async () => {
    writeFileSync(join(target, 'src/old.js'), 'old')
    await applyCarried(target, [
      { path: 'src/new/deep.js', content: Buffer.from('deep'), executable: false },
      { path: 'src/run.sh', content: Buffer.from('#!/bin/sh\n'), executable: true },
      { path: 'src/old.js', content: null, executable: false }
    ])
    expect(readFileSync(join(target, 'src/new/deep.js'), 'utf8')).toBe('deep')
    expect(statSync(join(target, 'src/run.sh')).mode & 0o7777).toBe(0o755)
    expect(statSync(join(target, 'src/new/deep.js')).mode & 0o7777).toBe(0o644)
    expect(() => statSync(join(target, 'src/old.js'))).toThrow()
  })

  it.each(['/etc/passwd', '../outside.js', 'src/../../outside.js', 'src//x.js', ''])('refuses the path %j, which is not a path of the repository', async (path) => {
    await expect(applyCarried(target, [{ path, content: Buffer.from('x'), executable: false }])).rejects.toThrow('Not a repository path')
  })

  it('refuses to write through a link in the grading folder, so a file never lands outside it', async () => {
    const outside = join(scratch, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(target, 'src/link'))
    await expect(applyCarried(target, [{ path: 'src/link/escaped.js', content: Buffer.from('x'), executable: false }])).rejects.toThrow('goes through a symbolic link')
    expect(() => statSync(join(outside, 'escaped.js'))).toThrow()
    symlinkSync(join(outside, 'file'), join(target, 'src/final'))
    await expect(applyCarried(target, [{ path: 'src/final', content: Buffer.from('x'), executable: false }])).rejects.toThrow('goes through a symbolic link')
  })
})
