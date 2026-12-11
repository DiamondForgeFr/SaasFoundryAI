import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { renderTechnicalStack } from '../../../renderers/technical-stack.renderer'
import type { Answers } from '../../../types'
import { MONOREPO_LOCK_PORTS, MONOREPO_LOCK_TEMPLATE, monorepoLockResolutionConfig, renderMonorepoLock, templateMonorepoLock } from '../../../utils/monorepo-lockfile'

/**
 * The lock a generated monorepo installs from (#1405) agrees with the package.json files that
 * `sf new` writes, rendered exactly as `sf new` renders them. When a template pin moves and the
 * lock is not refreshed (`npm run locks:monorepo`), the install would resolve the moved range
 * against the registry of the day: this guard fails first.
 */

type Section = Record<string, string>
interface Manifest {
  name: string
  version: string
  dependencies?: Section
  devDependencies?: Section
  peerDependencies?: Section
  optionalDependencies?: Section
  engines?: Section
}
interface LockEntry extends Partial<Manifest> {
  resolved?: string
  link?: boolean
}
interface Lock {
  name: string
  version: string
  lockfileVersion: number
  packages: Record<string, LockEntry>
}

const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'engines'] as const
const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T
}

/** Every workspace of a rendered monorepo, keyed by its lock path (`''` is the root). */
async function workspaces(root: string): Promise<Map<string, Manifest>> {
  const found = new Map<string, Manifest>([['', await readJson<Manifest>(join(root, 'package.json'))]])
  for (const parent of ['apps', 'packages']) {
    for (const entry of await readdir(join(root, parent), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const path = `${parent}/${entry.name}`
      try {
        found.set(path, await readJson<Manifest>(join(root, path, 'package.json')))
      } catch {
        // A directory without a package.json is no workspace.
      }
    }
  }
  return found
}

/** What the lock says that the rendered package.json files do not: an exact match, workspace by workspace. */
function lockDrift(lock: Lock, manifests: Map<string, Manifest>): string[] {
  const drift: string[] = []
  const root = manifests.get('')!
  if (lock.lockfileVersion !== 3) drift.push(`lockfileVersion: expected 3, received ${lock.lockfileVersion}`)
  if (lock.name !== root.name) drift.push(`top-level name: expected ${root.name}, received ${lock.name}`)

  for (const [path, manifest] of manifests) {
    const entry = lock.packages[path]
    if (!entry) {
      drift.push(`${path || '(root)'}: missing from the lock`)
      continue
    }
    if (entry.name !== manifest.name) drift.push(`${path || '(root)'}: name ${entry.name}, package.json says ${manifest.name}`)
    if (entry.version !== manifest.version) drift.push(`${path || '(root)'}: version ${entry.version}, package.json says ${manifest.version}`)
    for (const section of SECTIONS) {
      if (!isDeepStrictEqual(entry[section] ?? {}, manifest[section] ?? {})) drift.push(`${path || '(root)'}: ${section} differs from package.json`)
    }
    if (path) {
      const link = lock.packages[`node_modules/${manifest.name}`]
      if (link?.link !== true || link.resolved !== path) drift.push(`node_modules/${manifest.name}: expected a link to ${path}`)
    }
  }

  const lockedWorkspaces = Object.keys(lock.packages).filter((path) => /^(apps|packages)\/[^/]+$/.test(path))
  for (const path of lockedWorkspaces) if (!manifests.has(path)) drift.push(`${path}: in the lock, but no such workspace is generated`)
  return drift
}

/** Dependencies a rendered workspace declares that its lock entry does not hold at the same range. */
function unlockedDependencies(lock: Lock, manifests: Map<string, Manifest>): string[] {
  const missing: string[] = []
  for (const [path, manifest] of manifests) {
    const entry = lock.packages[path] ?? {}
    for (const section of DEPENDENCY_SECTIONS) {
      for (const [dependency, range] of Object.entries(manifest[section] ?? {})) {
        if (entry[section]?.[dependency] !== range) missing.push(`${path || '(root)'} ${section}.${dependency}@${range}`)
      }
    }
  }
  return missing
}

function minimalConfig(projectName: string): Answers {
  return {
    ...monorepoLockResolutionConfig(projectName),
    emailService: 'none',
    mailersendApiKey: undefined,
    mailersendSenderEmail: undefined,
    mailersendSenderName: undefined,
    s3Setup: 'manual',
    s3Credentials: undefined,
    includeAnalytics: false,
    includePwa: false
  }
}

describe('shipped monorepo lockfile', () => {
  let targetDir: string

  beforeEach(async () => {
    targetDir = await mkdtemp(join(tmpdir(), 'sf-monorepo-lock-'))
  })

  afterEach(async () => {
    await rm(targetDir, { recursive: true, force: true })
  })

  it('matches the package.json files of a monorepo generated with every dependency-adding module', async () => {
    await renderTechnicalStack({ targetDir, config: monorepoLockResolutionConfig('lock-guard'), ports: MONOREPO_LOCK_PORTS })
    const raw = await readFile(join(targetDir, 'package-lock.json'), 'utf8')

    expect(raw).not.toContain('{{PROJECT_NAME}}')
    expect(lockDrift(JSON.parse(raw) as Lock, await workspaces(targetDir))).toEqual([])
  })

  it('holds every dependency of a monorepo generated without optional modules, so the install only prunes', async () => {
    await renderTechnicalStack({ targetDir, config: minimalConfig('lock-minimal'), ports: MONOREPO_LOCK_PORTS })
    const lock = await readJson<Lock>(join(targetDir, 'package-lock.json'))

    expect(lock.packages[''].name).toBe('lock-minimal')
    expect(unlockedDependencies(lock, await workspaces(targetDir))).toEqual([])
  })

  it('fails when a template pin moves and the lock is not refreshed', async () => {
    await renderTechnicalStack({ targetDir, config: monorepoLockResolutionConfig('lock-drift'), ports: MONOREPO_LOCK_PORTS })
    const webManifestPath = join(targetDir, 'apps', 'web', 'package.json')
    const web = await readJson<Manifest>(webManifestPath)
    web.devDependencies = { ...web.devDependencies, vite: '999.0.0' }
    await writeFile(webManifestPath, JSON.stringify(web))

    const lock = await readJson<Lock>(join(targetDir, 'package-lock.json'))
    const manifests = await workspaces(targetDir)
    expect(lockDrift(lock, manifests)).toEqual(['apps/web: devDependencies differs from package.json'])
    expect(unlockedDependencies(lock, manifests)).toEqual(['apps/web devDependencies.vite@999.0.0'])
  })

  it('round-trips the workspace names through the placeholder and nothing else', async () => {
    const template = await readFile(MONOREPO_LOCK_TEMPLATE, 'utf8')
    expect(templateMonorepoLock(renderMonorepoLock(template, 'round-trip-name'), 'round-trip-name')).toBe(template)
  })
})
