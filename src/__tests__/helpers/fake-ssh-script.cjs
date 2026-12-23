#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- a plain Node script, run as a process by the specs: CommonJS is its module system */
'use strict'

// The `ssh` of the specs that run `sf ci machine analyze` through the compiled CLI (#1420). It is run by a two-line shell shim that bakes in the path of its
// state file (the runner hands `ssh` an environment of its own, in which nothing of the spec's would reach it), so `argv` is `[state, ...what ssh was given]`.
// It replays a synthetic fixture of `src/__tests__/fixtures/ci-machines/<scenario>` (written by hand, never recorded from a real machine): it reads the
// script the analysis sends, finds the probes it frames, and answers each with the file of its id. Nothing it is given is ever run, and no network is reached.
//
//   { "fixtures": "<dir>", "scenario": "linux-vps" }                  what the machine answers
//   { ..., "fail": "Permission denied (publickey)." }                  every call fails with this on its error stream and the status 255, as ssh does
//   { ..., "preamble": "text", "epilogue": "text" }                  written before the first frame and after the last, as a banner and a motd would
//   { ..., "answers": { "docker": "text" } }                           replaces the answer of a probe by id
//
// It logs the arguments of each call, one JSON array a line, in `<state>.log`.

const fs = require('node:fs')
const path = require('node:path')

const stateFile = process.argv[2]
const argv = process.argv.slice(3)
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
fs.appendFileSync(`${stateFile}.log`, `${JSON.stringify(argv)}\n`)

if (typeof state.fail === 'string') {
  process.stderr.write(`${state.fail}\n`)
  process.exit(255)
}

const dashes = argv.indexOf('--')
const command = dashes < 0 ? undefined : argv[dashes + 2]
const match = command === undefined ? null : /^exec env [A-Za-z0-9_= ]+ \/bin\/sh -c '([\s\S]*)'$/.exec(command)
if (match === null) {
  process.stderr.write('fake ssh: this is not the command of the catalogue\n')
  process.exit(254)
}

const directory = path.join(state.fixtures, state.scenario)
const read = (name) => (fs.existsSync(path.join(directory, name)) ? fs.readFileSync(path.join(directory, name), 'utf8') : undefined)
const exits = JSON.parse(read('exit-codes.json') ?? '{}')
const samples = (read('samples.txt') ?? '').split('\n').filter((line) => line !== '')
const answers = state.answers ?? {}

const frames = [...match[1].matchAll(/echo "@@SF:BEGIN:([0-9a-f]{24}):([a-z0-9.-]{1,32})"/g)]
let taken = 0
const parts = state.preamble === undefined ? [] : [state.preamble]
for (const [, nonce, id] of frames) {
  let text
  let exit
  if (id in answers) {
    text = answers[id]
    exit = 0
  } else if (id === 'identify') {
    text = read('identify.txt') ?? ''
    exit = 0
  } else if (id === 'sample') {
    text = `${samples[taken % samples.length]}\n`
    taken += 1
    exit = 0
  } else {
    const file = read(`${id}.txt`)
    text = file ?? ''
    exit = id in exits ? exits[id] : file === undefined ? 127 : 0
  }
  parts.push(`@@SF:BEGIN:${nonce}:${id}\n`, text, `@@SF:END:${nonce}:${id}:${exit}\n`)
}
if (state.epilogue !== undefined) parts.push(state.epilogue)
process.stdout.write(parts.join(''))
