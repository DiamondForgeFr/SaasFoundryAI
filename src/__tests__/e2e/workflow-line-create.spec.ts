import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'

import { spawnSync } from '../helpers/bounded-child'
import { forgeEnv, forgeState, forgeStub, ghCalls, githubOrigin, hookLog, installOriginHook, seedRuleset, setForge, type ForgeStub } from '../helpers/lines-forge-stub'
import { linesRepo, milestone, type LinesRepo } from '../helpers/lines-git-fixture'
import { workflowConfigFromPreset } from '../../prompts/workflow.prompts'
import { writeManifest } from '../../utils'
import type { Milestone } from '../../lines/milestones'
import type { OpenTicket } from '../../lines/open-tickets'

const CLI_ROOT = resolve(__dirname, '../../..')
/** U+202E, which reorders the text after it, and ESC, which starts a terminal sequence: written as code points, so that the source holds none. */
const RLO = String.fromCodePoint(0x202e)
const ESC = String.fromCodePoint(0x1b)

// #1437 (FR-LINES-006) — `sf workflow line create` through the compiled CLI, on a real repository with a real (bare) origin. The ticket
// tool is a script (an adapter is outside the repository), and GitHub is a stub `gh` plus a `pre-receive` hook on the origin that
// refuses a force push on a ref that an active ruleset of the stub protects: so what AC-4 says (a milestone line takes a
// `--force-with-lease` push, the release line does not) is checked by the push itself. No spec reaches GitHub, a token or a real ruleset.

