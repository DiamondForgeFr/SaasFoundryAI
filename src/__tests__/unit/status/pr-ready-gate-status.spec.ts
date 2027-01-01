import { execFileSync } from '../../helpers/bounded-child'

import chalk from 'chalk'
import { mkdtemp, realpath, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { collectStatus } from '../../../status/collect'
import { renderAgentFriendly, renderHuman, renderJson } from '../../../status/render'

// #1417 (FR-CIP-003) — `sf status` says which check makes a pull request ready where the project places it: the local statuses (unchanged), the
// local statuses published from a machine, or the required checks of the base branch on GitHub. The `localCiGate` of the report keeps its shape.

// Without colour of its own the output can be read as text, whatever terminal runs the suite (the local CI of MoltenTerm sets one)
const colourLevel = chalk.level
beforeAll(() => {
  chalk.level = 0
})
afterAll(() => {
  chalk.level = colourLevel
})

const AT = '2026-12-20T08:00:00.000Z'
const machine = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', trusted: true, ...extra })

describe('the pull-request-ready gate in sf status (#1417)', () => {
  let root: string
  const write = async (ci: unknown, tool = 'github-projects') =>
    writeFile(
      join(root, '.saasfoundry.json'),
      JSON.stringify({
        version: '1.0.0-beta',
        projectName: 'status-demo',
        structure: 'cli',
        generatedAt: AT,
        workflow: { tool, localCi: { requiredStatuses: ['local-unit', 'local-lint'] } },
        ...(ci === undefined ? {} : { ci })
      })
    )
  const report = () => collectStatus(root, { checkNetwork: false })
  const render = async (renderer: typeof renderAgentFriendly) => renderer({ report: await report(), preconditions: [] })

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'sf-status-pr-ready-')))
  })
  afterEach(async () => rm(root, { recursive: true, force: true }))

  it('keeps the line of a project that records nothing exactly as it was, in the three outputs', async () => {
    await write(undefined)
    expect(await render(renderAgentFriendly)).toContain('- local-ci-gate: 2 statuses from workflow.localCi.requiredStatuses\n')
    expect(await render(renderHuman)).toContain('local-ci gate: 2 statuses from workflow.localCi.requiredStatuses')
    const json = JSON.parse(await render(renderJson))
    expect(json.localCiGate).toMatchObject({ source: 'manifest', requiredStatuses: ['local-unit', 'local-lint'] })
    expect(json.prReadyGate).toMatchObject({ resource: 'local', mode: 'statuses', recorded: false })
  })

  it('says the same for a check placed on this computer', async () => {
    await write({ placement: { prReady: 'local' } })
    expect(await render(renderAgentFriendly)).toContain('- local-ci-gate: 2 statuses from workflow.localCi.requiredStatuses\n')
    expect(JSON.parse(await render(renderJson)).prReadyGate).toMatchObject({ resource: 'local', mode: 'statuses', recorded: true })
  })

  it('names the required checks of the base branch for a check placed on GitHub, and keeps the local list as the localCiGate of the report', async () => {
    await write({ placement: { prReady: 'github' } })
    const agent = await render(renderAgentFriendly)
    expect(agent).toContain('- local-ci-gate: the required checks of the base branch on GitHub (ci.placement.prReady: github)\n')
    expect(agent).not.toContain('workflow.localCi.requiredStatuses')
    expect(await render(renderHuman)).toContain('local-ci gate: the required checks of the base branch on GitHub (ci.placement.prReady: github)')
    const json = JSON.parse(await render(renderJson))
    expect(json.prReadyGate).toMatchObject({ resource: 'github', mode: 'forge', recorded: true, allowedProvenance: [] })
    expect(json.prReadyGate.statuses).toBeUndefined()
    expect(json.localCiGate).toMatchObject({ source: 'manifest', requiredStatuses: ['local-unit', 'local-lint'] })
  })

  it('says where the statuses are published from, for a machine an executor drives', async () => {
    await write({ resources: { machines: [machine()] }, placement: { prReady: 'mac-mini' } })
    expect(await render(renderAgentFriendly)).toContain('- local-ci-gate: 2 statuses from workflow.localCi.requiredStatuses, published from mac-mini (ci.placement.prReady: mac-mini)\n')
    expect(JSON.parse(await render(renderJson)).prReadyGate).toMatchObject({ resource: 'mac-mini', mode: 'statuses', via: 'executor', allowedProvenance: ['mac-mini'] })
  })

  it('names the required checks of GitHub, run on the machine, for a self-hosted runner', async () => {
    // a self-hosted runner is a Linux machine (#1423): a Mac or a Windows machine recorded as one takes no work
    await write({ resources: { machines: [{ label: 'build-box', platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }] }, placement: { prReady: 'build-box' } })
    expect(await render(renderAgentFriendly)).toContain('- local-ci-gate: the required checks of the base branch on GitHub, run on build-box, a self-hosted runner (ci.placement.prReady: build-box)\n')
    expect(JSON.parse(await render(renderJson)).prReadyGate).toMatchObject({ resource: 'build-box', mode: 'forge', via: 'runner' })
  })

  it('shows the local statuses with the reason when the placement cannot be used', async () => {
    await write({ placement: { prReady: 'mac-mini' } })
    const agent = await render(renderAgentFriendly)
    expect(agent).toContain('2 statuses from workflow.localCi.requiredStatuses; the placement cannot be used, so the local CI is checked (')
    const json = JSON.parse(await render(renderJson))
    expect(json.prReadyGate).toMatchObject({ resource: 'local', mode: 'statuses' })
    expect(json.prReadyGate.fallback).toEqual(expect.stringContaining('mac-mini'))
  })

  // The pull request commands apply the gate wherever the code is on GitHub (#1578)
  it.each([
    ['on GitHub', 'https://github.com/sample/app.git', true],
    ['elsewhere', 'https://gitlab.com/sample/app.git', false]
  ])('shows the gate of a Jira project by where its code is: %s', async (_where, origin, shown) => {
    await write(undefined, 'jira')
    execFileSync('git', ['init', '-q', root])
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', origin])
    const json = JSON.parse(await render(renderJson))
    expect([json.localCiGate !== null, json.prReadyGate !== null]).toEqual([shown, shown])
    expect((await render(renderAgentFriendly)).includes('- local-ci-gate: 2 statuses from workflow.localCi.requiredStatuses')).toBe(shown)
  })

  it('has no gate line at all on a project with no workflow tool, and prReadyGate is null', async () => {
    await write({ placement: { prReady: 'github' } }, 'none')
    expect((await report()).prReadyGate).toBeUndefined()
    expect(await render(renderAgentFriendly)).not.toContain('local-ci-gate:')
    expect(await render(renderHuman)).not.toContain('local-ci gate:')
    expect(JSON.parse(await render(renderJson)).prReadyGate).toBeNull()
  })
})
