import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { GithubRepository } from '../../../lines/protection'
import { runMachineJoin, TOKEN_OPTION_NAMES, type MachineJoinDeps, type MachineJoinOptions } from '../../../ci/machine/join'
import { KIT_TOKEN_VARIABLE } from '../../../ci/machine/join-kit'
import { DOCKER_GROUP_NOTE, RUNNER_TOOLS, runnerToolText } from '../../../ci/machine-tools'
import { machineStorePath, updateMachineLocal } from '../../../ci/machine/store'
import { readCiPlacement } from '../../../ci/placement'
import { CiPlacementError } from '../../../ci/placement-record'
import type { RepositoryFacts } from '../../../ci/repo-context'
import { planCiWorkflow } from '../../../ci/workflow-plan'
import { reportSandbox, withoutGitEnv, type ReportSandbox } from '../../helpers/report-sandbox'

// #1420 (FR-CIP-006) — `sf ci machine join`: the last step of lending a machine. The CLI renders a kit and runs nothing, connects to nothing and never sees a
// registration token; it records `via` of the machine only after the developer validated what it shows; a runner of a public repository, or of one whose
// visibility could not be read, is refused whatever the developer passes. The kit itself is specified in `join-kit.spec.ts` and run in `join-kit-run.spec.ts`.

const CANARY = 'AAAACANARYTOKEN0123456789'
const ALIAS = 'lent-box-alias'
const PRIVATE: RepositoryFacts = { visibility: 'private', source: 'github' }
const REPOSITORY: GithubRepository = { host: 'github.com', owner: 'example', repo: 'project' }
const NIGHT = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }

const machine = (extra: Record<string, unknown> = {}) => ({
  label: 'build-box',
  platform: 'linux',
  arch: 'x64',
  trusted: false,
  commitment: { maxCores: 2, maxMemoryGb: 4, windows: [NIGHT] },
  ...extra
})
const resources = (machines: unknown[], extra: Record<string, unknown> = {}) => ({ resources: { github: {}, local: {}, machines }, ...extra })
/** The pull-request-ready check (and every other kind) placed on the machine. */
const placedOn = (label: string) => ({ policy: { mode: 'fixed', resource: label }, placement: { agentTests: label, prReady: label, nightly: label, release: label } })

interface Run {
  as?: string
  options?: Omit<MachineJoinOptions, 'as'>
  label?: string
  interactive?: boolean
  answer?: boolean
  facts?: RepositoryFacts | (() => Promise<RepositoryFacts>)
  repository?: GithubRepository | null | (() => Promise<GithubRepository | null>)
  /** Runs while the prompt is open, to change the project between the preview and the write. */
  during?: () => void
}

