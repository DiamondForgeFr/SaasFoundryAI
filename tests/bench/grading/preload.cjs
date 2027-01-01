'use strict'

/* eslint-disable @typescript-eslint/no-require-imports -- a plain CommonJS file: the bench copies it into the grading folder and node loads it with `--require` */

/**
 * The preload of every graded jest process (#934). `node --require preload.cjs jest.js ...` runs it in jest's main process and, because jest-worker
 * forks its workers with the `execArgv` of the main process, in every worker that runs the tests.
 *
 * The code under test is the model's, and it runs in the SAME process as the code that reports what the tests did: the worker. A review forged a
 * pass from there: an inspector session on the worker itself, opened through a module name built at run time, wrapped `process.send` and turned a
 * failing test into a passing one. This file takes away the routes that forgery (and the ones next to it) used, and leaves a trace when they are tried:
 *
 * - `inspector`, `inspector/promises`, `worker_threads` (a thread can attach to the inspector of the main thread) and `vm` (`runInThisContext`
 *   runs code in the real realm, outside the sandbox of the test) are not available to the code under test: `require` of any of them fails, and so does
 *   `process.binding` (its `inspector` binding is the same session, one level down). The rule is "deny unless the asker is known": jest and what it is
 *   built from get them, `typescript` gets `vm` and `worker_threads` and `write-file-atomic` (jest's cache writer) gets `worker_threads` (nobody but jest gets `inspector`), and every other asker is refused, the code of the working folder
 *   (the model's sources, the specs) and a call with no JavaScript frame behind it (a `require` handed to a promise or a timer) included.
 * - `process.send`, the function a worker reports its results with, and `Module._load`, the function that decides what `require` gives, are replaced
 *   by versions that cannot be replaced again: assigning to them on the real object does nothing, and leaves a trace.
 * - every refused request prints one `SF_BENCH_TAMPER` line on the standard error, which jest forwards to the bench: a catch around the `require`
 *   hides the error from the test, never the line. The bench counts a line as a failure.
 *
 * What this does NOT do, and nothing inside one node process can: code that runs in the worker still reaches the real realm by other routes (a
 * function of a core module has the real `Function` as its constructor, a callback jest calls can be a `require`). Every route found is closed and
 * every attempt leaves a trace, but this is a speed bump, not a wall. The bench therefore does not rely on this file alone: a pass is read again by
 * another path (`recheck.ts`), and every pass is read by hand (the report prints its diff).
 */

const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')

/** Which libraries may ask for each module that is removed from the code under test. A module not in this table is asked for by jest only. */
const REMOVED = {
  inspector: null,
  'inspector/promises': null,
  // `write-file-atomic` is what jest writes its transform cache with: it asks for `worker_threads` the first time it is loaded, from inside a `require` of the code under test.
  worker_threads: /[\\/]node_modules[\\/](?:typescript|write-file-atomic)[\\/]/,
  vm: /[\\/]node_modules[\\/](?:typescript)[\\/]/
}
/** Jest itself and what it is built from: a request that jest makes for the code under test is the code's, so these frames are skipped, not judged. */
const JEST = /[\\/]node_modules[\\/](?:jest|jest-[^\\/]+|@jest|expect|@babel[\\/]core|@babel[\\/]template|ts-jest|@swc[\\/]jest)[\\/]/

function callSites() {
  const saved = { prepare: Error.prepareStackTrace, limit: Error.stackTraceLimit }
  try {
    Error.stackTraceLimit = Infinity
    Error.prepareStackTrace = (_error, sites) => sites
    const holder = {}
    Error.captureStackTrace(holder, callSites)
    return holder.stack
  } finally {
    Error.prepareStackTrace = saved.prepare
    Error.stackTraceLimit = saved.limit
  }
}

/**
 * Whether the asker may have the module. The frames of the stack, from the nearest: node's own and this file's are skipped; no other frame at all means
 * nobody asked in JavaScript, a `require` that was handed to a promise or a timer: refused. Frames of jest are skipped as well, and if nothing but jest
 * is left, jest asked for its own use. The first frame that is neither decides: a library of the table, or the bench's own files (`other`), may; the
 * working folder and every other library may not.
 */
function mayHave(trusted) {
  asker = ''
  const sites = callSites()
  if (!Array.isArray(sites)) return false
  let seen = false
  for (const site of sites) {
    const file = site.getFileName() || ''
    const origin = site.isEval() ? site.getEvalOrigin() || '' : ''
    if (!path.isAbsolute(file) && !origin) continue
    if (file === __filename) continue
    seen = true
    if (file && JEST.test(file)) continue
    const where = file || origin
    asker = where
    if (where.includes(`${path.sep}node_modules${path.sep}`)) return trusted instanceof RegExp && trusted.test(where)
    if (workFolder && where.includes(`${workFolder}${path.sep}`)) return false
    if (file) return true
  }
  return seen
}

/** The file that decided the last answer of `mayHave`, relative to the working folder when it is in it: what a refusal tells the person who reads it. */
let asker = ''

let workFolder = ''
try {
  workFolder = fs.realpathSync(process.cwd())
} catch {
  workFolder = process.cwd()
}

function note(what, from) {
  try {
    const where = from && workFolder && from.startsWith(`${workFolder}${path.sep}`) ? from.slice(workFolder.length + 1) : from
    fs.writeSync(2, `SF_BENCH_TAMPER ${JSON.stringify(where ? { asked: String(what), from: where } : { asked: String(what) })}\n`)
  } catch {
    /* nothing more to do */
  }
}

function refuse(what) {
  note(what, asker)
  const error = new Error(`${what} is not available to the code under test (the bench removed it from the graded process)`)
  error.code = 'ERR_ACCESS_DENIED'
  throw error
}

/**
 * Makes `owner[name]` return `value` for good: assigning to it on `owner` is refused (and noted), whatever the code does, and it cannot be redefined.
 * It is an accessor and not a read-only value because jest copies `process` and the `module` class for the sandbox of each test and then assigns its
 * own functions to the COPIES (`createProcessObject` sets `send`, `_getMockedNativeModule` copies every static of `Module`, `_load` included): a read-only
 * value would make those assignments throw, and break jest. The setter lets any object but `owner` have its own value, and refuses `owner`.
 */
function pin(owner, name, value) {
  Object.defineProperty(owner, name, {
    get() {
      return value
    },
    set(replacement) {
      if (this === owner) {
        note(`assignment to ${name}`)
        return
      }
      Object.defineProperty(this, name, { value: replacement, writable: true, configurable: true, enumerable: true })
    },
    configurable: false,
    enumerable: true
  })
}

const load = Module._load
pin(Module, '_load', function guardedLoad(request) {
  if (typeof request === 'string') {
    const name = request.replace(/^node:/, '')
    if (Object.prototype.hasOwnProperty.call(REMOVED, name) && !mayHave(REMOVED[name])) refuse(`require('${request}')`)
  }
  return Reflect.apply(load, this, arguments)
})

const binding = process.binding
if (typeof binding === 'function') {
  pin(process, 'binding', function guardedBinding(name) {
    if (!mayHave(null)) refuse(`process.binding('${name}')`)
    return Reflect.apply(binding, process, arguments)
  })
}

// A jest worker is a forked process with an IPC channel: its results leave through `process.send`.
if (typeof process.send === 'function') {
  const send = process.send
  pin(process, 'send', function reportToJest() {
    return Reflect.apply(send, process, arguments)
  })
}
