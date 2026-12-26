import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import inquirer from 'inquirer'

import { spawnSync } from '../../helpers/bounded-child'
import type { UpdateDryRunReport } from '../../../commands/update.options'
import { targetManifestVersion } from '../../../migrations/manifest/registry'
import { SaaSFoundryManifest, manifestSchemaUrl, type HarnessAgent } from '../../../types'
import { hashFileContent } from '../../../utils'
import { version as cliVersion } from '../../../../package.json'

jest.mock('inquirer')

jest.mock('../../../utils', () => ({
  ...jest.requireActual('../../../utils'),
  checkNodeVersion: jest.fn()
}))

jest.mock('../../../prompts/update.prompts', () => ({
  ...jest.requireActual('../../../prompts/update.prompts'),
  getModuleSelections: jest.fn().mockResolvedValue([])
}))

jest.mock('ora', () => () => {
  const spinner: Record<string, unknown> = { text: '', succeed: jest.fn(), fail: jest.fn(), stop: jest.fn() }
  spinner.start = jest.fn(() => spinner)
  return spinner
})

import { updateCommand } from '../../../commands/update'
import { computeHarnessFileHashes, harnessInstallerMeta, installHarness } from '../../../installers/harness.installer'
import { workflowConfigFromPreset } from '../../../prompts/workflow.prompts'

const mockedPrompt = inquirer.prompt as unknown as jest.Mock

const EARLIER = ['sf-epic', 'sf-story', 'sf-task', 'sf-issue'].map((name) => ({ name }))
const SPIKE = { name: 'sf-spike', description: 'An idea to explore, which ends on a decision (no PR, no branch)', color: 'YELLOW' }
const ORG_BOARD = 'https://github.com/orgs/FakeOrg/projects/42'
const COMMAND = '.claude/skills/sf-tool-github-projects/github-projects-cli.sh ensure-issue-types'
const WORKFLOW_SCRIPT = '.claude/skills/sf-workflow/workflow-cli.sh'

