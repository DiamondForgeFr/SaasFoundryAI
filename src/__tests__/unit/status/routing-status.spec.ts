import { execFile } from 'child_process'
import { createHash } from 'crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { promisify } from 'util'

import { appendCaptureError } from '../../../harness/capture-errors'
import { appendRun, buildRunRecord, VERSION_UNKNOWN_REF } from '../../../harness/delegation-ledger'
import { CLAUDE_CAPTURE_HOOKS, type CaptureProbe } from '../../../harness/delegation-hooks'
import { CLAUDE_GUARD_HOOKS, CODEX_GUARD_COMMAND } from '../../../harness/guard-hook'
import { ROUTING_GRID_VERSION } from '../../../harness/routing-grid'
import { emptyLocalRouting, localRoutingPath, updateLocalRouting } from '../../../harness/routing-local'
import { renderTierAgents } from '../../../harness/tier-agents'
import { collectStatus, type StatusRouting, type StatusRoutingState } from '../../../status/collect'
import { evaluatePreconditions } from '../../../status/preconditions'
import { renderAgentFriendly, renderHuman, renderJson, routingSummary } from '../../../status/render'
import type { HarnessAgent } from '../../../types'

const exec = promisify(execFile)
// A commit hook exports GIT_* variables: a fixture repository must never inherit them.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
const AT = '2026-10-20T08:00:00.000Z'
const move = { kind: 'multi-file-feature', provider: 'claude-code', tier: 'fix', from: 'build', action: 'escalate', at: AT }
// The routing at work, on the ladder the mechanism specs share (frozen-grid.ts)
jest.mock('../../../harness/routing-grid.json', () => jest.requireActual('../../helpers/frozen-grid').frozenGrid())

const runnable: CaptureProbe = async () => true
const notRunnable: CaptureProbe = async () => false
const sha = (content: string) => createHash('sha256').update(content).digest('hex')
/** The tier agents a refresh would write for these coding agents, shipped grid and no override unless given. */
const tierFiles = (agents: HarnessAgent[] = ['claude-code'], overrides?: Parameters<typeof renderTierAgents>[1]) => renderTierAgents(agents, overrides)
/** The routing state as `sf status` builds it, for the renderers that only read it. */
const routingState = (state: Partial<StatusRoutingState> = {}): StatusRoutingState => ({
  gridVersion: ROUTING_GRID_VERSION,
  overrides: { kinds: [], tiers: [] },
  tierAgents: [],
  adjustment: 'on',
  adjustments: [],
  holds: [],
  capture: [{ agent: 'claude-code', state: 'enforced' }],
  ...state
})

