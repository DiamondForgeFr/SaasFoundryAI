import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { analyzeMachine } from '../../../ci/machine/analysis'
import {
  MACHINE_STORE_FILE,
  MACHINE_STORE_VERSION,
  MachineStoreError,
  checkSiteUrl,
  machineLocalOf,
  machineStorePath,
  readMachineStore,
  storedAnalysisOf,
  updateMachineLocal,
  writeMachineStore,
  type MachineStore
} from '../../../ci/machine/store'
import { reportSandbox, withoutGitEnv, type ReportSandbox } from '../../helpers/report-sandbox'
import { countingFactory, fakeMachine, NONCE } from './fake-machine'

// #1420 (FR-CIP-006, AC-3) — what a lent machine keeps on the developer's computer and never in the repository: the SSH alias, the address of a
// protected site and the last analysis, in the Git directory of the clone. The file is private (0600 in a 0700 directory), is never written through a
// link, holds no absolute path, and is read strictly: a store that does not hold is refused, never half-read.

const ALIAS = 'builder-one'
const POSIX = process.platform !== 'win32'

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
    it('is a file of the Git directory of the clone, outside the working tree', async () => {
      expect(path).toBe(join(sandbox.gitDir, 'saasfoundry', MACHINE_STORE_FILE))
      expect(MACHINE_STORE_FILE).toBe('ci-machines.json')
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
