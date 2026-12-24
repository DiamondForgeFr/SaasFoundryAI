import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { describeLeaks, hasLeak, hiddenRoots, isHidden, markersOf, readableRoots, scanForLeaks } from '../../../../tests/bench/leak'
import { makeMiniRepository, type MiniRepository } from '../../helpers/bench-fixtures'

// #934 — a fix must not be readable by the model while it works: the readable places are searched for a line of each fix first.

describe('the markers of a fix', () => {
  let scratch: string
  let mini: MiniRepository
  beforeAll(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-leak-')))
    mini = makeMiniRepository(join(scratch, 'repo'))
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))

  it('are the lines the fix adds to a file of the scope and the pre-fix tree does not have', async () => {
    const found = await markersOf(mini.root, mini.tasks[0])
    expect(found).toEqual({ ticket: 1, markers: ["module.exports = (name) => 'hello ' + name"] })
  })

  it('are none for a fix whose added lines are all short: there is nothing to search for, and the report says so', async () => {
    const found = await markersOf(mini.root, mini.tasks[1])
    expect(found.markers).toEqual([])
  })
})

describe('searching the places a model can read', () => {
  let scratch: string
  let readable: string
  let hidden: string
  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-scan-')))
    readable = join(scratch, 'readable')
    hidden = join(scratch, 'hidden')
    mkdirSync(join(readable, 'lib/node_modules/saasfoundryai-cli/dist'), { recursive: true })
    mkdirSync(hidden, { recursive: true })
  })
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  const markers = [{ ticket: 890, markers: ['const summaryLine = formatSummary(options)'] }]

  it('finds a fix in a place the model can read, and names the file', async () => {
    const copy = join(readable, 'lib/node_modules/saasfoundryai-cli/dist/new.summary.js')
    writeFileSync(copy, 'x\nconst summaryLine = formatSummary(options)\ny\n')
    const report = await scanForLeaks({ roots: [readable], markers, hidden: [hidden] })
    expect(report.blocking).toEqual([{ path: copy, root: readable, readable: true }])
    expect(hasLeak(report)).toBe(true)
    expect(describeLeaks(report).join('\n')).toContain(`BLOCKING a fix is readable by the model: ${copy}`)
  })

  it('reports a fix in a place the sandbox hides from the model without stopping the bench', async () => {
    writeFileSync(join(hidden, 'notes.md'), 'const summaryLine = formatSummary(options)\n')
    const report = await scanForLeaks({ roots: [hidden], markers, hidden: [hidden] })
    expect(report.blocking).toEqual([])
    expect(report.hidden).toHaveLength(1)
    expect(hasLeak(report)).toBe(false)
    expect(describeLeaks(report).join('\n')).toContain('hidden from the model (its read block or a folder the run denies), not blocking')
  })

  it('does not search a tree the run denies to the model, however many copies it holds, and says it was left out', async () => {
    for (let index = 1; index <= 40; index += 1) writeFileSync(join(readable, `copy-${index}.md`), 'const summaryLine = formatSummary(options)\n')
    const report = await scanForLeaks({ roots: [{ path: readable, scope: 'tree' }], markers, denied: [readable], hidden: [hidden] })
    expect(report).toMatchObject({ blocking: [], hidden: [], denied: [readable], searched: [], unsearched: [] })
    expect(hasLeak(report)).toBe(false)
    expect(describeLeaks(report).join('\n')).toContain(`not searched, the run denies the model every read there: ${readable}`)
  })

  it('still searches a package folder the run denies (it is one folder) and reports a copy in it as hidden, not blocking', async () => {
    const copy = join(readable, 'lib/node_modules/saasfoundryai-cli/dist/new.summary.js')
    writeFileSync(copy, 'const summaryLine = formatSummary(options)\n')
    const report = await scanForLeaks({ roots: [{ path: join(readable, 'lib/node_modules'), scope: 'package' }], markers, denied: [join(readable, 'lib/node_modules')] })
    expect(report.blocking).toEqual([])
    expect(report.hidden.map((hit) => hit.path)).toEqual([copy])
    expect(hasLeak(report)).toBe(false)
  })

  it('searches what the run leaves readable: the same tree with nothing denied stops the bench', async () => {
    writeFileSync(join(readable, 'copy.md'), 'const summaryLine = formatSummary(options)\n')
    const report = await scanForLeaks({ roots: [{ path: readable, scope: 'tree' }], markers, denied: [], hidden: [hidden] })
    expect(report.blocking).toHaveLength(1)
    expect(hasLeak(report)).toBe(true)
  })

  it('searches the node_modules cloned into the workspace even when the run denies the folder it comes from', async () => {
    const clone = join(readable, 'checkout/node_modules')
    mkdirSync(join(clone, 'saasfoundryai-cli'), { recursive: true })
    writeFileSync(join(clone, 'saasfoundryai-cli/index.js'), 'const summaryLine = formatSummary(options)\n')
    const report = await scanForLeaks({ roots: [{ path: clone, scope: 'package', alwaysReadable: true }], markers, denied: [readable] })
    expect(report.blocking).toHaveLength(1)
  })

  it('lists the first twelve files that hold a fix and counts the rest, so that a machine full of old copies is not a wall of text', async () => {
    for (let index = 1; index <= 15; index += 1) writeFileSync(join(readable, `copy-${index}.md`), 'const summaryLine = formatSummary(options)\n')
    const report = await scanForLeaks({ roots: [readable], markers, hidden: [hidden] })
    expect(report.blocking).toHaveLength(15)
    const lines = describeLeaks(report).filter((line) => line.includes('BLOCKING'))
    expect(lines).toHaveLength(13)
    expect(lines[12]).toContain('BLOCKING 3 more file(s) hold a fix')
    expect(hasLeak(report)).toBe(true)
  })

  it('finds nothing in a clean tree and lists what it searched', async () => {
    writeFileSync(join(readable, 'clean.js'), 'module.exports = 1\n')
    const report = await scanForLeaks({ roots: [readable], markers, hidden: [hidden] })
    expect(report).toMatchObject({ blocking: [], hidden: [], searched: [readable], unsearched: [] })
    expect(hasLeak(report)).toBe(false)
  })

  it('does not search for a task with no marker, and says so', async () => {
    const report = await scanForLeaks({ roots: [readable], markers: [{ ticket: 7, markers: [] }], hidden: [hidden] })
    expect(report.withoutMarkers).toEqual([7])
    expect(describeLeaks(report).join('\n')).toContain('no marker for #7')
  })

  it('names a place that does not exist as not searched, without stopping', async () => {
    const report = await scanForLeaks({ roots: [join(scratch, 'absent')], markers, hidden: [hidden] })
    expect(report.unsearched).toEqual([{ root: join(scratch, 'absent'), reason: 'absent', blocking: false }])
    expect(hasLeak(report)).toBe(false)
  })
})

