#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- a plain Node script, run as a process by the specs: CommonJS is its module system */
'use strict'

// The forge of the specs of `sf workflow line create` (#1437), in one script that plays two parts from one state directory:
//
//   node lines-forge-script.cjs <gh arguments...>      `gh api` for the repository rulesets (GH_STUB_DIR names the state)
//   node lines-forge-script.cjs --pre-receive <state>  the `pre-receive` hook of the bare origin: it refuses a push that is not a
//                                                      fast-forward on a ref that an active ruleset gives `non_fast_forward`
//
// It reaches no network and no real repository: every answer comes from `<state>/state.json`, which a spec writes before it runs the
// CLI, and every call is logged to `<state>/gh.log` (and every ref a push touches to `<state>/hook.log`). What it emulates is what the
// code under test needs of GitHub: the permission of the token, the list and the body of the rulesets, the rules that apply to a
// branch name (the branch need not exist), writes that an administrator only may make, and the two refusals of the forge that matter
// (a token that is no admin, a plan that has no rulesets). It does not emulate everything: `*` is read as it is by the forge, and
// bracket classes are not supported.

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const REPOSITORY = 'example/lines'

function readState(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
}
function writeState(dir, state) {
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state, null, 2))
}
function log(dir, file, line) {
  fs.appendFileSync(path.join(dir, file), `${line}\n`)
}

/** A ref pattern of a ruleset as a regular expression: `*` stops at a slash, `**` does not, `?` is one character. */
function refPattern(pattern) {
  if (pattern === '~ALL') return /^refs\/heads\/.*$/
  if (pattern === '~DEFAULT_BRANCH') return /^refs\/heads\/develop$/
  let source = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === '*' && pattern[index + 1] === '*') {
      source += '.*'
      index += 1
    } else if (char === '*') source += '[^/]*'
    else if (char === '?') source += '[^/]'
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${source}$`)
}

/** The rules of the active rulesets that apply to `ref` (`refs/heads/<branch>`). */
function effectiveRules(state, ref) {
  const rules = []
  for (const ruleset of state.rulesets) {
    if (ruleset.enforcement !== 'active' || ruleset.target !== 'branch') continue
    const condition = (ruleset.conditions && ruleset.conditions.ref_name) || {}
    const included = (condition.include || []).some((pattern) => refPattern(pattern).test(ref))
    const excluded = (condition.exclude || []).some((pattern) => refPattern(pattern).test(ref))
    if (!included || excluded) continue
    for (const rule of ruleset.rules || []) {
      rules.push({ type: rule.type, ruleset_source_type: 'Repository', ruleset_source: REPOSITORY, ruleset_id: ruleset.id })
    }
  }
  return rules
}

if (process.argv[2] === '--pre-receive') {
  const dir = process.argv[3]
  const state = readState(dir)
  const ZERO = /^0+$/
  const input = fs.readFileSync(0, 'utf8').split('\n').filter(Boolean)
  for (const line of input) {
    const [oldSha, newSha, ref] = line.split(' ')
    if (!ref || !ref.startsWith('refs/heads/')) continue
    // whether a rule that refuses force pushes already covers the ref when it is pushed: a spec reads it to know what came first
    const refuses = effectiveRules(state, ref).some((rule) => rule.type === 'non_fast_forward')
    log(dir, 'hook.log', `${ZERO.test(oldSha) ? 'create' : ZERO.test(newSha) ? 'delete' : 'update'} ${ref} protected=${refuses ? 'yes' : 'no'}`)
    if (ZERO.test(oldSha) || ZERO.test(newSha)) continue
    if (!refuses) continue
    const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', oldSha, newSha])
    if (ancestor.status !== 0) {
      process.stderr.write(`error: GH013: Repository rule violations found for ${ref}.\n- Cannot update this protected ref.\n`)
      process.exit(1)
    }
  }
  process.exit(0)
}

// ---- gh ---------------------------------------------------------------------------------------------------------------------------

const dir = process.env.GH_STUB_DIR
if (!dir) {
  process.stderr.write('lines-forge-stub: GH_STUB_DIR is not set\n')
  process.exit(3)
}
const args = process.argv.slice(2)
log(dir, 'argv.log', args.join(' '))

function fail(status, message) {
  process.stdout.write(`${JSON.stringify({ message, status: String(status) })}\n`)
  process.stderr.write(`gh: ${message} (HTTP ${status})\n`)
  process.exit(1)
}
function answer(body) {
  process.stdout.write(`${JSON.stringify(body)}\n`)
  process.exit(0)
}

// `gh pr list --state open --limit <n> --json <fields>` (#1438): the open pull requests of `state.pullRequests`, each already shaped as `gh`
// prints it; `fail: 'pr-list'` makes the call fail, as a token that cannot read the pull requests does.
if (args[0] === 'pr' && args[1] === 'list') {
  log(dir, 'gh.log', 'LIST pr')
  const listed = readState(dir)
  if (listed.fail === 'pr-list') fail(403, 'Resource not accessible by personal access token')
  answer((listed.pullRequests || []).filter((pullRequest) => (pullRequest.state || 'OPEN') === 'OPEN'))
}

// `gh pr view <n> --repo example/lines --json <fields>` and `gh pr edit <n> --repo example/lines --base <branch>` (#1439): the pull request of
// `state.pullRequests` with that number. The repository is explicit (a call that names another one, or none, is a defect of the caller). `fail:
// 'pr-view'` and `fail: 'pr-edit'` make the call fail; `fail: 'pr-edit-ignored'` makes `edit` answer success without changing the base, as a forge
// that did not take the change does, so that a caller which reads the base back is told apart from one that does not.
if (args[0] === 'pr' && (args[1] === 'view' || args[1] === 'edit')) {
  const verb = args[1]
  const number = Number(args[2])
  const repoAt = args.indexOf('--repo')
  const repo = repoAt === -1 ? null : args[repoAt + 1]
  log(dir, 'gh.log', `${verb.toUpperCase()} pr ${args[2]}`)
  if (repo !== REPOSITORY) {
    process.stderr.write(`lines-forge-stub: gh pr ${verb} must name --repo ${REPOSITORY}, got ${JSON.stringify(repo)}\n`)
    process.exit(3)
  }
  const current = readState(dir)
  if (current.fail === `pr-${verb}`) fail(500, 'Server Error')
  const pullRequest = (current.pullRequests || []).find((entry) => entry.number === number)
  if (!pullRequest) {
    process.stderr.write(`GraphQL: Could not resolve to a PullRequest with the number of ${number}. (repository.pullRequest)\n`)
    process.exit(1)
  }
  if (verb === 'view') {
    answer({ state: pullRequest.state || 'OPEN', baseRefName: pullRequest.baseRefName, isCrossRepository: pullRequest.isCrossRepository === true })
  }
  const baseAt = args.indexOf('--base')
  if (baseAt === -1 || !args[baseAt + 1]) {
    process.stderr.write('lines-forge-stub: gh pr edit is played with --base only\n')
    process.exit(3)
  }
  if (current.fail !== 'pr-edit-ignored') {
    pullRequest.baseRefName = args[baseAt + 1]
    writeState(dir, current)
  }
  process.stdout.write(`https://github.com/${REPOSITORY}/pull/${number}\n`)
  process.exit(0)
}

