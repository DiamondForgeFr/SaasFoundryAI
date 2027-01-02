import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { analyzeMachine } from '../../../ci/machine/analysis'
import {
  MACHINE_STORE_DIR,
  MACHINE_STORE_FILE,
  MACHINE_STORE_LOCK,
  MACHINE_STORE_VERSION,
  MachineStoreError,
  checkMachineStoreWritable,
  checkSiteUrl,
  machineLocalOf,
  machineStorePath,
  readMachineStore,
  removeMachineLocal,
  siteUrlOf,
  storedAnalysisOf,
  updateMachineLocal,
  writeMachineStore,
  type MachineStore,
  type StoredAnalysis
} from '../../../ci/machine/store'
import { delaysOf } from '../../helpers/machine-time'
import { reportSandbox, withoutGitEnv, type ReportSandbox } from '../../helpers/report-sandbox'
import { countingFactory, fakeMachine, NONCE } from './fake-machine'

// #1420 (FR-CIP-006, AC-3) — what a lent machine keeps on the developer's computer and never in the repository: the SSH alias, the address of a
// protected site and the last analysis, in the Git directory of the clone. The file is private (0600 in a 0700 directory), is never written through a
// link, holds no absolute path, and is read strictly: a store that does not hold is refused, never half-read.

const ALIAS = 'builder-one'
const POSIX = process.platform !== 'win32'
/** A process id that no process has: a lock that names it was left by a process that is gone. */
const GONE_PID = 2147483646