const TRAIN: Milestone[] = [milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28')]
const ticket = (id: string, over: Partial<OpenTicket> = {}): OpenTicket => ({ ticket: id, title: `ticket ${id}`, url: `https://example.test/issues/${id}`, parent: null, ...over })

const RELEASE_RULESET = 'SaaSFoundry lines: release'
const MERGE_RULESET = 'SaaSFoundry lines: milestone and stream'

describe('sf workflow line create through the compiled CLI', () => {
  let fixture: LinesRepo
  let stub: ForgeStub
  let hookBaseline = 0
  let ghBaseline = 0

  const writeProjectManifest = async (extra: Record<string, unknown> = {}, lines?: Record<string, unknown>) => {
    const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
    await writeManifest(fixture.dir, {
      version: '1.6.0',
      generatedAt: new Date().toISOString(),
      structure: 'cli',
      projectName: 'external',
      workflow: lines === undefined ? workflow : { ...workflow, lines },
      ...extra
    } as never)
  }

  beforeEach(async () => {
    fixture = linesRepo()
    stub = forgeStub()
    githubOrigin(fixture.repo.git, fixture.repo.originDir)
    installOriginHook(stub, fixture.repo.originDir)
    await writeProjectManifest()
    withForge(TRAIN, { 'v1.6.0': [], 'v1.7.0': [], 'v1.8.0': [] })
  })
  afterEach(() => {
    fixture.cleanup()
    stub.cleanup()
  })

  /**
   * The workflow CLI of the project: answers `milestone list --state open|closed --json`, `milestone open-tickets <title> --json` (from
   * `tickets`) and `label ensure <name> ...` (`created` the first time, `already` after), and writes down every call. `script` runs first.
   */
  const withForge = (milestones: Milestone[], tickets: Record<string, OpenTicket[]> = {}, script = ''): void => {
    const dir = join(fixture.dir, '.claude/skills/sf-workflow')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'open.json'), JSON.stringify(milestones.filter((entry) => entry.state === 'open')))
    writeFileSync(join(dir, 'closed.json'), JSON.stringify(milestones.filter((entry) => entry.state === 'closed')))
    for (const [title, list] of Object.entries(tickets)) writeFileSync(join(dir, `tickets-${title}.json`), JSON.stringify(list))
    writeFileSync(
      join(dir, 'workflow-cli.sh'),
      `#!/usr/bin/env bash
echo "$*" >> "$(dirname "$0")/asked.log"
${script}
case "$1 $2" in
  "milestone list")
    case "$*" in
      "milestone list --state open --json") cat "$(dirname "$0")/open.json" ;;
      "milestone list --state closed --json") cat "$(dirname "$0")/closed.json" ;;
      *) exit 9 ;;
    esac ;;
  "milestone open-tickets")
    [ "$4" = "--json" ] || exit 9
    [ -f "$(dirname "$0")/tickets-$3.json" ] || { echo "No milestone named \\"$3\\"." >&2; exit 1; }
    cat "$(dirname "$0")/tickets-$3.json" ;;
  "label ensure")
    if grep -qxF -- "$3" "$(dirname "$0")/labels.txt" 2>/dev/null; then echo already; else echo "$3" >> "$(dirname "$0")/labels.txt"; echo created; fi ;;
  *) exit 9 ;;
esac
`
    )
    chmodSync(join(dir, 'workflow-cli.sh'), 0o755)
  }
  const asked = (): string[] => {
    try {
      return readFileSync(join(fixture.dir, '.claude/skills/sf-workflow/asked.log'), 'utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }

  /** The environment of the compiled CLI: no colour whatever the runner sets, the stub `gh` first on the PATH, no token. */
  const cliEnv = (): NodeJS.ProcessEnv => forgeEnv(stub, { ...fixture.env, SF_SKILL_NO_WARN: '1', FORCE_COLOR: '0', NO_COLOR: undefined })

  const sf = (...args: string[]) => {
    hookBaseline = hookLog(stub).length
    ghBaseline = ghCalls(stub).length
    return spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'workflow', 'line', 'create', ...args], { cwd: fixture.dir, encoding: 'utf8', env: cliEnv() })
  }
  /** What the origin saw pushed, and what `gh` was asked, since the last run of the CLI. */
  const hooks = (): string[] => hookLog(stub).slice(hookBaseline)
  const gh = (): string[] => ghCalls(stub).slice(ghBaseline)
  const ghWrites = (): string[] => gh().filter((call) => !call.startsWith('GET '))

  const originRef = (branch: string): string => {
    try {
      return fixture.repo.git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], fixture.repo.originDir)
    } catch {
      return ''
    }
  }
  const heads = (cwd?: string): string => fixture.repo.git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'], cwd)
  const manifest = (): Record<string, unknown> => JSON.parse(readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8')) as Record<string, unknown>
  const rulesetNames = (): string[] => forgeState(stub).rulesets.map((ruleset) => ruleset.name)

  /** A commit on `milestone/1.7.0`, so that it is not at `develop`. */
  const milestone17WithWork = (): string => {
    fixture.pushed('milestone/1.7.0')
    fixture.repo.git(['checkout', 'milestone/1.7.0'])
    fixture.repo.commit('seven.txt')
    fixture.repo.git(['push', 'origin', 'milestone/1.7.0'])
    fixture.repo.git(['checkout', 'develop'])
    return originRef('milestone/1.7.0')
  }

  /** Commits on `branch`, rewrites the commit and force-pushes it with a lease, as `sync: rebase` does. */
  const rewriteAndForcePush = (branch: string): { accepted: boolean; stderr: string } => {
    fixture.repo.git(['fetch', 'origin'])
    fixture.repo.git(['checkout', '-B', branch, `origin/${branch}`])
    fixture.repo.commit(`${branch.replace(/\W/g, '-')}.txt`)
    fixture.repo.git(['push', 'origin', branch])
    fixture.repo.git(['commit', '--amend', '-m', 'rewritten'])
    try {
      fixture.repo.git(['push', '--force-with-lease', 'origin', branch])
      return { accepted: true, stderr: '' }
    } catch (error) {
      return { accepted: false, stderr: String((error as { stderr?: unknown }).stderr ?? error) }
    } finally {
      fixture.repo.git(['checkout', 'develop'])
    }
  }

  describe('AC-1: a milestone line is cut from the line before it, else from the working branch', () => {
    it('AC-1a: cuts milestone/1.8.0 at milestone/1.7.0, from what origin has, and changes nothing else', () => {
      const seven = milestone17WithWork()
      const before = heads()

      const run = sf('--milestone', '1.8.0')

      expect(run.status).toBe(0)
      expect(run.stderr).toBe('')
      expect(originRef('milestone/1.8.0')).toBe(seven)
      expect(originRef('milestone/1.8.0')).not.toBe(originRef('develop'))
      expect(run.stdout).toContain('Line create: milestone 1.8.0  (repository example/lines)')
      expect(run.stdout).toContain(`base        milestone/1.7.0 @ ${seven.slice(0, 7)} (origin)`)
      expect(run.stdout).toMatch(/push\s+done\s+milestone\/1\.8\.0 created on origin at /)
      // no local branch is created and the checkout does not move
      expect(heads()).toBe(before)
      expect(fixture.repo.git(['branch', '--show-current'])).toBe('develop')
      expect(hooks()).toEqual(['create refs/heads/milestone/1.8.0 protected=no'])
    })

    it('AC-1b: with no line before it, cuts it at the working branch of origin', () => {
      const run = sf('--milestone', '1.8.0')

      expect(run.status).toBe(0)
      expect(originRef('milestone/1.8.0')).toBe(originRef('develop'))
      expect(run.stdout).toContain('base        develop @ ')
    })

    it('AC-1c: refuses the active milestone, exit 2, and changes nothing on either side', () => {
      const before = [heads(), heads(fixture.repo.originDir)]

      const run = sf('--milestone', '1.6.0')

      expect(run.status).toBe(2)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('1.6.0')
      expect([heads(), heads(fixture.repo.originDir)]).toEqual(before)
      expect(hooks()).toEqual([])
      expect(gh()).toEqual([])
    })

    it('AC-1d: refuses a version that has no open milestone, exit 2, and names the command that creates it', () => {
      const run = sf('--milestone', '1.9.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('workflow-cli.sh milestone create v1.9.0 --due <YYYY-MM-DD>')
      expect(originRef('milestone/1.9.0')).toBe('')
    })

    it('AC-1e: is cut from origin, never from a commit that was not pushed', () => {
      fixture.repo.commit('only-here.txt')

      const run = sf('--milestone', '1.8.0')

      expect(run.status).toBe(0)
      expect(originRef('milestone/1.8.0')).toBe(originRef('develop'))
      expect(originRef('milestone/1.8.0')).not.toBe(fixture.repo.git(['rev-parse', 'HEAD']))
    })

    it('AC-1f: run twice, the second finds the line, pushes nothing and exits 0', () => {
      expect(sf('--milestone', '1.8.0').status).toBe(0)
      const first = originRef('milestone/1.8.0')

      const again = sf('--milestone', '1.8.0')

      expect(again.status).toBe(0)
      expect(again.stdout).toMatch(/push\s+already\s+milestone\/1\.8\.0 is already on origin/)
      expect(originRef('milestone/1.8.0')).toBe(first)
      expect(hooks()).toEqual([])
    })

    it('refuses a branch that is only in this clone: a branch created from origin would not be it', () => {
      fixture.localOnly('milestone/1.8.0')

      const run = sf('--milestone', '1.8.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('exists in this clone only')
      expect(originRef('milestone/1.8.0')).toBe('')
    })
  })

  describe('AC-2: a stream is cut, labelled and declared', () => {
    it('cuts stream/skylode at the working branch, makes the label and writes the manifest entry, keeping every other key', async () => {
      const before = manifest()
      const head = fixture.repo.git(['rev-parse', 'HEAD'])

      const run = sf('--stream', 'skylode')
      const after = manifest()

      expect(run.status).toBe(0)
      expect(originRef('stream/skylode')).toBe(originRef('develop'))
      expect(asked()).toContain('label ensure stream:skylode --description Tickets of the skylode stream')
      const workflow = after.workflow as Record<string, unknown>
      expect(workflow.lines).toEqual({ streams: [{ name: 'skylode', label: 'stream:skylode' }] })
      expect({ ...after, workflow: { ...workflow, lines: undefined } }).toEqual({ ...before, workflow: { ...(before.workflow as object), lines: undefined } })
      expect(run.stdout).toMatch(/label\s+done\s+stream:skylode created in the ticket tool/)
      expect(run.stdout).toMatch(/manifest\s+done\s+skylode added to workflow\.lines\.streams/)
      expect(run.stdout).toContain('not committed')
      expect(run.stdout).toContain('through a pull request')
      // the CLI never commits: the history is where it was
      expect(fixture.repo.git(['rev-parse', 'HEAD'])).toBe(head)
    })

    it('says "already" for the three steps on a rerun, and writes nothing', () => {
      sf('--stream', 'skylode')
      const manifestBytes = readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8')

      const run = sf('--stream', 'skylode')

      expect(run.status).toBe(0)
      expect(run.stdout).toMatch(/push\s+already/)
      expect(run.stdout).toMatch(/label\s+already\s+stream:skylode already exists/)
      expect(run.stdout).toMatch(/manifest\s+already\s+skylode is already declared with that label/)
      expect(readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8')).toBe(manifestBytes)
      expect(hooks()).toEqual([])
    })

    it('takes --label as the label of the stream, and records it as the entry', () => {
      const run = sf('--stream', 'skylode', '--label', 'team:sky')

      expect(run.status).toBe(0)
      expect(asked()).toContain('label ensure team:sky --description Tickets of the skylode stream')
      expect((manifest().workflow as { lines: unknown }).lines).toEqual({ streams: [{ name: 'skylode', label: 'team:sky' }] })
    })

    it('refuses an invalid name, exit 1, before it reads anything', () => {
      const run = sf('--stream', 'Sky Lode')

      expect(run.status).toBe(1)
      expect(run.stderr).toContain('is not a stream name')
      expect(asked()).toEqual([])
      expect(gh()).toEqual([])
    })

    it('refuses a stream declared with another label, exit 2, and pushes nothing', async () => {
      await writeProjectManifest({}, { streams: [{ name: 'skylode', label: 'Sky' }] })

      const run = sf('--stream', 'skylode')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('declared with the label "Sky"')
      expect(run.stderr).toContain('--label Sky')
      expect(originRef('stream/skylode')).toBe('')
      expect(hooks()).toEqual([])
    })

    it('repairs a stream that is declared and whose branch is missing: creates the branch, finds the rest done', async () => {
      await writeProjectManifest({}, { streams: [{ name: 'skylode', label: 'stream:skylode' }] })

      const run = sf('--stream', 'skylode')

      expect(run.status).toBe(0)
      expect(originRef('stream/skylode')).toBe(originRef('develop'))
      expect(run.stdout).toMatch(/manifest\s+already/)
    })

    it('is a warning, not a failure, when the ticket tool cannot make labels', () => {
      withForge(TRAIN, {}, `[ "$1 $2" = "label ensure" ] && { echo "The 'jira' adapter does not implement labels yet." >&2; exit 2; }`)

      const run = sf('--stream', 'skylode')

      expect(run.status).toBe(0)
      expect(run.stdout).toMatch(/label\s+skipped/)
      expect(run.stdout).toContain('create it in the ticket tool by hand')
      expect(originRef('stream/skylode')).toBe(originRef('develop'))
    })

    it('fails, with the rest done, when the label cannot be made: exit 1, and says to rerun', () => {
      withForge(TRAIN, {}, `[ "$1 $2" = "label ensure" ] && { echo "HTTP 403: Resource not accessible" >&2; exit 1; }`)

      const run = sf('--stream', 'skylode')

      expect(run.status).toBe(1)
      expect(run.stdout).toMatch(/push\s+done/)
      expect(run.stdout).toMatch(/label\s+failed\s+HTTP 403: Resource not accessible/)
      expect(run.stdout).toMatch(/manifest\s+done/)
      expect(run.stdout).toContain('sf workflow line create --stream skylode again')
      expect(originRef('stream/skylode')).toBe(originRef('develop'))
    })
  })

  describe('AC-3: a freeze is cut only after the milestone gate passes', () => {
    it('AC-3a: refuses while 1.6.0 has open tickets, exit 2, prints the gate, and does nothing else', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1437'), ticket('1450'), ticket('1451')] })
      const before = [heads(), heads(fixture.repo.originDir)]

      const run = sf('--freeze', '--ticket', '1437')

      expect(run.status).toBe(2)
      expect(run.stdout).toContain('Milestone gate (freeze 1.6.0)')
      expect(run.stdout).toContain('REFUSED')
      expect(run.stdout).toContain('#1450')
      expect(run.stderr).toContain('The milestone gate refuses the freeze')
      expect(originRef('rc-1.6.0')).toBe('')
      expect([heads(), heads(fixture.repo.originDir)]).toEqual(before)
      expect(gh()).toEqual([])
      expect(hooks()).toEqual([])
    })

    it('AC-3a: tells to name the release ticket when it is probably what holds the freeze', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1437')] })

      const run = sf('--freeze')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('--ticket <id>')
    })

    it('AC-3b: cuts rc-1.6.0 at the working branch once only the release ticket is left, with the ruleset in place BEFORE the push', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1437')] })

      const run = sf('--freeze', '--ticket', '1437')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('PASS')
      expect(originRef('rc-1.6.0')).toBe(originRef('develop'))
      expect(rulesetNames()).toEqual([RELEASE_RULESET])
      expect(forgeState(stub).rulesets[0]).toMatchObject({
        enforcement: 'active',
        conditions: { ref_name: { include: ['refs/heads/rc-*'] } },
        rules: [{ type: 'non_fast_forward' }],
        bypass_actors: []
      })
      // the origin saw the release branch created with a rule that refuses force pushes already covering it
      expect(hooks()).toEqual(['create refs/heads/rc-1.6.0 protected=yes'])
      expect(run.stdout).toMatch(/protection\s+done/)
      expect(run.stdout.indexOf('protection  ')).toBeLessThan(run.stdout.lastIndexOf('push '))
    })

    it('AC-3b: takes the version when it is named, with or without the v', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1437')] })

      expect(sf('--freeze', 'v1.6.0', '--ticket', '1437').status).toBe(0)
      expect(originRef('rc-1.6.0')).not.toBe('')
    })

    it('AC-3c: cannot tell when the milestones cannot be read: exit 1, and nothing is cut', () => {
      withForge(TRAIN, {}, `echo "HTTP 403: rate limit exceeded" >&2\nexit 1`)

      const run = sf('--freeze', '1.6.0')

      expect(run.status).toBe(1)
      expect(run.stderr).toContain('HTTP 403: rate limit exceeded')
      expect(originRef('rc-1.6.0')).toBe('')
      expect(gh()).toEqual([])
    })

    it('AC-3c: cannot tell when the open tickets cannot be read: the gate is unknown, exit 1, and nothing is cut', () => {
      withForge(TRAIN, { 'v1.6.0': [] }, `[ "$1 $2" = "milestone open-tickets" ] && { echo "GitHub's issue index has not caught up" >&2; exit 1; }`)

      const run = sf('--freeze', '1.6.0')

      expect(run.status).toBe(1)
      expect(run.stdout).toContain('UNKNOWN')
      expect(originRef('rc-1.6.0')).toBe('')
      expect(gh()).toEqual([])
    })

    it('AC-3d: refuses while another release line is open, exit 2: one release at a time', () => {
      withForge([milestone('v1.5.0', '2026-11-30'), ...TRAIN], { 'v1.6.0': [] })
      fixture.pushed('rc-1.5.0')

      const run = sf('--freeze', '1.6.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('rc-1.5.0')
      expect(originRef('rc-1.6.0')).toBe('')
    })

    it('refuses to freeze a version whose milestone line is not landed yet, exit 2', () => {
      fixture.pushed('milestone/1.7.0')
      withForge(TRAIN, { 'v1.6.0': [], 'v1.7.0': [] })

      const run = sf('--freeze', '1.7.0')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('milestone/1.7.0')
      expect(originRef('rc-1.7.0')).toBe('')
    })

    it('with no version and no active milestone, asks to name one: exit 1', () => {
      withForge([], {})

      const run = sf('--freeze')

      expect(run.status).toBe(1)
      expect(run.stderr).toMatch(/name the version/i)
    })

    it('finishes what a failed run left: a release line already open skips the gate and brings the protection in', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1437')] })
      setForge(stub, { admin: false })
      const first = sf('--freeze', '--ticket', '1437')
      expect(first.status).toBe(1)
      expect(originRef('rc-1.6.0')).not.toBe('')
      expect(rulesetNames()).toEqual([])
      // the command it says to run names the version it froze: with no version, the active milestone is the next one once rc-1.6.0 is open
      expect(first.stdout).toContain('run sf workflow line create --freeze 1.6.0 --ticket 1437 again')

      // an administrator runs it again, and 1437 is still open: the gate is not asked a second time
      setForge(stub, { admin: true })
      const askedBefore = asked().length
      const run = sf('--freeze', '1.6.0', '--ticket', '1437')

      expect(run.status).toBe(0)
      expect(run.stdout).toMatch(/push\s+already/)
      expect(run.stdout).toMatch(/protection\s+done/)
      expect(rulesetNames()).toEqual([RELEASE_RULESET])
      expect(
        asked()
          .slice(askedBefore)
          .some((call) => call.startsWith('milestone open-tickets'))
      ).toBe(false)
    })
  })

  describe('AC-4: a milestone line takes a force push with a lease, the release line does not', () => {
    it('AC-4a: sync rebase (the default): a milestone line accepts a rewritten history', () => {
      expect(sf('--milestone', '1.8.0').status).toBe(0)

      const pushed = rewriteAndForcePush('milestone/1.8.0')

      expect(pushed.accepted).toBe(true)
      expect(rulesetNames()).toEqual([])
      expect(ghWrites()).toEqual([])
    })

    it('AC-4b: the release line refuses it, by the rule of the origin', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1437')] })
      expect(sf('--freeze', '--ticket', '1437').status).toBe(0)

      const pushed = rewriteAndForcePush('rc-1.6.0')

      expect(pushed.accepted).toBe(false)
      expect(pushed.stderr).toContain('GH013')
    })

    it('AC-4c: sync merge: a milestone line refuses force pushes, by our ruleset for the milestone and stream lines', async () => {
      await writeProjectManifest({}, { sync: 'merge' })

      const run = sf('--milestone', '1.8.0')

      expect(run.status).toBe(0)
      expect(rulesetNames()).toEqual([MERGE_RULESET])
      expect(forgeState(stub).rulesets[0]?.conditions.ref_name?.include).toEqual(['refs/heads/milestone/*', 'refs/heads/stream/*'])
      expect(rewriteAndForcePush('milestone/1.8.0').accepted).toBe(false)
    })

    it('AC-4c: with sync merge a stream line is covered by the same ruleset, and a rerun writes nothing', async () => {
      await writeProjectManifest({}, { sync: 'merge' })
      sf('--milestone', '1.8.0')

      const run = sf('--stream', 'skylode')

      expect(run.status).toBe(0)
      expect(rulesetNames()).toEqual([MERGE_RULESET])
      expect(ghWrites()).toEqual([])
      expect(run.stdout).toMatch(/protection\s+already/)
    })

    it('AC-4d: a ruleset that is not ours and refuses force pushes is reported by name, never edited, and the run fails', () => {
      const id = seedRuleset(stub, { name: 'Protect every branch', conditions: { ref_name: { include: ['refs/heads/**'] } }, rules: [{ type: 'non_fast_forward' }] })

      const run = sf('--milestone', '1.8.0')

      expect(run.status).toBe(1)
      expect(run.stdout).toContain(`blocked by ruleset "Protect every branch" (id ${id}, repository): exclude milestone/* from it`)
      expect(run.stdout).toMatch(/protection\s+failed\s+the line does not accept --force-with-lease/)
      expect(originRef('milestone/1.8.0')).toBe(originRef('develop'))
      expect(ghWrites()).toEqual([])
      expect(rulesetNames()).toEqual(['Protect every branch'])
      expect(rewriteAndForcePush('milestone/1.8.0').accepted).toBe(false)
    })

    it('removes our own merge-era ruleset when the project goes back to sync rebase, and says so before it does', () => {
      const id = seedRuleset(stub, { name: MERGE_RULESET, conditions: { ref_name: { include: ['refs/heads/milestone/*', 'refs/heads/stream/*'] } }, rules: [{ type: 'non_fast_forward' }] })

      const run = sf('--milestone', '1.8.0')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain(`DELETE repos/example/lines/rulesets/${id}`)
      expect(rulesetNames()).toEqual([])
      expect(rewriteAndForcePush('milestone/1.8.0').accepted).toBe(true)
    })

    it('reports the working branch and the release line, read only, and never writes either', () => {
      const run = sf('--milestone', '1.8.0')

      expect(run.stdout).toContain('rc-*')
      expect(run.stdout).toContain('develop')
      expect(run.stdout).toContain('read only, never changed here')
      expect(ghWrites()).toEqual([])
    })
  })

  describe('without the permission, never silent', () => {
    it('creates the line, fails on the protection with the command of an administrator and the ruleset in a file, exit 1; a rerun with admin finishes it', async () => {
      await writeProjectManifest({}, { sync: 'merge' })
      setForge(stub, { admin: false })

      const run = sf('--milestone', '1.8.0')

      expect(run.status).toBe(1)
      expect(originRef('milestone/1.8.0')).toBe(originRef('develop'))
      expect(run.stdout).toMatch(/push\s+done/)
      expect(run.stdout).toMatch(/protection\s+failed\s+the token has no admin permission/)
      expect(run.stdout).toContain('An administrator of the repository runs:')
      const command = /gh api --hostname github\.com --method POST repos\/example\/lines\/rulesets --input (\S+)/.exec(run.stdout)
      expect(command).not.toBeNull()
      expect(JSON.parse(readFileSync(command![1], 'utf8'))).toMatchObject({ name: MERGE_RULESET, rules: [{ type: 'non_fast_forward' }] })
      expect(run.stdout).toContain('sf workflow line create --milestone 1.8.0 again')
      expect(run.stdout).toMatch(/admin\s+no\s+changing a ruleset/)
      expect(ghWrites()).toEqual([])
      expect(rulesetNames()).toEqual([])

      setForge(stub, { admin: true })
      const rerun = sf('--milestone', '1.8.0')

      expect(rerun.status).toBe(0)
      expect(rerun.stdout).toMatch(/push\s+already/)
      expect(rerun.stdout).toMatch(/protection\s+done/)
      expect(rulesetNames()).toEqual([MERGE_RULESET])
      expect(hooks()).toEqual([])
    })

    it('a freeze is cut all the same, and says loudly that the release line is not protected', () => {
      withForge(TRAIN, { 'v1.6.0': [] })
      setForge(stub, { admin: false })

      const run = sf('--freeze', '1.6.0')

      expect(run.status).toBe(1)
      expect(originRef('rc-1.6.0')).toBe(originRef('develop'))
      expect(hooks()).toEqual(['create refs/heads/rc-1.6.0 protected=no'])
      expect(run.stdout).toContain('Line create: rc-1.6.0 is NOT complete')
      expect(run.stdout).toMatch(/protection\s+failed/)
    })

    it('says that the plan of the repository has no rulesets when GitHub answers so (Free, a private repository)', () => {
      withForge(TRAIN, { 'v1.6.0': [] })
      setForge(stub, { fail: 'plan' })

      const run = sf('--freeze', '1.6.0')

      expect(run.status).toBe(1)
      expect(run.stdout).toContain('GitHub Pro, Team or Enterprise')
    })

    it('is a warning, exit 0, when origin is not a repository of GitHub: the rule to apply by hand is printed', () => {
      fixture.repo.git(['config', '--unset', `url.${fixture.repo.originDir}.insteadOf`])
      fixture.repo.git(['remote', 'set-url', 'origin', fixture.repo.originDir])

      const run = sf('--milestone', '1.8.0')

      expect(run.status).toBe(0)
      expect(originRef('milestone/1.8.0')).toBe(originRef('develop'))
      expect(run.stdout).toMatch(/protection\s+skipped/)
      expect(run.stdout).toContain('origin is not a GitHub repository this command can read')
      expect(gh()).toEqual([])
    })
  })

  describe('--dry-run: reads everything, prints the plan, changes nothing', () => {
    const untouched = (before: { heads: string; origin: string; manifest: string }) => {
      expect(heads()).toBe(before.heads)
      expect(heads(fixture.repo.originDir)).toBe(before.origin)
      expect(readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8')).toBe(before.manifest)
      expect(hooks()).toEqual([])
      expect(ghWrites()).toEqual([])
      expect(rulesetNames()).toEqual([])
      expect(asked().filter((call) => call.startsWith('label '))).toEqual([])
    }
    const snapshot = () => ({ heads: heads(), origin: heads(fixture.repo.originDir), manifest: readFileSync(join(fixture.dir, '.saasfoundry.json'), 'utf8') })

    it('a milestone line', () => {
      const before = snapshot()

      const run = sf('--milestone', '1.8.0', '--dry-run')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('Line create: milestone 1.8.0')
      expect(run.stdout).toContain('Dry run: nothing was pushed, protected, labelled or written.')
      expect(gh().length).toBeGreaterThan(0)
      untouched(before)
    })

    it('a stream', () => {
      const before = snapshot()

      const run = sf('--stream', 'skylode', '--dry-run')

      expect(run.status).toBe(0)
      expect(run.stdout).toMatch(/label\s+stream:skylode\s+created in the ticket tool/)
      expect(run.stdout).toMatch(/manifest\s+workflow\.lines\.streams \+= \{ name: skylode, label: stream:skylode \}/)
      expect(run.stdout).toContain('Dry run: nothing was pushed, protected, labelled or written.')
      untouched(before)
    })

    it('a freeze: the gate is still asked and printed, and the ruleset to create is in the plan', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1437')] })
      const before = snapshot()

      const run = sf('--freeze', '--ticket', '1437', '--dry-run')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('Milestone gate (freeze 1.6.0)')
      expect(run.stdout).toContain('POST repos/example/lines/rulesets')
      expect(run.stdout).toMatch(/admin\s+yes\s+changing a ruleset/)
      untouched(before)
    })

    it('exits with the code the real run would have before it acts: a refusal is still a refusal', () => {
      withForge(TRAIN, { 'v1.6.0': [ticket('1450')] })

      const run = sf('--freeze', '--dry-run')

      expect(run.status).toBe(2)
      expect(run.stdout).not.toContain('Dry run:')
    })
  })

  describe('misuse', () => {
    it.each([
      [[], 'Name what to create'],
      [['--milestone', '1.8.0', '--stream', 'skylode'], 'cannot be used together'],
      [['--milestone', 'next'], 'is not a version'],
      [['--stream', 'skylode', '--freeze'], 'cannot be used together'],
      [['--milestone', '1.8.0', '--label', 'x'], '--label is for --stream only'],
      [['--milestone', '1.8.0', '--ticket', '1437'], '--ticket is for --freeze only'],
      [['--freeze', '--timeout', '0'], '--timeout takes a whole number of seconds'],
      [['--milestone', '1.8.0', '--force'], 'Unknown option']
    ])('%j exits 1 with a message, and asks nothing of git, the ticket tool or GitHub', (args, message) => {
      const run = sf(...args)

      expect(run.status).toBe(1)
      expect(run.stderr).toContain(message)
      expect(asked()).toEqual([])
      expect(gh()).toEqual([])
      expect(hooks()).toEqual([])
    })

    it('is described in `sf workflow line help`', () => {
      const run = spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'workflow', 'line', 'help'], { cwd: fixture.dir, encoding: 'utf8', env: cliEnv() })

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('Usage: sf workflow line create --milestone <version>')
    })

    it('exits 1 when origin cannot be fetched: a line is cut from what origin has', () => {
      fixture.repo.git(['config', '--unset', `url.${fixture.repo.originDir}.insteadOf`])
      fixture.repo.git(['config', `url.${fixture.repo.originDir}-gone.insteadOf`, 'https://github.com/example/lines.git'])

      const run = sf('--milestone', '1.8.0')

      expect(run.status).toBe(1)
      expect(originRef('milestone/1.8.0')).toBe('')
    })
  })

  describe('output safety: what a branch, a milestone or a ruleset says reaches a terminal as text', () => {
    it('prints the name of a ruleset that holds an escape sequence and a reordering mark with ? in their place', () => {
      seedRuleset(stub, { name: `Protect${ESC}[31m every${RLO} branch`, conditions: { ref_name: { include: ['refs/heads/**'] } }, rules: [{ type: 'non_fast_forward' }] })

      const run = sf('--milestone', '1.8.0', '--dry-run')

      expect(run.stdout).toContain('Protect?[31m every? branch')
      expect(run.stdout).not.toContain(ESC)
      expect(run.stdout).not.toContain(RLO)
      expect(run.stderr).not.toContain(ESC)
    })

    it('prints a message of the ticket tool that holds one with ? in its place', () => {
      withForge(TRAIN, {}, `[ "$1 $2" = "label ensure" ] && { printf 'bad ${'\\033'}[31mred${'\\342\\200\\256'}\\n' >&2; exit 1; }`)

      const run = sf('--stream', 'skylode')

      expect(run.stdout).toContain('bad ?[31mred?')
      expect(run.stdout).not.toContain(ESC)
      expect(run.stdout).not.toContain(RLO)
    })

    it('never prints the URL of origin, which may hold a credential', () => {
      fixture.repo.git(['remote', 'set-url', 'origin', 'https://user:s3cr3t@github.com/example/lines.git'])
      fixture.repo.git(['config', 'url.' + fixture.repo.originDir + '.insteadOf', 'https://user:s3cr3t@github.com/example/lines.git'])

      const run = sf('--milestone', '1.8.0')

      expect(run.stdout + run.stderr).not.toContain('s3cr3t')
    })
  })
})
