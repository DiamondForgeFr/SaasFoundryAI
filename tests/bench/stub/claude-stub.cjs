#!/usr/bin/env node
'use strict'
/* eslint-disable @typescript-eslint/no-require-imports -- a plain CommonJS script: it is copied next to a scenario and run by `node` alone */

/**
 * A stand-in for `claude` that costs nothing (#934). The specs of the bench copy it next to a `scenario.json` and run the
 * bench against it: it prints what the real host prints (the version, the help, a `system/init` event and a `result`
 * event), applies a recorded patch or nothing, and records its argv, environment and prompt for the specs to read.
 * It never reaches a network and never calls a model.
 */

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const directory = path.dirname(fs.realpathSync(process.argv[1]))
const scenario = JSON.parse(fs.readFileSync(path.join(directory, 'scenario.json'), 'utf8'))
const args = process.argv.slice(2)
const valueOf = (flag) => {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}

// A pipe to a parent is written asynchronously: exit only once what was written has been flushed, or a long help is cut short.
const finish = (code) => process.stdout.write('', () => process.exit(code))

if (args.includes('--version')) {
  process.stdout.write(`${scenario.version ?? '2.1.357'} (Claude Code)\n`)
  finish(0)
} else if (args.includes('--help')) {
  process.stdout.write(scenario.help ?? '')
  finish(0)
} else {
  run()
}

function run() {
  const prompt = fs.readFileSync(0, 'utf8')
  const model = valueOf('--model')
  const cwd = fs.realpathSync(process.cwd())
  const ticket = /# Ticket #(\d+):/.exec(prompt)?.[1]
  const callsDirectory = path.join(directory, 'calls')
  fs.mkdirSync(callsDirectory, { recursive: true })
  const call = fs.readdirSync(callsDirectory).length + 1
  // What the model could see from inside the workspace: the scenario lists commands to run there and the stub records their output.
  const probes = {}
  for (const [name, argv] of Object.entries(scenario.probes ?? {})) {
    const probed = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8' })
    probes[name] = { status: probed.status, stdout: probed.stdout, stderr: probed.stderr }
  }
  fs.writeFileSync(path.join(callsDirectory, `${call}.json`), JSON.stringify({ args, env: process.env, prompt, cwd, ticket, model, probes, pid: process.pid }, null, 2))

  const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)
  const perModel = (scenario.byModel && scenario.byModel[model]) || {}
  const settings = { ...scenario, ...perModel }

  const init = {
    type: 'system',
    subtype: 'init',
    session_id: 'stub-session',
    cwd,
    model,
    tools: (valueOf('--tools') ?? '').split(',').filter(Boolean),
    mcp_servers: [],
    plugins: [],
    skills: [],
    slash_commands: [],
    permissionMode: valueOf('--permission-mode'),
    apiKeySource: 'none',
    claude_code_version: settings.version ?? '2.1.357',
    ...(settings.init ?? {})
  }
  emit(init)
  if (settings.emitHook) emit({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart' })
  // Something the model "said": the specs plant a token-shaped string here to see the transcript redacted.
  if (settings.say) emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: settings.say }] } })
  if (settings.hang) setInterval(() => undefined, 1000)
  else {
    if (settings.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, settings.sleepMs)
    const applies = (settings.applyFor ?? [model]).includes(model)
    const patch = applies && settings.patches ? settings.patches[ticket] : undefined
    if (patch) {
      const applied = spawnSync('git', ['apply', '--whitespace=nowarn', patch], { cwd, encoding: 'utf8' })
      if (applied.status !== 0) {
        process.stderr.write(`stub could not apply ${patch}: ${applied.stderr}\n`)
        process.exit(3)
      }
    }
    for (const [file, content] of Object.entries(settings.writeFiles ?? {})) {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true })
      fs.writeFileSync(path.join(cwd, file), content)
    }
    if (!settings.noResult) {
      const cost = settings.cost ?? 0.1
      const models = settings.answeredBy ?? [model]
      // The tokens that make a model's list price equal its cost: output tokens at the output rate of the catalogue the spec passes in
      // `prices`. A scenario may state `tokens` itself (a cost that does not match them is a case to test).
      const tokensFor = (name, usd) => {
        if (settings.tokens) return settings.tokens
        const rate = Number(scenario.prices?.[name]?.output ?? 10)
        return { input: 0, output: Math.round((usd / rate) * 1e6), cacheRead: 0, cacheWrite: 0 }
      }
      const row = (name, usd) => {
        const tokens = tokensFor(name, usd)
        return {
          inputTokens: tokens.input,
          outputTokens: tokens.output,
          cacheReadInputTokens: tokens.cacheRead,
          cacheCreationInputTokens: tokens.cacheWrite,
          costUSD: usd,
          costBasis: settings.costBasis ?? 'list',
          contextWindow: 200000,
          maxOutputTokens: 32000,
          webSearchRequests: 0
        }
      }
      // Claude Code's own small requests: another model, its cost in the total.
      const helpers = settings.helpers ?? []
      const modelUsage = Object.fromEntries([...models.map((name) => [name, row(name, cost / models.length)]), ...helpers.map((helper) => [helper.model, row(helper.model, helper.cost)])])
      const total = cost + helpers.reduce((sum, helper) => sum + helper.cost, 0)
      emit({
        type: 'result',
        subtype: settings.subtype ?? 'success',
        is_error: settings.isError === true,
        num_turns: settings.turns ?? 5,
        duration_ms: settings.durationMs ?? 1200,
        duration_api_ms: 900,
        total_cost_usd: settings.omitCost ? undefined : (settings.reportedCost ?? total),
        usage: { input_tokens: 1000, output_tokens: 500 },
        modelUsage,
        permission_denials: [],
        result: 'done'
      })
    }
    finish(settings.exitCode ?? 0)
  }
}
