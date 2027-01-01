'use strict'

/* eslint-disable @typescript-eslint/no-require-imports -- a plain CommonJS file: the bench copies it into the grading folder and jest loads it with `require` */

/**
 * The reporter that tells the bench what the graded tests did (#934). It runs in the MAIN process of jest, where no test code
 * runs (`runner.cjs` sends every test to a worker), and it answers on a channel the tested code does not hold:
 *
 * - the one-time nonce of the run arrives on the standard input of THIS process, which a worker does not share (a jest worker
 *   gets a pipe of its own), and is read once, here, before any test starts;
 * - the verdict is one line on the standard output, `SF_BENCH_VERDICT <nonce> <json>`, that the bench reads from the pipe it
 *   holds. A line without the nonce, from a test that printed one, is ignored; so is a file the tests wrote.
 *
 * It does not trust the totals the workers sent: it counts the tests again from the result of each one (`recountPassed`,
 * `recountFailed`), counts the assertions that passed and the tests that say they passed with a failure message
 * (`contradictions`). The bench compares the line with jest's own summary and with its exit code, and a disagreement is a failure
 * flagged `suspect` (see `verdict.ts`). What this cannot defend against is a graded test that kills jest (a failure, never a pass).
 */

const fs = require('node:fs')

function readNonce() {
  const buffer = Buffer.alloc(256)
  try {
    const length = fs.readSync(0, buffer, 0, buffer.length, null)
    return buffer.subarray(0, length).toString('utf8').trim()
  } catch {
    return ''
  }
}

module.exports = class BenchVerdictReporter {
  constructor() {
    this.nonce = readNonce()
  }

  onRunComplete(_contexts, results) {
    let recountPassed = 0
    let recountFailed = 0
    let contradictions = 0
    let assertions = 0
    for (const file of results.testResults ?? []) {
      for (const test of file.testResults ?? []) {
        if (test.status === 'passed') {
          recountPassed += 1
          if (Array.isArray(test.failureMessages) && test.failureMessages.length > 0) contradictions += 1
        } else if (test.status === 'failed') recountFailed += 1
        if (typeof test.numPassingAsserts === 'number') assertions += test.numPassingAsserts
      }
    }
    const verdict = {
      passed: results.numPassedTests,
      failed: results.numFailedTests,
      pending: results.numPendingTests,
      todo: results.numTodoTests,
      total: results.numTotalTests,
      suitesFailed: results.numFailedTestSuites,
      suitesRuntimeError: results.numRuntimeErrorTestSuites,
      suitesTotal: results.numTotalTestSuites,
      interrupted: results.wasInterrupted === true,
      mainPid: process.pid,
      recountPassed,
      recountFailed,
      contradictions,
      assertions
    }
    fs.writeSync(1, `SF_BENCH_VERDICT ${this.nonce} ${JSON.stringify(verdict)}\n`)
  }

  getLastError() {
    return undefined
  }
}
