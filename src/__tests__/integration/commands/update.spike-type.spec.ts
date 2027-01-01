import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import inquirer from 'inquirer'

import { spawnSync } from '../../helpers/bounded-child'
import type { UpdateDryRunReport } from '../../../commands/update.options'
import { manifestMigrations } from '../../../migrations/manifest'
import { migration006 } from '../../../migrations/manifest/006-declare-spike-type'
import { targetManifestVersion } from '../../../migrations/manifest/registry'
import { SaaSFoundryManifest, manifestSchemaUrl, skillsTemplatesPath, type HarnessAgent } from '../../../types'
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
import { BOARD_LIMITS, SPIKE_SCRIPTS, ensureSpikeTypeOnBoard, logSpikeTypeReport, spikeTypeReport } from '../../../commands/update.issue-types'
import { projectMultirepoChildManifest } from '../../../installers/agent-topology'
import { computeHarnessFileHashes, harnessInstallerMeta, installHarness } from '../../../installers/harness.installer'
import { getModuleSelections } from '../../../prompts/update.prompts'
import { workflowConfigFromPreset } from '../../../prompts/workflow.prompts'
import * as claudeSettings from '../../../utils/claude-settings'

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
  async function organisation(types: string[], failure: 'none' | 'read' | 'scope' | 'slow-read' | 'slow-creation' = 'none'): Promise<void> {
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
        [ '${failure}' = slow-creation ] && sleep 30
        for arg in "$@"; do case "$arg" in n=*) name=\${arg#n=} ;; esac; done
        jq --arg n "$name" '. + [{id: ("IT_" + $n), name: $n}]' "$types" > "$types.new"
        mv "$types.new" "$types"
        echo '{"data":{"createIssueType":{"issueType":{"id":"IT_NEW"}}}}' ;;
      *"issueTypes(first"*)
        [ '${failure}' = read ] && exit 1
        [ '${failure}' = slow-read ] && sleep 30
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

  /** The three scripts a spike goes through, as this CLI ships them. */
  async function installScripts(): Promise<void> {
    for (const [installed, template] of [
      ['sf-workflow/workflow-cli.sh', 'workflow/workflow-cli.sh'],
      ['sf-workflow/ticket-rules.sh', 'workflow/ticket-rules.sh'],
      ['sf-tool-github-projects/github-projects-cli.sh', 'tools/github-projects/github-projects-cli.sh']
    ]) {
      await mkdir(dirname(file(`.claude/skills/${installed}`)), { recursive: true })
      await copyFile(join(skillsTemplatesPath, template), file(`.claude/skills/${installed}`))
    }
  }

  /** A project on the current CLI, scripts included, whose manifest predates the type: nothing but the migration and the board is at stake. */
  async function project(workflow: object, modules: SaaSFoundryManifest['modules'] = {}): Promise<void> {
    await installScripts()
    await writeManifest({ workflow: { tool: 'github-projects', projectUrl: ORG_BOARD, workingBranch: 'develop', ...workflow } as SaaSFoundryManifest['workflow'], modules })
  }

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
    expect(logged()).toContain(COMMAND)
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
    expect(logged()).toContain(COMMAND)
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
    expect(logged()).toContain(COMMAND)
    expect(await creations()).toBe(attempts)
    expect(logged()).not.toContain("Created in 'FakeOrg'")
    expect((await readManifest()).workflow.issueTypes).toEqual([...EARLIER, SPIKE])
  })

  it.each([
    ['a personal account', { projectUrl: 'https://github.com/users/someone/projects/3' }, 'organisations only'],
    ['no board', { projectUrl: undefined }, 'workflow.projectUrl names no GitHub board: the board scripts read https://github.com/orgs/'],
    ['a board on another host', { projectUrl: 'https://github.example.com/orgs/FakeOrg/projects/42' }, 'The board of workflow.projectUrl is not on github.com'],
    ['another ticket tool', { tool: 'linear' }, 'creates no ticket type in linear: give sf-spike a type there'],
    [
      'Jira',
      { tool: 'jira', projectUrl: 'https://your-domain.atlassian.net/browse/PROJ' },
      'creates no issue type in Jira. Run `sf workflow use <template>` to choose the Jira type of sf-spike: create-ticket spike refuses until one is chosen.'
    ]
  ])('declares the type and leaves the board alone with %s', async (_name, workflow, message) => {
    await project({ issueTypes: EARLIER, ...workflow })

    await updateCommand({})

    expect((await readManifest()).workflow.issueTypes).toEqual([...EARLIER, SPIKE])
    expect(logged()).toContain(message)
    expect(logged()).not.toContain('can be opened')
    expect(await ghCalls()).toBe('')
    expect(questions()).toEqual([])
  })

  it.each<[string, unknown[]]>([
    ['sf-spike as a bare name', [...EARLIER, 'sf-spike']],
    ['another type as a bare name', ['sf-epic', ...EARLIER.slice(1)]]
  ])('warns that the scripts refuse a list with %s, and does not look at the board', async (_name, issueTypes) => {
    await project({ issueTypes })

    await updateCommand({})

    expect(logged()).toContain('holds an entry that is not an object with a name')
    expect(logged()).toContain('{ "name": "sf-spike", "color": "YELLOW" }')
    expect(await ghCalls()).toBe('')
    expect(questions()).toEqual([])
  })

  it('says that a spike can be opened only once the board has the type', async () => {
    answer(false)
    await project({ issueTypes: EARLIER })
    await updateCommand({})
    expect(logged()).toContain('Added sf-spike to workflow.issueTypes.')
    expect(logged()).not.toContain('can be opened')

    logSpy.mockClear()
    answer(true)
    await project({ issueTypes: EARLIER })
    await updateCommand({})
    expect(logged()).toMatch(/Created in 'FakeOrg'[\s\S]*An idea can be opened as a ticket with create-ticket spike/)
  })

  describe('an update that stops before the board', () => {
    it('names the command when it fails after the manifest was saved, which the second update no longer does', async () => {
      await project({ issueTypes: EARLIER })
      const failure = jest.spyOn(claudeSettings, 'reconcileSrsIntentHook').mockRejectedValueOnce(new Error('disk full'))
      try {
        await expect(updateCommand({})).rejects.toThrow('disk full')
      } finally {
        failure.mockRestore()
      }
      expect((await readManifest()).workflow.issueTypes).toEqual([...EARLIER, SPIKE])
      expect(logged()).toContain('This update stopped before the board of sf-spike')
      expect(logged()).toContain(COMMAND)

      logSpy.mockClear()
      await updateCommand({})
      expect(logged()).not.toContain('sf-spike')
      expect(await ghCalls()).toBe('')
    })

    it('says nothing of the board when it fails after the board had its turn', async () => {
      await project({ issueTypes: EARLIER })
      jest.mocked(getModuleSelections).mockRejectedValueOnce(new Error('later'))

      await expect(updateCommand({})).rejects.toThrow('later')

      expect(logged()).not.toContain('This update stopped before the board')
    })

    /** The question of a project whose scripts carry no version: No leaves them as they are. */
    const KEEP_SCRIPTS: [string, string] = ['nothing overwritten)?', 'n\r']
    // The command itself in a pseudo-terminal: Inquirer 8 answers Ctrl-C with a SIGINT to its own process, which no mocked prompt shows
    const inTerminal = (steps: Array<[string, string]>, ...options: string[]): string =>
      spawnSync('python3', [join(__dirname, '../../helpers/pty-session.py'), JSON.stringify(steps), process.execPath, join(__dirname, '../../../../bin/sf.js'), 'update', ...options], {
        cwd: projectDir,
        encoding: 'utf8',
        env: { ...process.env, HOME: projectDir }
      }).stdout

    it.each([
      ['Ctrl-C', '\u0003'],
      ['a signal from elsewhere', 'SIGINT']
    ])('says at %s what is left, the types and the modules asked for, and ends by the signal', async (_name, keys) => {
      await project({ issueTypes: EARLIER })

      const output = inTerminal([KEEP_SCRIPTS, ["in 'FakeOrg' now?", keys]], '--add-modules', 'sf-skill-context7')

      expect(output.split('This update stopped before the board of sf-spike')).toHaveLength(2)
      expect(output).toContain(COMMAND)
      expect(output).toContain('Not added: sf-skill-context7. Run the same sf update command again to add them.')
      expect(output).not.toContain('available to add')
      expect(output.trimEnd().split('\n').pop()).toBe('signal 2')
      expect(await creations()).toBe(0)
      expect((await readManifest()).workflow.issueTypes).toEqual([...EARLIER, SPIKE])
    })

    it('says nothing of the board when a later question is interrupted', async () => {
      await project({ issueTypes: EARLIER })

      const output = inTerminal([KEEP_SCRIPTS, ["in 'FakeOrg' now?", 'n\r'], ['Which modules would you like to add?', 'SIGINT']])

      expect(output).toContain('No issue type was created.')
      expect(output).not.toContain('This update stopped before the board')
      expect(output).not.toMatch(/^timeout/m)
    })
  })

  describe('a project whose scripts do not know spikes', () => {
    it.each([
      ['the workflow script', 0],
      ['the ticket rules', 1],
      ['the adapter', 2]
    ])('does not look at the board when %s is an edited one, and names the proposal to merge first', async (_name, index) => {
      const { path } = SPIKE_SCRIPTS[index]
      await project({ issueTypes: EARLIER })
      await writeFile(file(path), '#!/bin/bash\n# our own, from before spikes\n')
      await writeFile(file(`${path}.saasfoundry.new`), '#!/bin/bash\n')

      await updateCommand({})

      expect(logged()).toContain(`merge ${path}.saasfoundry.new into ${path}`)
      expect(logged().indexOf('First bring these up to date')).toBeLessThan(logged().indexOf(COMMAND))
      expect(logged()).toContain(COMMAND)
      expect(logged()).not.toContain('can be opened')
      expect(questions()).toEqual([])
      expect(await ghCalls()).toBe('')
    })

    it('says to run the update again when no proposal is there', async () => {
      const { path } = SPIKE_SCRIPTS[0]
      await project({ issueTypes: EARLIER })
      await writeFile(file(path), '#!/bin/bash\n')

      await updateCommand({ nonInteractive: true })

      expect(logged()).toContain(`${path}: run sf update again`)
      expect(logged()).not.toContain('a scripted update creates none')
    })

    it('says how to install them when the project has none', async () => {
      await project({ issueTypes: EARLIER })
      await rm(file('.claude'), { recursive: true })

      await updateCommand({})

      expect(logged()).toContain('sf update --add-modules harness installs them')
      expect(logged()).toContain('gh api --method POST orgs/FakeOrg/issue-types')
      expect(questions()).toEqual([])
      expect(await ghCalls()).toBe('')
    })
  })

  describe('the time GitHub may take', () => {
    const report = { type: 'sf-spike', addedToManifest: true, tool: 'github-projects', board: 'to-check', organisation: 'FakeOrg', command: COMMAND } as const

    it('is 30 seconds to read and two minutes to create', () => {
      expect(BOARD_LIMITS).toEqual({ readMs: 30_000, createMs: 120_000 })
    })

    it.each([
      ['read', { readMs: 300, createMs: 60_000 }, 'could not be read, so none was created', 0],
      ['creation', { readMs: 60_000, createMs: 2_000 }, 'Not every issue type was created', 1]
    ] as const)('bounds the %s, and says what to run', async (failure, limits, message, asked) => {
      await organisation(['sf-epic'], failure === 'read' ? 'slow-read' : 'slow-creation')
      await project({ issueTypes: [...EARLIER, SPIKE] })

      const started = Date.now()
      await ensureSpikeTypeOnBoard(report, { interactive: true, limits })
      expect(Date.now() - started).toBeLessThan(20_000)

      expect(logged()).toContain(message)
      expect(logged()).toContain(failure === 'read' ? 'No answer after 0.3 s.' : 'No answer after 2 s.')
      expect(logged()).toContain(COMMAND)
      expect(questions()).toHaveLength(asked)
      expect(await orgTypes()).toEqual(['sf-epic'])
    })
  })

  describe('the command of a project without the adapter', () => {
    const commandFor = (spike: object, projectUrl = ORG_BOARD): string | undefined => {
      const manifest = { structure: 'cli', projectName: 'acme', workflow: { tool: 'github-projects', projectUrl, issueTypes: [spike] } } as unknown as SaaSFoundryManifest
      return spikeTypeReport(manifest, manifest, manifestMigrations)?.command
    }

    it('creates the type as the manifest describes it, and the shell reads it back word for word', () => {
      const command = commandFor({ name: 'SF-Spike', description: "Our team's $(way)", color: 'PINK' })!
      const read = spawnSync('/bin/bash', ['-c', `gh() { printf '%s\\n' "$@"; }\n${command}`], { encoding: 'utf8' })
      expect(read.stdout.trim().split('\n')).toEqual(
        ['api', '--method', 'POST', 'orgs/FakeOrg/issue-types', '-f', 'name=SF-Spike', '-f', "description=Our team's $(way)", '-f', 'color=pink', '-F', 'is_enabled=true'] // prettier-ignore
      )
    })

    it('quotes an organisation the shell would read, and leaves out a colour GitHub does not have and a control character', () => {
      expect(commandFor({ name: 'sf-spike', color: 'TEAL', description: 'a\u001bb' }, 'https://github.com/orgs/a$(b)/projects/1')).toBe(
        "gh api --method POST 'orgs/a$(b)/issue-types' -f name=sf-spike -F is_enabled=true"
      )
    })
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

    it('gives a command that runs on any machine when the project has no adapter', async () => {
      await project({ issueTypes: EARLIER })
      await rm(file('.claude'), { recursive: true })
      expect((await dryRunReport()).spikeType?.command).toBe(
        "gh api --method POST orgs/FakeOrg/issue-types -f name=sf-spike -f 'description=An idea to explore, which ends on a decision (no PR, no branch)' -f color=yellow -F is_enabled=true"
      )
    })

    it('names the apps of a multirepo root, in the JSON plan and in words', async () => {
      await multirepoRoot()
      expect((await dryRunReport()).spikeType).toEqual({ type: 'sf-spike', addedToManifest: true, tool: 'github-projects', board: 'apps', apps: ['apps/acme-api', 'apps/acme-web'] })

      await updateCommand({ dryRun: true, nonInteractive: true })
      expect(logged()).toContain('cd apps/acme-api && sf update')
      expect(logged()).toContain('cd apps/acme-web && sf update')
      expect(await ghCalls()).toBe('')
    })

    it.each([
      ['a personal account', { issueTypes: EARLIER, projectUrl: 'https://github.com/users/someone/projects/3' }, 'no-organisation'],
      ['another tool', { issueTypes: EARLIER, tool: 'jira' }, 'other-tool'],
      ['an address in a case the adapter does not read', { issueTypes: EARLIER, projectUrl: 'https://GitHub.com/orgs/FakeOrg/projects/42' }, 'no-board'],
      ['another host', { issueTypes: EARLIER, projectUrl: 'https://github.example.com/orgs/FakeOrg/projects/42' }, 'unsupported-host'],
      ['a bare name in the list', { issueTypes: ['sf-spike'] }, 'unreadable-list'],
      ['no issue types', {}, undefined],
      ['no ticket tool', { issueTypes: EARLIER, tool: 'none' }, undefined]
    ])('says what applies with %s', async (_name, workflow, board) => {
      await project(workflow)
      expect((await dryRunReport()).spikeType?.board).toBe(board)
    })
  })

  // This update stops before the modules, and the migration will not run again: the board has its turn before it returns
  it('offers the type to an adopted project whose template refresh is not finished', async () => {
    await installScripts()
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

  /** The root of a multirepo project, with the harness in both apps, which are one release behind. */
  async function multirepoRoot(): Promise<void> {
    const workflow = { ...workflowConfigFromPreset('solo', 'github-projects').workflow!, projectUrl: ORG_BOARD, issueTypes: EARLIER }
    const agents: HarnessAgent[] = ['claude-code']
    const harness = { version: harnessInstallerMeta.currentVersion, managed: true, agents }
    await writeManifest({
      structure: 'multirepo',
      workflow,
      modules: { email: { provider: 'none', version: 1 }, s3Setup: 'manual', dbSetup: 'manual', includeAnalytics: false, advancedSkills: [], harness }
    })
    for (const app of ['api', 'web'] as const) {
      const path = `apps/acme-${app}`
      await mkdir(file(path), { recursive: true })
      const installed = await installHarness({ targetPath: file(path), projectName: `acme-${app}`, version: cliVersion, workflow, agents })
      const manifest = { ...projectMultirepoChildManifest(await readManifest(), app), manifestVersion: 4, fileHashes: installed?.fileHashes ?? {} }
      await writeFile(file(`${path}/.saasfoundry.json`), JSON.stringify(manifest, null, 2))
    }
  }

  it('sends the root of a multirepo project to its apps without asking, and the update of the app does the rest', async () => {
    await multirepoRoot()

    await updateCommand({})

    expect((await readManifest()).workflow.issueTypes).toEqual([...EARLIER, SPIKE])
    expect((await readManifest('apps/acme-api/.saasfoundry.json')).workflow.issueTypes).toEqual(EARLIER)
    expect(logged()).toContain('cd apps/acme-api && sf update')
    expect(logged()).toContain('cd apps/acme-web && sf update')
    expect(logged()).not.toContain('can be opened')
    expect(questions()).toEqual([])
    expect(await ghCalls()).toBe('')

    process.chdir(file('apps/acme-api'))
    await updateCommand({})

    expect((await readManifest('apps/acme-api/.saasfoundry.json')).workflow.issueTypes).toEqual([...EARLIER, SPIKE])
    expect(questions()).toHaveLength(1)
    const created = spawnSync('/bin/bash', [WORKFLOW_SCRIPT, 'create-ticket', 'spike', 'Offline mode'], { cwd: file('apps/acme-api'), encoding: 'utf8', env: process.env })
    expect(created.stderr).toBe('')
    expect(created.stdout).toContain("→ type 'sf-spike'")
  })

  it('updates a root with one app checked out, and names that app only', async () => {
    await multirepoRoot()
    await rm(file('apps/acme-web'), { recursive: true })

    await updateCommand({})

    expect(logged()).not.toContain('This update stopped')
    expect(logged()).toContain('cd apps/acme-api && sf update')
    expect(logged()).not.toContain('acme-web')
  })

  it('tells a multirepo root with no app checked out to update each app where it is', async () => {
    await multirepoRoot()
    await rm(file('apps'), { recursive: true })
    const manifest = await readManifest()
    const { board, apps } = spikeTypeReport(manifest, migration006.up(manifest), [migration006])!
    expect({ board, apps }).toEqual({ board: 'apps', apps: [] })
    logSpikeTypeReport({ type: 'sf-spike', addedToManifest: true, tool: 'github-projects', board, apps })
    expect(logged()).toContain('Run sf update in the checkout of each app')
  })

  // Each app of a multirepo project is a checkout of its own, with its own manifest: it gets the type from its own update
  it('brings the type to an app of a multirepo project from its own sf update', async () => {
    const projection = { kind: 'multirepo-child', rootProjectName: 'acme', app: 'api' } as const
    await installScripts()
    await organisation([...EARLIER, SPIKE].map(({ name }) => name))
    await writeManifest({ projectName: 'acme-api', workflow: { tool: 'github-projects', projectUrl: ORG_BOARD, issueTypes: EARLIER } as SaaSFoundryManifest['workflow'], projection })

    await updateCommand({})

    const manifest = await readManifest()
    expect(manifest.workflow.issueTypes).toEqual([...EARLIER, SPIKE])
    expect(manifest.projection).toEqual(projection)
    expect(questions()).toEqual([])
  })
})
