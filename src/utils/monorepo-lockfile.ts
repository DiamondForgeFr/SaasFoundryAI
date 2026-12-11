import { resolve } from 'node:path'

import { DEFAULT_PORTS } from '../ports'
import { overlaysPath, type Answers, type ProjectPorts } from '../types'

/**
 * The lockfile a generated monorepo installs from (#1405).
 *
 * It sits in the root overlay, so `copyOverlay` lays it down next to the root `package.json`,
 * and its workspace names carry `{{PROJECT_NAME}}` like the package files they describe.
 * `renderMonorepoRoot` substitutes them, and `npm install` then keeps every locked version
 * instead of resolving each range against whatever the registry published last.
 */
export const MONOREPO_LOCK_TEMPLATE = resolve(overlaysPath, 'monorepo', 'root', 'package-lock.json')

/**
 * The project name the lock is resolved under before its workspace names are written back as
 * `{{PROJECT_NAME}}`. No published package carries it, so the round trip touches nothing else.
 */
export const LOCK_RESOLUTION_NAME = 'sf-lock-template'

const PLACEHOLDER = '{{PROJECT_NAME}}'

/** A lock resolved under `name`, with its workspace names turned back into the placeholder. */
export function templateMonorepoLock(content: string, name: string = LOCK_RESOLUTION_NAME): string {
  return content.split(name).join(PLACEHOLDER)
}

/** The shipped lock with its placeholder replaced by the project's name. */
export function renderMonorepoLock(content: string, name: string): string {
  return content.split(PLACEHOLDER).join(name)
}

/**
 * The monorepo the lock is resolved from: every module that adds a dependency is on (storage adds
 * `@aws-sdk/client-s3` and `@types/multer`, the PWA adds `vite-plugin-pwa`, email adds its shared
 * types), so the lock holds every package any module selection can ask for. A project with fewer
 * modules only prunes what it does not use: `npm install` resolves nothing outside the locked tree.
 */
export function monorepoLockResolutionConfig(projectName: string = LOCK_RESOLUTION_NAME): Answers {
  return {
    profile: 'stack',
    projectName,
    projectDescription: 'Lockfile resolution',
    isMonorepo: true,
    setupRepo: 'local',
    mainBranch: 'main',
    backendRepoUrl: '',
    frontendRepoUrl: '',
    dbSetup: 'manual',
    initDb: false,
    emailService: 'mailersend',
    mailersendApiKey: 'lock-resolution',
    mailersendSenderEmail: 'noreply@example.com',
    mailersendSenderName: 'Lock',
    s3Setup: 'credentials',
    s3Credentials: { endpoint: 'http://localhost:9000', accessKey: 'lock', secretKey: 'lock', bucket: 'lock', region: 'us-east-1' },
    includeAnalytics: true,
    includePwa: true
  }
}

export const MONOREPO_LOCK_PORTS: ProjectPorts = { ...DEFAULT_PORTS }
