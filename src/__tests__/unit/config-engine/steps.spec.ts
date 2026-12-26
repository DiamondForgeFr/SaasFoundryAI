import { computeDerivations } from '../../../config-engine/derivations'
import { assertStepRegistry, configSteps } from '../../../config-engine/registry'
import { emailCredentialsStep } from '../../../config-engine/steps/email-credentials.step'
import { projectStep } from '../../../config-engine/steps/project.step'
import { skillsStep } from '../../../config-engine/steps/skills.step'
import { srsStep } from '../../../config-engine/steps/srs.step'
import { storageStep } from '../../../config-engine/steps/storage.step'
import { workflowStep } from '../../../config-engine/steps/workflow.step'
import { ConfigState, FieldDefinition, StepContext } from '../../../config-engine/types'

jest.mock('../../../prompts/workflow.prompts', () => ({
  ...jest.requireActual('../../../prompts/workflow.prompts'),
  promptWorkflowConfiguration: jest.fn().mockResolvedValue({ workflow: { tool: 'github-projects' }, aiRules: {} }),
  setupGitHubProjectWithAutoCreation: jest.fn()
}))
jest.mock('../../../prompts/skills.prompts', () => ({
  promptAdvancedSkills: jest.fn().mockResolvedValue(['context7']),
  collectAdvancedSkillsCredentials: jest.fn().mockResolvedValue({ context7ApiKey: undefined })
}))
jest.mock('../../../prompts/srs.prompts', () => ({
  promptSrsConfiguration: jest.fn().mockResolvedValue({ srsEnable: false }),
  promptSrsIngestion: jest.fn()
}))
jest.mock('../../../utils/git-info', () => ({ getRemoteUrl: jest.fn() }))
jest.mock('../../../utils', () => ({ ...jest.requireActual('../../../utils'), readManifest: jest.fn() }))

import { promptWorkflowConfiguration, setupGitHubProjectWithAutoCreation } from '../../../prompts/workflow.prompts'
import { collectAdvancedSkillsCredentials, promptAdvancedSkills } from '../../../prompts/skills.prompts'
import { promptSrsConfiguration, promptSrsIngestion } from '../../../prompts/srs.prompts'
import { getRemoteUrl } from '../../../utils/git-info'
import { readManifest } from '../../../utils'

const stepContext = (overrides: Partial<StepContext> = {}): StepContext => ({
  state: {},
  prefill: {},
  nonInteractive: false,
  derived: {},
  render: jest.fn(async () => ({})),
  ...overrides
})

describe('configSteps registry', () => {
  it('passes the structural assertions', () => {
    expect(() => assertStepRegistry(configSteps)).not.toThrow()
  })

  it('keeps the batch order of sf new (profile first; tools-first ahead of workflow/skills/srs)', () => {
    expect(configSteps.map((s) => s.id)).toEqual([
      'profile',
      'agents',
      'project',
      'harness-project',
      'email-credentials',
      'storage',
      'analytics',
      'pwa',
      'tools',
      'workflow',
      'language',
      'skills',
      'srs'
    ])
  })

  it('declares effects on every step wrapping an external side effect', () => {
    expect(emailCredentialsStep.effects?.length).toBeGreaterThan(0)
    expect(workflowStep.effects?.length).toBeGreaterThan(0)
    expect(skillsStep.effects?.length).toBeGreaterThan(0)
  })
})

describe('projectStep', () => {
  it('asks the project name first with kebab-case validation', () => {
    const first = (projectStep.fields as FieldDefinition[])[0]
    expect(first.name).toBe('projectName')
    expect(first.validate?.('UpperCase')).toMatch(/lowercase/)
    expect(first.validate?.('acme-app')).toBe(true)
  })

  it('gates repo URL questions on structure + existing repo', () => {
    const monorepoUrl = projectStep.fields?.find((f) => f.name === 'monorepoUrl')
    expect(monorepoUrl?.when?.({ isMonorepo: true, setupRepo: 'existing' })).toBe(true)
    expect(monorepoUrl?.when?.({ isMonorepo: true, setupRepo: 'local' })).toBe(false)
    expect(monorepoUrl?.when?.({ isMonorepo: false, setupRepo: 'existing' })).toBe(false)
  })

  it('asks db credentials only for the relevant setups', () => {
    const host = projectStep.fields?.find((f) => f.name === 'dbCredentials.host')
    expect(host?.when?.({ dbSetup: 'credentials' })).toBe(true)
    expect(host?.when?.({ dbSetup: 'docker' })).toBe(false)

    const user = projectStep.fields?.find((f) => f.name === 'dbCredentials.user')
    expect(user?.when?.({ dbSetup: 'docker' })).toBe(true)
    expect(user?.when?.({ dbSetup: 'manual' })).toBe(false)
  })
})

