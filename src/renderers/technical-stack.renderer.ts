import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { provisionApiApp, renderApiApp } from '../builders/api.builder'
import { createDevServicesCompose } from '../builders/dev-services.builder'
import { provisionMonorepoRoot, renderMonorepoRoot } from '../builders/monorepo.builder'
import { provisionWebApp, renderWebApp } from '../builders/web.builder'
import { mailCatcherPort } from '../ports'
import type { Answers, ProjectPorts } from '../types'
import { renderTicketKeyFiles } from '../workflow/commitlint-config'
import { readTicketKey } from '../workflow/ticket-key'

export interface TechnicalStackRenderOptions {
  /** Explicit project root. Rendering never changes or reads the process cwd. */
  targetDir: string
  config: Answers
  ports: ProjectPorts
  /** Opt in to npm, Prisma and Git provisioning after every file is rendered. */
  externalEffects?: boolean
}

export interface RenderedTechnicalStack {
  readonly rootDir: string
  readonly apiPath: string
  readonly webPath: string
}

// Candidate provenance is intentionally process-local. A pathname alone is not
// sufficient authority for destructive finalization: callers must pass the
// exact object created by withTemporaryTechnicalStack().
const temporaryCandidates = new WeakMap<RenderedTechnicalStack, string>()

export function assertTemporaryTechnicalStack(candidate: RenderedTechnicalStack): string {
  const trustedRoot = temporaryCandidates.get(candidate)
  if (!trustedRoot || candidate.rootDir !== trustedRoot) throw new Error('Technical adoption requires an active candidate created by withTemporaryTechnicalStack().')
  return trustedRoot
}

/**
 * Render one complete technical candidate into an explicit directory.
 *
 * All file rendering finishes before optional npm, Prisma or Git effects begin,
 * which lets profile transitions inspect and merge the exact same candidate used
 * by `sf new` without touching the current project.
 */
export async function renderTechnicalStack({ targetDir, config, ports, externalEffects = false }: TechnicalStackRenderOptions): Promise<RenderedTechnicalStack> {
  const apiPath = join(targetDir, config.isMonorepo ? 'apps/api' : `apps/${config.projectName}-api`)
  const webPath = join(targetDir, config.isMonorepo ? 'apps/web' : `apps/${config.projectName}-web`)
  await mkdir(join(targetDir, 'apps'), { recursive: true })

  const shared = { targetDir, externalEffects: false }
  await renderApiApp({
    ...shared,
    isMonorepo: config.isMonorepo,
    projectName: config.projectName,
    projectDescription: config.projectDescription,
    // A monorepo's apps live in the monorepo's repository; only a multirepo asks per app.
    backendRepoUrl: (config.isMonorepo ? config.monorepoUrl : config.backendRepoUrl) || '',
    dbCredentials: config.dbCredentials,
    mainBranch: config.mainBranch,
    emailService: config.emailService,
    mailersendApiKey: config.mailersendApiKey,
    mailersendSenderEmail: config.mailersendSenderEmail,
    mailersendSenderName: config.mailersendSenderName,
    s3Setup: config.s3Setup,
    s3Credentials: config.s3Credentials,
    workflow: config.workflow,
    ports
  })

  // The mail catcher comes with the email module, even when neither the database nor the storage
  // runs in Docker: a project that signs users up needs an inbox to read the confirmation in (#976).
  const hostsMailCatcher = config.emailService === 'mailersend'
  if (config.dbSetup === 'docker' || config.s3Setup === 'docker' || hostsMailCatcher) {
    await createDevServicesCompose({
      apiPath,
      projectName: config.projectName,
      dbSetup: config.dbSetup,
      dbCredentials: config.dbCredentials,
      s3Setup: config.s3Setup,
      s3Credentials: config.s3Credentials,
      s3Ports: { api: ports.s3, console: ports.s3Console },
      mailCatcher: hostsMailCatcher ? { port: mailCatcherPort(ports) } : undefined
    })
  }

  await renderWebApp({
    ...shared,
    isMonorepo: config.isMonorepo,
    projectName: config.projectName,
    projectDescription: config.projectDescription,
    frontendRepoUrl: (config.isMonorepo ? config.monorepoUrl : config.frontendRepoUrl) || '',
    mainBranch: config.mainBranch,
    s3Setup: config.s3Setup,
    includeAnalytics: config.includeAnalytics,
    includePwa: config.includePwa ?? true,
    workflow: config.workflow,
    ports
  })

  if (config.isMonorepo) {
    await renderMonorepoRoot({
      ...shared,
      projectName: config.projectName,
      projectDescription: config.projectDescription,
      monorepoUrl: config.monorepoUrl,
      mainBranch: config.mainBranch,
      workflow: config.workflow,
      ports
    })
  }

  // The templates are in number style; a project whose tickets are keys gets its commitlint and its commit format here (#1575)
  const ticketKey = readTicketKey({ workflow: config.workflow })
  if (!ticketKey.ok) throw new Error(`${ticketKey.issue}. ${ticketKey.remediation}`)
  await renderTicketKeyFiles([targetDir, apiPath, webPath], ticketKey.key)

  if (externalEffects) {
    if (config.isMonorepo) {
      await provisionMonorepoRoot({
        targetDir,
        projectName: config.projectName,
        projectDescription: config.projectDescription,
        monorepoUrl: config.monorepoUrl,
        mainBranch: config.mainBranch,
        workflow: config.workflow,
        ports
      })
    } else {
      await provisionApiApp({
        targetDir,
        isMonorepo: false,
        projectName: config.projectName,
        projectDescription: config.projectDescription,
        backendRepoUrl: config.backendRepoUrl,
        dbCredentials: config.dbCredentials,
        mainBranch: config.mainBranch,
        emailService: config.emailService,
        s3Setup: config.s3Setup,
        workflow: config.workflow
      })
      await provisionWebApp({
        targetDir,
        isMonorepo: false,
        projectName: config.projectName,
        projectDescription: config.projectDescription,
        frontendRepoUrl: config.frontendRepoUrl || '',
        mainBranch: config.mainBranch,
        s3Setup: config.s3Setup,
        includeAnalytics: config.includeAnalytics,
        includePwa: config.includePwa ?? true,
        workflow: config.workflow
      })
    }
  }

  return { rootDir: targetDir, apiPath, webPath }
}

/** Secure scratch generation with cleanup guaranteed after success or failure. */
export async function withTemporaryTechnicalStack<T>(
  options: Omit<TechnicalStackRenderOptions, 'targetDir' | 'externalEffects'>,
  useCandidate: (candidate: RenderedTechnicalStack) => Promise<T>
): Promise<T> {
  const targetDir = await mkdtemp(join(tmpdir(), 'saasfoundry-stack-'))
  let candidate: RenderedTechnicalStack | undefined
  try {
    candidate = Object.freeze(await renderTechnicalStack({ ...options, targetDir, externalEffects: false }))
    temporaryCandidates.set(candidate, targetDir)
    return await useCandidate(candidate)
  } finally {
    if (candidate) temporaryCandidates.delete(candidate)
    await rm(targetDir, { recursive: true, force: true })
  }
}