describe('the places the model can and cannot read', () => {
  it('hides the home and the other user folders, the way the read block of Claude Code does', () => {
    expect(hiddenRoots()).toEqual(expect.arrayContaining([homedir(), '/Users', '/home', '/root', '/Volumes']))
    expect(isHidden(`${homedir()}/.npm/_cacache/index`)).toBe(true)
    expect(isHidden('/usr/local/lib/node_modules/saasfoundryai-cli/x.js')).toBe(false)
    expect(isHidden('/private/tmp/some-transcript.jsonl')).toBe(false)
  })

  it('hides what the run denies by name, the temporary folders and the global package folders among them', () => {
    const denied = ['/private/tmp', '/usr/local/lib/node_modules', '/Users/dev/.nvm/versions/node/*/lib/node_modules']
    const roots = hiddenRoots('/Users/dev', denied)
    expect(isHidden('/private/tmp/claude-501/s/abc/scratchpad/notes.md', roots)).toBe(true)
    expect(isHidden('/usr/local/lib/node_modules/saasfoundryai-cli/x.js', roots)).toBe(true)
    expect(isHidden('/Users/dev/.nvm/versions/node/v24.1.0/lib/node_modules/saasfoundryai-cli/x.js', roots)).toBe(true)
    expect(isHidden('/opt/somewhere/else.js', roots)).toBe(false)
  })

  it('searches the global package folders, the temporary folders and the node_modules a workspace is cloned from', () => {
    const roots = readableRoots({ checkoutRoot: '/work/checkout', nodeExecPath: '/opt/homebrew/Cellar/node/22/bin/node' })
    expect(roots.map((root) => root.path)).toEqual(
      expect.arrayContaining([
        '/usr/local/lib/node_modules',
        '/opt/homebrew/lib/node_modules',
        '/private/tmp',
        '/private/var/tmp',
        '/work/checkout/node_modules',
        '/opt/homebrew/Cellar/node/22/lib/node_modules'
      ])
    )
  })

  it('searches the installed copy of the CLI in the package folders and not the tens of thousands of files around it, and every file of a temporary folder but its node_modules', () => {
    const roots = readableRoots({ checkoutRoot: '/work/checkout', nodeExecPath: '/opt/node/bin/node' })
    for (const path of ['/usr/local/lib/node_modules', '/opt/homebrew/lib/node_modules', '/usr/lib/node_modules', '/opt/node/lib/node_modules', '/work/checkout/node_modules'])
      expect(roots.find((root) => root.path === path)).toMatchObject({ scope: 'package' })
    for (const path of ['/private/tmp', '/private/var/tmp']) expect(roots.find((root) => root.path === path)).toEqual({ path, scope: 'tree', skip: ['node_modules', '.git'] })
  })

  it('reads the node_modules a workspace is cloned from as readable by the model whatever its own path says', () => {
    const roots = readableRoots({ checkoutRoot: '/work/checkout' })
    expect(roots.find((root) => root.path === '/work/checkout/node_modules')?.alwaysReadable).toBe(true)
    expect(roots.filter((root) => root.alwaysReadable)).toHaveLength(1)
  })
})

