#!/usr/bin/env node
// Verifies the tag a publish run starts from, and says which dist-tag it publishes under (#1401).
//
// The channel is derived from the tag alone, never given: a public vX.Y.Z publishes under `latest`, a release
// candidate vX.Y.Z-N under `next`, and any other tag is refused. Run from the root of the checkout of the tag by
// .github/workflows/publish-stable.yml, with RELEASE_TAG and GITHUB_REF in the environment. It checks, in order:
//   1. the shape of the tag;
//   2. that the run was started from this very tag, and that HEAD is it;
//   3. that package.json holds the version of the tag;
//   4. that the tagged commit is on the branch its channel is published from: the release branch for a public
//      version, rc-X.Y.Z for a candidate (the pattern comes from .saasfoundry.json), fetched on its own;
//   5. that the version is not on npm yet (an E404 answer; any other answer stops the run).
// On success it appends `dist_tag=<latest|next>` to $GITHUB_OUTPUT. Any refusal exits 1 before anything is published.
import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'

const fail = (message) => {
  console.error(message)
  process.exit(1)
}
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const run = (command, args) => spawnSync(command, args, { encoding: 'utf8' })

const tag = process.env.RELEASE_TAG ?? ''
const shape = /^v(\d+\.\d+\.\d+)(?:-([1-9]\d*))?$/.exec(tag)
if (!shape) fail(`Only a public vX.Y.Z tag or a release candidate vX.Y.Z-N tag can be published: ${tag}`)
const [, base, candidate] = shape
const distTag = candidate === undefined ? 'latest' : 'next'

if (process.env.GITHUB_REF !== `refs/tags/${tag}`) fail(`Run this workflow from ${tag}, not from ${process.env.GITHUB_REF ?? ''}.`)

if (run('git', ['tag', '--points-at', 'HEAD', '--list', tag]).stdout.trim() !== tag) fail(`HEAD is not the requested tag: ${tag}`)

const { name, version } = readJson('package.json')
if (`v${version}` !== tag) fail(`package.json version ${version} does not match ${tag}`)

const workflow = readJson('.saasfoundry.json').workflow ?? {}
const releaseBranchPattern = workflow.branchNaming?.release
let branch
if (distTag === 'next') {
  if (typeof releaseBranchPattern !== 'string' || !releaseBranchPattern.includes('{version}')) {
    fail('.saasfoundry.json workflow.branchNaming.release must name the release branch with {version}.')
  }
  branch = releaseBranchPattern.replaceAll('{version}', base)
} else {
  branch = workflow.releaseBranch
}
if (typeof branch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch)) fail(`The branch ${tag} is published from is not a branch name: ${String(branch)}`)

// The tagged commit must be on that branch as origin holds it now; it is fetched on its own, whatever the checkout fetched
const where = distTag === 'next' ? `${branch}, the release branch of ${base}` : `${branch}, the release branch`
const fetched = run('git', ['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`])
if (fetched.status !== 0) {
  fail(`Could not fetch ${branch} from origin, so ${tag} cannot be placed on ${where}: ${fetched.stderr.trim()}\nPublish the tag before its branch is deleted, or cut the next candidate.`)
}
const ancestry = run('git', ['merge-base', '--is-ancestor', 'HEAD', `refs/remotes/origin/${branch}`])
if (ancestry.status === 1)
  fail(`${tag} is not on ${where}: ${distTag === 'next' ? 'a release candidate is published from its rc branch only' : 'a public version is published from the release branch only'}.`)
if (ancestry.status !== 0) fail(`Could not tell whether ${tag} is on ${branch}: ${ancestry.stderr.trim()}`)

const view = run('npm', ['view', `${name}@${version}`, 'version'])
if (view.error) fail(`Could not run npm: ${view.error.message}`)
if (view.status === 0) fail(`${name}@${version} already exists; refusing to overwrite it.`)
if (!view.stderr.includes('E404')) {
  process.stderr.write(view.stderr)
  process.exit(view.status ?? 1)
}

if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `dist_tag=${distTag}\n`)
console.log(`Verified ${tag}: ${name}@${version} is published under the "${distTag}" dist-tag, from ${where}.`)