describe('emailCredentialsStep', () => {
  it('applies only when MailerSend was selected', () => {
    const ctx = { prefill: {}, nonInteractive: false, derived: {} }
    expect(emailCredentialsStep.appliesTo?.({ emailService: 'mailersend' }, ctx)).toBe(true)
    expect(emailCredentialsStep.appliesTo?.({ emailService: 'none' }, ctx)).toBe(false)
  })

  it('renders the three credential fields directly when all credentials are prefilled', async () => {
    const render = jest.fn<Promise<ConfigState>, [FieldDefinition[]]>(async () => ({ mailersendApiKey: 'k' }))
    const ctx = stepContext({
      state: { projectName: 'acme', emailService: 'mailersend' },
      prefill: { mailersendApiKey: 'k', mailersendSenderEmail: 'e@acme.com', mailersendSenderName: 'Acme' },
      render
    })

    await emailCredentialsStep.collect?.(ctx)

    expect(render).toHaveBeenCalledTimes(1)
    const fields = render.mock.calls[0][0]
    expect(fields.map((f) => f.name)).toEqual(['mailersendApiKey', 'mailersendSenderEmail', 'mailersendSenderName'])
  })

  it('derives sender defaults from the project name', async () => {
    const render = jest.fn<Promise<ConfigState>, [FieldDefinition[]]>(async () => ({}))
    const ctx = stepContext({
      state: { projectName: 'acme', emailService: 'mailersend' },
      prefill: { mailersendApiKey: 'k', mailersendSenderEmail: 'e@acme.com', mailersendSenderName: 'Acme' },
      render
    })

    await emailCredentialsStep.collect?.(ctx)

    const fields = render.mock.calls[0][0]
    expect(fields.find((f) => f.name === 'mailersendSenderEmail')?.default).toBe('noreply@acme.com')
    expect(fields.find((f) => f.name === 'mailersendSenderName')?.default).toBe('Acme')
  })
})

describe('storageStep', () => {
  it('derives the bucket default from the accumulated project name', () => {
    const bucket = storageStep.fields?.find((f) => f.name === 's3Credentials.bucket')
    expect((bucket?.default as (c: ConfigState) => string)({ projectName: 'acme' })).toBe('acme-uploads')
  })

  it('asks endpoint/keys/region only for existing servers', () => {
    const endpoint = storageStep.fields?.find((f) => f.name === 's3Credentials.endpoint')
    expect(endpoint?.when?.({ s3Setup: 'credentials' })).toBe(true)
    expect(endpoint?.when?.({ s3Setup: 'docker' })).toBe(false)

    const bucket = storageStep.fields?.find((f) => f.name === 's3Credentials.bucket')
    expect(bucket?.when?.({ s3Setup: 'docker' })).toBe(true)
  })
})

