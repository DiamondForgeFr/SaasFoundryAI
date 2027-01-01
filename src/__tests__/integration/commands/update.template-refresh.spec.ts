import { copy } from 'fs-extra'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import shelljs from 'shelljs'

import { regenerateInTempDir, updateCommand } from '../../../commands/update'
import { targetManifestVersion } from '../../../migrations/manifest/registry'
import { manifestSchemaUrl, type SaaSFoundryManifest } from '../../../types'
import { hashFileContent } from '../../../utils'
import { version as cliVersion } from '../../../../package.json'

jest.mock('../../../utils', () => ({
  ...jest.requireActual('../../../utils'),
  checkNodeVersion: jest.fn()
}))

jest.mock('ora', () => () => {
  const spinner: Record<string, unknown> = { text: '', succeed: jest.fn(), fail: jest.fn(), stop: jest.fn() }
  spinner.start = jest.fn(() => spinner)
  return spinner
})

/**
 * FLOW 1 end to end: a project exactly as this CLI generates it, recorded by an older
 * version, then `sf update --non-interactive` for real.
 */
describe('sf update template refresh', () => {
  let root: string
  let project: string
  let originalCwd: string
  let spies: jest.SpyInstance[]

  const manifestFor = (): SaaSFoundryManifest => ({
    $schema: manifestSchemaUrl,
    manifestVersion: targetManifestVersion(),
    version: '0.9.0',
    generatedAt: '2026-06-22T21:07:04.662Z',
    structure: 'monorepo',
    projectName: 'acme-pilot',
    mainBranch: 'master',
    modules: { email: { provider: 'none', version: 1 }, s3Setup: 'manual', dbSetup: 'manual', includeAnalytics: false, advancedSkills: [] }
  })

  /** Generate the project with this CLI into `project`, and return the hashes `sf new` would have recorded. */
  const generateProject = async (manifest: SaaSFoundryManifest): Promise<Record<string, string>> => {
    const empty = await mkdtemp(join(tmpdir(), 'sf-refresh-empty-'))
    try {
      const { tempDir, hashes } = await regenerateInTempDir(manifest, empty)
      await copy(join(tempDir, manifest.projectName), project)
      await rm(tempDir, { recursive: true, force: true })
      return hashes
    } finally {
      await rm(empty, { recursive: true, force: true })
    }
  }

  const readManifest = async (): Promise<SaaSFoundryManifest> => JSON.parse(await readFile(join(project, '.saasfoundry.json'), 'utf8'))
  const exists = (path: string) =>
    readFile(join(project, path)).then(
      () => true,
      () => false
    )

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-template-refresh-'))
    project = join(root, 'acme-pilot')
    await mkdir(project, { recursive: true })
    originalCwd = process.cwd()
    spies = [
      jest.spyOn(shelljs, 'exec').mockImplementation((() => ({ code: 0, stdout: '', stderr: '' })) as never),
      jest.spyOn(console, 'log').mockImplementation(() => {}),
      jest.spyOn(console, 'warn').mockImplementation(() => {}),
      jest.spyOn(console, 'error').mockImplementation(() => {}),
      jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`process.exit(${code})`)
      }) as never)
    ]
  })

  afterEach(async () => {
    for (const spy of spies) spy.mockRestore()
    process.chdir(originalCwd)
    await rm(root, { recursive: true, force: true })
  })

  describe('baselines after a refresh (#879)', () => {
    it('leaves a customized file and a file the project wrote alone across two updates', async () => {
      const manifest = manifestFor()
      const recorded = await generateProject(manifest)
      // The project rewires a template file whose template does not change, and adds its own module.
      const wiring = 'apps/api/src/app.module.ts'
      const customized = `${await readFile(join(project, wiring), 'utf8')}\n// AcmeModule wired here\n`
      await writeFile(join(project, wiring), customized)
      const own = 'apps/api/src/modules/acme/acme.service.ts'
      await mkdir(join(project, 'apps/api/src/modules/acme'), { recursive: true })
      await writeFile(join(project, own), 'export class AcmeService {}\n')
      await writeFile(join(project, '.saasfoundry.json'), JSON.stringify({ ...manifest, fileHashes: recorded }, null, 2))
      process.chdir(project)

      await updateCommand({ nonInteractive: true })
      const afterFirst = await readManifest()
      expect(afterFirst.fileHashes).not.toHaveProperty([own])
      expect(afterFirst.fileHashes?.[wiring]).toBe(recorded[wiring])

      // The next release, same templates.
      await writeFile(join(project, '.saasfoundry.json'), JSON.stringify({ ...afterFirst, version: '0.9.1' }, null, 2))
      await updateCommand({ nonInteractive: true })

      expect(await readFile(join(project, wiring), 'utf8')).toBe(customized)
      expect(await readFile(join(project, own), 'utf8')).toBe('export class AcmeService {}\n')
    }, 240_000)
  })

  describe('pinned versions and the lockfile (#1229)', () => {
    const apiPackage = 'apps/api/package.json'
    const printed = (): string =>
      (console.log as jest.Mock).mock.calls
        .map((call) => call.join(' '))
        .join('\n')
        .replace(/\u001b\[[0-9;]*m/g, '')
    const npmCommands = (): string[] => (shelljs.exec as unknown as jest.Mock).mock.calls.map(([command]) => String(command)).filter((command) => /\bnpm (install|ci|ls)\b/.test(command))

    /** A project recorded by an older CLI whose API pinned an older NestJS, as 1.1.0 did. */
    const olderPinsProject = async (withLockfile: boolean) => {
      const manifest = manifestFor()
      const recorded = await generateProject(manifest)
      const current = JSON.parse(await readFile(join(project, apiPackage), 'utf8'))
      const pinned = current.dependencies['@nestjs/common']
      const older = `${JSON.stringify({ ...current, dependencies: { ...current.dependencies, '@nestjs/common': '11.2.1' } }, null, 2)}\n`
      await writeFile(join(project, apiPackage), older)
      // A generated monorepo ships its lock (#1405): the project without one is made by removing it.
      if (withLockfile) await writeFile(join(project, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n')
      else await rm(join(project, 'package-lock.json'), { force: true })
      await writeFile(join(project, '.saasfoundry.json'), JSON.stringify({ ...manifest, fileHashes: { ...recorded, [apiPackage]: hashFileContent(older) } }, null, 2))
      process.chdir(project)
      return { pinned }
    }

    it('prints the command that resolves the lockfile again on a non-interactive run, and installs nothing', async () => {
      const { pinned } = await olderPinsProject(true)

      await updateCommand({ nonInteractive: true })

      expect(JSON.parse(await readFile(join(project, apiPackage), 'utf8')).dependencies['@nestjs/common']).toBe(pinned)
      const output = printed()
      expect(output).toContain(`@nestjs/common 11.2.1 → ${pinned}`)
      expect(output).toContain('package-lock.json still holds the previous ones')
      expect(output).toContain('Resolve it again: rm -rf node_modules package-lock.json && npm install')
      expect(output).toContain('npm ls @nestjs/common @nestjs/core react react-dom')
      expect(npmCommands()).toEqual([])
      expect((await readManifest()).version).toBe(cliVersion)
    }, 180_000)

    it('says nothing about a lockfile the project does not have', async () => {
      await olderPinsProject(false)

      await updateCommand({ nonInteractive: true })

      expect(printed()).not.toContain('Resolve it again')
    }, 180_000)

    it('tells a package.json sidecar will need the lockfile resolved once merged', async () => {
      const { pinned } = await olderPinsProject(true)
      // The team edited the older package.json: the refresh becomes a conflict with a sidecar.
      const edited = `${(await readFile(join(project, apiPackage), 'utf8')).trimEnd()}\n\n`
      await writeFile(join(project, apiPackage), edited)

      await updateCommand({ nonInteractive: true })

      expect(await readFile(join(project, apiPackage), 'utf8')).toBe(edited)
      const output = printed()
      expect(output).toContain(`${apiPackage}.saasfoundry.new changes pinned versions`)
      expect(output).toContain(`@nestjs/common 11.2.1 → ${pinned}`)
      expect(output).toContain('Once merged, resolve the lockfile again: rm -rf node_modules package-lock.json && npm install')
      expect(output).not.toContain('Resolve it again:')
    }, 180_000)
  })

  describe('conflicts (#856)', () => {
    const template = 'apps/api/src/main.ts'

    /** A project whose `main.ts` the user edited, recorded by an older CLI that shipped a different `main.ts`. */
    const conflictedProject = async () => {
      const manifest = manifestFor()
      const recorded = await generateProject(manifest)
      const offered = await readFile(join(project, template), 'utf8')
      const userEdit = `${offered}\n// the team's own bootstrap tweak\n`
      await writeFile(join(project, template), userEdit)
      await writeFile(join(project, '.saasfoundry.json'), JSON.stringify({ ...manifest, fileHashes: { ...recorded, [template]: hashFileContent('// older template\n') } }, null, 2))
      process.chdir(project)
      return { offered, userEdit }
    }

    it('reaches the new version with a sidecar, and records the offered template as the baseline', async () => {
      const { offered, userEdit } = await conflictedProject()

      await updateCommand({ nonInteractive: true })

      expect(await readFile(join(project, template), 'utf8')).toBe(userEdit)
      expect(await readFile(join(project, `${template}.saasfoundry.new`), 'utf8')).toBe(offered)
      const saved = await readManifest()
      expect(saved.version).toBe(cliVersion)
      expect(saved.fileHashes?.[template]).toBe(hashFileContent(offered))
    }, 180_000)

    it('does not raise the same conflict again once the sidecar is merged', async () => {
      const { userEdit } = await conflictedProject()
      await updateCommand({ nonInteractive: true })
      // The developer merges by keeping their edit and deleting the sidecar.
      await rm(join(project, `${template}.saasfoundry.new`))
      // Next CLI release, same templates.
      const saved = await readManifest()
      await writeFile(join(project, '.saasfoundry.json'), JSON.stringify({ ...saved, version: '0.9.1' }, null, 2))

      await updateCommand({ nonInteractive: true })

      expect(await exists(`${template}.saasfoundry.new`)).toBe(false)
      expect(await readFile(join(project, template), 'utf8')).toBe(userEdit)
      expect((await readManifest()).version).toBe(cliVersion)
    }, 240_000)

    it('keeps the edit without a sidecar under --conflict-strategy keep, and still moves on', async () => {
      const { offered, userEdit } = await conflictedProject()

      await updateCommand({ nonInteractive: true, conflictStrategy: 'keep' })

      expect(await readFile(join(project, template), 'utf8')).toBe(userEdit)
      expect(await exists(`${template}.saasfoundry.new`)).toBe(false)
      const saved = await readManifest()
      expect(saved.version).toBe(cliVersion)
      expect(saved.fileHashes?.[template]).toBe(hashFileContent(offered))
    }, 180_000)
  })

  describe('obsolete template files (#865)', () => {
    it('removes an unmodified file the new CLI no longer generates, and stops tracking it', async () => {
      const manifest = manifestFor()
      const recorded = await generateProject(manifest)
      // A template an older CLI shipped and this one no longer generates, untouched since.
      const obsolete = 'apps/api/src/common/legacy/obsolete.helper.ts'
      const content = 'export const legacy = true\n'
      await mkdir(join(project, 'apps/api/src/common/legacy'), { recursive: true })
      await writeFile(join(project, obsolete), content)
      await writeFile(join(project, '.saasfoundry.json'), JSON.stringify({ ...manifest, fileHashes: { ...recorded, [obsolete]: hashFileContent(content) } }, null, 2))
      process.chdir(project)

      await updateCommand({ nonInteractive: true })

      expect(await exists(obsolete)).toBe(false)
      const saved = await readManifest()
      expect(saved.fileHashes).not.toHaveProperty([obsolete])
      expect(saved.version).toBe(cliVersion)
    }, 180_000)

    it('never removes an obsolete file the project modified', async () => {
      const manifest = manifestFor()
      const recorded = await generateProject(manifest)
      const obsolete = 'apps/api/src/common/legacy/obsolete.helper.ts'
      await mkdir(join(project, 'apps/api/src/common/legacy'), { recursive: true })
      await writeFile(join(project, obsolete), 'export const legacy = "the team kept using it"\n')
      await writeFile(join(project, '.saasfoundry.json'), JSON.stringify({ ...manifest, fileHashes: { ...recorded, [obsolete]: hashFileContent('export const legacy = true\n') } }, null, 2))
      process.chdir(project)

      await updateCommand({ nonInteractive: true })

      expect(await readFile(join(project, obsolete), 'utf8')).toBe('export const legacy = "the team kept using it"\n')
      expect((await readManifest()).fileHashes).not.toHaveProperty([obsolete])
    }, 180_000)

    it('lists the obsolete file in the dry-run plan without touching it', async () => {
      const manifest = manifestFor()
      const recorded = await generateProject(manifest)
      const obsolete = 'apps/web/src/legacy.ts'
      await writeFile(join(project, obsolete), 'export {}\n')
      await writeFile(join(project, '.saasfoundry.json'), JSON.stringify({ ...manifest, fileHashes: { ...recorded, [obsolete]: hashFileContent('export {}\n') } }, null, 2))
      process.chdir(project)
      const chunks: string[] = []
      spies.push(
        jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
          chunks.push(String(chunk))
          return true
        }) as typeof process.stdout.write)
      )

      await updateCommand({ nonInteractive: true, dryRun: true, json: true })

      expect(JSON.parse(chunks.join('')).templateUpdate).toMatchObject({ status: 'would-apply', remove: [obsolete] })
      expect(await exists(obsolete)).toBe(true)
    }, 180_000)
  })
})
