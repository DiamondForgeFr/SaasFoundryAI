#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- a plain Node script, run as a process by the specs: CommonJS is its module system */
'use strict'

// The `gh` of the specs that run `sf ci report` through the compiled CLI (#1424). It answers `gh api --hostname <host> <endpoint>` from the file that
// FAKE_GH_STATE names, and logs each endpoint it was asked in `<state>.log`:
//
//   { "fail": "gh: Bad credentials (HTTP 401)" }                 every call fails with this on its standard error, as gh does
//   { "routes": { "repos/o/r/actions/runs": { "pages": [ {...}, {...} ] } } }
//                                                              the body of each page of a route (the first when the call asks for no page),
//                                                              or `{ "body": {...} }` for a route that has no pages; a route that is not
//                                                              listed is a 404
//
// It reaches no network, and ignores the query other than the page: the state says what the forge holds for the repository of the spec.

const fs = require('node:fs')

const endpoint = process.argv[process.argv.length - 1]
const stateFile = process.env.FAKE_GH_STATE
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
fs.appendFileSync(`${stateFile}.log`, `${endpoint}\n`)

if (typeof state.fail === 'string') {
  process.stderr.write(`${state.fail}\n`)
  process.exit(1)
}

const url = new URL(`https://forge.test/${endpoint}`)
const route = (state.routes || {})[url.pathname.slice(1)]
if (route === undefined) {
  process.stderr.write('gh: Not Found (HTTP 404)\n')
  process.exit(1)
}
const page = Number(url.searchParams.get('page') || '1')
const body = route.pages === undefined ? route.body : (route.pages[page - 1] ?? { total_count: 0, workflow_runs: [], jobs: [] })
process.stdout.write(JSON.stringify(body))
