import { CODEX_SOURCE_CLAUDE_BRIDGE } from '../../../harness/agent-instructions'
import { mkdir, rm, writeFile, readFile } from 'fs/promises'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import shelljs from 'shelljs'

import { hashFileContent } from '../../../utils'

import { targetManifestVersion } from '../../../migrations/manifest/registry'
import { SaaSFoundryManifest } from '../../../types'
import { version as cliVersion } from '../../../../package.json'

jest.mock('../../../utils', () => ({
  ...jest.requireActual('../../../utils'),
  checkNodeVersion: jest.fn()
}))

jest.mock('../../../prompts/update.prompts', () => ({
  ...jest.requireActual('../../../prompts/update.prompts'),
  getModuleSelections: jest.fn(),
  getEmailModuleCredentials: jest.fn(),
  getStorageModuleConfig: jest.fn(),
  getSkillCredentials: jest.fn()
}))

jest.mock('../../../prompts/srs.prompts', () => ({
  promptSrsConfiguration: jest.fn().mockResolvedValue({
    srsEnable: true,
    srsBackend: 'notion',
    notionApiToken: 'secret_token',
    notionApiVersion: '2022-06-28',
    srsParentPageInput: 'https://notion.so/Parent-123'
  })
}))

jest.mock('../../../installers/email.installer', () => ({ ...jest.requireActual('../../../installers/email.installer'), installEmailModule: jest.fn() }))
jest.mock('../../../installers/storage.installer', () => ({ ...jest.requireActual('../../../installers/storage.installer'), installStorageModule: jest.fn() }))
jest.mock('../../../installers/analytics.installer', () => ({ ...jest.requireActual('../../../installers/analytics.installer'), installAnalyticsModule: jest.fn() }))
jest.mock('../../../installers/pwa.installer', () => ({ ...jest.requireActual('../../../installers/pwa.installer'), installPwaModule: jest.fn() }))
jest.mock('../../../installers/skills.installer', () => ({ ...jest.requireActual('../../../installers/skills.installer'), installSkills: jest.fn() }))
jest.mock('../../../installers/srs-skill.installer', () => ({ ...jest.requireActual('../../../installers/srs-skill.installer'), installSrsSkill: jest.fn() }))
jest.mock('../../../runners/srs.runner', () => ({
  bootstrapSrs: jest.fn().mockResolvedValue({
    rootPage: { id: 'root-id', url: 'https://notion/root', name: 'Root' }
  })
}))
jest.mock('../../../tools/notion/srs.adapter', () => ({ NotionSrsAdapter: jest.fn() }))
jest.mock('../../../renderers/technical-stack.renderer', () => ({ renderTechnicalStack: jest.fn() }))
jest.mock('../../../builders/api.builder', () => ({ createApiApp: jest.fn() }))
jest.mock('../../../builders/web.builder', () => ({ createWebApp: jest.fn() }))
jest.mock('../../../builders/monorepo.builder', () => ({ createMonorepoRoot: jest.fn() }))
jest.mock('../../../builders/dev-services.builder', () => ({
  ...jest.requireActual('../../../builders/dev-services.builder'),
  createDevServicesCompose: jest.fn(),
  ensureMailCatcherService: jest.fn()
}))

jest.mock('ora', () => () => ({
  start: () => ({ text: '', succeed: jest.fn(), fail: jest.fn(), stop: jest.fn() })
}))

import { DEPENDENCY_REFRESH_JOURNAL, DEPENDENCY_REFRESH_OUTCOME, updateCommand } from '../../../commands/update'
import { harnessInstallerMeta } from '../../../installers/harness.installer'
import { getModuleSelections, getEmailModuleCredentials, getStorageModuleConfig, getSkillCredentials } from '../../../prompts/update.prompts'
import { installEmailModule } from '../../../installers/email.installer'
import { installStorageModule } from '../../../installers/storage.installer'
import { installAnalyticsModule } from '../../../installers/analytics.installer'
import { installPwaModule } from '../../../installers/pwa.installer'
import { installSkills } from '../../../installers/skills.installer'
import { createDevServicesCompose, ensureMailCatcherService } from '../../../builders/dev-services.builder'