// #1533 (FR-SPIKE-006) — `sf update` brings spikes to a project generated before them. The organisation is a file behind a `gh` that stands first on the
// PATH: the real adapter runs, no call leaves the machine, and what a creation adds is what the next read finds.
describe('updateCommand — spikes in an existing project (#1533)', () => {
  let projectDir: string
  let originalCwd: string
  let logSpy: jest.SpyInstance
  let warnSpy: jest.SpyInstance
  const originalPath = process.env.PATH
  const originalTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
  const originalExitCode = process.exitCode

  const setTty = (value: boolean): void => void Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true })
  const file = (path: string) => join(projectDir, path)
  const logged = (): string => logSpy.mock.calls.map((call) => call.join(' ')).join('\n')
  const readManifest = async (path = '.saasfoundry.json') => JSON.parse(await readFile(file(path), 'utf8'))
  const ghCalls = async (): Promise<string> => readFile(file('bin/calls.log'), 'utf8').catch(() => '')
  const orgTypes = async (): Promise<string[]> => JSON.parse(await readFile(file('bin/types.json'), 'utf8')).map(({ name }: { name: string }) => name)
  const creations = async (): Promise<number> => (await ghCalls()).split('createIssueType(input').length - 1
  /** What the prompt of the types asked, when it did. */
  const questions = (): Array<{ message: string; default: unknown }> => mockedPrompt.mock.calls.flatMap(([asked]) => asked).filter(({ name }) => name === 'create')
  const answer = (create: boolean): void => void mockedPrompt.mockImplementation((_questions: unknown, answers: object) => Promise.resolve({ create, ...answers }))

  /** The organisation, and what goes wrong with it. */
  async function organisation(types: string[], failure: 'none' | 'read' | 'scope' = 'none'): Promise<void> {
    await writeFile(file('bin/types.json'), JSON.stringify(types.map((name) => ({ id: `IT_${name}`, name }))))
    await writeFile(
      file('bin/gh'),
      `#!/bin/bash
printf '%s\\n' "$*" >> '${file('bin/calls.log')}'
types='${file('bin/types.json')}'
case "$1 $2" in
  "repo view") echo "FakeOrg/FakeRepo" ;;
  "project view") echo '{"id":"PVT_FAKE"}' ;;
  "project field-list") echo '{"fields":[{"id":"PVTSSF_FAKE","name":"Status","options":[{"id":"opt_backlog","name":"Backlog"}]}]}' ;;
  "project item-add") echo "PVTI_NEW" ;;
  "issue create") echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
  "issue comment") [ "$4" != --body-file ] || cp "$5" '${file('bin/comment.md')}' ;;
  "issue view")
    case "$*" in
      *comments*) jq -n --rawfile body '${file('bin/comment.md')}' '{number: 12, title: "T", body: "", state: "OPEN", url: "u", labels: [], comments: [{body: $body, authorAssociation: "OWNER"}]}' ;;
      *labels*) echo "" ;;
      *) echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
    esac ;;
  "api graphql")
    case "$*" in
      *createIssueType*)
        [ '${failure}' = scope ] && { echo '{"errors":[{"type":"INSUFFICIENT_SCOPES","message":"admin:org scope required"}]}'; exit 1; }
        for arg in "$@"; do case "$arg" in n=*) name=\${arg#n=} ;; esac; done
        jq --arg n "$name" '. + [{id: ("IT_" + $n), name: $n}]' "$types" > "$types.new"
        mv "$types.new" "$types"
        echo '{"data":{"createIssueType":{"issueType":{"id":"IT_NEW"}}}}' ;;
      *"issueTypes(first"*)
        [ '${failure}' = read ] && exit 1
        jq '{data: {organization: {issueTypes: {nodes: .}}}}' "$types" ;;
      *updateIssueIssueType*) echo '{"data":{"updateIssueIssueType":{"issue":{"number":12,"issueType":{"name":"sf-spike"}}}}}' ;;
      *"organization(login"*) echo '{"data":{"organization":{"id":"O_FAKE"}}}' ;;
      *) echo '{"data":{"repository":{"issue":{"title":"T","state":"OPEN","projectItems":{"nodes":[]}}}}}' ;;
    esac ;;
  *) echo '{}' ;;
esac
`,
      { mode: 0o755 }
    )
  }

  const writeManifest = (overrides: Partial<SaaSFoundryManifest>): Promise<void> =>
    writeFile(
      file('.saasfoundry.json'),
      JSON.stringify(
        { $schema: manifestSchemaUrl, manifestVersion: 5, version: cliVersion, generatedAt: '2026-12-01T00:00:00.000Z', structure: 'cli', projectName: 'acme', mainBranch: 'main', ...overrides },
        null,
        2
      )
    )

  /** A project on the current CLI whose manifest predates the type: nothing but the migration and the board is at stake. */
  const project = (workflow: object, modules: SaaSFoundryManifest['modules'] = {}): Promise<void> =>
    writeManifest({ workflow: { tool: 'github-projects', projectUrl: ORG_BOARD, workingBranch: 'develop', ...workflow } as SaaSFoundryManifest['workflow'], modules })

  beforeEach(async () => {
    projectDir = join(tmpdir(), `sf-spike-type-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    originalCwd = process.cwd()
    await mkdir(file('bin'), { recursive: true })
    process.chdir(projectDir)
    process.env.PATH = `${file('bin')}:${originalPath}`
    process.env.SF_CACHE_DIR = file('cache')
    setTty(true)
    jest.clearAllMocks()
    answer(true)
    await organisation(EARLIER.map(({ name }) => name))
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(async () => {
    logSpy.mockRestore()
    warnSpy.mockRestore()
    process.env.PATH = originalPath
    delete process.env.SF_CACHE_DIR
    process.exitCode = originalExitCode
    if (originalTty) Object.defineProperty(process.stdin, 'isTTY', originalTty)
    else delete (process.stdin as { isTTY?: boolean }).isTTY
    process.chdir(originalCwd)
    await rm(projectDir, { recursive: true, force: true }).catch(() => {})
  })

  // AC-1 and AC-2 whole: a harness of the previous release, its skills behind, a customised fifth type
  it('adds the type, keeps the fifth one, refreshes the skills, and create-ticket spike works afterwards', async () => {
    const { workflow } = workflowConfigFromPreset('solo', 'github-projects')
    const incident = { name: 'sf-incident', description: 'Production is down', color: 'ORANGE' as const }
    const issueTypes = [...workflow!.issueTypes!.slice(0, 4), incident]
    const agents: HarnessAgent[] = ['claude-code', 'codex']
    const report = await installHarness({ targetPath: projectDir, projectName: 'acme', version: '0.9.0-test', workflow, agents })
    const hashes: Record<string, string> = { ...(await computeHarnessFileHashes(projectDir)), ...report?.fileHashes }
    const old = '#!/bin/bash\n# the script of the previous release, which knows no spike\nexit 1\n'
    for (const copy of [WORKFLOW_SCRIPT, WORKFLOW_SCRIPT.replace('.claude', '.agents')]) {
      await writeFile(file(copy), old, { mode: 0o755 })
      hashes[copy] = hashFileContent(old)
    }
    await writeManifest({
      version: '0.9.0-test',
      workflow: { ...workflow!, projectUrl: ORG_BOARD, issueTypes },
      modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true, agents } },
      fileHashes: hashes
    })
    await organisation([...EARLIER, incident].map(({ name }) => name))

    await updateCommand({})

    const manifest = await readManifest()
    expect(manifest.version).toBe(cliVersion)
    expect(manifest.manifestVersion).toBe(targetManifestVersion())
    expect(manifest.workflow.issueTypes).toEqual([...issueTypes, SPIKE])
    expect(await orgTypes()).toEqual([...EARLIER.map(({ name }) => name), 'sf-incident', 'sf-spike'])
    for (const copy of [WORKFLOW_SCRIPT, WORKFLOW_SCRIPT.replace('.claude', '.agents')]) expect(await readFile(file(copy), 'utf8')).toContain('spike')

    const created = spawnSync('/bin/bash', [WORKFLOW_SCRIPT, 'create-ticket', 'spike', 'Offline mode'], { cwd: projectDir, encoding: 'utf8', env: process.env })
    expect(created.stderr).toBe('')
    expect(created.status).toBe(0)
    expect(created.stdout).toContain("→ type 'sf-spike'")
  })

  it('names the organisation, the missing types and their reach before it asks, with No as the default', async () => {
    await organisation(['sf-epic', 'sf-story', 'sf-task'])
    answer(false)
    await project({ issueTypes: EARLIER })

    await updateCommand({})

    expect(questions()).toEqual([expect.objectContaining({ default: false, message: "Create them in 'FakeOrg' now?" })])
    expect(logged()).toContain("'FakeOrg' lacks 2 issue type(s) this project declares: sf-issue (GRAY), sf-spike (YELLOW).")
    expect(logged()).toContain('every repository in it can use it')
    // Refused: the manifest keeps the entry, the organisation is as it was, and the command is there for later
    expect(await creations()).toBe(0)
    expect((await readManifest()).workflow.issueTypes).toEqual([...EARLIER, SPIKE])
    expect(logged()).toContain('ensure-issue-types')
  })

  it('asks nothing when the organisation already has every declared type', async () => {
    await organisation([...EARLIER, SPIKE].map(({ name }) => name))
    await project({ issueTypes: EARLIER })

    await updateCommand({})

    expect(questions()).toEqual([])
    expect(await creations()).toBe(0)
    expect(logged()).toContain("'FakeOrg' already has every declared issue type")
  })

  it.each([
    ['--non-interactive', { nonInteractive: true }, true],
    ['no terminal', {}, false]
  ])('calls GitHub for nothing with %s, and prints the command', async (_name, options, tty) => {
    setTty(tty)
    await project({ issueTypes: EARLIER })

    await updateCommand(options)

    expect(await ghCalls()).toBe('')
    expect(questions()).toEqual([])
    expect((await readManifest()).workflow.issueTypes).toEqual([...EARLIER, SPIKE])
    expect(logged()).toContain('a scripted update creates none')
    expect(logged()).toContain('ensure-issue-types')
  })

  it.each([
    ['read', 'could not be read', 0],
    ['scope', "missing the 'admin:org' scope", 1]
  ] as const)('completes when the organisation refuses (%s), and says what to run', async (failure, reason, attempts) => {
    await organisation(['sf-epic'], failure)
    await project({ issueTypes: EARLIER })
    process.exitCode = undefined

    await updateCommand({})

    expect(process.exitCode).toBeUndefined()
    expect(logged()).toContain(reason)
    expect(logged()).toContain('The rest of the update is not affected.')
    expect(logged()).toContain('ensure-issue-types')
    expect(await creations()).toBe(attempts)
    expect(logged()).not.toContain("Created in 'FakeOrg'")
    expect((await readManifest()).workflow.issueTypes).toEqual([...EARLIER, SPIKE])
  })

  it.each([
    ['a personal account', { projectUrl: 'https://github.com/users/someone/projects/3' }, 'organisations only'],
    ['no board', { projectUrl: undefined }, 'No GitHub board is attached'],
    ['another ticket tool', { tool: 'jira', projectUrl: 'https://your-domain.atlassian.net/browse/PROJ' }, 'creates no ticket type in jira']
  ])('declares the type and leaves the board alone with %s', async (_name, workflow, message) => {
    await project({ issueTypes: EARLIER, ...workflow })

    await updateCommand({})

    expect((await readManifest()).workflow.issueTypes).toEqual([...EARLIER, SPIKE])
    expect(logged()).toContain(message)
    expect(await ghCalls()).toBe('')
    expect(questions()).toEqual([])
  })

  it.each([
    ['no issueTypes', {}],
    ['an empty list', { issueTypes: [] }]
  ])('says and asks nothing of a project with %s', async (_name, workflow) => {
    await project(workflow)

    await updateCommand({})

    expect((await readManifest()).workflow.issueTypes).toEqual((workflow as { issueTypes?: [] }).issueTypes)
    expect(logged()).not.toMatch(/sf-spike|issue type/)
    expect(await ghCalls()).toBe('')
  })

  it('keeps an sf-spike the project described itself, and still offers to create it', async () => {
    const own = [...EARLIER, { name: 'sf-spike', description: 'Our way', color: 'PINK' }]
    await project({ issueTypes: own })

    await updateCommand({})

    expect((await readManifest()).workflow.issueTypes).toEqual(own)
    expect(logged()).not.toContain('Added sf-spike')
    expect(await orgTypes()).toContain('sf-spike')
  })

  it('changes nothing and calls nobody on a second run, and does not put back a type removed since', async () => {
    await project({ issueTypes: EARLIER })
    await updateCommand({})
    const first = await readFile(file('.saasfoundry.json'), 'utf8')
    await rm(file('bin/calls.log'))
    mockedPrompt.mockClear()
    logSpy.mockClear()

    await updateCommand({})

    expect(await readFile(file('.saasfoundry.json'), 'utf8')).toBe(first)
    const manifest = JSON.parse(first)
    manifest.workflow.issueTypes = EARLIER
    await writeFile(file('.saasfoundry.json'), JSON.stringify(manifest, null, 2))
    await updateCommand({})
    expect((await readManifest()).workflow.issueTypes).toEqual(EARLIER)
    expect(await ghCalls()).toBe('')
    expect(questions()).toEqual([])
    expect(logged()).not.toContain('sf-spike')
  })

  describe('the dry run', () => {
    async function dryRunReport(): Promise<UpdateDryRunReport> {
      const chunks: string[] = []
      const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => Boolean(chunks.push(String(chunk)))) as typeof process.stdout.write)
      const stderr = jest.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await updateCommand({ dryRun: true, json: true })
      } finally {
        stdout.mockRestore()
        stderr.mockRestore()
      }
      return JSON.parse(chunks.join(''))
    }

    it('reports the entry and the board under spikeType, writes nothing and calls nobody', async () => {
      await mkdir(file('.claude/skills/sf-tool-github-projects'), { recursive: true })
      await writeFile(file('.claude/skills/sf-tool-github-projects/github-projects-cli.sh'), '#!/bin/bash\n')
      await project({ issueTypes: EARLIER })
      const before = await readFile(file('.saasfoundry.json'), 'utf8')

      const report = await dryRunReport()

      expect(report.spikeType).toEqual({ type: 'sf-spike', addedToManifest: true, tool: 'github-projects', board: 'to-check', organisation: 'FakeOrg', command: COMMAND })
      expect(report.manifestWrites?.find(({ path }) => path === '.saasfoundry.json')?.changes).toContain('workflow.issueTypes')
      expect(await readFile(file('.saasfoundry.json'), 'utf8')).toBe(before)
      expect(await ghCalls()).toBe('')
      expect(questions()).toEqual([])
    })

    it('says the same in words', async () => {
      await project({ issueTypes: EARLIER })

      await updateCommand({ dryRun: true, nonInteractive: true })

      expect(logged()).toContain('005 → 006')
      expect(logged()).toContain('Would add sf-spike to workflow.issueTypes')
      expect(logged()).toContain("whether the GitHub organisation 'FakeOrg' has the declared types")
      expect(logged()).not.toContain('Added sf-spike')
      expect(await ghCalls()).toBe('')
    })

    it.each([
      ['a personal account', { issueTypes: EARLIER, projectUrl: 'https://github.com/users/someone/projects/3' }, 'no-organisation'],
      ['another tool', { issueTypes: EARLIER, tool: 'jira' }, 'other-tool'],
      ['no issue types', {}, undefined],
      ['no ticket tool', { issueTypes: EARLIER, tool: 'none' }, undefined]
    ])('says what applies with %s', async (_name, workflow, board) => {
      await project(workflow)
      expect((await dryRunReport()).spikeType?.board).toBe(board)
    })
  })

  // This update stops before the modules, and the migration will not run again: the board has its turn before it returns
  it('offers the type to an adopted project whose template refresh is not finished', async () => {
    await writeManifest({
      structure: 'monorepo',
      workflow: { tool: 'github-projects', projectUrl: ORG_BOARD, issueTypes: EARLIER },
      modules: { email: { provider: 'none', version: 1 }, s3Setup: 'manual', dbSetup: 'manual', includeAnalytics: false, advancedSkills: [] },
      adoption: { refreshPending: true } as SaaSFoundryManifest['adoption']
    })

    await updateCommand({})

    expect(logged()).toContain('still has unresolved changes')
    expect(questions()).toHaveLength(1)
    expect(await orgTypes()).toContain('sf-spike')
  })

  // Each app of a multirepo project is a checkout of its own, with its own manifest: it gets the type from its own update
  it('brings the type to an app of a multirepo project from its own sf update', async () => {
    const projection = { kind: 'multirepo-child', rootProjectName: 'acme', app: 'api' } as const
    await organisation([...EARLIER, SPIKE].map(({ name }) => name))
    await writeManifest({ projectName: 'acme-api', workflow: { tool: 'github-projects', projectUrl: ORG_BOARD, issueTypes: EARLIER } as SaaSFoundryManifest['workflow'], projection })

    await updateCommand({})

    const manifest = await readManifest()
    expect(manifest.workflow.issueTypes).toEqual([...EARLIER, SPIKE])
    expect(manifest.projection).toEqual(projection)
    expect(questions()).toEqual([])
  })
})