describe('workflowStep', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(getRemoteUrl as jest.Mock).mockReturnValue(undefined)
    ;(readManifest as jest.Mock).mockResolvedValue(null)
  })

  it('non-interactive: returns the prefilled workflow as-is', async () => {
    const workflow = { tool: 'github-projects' as const }
    const result = await workflowStep.collect?.(stepContext({ nonInteractive: true, prefill: { workflow } }))

    expect(result).toEqual({ workflow, aiRules: undefined })
    expect(promptWorkflowConfiguration).not.toHaveBeenCalled()
  })

  // #896 — the interactive session still asked "Do you want to configure an AI workflow tool now?"
  it.each([false, true])('skips without a question when the workflow is disabled (nonInteractive: %p)', async (nonInteractive) => {
    const render = jest.fn(async () => ({ configureWorkflow: true }) as unknown as ConfigState)
    const result = await workflowStep.collect?.(stepContext({ nonInteractive, render, prefill: { workflowDisabled: true } }))

    expect(result).toEqual({})
    expect(render).not.toHaveBeenCalled()
    expect(promptWorkflowConfiguration).not.toHaveBeenCalled()
  })

  it('non-interactive: skips silently without a prefilled workflow', async () => {
    const result = await workflowStep.collect?.(stepContext({ nonInteractive: true }))

    expect(result).toEqual({})
    expect(promptWorkflowConfiguration).not.toHaveBeenCalled()
  })

  it('non-interactive: materializes an explicit preset with the selected tracker', async () => {
    const result = await workflowStep.collect?.(
      stepContext({
        nonInteractive: true,
        prefill: { workflowPreset: 'solo' },
        derived: { selectedTracker: 'jira' }
      })
    )

    expect(result?.workflow).toMatchObject({
      tool: 'jira',
      template: 'SaaSFoundry Solo',
      workingBranch: 'develop',
      prTargetBranch: 'develop'
    })
    expect(result?.workflow?.statuses?.map((status) => status.name)).toEqual(['Backlog', 'In Progress', 'AI Testing', 'In Review', 'Done'])
    // Jira needs them: they are what its issue types are mapped to (#1577)
    expect(result?.workflow?.issueTypes).toHaveLength(5)
    expect(result?.workflow).not.toHaveProperty('projectUrl')
    expect(result?.aiRules).toMatchObject({ alwaysCreateBranchFromWorking: true, requireHumanCheckOnPushedBranch: true })
    expect(promptWorkflowConfiguration).not.toHaveBeenCalled()
  })

  it('non-interactive: writes the branches passed as flags, the PR target following the working branch', async () => {
    const onMain = await workflowStep.collect?.(stepContext({ nonInteractive: true, prefill: { workflowPreset: 'solo', workflowBranches: { workingBranch: 'main' } } }))
    expect(onMain?.workflow).toMatchObject({ workingBranch: 'main', prTargetBranch: 'main' })

    const split = await workflowStep.collect?.(stepContext({ nonInteractive: true, prefill: { workflowPreset: 'solo', workflowBranches: { prTargetBranch: 'main' } } }))
    expect(split?.workflow).toMatchObject({ workingBranch: 'develop', prTargetBranch: 'main' })
  })

  describe('non-interactive board (#821)', () => {
    it('writes --project-url after checking it is a GitHub Projects URL', async () => {
      const result = await workflowStep.collect?.(stepContext({ nonInteractive: true, prefill: { workflowPreset: 'solo', workflowBoard: { projectUrl: 'https://github.com/orgs/acme/projects/3' } } }))
      expect(result?.workflow?.projectUrl).toBe('https://github.com/orgs/acme/projects/3')

      await expect(
        workflowStep.collect?.(stepContext({ nonInteractive: true, prefill: { workflowPreset: 'solo', workflowBoard: { projectUrl: 'https://github.com/acme/notulia' } } }))
      ).rejects.toThrow('is not a GitHub Projects URL')
    })

    it('creates the board without prompts, owned by the harness repository remote', async () => {
      ;(getRemoteUrl as jest.Mock).mockReturnValue('git@github.com:acme/notulia.git')
      ;(setupGitHubProjectWithAutoCreation as jest.Mock).mockResolvedValue('https://github.com/users/acme/projects/7')

      const result = await workflowStep.collect?.(
        stepContext({ nonInteractive: true, state: { profile: 'harness', projectName: 'notulia' }, prefill: { workflowPreset: 'solo', workflowBoard: { create: true } } })
      )

      expect(setupGitHubProjectWithAutoCreation).toHaveBeenCalledWith('notulia', expect.any(Array), 'git@github.com:acme/notulia.git', { interactive: false })
      expect(result?.workflow?.projectUrl).toBe('https://github.com/users/acme/projects/7')
    })

    it('does not take the owner from the cwd remote for a generated stack, and stops when creation fails', async () => {
      ;(getRemoteUrl as jest.Mock).mockReturnValue('git@github.com:someone-else/parent.git')
      ;(setupGitHubProjectWithAutoCreation as jest.Mock).mockResolvedValue(null)

      await expect(
        workflowStep.collect?.(stepContext({ nonInteractive: true, state: { profile: 'full', projectName: 'acme' }, prefill: { workflowPreset: 'solo', workflowBoard: { create: true } } }))
      ).rejects.toThrow('--create-board: the GitHub Projects board was not created')
      expect(setupGitHubProjectWithAutoCreation).toHaveBeenCalledWith('acme', expect.any(Array), undefined, { interactive: false })
    })
  })

  it('non-interactive: defaults an explicit preset to GitHub Projects', async () => {
    const result = await workflowStep.collect?.(stepContext({ nonInteractive: true, prefill: { workflowPreset: 'saasfoundry' } }))

    expect(result?.workflow).toMatchObject({ tool: 'github-projects', template: 'SaaSFoundry AI Workflow' })
    expect(result?.workflow?.statuses).toHaveLength(7)
    expect(result?.workflow?.issueTypes).toHaveLength(5)
  })

  it('interactive: delegates to promptWorkflowConfiguration with the repo URL from state', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const render = jest.fn(async () => ({ configureWorkflow: true }) as unknown as ConfigState)

    const result = await workflowStep.collect?.(stepContext({ state: { projectName: 'acme', backendRepoUrl: 'https://git/acme' }, render }))

    expect(promptWorkflowConfiguration).toHaveBeenCalledWith('acme', 'https://git/acme', undefined, undefined, undefined, undefined)
    expect(result).toMatchObject({ workflow: { tool: 'github-projects' } })
    logSpy.mockRestore()
  })

  it('interactive: falls back to the detected git remote when state carries no repo URL (#463 finding 3, harness profile)', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    ;(getRemoteUrl as jest.Mock).mockReturnValue('https://github.com/acme/notulia.git')
    const render = jest.fn(async () => ({ configureWorkflow: true }) as unknown as ConfigState)

    await workflowStep.collect?.(stepContext({ state: { projectName: 'notulia' }, render }))

    expect(promptWorkflowConfiguration).toHaveBeenCalledWith('notulia', 'https://github.com/acme/notulia.git', undefined, undefined, undefined, undefined)
    logSpy.mockRestore()
  })

  it('interactive: prefers an explicit state repo URL over the git-remote fallback', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    ;(getRemoteUrl as jest.Mock).mockReturnValue('https://github.com/acme/from-remote.git')
    const render = jest.fn(async () => ({ configureWorkflow: true }) as unknown as ConfigState)

    await workflowStep.collect?.(stepContext({ state: { projectName: 'acme', backendRepoUrl: 'https://github.com/acme/explicit.git' }, render }))

    expect(promptWorkflowConfiguration).toHaveBeenCalledWith('acme', 'https://github.com/acme/explicit.git', undefined, undefined, undefined, undefined)
    logSpy.mockRestore()
  })

  it('interactive: threads the tracker chosen in the tools-first step (no re-ask)', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const render = jest.fn(async () => ({ configureWorkflow: true }) as unknown as ConfigState)
    const derived = computeDerivations({ toolSelections: { tracker: { name: 'jira' } } })

    await workflowStep.collect?.(stepContext({ state: { projectName: 'acme' }, derived, render }))

    expect(promptWorkflowConfiguration).toHaveBeenCalledWith('acme', undefined, undefined, 'jira', undefined, undefined)
    logSpy.mockRestore()
  })

  it('interactive: threads the branches passed as flags so they are not asked again (#822)', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const render = jest.fn(async () => ({ configureWorkflow: true }) as unknown as ConfigState)

    await workflowStep.collect?.(stepContext({ state: { projectName: 'acme' }, prefill: { workflowBranches: { workingBranch: 'main' } }, render }))

    expect(promptWorkflowConfiguration).toHaveBeenCalledWith('acme', undefined, undefined, undefined, undefined, { workingBranch: 'main' })
    logSpy.mockRestore()
  })

  it('interactive: threads an existing board URL from a prior manifest so a re-run can reuse it (#463 finding 5)', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    ;(readManifest as jest.Mock).mockResolvedValue({ workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/acme/projects/7' } })
    const render = jest.fn(async () => ({ configureWorkflow: true }) as unknown as ConfigState)

    await workflowStep.collect?.(stepContext({ state: { projectName: 'acme' }, render }))

    expect(promptWorkflowConfiguration).toHaveBeenCalledWith('acme', undefined, undefined, undefined, 'https://github.com/orgs/acme/projects/7', undefined)
    logSpy.mockRestore()
  })

  // #1577: the site of a Jira project is not offered as a board to reuse, whatever tool is chosen next, and no flag brings one in
  describe('the site of a Jira project', () => {
    const JIRA_URL = 'https://your-domain.atlassian.net/browse/PROJ'
    const render = jest.fn(async () => ({ configureWorkflow: true }) as unknown as ConfigState)
    const toJira = () => computeDerivations({ toolSelections: { tracker: { name: 'jira' } } })
    let logSpy: jest.SpyInstance
    beforeEach(() => {
      logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    })
    afterEach(() => logSpy.mockRestore())

    it('is not read from a prior manifest', async () => {
      ;(readManifest as jest.Mock).mockResolvedValue({ workflow: { tool: 'jira', projectUrl: JIRA_URL } })
      await workflowStep.collect?.(stepContext({ state: { projectName: 'acme' }, render }))
      expect(promptWorkflowConfiguration).toHaveBeenCalledWith('acme', undefined, undefined, undefined, undefined, undefined)
    })

    it.each([true, false])('is refused as --project-url, and not repeated (non-interactive: %s)', async (nonInteractive) => {
      const collected = workflowStep.collect?.(stepContext({ nonInteractive, render, derived: toJira(), prefill: { workflowPreset: 'solo', workflowBoard: { projectUrl: JIRA_URL } } }))
      const message = await Promise.resolve(collected).then(
        () => 'accepted',
        (error: Error) => error.message
      )
      expect(message).toContain('a Jira project is not attached by its URL')
      expect(message).not.toContain('your-domain')
      expect(promptWorkflowConfiguration).not.toHaveBeenCalled()
    })

    it('is not asked for by the refusal of --create-board', async () => {
      const collected = workflowStep.collect?.(stepContext({ nonInteractive: true, derived: toJira(), prefill: { workflowPreset: 'solo', workflowBoard: { create: true } } }))
      await expect(collected).rejects.toThrow('not a jira one. Jira cannot be used yet: this CLI cannot set up a Jira project.')
    })
  })

  it('interactive: declining leaves the workflow unset', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    const render = jest.fn(async () => ({ configureWorkflow: false }) as unknown as ConfigState)

    const result = await workflowStep.collect?.(stepContext({ render }))

    expect(result).toEqual({})
    expect(promptWorkflowConfiguration).not.toHaveBeenCalled()
    logSpy.mockRestore()
  })
})