if (args[0] !== 'api') {
  process.stderr.write(`lines-forge-stub: only "gh api", "gh pr list", "gh pr view" and "gh pr edit" are played, got ${JSON.stringify(args)}\n`)
  process.exit(3)
}

let method = 'GET'
let hasInput = false
let endpoint = null
for (let index = 1; index < args.length; index += 1) {
  const arg = args[index]
  if (arg === '--hostname') index += 1
  else if (arg === '--method' || arg === '-X') {
    method = args[index + 1]
    index += 1
  } else if (arg === '--input') {
    hasInput = args[index + 1] === '-'
    index += 1
  } else if (!arg.startsWith('-')) endpoint = arg
}
log(dir, 'gh.log', `${method} ${endpoint}`)

const state = readState(dir)
const base = `repos/${REPOSITORY}`
if (!endpoint || !(endpoint === base || endpoint.startsWith(`${base}/`))) {
  // the repository is explicit: a call that names another one (or the {owner}/{repo} placeholder) is a defect of the caller
  process.stderr.write(`lines-forge-stub: ${endpoint} is not a path of ${REPOSITORY}\n`)
  process.exit(3)
}
const rest = endpoint.slice(base.length)

const body = hasInput ? fs.readFileSync(0, 'utf8') : ''
const summary = (ruleset) => ({ id: ruleset.id, name: ruleset.name, target: ruleset.target, enforcement: ruleset.enforcement, source_type: 'Repository', source: REPOSITORY })
const adminOnly = () => {
  if (state.fail === 'plan') fail(403, 'Upgrade to GitHub Pro or make this repository public to enable this feature.')
  if (state.fail === 'admin' || state.admin === false) fail(403, 'Must have admin rights to Repository.')
}

if (rest === '' && method === 'GET') answer({ full_name: REPOSITORY, permissions: { admin: state.admin !== false, push: true, pull: true } })

if (rest.startsWith('/rulesets')) {
  const match = /^\/rulesets(?:\/(\d+))?(?:\?.*)?$/.exec(rest)
  if (!match) fail(404, 'Not Found')
  const id = match[1] === undefined ? null : Number(match[1])
  if (method === 'GET' && id === null) {
    if (state.fail === 'read-plan') fail(403, 'Upgrade to GitHub Pro or make this repository public to enable this feature.')
    answer(state.rulesets.map(summary))
  }
  if (method === 'GET') {
    const found = state.rulesets.find((ruleset) => ruleset.id === id)
    if (!found) fail(404, 'Not Found')
    answer(found)
  }
  adminOnly()
  if (method === 'POST' && id === null) {
    const created = { ...JSON.parse(body), id: state.nextId, source_type: 'Repository', source: REPOSITORY }
    state.nextId += 1
    state.rulesets.push(created)
    writeState(dir, state)
    answer(created)
  }
  if (method === 'PUT' && id !== null) {
    const index = state.rulesets.findIndex((ruleset) => ruleset.id === id)
    if (index < 0) fail(404, 'Not Found')
    state.rulesets[index] = { ...JSON.parse(body), id, source_type: 'Repository', source: REPOSITORY }
    writeState(dir, state)
    answer(state.rulesets[index])
  }
  if (method === 'DELETE' && id !== null) {
    state.rulesets = state.rulesets.filter((ruleset) => ruleset.id !== id)
    writeState(dir, state)
    process.exit(0)
  }
  fail(404, 'Not Found')
}

const rules = /^\/rules\/branches\/(.+)$/.exec(rest)
if (rules && method === 'GET') {
  if (state.fail === 'read-rules') fail(500, 'Server Error')
  answer(effectiveRules(state, `refs/heads/${decodeURIComponent(rules[1])}`))
}
const branch = /^\/branches\/(.+)$/.exec(rest)
if (branch && method === 'GET') answer({ name: decodeURIComponent(branch[1]), protected: false })

fail(404, 'Not Found')
