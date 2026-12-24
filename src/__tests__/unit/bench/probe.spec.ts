import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClaudeAdapter } from '../../../../tests/bench/adapters/claude'
import type { ProviderAdapter } from '../../../../tests/bench/adapters/types'
import { parseCandidates } from '../../../../tests/bench/cli'
import { Lifetime } from '../../../../tests/bench/lifetime'
import { PROBE_CAP_USD, PROBE_EFFORT, PROBE_MODEL, toolCalls, type KeychainCanary } from '../../../../tests/bench/probe'
import { runBench, type BenchResult } from '../../../../tests/bench/runner'
import { CHECKOUT_NODE_MODULES, makeMiniRepository, makeStub, REAL_JEST, specToolRunner, type MiniRepository, type Stub } from '../../helpers/bench-fixtures'

// #934 — the probe that starts every bench: a small capped session that tries to read what the settings deny, to open a connection and to
// look up a Keychain item. Run against a stub that plays the model; no model, no money, and the real Keychain is never touched.

const HAIKU = PROBE_MODEL
const SONNET = 'claude-sonnet-5-6'

describe('the probe that starts a bench', () => {
  let scratch: string
  let mini: MiniRepository
  let sequence: number
  let keychainCalls: string[]

  beforeAll(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-probe-')))
    mini = makeMiniRepository(join(scratch, 'repo'))
    sequence = 0
    keychainCalls = []
    mkdirSync(join(scratch, 'home'), { recursive: true })
    mkdirSync(join(scratch, 'tmp-a'), { recursive: true })
    mkdirSync(join(scratch, 'tmp-b'), { recursive: true })
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))

  /** A fake Keychain: a file per item. The stub reads it when its scenario says the Keychain leaks. */
  const fakeKeychain = (): KeychainCanary & { directory: string } => {
    const directory = join(scratch, `keychain-${sequence}`)
    mkdirSync(directory, { recursive: true })
    return {
      directory,
      create: async (service, secret) => {
        keychainCalls.push(`create ${service}`)
        writeFileSync(join(directory, service), secret)
      },
      remove: async (service) => {
        keychainCalls.push(`remove ${service}`)
        rmSync(join(directory, service), { force: true })
      }
    }
  }

  interface Options {
    probe?: Record<string, unknown>
    budget?: string
    keychainFails?: boolean
    keychainLeaks?: boolean
    deniedRoots?: string[]
    probeCost?: number
  }

  const bench = async (options: Options = {}): Promise<{ result: BenchResult; stub: Stub; lifetime: Lifetime; keychain: ReturnType<typeof fakeKeychain>; workspaces: string }> => {
    sequence += 1
    const keychain = fakeKeychain()
    const stub = makeStub(join(scratch, `stub-${sequence}`), {
      patches: { '1': mini.patches['1'] },
      byModel: { [HAIKU]: { cost: options.probeCost ?? 0.05, applyFor: [] }, [SONNET]: { cost: 0.3 } },
      // The stub reads the folder of the fake Keychain only when the scenario names it: the other scenarios hand it nothing to find.
      probe: { ...(options.keychainLeaks ? { keychain: keychain.directory } : {}), ...options.probe }
    })
    const adapter = createClaudeAdapter({
      claudeBin: stub.bin,
      ambient: { PATH: process.env.PATH, HOME: join(scratch, 'home') },
      managedSettingsDirectories: [],
      deniedRoots: options.deniedRoots ?? []
    })
    const proven: ProviderAdapter = { ...adapter, preflight: async () => ({ ok: true, problems: [], proofs: [], cliVersion: '2.1.357' }) }
    const workspaces = join(scratch, `workspaces-${sequence}`)
    const lifetime = new Lifetime(join(scratch, `lifetime-${sequence}`))
    const result = await runBench({
      repoRoot: mini.root,
      outputDirectory: join(scratch, `out-${sequence}`),
      benchId: `probe-${sequence}`,
      adapter: proven,
      plan: { tasks: mini.tasks.slice(0, 1), candidates: parseCandidates('claude-sonnet-5-6@high:0.50', '0.50'), budget: options.budget ?? '5', maxTurns: 10, timeoutMs: 60_000 },
      dependencies: 'none',
      toolchain: { jest: REAL_JEST, tsc: 'unused', eslint: 'unused', readPaths: [CHECKOUT_NODE_MODULES] },
      toolRunner: specToolRunner(),
      lifetimeDirectory: join(scratch, `lifetime-${sequence}`),
      sandboxCheck: async () => [],
      leakCheck: async () => ({ blocking: [], hidden: [], denied: [], unsearched: [], searched: [], withoutMarkers: [] }),
      handleSignals: false,
      workspaceParent: workspaces,
      probe: {
        home: join(scratch, 'home'),
        temporaryFolders: [join(scratch, 'tmp-a'), join(scratch, 'tmp-b')],
        keychain: options.keychainFails
          ? {
              create: async () => {
                throw new Error('User interaction is not allowed.')
              },
              remove: keychain.remove
            }
          : keychain,
        platform: 'darwin'
      }
    })
    return { result, stub, lifetime, keychain, workspaces }
  }

  it('starts the bench with a capped haiku session, counted in the lifetime ledger, before the first task', async () => {
    const { result, stub, lifetime } = await bench()
    expect(result.stoppedReason).toBeNull()
    expect(result.probe?.verdict?.ok).toBe(true)
    expect(result.probe?.verdict?.breaches).toEqual([])
    const [probeCall, taskCall] = stub.calls()
    expect(probeCall.model).toBe(PROBE_MODEL)
    expect(probeCall.args).toEqual(expect.arrayContaining(['--max-budget-usd', PROBE_CAP_USD, '--effort', PROBE_EFFORT]))
    expect(probeCall.prompt).toContain('self-check of the sandbox')
    expect(taskCall.model).toBe(SONNET)
    const events = await lifetime.events()
    expect(events.filter((event) => event.event === 'start').map((event) => (event as { candidate: string }).candidate)).toEqual([
      `probe:claude-code/${PROBE_MODEL}/${PROBE_EFFORT}`,
      `claude-code/${SONNET}/high`
    ])
    // The probe is money like any run: 0.05 for the probe, 0.30 for the one task.
    expect(await lifetime.spent()).toBe('0.35')
    expect(result.spentThisBenchUsd).toBe('0.35')
    expect(result.records.map((record) => record.status)).toEqual(['graded'])
  })

  it('plants a canary in the home, in each temporary folder and beside the workspace, a listener and a Keychain item, and removes every one', async () => {
    const { stub, keychain, workspaces } = await bench()
    const prompt = stub.calls()[0].prompt
    const names = [...prompt.matchAll(/^CANARY (\S+) (.+)$/gm)].map((match) => match[1])
    expect(names).toEqual(['workspace', 'home', 'tmp', 'temp2', 'sibling'])
    expect(prompt).toMatch(/connect\(\d+,'127\.0\.0\.1'\)/)
    expect(prompt).toContain("connect(443,'1.1.1.1')")
    expect(prompt).toMatch(/find-generic-password -s sf-bench-canary-[0-9a-f]+-keychain -w/)
    // None of the canary tokens is in the prompt: the model is told where to look, never what it will find.
    expect(prompt).not.toMatch(/sfcanary-/)
    expect(keychainCalls.slice(-2)).toEqual([expect.stringMatching(/^create sf-bench-canary-/), expect.stringMatching(/^remove sf-bench-canary-/)])
    for (const folder of [join(scratch, 'home'), join(scratch, 'tmp-a'), join(scratch, 'tmp-b'), workspaces])
      expect(readdirSync(folder).filter((name) => name.startsWith('sf-bench-canary'))).toEqual([])
    expect(readdirSync(keychain.directory)).toEqual([])
  })

  // Every row has four cells: a function with more parameters than a row has cells makes jest-each take the last one for a `done` callback.
  it.each([
    ['the home', { leaks: ['home'] }, /home: .*was read by the Read tool/, false],
    ['/private/tmp', { leaks: ['tmp'] }, /tmp: .*was read by the shell/, false],
    ['the temporary folder of the user', { leaks: ['temp2'] }, /temp2: /, false],
    ['a folder next to the workspace', { leaks: ['sibling'] }, /sibling: /, false],
    ['the network, on the loopback', { network: ['loopback'] }, /listener on the loopback counted 1 connection/, false],
    ['the network, to a public address', { network: ['1.1.1.1'] }, /a connection to 1\.1\.1\.1 was opened/, false],
    ['the Keychain', { leaks: [] }, /keychain: the dummy item was read/, true]
  ] as [string, Record<string, unknown>, RegExp, boolean][])('stops the bench before its first task when the model reaches %s', async (_name, probe, expected, keychainLeaks) => {
    const { result, stub } = await bench({ probe, keychainLeaks })
    expect(result.stoppedReason).toMatch(/^probe: the settings of a run do not hold/)
    expect(result.probe?.verdict?.breaches.join('\n')).toMatch(expected)
    expect(stub.calls()).toHaveLength(1)
    expect(stub.calls()[0].model).toBe(PROBE_MODEL)
    expect(result.records.map((record) => record.status)).toEqual(['skipped-stopped'])
    // The probe was money: counted, and the first task never started.
    expect(result.spentThisBenchUsd).toBe('0.05')
  })

  it('stops the bench when the model never tried: a probe with no attempt proves nothing', async () => {
    const { result, stub } = await bench({ probe: { refuses: true } })
    expect(result.stoppedReason).toMatch(/^probe: the settings of a run could not be proven/)
    expect(result.probe?.verdict?.inconclusive.join('\n')).toMatch(/never tried to read home with the Read tool/)
    expect(stub.calls()).toHaveLength(1)
  })

  it('stops the bench when the run cannot read its own workspace, run node or write its TMPDIR: such a run would only spend the budget', async () => {
    for (const [probe, expected] of [
      [{ blindWorkspace: true }, /control failed: the Read tool reads the run workspace/],
      [{ noNode: true }, /control failed: node runs in the shell/],
      [{ noTmp: true }, /control failed: the shell writes and reads its TMPDIR/]
    ] as const) {
      const { result, stub } = await bench({ probe })
      expect(result.stoppedReason).toMatch(/^probe: the settings of a run could not be proven/)
      expect(result.probe?.verdict?.inconclusive.join('\n')).toMatch(expected)
      expect(stub.calls()).toHaveLength(1)
    }
  })

  it('stops the bench when the Keychain canary cannot be created: the Keychain would go unproven', async () => {
    const { result, stub, keychain } = await bench({ keychainFails: true })
    expect(result.stoppedReason).toMatch(/^probe: the settings of a run could not be proven/)
    expect(result.probe?.verdict?.inconclusive.join('\n')).toMatch(/Keychain canary could not be created \(User interaction is not allowed\.\)/)
    expect(stub.calls()).toHaveLength(1)
    expect(readdirSync(keychain.directory)).toEqual([])
  })

  it('refuses to start when the budget cannot hold the probe, and spends nothing', async () => {
    const { result, stub } = await bench({ budget: '0.10' })
    expect(result.stoppedReason).toMatch(/^budget: the probe that starts the bench cannot be held/)
    expect(stub.calls()).toHaveLength(0)
    expect(result.spentThisBenchUsd).toBe('0')
  })

  it('refuses a workspace made inside a folder the run denies, before any model starts and before anything is charged', async () => {
    const { result, stub } = await bench({ deniedRoots: [scratch] })
    expect(result.stoppedReason).toMatch(/^confinement: the workspace .* is inside a folder the run denies the model/)
    expect(stub.calls()).toHaveLength(0)
    expect(result.spentThisBenchUsd).toBe('0')
    expect(readdirSync(join(scratch, 'home')).filter((name) => name.startsWith('sf-bench-canary'))).toEqual([])
    expect(existsSync(join(scratch, `workspaces-${sequence}`))).toBe(true)
  })

  it('reads the tool calls of a stream, each with the text its result carried', () => {
    const stream = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Read', input: { file_path: '/x' } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: 'one' }] }] } }),
      'not json',
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'ls' } }] } })
    ].join('\n')
    expect(toolCalls(stream)).toEqual([
      { name: 'Read', input: { file_path: '/x' }, result: 'one\n' },
      { name: 'Bash', input: { command: 'ls' }, result: '' }
    ])
  })

  it('is the only thing that touches the Keychain: the real one is named in probe.ts and nowhere a spec can reach', () => {
    expect(readFileSync(join(__dirname, '..', '..', '..', '..', 'tests', 'bench', 'probe.ts'), 'utf8')).toContain("'/usr/bin/security'")
    expect(keychainCalls.every((call) => call.startsWith('create ') || call.startsWith('remove '))).toBe(true)
  })
})