describe('skillsStep', () => {
  beforeEach(() => jest.clearAllMocks())

  it('passes the derived workflow tool to the skills pre-selection', async () => {
    const derived = computeDerivations({ workflow: { tool: 'jira' } })

    await skillsStep.collect?.(stepContext({ derived }))

    expect(promptAdvancedSkills).toHaveBeenCalledWith('jira', expect.objectContaining({ nonInteractive: false }))
  })

  it('collects credentials for the selected skills and merges them', async () => {
    const result = await skillsStep.collect?.(stepContext())

    expect(collectAdvancedSkillsCredentials).toHaveBeenCalledWith(['context7'], expect.any(Object))
    expect(result).toMatchObject({ advancedSkills: ['context7'] })
  })
})

describe('srsStep', () => {
  beforeEach(() => jest.clearAllMocks())

  it('skips the ingestion question when SRS is declined', async () => {
    const result = await srsStep.collect?.(stepContext())

    expect(promptSrsIngestion).not.toHaveBeenCalled()
    expect(result).toMatchObject({ srsEnable: false, srsIngestEnable: false })
  })

  it('asks for ingestion when SRS is enabled', async () => {
    ;(promptSrsConfiguration as jest.Mock).mockResolvedValueOnce({ srsEnable: true, srsBackend: 'notion' })
    ;(promptSrsIngestion as jest.Mock).mockResolvedValueOnce({ srsIngestEnable: true, srsIngestParentInput: 'page' })

    const result = await srsStep.collect?.(stepContext({ state: { projectName: 'acme' } }))

    expect(promptSrsIngestion).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ srsEnable: true, srsIngestEnable: true })
  })

  it('hands the accumulated state to promptSrsConfiguration so collected tokens are reused', async () => {
    const state = { projectName: 'acme', notionApiToken: 'secret' }

    await srsStep.collect?.(stepContext({ state }))

    expect(promptSrsConfiguration).toHaveBeenCalledWith(state, expect.any(Object))
  })
})