describe('the automatic routing in sf status (#1035)', () => {
  describe('routingSummary', () => {
    const enforced = { agent: 'claude-code', state: 'enforced' as const }

    it('says the routing is the shared one while nothing moved, and that capture is enforced', () => {
      expect(routingSummary(routingState())).toBe(`grid v${ROUTING_GRID_VERSION}, 0 overrides; shipped grid and shared overrides, no local adjustment; claude-code capture enforced`)
    })

    it('names the grid version and each override the project makes, so the route is known not to be the shipped one (#933)', () => {
      const summary = routingSummary(
        routingState({
          overrides: {
            kinds: [
              { kind: 'multi-file-feature', tier: 'plan' },
              { kind: 'prose', tier: 'light' }
            ],
            tiers: [{ tier: 'build', providers: ['claude-code', 'codex'] }]
          }
        })
      )
      expect(summary).toContain(`grid v${ROUTING_GRID_VERSION}, 3 overrides (multi-file-feature → plan; prose → light; tier build for claude-code, codex); `)
      expect(routingSummary(routingState({ overrides: { kinds: [{ kind: 'prose', tier: 'light' }], tiers: [] } }))).toContain(`grid v${ROUTING_GRID_VERSION}, 1 override (prose → light); `)
      expect(routingSummary(routingState({ overrides: { kinds: [], tiers: [{ tier: 'custom', providers: [] }] } }))).toContain('1 override (tier custom);')
    })

    it('names the moves nobody promoted yet, with the kind, the tier, the agent and the day', () => {
      const summary = routingSummary(routingState({ adjustments: [move, { ...move, kind: 'prose', provider: 'codex', tier: 'edit', from: 'light', action: 'deescalate' }] }))
      expect(summary).toContain('2 local automatic adjustments not promoted (multi-file-feature → fix for claude-code, escalate on 2026-10-20; prose → edit for codex, deescalate on 2026-10-20;')
      expect(summary).toContain('sf agents routing report, promote or reset')
      expect(routingSummary(routingState({ adjustments: [move] }))).toContain('1 local automatic adjustment not promoted')
    })

    // #1520: a move whose tiers run other candidates now routes nothing, so it is never counted among the moves a route can come from
    it('says a lapsed move apart, and that no adjustment applies when every move lapsed', () => {
      const lapsed = { ...move, kind: 'scoped-edit', tier: 'build', from: 'edit', lapsed: true }
      expect(routingSummary(routingState({ adjustments: [move, lapsed] }))).toContain(
        'sf agents routing report, promote or reset); 1 lapsed, its tiers run other candidates now (scoped-edit → build for claude-code, escalate on 2026-10-20; sf agents routing reset clears it)'
      )
      expect(routingSummary(routingState({ adjustments: [lapsed] }))).toContain('shipped grid and shared overrides, no local adjustment; 1 lapsed, its tiers run other candidates now (')
      expect(routingSummary(routingState({ adjustments: [lapsed] }))).not.toContain('not promoted')
    })

    it('names a kind the adjustment cannot move, and counts the ones that are only waiting for evidence', () => {
      const summary = routingSummary(
        routingState({
          holds: [
            { kind: 'terminal-ci', provider: 'claude-code', reason: 'top-of-ladder', since: AT },
            { kind: 'tests', provider: 'claude-code', reason: 'trial-not-proven', since: AT },
            { kind: 'prose', provider: 'claude-code', reason: 'no-evidence', since: AT }
          ]
        })
      )
      expect(summary).toContain('terminal-ci (claude-code) held: top-of-ladder since 2026-10-20')
      expect(summary).toContain('2 other kinds left where they are for now')
      expect(summary).toContain('sf agents routing report')
    })

    it('says what is missing when the hooks are not in place, and what to do instead for a host without hooks', () => {
      const summary = routingSummary(
        routingState({
          capture: [
            { agent: 'codex', state: 'missing' },
            { agent: 'gemini-cli', state: 'not-enforced' }
          ]
        })
      )
      expect(summary).toContain('codex capture hook missing (run sf agents refresh --scope shared)')
      // FR-MAH-020, FR-MAH-021: a host without hooks says why, in the words of its profile, and says it is unavailable
      expect(summary).toContain('gemini-cli capture unavailable (No Gemini CLI guard or capture hook is installed by the harness; record its delegations with sf agents outcome record)')
    })

    it('does not call a hook enforced when nothing can run it, or when the host has not trusted it yet', () => {
      const summary = routingSummary(
        routingState({
          capture: [
            { agent: 'claude-code', state: 'declared-not-runnable' },
            { agent: 'codex', state: 'declared' }
          ]
        })
      )
      expect(summary).toContain('claude-code capture hook declared but the CLI it reaches (no CLI) cannot run sf agents outcome capture')
      expect(summary).toContain('delegations are not recorded')
      expect(summary).toContain('codex capture declared (Codex runs it once the .codex/ layer and the hook are trusted)')
      expect(summary).not.toContain('enforced')
    })

    // #1106 — the PreToolUse guard hook is said for each declared agent, next to the capture hook, so that a hook which fails open is never silent
    it('says whether the guard hook is in place for each agent, and what is missing when it is not', () => {
      expect(routingSummary(routingState({ guard: [{ agent: 'claude-code', state: 'enforced' }] }))).toContain('claude-code capture enforced; claude-code guard enforced')
      const summary = routingSummary(
        routingState({
          guard: [
            { agent: 'claude-code', state: 'declared-not-runnable' },
            { agent: 'codex', state: 'declared' },
            { agent: 'cursor', state: 'not-enforced' },
            { agent: 'other', state: 'missing' }
          ]
        })
      )
      expect(summary).toContain('claude-code guard hook declared but the CLI it reaches (no CLI) cannot run sf agents guard')
      expect(summary).toContain('an agent is not stopped from setting an escape hatch')
      expect(summary).toContain('codex guard declared (Codex runs it once the .codex/ layer and the hook are trusted)')
      expect(summary).toContain('cursor guard not enforced')
      expect(summary).toContain('other guard hook missing (run sf agents refresh --scope shared)')
    })

    // #1228 — the CLI a hook reaches is named: it is not always the one that writes the report
    it('names the CLI a hook reaches when it cannot run the hook or is older than the project', () => {
      const summary = routingSummary(
        routingState({
          capture: [{ agent: 'claude-code', state: 'declared-outdated-cli', cli: '/usr/local/bin/saasfoundryai', cliVersion: '1.2.0' }],
          guard: [{ agent: 'claude-code', state: 'declared-not-runnable', cli: '/usr/local/bin/saasfoundryai', cliVersion: '1.0.1' }]
        })
      )
      expect(summary).toContain("claude-code capture hook declared but the CLI it reaches (/usr/local/bin/saasfoundryai 1.2.0) is older than the project's harness")
      expect(summary).toContain('claude-code guard hook declared but the CLI it reaches (/usr/local/bin/saasfoundryai 1.0.1) cannot run sf agents guard')
    })

    it('says nothing of the guard when the report does not carry it', () => {
      expect(routingSummary(routingState())).not.toContain('guard')
      expect(routingSummary(routingState({ shellShape: 'off' }))).not.toContain('shell shape')
    })

    // #1251 — the mode ends the guard part of the line: refuse when the report does not say
    it('ends the guard text with what the hook does with a shell line that is not one plain command', () => {
      const guard = [{ agent: 'claude-code', state: 'enforced' as const }]
      expect(routingSummary(routingState({ guard }))).toContain('claude-code guard enforced; shell shape: refuse')
      expect(routingSummary(routingState({ guard, shellShape: 'warn' }))).toContain('; shell shape: warn (')
      expect(routingSummary(routingState({ guard, shellShape: 'off' }))).toContain('; shell shape: off (')
    })

    it('says an earlier release hook needs a refresh', () => {
      expect(routingSummary(routingState({ capture: [{ agent: 'claude-code', state: 'outdated' }] }))).toContain('capture hook outdated (run sf agents refresh --scope shared)')
    })

    it('says when the automatic adjustment is off, and never raises on an unreadable layer', () => {
      expect(routingSummary(routingState({ adjustment: 'off', capture: [enforced] }))).toContain('automatic adjustment off')
      expect(routingSummary({ error: 'Invalid local routing in x' })).toBe('unreadable (Invalid local routing in x)')
    })
  })

  describe('the status of a project', () => {
    let root: string
    const manifest = (harness?: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      writeFile(
        join(root, '.saasfoundry.json'),
        JSON.stringify({ version: '1.0.0-beta', projectName: 'status-demo', structure: 'cli', generatedAt: AT, ...extra, ...(harness ? { modules: { harness } } : {}) }, null, 2) + '\n'
      )
    const layer = () => join(root, '.git', 'saasfoundry')
    const report = async (captureProbe: CaptureProbe = runnable) => collectStatus(root, { checkNetwork: false, captureProbe })
    const render = async (renderer: typeof renderAgentFriendly, captureProbe: CaptureProbe = runnable) => {
      const status = await report(captureProbe)
      return renderer({ report: status, preconditions: evaluatePreconditions(status) })
    }
    const notDeposited = (agents: HarnessAgent[]) => tierFiles(agents).map(({ path }) => ({ path, state: 'missing' }))

    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'sf-status-routing-')))
      await exec('git', ['init', '-q', '-b', 'main'], { cwd: root, env: cleanEnv })
      await mkdir(join(root, '.claude/skills'), { recursive: true })
    })
    afterEach(async () => rm(root, { recursive: true, force: true }))

    it('has no routing line on a project without a harness', async () => {
      await manifest()
      expect((await report()).routing).toBeUndefined()
      expect(await render(renderAgentFriendly)).not.toContain('- routing:')
      expect(JSON.parse(await render(renderJson)).routing).toBeNull()
    })

    it('says the routing is the shipped one, and that the capture hooks are missing, on a harness that has none yet', async () => {
      await manifest({ version: 4, agents: ['claude-code', 'codex'] })
      expect((await report()).routing).toEqual({
        gridVersion: ROUTING_GRID_VERSION,
        overrides: { kinds: [], tiers: [] },
        tierAgents: notDeposited(['claude-code', 'codex']),
        adjustment: 'on',
        adjustments: [],
        holds: [],
        capture: [
          { agent: 'claude-code', state: 'missing' },
          { agent: 'codex', state: 'missing' }
        ],
        guard: [
          { agent: 'claude-code', state: 'missing' },
          { agent: 'codex', state: 'missing' }
        ],
        shellShape: 'refuse',
        captureErrors: { count: 0, since: expect.any(String) }
      })
      expect(await render(renderAgentFriendly)).toContain(
        `- routing: grid v${ROUTING_GRID_VERSION}, 0 overrides; shipped grid and shared overrides, no local adjustment; claude-code capture hook missing (run sf agents refresh --scope shared); codex capture hook missing (run sf agents refresh --scope shared); ` +
          'claude-code guard hook missing (run sf agents refresh --scope shared); codex guard hook missing (run sf agents refresh --scope shared)'
      )
    })

    // FR-MAH-021: Kimi Code is routed and has no hook the harness installs: it says guard and capture are unavailable, and why
    it('says the guard and the capture of kimi are unavailable with the reason its profile gives, and leaves the lines of Claude Code and Codex as they were', async () => {
      await manifest({ version: 4, agents: ['claude-code', 'codex', 'kimi'] })
      const status = await report()
      // FR-MAH-022: Kimi Code writes tier agents (not hooks), so its six files are compared with the grid like the others
      expect(status.routing).toMatchObject({
        tierAgents: notDeposited(['claude-code', 'codex', 'kimi']),
        capture: [
          { agent: 'claude-code', state: 'missing' },
          { agent: 'codex', state: 'missing' },
          { agent: 'kimi', state: 'not-enforced' }
        ],
        guard: [
          { agent: 'claude-code', state: 'missing' },
          { agent: 'codex', state: 'missing' },
          { agent: 'kimi', state: 'not-enforced' }
        ]
      })
      const text = await render(renderAgentFriendly)
      const reason =
        "Kimi Code reads its hooks from the user's own configuration only, never from the project, so the harness installs no guard or capture hook for it; the CLI's own guards still refuse an escape hatch"
      expect(text).toContain('claude-code capture hook missing (run sf agents refresh --scope shared); codex capture hook missing (run sf agents refresh --scope shared); ')
      expect(text).toContain(`kimi capture unavailable (${reason}; record its delegations with sf agents outcome record); `)
      expect(text).toContain(`kimi guard unavailable (${reason})`)
      expect(text).not.toContain('kimi capture not enforced')
      expect(text).not.toContain('kimi guard not enforced')
      expect(JSON.parse(await render(renderJson)).routing.guard).toContainEqual({ agent: 'kimi', state: 'not-enforced' })
    })

    it('shows the local moves, the holds and the enforced capture in the three outputs', async () => {
      await manifest({ version: 4, agents: ['claude-code'] })
      await mkdir(join(root, '.claude'), { recursive: true })
      await writeFile(join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: CLAUDE_CAPTURE_HOOKS }))
      await updateLocalRouting(layer(), () => ({
        next: {
          ...emptyLocalRouting(),
          kinds: { 'multi-file-feature': { 'claude-code': { tier: 'fix', from: 'build', action: 'escalate', at: AT, evidence: {} as never } } },
          holds: { 'terminal-ci': { 'claude-code': { reason: 'top-of-ladder', since: AT } } }
        },
        result: null
      }))
      const routing = (await report()).routing as StatusRouting
      expect(routing).toEqual({
        gridVersion: ROUTING_GRID_VERSION,
        overrides: { kinds: [], tiers: [] },
        tierAgents: notDeposited(['claude-code']),
        adjustment: 'on',
        adjustments: [{ ...move }],
        holds: [{ kind: 'terminal-ci', provider: 'claude-code', reason: 'top-of-ladder', since: AT }],
        capture: [{ agent: 'claude-code', state: 'enforced' }],
        guard: [{ agent: 'claude-code', state: 'missing' }],
        shellShape: 'refuse',
        captureErrors: { count: 0, since: expect.any(String) }
      })
      expect(await render(renderAgentFriendly)).toContain(
        `- routing: grid v${ROUTING_GRID_VERSION}, 0 overrides; 1 local automatic adjustment not promoted (multi-file-feature → fix for claude-code, escalate on`
      )
      expect(await render(renderAgentFriendly)).toContain('terminal-ci (claude-code) held: top-of-ladder since 2026-10-20')
      expect(await render(renderHuman)).toMatch(/Routing:.*1 local automatic adjustment not promoted/)
      // `since` is the clock of each collection: the two reads are a few milliseconds apart
      expect(JSON.parse(await render(renderJson)).routing).toEqual({ ...routing, captureErrors: { count: 0, since: expect.any(String) } })
    })

    it('reports a declared hook as not runnable when the project resolves no CLI that has the command', async () => {
      await manifest({ version: 4, agents: ['claude-code'] })
      await mkdir(join(root, '.claude'), { recursive: true })
      await writeFile(join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: CLAUDE_CAPTURE_HOOKS }))
      expect(((await report(notRunnable)).routing as { capture: unknown }).capture).toEqual([{ agent: 'claude-code', state: 'declared-not-runnable' }])
      expect(await render(renderAgentFriendly, notRunnable)).toContain('claude-code capture hook declared but the CLI it reaches (no CLI) cannot run sf agents outcome capture')
    })

    // #1228 — DiamondForge: an older global CLI the hooks reach, while status, run by a newer one, said both were in place
    describe('the CLI the hooks reach', () => {
      const ancient = async () => ({ runnable: false, cli: '/usr/local/bin/saasfoundryai', version: '1.0.1' })
      const older = async () => ({ runnable: true, cli: '/usr/local/bin/saasfoundryai', version: '1.1.0' })
      const check = async (probe: CaptureProbe, name: string) => evaluatePreconditions(await report(probe)).find((entry) => entry.name === name)!

      beforeEach(async () => {
        await manifest({ version: 5, agents: ['claude-code'] }, { version: '1.2.0' })
        await mkdir(join(root, '.claude'), { recursive: true })
        await writeFile(join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: { ...CLAUDE_CAPTURE_HOOKS, ...CLAUDE_GUARD_HOOKS } }))
      })

      it('fails the guard and warns on the capture when that CLI has no such command, naming it', async () => {
        const guard = await check(ancient, 'guardHook')
        expect(guard).toMatchObject({ status: 'fail', details: 'claude-code guard hook reaches /usr/local/bin/saasfoundryai 1.0.1, which cannot run `sf agents guard`' })
        expect(guard.remediation).toContain('npm install -D saasfoundryai-cli@1.2.0')
        const capture = await check(ancient, 'captureErrors')
        expect(capture).toMatchObject({
          status: 'warn',
          details: 'claude-code capture hook reaches /usr/local/bin/saasfoundryai 1.0.1, which cannot run `sf agents outcome capture`: delegations are not recorded'
        })
        expect(capture.remediation).toContain('npm install -g saasfoundryai-cli@latest')
      })

      // A CLI that runs the guard but predates the project is a `warn`, on purpose: a patch release must not put every
      // project that uses an older global CLI into `fail`.
      it('warns on the guard and the capture when that CLI runs them but is older than the version that last updated the project', async () => {
        expect((await report(older)).routing).toMatchObject({ guard: [{ agent: 'claude-code', state: 'declared-outdated-cli', cli: '/usr/local/bin/saasfoundryai', cliVersion: '1.1.0' }] })
        const guard = await check(older, 'guardHook')
        expect(guard).toMatchObject({
          status: 'warn',
          details: 'claude-code guard hook reaches /usr/local/bin/saasfoundryai 1.1.0, older than 1.2.0, the version that last updated this project'
        })
        expect(guard.remediation).toContain('npm install -D saasfoundryai-cli@1.2.0')
        expect(await check(older, 'captureErrors')).toMatchObject({ status: 'warn' })
      })

      it('is ok when that CLI is as new as the project', async () => {
        const current = async () => ({ runnable: true, cli: '/usr/local/bin/saasfoundryai', version: '1.2.0' })
        expect(await check(current, 'guardHook')).toMatchObject({ status: 'ok' })
        expect(await check(current, 'captureErrors')).toMatchObject({ status: 'ok' })
      })
    })

    // #1106 — the PreToolUse guard hook: said on the routing line for each declared agent, and a warning when it cannot work
    describe('the guard hook', () => {
      const guardOf = async (probe: CaptureProbe = runnable) => ((await report(probe)).routing as StatusRoutingState).guard
      const checkOf = async (probe: CaptureProbe = runnable) => {
        const status = await report(probe)
        return evaluatePreconditions(status).find((entry) => entry.name === 'guardHook')!
      }
      const settings = (hooks: object) => mkdir(join(root, '.claude'), { recursive: true }).then(() => writeFile(join(root, '.claude', 'settings.json'), JSON.stringify({ hooks })))
      const codexHooks = (hooks: object) => mkdir(join(root, '.codex'), { recursive: true }).then(() => writeFile(join(root, '.codex', 'hooks.json'), JSON.stringify({ hooks })))

      it('is enforced for Claude Code when the hook is declared and the project resolves a CLI that has the command', async () => {
        await manifest({ version: 5, agents: ['claude-code'] })
        await settings({ ...CLAUDE_CAPTURE_HOOKS, ...CLAUDE_GUARD_HOOKS })
        expect(await guardOf()).toEqual([{ agent: 'claude-code', state: 'enforced' }])
        expect(await render(renderAgentFriendly)).toContain('claude-code capture enforced; claude-code guard enforced')
        expect(await checkOf()).toMatchObject({ name: 'guardHook', status: 'ok', details: 'claude-code enforced' })
      })

      it('is declared for Codex, which runs a project hook once it is trusted', async () => {
        await manifest({ version: 5, agents: ['codex'] })
        await codexHooks({ PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: CODEX_GUARD_COMMAND }] }] })
        expect(await guardOf()).toEqual([{ agent: 'codex', state: 'declared' }])
        expect(await render(renderAgentFriendly)).toContain('codex guard declared (Codex runs it once the .codex/ layer and the hook are trusted)')
        expect(await checkOf()).toMatchObject({ status: 'ok' })
      })

      // #1228: a `fail`, no longer a `warn`: the guard looks declared and every call passes unchecked
      it('fails when the hook is declared and no CLI can run it: the call would go through unchecked', async () => {
        await manifest({ version: 5, agents: ['claude-code'] })
        await settings({ ...CLAUDE_CAPTURE_HOOKS, ...CLAUDE_GUARD_HOOKS })
        expect(await guardOf(notRunnable)).toEqual([{ agent: 'claude-code', state: 'declared-not-runnable' }])
        expect(await render(renderAgentFriendly, notRunnable)).toContain('claude-code guard hook declared but the CLI it reaches (no CLI) cannot run sf agents guard')
        expect(await checkOf(notRunnable)).toMatchObject({ status: 'fail', details: 'claude-code guard hook reaches no CLI, which cannot run `sf agents guard`' })
        expect((await checkOf(notRunnable)).remediation).toContain('npm install -D saasfoundryai-cli@')
      })

      it('warns when the hook is missing, for the agents that lack it only', async () => {
        await manifest({ version: 4, agents: ['claude-code', 'codex'] })
        await settings({ ...CLAUDE_CAPTURE_HOOKS, ...CLAUDE_GUARD_HOOKS })
        expect(await guardOf()).toEqual([
          { agent: 'claude-code', state: 'enforced' },
          { agent: 'codex', state: 'missing' }
        ])
        expect(await checkOf()).toMatchObject({ status: 'warn', details: 'codex guard hook missing' })
      })

      it('is skipped without a harness', async () => {
        await manifest()
        expect(await checkOf()).toMatchObject({ status: 'skip', details: 'No managed harness' })
      })

      // #1251 — what the hook does with a shell line that is not one plain command: refuse by absence, said when it is not
      describe('the shell shape mode', () => {
        const shapeOf = async () => ((await report()).routing as StatusRoutingState).shellShape

        it('is refuse when the manifest records nothing, and the routing line says so after the guard', async () => {
          await manifest({ version: 5, agents: ['claude-code'] })
          await settings({ ...CLAUDE_CAPTURE_HOOKS, ...CLAUDE_GUARD_HOOKS })
          expect(await shapeOf()).toBe('refuse')
          expect(await render(renderAgentFriendly)).toContain('claude-code guard enforced; shell shape: refuse')
          expect(await checkOf()).toMatchObject({ status: 'ok', details: 'claude-code enforced' })
        })

        it.each([
          ['warn', 'shell shape: warn (a chained, substituted or scripted line is flagged, not refused; sf agents shell-guard refuse)'],
          ['off', 'shell shape: off (the shape of a line is not checked; sf agents shell-guard refuse)']
        ])('is %s when the manifest records it, said on the routing line and in the precondition', async (mode, text) => {
          await manifest({ version: 5, agents: ['claude-code'], guard: { shellShape: mode } })
          await settings({ ...CLAUDE_CAPTURE_HOOKS, ...CLAUDE_GUARD_HOOKS })
          expect(await shapeOf()).toBe(mode)
          expect(await render(renderAgentFriendly)).toContain(`claude-code guard enforced; ${text}`)
          expect(await checkOf()).toMatchObject({ status: 'ok', details: `claude-code enforced; shell shape ${mode}` })
        })

        it('is refuse when the recorded value is one this release does not know', async () => {
          await manifest({ version: 5, agents: ['claude-code'], guard: { shellShape: 'allow' } })
          expect(await shapeOf()).toBe('refuse')
        })
      })
    })

    it('reads a manifest that switches the adjustment off', async () => {
      await manifest({ version: 4, agents: ['claude-code'], routing: { adjust: { enabled: false } } })
      expect(((await report()).routing as { adjustment: string }).adjustment).toBe('off')
    })

    it('never fails on a damaged layer: it says it is unreadable', async () => {
      await manifest({ version: 4, agents: ['claude-code'] })
      await mkdir(layer(), { recursive: true })
      await writeFile(localRoutingPath(layer()), '{ nope')
      const routing = (await report()).routing as { error: string }
      expect(routing.error).toContain('Invalid local routing')
      expect(await render(renderAgentFriendly)).toContain('- routing: unreadable (Invalid local routing')
    })

    it('is quiet about the routing outside a Git checkout, which has no clone to keep moves in', async () => {
      const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'sf-status-routing-nogit-')))
      try {
        await writeFile(join(elsewhere, '.saasfoundry.json'), JSON.stringify({ version: '1.0.0-beta', projectName: 'x', structure: 'cli', modules: { harness: { version: 4 } } }))
        expect((await collectStatus(elsewhere, { checkNetwork: false, captureProbe: runnable })).routing).toMatchObject({ adjustments: [] })
      } finally {
        await rm(elsewhere, { recursive: true, force: true })
      }
    })

    describe('the grid and the project overrides (#933)', () => {
      it('lists what modules.harness.routing replaces in the three outputs', async () => {
        await manifest({
          version: 4,
          agents: ['claude-code'],
          routing: { kinds: { 'multi-file-feature': { tier: 'plan' } }, tiers: { build: { 'claude-code': { model: 'claude-sonnet-5-5', effort: 'high' } } } }
        })
        const routing = (await report()).routing as StatusRoutingState
        expect(routing.gridVersion).toBe(ROUTING_GRID_VERSION)
        // The shipped Claude Code tiers name a family, so a full model id pins the tier to that version (#1516, AC-4)
        expect(routing.overrides).toEqual({
          kinds: [{ kind: 'multi-file-feature', tier: 'plan' }],
          tiers: [{ tier: 'build', providers: ['claude-code'], pinned: [{ provider: 'claude-code', model: 'claude-sonnet-5-5', newer: 'claude-sonnet-5-6', family: 'sonnet' }] }]
        })
        // The pin is older than a version the catalogue lists: the line says how to follow the family again, as information (#1516)
        const line = 'tier build for claude-code (pinned to claude-sonnet-5-5; claude-sonnet-5-6 is listed, to follow the family write sonnet in its place, then sf agents refresh --scope shared)'
        expect(await render(renderAgentFriendly)).toContain(`- routing: grid v${ROUTING_GRID_VERSION}, 2 overrides (multi-file-feature → plan; ${line}); `)
        expect(await render(renderHuman)).toMatch(/Routing:.*2 overrides \(multi-file-feature → plan; tier build for claude-code \(pinned to claude-sonnet-5-5; claude-sonnet-5-6 is listed/)
        expect(JSON.parse(await render(renderJson)).routing).toMatchObject({ gridVersion: ROUTING_GRID_VERSION, overrides: routing.overrides })
      })

      // #1516 AC-4: pinned means a version chosen by the developer; a family alias, another host and a model nobody pinned are not
      it('reports a tier as pinned only when a full model id replaces the family the shipped tier names', async () => {
        await manifest({
          version: 4,
          agents: ['claude-code', 'codex'],
          routing: {
            tiers: {
              build: { 'claude-code': { model: 'opus', effort: 'high' } },
              fix: { 'claude-code': { model: 'claude-opus-5-5', effort: 'medium' }, codex: { model: 'gpt-6.1-sol', effort: 'high' } },
              plan: { 'claude-code': { model: 'us.anthropic.claude-opus-5-5-v1:0', effort: 'high' } }
            }
          }
        })
        const routing = (await report()).routing as StatusRoutingState
        expect(routing.overrides.tiers).toEqual([
          { tier: 'build', providers: ['claude-code'] },
          { tier: 'fix', providers: ['claude-code', 'codex'], pinned: [{ provider: 'claude-code', model: 'claude-opus-5-5', newer: 'claude-opus-5-6', family: 'opus' }] },
          { tier: 'plan', providers: ['claude-code'], pinned: [{ provider: 'claude-code', model: 'us.anthropic.claude-opus-5-5-v1:0', newer: 'claude-opus-5-6', family: 'opus' }] }
        ])
        const text = await render(renderAgentFriendly)
        expect(text).toContain('tier build for claude-code;')
        expect(text).toContain(
          'tier fix for claude-code (pinned to claude-opus-5-5; claude-opus-5-6 is listed, to follow the family write opus in its place, then sf agents refresh --scope shared), codex;'
        )
        expect(text).toContain('tier plan for claude-code (pinned to us.anthropic.claude-opus-5-5-v1:0; claude-opus-5-6 is listed, to follow the family write opus in its place')
      })

      // #1516 point 3: said only when the pin is older than a version the catalogue lists, and only as information
      it('says how to follow the family only when the pinned version is older than a listed one, and never as a warning', async () => {
        await manifest({
          version: 4,
          agents: ['claude-code'],
          routing: {
            tiers: {
              fix: { 'claude-code': { model: 'claude-opus-5-6', effort: 'medium' } },
              light: { 'claude-code': { model: 'claude-haiku-5-5', effort: 'low' } },
              edit: { 'claude-code': { model: 'claude-opus-9-9', effort: 'high' } },
              plan: { 'claude-code': { model: 'claude-opus-5-5-20261001', effort: 'high' } }
            }
          }
        })
        const text = await render(renderAgentFriendly)
        // The newest listed version, the only listed version of a family and a version nobody lists are never called old
        expect(text).toContain('tier fix for claude-code (pinned to claude-opus-5-6);')
        expect(text).toContain('tier light for claude-code (pinned to claude-haiku-5-5);')
        expect(text).toContain('tier edit for claude-code (pinned to claude-opus-9-9);')
        // A dated snapshot of an older version is that version
        expect(text).toContain('tier plan for claude-code (pinned to claude-opus-5-5-20261001; claude-opus-5-6 is listed, to follow the family write opus in its place')
        // Information on the routing line: no precondition turns into a warning or a failure because of it
        const checks = evaluatePreconditions(await report())
        expect(
          checks.filter((entry) => entry.status !== 'ok' && entry.status !== 'skip' && /pinned|follow the family|is listed/i.test(`${entry.name} ${entry.details ?? ''} ${entry.remediation ?? ''}`))
        ).toEqual([])
      })

      it('says nothing of a pin when the project keeps the shipped routing', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        const routing = (await report()).routing as StatusRoutingState
        expect(routing.overrides).toEqual({ kinds: [], tiers: [] })
        expect(await render(renderAgentFriendly)).not.toContain('pinned')
      })
    })

    // #1516 point 5: a run that carries no version counts in no window, so the routing learns nothing from it: status says so, once, and only then
    describe('the recent runs that carry no version', () => {
      const NOW = new Date('2026-11-07T10:00:00.000Z')
      const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString()
      const record = (n: number, model: string | null, hours: number, extra: { refs?: string[]; host?: 'claude-code' | 'manual' } = {}) =>
        buildRunRecord({
          host: extra.host ?? 'claude-code',
          eventKey: `no-version-${n}`,
          provider: 'claude-code',
          tier: 'build',
          taskKind: 'multi-file-feature',
          model,
          effort: 'xhigh',
          at: hoursAgo(hours),
          durationMs: 60_000,
          outcome: 'pass',
          checks: ['type-check'],
          evidenceRefs: extra.refs ?? []
        })
      const collect = async () => collectStatus(root, { checkNetwork: false, captureProbe: runnable, now: () => NOW })
      const line = async () => routingSummary((await collect()).routing as StatusRoutingState)

      it('says nothing while no run is recorded, and nothing while every recent run names its version', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        expect(await line()).not.toContain('carry no version')
        await appendRun(layer(), record(1, 'claude-sonnet-5-6', 2))
        await appendRun(layer(), record(2, 'claude-sonnet-5-5', 3))
        const status = await collect()
        expect((status.routing as StatusRoutingState).versionless).toBeUndefined()
        expect(await line()).not.toContain('carry no version')
      })

      it('says in one line how many of the recent runs of a coding agent carry none, so nothing is learnt from them', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await appendRun(layer(), record(1, 'claude-sonnet-5-6', 2))
        await appendRun(layer(), record(2, 'sonnet', 3))
        await appendRun(layer(), record(3, 'claude-sonnet-5-6', 4, { refs: [VERSION_UNKNOWN_REF] }))
        const status = await collect()
        expect((status.routing as StatusRoutingState).versionless).toEqual([{ provider: 'claude-code', runs: 3, unversioned: 2 }])
        const summary = routingSummary(status.routing as StatusRoutingState)
        expect(summary).toContain('; claude-code: 2 of its 3 runs of the last 7 days carry no version, so nothing is learnt from them (sf agents routing report)')
        expect(summary.match(/carry no version/g)).toHaveLength(1)
        // Information on the routing line, never a precondition
        expect(evaluatePreconditions(status).filter((entry) => entry.status !== 'ok' && entry.status !== 'skip' && /carry no version/.test(`${entry.details ?? ''}`))).toEqual([])
        expect(JSON.parse(renderJson({ report: status, preconditions: evaluatePreconditions(status) })).routing.versionless).toEqual([{ provider: 'claude-code', runs: 3, unversioned: 2 }])
      })

      it('leaves out the runs older than the window and the runs recorded by hand', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await appendRun(layer(), record(1, 'sonnet', 24 * 8))
        await appendRun(layer(), record(2, 'sonnet', 2, { host: 'manual' }))
        await appendRun(layer(), record(3, 'claude-sonnet-5-6', 2))
        expect(await line()).not.toContain('carry no version')
      })

      it('never fails on a ledger it cannot read', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await mkdir(layer(), { recursive: true })
        await writeFile(join(layer(), 'delegations.jsonl'), '{ not json\n')
        const status = await collect()
        expect('error' in (status.routing as object)).toBe(false)
        expect(await line()).not.toContain('carry no version')
      })
    })

    // FR-AEX-018 (AC-3): a version the price table does not list is named, with the version whose price stood in for it
    describe('the recent runs priced as another version (#1518)', () => {
      const NOW = new Date('2026-11-07T10:00:00.000Z')
      const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString()
      const record = (n: number, model: string, hours: number, extra: { provider?: 'claude-code' | 'codex'; host?: 'claude-code' | 'manual' } = {}) =>
        buildRunRecord({
          host: extra.host ?? 'claude-code',
          eventKey: `estimated-${n}`,
          provider: extra.provider ?? 'claude-code',
          tier: 'build',
          taskKind: 'multi-file-feature',
          model,
          effort: 'xhigh',
          at: hoursAgo(hours),
          durationMs: 60_000,
          tokens: { input: 100_000, output: 20_000, cacheRead: 0, cacheWrite: 0 },
          outcome: 'pass',
          checks: ['type-check']
        })
      const collect = async () => collectStatus(root, { checkNetwork: false, captureProbe: runnable, now: () => NOW })
      const estimated = async () => ((await collect()).routing as StatusRoutingState).estimatedPrices
      const SAID =
        '; estimated prices: claude-sonnet-5-7 priced as claude-sonnet-5-6 (sonnet), 2 runs of the last 7 days (the price table of this CLI does not list it, so their cost is an estimate: sf agents routing report)'

      it('says nothing while every recent run is priced for the version it ran', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await appendRun(layer(), record(1, 'claude-sonnet-5-6', 2))
        await appendRun(layer(), record(2, 'claude-sonnet-5-5', 3))
        expect(await estimated()).toBeUndefined()
        expect(routingSummary((await collect()).routing as StatusRoutingState)).not.toContain('estimated prices')
      })

      it('names the version the table does not list and the one that stood in for it, in the line and in the JSON', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await appendRun(layer(), record(1, 'claude-sonnet-5-7', 2))
        await appendRun(layer(), record(2, 'claude-sonnet-5-7', 3))
        await appendRun(layer(), record(3, 'claude-sonnet-5-6', 4))
        const status = await collect()
        expect(await estimated()).toEqual([{ version: 'claude-sonnet-5-7', pricedAs: 'claude-sonnet-5-6', family: 'sonnet', runs: 2 }])
        expect(routingSummary(status.routing as StatusRoutingState)).toContain(SAID)
        // Information on the routing line, never a precondition
        expect(evaluatePreconditions(status).filter((entry) => entry.status !== 'ok' && entry.status !== 'skip' && /estimated price/.test(`${entry.details ?? ''}`))).toEqual([])
        expect(JSON.parse(renderJson({ report: status, preconditions: evaluatePreconditions(status) })).routing.estimatedPrices).toEqual([
          { version: 'claude-sonnet-5-7', pricedAs: 'claude-sonnet-5-6', family: 'sonnet', runs: 2 }
        ])
      })

      it('leaves out the runs older than the window and a version with no family to be priced from', async () => {
        await manifest({ version: 4, agents: ['claude-code', 'codex'] })
        await appendRun(layer(), record(1, 'claude-sonnet-5-7', 24 * 8))
        await appendRun(layer(), record(2, 'gpt-6.2-sol', 2, { provider: 'codex' }))
        expect(await estimated()).toBeUndefined()
      })

      it('counts a run recorded by hand too: the report counts its cost, and it is as much an estimate', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await appendRun(layer(), record(1, 'claude-sonnet-5-7', 2, { host: 'manual' }))
        expect(await estimated()).toEqual([{ version: 'claude-sonnet-5-7', pricedAs: 'claude-sonnet-5-6', family: 'sonnet', runs: 1 }])
      })

      const commitManifest = async () => {
        await exec('git', ['add', '.saasfoundry.json'], { cwd: root, env: cleanEnv })
        await exec('git', ['-c', 'user.name=spec', '-c', 'user.email=spec@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'manifest'], { cwd: root, env: cleanEnv })
      }
      const OWN_PRICE = { adjust: { prices: { 'claude-sonnet-5-7': { input: '1.00', output: '5.00' } } } }

      it('says nothing of a version the project declared a price for: it is a price, not an estimate', async () => {
        await manifest({ version: 4, agents: ['claude-code'], routing: OWN_PRICE })
        await commitManifest()
        await appendRun(layer(), record(1, 'claude-sonnet-5-7', 2))
        expect(await estimated()).toBeUndefined()
      })

      // The report reads the prices of the committed working branch; status read the manifest of the worktree, so the two could price one ledger differently
      it('reads the prices of the committed manifest, as the report does: a price only this worktree declares is not one yet', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await commitManifest()
        await manifest({ version: 4, agents: ['claude-code'], routing: OWN_PRICE })
        await appendRun(layer(), record(1, 'claude-sonnet-5-7', 2))
        expect(await estimated()).toEqual([{ version: 'claude-sonnet-5-7', pricedAs: 'claude-sonnet-5-6', family: 'sonnet', runs: 1 }])
        // Committed, the same price is the one both read
        await commitManifest()
        expect(await estimated()).toBeUndefined()
      })

      it('reads the price a worktree declared and the commit no longer holds as no price: the commit is what a decision stands on', async () => {
        await manifest({ version: 4, agents: ['claude-code'], routing: OWN_PRICE })
        await commitManifest()
        await manifest({ version: 4, agents: ['claude-code'] })
        await appendRun(layer(), record(1, 'claude-sonnet-5-7', 2))
        expect(await estimated()).toBeUndefined()
      })

      // The Agent tool's `model` parameter, or a forced variable, can run another family than the tier's
      it('names a version left unpriced because it is of another family than its tier, in the line and in the JSON', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await appendRun(layer(), record(1, 'claude-opus-5-7', 2))
        await appendRun(layer(), record(2, 'claude-opus-5-7', 3))
        await appendRun(layer(), record(3, 'claude-sonnet-5-7', 4))
        const status = await collect()
        const routing = status.routing as StatusRoutingState
        expect(routing.notEstimatedPrices).toEqual([{ version: 'claude-opus-5-7', family: 'sonnet', ofFamily: 'opus', runs: 2 }])
        // The Sonnet is still estimated, and apart
        expect(routing.estimatedPrices).toEqual([{ version: 'claude-sonnet-5-7', pricedAs: 'claude-sonnet-5-6', family: 'sonnet', runs: 1 }])
        expect(routingSummary(routing)).toContain(
          '; not estimated: claude-opus-5-7, 2 runs of the last 7 days on a tier of the sonnet family (it is of another family, so unpriced: declare its price in modules.harness.routing.adjust.prices; sf agents routing report)'
        )
        expect(JSON.parse(renderJson({ report: status, preconditions: evaluatePreconditions(status) })).routing.notEstimatedPrices).toEqual([
          { version: 'claude-opus-5-7', family: 'sonnet', ofFamily: 'opus', runs: 2 }
        ])
      })

      it('says nothing of it when no recent run was left unpriced for that reason', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await appendRun(layer(), record(1, 'claude-sonnet-5-7', 2))
        const routing = (await collect()).routing as StatusRoutingState
        expect(routing.notEstimatedPrices).toBeUndefined()
        expect(routingSummary(routing)).not.toContain('not estimated')
      })

      it('never fails on a ledger it cannot read', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await mkdir(layer(), { recursive: true })
        await writeFile(join(layer(), 'delegations.jsonl'), '{ not json\n')
        expect(await estimated()).toBeUndefined()
      })
    })

    // #1105 — the host discards the output of a capture hook, so a failure leaves no other trace than this
    describe('the capture errors', () => {
      const NOW = new Date('2026-11-07T10:00:00.000Z')
      const day = 86_400_000
      const failure = (message: string, daysAgo: number, stage: 'payload' | 'ledger' | 'adjustment' | 'ignored' = 'ledger') =>
        appendCaptureError(layer(), { host: 'claude-code', event: 'SubagentStop', stage, message }, () => new Date(NOW.getTime() - daysAgo * day))
      const collect = async () => collectStatus(root, { checkNetwork: false, captureProbe: runnable, now: () => NOW })
      const checkOf = async () => evaluatePreconditions(await collect()).find((entry) => entry.name === 'captureErrors')!

      it('says nothing on the routing line, and an ok precondition, while the log is empty', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        const status = await collect()
        expect((status.routing as StatusRoutingState).captureErrors).toEqual({ count: 0, since: '2026-10-31T10:00:00.000Z' })
        expect(routingSummary(status.routing as StatusRoutingState)).not.toContain('capture error')
        expect(await checkOf()).toEqual({ name: 'captureErrors', description: 'Delegation capture records every run', status: 'ok', details: 'No capture error in the last 7 days' })
      })

      it('counts the errors of the last 7 days, names the last one on the routing line, and warns with where to look', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await failure('the hook payload is not valid JSON', 12, 'payload')
        await failure('the ledger is locked by another process', 3, 'ledger')
        await failure('the routing adjustment was skipped (EACCES)', 1, 'adjustment')
        const status = await collect()
        const routing = status.routing as StatusRoutingState
        expect(routing.captureErrors).toMatchObject({ count: 2, last: { at: '2026-11-06T10:00:00.000Z', stage: 'adjustment', message: 'the routing adjustment was skipped (EACCES)' } })
        const line = routingSummary(routing)
        expect(line).toContain('; 2 capture errors in 7 days, last 2026-11-06: the routing adjustment was skipped (EACCES)')
        expect(renderAgentFriendly({ report: status, preconditions: evaluatePreconditions(status) })).toContain(`- routing: grid v${ROUTING_GRID_VERSION}`)
        // Rendered from the status collected at NOW: `render` collects again with the real clock, and the errors above are seeded against NOW
        expect(renderHuman({ report: status, preconditions: evaluatePreconditions(status) })).toMatch(/Routing:.*2 capture errors in 7 days/)
        const warning = await checkOf()
        expect(warning).toMatchObject({ status: 'warn', details: '2 capture errors in the last 7 days; last 2026-11-06T10:00:00.000Z (adjustment): the routing adjustment was skipped (EACCES)' })
        expect(warning.remediation).toContain('capture-errors.jsonl')
        expect(warning.remediation).toContain('sf agents routing report')
      })

      it('speaks of one error in the singular, and forgets an error older than the window', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await failure('an old failure', 9)
        expect((await checkOf()).status).toBe('ok')
        await failure('a recent one', 1)
        expect(routingSummary((await collect()).routing as StatusRoutingState)).toContain('; 1 capture error in 7 days, last 2026-11-06: a recent one')
        expect((await checkOf()).details).toMatch(/^1 capture error in the last 7 days; /)
      })

      it('carries the field additively in the JSON, next to the keys it already had', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await failure('the ledger is locked', 1)
        const status = await collect()
        const json = JSON.parse(renderJson({ report: status, preconditions: evaluatePreconditions(status) }))
        expect(Object.keys(json.routing)).toEqual(['gridVersion', 'overrides', 'tierAgents', 'adjustment', 'adjustments', 'holds', 'capture', 'guard', 'shellShape', 'captureErrors'])
        expect(json.routing.captureErrors).toMatchObject({ count: 1, since: '2026-10-31T10:00:00.000Z', last: { stage: 'ledger', message: 'the ledger is locked' } })
      })

      it('is skipped without a harness, or when the routing cannot be read, and never fails the status', async () => {
        await manifest()
        expect(await checkOf()).toMatchObject({ status: 'skip', details: 'No managed harness' })
        await manifest({ version: 4, agents: ['claude-code'] })
        await mkdir(layer(), { recursive: true })
        await writeFile(localRoutingPath(layer()), '{ nope')
        expect(await checkOf()).toMatchObject({ status: 'skip', details: 'The routing could not be read' })
      })

      it('counts nothing outside a Git checkout, which has no log to read', async () => {
        const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'sf-status-capture-nogit-')))
        try {
          await writeFile(join(elsewhere, '.saasfoundry.json'), JSON.stringify({ version: '1.0.0-beta', projectName: 'x', structure: 'cli', modules: { harness: { version: 4 } } }))
          const status = await collectStatus(elsewhere, { checkNetwork: false, captureProbe: runnable, now: () => NOW })
          expect((status.routing as StatusRoutingState).captureErrors).toEqual({ count: 0, since: '2026-10-31T10:00:00.000Z' })
        } finally {
          await rm(elsewhere, { recursive: true, force: true })
        }
      })
    })

    describe('the tier agents (#933)', () => {
      const deposit = async (files = tierFiles()) => {
        for (const file of files) {
          await mkdir(dirname(join(root, file.path)), { recursive: true })
          await writeFile(join(root, file.path), file.content)
        }
      }
      const states = async () => ((await report()).routing as StatusRoutingState).tierAgents
      const precondition = async () => {
        const status = await report()
        return evaluatePreconditions(status).find((entry) => entry.name === 'tierAgents')!
      }
      const BUILD = '.claude/agents/sf-build.md'
      const stateOf = async (path: string) => (await states()).find((entry) => entry.path === path)?.state

      it('finds every tier agent in place when the files are the render', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await deposit()
        expect(await states()).toEqual(tierFiles().map(({ path }) => ({ path, state: 'ok' })))
        expect(await precondition()).toMatchObject({ status: 'ok', details: `${tierFiles().length} match routing grid v${ROUTING_GRID_VERSION}` })
      })

      it('warns about a missing tier agent and sends it to a refresh', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await deposit(tierFiles().filter(({ path }) => path !== BUILD))
        expect(await stateOf(BUILD)).toBe('missing')
        const warning = await precondition()
        expect(warning).toMatchObject({ status: 'warn', details: `${BUILD} missing` })
        expect(warning.remediation).toContain('sf agents refresh --scope shared')
        expect(warning.remediation).not.toContain('Restore')
        expect(await render(renderAgentFriendly)).toContain(`- [warn] Tier agents match the routing grid — ${BUILD} missing`)
      })

      it('warns about an edited tier agent, whatever baseline the manifest records, and keeps the file as it is', async () => {
        const [build] = tierFiles().filter(({ path }) => path === BUILD)
        await manifest({ version: 4, agents: ['claude-code'] }, { fileHashes: { [BUILD]: sha(build.content) } })
        await deposit()
        await writeFile(join(root, BUILD), `${build.content}\nAlways answer in French.\n`)
        expect(await stateOf(BUILD)).toBe('edited')
        const warning = await precondition()
        expect(warning).toMatchObject({ status: 'warn', details: `${BUILD} edited` })
        expect(warning.remediation).toContain(`Restore ${BUILD}`)
        expect(warning.remediation).toContain('modules.harness.routing')
        expect(warning.remediation).toContain('sf agents refresh --scope shared')
        expect(warning.remediation).not.toContain('to regenerate the missing and outdated ones')
        // Read-only: no sidecar, and the edit is still there.
        expect(await readFile(join(root, BUILD), 'utf8')).toContain('Always answer in French.')
        expect((await readdir(join(root, '.claude/agents'))).filter((name) => name.endsWith('.saasfoundry.new'))).toEqual([])
      })

      it('calls a file that differs from the render without any recorded baseline edited, as the refresh does', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await deposit()
        await writeFile(join(root, BUILD), 'something else\n')
        expect(await stateOf(BUILD)).toBe('edited')
      })

      it('calls an unedited tier agent outdated when the overrides moved on, and sends it to a refresh', async () => {
        const shipped = tierFiles()
        const baselines = Object.fromEntries(shipped.map((file) => [file.path, sha(file.content)]))
        await manifest({ version: 4, agents: ['claude-code'], routing: { tiers: { build: { 'claude-code': { model: 'claude-sonnet-5-5', effort: 'high' } } } } }, { fileHashes: baselines })
        await deposit(shipped)
        expect(await stateOf(BUILD)).toBe('outdated')
        expect((await states()).filter((entry) => entry.state !== 'outdated').every((entry) => entry.state === 'ok')).toBe(true)
        const warning = await precondition()
        expect(warning).toMatchObject({ status: 'warn', details: `${BUILD} outdated` })
        expect(warning.remediation).toContain('sf agents refresh --scope shared')
        expect(warning.remediation).not.toContain('Restore')
      })

      it('reports a mix of states with the remediation of each', async () => {
        const shipped = tierFiles()
        const baselines = Object.fromEntries(shipped.map((file) => [file.path, sha(file.content)]))
        await manifest({ version: 4, agents: ['claude-code'], routing: { tiers: { build: { 'claude-code': { model: 'claude-sonnet-5-5', effort: 'high' } } } } }, { fileHashes: baselines })
        await deposit(shipped.filter(({ path }) => path !== '.claude/agents/sf-fix.md'))
        await writeFile(join(root, '.claude/agents/sf-plan.md'), 'edited\n')
        const warning = await precondition()
        const expected: Record<string, string> = { [BUILD]: 'outdated', '.claude/agents/sf-fix.md': 'missing', '.claude/agents/sf-plan.md': 'edited' }
        expect(warning.details).toBe(
          shipped
            .filter(({ path }) => expected[path])
            .map(({ path }) => `${path} ${expected[path]}`)
            .join('; ')
        )
        expect(warning.remediation).toContain('to regenerate the missing and outdated ones')
        expect(warning.remediation).toContain('Restore .claude/agents/sf-plan.md')
      })

      it('reads the baseline of a tier agent a local setup wrote in the private inventory of the clone', async () => {
        const shipped = tierFiles()
        await manifest({ version: 4, agents: ['claude-code'], routing: { tiers: { build: { 'claude-code': { model: 'claude-sonnet-5-5', effort: 'high' } } } } })
        await deposit(shipped)
        // Nothing records the shipped render as a baseline yet: the refresh would call the file edited.
        expect(await stateOf(BUILD)).toBe('edited')
        await mkdir(layer(), { recursive: true })
        await writeFile(join(layer(), 'agents.json'), JSON.stringify({ version: 1, agents: [], fileHashes: Object.fromEntries(shipped.map((file) => [file.path, sha(file.content)])) }))
        expect(await stateOf(BUILD)).toBe('outdated')
      })

      it('says so, and does not fail, when the private inventory cannot be read', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await deposit()
        await writeFile(join(root, BUILD), 'edited\n')
        await mkdir(layer(), { recursive: true })
        await writeFile(join(layer(), 'agents.json'), '{ nope')
        const routing = (await report()).routing as StatusRoutingState
        expect(routing.tierAgents).toEqual([])
        expect(routing.tierAgentsIssue).toContain('Invalid private agent inventory')
        expect(await precondition()).toMatchObject({ status: 'warn' })
      })

      it('says so, and does not fail, when the overrides cannot be rendered', async () => {
        await manifest({ version: 4, agents: ['claude-code'], routing: { kinds: { prose: { tier: 'nowhere' } } } })
        const routing = (await report()).routing as StatusRoutingState
        expect(routing.tierAgents).toEqual([])
        expect(routing.tierAgentsIssue).toContain("routing.kinds.prose.tier 'nowhere' is neither shipped nor declared")
        expect(routing.tierAgentsIssue).not.toContain('\n')
        const warning = await precondition()
        expect(warning.status).toBe('warn')
        expect(warning.remediation).toContain('modules.harness.routing')
        expect(warning.remediation).toContain('sf agents refresh --scope shared')
      })

      it('treats a tier agent the refresh would refuse to touch, a link for instance, as edited', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await deposit()
        await writeFile(join(root, 'elsewhere.md'), tierFiles().find(({ path }) => path === BUILD)!.content)
        await rm(join(root, BUILD))
        await symlink(join(root, 'elsewhere.md'), join(root, BUILD))
        expect(await stateOf(BUILD)).toBe('edited')
      })

      it('covers each routed coding agent, and none that the grid does not route', async () => {
        await manifest({ version: 4, agents: ['claude-code', 'codex', 'gemini-cli'] })
        const paths = (await states()).map((entry) => entry.path)
        expect(paths).toEqual(tierFiles(['claude-code', 'codex']).map(({ path }) => path))
        expect(paths.some((path) => path.startsWith('.codex/agents/'))).toBe(true)

        await manifest({ version: 4, agents: ['gemini-cli'] })
        expect(await states()).toEqual([])
        expect(await precondition()).toMatchObject({ status: 'skip' })
      })

      it('is skipped without a harness, and when the routing could not be read', async () => {
        await manifest()
        expect(await precondition()).toMatchObject({ status: 'skip', details: 'No managed harness' })
        await manifest({ version: 4, agents: ['claude-code'] })
        await mkdir(layer(), { recursive: true })
        await writeFile(localRoutingPath(layer()), '{ nope')
        expect(await precondition()).toMatchObject({ status: 'skip', details: 'The routing could not be read' })
      })

      it('gives the same facts to the JSON output', async () => {
        await manifest({ version: 4, agents: ['claude-code'] })
        await deposit(tierFiles().filter(({ path }) => path !== BUILD))
        const json = JSON.parse(await render(renderJson))
        expect(json.routing.tierAgents).toContainEqual({ path: BUILD, state: 'missing' })
        expect(json.preconditions.find((entry: { name: string }) => entry.name === 'tierAgents')).toMatchObject({ status: 'warn', details: `${BUILD} missing` })
      })
    })
  })
})