describe('the clone-local store of the machines (#1420)', () => {
  let restoreEnv: () => void
  let sandbox: ReportSandbox
  let path: string

  beforeEach(async () => {
    restoreEnv = withoutGitEnv()
    sandbox = reportSandbox(undefined)
    path = (await machineStorePath(sandbox.root)) as string
  })

  afterEach(() => {
    sandbox.cleanup()
    restoreEnv()
  })

  const store = (machines: MachineStore['machines'] = { 'mac-mini': { ssh: ALIAS } }): MachineStore => ({ v: MACHINE_STORE_VERSION, machines })

  describe('where it lives', () => {
    it('is a file of the Git directory of the clone, outside the working tree, in a folder of its own', async () => {
      expect(path).toBe(join(sandbox.gitDir, 'saasfoundry', MACHINE_STORE_DIR, MACHINE_STORE_FILE))
      expect(MACHINE_STORE_DIR).toBe('ci-machines')
      expect(MACHINE_STORE_FILE).toBe('machines.json')
    })

    // the saasfoundry folder of the Git directory is shared (the delegation ledger and the queue keep their files there): a feature that tightens its
    // mode would take it from the others, and one that does not could not promise that its own file sits in a folder only its owner enters
    it('creates its own folder 0700 and leaves the mode of the shared folder as it found it', async () => {
      if (!POSIX) return
      const shared = join(sandbox.gitDir, 'saasfoundry')
      mkdirSync(shared, { recursive: true, mode: 0o755 })
      chmodSync(shared, 0o755)
      await writeMachineStore(path, store())
      expect(statSync(shared).mode & 0o777).toBe(0o755)
      expect(statSync(join(shared, MACHINE_STORE_DIR)).mode & 0o777).toBe(0o700)
      expect(statSync(path).mode & 0o777).toBe(0o600)
    })

    it('is the same one from a folder of the checkout: the common directory, not the folder the command runs from', async () => {
      const inside = join(sandbox.root, 'packages', 'api')
      mkdirSync(inside, { recursive: true })
      expect(await machineStorePath(inside)).toBe(path)
    })

    it('does not exist outside a Git checkout', async () => {
      const plain = join(tmpdir(), `sf-no-git-${process.pid}-${Date.now()}`)
      mkdirSync(plain, { recursive: true })
      try {
        expect(await machineStorePath(plain)).toBeUndefined()
      } finally {
        rmSync(plain, { recursive: true, force: true })
      }
    })
  })

  describe('writing it', () => {
    it('writes a file only its owner reads, in a directory only its owner enters', async () => {
      await writeMachineStore(path, store())
      if (POSIX) {
        expect(statSync(path).mode & 0o777).toBe(0o600)
        expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700)
      }
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ v: 1, machines: { 'mac-mini': { ssh: ALIAS } } })
    })

    it('holds no absolute path of the computer', async () => {
      await writeMachineStore(path, store({ 'mac-mini': { ssh: ALIAS, sites: { blog: 'https://example.com/health' } } }))
      const text = readFileSync(path, 'utf8')
      expect(text).not.toContain(sandbox.root)
      expect(text).not.toContain(tmpdir())
    })

    it('leaves no temporary file beside it, and replaces the file whole', async () => {
      await writeMachineStore(path, store())
      await writeMachineStore(path, store({ 'mac-mini': { ssh: 'builder-two' } }))
      expect(readdirSync(join(path, '..'))).toEqual([MACHINE_STORE_FILE])
      expect(JSON.parse(readFileSync(path, 'utf8')).machines['mac-mini'].ssh).toBe('builder-two')
    })

    it('refuses to write through a link at the place of the file, and leaves the target as it was', async () => {
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
      const target = join(sandbox.root, 'elsewhere.json')
      writeFileSync(target, 'untouched')
      symlinkSync(target, path)
      await expect(writeMachineStore(path, store())).rejects.toBeInstanceOf(MachineStoreError)
      expect(readFileSync(target, 'utf8')).toBe('untouched')
      expect(lstatSync(path).isSymbolicLink()).toBe(true)
    })

    it('refuses to write when the directory is a link', async () => {
      const real = join(sandbox.root, 'real-dir')
      mkdirSync(real)
      symlinkSync(real, join(sandbox.gitDir, 'saasfoundry'))
      await expect(writeMachineStore(path, store())).rejects.toBeInstanceOf(MachineStoreError)
      expect(readdirSync(real)).toEqual([])
    })

    it('refuses to write when its own folder is a link, and to read through it', async () => {
      const real = join(sandbox.root, 'real-own-dir')
      mkdirSync(real)
      mkdirSync(join(sandbox.gitDir, 'saasfoundry'), { recursive: true })
      symlinkSync(real, join(sandbox.gitDir, 'saasfoundry', MACHINE_STORE_DIR))
      await expect(writeMachineStore(path, store())).rejects.toBeInstanceOf(MachineStoreError)
      await expect(updateMachineLocal(path, 'mac-mini', () => ({ ssh: ALIAS }))).rejects.toBeInstanceOf(MachineStoreError)
      expect(readdirSync(real)).toEqual([])
      expect((await readMachineStore(path)).ok).toBe(false)
    })

    it('never writes what the reader would refuse', async () => {
      await expect(writeMachineStore(path, store({ 'mac-mini': { ssh: '-oProxyCommand=x' } }))).rejects.toBeInstanceOf(MachineStoreError)
      await expect(writeMachineStore(path, store({ 'a.b': { ssh: ALIAS } }))).rejects.toBeInstanceOf(MachineStoreError)
      expect(() => statSync(path)).toThrow()
    })

    it('says what is wrong without echoing the alias', async () => {
      const bad = 'user@host.example.com extra'
      const error = await writeMachineStore(path, store({ 'mac-mini': { ssh: bad } })).catch((caught: Error) => caught)
      expect(error).toBeInstanceOf(MachineStoreError)
      expect((error as Error).message).not.toContain('host.example.com')
      expect((error as Error).message).not.toContain('user@')
    })
  })

  describe('reading it', () => {
    it('is empty when nothing was kept', async () => {
      expect(await readMachineStore(path)).toEqual({ ok: true, exists: false, store: { v: 1, machines: {} } })
    })

    it('gives back what was written', async () => {
      const kept = store({ 'mac-mini': { ssh: ALIAS, sites: { blog: 'https://example.com/health', shop: 'http://192.0.2.10:8080/' } } })
      await writeMachineStore(path, kept)
      expect(await readMachineStore(path)).toEqual({ ok: true, exists: true, store: kept })
    })

    it('refuses a link, and does not read what it points to', async () => {
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
      const target = join(sandbox.root, 'elsewhere.json')
      writeFileSync(target, JSON.stringify(store()), { mode: 0o600 })
      symlinkSync(target, path)
      const reading = await readMachineStore(path)
      expect(reading.ok).toBe(false)
    })

    it('refuses a file that is not a regular file', async () => {
      mkdirSync(path, { recursive: true })
      expect((await readMachineStore(path)).ok).toBe(false)
    })

    const onPosix = POSIX ? it : it.skip
    onPosix('refuses a file that others can read, and says to restrict it', async () => {
      await writeMachineStore(path, store())
      chmodSync(path, 0o644)
      const reading = await readMachineStore(path)
      expect(reading.ok).toBe(false)
      expect(reading.ok ? '' : reading.problem).toMatch(/chmod 600/)
    })

    it('refuses a file that is not JSON, without echoing it', async () => {
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(path, 'secret-looking text {', { mode: 0o600 })
      const reading = await readMachineStore(path)
      expect(reading.ok).toBe(false)
      expect(JSON.stringify(reading)).not.toContain('secret-looking')
    })

    it('refuses a file that is too large to be a store', async () => {
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(path, `${' '.repeat(300 * 1024)}{}`, { mode: 0o600 })
      expect((await readMachineStore(path)).ok).toBe(false)
    })

    const invalid: Array<[string, unknown]> = [
      ['not an object', []],
      ['another version', { v: 2, machines: {} }],
      ['no version', { machines: {} }],
      ['a key it does not know', { v: 1, machines: {}, token: 'x' }],
      ['machines that is a list', { v: 1, machines: [] }],
      ['a label that is an address', { v: 1, machines: { '10.0.0.1': { ssh: ALIAS } } }],
      ['a label with a dot', { v: 1, machines: { 'a.b': { ssh: ALIAS } } }],
      ['a machine that is not an object', { v: 1, machines: { 'mac-mini': 'x' } }],
      ['a machine with a key it does not know', { v: 1, machines: { 'mac-mini': { ssh: ALIAS, password: 'x' } } }],
      ['an alias that starts with a dash', { v: 1, machines: { 'mac-mini': { ssh: '-oProxyCommand=x' } } }],
      ['an alias with a space', { v: 1, machines: { 'mac-mini': { ssh: 'a b' } } }],
      ['an alias that is not a string', { v: 1, machines: { 'mac-mini': { ssh: 5 } } }],
      ['a site that is not a label', { v: 1, machines: { 'mac-mini': { sites: { 'blog.example.com': 'https://example.com/' } } } }],
      ['a site address with credentials', { v: 1, machines: { 'mac-mini': { sites: { blog: 'https://user:pass@example.com/' } } } }],
      ['a site address that is not http', { v: 1, machines: { 'mac-mini': { sites: { blog: 'ftp://example.com/' } } } }],
      ['sites that is a list', { v: 1, machines: { 'mac-mini': { sites: [] } } }],
      ['an analysis with a key it does not know', { v: 1, machines: { 'mac-mini': { analysis: { at: '2026-12-22T10:00:00Z', raw: 'x' } } } }]
    ]
    it.each(invalid)('refuses a store with %s', async (_name, content) => {
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(path, JSON.stringify(content), { mode: 0o600 })
      expect((await readMachineStore(path)).ok).toBe(false)
    })

    it('refuses too many machines or too many sites', async () => {
      const many = Object.fromEntries(Array.from({ length: 65 }, (_unused, index) => [`m${index}`, { ssh: ALIAS }]))
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(path, JSON.stringify({ v: 1, machines: many }), { mode: 0o600 })
      expect((await readMachineStore(path)).ok).toBe(false)
      const sites = Object.fromEntries(Array.from({ length: 33 }, (_unused, index) => [`s${index}`, 'https://example.com/']))
      writeFileSync(path, JSON.stringify({ v: 1, machines: { 'mac-mini': { sites } } }), { mode: 0o600 })
      expect((await readMachineStore(path)).ok).toBe(false)
    })
  })

  describe('keyed by label', () => {
    it('finds a machine without regard to the case of its label, as the manifest does', () => {
      const kept = store({ 'mac-mini': { ssh: ALIAS } })
      expect(machineLocalOf(kept, 'Mac-Mini')).toEqual({ ssh: ALIAS })
      expect(machineLocalOf(kept, 'builder')).toBeUndefined()
    })

    it('updates one machine and keeps the others', async () => {
      await writeMachineStore(path, store({ 'mac-mini': { ssh: ALIAS }, builder: { ssh: 'builder-two' } }))
      await updateMachineLocal(path, 'Mac-Mini', (current) => ({ ...current, sites: { blog: 'https://example.com/health' } }))
      const reading = await readMachineStore(path)
      expect(reading.ok && reading.store.machines).toEqual({ 'mac-mini': { ssh: ALIAS, sites: { blog: 'https://example.com/health' } }, builder: { ssh: 'builder-two' } })
    })

    it('refuses to update a store that does not hold, and leaves it as it is', async () => {
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(path, '{ nope', { mode: 0o600 })
      await expect(updateMachineLocal(path, 'mac-mini', () => ({ ssh: ALIAS }))).rejects.toBeInstanceOf(MachineStoreError)
      expect(readFileSync(path, 'utf8')).toBe('{ nope')
    })

    // #1421: what a clone keeps of a machine goes with the machine, and nothing else of the store does
    describe('forgetting one', () => {
      it('removes the alias, the sites and the analysis of one machine, whatever the case of its label, and keeps the others', async () => {
        await writeMachineStore(path, store({ 'mac-mini': { ssh: ALIAS, sites: { blog: 'https://example.com/health' } }, builder: { ssh: 'builder-two' } }))
        expect(await removeMachineLocal(path, 'Mac-Mini')).toBe(true)
        const reading = await readMachineStore(path)
        expect(reading.ok && reading.store.machines).toEqual({ builder: { ssh: 'builder-two' } })
        expect(POSIX ? statSync(path).mode & 0o777 : 0o600).toBe(0o600)
      })

      it('says nothing was removed for a machine the store does not keep, and does not write the store', async () => {
        await writeMachineStore(path, store())
        const before = readFileSync(path, 'utf8')
        expect(await removeMachineLocal(path, 'builder')).toBe(false)
        expect(readFileSync(path, 'utf8')).toBe(before)
      })

      it('says nothing was removed when there is no store yet, and creates none', async () => {
        expect(await removeMachineLocal(path, 'mac-mini')).toBe(false)
        expect((await readMachineStore(path)).ok).toBe(true)
      })

      it('leaves a store with no machine in it when it was the last one', async () => {
        await writeMachineStore(path, store())
        expect(await removeMachineLocal(path, 'mac-mini')).toBe(true)
        const reading = await readMachineStore(path)
        expect(reading.ok && reading.store).toEqual({ v: MACHINE_STORE_VERSION, machines: {} })
      })

      it('refuses a store that does not hold, says nothing was removed, and leaves it as it is', async () => {
        mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
        writeFileSync(path, '{ nope', { mode: 0o600 })
        const error = await removeMachineLocal(path, 'mac-mini').catch((caught: Error) => caught)
        expect(error).toBeInstanceOf(MachineStoreError)
        expect((error as Error).message).toContain('nothing was removed from this clone')
        expect(readFileSync(path, 'utf8')).toBe('{ nope')
      })

      it('takes the same lock as every other change of the store: several removals at once leave the others', async () => {
        const labels = Array.from({ length: 8 }, (_unused, index) => `box-${index}`)
        await writeMachineStore(path, store(Object.fromEntries(labels.map((label) => [label, { ssh: `alias-${label}` }]))))
        await Promise.all(labels.slice(0, 4).map((label) => removeMachineLocal(path, label)))
        const reading = await readMachineStore(path)
        expect(reading.ok && Object.keys(reading.store.machines).sort()).toEqual(labels.slice(4).sort())
      })
    })

    // a label is a name, and the names of the properties of every object are names: only what the store holds under a label is found under it
    const PROTOTYPE_NAMES = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'toLocaleString']

    it.each(PROTOTYPE_NAMES)('finds nothing under %s when nothing was kept under it, and no site of that name either', (label) => {
      const kept = store({ 'mac-mini': { ssh: ALIAS, sites: { blog: 'https://example.com/health' } } })
      expect(machineLocalOf(kept, label)).toBeUndefined()
      expect(siteUrlOf(kept.machines['mac-mini'], label)).toBeUndefined()
      expect(siteUrlOf(undefined, label)).toBeUndefined()
    })

    it.each(PROTOTYPE_NAMES)('keeps and finds a machine, and a site, labelled %s', async (label) => {
      await updateMachineLocal(path, label, () => ({ ssh: ALIAS, sites: { [label.toLowerCase()]: 'https://example.com/health' } }))
      const reading = await readMachineStore(path)
      if (!reading.ok) throw new Error(reading.problem)
      expect(Object.keys(reading.store.machines)).toEqual([label.toLowerCase()])
      expect(machineLocalOf(reading.store, label)?.ssh).toBe(ALIAS)
      expect(siteUrlOf(machineLocalOf(reading.store, label), label)).toBe('https://example.com/health')
      expect(machineLocalOf(reading.store, 'builder')).toBeUndefined()
    })

    it('refuses a store that names a machine __proto__, as it refuses every name that is not a label', async () => {
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(path, '{"v":1,"machines":{"__proto__":{"ssh":"builder-one"}}}', { mode: 0o600 })
      expect((await readMachineStore(path)).ok).toBe(false)
    })
  })

  // what a command that reads a machine for minutes asks before it connects: would the result be kept? It changes nothing and holds nothing.
  describe('whether it can be written', () => {
    const lockOf = () => join(dirname(path), MACHINE_STORE_LOCK)
    const onPosix = POSIX ? it : it.skip

    it('says yes for a clone that kept nothing yet, and leaves no file and no lock in the folder it made', async () => {
      await checkMachineStoreWritable(path)
      expect(readdirSync(dirname(path))).toEqual([])
      expect(() => statSync(path)).toThrow()
    })

    it('says yes for a store that holds, and leaves it as it is', async () => {
      await writeMachineStore(path, store())
      const before = readFileSync(path, 'utf8')
      await checkMachineStoreWritable(path)
      expect(readFileSync(path, 'utf8')).toBe(before)
      expect(readdirSync(dirname(path))).toEqual([MACHINE_STORE_FILE])
    })

    it('clears a lock whose holder is gone, as a change does', async () => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(lockOf(), `${GONE_PID}:abandoned`, { mode: 0o600 })
      await checkMachineStoreWritable(path)
      expect(readdirSync(dirname(path))).toEqual([])
    })

    it('refuses a lock that is a directory, at once, and says what it is and what to do', async () => {
      mkdirSync(lockOf(), { recursive: true, mode: 0o700 })
      const { result: error, delays } = await delaysOf(() => checkMachineStoreWritable(path).catch((caught: Error) => caught))
      expect(error).toBeInstanceOf(MachineStoreError)
      expect((error as Error).message).toMatch(/^machines\.lock is not a lock file: it is a directory/)
      expect((error as Error).message).toMatch(/Remove it/)
      expect(delays).toEqual([])
      expect(statSync(lockOf()).isDirectory()).toBe(true)
    })

    it('refuses a lock another command holds once the wait is over, and takes nothing from it', async () => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(lockOf(), `${process.pid}:somebody-else`, { mode: 0o600 })
      const error = await checkMachineStoreWritable(path, { waitMs: 150 }).catch((caught: Error) => caught)
      expect(error).toBeInstanceOf(MachineStoreError)
      expect((error as Error).message).toMatch(/^the store of the machines is locked by another command/)
      expect(readFileSync(lockOf(), 'utf8')).toBe(`${process.pid}:somebody-else`)
    })

    onPosix('refuses a folder of the store that is a link, and creates nothing through it', async () => {
      const elsewhere = join(sandbox.root, 'elsewhere')
      mkdirSync(elsewhere, { mode: 0o700 })
      mkdirSync(dirname(dirname(path)), { recursive: true, mode: 0o700 })
      symlinkSync(elsewhere, dirname(path))
      const error = await checkMachineStoreWritable(path).catch((caught: Error) => caught)
      expect(error).toBeInstanceOf(MachineStoreError)
      expect((error as Error).message).toMatch(/is a link or not a folder/)
      expect(readdirSync(elsewhere)).toEqual([])
    })

    it('refuses a store that does not hold, and leaves it as it is', async () => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(path, 'not json', { mode: 0o600 })
      const error = await checkMachineStoreWritable(path).catch((caught: Error) => caught)
      expect(error).toBeInstanceOf(MachineStoreError)
      expect((error as Error).message).toMatch(/not valid JSON/)
      expect(readFileSync(path, 'utf8')).toBe('not json')
      expect(readdirSync(dirname(path))).toEqual([MACHINE_STORE_FILE])
    })
  })

  describe('several commands at once', () => {
    it('keeps every update when many run together: the read and the write of one are not interleaved with another', async () => {
      const labels = Array.from({ length: 24 }, (_unused, index) => `box-${index}`)
      await Promise.all(labels.map((label) => updateMachineLocal(path, label, () => ({ ssh: `alias-${label}` }))))
      const reading = await readMachineStore(path)
      if (!reading.ok) throw new Error(reading.problem)
      expect(Object.keys(reading.store.machines).sort()).toEqual([...labels].sort())
      for (const label of labels) expect(machineLocalOf(reading.store, label)?.ssh).toBe(`alias-${label}`)
    })

    it('keeps every update of one machine too: each change is made on what the one before it left', async () => {
      await Promise.all(
        Array.from({ length: 12 }, (_unused, index) =>
          updateMachineLocal(path, 'mac-mini', (current) => ({ ...current, sites: { ...current?.sites, [`site-${index}`]: 'https://example.com/health' } }))
        )
      )
      const reading = await readMachineStore(path)
      if (!reading.ok) throw new Error(reading.problem)
      expect(Object.keys(machineLocalOf(reading.store, 'mac-mini')?.sites ?? {})).toHaveLength(12)
    })

    it('leaves no lock behind it, and no temporary file', async () => {
      await updateMachineLocal(path, 'mac-mini', () => ({ ssh: ALIAS }))
      expect(readdirSync(dirname(path))).toEqual([MACHINE_STORE_FILE])
    })

    it('leaves no lock behind when the change throws, and keeps the store as it was', async () => {
      await writeMachineStore(path, store())
      await expect(
        updateMachineLocal(path, 'mac-mini', () => {
          throw new Error('the change failed')
        })
      ).rejects.toThrow('the change failed')
      expect(readdirSync(dirname(path))).toEqual([MACHINE_STORE_FILE])
      expect(JSON.parse(readFileSync(path, 'utf8')).machines['mac-mini'].ssh).toBe(ALIAS)
    })

    it('breaks a lock whose holder is gone, and goes on', async () => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(join(dirname(path), MACHINE_STORE_LOCK), `${GONE_PID}:abandoned`, { mode: 0o600 })
      await updateMachineLocal(path, 'mac-mini', () => ({ ssh: ALIAS }))
      expect(JSON.parse(readFileSync(path, 'utf8')).machines['mac-mini'].ssh).toBe(ALIAS)
      expect(readdirSync(dirname(path))).toEqual([MACHINE_STORE_FILE])
    })

    it('waits a bounded time for a lock that a live process holds, then says so, and breaks nothing', async () => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const lock = join(dirname(path), MACHINE_STORE_LOCK)
      writeFileSync(lock, `${process.pid}:somebody-else`, { mode: 0o600 })
      const error = await updateMachineLocal(path, 'mac-mini', () => ({ ssh: ALIAS }), { waitMs: 150 }).catch((caught: Error) => caught)
      expect(error).toBeInstanceOf(MachineStoreError)
      expect((error as Error).message).toMatch(/locked by another command/)
      expect(readFileSync(lock, 'utf8')).toBe(`${process.pid}:somebody-else`)
      expect(() => statSync(path)).toThrow()
    })

    describe('a lock that is not a held lock', () => {
      const lockOf = () => join(dirname(path), MACHINE_STORE_LOCK)
      const caught = async (waitMs?: number) => {
        const started = Date.now()
        const { result: error, delays } = await delaysOf(() =>
          updateMachineLocal(path, 'mac-mini', () => ({ ssh: ALIAS }), waitMs === undefined ? {} : { waitMs }).then(
            () => undefined,
            (thrown: Error) => thrown
          )
        )
        return { error, elapsedMs: Date.now() - started, delays }
      }

      it('clears an empty lock that is older than a few seconds, and goes on: its holder was killed before it wrote its token', async () => {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        writeFileSync(lockOf(), '', { mode: 0o600 })
        const old = new Date(Date.now() - 60_000)
        utimesSync(lockOf(), old, old)
        const { error, delays } = await caught(2000)
        expect(error).toBeUndefined()
        expect(delays).toEqual([])
        expect(JSON.parse(readFileSync(path, 'utf8')).machines['mac-mini'].ssh).toBe(ALIAS)
        expect(readdirSync(dirname(path))).toEqual([MACHINE_STORE_FILE])
      })

      it('waits for an empty lock that is a moment old, then says the store is locked: its holder may be about to write its token', async () => {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        writeFileSync(lockOf(), '', { mode: 0o600 })
        const { error, elapsedMs, delays } = await caught(200)
        expect(delays).not.toEqual([])
        expect(error).toBeInstanceOf(MachineStoreError)
        expect((error as Error).message).toMatch(/locked by another command/)
        expect(elapsedMs).toBeGreaterThanOrEqual(190)
        expect(readFileSync(lockOf(), 'utf8')).toBe('')
      })

      it('says at once, without waiting, that a lock which is a directory is not a lock file, and what to do', async () => {
        mkdirSync(lockOf(), { recursive: true, mode: 0o700 })
        const { error, delays } = await caught()
        expect(error).toBeInstanceOf(MachineStoreError)
        const message = (error as Error).message
        expect(message).toMatch(/^nothing was kept: /)
        expect(message).toMatch(/machines\.lock is not a lock file/)
        expect(message).toMatch(/directory/)
        expect(message).toMatch(/remove it/i)
        expect(message).not.toMatch(/locked by another command/)
        expect(delays).toEqual([])
        expect(statSync(lockOf()).isDirectory()).toBe(true)
        expect(() => statSync(path)).toThrow()
      })

      const onPosix = POSIX ? it : it.skip
      onPosix('says the same of a link that points nowhere, and leaves the link as it is', async () => {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        symlinkSync(join(dirname(path), 'nowhere'), lockOf())
        const { error, delays } = await caught()
        expect(error).toBeInstanceOf(MachineStoreError)
        expect((error as Error).message).toMatch(/machines\.lock is not a lock file/)
        expect((error as Error).message).toMatch(/link/)
        expect(delays).toEqual([])
        expect(lstatSync(lockOf()).isSymbolicLink()).toBe(true)
        expect(() => statSync(path)).toThrow()
      })

      it('never echoes the place of the lock outside the clone: it names the file and the folder, not an absolute path', async () => {
        mkdirSync(lockOf(), { recursive: true, mode: 0o700 })
        const { error } = await caught()
        expect((error as Error).message).not.toContain(sandbox.root)
        expect((error as Error).message).not.toContain(sandbox.gitDir)
      })
    })
  })

  describe('the address of a site', () => {
    const accepted = ['https://example.com/health', 'http://192.0.2.10:8080/', 'https://example.com', 'https://blog.example.com/ping/']
    it.each(accepted)('accepts %s', (url) => {
      expect(checkSiteUrl(url)).toEqual({ ok: true, url })
    })

    const refused: Array<[string, string]> = [
      ['another scheme', 'ftp://example.com/'],
      ['a script scheme', 'javascript:alert(1)'],
      ['credentials in it', 'https://user:pass@example.com/'],
      ['a user name in it', 'https://user@example.com/'],
      ['a query', 'https://example.com/health?token=abc'],
      ['a fragment', 'https://example.com/#x'],
      ['no host', 'https://'],
      ['a space', 'https://example.com/a b'],
      ['a line break', 'https://example.com/\nx'],
      ['a control character', 'https://example.com/\u0007'],
      ['a bidirectional override', 'https://example.com/\u202eevil'],
      ['an isolate', 'https://example.com/\u2066x'],
      ['a character that is not ASCII', 'https://exämple.com/'],
      ['a zero-width character', 'https://example.com/\u200bx'],
      ['more than 2048 characters', `https://example.com/${'a'.repeat(2048)}`],
      ['an empty string', '']
    ]
    it.each(refused)('refuses %s', (_name, url) => {
      expect(checkSiteUrl(url).ok).toBe(false)
    })

    it('says why without echoing the address', () => {
      const result = checkSiteUrl('https://user:secret-pass@example.com/')
      expect(result.ok).toBe(false)
      expect(JSON.stringify(result)).not.toContain('secret-pass')
      expect(JSON.stringify(result)).not.toContain('example.com')
    })

    it('refuses anything that is not a string', () => {
      expect(checkSiteUrl(undefined).ok).toBe(false)
      expect(checkSiteUrl(5).ok).toBe(false)
      expect(checkSiteUrl({}).ok).toBe(false)
    })
  })

  describe('what an analysis leaves in it', () => {
    it('keeps the verdict, the signals and the proposal as numbers, and nothing the machine wrote', async () => {
      const { factory } = countingFactory(fakeMachine('linux-vps'))
      const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: factory, nonce: () => NONCE })
      if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error('the analysis did not run')
      const kept = storedAnalysisOf(outcome, new Date('2026-12-22T10:00:00Z'))
      expect(kept).toMatchObject({ at: '2026-12-22T10:00:00.000Z', platform: 'linux', hosting: { verdict: 'vps-or-dedicated', signals: [] } })
      expect(kept.proposal?.commitment).toEqual(expect.objectContaining({ maxCores: expect.any(Number) }))
      const text = JSON.stringify(kept)
      for (const name of ['nginx', 'postgres', 'docker', 'example/web-app']) expect(text).not.toContain(name)

      await writeMachineStore(path, store({ 'mac-mini': { ssh: ALIAS, analysis: kept } }))
      const reading = await readMachineStore(path)
      expect(reading.ok && reading.store.machines['mac-mini'].analysis).toEqual(kept)
    })

    it('keeps what the machine measured of its own size, for a cap to be checked against: cores, total memory and the disk of the home directory', async () => {
      const { factory } = countingFactory(fakeMachine('linux-vps'))
      const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: factory, nonce: () => NONCE })
      if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error('the analysis did not run')
      const kept = storedAnalysisOf(outcome, new Date('2026-12-22T10:00:00Z'))
      expect(kept.capacity).toEqual({ cores: 4, memoryGb: 7.77, diskGb: 78.24 })
      await writeMachineStore(path, store({ 'mac-mini': { ssh: ALIAS, analysis: kept } }))
      const reading = await readMachineStore(path)
      expect(reading.ok && reading.store.machines['mac-mini'].analysis?.capacity).toEqual({ cores: 4, memoryGb: 7.77, diskGb: 78.24 })
    })

    it('reads an analysis kept before the capacity was, as one whose capacity is not known', async () => {
      const { factory } = countingFactory(fakeMachine('linux-vps'))
      const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: factory, nonce: () => NONCE })
      if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error('the analysis did not run')
      const older: Partial<StoredAnalysis> = { ...storedAnalysisOf(outcome, new Date('2026-12-22T10:00:00Z')) }
      delete older.capacity
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(path, JSON.stringify({ v: 1, machines: { 'mac-mini': { ssh: ALIAS, analysis: older } } }), { mode: 0o600 })
      const reading = await readMachineStore(path)
      expect(reading.ok && reading.store.machines['mac-mini'].analysis?.capacity).toEqual({ cores: null, memoryGb: null, diskGb: null })
    })

    it.each([
      ['a negative number of cores', { cores: -1, memoryGb: 4, diskGb: 40 }],
      ['a fraction of a core', { cores: 1.5, memoryGb: 4, diskGb: 40 }],
      ['more cores than any machine has', { cores: 100000, memoryGb: 4, diskGb: 40 }],
      ['a memory that is not a number', { cores: 4, memoryGb: '4', diskGb: 40 }],
      ['a disk of zero', { cores: 4, memoryGb: 4, diskGb: 0 }],
      ['a key this release does not list', { cores: 4, memoryGb: 4, diskGb: 40, address: 'x' }],
      ['a missing key', { cores: 4, memoryGb: 4 }],
      ['a capacity that is not an object', 4]
    ])('refuses a capacity with %s', async (_name, capacity) => {
      const { factory } = countingFactory(fakeMachine('linux-vps'))
      const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: factory, nonce: () => NONCE })
      if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error('the analysis did not run')
      const analysis = { ...storedAnalysisOf(outcome, new Date('2026-12-22T10:00:00Z')), capacity }
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writeFileSync(path, JSON.stringify({ v: 1, machines: { 'mac-mini': { ssh: ALIAS, analysis } } }), { mode: 0o600 })
      expect((await readMachineStore(path)).ok).toBe(false)
    })

    it('keeps no proposal for a machine that looks like shared hosting', async () => {
      const { factory } = countingFactory(fakeMachine('shared-cpanel'))
      const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: factory, nonce: () => NONCE })
      if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error('the analysis did not run')
      const kept = storedAnalysisOf(outcome, new Date('2026-12-22T10:00:00Z'))
      expect(kept.hosting.verdict).toBe('shared-hosting')
      expect(kept.hosting.signals).toEqual(expect.arrayContaining(['cpanel']))
      expect(kept.proposal).toBeNull()
    })

    it('says whether the window of the proposal was measured, a default, or none', async () => {
      const { factory } = countingFactory(fakeMachine('macos-mini'))
      const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: factory, nonce: () => NONCE })
      if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error('the analysis did not run')
      expect(['measured', 'default', 'none']).toContain(storedAnalysisOf(outcome, new Date('2026-12-22T10:00:00Z')).proposal?.window)
    })
  })
})