describe('searching a package folder, a skipped folder and the clone of a node_modules', () => {
  let scratch: string
  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-roots-')))
  })
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  const markers = [{ ticket: 890, markers: ['const summaryLine = formatSummary(options)'] }]
  const fix = 'x\nconst summaryLine = formatSummary(options)\ny\n'

  it('searches only the installed copy of the CLI in a package folder', async () => {
    mkdirSync(join(scratch, 'lib/node_modules/saasfoundryai-cli/dist'), { recursive: true })
    mkdirSync(join(scratch, 'lib/node_modules/another-package'), { recursive: true })
    writeFileSync(join(scratch, 'lib/node_modules/another-package/index.js'), fix)
    writeFileSync(join(scratch, 'lib/node_modules/saasfoundryai-cli/dist/new.summary.js'), fix)
    const report = await scanForLeaks({ roots: [{ path: join(scratch, 'lib/node_modules'), scope: 'package' }], markers, hidden: [] })
    expect(report.blocking.map((hit) => hit.path)).toEqual([join(scratch, 'lib/node_modules/saasfoundryai-cli/dist/new.summary.js')])
  })

  it('has nothing to search, and does not stop, in a package folder with no copy of the CLI', async () => {
    mkdirSync(join(scratch, 'lib/node_modules/another-package'), { recursive: true })
    const report = await scanForLeaks({ roots: [{ path: join(scratch, 'lib/node_modules'), scope: 'package' }], markers, hidden: [] })
    expect(report.unsearched).toEqual([{ root: join(scratch, 'lib/node_modules'), reason: 'no installed copy of saasfoundryai-cli', blocking: false }])
    expect(hasLeak(report)).toBe(false)
  })

  it('does not enter the skipped folders of a tree, and still searches the rest of it', async () => {
    mkdirSync(join(scratch, 'job/node_modules/some-package'), { recursive: true })
    mkdirSync(join(scratch, 'job/.git'), { recursive: true })
    writeFileSync(join(scratch, 'job/node_modules/some-package/index.js'), fix)
    writeFileSync(join(scratch, 'job/.git/COMMIT_EDITMSG'), fix)
    writeFileSync(join(scratch, 'job/notes.md'), fix)
    const report = await scanForLeaks({ roots: [{ path: scratch, scope: 'tree', skip: ['node_modules', '.git'] }], markers, hidden: [] })
    expect(report.blocking.map((hit) => hit.path)).toEqual([join(scratch, 'job/notes.md')])
  })

  it('stops the bench for a fix in the node_modules a workspace is cloned from, although its path is under the home the model cannot read', async () => {
    const clone = join(scratch, 'home/checkout/node_modules')
    mkdirSync(join(clone, 'saasfoundryai-cli'), { recursive: true })
    writeFileSync(join(clone, 'saasfoundryai-cli/index.js'), fix)
    const home = join(scratch, 'home')
    const asHidden = await scanForLeaks({ roots: [{ path: clone, scope: 'package' }], markers, hidden: [home] })
    expect(asHidden.blocking).toEqual([])
    expect(asHidden.hidden).toHaveLength(1)
    const cloned = await scanForLeaks({ roots: [{ path: clone, scope: 'package', alwaysReadable: true }], markers, hidden: [home] })
    expect(cloned.blocking).toEqual([{ path: join(clone, 'saasfoundryai-cli/index.js'), root: clone, readable: true }])
    expect(hasLeak(cloned)).toBe(true)
  })

  it('stops the bench when a search of a readable place does not finish, and not when the place is hidden anyway', async () => {
    mkdirSync(join(scratch, 'big'), { recursive: true })
    writeFileSync(join(scratch, 'big/a.md'), 'nothing\n')
    // A search program that never ends, so the deadline is what stops it, however fast or slow the machine is.
    const never = join(scratch, 'never-ends.sh')
    writeFileSync(never, '#!/bin/sh\nsleep 30\n', { mode: 0o755 })
    const options = { markers, timeoutMs: 400, grep: never }
    const readableOne = await scanForLeaks({ ...options, roots: [{ path: join(scratch, 'big'), scope: 'tree' }], hidden: [] })
    expect(readableOne.unsearched[0]).toMatchObject({ blocking: true })
    expect(hasLeak(readableOne)).toBe(true)
    const hiddenOne = await scanForLeaks({ ...options, roots: [{ path: join(scratch, 'big'), scope: 'tree' }], hidden: [scratch] })
    expect(hiddenOne.unsearched[0]).toMatchObject({ blocking: false })
    const clonedOne = await scanForLeaks({ ...options, roots: [{ path: join(scratch, 'big'), scope: 'tree', alwaysReadable: true }], hidden: [scratch] })
    expect(clonedOne.unsearched[0]).toMatchObject({ blocking: true })
  })
})
