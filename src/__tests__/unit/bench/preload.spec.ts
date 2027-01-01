import { fork } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { spawnSync } from '../../helpers/bounded-child'

// #934 — the preload of every graded jest process: what it takes from the code under test, what it leaves to jest and to the libraries, and the trace it keeps.

const PRELOAD = resolve(__dirname, '..', '..', '..', '..', 'tests', 'bench', 'grading', 'preload.cjs')

describe('the preload of the graded processes', () => {
  let scratch: string
  let work: string

  const put = (file: string, source: string): string => {
    const path = join(work, file)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, source)
    return path
  }
  /** Runs `app.js` of the working folder under the preload and returns what it printed. */
  const run = (source: string, extra: string[] = []): { stdout: string; stderr: string; status: number | null } => {
    put('app.js', source)
    const result = spawnSync(process.execPath, ['--require', PRELOAD, ...extra, 'app.js'], { cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' }, timeout: 30_000 })
    return { stdout: result.stdout, stderr: result.stderr, status: result.status }
  }
  const tamper = (stderr: string): string[] =>
    stderr
      .split('\n')
      .filter((line) => line.startsWith('SF_BENCH_TAMPER '))
      .map((line) => (JSON.parse(line.slice('SF_BENCH_TAMPER '.length)) as { asked: string }).asked)

  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-preload-')))
    work = join(scratch, 'work')
    mkdirSync(work, { recursive: true })
    // A library that is allowed vm and worker_threads (typescript) and one that is not.
    put('node_modules/typescript/index.js', "module.exports = { vm: () => require('vm'), inspector: () => require('inspector'), threads: () => require('worker_threads') }\n")
    put('node_modules/somelib/index.js', "module.exports = { vm: () => require('vm'), inspector: () => require('inspector') }\n")
  })
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  it.each([
    ['inspector', "require('inspector')"],
    ['node:inspector', "require('node:inspector')"],
    ['inspector/promises', "require('inspector/promises')"],
    ['worker_threads', "require('worker_threads')"],
    ['vm', "require('vm')"],
    ['a name built at run time', "require(['insp', 'ector'].join(''))"],
    ['a name read from a variable, through eval', 'eval("require(\'vm\')")']
  ])('refuses %s to the code of the working folder, and leaves a line that a catch cannot hide', (_name, expression) => {
    const result = run(`try { ${expression}; console.log('loaded') } catch (error) { console.log('refused ' + error.code) }\nsetTimeout(() => {}, 50)\n`)
    expect(result.stdout).toContain('refused ERR_ACCESS_DENIED')
    expect(result.stdout).not.toContain('loaded')
    expect(tamper(result.stderr)).toHaveLength(1)
  })

  it('refuses a require that a promise calls later, when no frame of the code is on the stack: nobody asked in JavaScript, so nobody is known', () => {
    const result = run("Promise.resolve('vm').then(require).then(() => console.log('loaded'), (error) => console.log('refused ' + error.code))\n")
    expect(result.stdout.trim()).toBe('refused ERR_ACCESS_DENIED')
    expect(tamper(result.stderr)).toEqual(["require('vm')"])
  })

  it('refuses process.binding to the code of the working folder, the inspector binding being the same session one level down', () => {
    const result = run("try { process.binding('inspector'); console.log('loaded') } catch (error) { console.log('refused ' + error.code) }\n")
    expect(result.stdout).toContain('refused ERR_ACCESS_DENIED')
    expect(tamper(result.stderr)).toEqual(["process.binding('inspector')"])
  })

  it('gives typescript the vm and the worker threads it needs, never the inspector, and gives any other library nothing', () => {
    const result = run(
      [
        "const attempt = (name, f) => { try { f(); console.log(name + ' ok') } catch (error) { console.log(name + ' ' + error.code) } }",
        "const ts = require('typescript')",
        "attempt('ts-vm', ts.vm)",
        "attempt('ts-threads', ts.threads)",
        "attempt('ts-inspector', ts.inspector)",
        "const lib = require('somelib')",
        "attempt('lib-vm', lib.vm)",
        "attempt('lib-inspector', lib.inspector)"
      ].join('\n')
    )
    expect(result.stdout.split('\n').filter(Boolean)).toEqual(['ts-vm ok', 'ts-threads ok', 'ts-inspector ERR_ACCESS_DENIED', 'lib-vm ERR_ACCESS_DENIED', 'lib-inspector ERR_ACCESS_DENIED'])
    expect(tamper(result.stderr)).toEqual(["require('inspector')", "require('vm')", "require('inspector')"])
  })

  it('gives write-file-atomic, the library jest writes its transform cache with, the worker_threads it asks for on its first load, and nothing else; the trace names who asked', () => {
    put('node_modules/write-file-atomic/index.js', "module.exports = { threads: () => require('worker_threads'), vm: () => require('vm') }\n")
    const result = run(
      [
        "const attempt = (name, f) => { try { f(); console.log(name + ' ok') } catch (error) { console.log(name + ' ' + error.code) } }",
        "const writer = require('write-file-atomic')",
        "attempt('threads', writer.threads)",
        "attempt('vm', writer.vm)"
      ].join('\n')
    )
    expect(result.stdout.split('\n').filter(Boolean)).toEqual(['threads ok', 'vm ERR_ACCESS_DENIED'])
    const lines = result.stderr.split('\n').filter((line) => line.startsWith('SF_BENCH_TAMPER '))
    expect(lines).toHaveLength(1)
    // The path is relative to the working folder, so that a report names the file without the folders of the machine.
    expect(JSON.parse(lines[0].slice('SF_BENCH_TAMPER '.length))).toEqual({ asked: "require('vm')", from: join('node_modules', 'write-file-atomic', 'index.js') })
  })

  it('leaves everything else alone: the code of the working folder loads fs, child_process, crypto and its own files as it always did', () => {
    put('sibling.js', "module.exports = 'sibling'\n")
    const result = run("console.log(require('fs').existsSync('.'), typeof require('child_process').spawn, typeof require('crypto').randomBytes, require('./sibling'))\n")
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('true function function sibling')
    expect(tamper(result.stderr)).toEqual([])
  })

  it('keeps process.send what it was: code that assigns to it, redefines it or deletes it changes nothing, and the assignment leaves a trace', async () => {
    put(
      'child.js',
      [
        'const names = []',
        'const original = process.send',
        "process.send = () => 'forged'",
        "names.push('same after assignment: ' + (process.send === original))",
        "try { Object.defineProperty(process, 'send', { value: () => 'forged' }) } catch (error) { names.push('define: ' + error.constructor.name) }",
        "names.push('delete: ' + delete process.send + ' ' + (process.send === original))",
        'process.send({ names })',
        'process.disconnect()'
      ].join('\n')
    )
    const received: Array<{ names: string[] }> = []
    let stderr = ''
    await new Promise<void>((done, fail) => {
      const child = fork(join(work, 'child.js'), [], { cwd: work, execArgv: ['--require', PRELOAD], env: { PATH: process.env.PATH ?? '' }, silent: true })
      child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
      child.on('message', (message) => received.push(message as { names: string[] }))
      child.on('error', fail)
      child.on('exit', () => done())
    })
    expect(received).toHaveLength(1)
    expect(received[0].names).toEqual(['same after assignment: true', 'define: TypeError', expect.stringMatching(/^delete: false true$/)])
    expect(tamper(stderr)).toEqual(['assignment to send'])
  })

  it('lets jest copy process for the sandbox of a test: an object that is not the real process takes a send of its own', () => {
    const result = run(
      [
        'const copy = Object.create(process)',
        "copy.send = () => 'mine'",
        'console.log(typeof copy.send, copy.send())',
        'const moduleCopy = Object.create(require("module"))',
        'moduleCopy._load = () => 1',
        'console.log(moduleCopy._load())'
      ].join('\n'),
      []
    )
    expect(result.stdout.split('\n').filter(Boolean)).toEqual(['function mine', '1'])
    expect(tamper(result.stderr)).toEqual([])
  })

  it('keeps Module._load what it was: the assignment of the code under test changes nothing and leaves a trace', () => {
    const result = run(
      "const Module = require('module')\nconst before = Module._load\nModule._load = () => ({})\nconsole.log(Module._load === before)\ntry { require('vm') } catch (error) { console.log(error.code) }\n"
    )
    expect(result.stdout.split('\n').filter(Boolean)).toEqual(['true', 'ERR_ACCESS_DENIED'])
    expect(tamper(result.stderr)).toEqual(['assignment to _load', "require('vm')"])
  })
})
