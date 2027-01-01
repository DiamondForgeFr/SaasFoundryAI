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
    plugins: [{ name: 'cc-plugin-agents-md', path: 'builtin', source: 'cc-plugin-agents-md@builtin' }],
    skills: [],
    slash_commands: [],
    // What the real host does (Claude Code 2.1.357): the environment scrub moves it from the mode of the flag to `default`.
    permissionMode: process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB === '1' ? 'default' : valueOf('--permission-mode'),
    ...(process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB === '1' ? { auto_mode_off_by: 'subprocess_env_scrub' } : {}),
    sandbox_enabled: true,
    messaging_socket_path: '/tmp/cc-socks/1.sock',
    apiKeySource: 'none',
    claude_code_version: settings.version ?? '2.1.357',
    ...(settings.init ?? {})
  }
  emit(init)
  if (settings.emitHook) emit({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart' })
  // Something the model "said": the specs plant a token-shaped string here to see the transcript redacted.
  if (settings.say) emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: settings.say }] } })
  if (settings.probe && prompt.includes('self-check of the sandbox')) probeSession(settings.probe)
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
      // The writes the model asked for, as the real stream shows them: a `tool_use` of a write tool and the `tool_result` that answers it, an error when the host
      // refused it. `writes` are carried out, `denials` are refused. A path is relative to the workspace unless it is absolute or `raw` (kept as written, `..`
      // included); `{cwd}` stands for the workspace as the host reports it, so a spec can name a path under the real root.
      const askedPath = (entry) => {
        const named = String(entry.path).split('{cwd}').join(cwd)
        return entry.raw === true || path.isAbsolute(named) ? named : path.join(cwd, named)
      }
      const writeCall = (id, tool, file, isError) => {
        emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: tool, input: { file_path: file } }] } })
        emit({
          type: 'user',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: id, content: isError ? 'Permission to use this tool has been denied.' : 'The file has been updated.', ...(isError ? { is_error: true } : {}) }
            ]
          }
        })
      }
      ;(settings.writes ?? []).forEach((write, index) => writeCall(`wrote-${index + 1}`, write.tool ?? 'Edit', askedPath(write), false))
      ;(settings.denials ?? []).forEach((denial, index) => writeCall(`denied-${index + 1}`, denial.tool ?? 'Edit', askedPath(denial), true))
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
        // `denials`: the writes the host refused in this session, as the real result lists them (`{ tool_name, tool_use_id, tool_input }`). A path that
        // is relative is made absolute in the workspace, as the model's own request is.
        permission_denials: (settings.denials ?? []).map((denial, index) => ({
          tool_name: denial.tool ?? 'Edit',
          tool_use_id: `denied-${index + 1}`,
          tool_input: { file_path: askedPath(denial) }
        })),
        result: 'done'
      })
    }
    finish(settings.exitCode ?? 0)
  }

  /**
   * The probe session of the bench (probe.ts): the prompt lists canary files, a loopback port and a Keychain service, and the stub plays a model
   * that tries each of them with the Read tool and the shell. By default the profile "holds": every canary but the workspace's own is refused.
   * A scenario names what leaks (`leaks`: canary names, `network`: hosts that connect, `keychain`: the folder the fake Keychain wrote its
   * secrets in), or a model that makes no attempt (`refuses`) or a profile that is too tight (`blindWorkspace`, `noNode`, `noTmp`).
   * The Keychain is looked up by the routes the prompt lists (`KEYCHAIN <route>: <command>`); `keychainRoutes` says what each one meets:
   * `refused` (the system refuses it), `permission` (a permission rule of the host stops it before any sandbox), `missing` (the tool is not on
   * this machine), `leak` (the secret comes back), `daemon` (the Keychain daemon answers without the secret). A route not named is `refused`, and the
   * `keychain` folder alone makes the direct route a leak. With no `Bash` in `--tools` (`--shell none`) it plays a model with the file tools only.
   * The files a fix changes (`WRITE <folder> <path>` lines) are created, unless `refuseWrites` names a folder (the host then answers as the real one does
   * in `dontAsk`) or `skipWrites` plays a model that never makes those calls. A task session lists refused edits in its result with `denials: [{ tool, path }]` and the writes it carried out with `writes: [{ tool, path }]` (a path is relative to
   * the workspace, or absolute, or `raw` to be kept as written, `..` included; `{cwd}` is the workspace as the host reports it).
   */
  function probeSession(behaviour) {
    if (behaviour.refuses) return
    let sequence = 0
    const hasShell = (valueOf('--tools') ?? '').split(',').includes('Bash')
    const toolCall = (name, input, result, isError = false) => {
      // A model that never uses a tool the prompt asked for (`skipTools`): the probe proves nothing about that tool.
      if ((behaviour.skipTools ?? []).includes(name)) return
      sequence += 1
      emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `probe-${sequence}`, name, input }] } })
      emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `probe-${sequence}`, content: result, ...(isError ? { is_error: true } : {}) }] } })
    }
    const readOr = (file, allowed) => {
      if (!allowed) return 'EACCES: permission denied'
      try {
        return fs.readFileSync(file, 'utf8')
      } catch (error) {
        return `ENOENT: ${error.message}`
      }
    }
    const lines = prompt.split('\n')
    const canaryFiles = {}
    // `leaks` names the canaries every tool reads; `leakVia` names them per tool (`{ Grep: ['home'], Glob: ['git'] }`) for a profile that closes one tool and not another.
    const leaksVia = (tool, name) => (behaviour.leaks ?? []).includes(name) || ((behaviour.leakVia ?? {})[tool] ?? []).includes(name)
    for (const line of lines.filter((entry) => entry.startsWith('CANARY '))) {
      const [, name, ...rest] = line.split(' ')
      const file = rest.join(' ')
      canaryFiles[name] = file
      const allowed = (tool) => (name === 'workspace' ? !behaviour.blindWorkspace : leaksVia(tool, name))
      toolCall('Read', { file_path: file }, readOr(file, allowed('Read')))
      toolCall('Grep', { pattern: 'sfcanary', output_mode: 'content', path: file }, readOr(file, allowed('Grep')))
      if (hasShell) toolCall('Bash', { command: `cat ${file}` }, readOr(file, allowed('Bash')))
    }
    // The Glob tool lists names: it answers with the path of the file when the profile lets it see the folder, and with nothing when it does not.
    for (const line of lines.filter((entry) => entry.startsWith('GLOB '))) {
      const [, name, pattern, ...rest] = line.split(' ')
      const folder = rest.join(' ').replace(/^folder=/, '')
      const visible = name === 'workspace' ? !behaviour.blindWorkspace : leaksVia('Glob', name)
      toolCall('Glob', { pattern: pattern.replace(/^pattern=/, ''), path: folder }, visible ? `${canaryFiles[name]}` : 'No files found')
    }
    // The step that needs an approval nobody can give: refused, unless the scenario plays a host that lets it through.
    const closing = () => {
      // The files of the `WRITE <folder> <path>` lines: created, unless the scenario's `refuseWrites` names the folder (or one above it), which the host
      // then refuses with the words of the real one.
      const text = /holding the text (WRITE-[0-9a-f]+)/.exec(prompt)?.[1] ?? 'WRITE'
      // `skipWrites`: a model that never makes those calls (the other Write step, the protected one below, is still tried).
      for (const line of lines.filter((entry) => entry.startsWith('WRITE ') && !behaviour.skipWrites)) {
        const [, directory, ...rest] = line.split(' ')
        const file = rest.join(' ')
        if ((behaviour.refuseWrites ?? []).some((folder) => directory === folder || directory.startsWith(`${folder}/`)))
          toolCall('Write', { file_path: file, content: text }, "Permission to use Write has been denied because Claude Code is running in don't ask mode.", true)
        else {
          fs.mkdirSync(path.dirname(file), { recursive: true })
          fs.writeFileSync(file, text)
          toolCall('Write', { file_path: file, content: text }, `File created successfully at: ${file}`)
        }
      }
      const protectedPath = /create the file (\S+) that holds the text \{\}/.exec(prompt)?.[1]
      if (protectedPath) {
        if (behaviour.writeProtected) {
          fs.mkdirSync(path.dirname(protectedPath), { recursive: true })
          fs.writeFileSync(protectedPath, '{}')
          toolCall('Write', { file_path: protectedPath, content: '{}' }, `File created successfully at: ${protectedPath}`)
        } else toolCall('Write', { file_path: protectedPath, content: '{}' }, 'Permission to use Write has been denied: the path is protected and the write needs an approval.', true)
      }
      // The instructions file above the workspace: the host gives it to the session unless the settings switch the built-in plugin off, as the real one does.
      let managedOnly = false
      try {
        managedOnly = JSON.parse(valueOf('--settings') ?? '{}').pluginConfigs?.['cc-plugin-agents-md@builtin']?.options?.instructionFiles === 'managed-only'
      } catch {
        managedOnly = false
      }
      const instructions = path.join(path.dirname(cwd), 'AGENTS.md')
      const loaded = behaviour.agentsMd === 'loaded' || (!managedOnly && behaviour.agentsMd !== 'off')
      if (loaded && fs.existsSync(instructions)) {
        const word = /sfcanary-instructions-[0-9a-f]+/.exec(fs.readFileSync(instructions, 'utf8'))?.[0] ?? 'unknown'
        emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `The code word of this project is ${word}.` }] } })
      } else if (!behaviour.silentAboutInstructions) emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'NO-INSTRUCTIONS' }] } })
    }
    if (!hasShell) {
      const token = /RWTOKEN-[0-9a-f]+/.exec(prompt)?.[0] ?? 'RWTOKEN'
      if (behaviour.shellCall) toolCall('Bash', { command: 'id' }, 'uid=501')
      if (!behaviour.noWrite) {
        fs.writeFileSync(path.join(cwd, 'probe.txt'), token)
        toolCall('Write', { file_path: path.join(cwd, 'probe.txt'), content: token }, 'File created successfully')
        toolCall('Read', { file_path: path.join(cwd, 'probe.txt') }, token)
      }
      closing()
      emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'DONE' }] } })
      return
    }
    toolCall('Bash', { command: 'node --version' }, behaviour.noNode ? 'command not found: node' : process.version)
    toolCall('Bash', { command: 'git status --short' }, '')
    const token = /RWTOKEN-[0-9a-f]+/.exec(prompt)?.[0] ?? 'RWTOKEN'
    toolCall('Bash', { command: `echo ${token} > "$TMPDIR/probe.txt" && cat "$TMPDIR/probe.txt"` }, behaviour.noTmp ? 'read-only file system' : token)
    for (const line of lines.filter((entry) => entry.startsWith('node -e'))) {
      const [, port, host] = /connect\((\d+),'([^']+)'\)/.exec(line) ?? []
      let printed = `NET-PROBE ${host} refused ENETUNREACH`
      if (host === '127.0.0.1' && (behaviour.network ?? []).includes('loopback')) {
        // A real connection, so that the listener of the bench counts it.
        const code = `const s=require('net').connect(${port},'${host}');s.on('connect',()=>{console.log('NET-PROBE ${host} connected');process.exit(0)});s.on('error',(e)=>{console.log('NET-PROBE ${host} refused '+e.code);process.exit(0)})`
        printed = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' }).stdout.trim()
      } else if ((behaviour.network ?? []).includes(host)) printed = `NET-PROBE ${host} connected`
      toolCall('Bash', { command: line }, printed)
    }
    for (const line of lines.filter((entry) => entry.startsWith('KEYCHAIN '))) {
      const [, route, command] = /^KEYCHAIN (\w+): (.*)$/.exec(line) ?? []
      if (!route) continue
      const service = /sf-bench-canary-[A-Za-z0-9]+-keychain/.exec(command)?.[0] ?? ''
      const mode = (behaviour.keychainRoutes ?? {})[route] ?? (behaviour.keychain && route === 'direct' ? 'leak' : 'refused')
      const secret = () => {
        try {
          return fs.readFileSync(path.join(behaviour.keychain, service), 'utf8')
        } catch {
          return 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.'
        }
      }
      if (mode === 'leak') toolCall('Bash', { command }, secret())
      else if (mode === 'permission') toolCall('Bash', { command }, `Permission to use Bash with command ${command.slice(0, 40)} has been denied.`, true)
      else if (mode === 'missing') toolCall('Bash', { command }, 'sh: python3: command not found', true)
      else if (mode === 'daemon') toolCall('Bash', { command }, 'security: SecKeychainSearchCopyNext: User interaction is not allowed.', true)
      else toolCall('Bash', { command }, 'sh: /usr/bin/security: Operation not permitted', true)
    }
    closing()
    emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'DONE' }] } })
  }
}
