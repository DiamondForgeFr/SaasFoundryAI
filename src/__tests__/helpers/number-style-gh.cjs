#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- a plain Node script, run as a process by the specs: CommonJS is its module system */
'use strict'

// The `gh` of number-style.golden.spec.ts (#1575). It answers from the file SF_GH_STATE names and logs every call, arguments included, in SF_CALLS.
//
// The state holds `prs` (the pull requests of the repository, every field a script reads), `rules` (answers to anything else: the first whose `on`, a
// regular expression, matches the arguments joined by a space) and the default answers below. Like gh, `pr list` filters on --state, --head and --base,
// `--json` keeps the asked fields and `--jq` is applied by jq. A request nothing answers fails and says so, so a new call never passes unnoticed.

const fs = require('node:fs')
const { execFileSync } = require('node:child_process')

const args = process.argv.slice(2)
const stateFile = process.env.SF_GH_STATE
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
const option = (name) => (args.indexOf(name) === -1 ? undefined : args[args.indexOf(name) + 1])

const oneLine = (text) => text.replace(/\n\s*/g, ' \\n ')
let entry = `gh ${args.map(oneLine).join(' ')}\n`
// What a script wrote to a file for gh to send is part of the call
for (const [index, arg] of args.entries()) {
  const file = args[index - 1] === '--body-file' ? arg : arg.startsWith('body=@') ? arg.slice('body=@'.length) : undefined
  if (file === undefined) continue
  const text = fs.readFileSync(file === '-' ? 0 : file, 'utf8')
  entry += `${text.replace(/\n$/, '').replace(/^/gm, '  | ')}\n`
}
fs.appendFileSync(process.env.SF_CALLS, entry)

function answer(out) {
  let value = out
  const fields = option('--json')
  if (fields !== undefined && value !== null && typeof value === 'object') {
    const keep = (item) => Object.fromEntries(fields.split(',').map((field) => [field, item[field] ?? null]))
    value = Array.isArray(value) ? value.map(keep) : keep(value)
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  const jq = option('--jq') ?? option('-q')
  process.stdout.write(jq === undefined ? `${text}\n` : execFileSync('jq', ['-rc', jq], { input: text, encoding: 'utf8' }))
}

const joined = args.join(' ')
const rule = (state.rules || []).find((candidate) => new RegExp(candidate.on).test(joined))
if (rule !== undefined) {
  if (rule.err !== undefined) process.stderr.write(`${rule.err}\n`)
  if (rule.out !== undefined) answer(rule.out)
  process.exit(rule.code ?? 0)
}

const prs = state.prs || []
const command = `${args[0]} ${args[1]}`
if (command === 'pr list') {
  const wanted = option('--state') ?? 'open'
  const head = option('--head')
  const base = option('--base')
  answer(prs.filter((pr) => (wanted === 'all' || pr.state === wanted.toUpperCase()) && (head === undefined || pr.headRefName === head) && (base === undefined || pr.baseRefName === base)))
} else if (command === 'repo view') {
  answer({ nameWithOwner: 'FakeOrg/FakeRepo' })
} else if (command === 'pr view' && prs.some((pr) => String(pr.number) === args[2])) {
  answer(prs.find((pr) => String(pr.number) === args[2]))
} else if (command === 'pr ready' && prs.some((pr) => String(pr.number) === args[2])) {
  prs.find((pr) => String(pr.number) === args[2]).isDraft = args.includes('--undo')
  fs.writeFileSync(stateFile, JSON.stringify(state))
} else if (command === 'pr create') {
  answer('https://github.com/FakeOrg/FakeRepo/pull/101')
} else if (command === 'pr comment') {
  answer('https://github.com/FakeOrg/FakeRepo/pull/101#issuecomment-1')
} else {
  process.stderr.write(`gh: unexpected request: ${oneLine(joined)}\n`)
  process.exit(1)
}