const mockedGetModuleSelections = getModuleSelections as jest.MockedFunction<typeof getModuleSelections>
const mockedGetEmailCreds = getEmailModuleCredentials as jest.MockedFunction<typeof getEmailModuleCredentials>
const mockedGetStorageConfig = getStorageModuleConfig as jest.MockedFunction<typeof getStorageModuleConfig>
const mockedGetSkillCreds = getSkillCredentials as jest.MockedFunction<typeof getSkillCredentials>
const mockedInstallEmail = installEmailModule as jest.MockedFunction<typeof installEmailModule>
const mockedInstallStorage = installStorageModule as jest.MockedFunction<typeof installStorageModule>
const mockedInstallAnalytics = installAnalyticsModule as jest.MockedFunction<typeof installAnalyticsModule>
const mockedInstallPwa = installPwaModule as jest.MockedFunction<typeof installPwaModule>
const mockedInstallSkills = installSkills as jest.MockedFunction<typeof installSkills>
const mockedCreateDevServices = createDevServicesCompose as jest.MockedFunction<typeof createDevServicesCompose>
const mockedEnsureMailCatcher = ensureMailCatcherService as jest.MockedFunction<typeof ensureMailCatcherService>

describe('updateCommand (integration)', () => {
  let tempDir: string
  let originalCwd: string
  let shellSpy: jest.SpyInstance
  let logSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance
  let exitSpy: jest.SpyInstance

  const buildBaseManifest = (overrides: Partial<SaaSFoundryManifest> = {}): SaaSFoundryManifest => ({
    version: cliVersion,
    generatedAt: '2026-01-01T00:00:00.000Z',
    structure: 'monorepo',
    projectName: 'integration-project',
    modules: {
      email: { provider: 'none', version: 1 },
      s3Setup: 'manual',
      dbSetup: 'docker',
      includeAnalytics: false,
      advancedSkills: []
    },
    ...overrides
  })

  beforeEach(async () => {
    tempDir = join(tmpdir(), `sf-int-update-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    originalCwd = process.cwd()
    await mkdir(join(tempDir, 'apps'), { recursive: true })
    process.chdir(tempDir)

    jest.clearAllMocks()

    shellSpy = jest.spyOn(shelljs, 'exec').mockImplementation((() => ({ code: 0, stdout: '10.0.0', stderr: '' })) as never)
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`)
    }) as never)
  })

  afterEach(async () => {
    shellSpy.mockRestore()
    logSpy.mockRestore()
    errorSpy.mockRestore()
    exitSpy.mockRestore()
    process.chdir(originalCwd)
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  })

  it.each([
    ['template-refresh', '/'],
    ['module-install', '/'],
    ['template-refresh', '\\'],
    ['module-install', '\\']
  ] as const)('preserves shared agent files and their original baselines during %s with %s hash separators', async (mode, separator) => {
    const hashKey = (path: string) => path.replaceAll('/', separator)
    mockedGetModuleSelections.mockResolvedValue(mode === 'module-install' ? ['analytics'] : [])
    const shared = '.agents/skills/sf-workflow/SKILL.md'
    const privateSkill = '.agents/skills/private/SKILL.md'
    await mkdir('.agents/skills/sf-workflow', { recursive: true })
    await mkdir('.agents/skills/private', { recursive: true })
    await writeFile(shared, 'customized shared workflow\n')
    await writeFile(privateSkill, 'private user procedure\n')
    await writeFile('AGENTS.md', 'customized agent entry point\n')
    await writeFile('GEMINI.md', 'customized Gemini entry point\n')
    await writeFile('CLAUDE.md', 'customized adopted Claude bridge\n')
    // An unchanged tracked shared file would otherwise be deleted because
    // generic scaffold regeneration does not produce shared-agent adapters.
    await writeFile('.agents/skills/sf-workflow/reference.md', 'shared reference\n')
    const sharedHashes = {
      [hashKey(shared)]: hashFileContent('original shared workflow\n'),
      'AGENTS.md': hashFileContent('original agent entry point\n'),
      'GEMINI.md': hashFileContent('original Gemini entry point\n'),
      'CLAUDE.md': hashFileContent(CODEX_SOURCE_CLAUDE_BRIDGE),
      [hashKey('.agents/skills/sf-workflow/reference.md')]: hashFileContent('shared reference\n')
    }
    const manifest = buildBaseManifest({ version: mode === 'template-refresh' ? '0.0.1' : cliVersion, manifestVersion: targetManifestVersion(), fileHashes: sharedHashes })
    manifest.modules = { ...manifest.modules, harness: { version: 1, agents: ['claude-code', 'codex', 'kimi', 'gemini-cli'] } }
    await writeFile('.saasfoundry.json', JSON.stringify(manifest))

    // Exercise native Windows hash keys on any host while keeping real files
    // and the complete update pipeline (including temporary regeneration).
    const utils = jest.requireMock<typeof import('../../../utils')>('../../../utils')
    const actualComputeHashes = utils.computeFileHashes
    const hashSpy = jest.spyOn(utils, 'computeFileHashes').mockImplementation(async (directory) => {
      const hashes = await actualComputeHashes(directory)
      return Object.fromEntries(Object.entries(hashes).map(([path, hash]) => [hashKey(path), hash]))
    })
    try {
      await updateCommand({ nonInteractive: true })

      const saved = JSON.parse(await readFile('.saasfoundry.json', 'utf8'))
      expect(saved.version).toBe(cliVersion)
      expect(saved.modules.harness).toEqual({ ...manifest.modules.harness, version: harnessInstallerMeta.currentVersion })
      expect(saved.fileHashes).toEqual(expect.objectContaining(sharedHashes))
      expect(saved.fileHashes[hashKey(privateSkill)]).toBeUndefined()
      expect(await readFile(shared, 'utf8')).toBe('customized shared workflow\n')
      expect(await readFile('AGENTS.md', 'utf8')).toBe('customized agent entry point\n')
      expect(await readFile('GEMINI.md', 'utf8')).toBe('customized Gemini entry point\n')
      expect(await readFile('CLAUDE.md', 'utf8')).toBe('customized adopted Claude bridge\n')
      expect(await readFile('.agents/skills/sf-workflow/reference.md', 'utf8')).toBe('shared reference\n')
      if (mode === 'module-install') expect(mockedInstallAnalytics).toHaveBeenCalledTimes(1)
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      hashSpy.mockRestore()
    }
  })

  describe('manifest loading', () => {
    it('exits with code 1 when .saasfoundry.json is missing', async () => {
      await expect(updateCommand()).rejects.toThrow('process.exit(1)')
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No .saasfoundry.json found'))
    })
  })

  // Regression guard for #290 — `sf update` is the migration vector that
  // back-fills the JSON Schema URL into manifests scaffolded before #286
  // shipped. The migration must persist on the early-return paths (most users
  // run `sf update` to see "up to date" and bail) and never clobber a
  // user-customized $schema (e.g. someone forking the schema for a private
  // CLI build).
  describe('$schema migration (#290)', () => {
    const SCHEMA_URL = 'https://raw.githubusercontent.com/DiamondForgeFr/SaasFoundryAI/master/schemas/saasfoundry-manifest.schema.json'

    it('stamps $schema on a legacy manifest even when the run hits the early-return', async () => {
      mockedGetModuleSelections.mockResolvedValue([])
      const manifest = buildBaseManifest()
      delete (manifest as Partial<SaaSFoundryManifest>).$schema
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      await updateCommand()

      const written = JSON.parse(await readFile('.saasfoundry.json', 'utf8')) as SaaSFoundryManifest
      expect(written.$schema).toBe(SCHEMA_URL)
    })

    it('writes $schema as the first field for shape parity with sf new', async () => {
      mockedGetModuleSelections.mockResolvedValue([])
      const manifest = buildBaseManifest()
      delete (manifest as Partial<SaaSFoundryManifest>).$schema
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      await updateCommand()

      const written = JSON.parse(await readFile('.saasfoundry.json', 'utf8'))
      expect(Object.keys(written)[0]).toBe('$schema')
    })

    it('preserves a user-customized $schema (idempotent)', async () => {
      mockedGetModuleSelections.mockResolvedValue([])
      const customUrl = 'https://internal.example.com/schemas/saasfoundry-manifest.schema.json'
      const manifest = buildBaseManifest({ $schema: customUrl })
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      await updateCommand()

      const written = JSON.parse(await readFile('.saasfoundry.json', 'utf8')) as SaaSFoundryManifest
      expect(written.$schema).toBe(customUrl)
    })

    it('does not mutate disk in --dry-run mode', async () => {
      const manifest = buildBaseManifest()
      delete (manifest as Partial<SaaSFoundryManifest>).$schema
      const original = JSON.stringify(manifest)
      await writeFile('.saasfoundry.json', original)

      await updateCommand({ dryRun: true, nonInteractive: true })

      expect(await readFile('.saasfoundry.json', 'utf8')).toBe(original)
    })

    it('stamps manifestVersion alongside $schema (migration framework)', async () => {
      mockedGetModuleSelections.mockResolvedValue([])
      const manifest = buildBaseManifest()
      delete (manifest as Partial<SaaSFoundryManifest>).$schema
      delete (manifest as Partial<SaaSFoundryManifest>).manifestVersion
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      await updateCommand()

      const written = JSON.parse(await readFile('.saasfoundry.json', 'utf8')) as SaaSFoundryManifest
      expect(written.manifestVersion).toBe(targetManifestVersion())
      expect(written.$schema).toBe(SCHEMA_URL)
    })
  })

  // #1415 — migration 005 declares where each kind of CI work runs, in a project that was at manifest version 4. It is the vector of the default:
  // it persists on the early-return path too, a dry run lists it and writes nothing, and a second run has nothing left to do.
  describe('the placement of the CI (#1415)', () => {
    const DEFAULT_CI = {
      resources: { github: {}, local: {} },
      policy: { mode: 'fixed' },
      placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' }
    }
    const logged = (): string => logSpy.mock.calls.map((call) => call.join(' ')).join('\n')
    const written = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile('.saasfoundry.json', 'utf8'))

    it('gives a project at manifest version 4 the default placement, even when the run hits the early return', async () => {
      mockedGetModuleSelections.mockResolvedValue([])
      await writeFile('.saasfoundry.json', JSON.stringify(buildBaseManifest({ manifestVersion: 4 })))

      await updateCommand()

      const manifest = await written()
      expect(manifest.manifestVersion).toBe(targetManifestVersion())
      expect(manifest.manifestVersion).toBe(5)
      expect(manifest.ci).toEqual(DEFAULT_CI)
      expect(logged()).toContain('declare-ci-placement')
    })

    it('keeps the overflow a project already declared, and the keys of the block in the order of the migration', async () => {
      mockedGetModuleSelections.mockResolvedValue([])
      const overflow = { to: 'github', when: 'loaded' } as const
      await writeFile('.saasfoundry.json', JSON.stringify(buildBaseManifest({ manifestVersion: 4, ci: { overflow } })))

      await updateCommand()

      const manifest = await written()
      expect(manifest.ci).toEqual({ ...DEFAULT_CI, overflow })
      expect(Object.keys(manifest.ci as object)).toEqual(['resources', 'policy', 'placement', 'overflow'])
    })

    it('leaves a placement the project already recorded as it is', async () => {
      mockedGetModuleSelections.mockResolvedValue([])
      const ci = { placement: { prReady: 'github' } }
      await writeFile('.saasfoundry.json', JSON.stringify(buildBaseManifest({ manifestVersion: 4, ci })))

      await updateCommand()

      expect((await written()).ci).toEqual(ci)
    })

    it('lists the step in a dry run and writes nothing', async () => {
      const original = JSON.stringify(buildBaseManifest({ manifestVersion: 4 }))
      await writeFile('.saasfoundry.json', original)

      await updateCommand({ dryRun: true, nonInteractive: true })

      expect(await readFile('.saasfoundry.json', 'utf8')).toBe(original)
      expect(logged()).toContain('004 → 005')
      expect(logged()).toContain('declare-ci-placement')
    })

    it('has nothing left to do on a second run', async () => {
      mockedGetModuleSelections.mockResolvedValue([])
      await writeFile('.saasfoundry.json', JSON.stringify(buildBaseManifest({ manifestVersion: 4 })))
      await updateCommand()
      const first = await readFile('.saasfoundry.json', 'utf8')
      logSpy.mockClear()

      await updateCommand()

      expect(await readFile('.saasfoundry.json', 'utf8')).toBe(first)
      expect(logged()).not.toContain('declare-ci-placement')
    })
  })

  describe('no modules available', () => {
    it('returns early when everything is already installed', async () => {
      const manifest = buildBaseManifest({
        modules: {
          email: { provider: 'mailersend', version: 1 },
          s3Setup: 'docker',
          dbSetup: 'docker',
          includeAnalytics: true,
          advancedSkills: ['context7', 'atlassian', 'notion', 'figma'],
          harness: { version: 1 },
          pwa: { version: 1 }
        },
        workflow: { tool: 'github-projects' },
        tools: { srs: { enabled: true, backend: 'notion' } }
      })
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      await updateCommand()

      expect(mockedGetModuleSelections).not.toHaveBeenCalled()
      expect(mockedInstallEmail).not.toHaveBeenCalled()
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('up to date'))
    })
  })

  describe('user selects no modules', () => {
    it('returns gracefully when prompt returns empty list', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue([])

      await updateCommand()

      expect(mockedGetModuleSelections).toHaveBeenCalled()
      expect(mockedInstallEmail).not.toHaveBeenCalled()
      expect(mockedInstallStorage).not.toHaveBeenCalled()
      expect(mockedInstallAnalytics).not.toHaveBeenCalled()
    })
  })

  describe('module installation', () => {
    it('installs email module with provided credentials', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['email'])
      mockedGetEmailCreds.mockResolvedValue({
        mailersendApiKey: 'test-api-key',
        mailersendSenderEmail: 'noreply@test.com',
        mailersendSenderName: 'TestApp'
      })

      await updateCommand()

      expect(mockedInstallEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          apiPath: 'apps/api',
          mailersendApiKey: 'test-api-key',
          mailersendSenderEmail: 'noreply@test.com',
          mailersendSenderName: 'TestApp'
        })
      )

      const saved = JSON.parse(await readFile('.saasfoundry.json', 'utf8'))
      // Born at the module's current version: it carries the dev mail catcher already (#976)
      expect(saved.modules.email).toEqual({ provider: 'mailersend', version: 2 })
      expect(await readFile('apps/api/.env', 'utf8')).toContain('MAILERSEND_API_KEY=test-api-key')
      expect(await readFile('apps/api/.env.test', 'utf8')).toContain('MAILERSEND_API_KEY=ms_test_fake_key_12345abcdef67890ghijklmnopqrstuvwxyz')
    })

    // #976 — the module brings its inbox: its port is chosen once, and the compose, the dev `.env`
    // and the manifest name the same one. The test .env never carries it.
    it('gives the email module its mail catcher: a port, a compose service, the dev switch and the manifest entry', async () => {
      const manifest = buildBaseManifest({ ports: { db: 5435, api: 3500, web: 5173, mail: 8077 } })
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['email'])
      mockedGetEmailCreds.mockResolvedValue({ mailersendApiKey: 'test-api-key', mailersendSenderEmail: 'noreply@test.com', mailersendSenderName: 'TestApp' })

      await updateCommand()

      expect(mockedInstallEmail).toHaveBeenCalledWith(expect.objectContaining({ mailCatcherPort: 8077 }))
      expect(mockedEnsureMailCatcher).toHaveBeenCalledWith({ apiPath: 'apps/api', projectName: 'integration-project', port: 8077 })
      expect(await readFile('apps/api/.env', 'utf8')).toContain('MAIL_CATCHER_URL=http://localhost:8077')
      expect(await readFile('apps/api/.env.test', 'utf8')).not.toContain('MAIL_CATCHER_URL')
      expect(JSON.parse(await readFile('.saasfoundry.json', 'utf8')).ports).toEqual({ db: 5435, api: 3500, web: 5173, mail: 8077 })
    })

    it('keeps a MAIL_CATCHER_URL the developer already set when the email module is added', async () => {
      await writeFile('.saasfoundry.json', JSON.stringify(buildBaseManifest({ ports: { db: 5435, api: 3500, web: 5173, mail: 8077 } })))
      await mkdir('apps/api', { recursive: true })
      await writeFile('apps/api/.env', 'MAIL_CATCHER_URL=http://mailhog:8025\n')
      mockedGetModuleSelections.mockResolvedValue(['email'])
      mockedGetEmailCreds.mockResolvedValue({ mailersendApiKey: 'test-api-key', mailersendSenderEmail: 'noreply@test.com', mailersendSenderName: 'TestApp' })

      await updateCommand()

      const env = await readFile('apps/api/.env', 'utf8')
      expect(env).toContain('MAIL_CATCHER_URL=http://mailhog:8025')
      expect(env).not.toContain('localhost:8077')
    })

    it('keeps the inbox in the compose when the storage module regenerates it', async () => {
      const manifest = buildBaseManifest({ ports: { db: 5435, api: 3500, web: 5173, mail: 8077 } })
      manifest.modules!.email = { provider: 'mailersend', version: 2 }
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))
      mockedGetModuleSelections.mockResolvedValue(['storage'])
      mockedGetStorageConfig.mockResolvedValue({ s3Setup: 'docker' })

      await updateCommand()

      expect(mockedCreateDevServices).toHaveBeenCalledWith(expect.objectContaining({ s3Setup: 'docker', mailCatcher: { port: 8077 } }))
    })

    it('adds no inbox to the compose of a project without the email module', async () => {
      await writeFile('.saasfoundry.json', JSON.stringify(buildBaseManifest()))
      mockedGetModuleSelections.mockResolvedValue(['storage'])
      mockedGetStorageConfig.mockResolvedValue({ s3Setup: 'docker' })

      await updateCommand()

      expect(mockedCreateDevServices.mock.calls[0][0].mailCatcher).toBeUndefined()
      expect(mockedEnsureMailCatcher).not.toHaveBeenCalled()
    })

    it('skips email module when user cancels credentials', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['email'])
      mockedGetEmailCreds.mockResolvedValue(null)

      await updateCommand()

      expect(mockedInstallEmail).not.toHaveBeenCalled()
    })

    it('installs storage module (docker) and adds dev services', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['storage'])
      mockedGetStorageConfig.mockResolvedValue({ s3Setup: 'docker' })

      await updateCommand()

      expect(mockedInstallStorage).toHaveBeenCalledWith(expect.objectContaining({ s3Setup: 'docker', isMonorepo: true, skipNpmInstall: true }))
      expect(mockedCreateDevServices).toHaveBeenCalledWith(expect.objectContaining({ s3Setup: 'docker' }))

      const saved = JSON.parse(await readFile('.saasfoundry.json', 'utf8'))
      expect(saved.modules.s3Setup).toBe('docker')
      expect(await readFile('apps/api/.env', 'utf8')).toContain('S3_ENDPOINT=http://localhost:9000')
      expect(await readFile('apps/web/.env', 'utf8')).toContain('VITE_STORAGE_ENABLED=true')
    })

    it('installs storage module (credentials) without dev services', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['storage'])
      mockedGetStorageConfig.mockResolvedValue({
        s3Setup: 'credentials',
        s3Credentials: {
          endpoint: 'https://s3.example.com',
          accessKey: 'ak',
          secretKey: 'sk',
          bucket: 'bucket',
          region: 'eu-west-1'
        }
      })

      await updateCommand()

      expect(mockedInstallStorage).toHaveBeenCalledWith(expect.objectContaining({ s3Setup: 'credentials' }))
      expect(mockedCreateDevServices).not.toHaveBeenCalled()

      const saved = JSON.parse(await readFile('.saasfoundry.json', 'utf8'))
      expect(saved.modules.s3Setup).toBe('credentials')
    })

    it('installs analytics module and updates manifest', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['analytics'])

      await updateCommand()

      expect(mockedInstallAnalytics).toHaveBeenCalledWith({ webPath: 'apps/web' })

      const saved = JSON.parse(await readFile('.saasfoundry.json', 'utf8'))
      expect(saved.modules.includeAnalytics).toBe(true)
      expect(await readFile('apps/web/.env', 'utf8')).toContain('VITE_ANALYTICS_URL=')
    })

    it('installs PWA support in a monorepo and updates the manifest', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['pwa'])

      await updateCommand()

      expect(mockedInstallPwa).toHaveBeenCalledWith({ webPath: 'apps/web', projectName: 'integration-project' })
      const npmInstallCalls = shellSpy.mock.calls.filter((call) => String(call[0]).includes('npm install'))
      expect(npmInstallCalls).toHaveLength(1)

      const saved = JSON.parse(await readFile('.saasfoundry.json', 'utf8'))
      expect(saved.modules.pwa).toEqual({ version: 1 })
    })

    it('installs PWA dependencies in the web app of a multirepo project', async () => {
      const manifest = buildBaseManifest({ structure: 'multirepo', projectName: 'multi-proj' })
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['pwa'])

      await updateCommand()

      expect(mockedInstallPwa).toHaveBeenCalledWith({ webPath: 'apps/multi-proj-web', projectName: 'multi-proj' })
      const npmInstallCalls = shellSpy.mock.calls.filter((call) => String(call[0]).includes('npm install'))
      expect(npmInstallCalls).toHaveLength(1)
      expect(String(npmInstallCalls[0][0])).toContain('npm install')
      expect(npmInstallCalls[0][1]).toMatchObject({ cwd: 'apps/multi-proj-web' })
    })

    it('installs a single skill and merges with existing skills in the manifest', async () => {
      const manifest = buildBaseManifest({
        modules: {
          email: { provider: 'none', version: 1 },
          s3Setup: 'manual',
          dbSetup: 'docker',
          includeAnalytics: false,
          advancedSkills: ['context7']
        }
      })
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['sf-skill-notion'])
      mockedGetSkillCreds.mockResolvedValue({ notionApiToken: 'notion-token' })

      await updateCommand()

      expect(mockedInstallSkills).toHaveBeenCalledWith(
        expect.objectContaining({
          advancedSkills: ['context7', 'notion'],
          notionApiToken: 'notion-token'
        })
      )

      const saved = JSON.parse(await readFile('.saasfoundry.json', 'utf8'))
      expect(saved.modules.advancedSkills).toEqual(['context7', 'notion'])
    })

    it('installs multiple modules at once (email + analytics + skill)', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['email', 'analytics', 'sf-skill-context7'])
      mockedGetEmailCreds.mockResolvedValue({
        mailersendApiKey: 'k',
        mailersendSenderEmail: 'a@b.c',
        mailersendSenderName: 'X'
      })
      mockedGetSkillCreds.mockResolvedValue({})

      await updateCommand()

      expect(mockedInstallEmail).toHaveBeenCalled()
      expect(mockedInstallAnalytics).toHaveBeenCalled()
      expect(mockedInstallSkills).toHaveBeenCalledWith(expect.objectContaining({ advancedSkills: ['context7'] }))
    })

    it('resolves app paths correctly for multirepo projects', async () => {
      const manifest = buildBaseManifest({ structure: 'multirepo', projectName: 'multi-proj' })
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['analytics'])

      await updateCommand()

      expect(mockedInstallAnalytics).toHaveBeenCalledWith({ webPath: 'apps/multi-proj-web' })
    })

    it('runs npm install once when new dependencies are added', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['email'])
      mockedGetEmailCreds.mockResolvedValue({
        mailersendApiKey: 'k',
        mailersendSenderEmail: 'a@b.c',
        mailersendSenderName: 'X'
      })

      await updateCommand()

      const npmInstallCalls = shellSpy.mock.calls.filter((c) => String(c[0]).includes('npm install'))
      expect(npmInstallCalls).toHaveLength(1)
    })

    it('rebuilds an existing unmanaged lock against a clean dependency tree', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))
      await writeFile('package-lock.json', 'old-lock\n')
      await mkdir('node_modules')
      await writeFile('node_modules/old-tree', 'old\n')
      mockedGetModuleSelections.mockResolvedValue(['email'])
      mockedGetEmailCreds.mockResolvedValue({
        mailersendApiKey: 'k',
        mailersendSenderEmail: 'a@b.c',
        mailersendSenderName: 'X'
      })
      shellSpy.mockImplementation(((command: string) => {
        if (command.includes('--package-lock-only')) writeFileSync('package-lock.json', 'new-lock\n')
        if (command.includes('npm ci')) {
          mkdirSync('node_modules', { recursive: true })
          writeFileSync('node_modules/new-tree', 'new\n')
        }
        return { code: 0, stdout: '', stderr: '' }
      }) as never)

      await updateCommand()

      const npmCalls = shellSpy.mock.calls.map((call) => String(call[0])).filter((command) => command.includes('npm install') || command.includes('npm ci'))
      expect(npmCalls).toHaveLength(2)
      expect(npmCalls[0]).toContain('--package-lock-only --ignore-scripts')
      expect(npmCalls[1]).toContain('npm ci')
      expect(await readFile('package-lock.json', 'utf8')).toBe('new-lock\n')
      expect(await readFile('node_modules/new-tree', 'utf8')).toBe('new\n')
      await expect(readFile('node_modules/old-tree', 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('restores a durable dependency backup left by an interrupted update before continuing', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))
      await writeFile('package-lock.json', 'partial-new-lock\n')
      await mkdir('node_modules')
      await writeFile('node_modules/partial-tree', 'partial\n')
      const backupName = '.saasfoundry-dependency-refresh-interrupted'
      await mkdir(join(backupName, 'node_modules'), { recursive: true })
      await writeFile(join(backupName, 'package-lock.json'), 'original-lock\n')
      await writeFile(join(backupName, 'node_modules', 'original-tree'), 'original\n')
      await writeFile(DEPENDENCY_REFRESH_JOURNAL, `${JSON.stringify({ version: 1, packageRoot: '.', backupRoot: backupName, hadModules: true })}\n`)
      mockedGetModuleSelections.mockResolvedValue([])

      await updateCommand({ nonInteractive: true })

      expect(await readFile('package-lock.json', 'utf8')).toBe('original-lock\n')
      expect(await readFile('node_modules/original-tree', 'utf8')).toBe('original\n')
      await expect(readFile('node_modules/partial-tree', 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(readFile(DEPENDENCY_REFRESH_JOURNAL, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(readFile(DEPENDENCY_REFRESH_OUTCOME, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('rolls back lock and dependency tree when npm ci fails after lock regeneration', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))
      await writeFile('package-lock.json', 'original-lock\n')
      await mkdir('node_modules')
      await writeFile('node_modules/original-tree', 'original\n')
      mockedGetModuleSelections.mockResolvedValue(['email'])
      mockedGetEmailCreds.mockResolvedValue({
        mailersendApiKey: 'k',
        mailersendSenderEmail: 'a@b.c',
        mailersendSenderName: 'X'
      })
      shellSpy.mockImplementation(((command: string) => {
        if (command.includes('--package-lock-only')) writeFileSync('package-lock.json', 'partial-new-lock\n')
        if (command.includes('npm ci')) {
          mkdirSync('node_modules', { recursive: true })
          writeFileSync('node_modules/partial-tree', 'partial\n')
          return { code: 1, stdout: '', stderr: 'simulated install failure' }
        }
        return { code: 0, stdout: '', stderr: '' }
      }) as never)

      await expect(updateCommand()).rejects.toThrow('process.exit(1)')

      expect(await readFile('package-lock.json', 'utf8')).toBe('original-lock\n')
      expect(await readFile('node_modules/original-tree', 'utf8')).toBe('original\n')
      await expect(readFile('node_modules/partial-tree', 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(readFile(DEPENDENCY_REFRESH_JOURNAL, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(readFile(DEPENDENCY_REFRESH_OUTCOME, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('skips npm install when only analytics is selected', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['analytics'])

      await updateCommand()

      const npmInstallCalls = shellSpy.mock.calls.filter((c) => String(c[0]).includes('npm install'))
      expect(npmInstallCalls).toHaveLength(0)
    })

    it('exits with code 1 when installer throws', async () => {
      const manifest = buildBaseManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue(['analytics'])
      mockedInstallAnalytics.mockRejectedValueOnce(new Error('install blew up'))

      await expect(updateCommand()).rejects.toThrow('process.exit(1)')
      expect(errorSpy).toHaveBeenCalled()
    })
  })

  describe('version mismatch branch', () => {
    it('warns and skips template update when fileHashes is missing', async () => {
      const manifest = buildBaseManifest({ version: '1.0.0-alpha' })
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue([])

      await updateCommand()

      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('before hash tracking'))
    })

    it('reports no template changes when target hashes match manifest', async () => {
      const manifest = buildBaseManifest({
        version: '1.0.0-alpha',
        fileHashes: { 'some/file.ts': 'deadbeef' }
      })
      await writeFile('.saasfoundry.json', JSON.stringify(manifest))

      mockedGetModuleSelections.mockResolvedValue([])

      await updateCommand()

      const infoMsgs = logSpy.mock.calls.map((c) => String(c[0])).join('\n')
      expect(infoMsgs).toMatch(/Version change detected/i)
    })
  })

  describe('cli-structure manifest (dogfooding)', () => {
    const buildCliManifest = (): SaaSFoundryManifest => ({
      version: cliVersion,
      generatedAt: '2026-01-01T00:00:00.000Z',
      structure: 'cli',
      projectName: 'saasfoundryai-cli'
    })

    it('enables SRS without writing fileHashes when manifest has no modules block', async () => {
      const manifest = buildCliManifest()
      await writeFile('.saasfoundry.json', JSON.stringify(manifest, null, 2))

      mockedGetModuleSelections.mockResolvedValue(['srs'])

      await updateCommand()

      const saved = JSON.parse(await readFile('.saasfoundry.json', 'utf8'))
      expect(saved.tools?.srs?.enabled).toBe(true)
      expect(saved.tools?.srs?.backend).toBe('notion')
      expect(saved.modules).toBeUndefined()
      expect(saved.fileHashes).toBeUndefined()
    })
  })
})
