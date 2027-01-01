'use strict'

/* eslint-disable @typescript-eslint/no-require-imports -- a plain CommonJS file: the bench copies it into the grading folder and jest loads it with `require` */

/**
 * The jest runner of every graded test run (#934). Jest runs the tests of a single file, or a fast run, in the process of jest
 * itself ("in band"). The code under test would then share a process with the reporter that tells the bench what passed: it could
 * hook `process.exit`, open an inspector session on itself or replace a function of the reporter, and the verdict would be its own.
 *
 * This runner is the default one with one difference: it never runs in band. The tests run in jest-worker child processes, and
 * the reporter (see `reporter.cjs`) stays in the main process, where no test code runs. The bench copies this file into the
 * `grading` folder of the grading root before jest starts, and the sandbox profile lets the graded command read that folder and
 * never write it.
 */

const { dirname } = require('node:path')

// The jest-runner of the jest that is running: the one next to its binary, or the one of the grading folder.
const looksFrom = [process.argv[1] ? dirname(process.argv[1]) : process.cwd(), process.cwd()]
const { default: TestRunner } = require(require.resolve('jest-runner', { paths: looksFrom }))

module.exports = class WorkerOnlyTestRunner extends TestRunner {
  async runTests(tests, watcher, options) {
    return super.runTests(tests, watcher, { ...options, serial: false })
  }
}