describe('runMachineJoin (#1420)', () => {
  let restoreEnv: () => void
  let sandbox: ReportSandbox | undefined
  beforeEach(() => {
    restoreEnv = withoutGitEnv()
  })
  afterEach(() => {
    sandbox?.cleanup()
    sandbox = undefined
    restoreEnv()
  })

  function project(ci?: Record<string, unknown>) {
    sandbox = reportSandbox(ci)
    return sandbox.root
  }

  async function run(root: string, input: Run = {}) {
    const out: string[] = []
    const prompts: string[] = []
    const reads = { facts: 0, repository: 0 }
    /** The repository each question about the visibility was asked of. */
    const asked: GithubRepository[] = []
    const deps: MachineJoinDeps = {
      interactive: input.interactive ?? false,
      confirm: async (message) => {
        prompts.push(message)
        input.during?.()
        return input.answer ?? false
      },
      out: (text) => out.push(text),
      readFacts: async (repository) => {
        reads.facts++
        asked.push(repository)
        const facts = input.facts ?? PRIVATE
        return typeof facts === 'function' ? facts() : facts
      },
      readRepository: async () => {
        reads.repository++
        const repository = input.repository === undefined ? REPOSITORY : input.repository
        return typeof repository === 'function' ? repository() : repository
      },
      localPlatform: { platform: 'macos', arch: 'arm64' }
    }
    const result = await runMachineJoin({ root, label: input.label ?? 'build-box', options: { as: input.as ?? 'runner', ...input.options } }, deps).then(
      (outcome) => ({ outcome, error: undefined as CiPlacementError | undefined }),
      (error: CiPlacementError) => ({ outcome: undefined, error })
    )
    return { ...result, out: out.join('\n'), prompts, reads, asked }
  }

  const manifestText = (root: string) => readFileSync(join(root, '.saasfoundry.json'), 'utf8')
  const ciOf = (root: string) => (JSON.parse(manifestText(root)).ci ?? {}) as { resources?: { machines?: Array<Record<string, unknown>> }; policy?: unknown; placement?: unknown }
  const machinesOf = (root: string) => ciOf(root).resources?.machines ?? []
  /** Everything a run says, as a developer or an agent reads it: the output and the refusal. */
  const said = (result: { out: string; error?: CiPlacementError }) => `${result.out}\n${result.error?.message ?? ''}\n${result.error?.remediation ?? ''}`

  describe('--as runner', () => {
    it('shows the change, the kit and what it does not do, and writes nothing under --dry-run', async () => {
      const root = project(resources([machine()]))
      const before = manifestText(root)
      const result = await run(root, { options: { dryRun: true } })
      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('previewed')
      expect(manifestText(root)).toBe(before)
      expect(result.prompts).toEqual([])
      expect(result.out).toContain('build-box joins the CI as a self-hosted runner of this repository')
      expect(result.out).toContain('driven as  an executor (the default: it is not stated) -> a self-hosted runner')
      expect(result.out).toContain('Writes via: runner for this machine in ci.resources.machines of .saasfoundry.json, and nothing else of it.')
      expect(result.out).toContain('-----8<----- the kit')
      expect(result.out).toContain('#!/bin/sh')
      expect(result.out).toContain('-----8<----- end of the kit')
      // the developer is told what the CLI does not do, and that the limits are a second script that they run with sudo, in an order
      expect(result.out).toContain('This command runs nothing on the machine, connects to nothing and never sees the registration token.')
      expect(result.out).toContain('The kit uses no sudo and installs no service')
      expect(result.out).toContain('a second script, after the kit, that you read and run with sudo on the machine')
      expect(result.out).toContain(`${KIT_TOKEN_VARIABLE}`)
    })

    // #1425: the developer learns what the jobs need while the machine is being lent, and not from a failed job
    it('lists what the machine needs for the jobs of the workflow, before the kit, in the text and in the JSON', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { dryRun: true } })
      expect(result.out).toContain('What the machine needs for the jobs that the workflow puts on it')
      for (const tool of RUNNER_TOOLS) expect(result.out).toContain(runnerToolText(tool))
      expect(result.out.indexOf(DOCKER_GROUP_NOTE)).toBeGreaterThan(-1)
      expect(result.out.indexOf(DOCKER_GROUP_NOTE)).toBeLessThan(result.out.indexOf('-----8<----- the kit'))
      const data = JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out)
      expect(data.machineNeeds).toEqual(
        RUNNER_TOOLS.map(({ name, install, profiles, unverified }) => ({ name, install, ...(profiles === undefined ? {} : { profiles }), ...(unverified ? { unverified } : {}) }))
      )
      expect(data.machineNeeds[2]).toMatchObject({ unverified: true })
    })

    // #1425: with no window, load or disk limit no commitment job runs, and a missing Docker fails at the set-up of the lifecycle job, before any step
    it.each([
      ['a window', { maxCores: 2, windows: [NIGHT] }],
      ['a load limit', { maxLoadPerCore: 0.5 }],
      ['a disk limit', { maxDiskGb: 40 }]
    ])('says that the commitment job checks a machine that commits to %s', async (_name, commitment) => {
      const result = await run(project(resources([machine({ commitment })])), { options: { dryRun: true } })
      expect(result.out).toContain('The commitment job of the workflow checks Docker, and what else a command can, before the heavy jobs.')
      expect(result.out).not.toContain('No commitment job checks this machine')
    })

    it('says that no commitment job checks a machine that commits to no window, load or disk limit, and how a missing Docker fails', async () => {
      const result = await run(project(resources([machine({ commitment: { maxCores: 2, maxMemoryGb: 4, lowPriority: true } })])), { options: { dryRun: true } })
      expect(result.out).toContain(
        'No commitment job checks this machine, which commits to no window, load or disk limit: a missing Docker fails the lifecycle job at "Set up job" with "docker: command not found".'
      )
      expect(result.out).not.toContain('The commitment job of the workflow checks')
    })

    it('lists none of it for a machine that an executor drives, which the workflow puts no job on', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { as: 'executor', options: { dryRun: true } })
      expect(result.out).not.toContain('What the machine needs')
      expect(JSON.parse((await run(root, { as: 'executor', options: { dryRun: true, json: true } })).out).machineNeeds).toBeUndefined()
    })

    it('writes via: runner for that machine and nothing else once --yes validates it, and prints the kit', async () => {
      const other = { label: 'builder', platform: 'linux', trusted: false }
      const root = project({
        ...resources([other, machine()]),
        policy: { mode: 'fixed', resource: 'github' },
        placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' }
      })
      const before = JSON.parse(manifestText(root))
      const result = await run(root, { options: { yes: true } })
      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('written')
      const after = JSON.parse(manifestText(root))
      expect(after.ci.resources.machines).toEqual([other, machine({ via: 'runner' })])
      // not ci.policy, not ci.placement, not a field outside ci
      expect(after.ci.policy).toEqual(before.ci.policy)
      expect(after.ci.placement).toEqual(before.ci.placement)
      expect({ ...after, ci: undefined }).toEqual({ ...before, ci: undefined })
      expect(result.out).toContain('Recorded in .saasfoundry.json: build-box is driven as a self-hosted runner.')
      expect(result.out).toContain('-----8<----- the kit')
      expect(result.out).toContain('Recording it registers nothing')
      // `sf ci generate` writes at once; only `--dry-run` shows the changes first: the message never says otherwise (#1421)
      expect(result.out).toContain('sf ci generate writes the workflow that sends the validation to it (sf ci generate --dry-run shows what changes first).')
      expect(result.out).not.toContain('before it writes')
    })

    it('asks once at a prompt, writes on a yes and nothing on a no', async () => {
      const root = project(resources([machine()]))
      const declined = await run(root, { interactive: true, answer: false })
      expect(declined.outcome).toBe('declined')
      expect(declined.prompts).toHaveLength(1)
      expect(declined.out).toContain('Nothing written.')
      expect(machinesOf(root)[0].via).toBeUndefined()
      const accepted = await run(root, { interactive: true, answer: true })
      expect(accepted.outcome).toBe('written')
      expect(accepted.prompts).toHaveLength(1)
      expect(machinesOf(root)[0].via).toBe('runner')
    })

    it('refuses, with the preview shown, when nobody validated it and nothing can ask', async () => {
      const root = project(resources([machine()]))
      const before = manifestText(root)
      const result = await run(root)
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain('not written')
      expect(result.out).toContain('-----8<----- the kit')
      expect(manifestText(root)).toBe(before)
    })

    it('does not ask for the validation of a change that is already recorded, and says so', async () => {
      const root = project(resources([machine({ via: 'runner' })]))
      const before = manifestText(root)
      const result = await run(root, { interactive: true })
      expect(result.outcome).toBe('unchanged')
      expect(result.prompts).toEqual([])
      expect(result.out).toContain('Writes nothing in .saasfoundry.json: it is recorded as shown.')
      // the kit can be asked for again: a machine whose runner was lost needs it
      expect(result.out).toContain('-----8<----- the kit')
      expect(manifestText(root)).toBe(before)
    })

    it('refuses when the block changed between the preview and the write, and writes nothing', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, {
        interactive: true,
        answer: true,
        during: () => {
          const manifest = JSON.parse(manifestText(root))
          manifest.ci.resources.machines[0].trusted = true
          writeFileSync(join(root, '.saasfoundry.json'), `${JSON.stringify(manifest, null, 2)}\n`)
        }
      })
      expect(result.outcome).toBeUndefined()
      expect(result.error?.exitCode).toBe(1)
      expect(machinesOf(root)[0].via).toBeUndefined()
      expect(machinesOf(root)[0].trusted).toBe(true)
    })

    it('says what changes for the pull-request-ready gate: from local statuses to the required checks on GitHub, run on the runner', async () => {
      const root = project({ ...resources([machine({ trusted: true })]), ...placedOn('build-box') })
      const result = await run(root, { options: { dryRun: true } })
      expect(result.out).toContain('The pull-request-ready check is placed on build-box, and what the gate reads changes:')
      expect(result.out).toMatch(/before\s+AI testing \/ Local CI/)
      expect(result.out).toContain('after   the required checks of the base branch on GitHub, run on build-box, a self-hosted runner')
    })

    it('says that the gate does not change when the check is not placed on the machine', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { dryRun: true } })
      expect(result.out).toMatch(/The pull-request-ready check is not placed on build-box, so the gate does not change/)
    })

    it('carries the same preview as the commitment: the entry as it will be, and the kinds of work that run somewhere else', async () => {
      const root = project({ ...resources([machine({ trusted: true, via: 'executor' })]), ...placedOn('build-box') })
      const result = await run(root, { options: { dryRun: true } })
      expect(result.out).toContain('driven as  an executor, stated -> a self-hosted runner')
      expect(result.out).toContain('build-box')
      expect(result.out).toMatch(/pull-request-ready check is placed on build-box/)
    })
  })

  describe('a runner of a repository that may not have one', () => {
    const everyWayOfAsking: Array<[string, Omit<MachineJoinOptions, 'as'>]> = [
      ['no option', {}],
      ['--yes', { yes: true }],
      ['--dry-run', { dryRun: true }],
      ['--json --yes', { json: true, yes: true }],
      ['--json --dry-run', { json: true, dryRun: true }]
    ]

    it.each(everyWayOfAsking)('refuses a public repository with %s, in the words of sf ci generate, and writes nothing', async (_name, options) => {
      const root = project(resources([machine()]))
      const before = manifestText(root)
      const result = await run(root, { options, facts: { visibility: 'public', source: 'github' }, interactive: true, answer: true })
      expect(result.outcome).toBeUndefined()
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain('build-box is a self-hosted runner and the repository is public: a pull request from a fork runs the workflow file it carries')
      expect(result.error?.remediation).toContain('No option lifts it')
      expect(result.error?.remediation).toContain('sf ci machine join build-box --as executor')
      expect(result.prompts).toEqual([])
      expect(result.out).not.toContain('#!/bin/sh')
      expect(manifestText(root)).toBe(before)
    })

    it.each([
      ['the visibility was not answered', { source: 'unknown' } as RepositoryFacts],
      ['gh was not there', () => Promise.reject(new Error('spawn gh ENOENT'))],
      ['an answer that is none of the visibilities', { visibility: 'secret' as never, source: 'github' } as RepositoryFacts]
    ])('refuses it when %s, as public (fail closed), with every way of asking', async (_name, facts) => {
      for (const [, options] of everyWayOfAsking) {
        const root = project(resources([machine()]))
        const before = manifestText(root)
        const result = await run(root, { options, facts })
        expect(result.error?.exitCode).toBe(2)
        expect(result.error?.message).toContain('build-box is a self-hosted runner and the visibility of the repository could not be read, so it is treated as public (as the constraints do)')
        expect(result.error?.remediation).toContain('gh must be signed in')
        expect(result.out).not.toContain('#!/bin/sh')
        expect(manifestText(root)).toBe(before)
        sandbox?.cleanup()
        sandbox = undefined
      }
    })

    it.each([['public'], [undefined]] as const)('says the same sentence as sf ci generate for the same case (visibility %s)', async (visibility) => {
      const ci = { ...resources([machine({ via: 'runner' })]), policy: { mode: 'fixed' }, placement: { agentTests: 'github', prReady: 'build-box', nightly: 'github', release: 'github' } }
      const plan = planCiWorkflow({ reading: readCiPlacement({ projectName: 'external', ci }), context: { ...(visibility === undefined ? {} : { visibility }), visibilityAsked: true } })
      if (plan.ok) throw new Error('expected a refusal')
      const root = project(resources([machine()]))
      const result = await run(root, { facts: visibility === undefined ? { source: 'unknown' } : { visibility, source: 'github' } })
      expect(result.error?.message).toBe(`not joined: ${plan.refusals[0].issue}`)
    })

    it.each([['private'], ['internal']] as const)('allows a %s repository', async (visibility) => {
      const root = project(resources([machine()]))
      const result = await run(root, { facts: { visibility, source: 'github' }, options: { yes: true } })
      expect(result.outcome).toBe('written')
    })

    it('refuses with the reason in --json too, and says nothing of a kit', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { json: true, yes: true }, facts: { visibility: 'public', source: 'github' } })
      expect(result.error?.exitCode).toBe(2)
      expect(JSON.parse(result.out)).toEqual({ joinVersion: 1, label: 'build-box', as: 'runner', written: false, refused: true, reason: 'public-repository' })
      const unread = await run(root, { options: { json: true, yes: true }, facts: { source: 'unknown' } })
      expect(JSON.parse(unread.out).reason).toBe('visibility-unread')
    })

    it('does not read the visibility to join an executor, which runs no code of a fork on the machine by itself', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { as: 'executor', options: { yes: true }, facts: { visibility: 'public', source: 'github' } })
      expect(result.outcome).toBe('written')
      expect(result.reads).toEqual({ facts: 0, repository: 0 })
    })

    it.each([
      ['a push remote that is not a GitHub repository', null],
      ['a repository on another host', { host: 'github.example.com', owner: 'example', repo: 'project' }],
      ['a remote that cannot be read', () => Promise.reject(new Error('git failed'))]
    ] as const)('refuses %s, with nothing rendered', async (_name, repository) => {
      const root = project(resources([machine()]))
      const result = await run(root, { repository: repository as never, options: { yes: true } })
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain('not a repository on github.com')
      expect(result.out).not.toContain('#!/bin/sh')
      expect(machinesOf(root)[0].via).toBeUndefined()
      // a remote that is no repository of github.com is not asked about: there is no visibility to read
      expect(result.reads.facts).toBe(0)
    })

    // L3 of the review: the push remote names the repository the visibility is asked of AND the repository the kit registers the runner with. It is read once,
    // so that a remote that changes between two reads cannot make the two differ (the visibility of one repository, the runner of another).
    it('reads the push remote once, asks the visibility of that repository, and renders the kit for that same one', async () => {
      const root = project(resources([machine()]))
      let reads = 0
      const other: GithubRepository = { host: 'github.com', owner: 'someone-else', repo: 'elsewhere' }
      const result = await run(root, { options: { dryRun: true }, repository: async () => (reads++ === 0 ? REPOSITORY : other) })
      expect(result.error).toBeUndefined()
      expect(reads).toBe(1)
      expect(result.reads.repository).toBe(1)
      expect(result.asked).toEqual([REPOSITORY])
      expect(result.out).toContain("KIT_REPO_OWNER='example'")
      expect(result.out).toContain("KIT_REPO_NAME='project'")
      expect(result.out).not.toContain('someone-else')
      expect(result.out).not.toContain('elsewhere')
    })

    it('reads it once when it is public too, and when its visibility cannot be read, and asks nothing of another repository', async () => {
      for (const facts of [{ visibility: 'public', source: 'github' } as RepositoryFacts, { source: 'unknown' } as RepositoryFacts]) {
        const root = project(resources([machine()]))
        let reads = 0
        const other: GithubRepository = { host: 'github.com', owner: 'someone-else', repo: 'elsewhere' }
        const result = await run(root, { options: { yes: true }, facts, repository: async () => (reads++ === 0 ? REPOSITORY : other) })
        expect(result.error?.exitCode).toBe(2)
        expect(reads).toBe(1)
        expect(result.asked).toEqual([REPOSITORY])
        sandbox?.cleanup()
        sandbox = undefined
      }
    })
  })

  // #1423 (D2, D10): a machine whose cores and memory nothing can hold is not lent as a runner, so its caps would be a promise nobody keeps. It joins only through an executor.
  describe('a machine that nothing holds to its caps (a Mac, a Windows machine)', () => {
    const mac = { label: 'mac-box', platform: 'macos', arch: 'arm64', trusted: false, commitment: { maxCores: 2, maxMemoryGb: 4 } }
    const windows = { label: 'win-box', platform: 'windows', arch: 'x64', trusted: false, commitment: { maxCores: 2 } }

    it.each([
      [mac, 'a Mac cannot be held to the cores and the memory its owner commits'],
      [windows, 'a Windows machine cannot be held to the cores and the memory its owner commits']
    ] as const)('refuses %# for a runner (exit 2) before it reads the repository or renders a kit, and says to use --as executor', async (entry, words) => {
      const root = project(resources([entry]))
      const before = manifestText(root)
      for (const options of [{ yes: true }, { dryRun: true }, { dryRun: true, json: true }]) {
        const result = await run(root, { label: entry.label, options })
        expect(result.error?.exitCode).toBe(2)
        expect(result.error?.message).toContain(`not joined as a runner: ${entry.label} is recorded as ${entry.platform}, and ${words}`)
        expect(result.error?.message).toContain('so it joins the CI through an executor only')
        expect(result.error?.remediation).toContain(`sf ci machine join ${entry.label} --as executor`)
        expect(result.reads).toEqual({ facts: 0, repository: 0 })
        expect(result.out).not.toContain('#!/bin/sh')
        expect(result.out).not.toContain('8<')
      }
      expect(manifestText(root)).toBe(before)
    })

    it('says it as data too, with the reason a script can read', async () => {
      const root = project(resources([mac]))
      const result = await run(root, { label: 'mac-box', options: { dryRun: true, json: true } })
      expect(JSON.parse(result.out)).toEqual({ joinVersion: 1, label: 'mac-box', as: 'runner', written: false, refused: true, reason: 'unsupported-platform' })
    })

    it('still refuses it when the repository is private, and when the reserved label rule would have said another thing first', async () => {
      const root = project(resources([mac]))
      const result = await run(root, { label: 'mac-box', options: { yes: true }, facts: PRIVATE })
      expect(result.error?.exitCode).toBe(2)
      const reserved = project(resources([{ ...mac, label: 'macos' }]))
      const first = await run(reserved, { label: 'macos', options: { yes: true } })
      // a label that GitHub gives to runners is refused first, as before: the rule about the label comes before everything
      expect(first.error?.message).toContain('GitHub')
    })

    it.each([[mac], [windows]] as const)('joins it to an executor, which keeps the commitment (%#)', async (entry) => {
      const root = project(resources([entry]))
      const joined = await run(root, { label: entry.label, as: 'executor', options: { yes: true } })
      expect(joined.outcome).toBe('written')
      expect(machinesOf(root)).toEqual([{ ...entry, via: 'executor' }])
    })

    it('moves a Mac that was recorded as a runner by hand to an executor, and says the runner stays registered', async () => {
      const root = project(resources([{ ...mac, via: 'runner' }]))
      const joined = await run(root, { label: 'mac-box', as: 'executor', options: { yes: true } })
      expect(joined.outcome).toBe('written')
      expect(machinesOf(root)[0].via).toBe('executor')
      expect(joined.out).toContain('mac-box was recorded as a self-hosted runner')
    })

    it('refuses nothing for a Linux machine, whatever its architecture', async () => {
      for (const arch of ['x64', 'arm64']) {
        const root = project(resources([machine({ arch })]))
        const result = await run(root, { options: { dryRun: true } })
        expect(result.error).toBeUndefined()
        sandbox?.cleanup()
        sandbox = undefined
      }
    })
  })

  // #1423 (FR-CIP-008, AC-1): a Linux runner gets enforced caps. They are a second script, rendered from the commitment, that the developer reads and runs with sudo,
  // in an order that has the service start with them.
  describe('the limits of a Linux runner', () => {
    it('prints a limits script after the kit, with the directives the commitment gives, in the order of the steps', async () => {
      const root = project(resources([machine({ commitment: { maxCores: 2, maxMemoryGb: 4, lowPriority: true } })]))
      const result = await run(root, { options: { dryRun: true } })
      expect(result.error).toBeUndefined()
      const kitEnd = result.out.indexOf('-----8<----- end of the kit')
      const limitsStart = result.out.indexOf('-----8<----- the limits script')
      expect(kitEnd).toBeGreaterThan(0)
      expect(limitsStart).toBeGreaterThan(kitEnd)
      expect(result.out).toContain('-----8<----- end of the limits script')
      for (const line of ['CPUQuota=200%', 'MemoryMax=4096M', 'MemorySwapMax=0', 'OOMPolicy=continue', 'TasksMax=4096', 'Nice=19', 'CPUWeight=1', 'IOSchedulingClass=idle'])
        expect(result.out).toContain(line)
      // the steps go in this order, and what happens when the second is skipped is said
      const a = result.out.indexOf('a. sudo ./svc.sh install')
      const b = result.out.indexOf('b. sudo sh <the limits script>')
      const c = result.out.indexOf('c. sudo ./svc.sh start')
      expect(a).toBeGreaterThan(0)
      expect(b).toBeGreaterThan(a)
      expect(c).toBeGreaterThan(b)
      expect(result.out).toContain('If b is never run, the service is not limited')
      expect(result.out).toContain('sf ci machine verify build-box reads what the service really has')
      expect(result.out).toContain('A container that a job starts runs outside the cgroup of the service')
    })

    it('is in the JSON: the unit, the drop-in, the directives, the order and the script, and the CLI still applies nothing', async () => {
      const root = project(resources([machine({ commitment: { maxCores: 1, maxMemoryGb: 0.5 } })]))
      const result = await run(root, { options: { dryRun: true, json: true } })
      const json = JSON.parse(result.out)
      expect(json.commitment).toEqual({ recorded: true, appliedToTheMachine: false })
      expect(json.limits.runAs).toBe('root')
      expect(json.limits.unit).toBe('actions.runner.example-project.build-box.service')
      expect(json.limits.dropIn).toBe('/etc/systemd/system/actions.runner.example-project.build-box.service.d/saasfoundry-limits.conf')
      expect(json.limits.directives).toEqual([
        { key: 'CPUQuota', value: '100%' },
        { key: 'MemoryMax', value: '512M' },
        { key: 'MemorySwapMax', value: '0' },
        { key: 'OOMPolicy', value: 'continue' },
        { key: 'TasksMax', value: '4096' }
      ])
      expect(json.limits.order).toEqual(['sudo ./svc.sh install', 'sudo sh <the limits script>', 'sudo ./svc.sh start'])
      expect(json.limits.script).toContain("SF_UNIT='actions.runner.example-project.build-box.service'")
      expect(json.kit.script).not.toContain('systemd')
    })

    it('has no limits script for a commitment with no cap and no priority, and says there is nothing to apply', async () => {
      const root = project(resources([machine({ commitment: { windows: [NIGHT], maxLoadPerCore: 1 } })]))
      const result = await run(root, { options: { dryRun: true } })
      expect(result.error).toBeUndefined()
      expect(result.out).not.toContain('the limits script')
      expect(result.out).toContain('holds no cap and no priority, so there is no limit to apply to the service')
      const json = JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out)
      expect(json.limits).toEqual({ directives: [] })
    })

    it('renders no limits for an executor', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { as: 'executor', options: { dryRun: true, json: true } })
      expect(JSON.parse(result.out).limits).toBeUndefined()
    })

    it('refuses a service name too long, which the runner would shorten with a random suffix, and renders nothing', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { yes: true }, repository: { host: 'github.com', owner: 'o'.repeat(39), repo: 'r'.repeat(100) } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toContain('the kit cannot be rendered')
      expect(result.error?.message).toContain('record the machine under a shorter label')
      expect(machinesOf(root)[0].via).toBeUndefined()
    })

    it('refuses a memory cap no runner starts inside, and says so without the value', async () => {
      const root = project(resources([machine({ commitment: { maxMemoryGb: 0.01 } })]))
      const result = await run(root, { options: { yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toContain('the memory cap is under 64 MiB')
    })

    it('holds no token and reads nothing from the network, in either script', async () => {
      const root = project(resources([machine({ commitment: { maxCores: 2, maxMemoryGb: 4, lowPriority: true } })]))
      const json = JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out)
      const limitsScript = json.limits.script as string
      for (const forbidden of ['curl', 'wget', 'http://', KIT_TOKEN_VARIABLE, 'ACTIONS_RUNNER_INPUT', 'ssh ', 'nc ']) expect(limitsScript).not.toContain(forbidden)
      // the only addresses are the ones of the documentation it cites
      for (const url of limitsScript.match(/https?:\/\/\S+/g) ?? []) expect(url).toMatch(/^https:\/\/(www\.freedesktop\.org|docs\.github\.com)\//)
    })
  })

  describe('a machine that has no recorded commitment', () => {
    it('is refused, with the command that records it, and nothing is read or written', async () => {
      const root = project(resources([machine({ commitment: undefined })]))
      const before = manifestText(root)
      for (const as of ['runner', 'executor']) {
        const result = await run(root, { as, options: { yes: true } })
        expect(result.error?.exitCode).toBe(2)
        expect(result.error?.message).toContain('build-box has no commitment recorded')
        expect(result.error?.remediation).toContain('sf ci machine commit build-box')
        expect(result.reads).toEqual({ facts: 0, repository: 0 })
      }
      expect(manifestText(root)).toBe(before)
    })

    it('is refused when the commitment is empty, which commits to nothing', async () => {
      const root = project(resources([machine({ commitment: {} })]))
      const result = await run(root, { as: 'executor', options: { yes: true } })
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain('no commitment recorded')
    })

    it('is refused for a label nobody recorded, which the output never says back', async () => {
      const root = project(resources([machine()]))
      const typed = 'ghp_ThisLooksLikeSecret0123456'
      const result = await run(root, { label: typed, options: { yes: true, json: true } })
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.remediation).toContain('sf ci machine commit <label>')
      expect(said(result)).not.toContain(typed)
      expect(JSON.parse(result.out)).toEqual({ joinVersion: 1, as: 'runner', written: false, refused: true, reason: 'no-machine' })
    })

    it('is refused when the project records no machine at all, or no ci block', async () => {
      for (const ci of [undefined, resources([])]) {
        const root = project(ci)
        const result = await run(root, { options: { yes: true } })
        expect(result.error?.exitCode).toBe(2)
        expect(result.error?.message).toContain('no machine is recorded under this label')
        sandbox?.cleanup()
        sandbox = undefined
      }
    })
  })

  describe('--as executor', () => {
    it('records via: executor, says what the developer declares in the executor, and renders no kit', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { as: 'executor', options: { yes: true } })
      expect(result.outcome).toBe('written')
      expect(machinesOf(root)).toEqual([machine({ via: 'executor' })])
      expect(result.out).toContain('build-box joins the CI as a machine an executor drives')
      expect(result.out).toContain('Nothing is installed or run on build-box, and this command connects to nothing.')
      expect(result.out).toContain('sf ci resources list --json')
      expect(result.out).toContain('never in this repository')
      expect(result.out).not.toContain('#!/bin/sh')
      expect(result.out).not.toContain('8<')
      expect(result.out).toContain('Declare the machine in your executor, under the same label.')
    })

    it('does not depend on a visibility, a remote or the network', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { as: 'executor', options: { yes: true }, facts: () => Promise.reject(new Error('offline')), repository: null })
      expect(result.outcome).toBe('written')
      expect(result.reads).toEqual({ facts: 0, repository: 0 })
    })

    it('shows the change and writes nothing under --dry-run', async () => {
      const root = project(resources([machine({ via: 'runner' })]))
      const before = manifestText(root)
      const result = await run(root, { as: 'executor', options: { dryRun: true } })
      expect(result.outcome).toBe('previewed')
      expect(result.out).toContain('driven as  a self-hosted runner -> an executor, stated')
      expect(manifestText(root)).toBe(before)
    })

    it('says what changes for the gate when the check runs on the machine: from the forge to local statuses', async () => {
      const root = project({ ...resources([machine({ trusted: true, via: 'runner' })]), ...placedOn('build-box') })
      const result = await run(root, { as: 'executor', options: { dryRun: true } })
      expect(result.out).toContain('what the gate reads changes:')
      expect(result.out).toContain('before  the required checks of the base branch on GitHub, run on build-box, a self-hosted runner')
    })

    it('records nothing when the machine is already an executor stated as such', async () => {
      const root = project(resources([machine({ via: 'executor' })]))
      const before = manifestText(root)
      const result = await run(root, { as: 'executor', options: { yes: true } })
      expect(result.outcome).toBe('unchanged')
      expect(manifestText(root)).toBe(before)
    })

    it('goes back from a runner to an executor, and from there to a runner, with the machine otherwise as it was', async () => {
      const root = project(resources([machine()]))
      await run(root, { options: { yes: true } })
      await run(root, { as: 'executor', options: { yes: true } })
      expect(machinesOf(root)).toEqual([machine({ via: 'executor' })])
      await run(root, { options: { yes: true } })
      expect(machinesOf(root)).toEqual([machine({ via: 'runner' })])
    })
  })

  // M1 of the review: recording a machine as an executor removes nothing from GitHub. A runner the kit registered stays registered, and keeps taking the jobs
  // that name its label, until somebody removes it; on a repository that later goes public it would take the code of any fork.
  describe('a runner that is still registered after the machine goes back to an executor', () => {
    it('says so, and how to remove it, when a machine recorded as a runner is recorded as an executor', async () => {
      const root = project(resources([machine()]))
      await run(root, { options: { yes: true } })
      const result = await run(root, { as: 'executor', options: { yes: true } })
      expect(result.outcome).toBe('written')
      expect(result.out).toContain('build-box was recorded as a self-hosted runner')
      expect(result.out).toContain('does not remove it')
      expect(result.out).toContain('stays registered with the repository and keeps taking the jobs that name the label build-box until it is removed')
      expect(result.out).toContain('actions-runner-build-box')
      expect(result.out).toContain('./config.sh remove')
      expect(result.out).toContain('./svc.sh stop')
      expect(result.out).toContain('./svc.sh uninstall')
      expect(result.out).toContain('Settings, Actions, Runners')
      expect(result.out).toContain('Force remove')
      expect(result.out).toContain('Remove it BEFORE you make the repository public')
      // the CLI removes nothing, and does not hold the removal token either
      expect(result.out).toContain('This command removes nothing')
      expect(result.out).not.toMatch(/--token/)
    })

    it('says it again in the closing lines, after the write', async () => {
      const root = project(resources([machine({ via: 'runner' })]))
      const result = await run(root, { as: 'executor', options: { yes: true } })
      const closing = result.out.slice(result.out.indexOf('Recorded in .saasfoundry.json'))
      expect(closing).toContain('The runner of build-box is not removed')
      expect(closing).toContain('before you make the repository public')
    })

    it('says it under --dry-run, and in --json as a note', async () => {
      const root = project(resources([machine({ via: 'runner' })]))
      const dry = await run(root, { as: 'executor', options: { dryRun: true } })
      expect(dry.out).toContain('./config.sh remove')
      const json = await run(root, { as: 'executor', options: { dryRun: true, json: true } })
      const notes = JSON.parse(json.out).notes as string[]
      expect(notes.join('\n')).toContain('./config.sh remove')
      expect(notes.join('\n')).toContain('BEFORE you make the repository public')
    })

    it('says it for a machine recorded as a runner whose label GitHub gives to runners: the way out is the executor', async () => {
      const root = project(resources([machine({ label: 'linux', platform: 'linux', arch: 'x64', via: 'runner' })]))
      const result = await run(root, { label: 'linux', as: 'executor', options: { yes: true } })
      expect(result.outcome).toBe('written')
      expect(result.out).toContain('./config.sh remove')
      expect(machinesOf(root)[0].via).toBe('executor')
    })

    it.each([
      ['a machine that says nothing of how it is driven', {}],
      ['a machine already stated as an executor', { via: 'executor' }]
    ])('says nothing of a runner for %s, which no kit of this CLI registered', async (_name, extra) => {
      const root = project(resources([machine(extra)]))
      const result = await run(root, { as: 'executor', options: { yes: true } })
      expect(result.out).not.toContain('config.sh remove')
      expect(result.out).not.toContain('BEFORE you make the repository public')
      expect(JSON.stringify(result)).not.toContain('is not removed')
    })

    it('says to remove the runner before the repository goes public, in the preview of a runner too, and in the closing lines', async () => {
      const root = project(resources([machine()]))
      const preview = await run(root, { options: { dryRun: true } })
      expect(preview.out).toContain('Remove this runner BEFORE you make the repository public')
      expect(preview.out).toContain('./config.sh remove')
      const written = await run(root, { options: { yes: true } })
      const closing = written.out.slice(written.out.indexOf('Recorded in .saasfoundry.json'))
      expect(closing).toContain('Remove this runner BEFORE you make the repository public')
    })

    it('says in --json that a runner is to be removed before the repository goes public', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { dryRun: true, json: true } })
      expect((JSON.parse(result.out).notes as string[]).join('\n')).toContain('BEFORE you make the repository public')
    })
  })

  // M2 of the review: a machine registered under `linux` is selected by `runs-on: [self-hosted, linux]`, which every other Linux runner satisfies too.
  describe('a label that GitHub already gives to runners', () => {
    const LABELS = ['linux', 'Linux', 'self-hosted', 'macOS', 'windows', 'x64', 'x86', 'arm', 'arm64', 'ubuntu-latest', 'macos-15', 'Windows-2025', 'macos-latest', 'xcode-27']

    it.each(LABELS)('refuses a machine named %s as a runner (exit 2), with every way of asking, before anything is read, rendered or written', async (label) => {
      const root = project(resources([machine({ label })]))
      const before = manifestText(root)
      for (const options of [{}, { yes: true }, { dryRun: true }, { json: true, yes: true }, { json: true, dryRun: true }]) {
        const result = await run(root, { label, options, interactive: true, answer: true })
        expect(result.outcome).toBeUndefined()
        expect(result.error?.exitCode).toBe(2)
        expect(result.error?.message).toContain(`the label ${label} is `)
        expect(result.error?.message).toMatch(/GitHub (gives|hosts)/)
        expect(result.error?.remediation).toContain(`sf ci machine join ${label} --as executor`)
        expect(result.error?.remediation).toContain('sf ci machine commit')
        expect(result.reads).toEqual({ facts: 0, repository: 0 })
        expect(result.prompts).toEqual([])
        expect(result.out).not.toContain('#!/bin/sh')
        expect(manifestText(root)).toBe(before)
      }
    })

    it('says the reason in --json', async () => {
      const root = project(resources([machine({ label: 'linux' })]))
      const result = await run(root, { label: 'linux', options: { json: true, yes: true } })
      expect(JSON.parse(result.out)).toEqual({ joinVersion: 1, label: 'linux', as: 'runner', written: false, refused: true, reason: 'reserved-label' })
    })

    it('refuses it for a runner whatever the repository, since it is a rule about the label', async () => {
      const root = project(resources([machine({ label: 'linux' })]))
      for (const facts of [PRIVATE, { visibility: 'public', source: 'github' } as RepositoryFacts]) {
        expect((await run(root, { label: 'linux', facts, options: { yes: true } })).error?.message).toContain('the label linux is ')
      }
    })

    it('joins such a machine to an executor, which uses its label as a name and never as a runs-on', async () => {
      const root = project(resources([machine({ label: 'linux' })]))
      const result = await run(root, { label: 'linux', as: 'executor', options: { yes: true } })
      expect(result.outcome).toBe('written')
      expect(machinesOf(root)[0].via).toBe('executor')
    })

    it.each(['linux-box', 'build-linux', 'mini-arm', 'ubuntu', 'macos_15', 'x64box', 'macos-mini', 'ubuntu-box', 'windows-laptop', 'ubuntu-24-04-arm'])(
      'joins %s as a runner: it merely starts like a name of GitHub',
      async (label) => {
        const root = project(resources([machine({ label })]))
        const result = await run(root, { label, options: { yes: true } })
        expect(result.outcome).toBe('written')
        expect(result.out).toContain(`KIT_LABEL='${label}'`)
      }
    )
  })

  describe('the arguments', () => {
    it.each(['both', 'Runner', 'ssh', 'runner;touch x'])('refuses --as %j, which names the two forms and never says what was passed', async (as) => {
      const root = project(resources([machine()]))
      const result = await run(root, { as, options: { yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.remediation).toContain('runner')
      expect(result.error?.remediation).toContain('executor')
      expect(said(result)).not.toContain(as)
      expect(machinesOf(root)[0].via).toBeUndefined()
    })

    it('refuses an empty --as', async () => {
      const root = project(resources([machine()]))
      expect((await run(root, { as: '', options: { yes: true } })).error?.exitCode).toBe(1)
    })

    it('refuses a missing --as', async () => {
      const root = project(resources([machine()]))
      const result = await runMachineJoin(
        { root, label: 'build-box', options: { yes: true } },
        {
          interactive: false,
          confirm: async () => true,
          out: () => undefined,
          readFacts: async () => PRIVATE,
          readRepository: async () => REPOSITORY
        }
      ).catch((error: CiPlacementError) => error)
      expect((result as CiPlacementError).exitCode).toBe(1)
      expect(machinesOf(root)[0].via).toBeUndefined()
    })

    it.each(['', 'a b', 'a.b', 'github', 'local', '../x', '1234', 'x'.repeat(80)])('refuses the label %j without saying it back', async (label) => {
      const root = project(resources([machine()]))
      const result = await run(root, { label, options: { yes: true } })
      expect(result.error?.exitCode).toBe(1)
      // the two reserved names are in the rule the message states; every other label is a value that is never said back
      if (label.length > 1 && label !== 'github' && label !== 'local') expect(said(result)).not.toContain(label)
    })
  })

  describe('the registration token', () => {
    it.each([
      ['token', { token: CANARY }],
      ['token without a value', { token: true }],
      ['registrationToken', { registrationToken: CANARY }]
    ])('is refused as an option (%s), before anything is read, and never said back', async (_name, options) => {
      const root = project(resources([machine()]))
      const before = manifestText(root)
      const result = await run(root, { options: { yes: true, ...options } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toContain('a registration token is never an argument of this command')
      expect(result.error?.remediation).toContain(KIT_TOKEN_VARIABLE)
      expect(said(result)).not.toContain(CANARY)
      expect(result.reads).toEqual({ facts: 0, repository: 0 })
      expect(result.out).toBe('')
      expect(manifestText(root)).toBe(before)
    })

    it('has the options it refuses named, which the command registers without a word of help', () => {
      expect(TOKEN_OPTION_NAMES).toEqual(['--token', '--registration-token'])
    })

    it('is never read from the environment, said, put in JSON or recorded, whichever variable holds one', async () => {
      const saved = { ...process.env }
      try {
        for (const name of [KIT_TOKEN_VARIABLE, 'GH_TOKEN', 'GITHUB_TOKEN', 'ACTIONS_RUNNER_INPUT_TOKEN', 'RUNNER_TOKEN']) process.env[name] = CANARY
        for (const options of [{ yes: true }, { dryRun: true }, { yes: true, json: true }, { dryRun: true, json: true }]) {
          const root = project(resources([machine()]))
          const result = await run(root, { options })
          expect(said(result)).not.toContain(CANARY)
          expect(manifestText(root)).not.toContain(CANARY)
          sandbox?.cleanup()
          sandbox = undefined
        }
      } finally {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
        Object.assign(process.env, saved)
      }
    })

    it('has no prompt for it: the only question is the validation of the change', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { interactive: true, answer: true })
      expect(result.prompts).toHaveLength(1)
      expect(result.prompts[0]).not.toMatch(/token/i)
    })
  })

  describe('--json', () => {
    it('prints the versioned preview with the kit as a string, and writes nothing under --dry-run', async () => {
      const root = project(resources([machine()]))
      const before = manifestText(root)
      const result = await run(root, { options: { json: true, dryRun: true } })
      expect(result.outcome).toBe('previewed')
      const json = JSON.parse(result.out)
      expect(json).toMatchObject({
        joinVersion: 1,
        label: 'build-box',
        as: 'runner',
        driven: { before: null, after: 'runner' },
        commitment: { recorded: true, appliedToTheMachine: false },
        written: false
      })
      expect(json.kit.format).toBe('sh')
      expect(json.kit.tokenVariable).toBe(KIT_TOKEN_VARIABLE)
      expect(json.kit.runnerVersion).toMatch(/^\d+\.\d+\.\d+$/)
      expect(json.kit.script.startsWith('#!/bin/sh\n')).toBe(true)
      expect(json.change).toBeDefined()
      expect(json.gate).toEqual(expect.objectContaining({ placedOnMachine: false, changed: false }))
      expect(manifestText(root)).toBe(before)
    })

    it('never prompts: without --yes it shows the preview and refuses, even at a terminal', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { json: true }, interactive: true, answer: true })
      expect(result.error?.exitCode).toBe(2)
      expect(result.prompts).toEqual([])
      expect(JSON.parse(result.out)).toMatchObject({ written: false, refused: true, reason: 'unvalidated' })
      expect(machinesOf(root)[0].via).toBeUndefined()
    })

    it('writes with --yes and says so', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { json: true, yes: true } })
      expect(result.outcome).toBe('written')
      expect(JSON.parse(result.out)).toMatchObject({ as: 'runner', written: true })
      expect(machinesOf(root)[0].via).toBe('runner')
    })

    it('says nothing of a kit for an executor, and what it declares instead', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { as: 'executor', options: { json: true, dryRun: true } })
      const json = JSON.parse(result.out)
      expect(json.kit).toBeUndefined()
      expect(json.declaration).toEqual({ source: 'sf ci resources list --json', connectsTo: 'nothing', runsOnTheMachine: 'nothing' })
    })

    it('reports a machine already recorded as such as unchanged', async () => {
      const root = project(resources([machine({ via: 'runner' })]))
      const result = await run(root, { options: { json: true, yes: true } })
      expect(result.outcome).toBe('unchanged')
      expect(JSON.parse(result.out)).toMatchObject({ written: false, unchanged: true })
    })
  })

  describe('what it keeps out of the repository, the output and the errors', () => {
    const ADDRESS = '192.0.2.10'

    it('never reads the store of the clone: an alias or an address kept there is not said, rendered or recorded', async () => {
      const root = project(resources([machine()]))
      await updateMachineLocal((await machineStorePath(root)) as string, 'build-box', () => ({ ssh: ALIAS, sites: { blog: `https://${ADDRESS}/health` } }) as never)
      for (const options of [{ dryRun: true }, { yes: true }, { json: true, dryRun: true }]) {
        const result = await run(root, { options })
        expect(said(result)).not.toContain(ALIAS)
        expect(said(result)).not.toContain(ADDRESS)
        expect(manifestText(root)).not.toContain(ALIAS)
        expect(manifestText(root)).not.toContain(ADDRESS)
      }
    })

    it('refuses a repository whose name cannot be quoted in the kit, without saying it, and writes nothing', async () => {
      const hostile = [
        { host: 'github.com', owner: 'ex;touch pwned', repo: 'project' },
        { host: 'github.com', owner: 'example', repo: '$(touch pwned)' },
        { host: 'github.com', owner: 'example', repo: "pro'ject" },
        { host: 'github.com', owner: 'example', repo: '..' },
        { host: 'github.com', owner: 'example', repo: 'a b' }
      ]
      for (const repository of hostile) {
        const root = project(resources([machine()]))
        const result = await run(root, { repository, options: { yes: true } })
        expect(result.error?.exitCode).toBe(1)
        expect(result.error?.message).toContain('the kit cannot be rendered')
        expect(said(result)).not.toContain(repository.owner === 'example' ? repository.repo : repository.owner)
        expect(result.out).not.toContain('#!/bin/sh')
        expect(machinesOf(root)[0].via).toBeUndefined()
        sandbox?.cleanup()
        sandbox = undefined
      }
    })

    it('does not let a machine whose label is not a label reach the kit: the block does not hold, and nothing is rendered', async () => {
      for (const label of ['x;touch pwned', '$(id)', 'a b', '../../etc', 'x\u202Ey']) {
        const root = project(resources([machine({ label })]))
        const before = manifestText(root)
        const result = await run(root, { label: 'build-box', options: { yes: true } })
        expect(result.error).toBeDefined()
        expect(result.out).not.toContain('#!/bin/sh')
        expect(said(result)).not.toContain(label)
        expect(manifestText(root)).toBe(before)
        sandbox?.cleanup()
        sandbox = undefined
      }
    })

    it('refuses a ci block that does not hold, naming where, and writes nothing', async () => {
      const root = project({ resources: { github: {}, local: {}, machines: [machine(), machine()] } })
      const before = manifestText(root)
      const result = await run(root, { options: { yes: true } })
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain('does not hold')
      expect(manifestText(root)).toBe(before)
    })

    it('says no address, user or path of this computer, with any form', async () => {
      const root = project(resources([machine()]))
      for (const [as, options] of [
        ['runner', { dryRun: true }],
        ['executor', { dryRun: true }],
        ['runner', { json: true, dryRun: true }]
      ] as const) {
        const result = await run(root, { as, options })
        const text = said(result)
        expect(text).not.toContain(root)
        expect(text).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/)
        expect(text).not.toMatch(/@[a-z0-9.-]+\.[a-z]{2,}/i)
        expect(text).not.toContain(process.env.HOME ?? '\u0000no-home')
        // no control character, no bidirectional one
        expect(text).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/)
      }
    })
  })

  describe('what the CLI itself applies of the limits (#1423)', () => {
    it('nothing: it renders two scripts, runs neither, and the kit has no section for the limits', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { dryRun: true } })
      expect(result.out).not.toContain('--- System limits ---')
      expect(result.out).toContain('The kit uses no sudo and installs no service: it names the commands, and the ones that need administrator rights are yours.')
      expect(result.out).toContain('The windows, the load and the disk are checked by the workflow that sf ci generate writes, before a heavy job starts.')
      expect(result.out).toContain('holds its PostgreSQL container to half of the caps')
      expect(JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out).commitment.appliedToTheMachine).toBe(false)
    })
  })
})
