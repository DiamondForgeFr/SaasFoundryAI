import { mkdir, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { applyFileUpdates, comparableTemplateHashes, computeFileUpdates, enforceAtomicImpactValidationBundles, FileUpdate, moduleSelectionPrefill, templateBaselines } from '../../../commands/update'
import { hashFileContent } from '../../../utils'

describe('moduleSelectionPrefill', () => {
  // The bug: `sf update --non-interactive` with no --add threw "Missing required
  // values in --non-interactive mode: selectedModules" and took the command down,
  // so it could not be used unattended to pick up migrations or refresh the
  // harness — the main reason to run it that way.
  it('materialises the empty list in --non-interactive when no module was requested', () => {
    expect(moduleSelectionPrefill(undefined, true)).toEqual({ selectedModules: [] })
  })

  // Interactively the field must stay absent, or the checkbox would be skipped
  // with nothing selected and the user would never be asked.
  it('leaves the field absent when interactive, so the prompt still shows', () => {
    expect(moduleSelectionPrefill(undefined, false)).toEqual({})
  })

  it.each([
    [['email'], true],
    [['email', 'storage'], false],
    [[], true]
  ])('passes a requested selection through unchanged (%p, nonInteractive=%p)', (requested, nonInteractive) => {
    expect(moduleSelectionPrefill(requested as string[], nonInteractive as boolean)).toEqual({ selectedModules: requested })
  })
})

describe('computeFileUpdates (three-way merge)', () => {
  // Helper to find update for a specific path
  const findUpdate = (updates: FileUpdate[], path: string) => updates.find((u) => u.path === path)

  describe('file exists in both base and target', () => {
    it('should skip when template did not change (base === target)', () => {
      const base = { 'file.ts': 'aaa' }
      const current = { 'file.ts': 'bbb' } // user modified
      const target = { 'file.ts': 'aaa' } // template unchanged

      const updates = computeFileUpdates(base, current, target)

      expect(updates).toHaveLength(0)
    })

    it('should auto-update when user did not modify (current === base, target changed)', () => {
      const base = { 'file.ts': 'aaa' }
      const current = { 'file.ts': 'aaa' } // untouched
      const target = { 'file.ts': 'bbb' } // template updated

      const updates = computeFileUpdates(base, current, target)

      expect(updates).toHaveLength(1)
      expect(findUpdate(updates, 'file.ts')).toEqual({ path: 'file.ts', action: 'update' })
    })

    it('should auto-update when file was deleted by user (no current, target changed)', () => {
      const base = { 'file.ts': 'aaa' }
      const current = {} // user deleted the file
      const target = { 'file.ts': 'bbb' } // template updated

      const updates = computeFileUpdates(base, current, target)

      expect(updates).toHaveLength(1)
      expect(findUpdate(updates, 'file.ts')?.action).toBe('update')
    })

    it('should conflict when both user and template changed', () => {
      const base = { 'file.ts': 'aaa' }
      const current = { 'file.ts': 'bbb' } // user modified
      const target = { 'file.ts': 'ccc' } // template also changed

      const updates = computeFileUpdates(base, current, target)

      expect(updates).toHaveLength(1)
      expect(findUpdate(updates, 'file.ts')).toEqual({ path: 'file.ts', action: 'conflict' })
    })

    it('should skip when user already has the target version (current === target)', () => {
      const base = { 'file.ts': 'aaa' }
      const current = { 'file.ts': 'bbb' }
      const target = { 'file.ts': 'bbb' } // user happened to make the same changes

      const updates = computeFileUpdates(base, current, target)

      expect(updates).toHaveLength(0)
    })

    it('should skip when nothing changed (base === current === target)', () => {
      const base = { 'file.ts': 'aaa' }
      const current = { 'file.ts': 'aaa' }
      const target = { 'file.ts': 'aaa' }

      const updates = computeFileUpdates(base, current, target)

      expect(updates).toHaveLength(0)
    })
  })

  describe('new files in target (not in base)', () => {
    it('should add new files that do not exist in current', () => {
      const base = {}
      const current = {}
      const target = { 'new-file.ts': 'xxx' }

      const updates = computeFileUpdates(base, current, target)

      expect(updates).toHaveLength(1)
      expect(findUpdate(updates, 'new-file.ts')).toEqual({ path: 'new-file.ts', action: 'add' })
    })

    it('should report a conflict when a user file occupies a new template path', () => {
      const base = {}
      const current = { 'new-file.ts': 'user-version' }
      const target = { 'new-file.ts': 'template-version' }

      const updates = computeFileUpdates(base, current, target)

      expect(updates).toEqual([{ path: 'new-file.ts', action: 'conflict' }])
    })
  })

  describe('files removed in target (in base, not in target)', () => {
    it('should flag for removal if user did not modify (current === base)', () => {
      const base = { 'old-file.ts': 'aaa' }
      const current = { 'old-file.ts': 'aaa' } // untouched
      const target = {} // removed in new template

      const updates = computeFileUpdates(base, current, target)

      expect(updates).toHaveLength(1)
      expect(findUpdate(updates, 'old-file.ts')).toEqual({ path: 'old-file.ts', action: 'remove', expectedCurrentHash: 'aaa' })
    })

    it('should NOT flag for removal if user modified the file', () => {
      const base = { 'old-file.ts': 'aaa' }
      const current = { 'old-file.ts': 'bbb' } // user modified
      const target = {} // removed in new template

      const updates = computeFileUpdates(base, current, target)

      expect(updates).toHaveLength(0) // keep user's modifications
    })

    it('should NOT flag for removal if file was already deleted by user', () => {
      const base = { 'old-file.ts': 'aaa' }
      const current = {} // already deleted
      const target = {} // also removed in template

      const updates = computeFileUpdates(base, current, target)

      expect(updates).toHaveLength(0)
    })
  })

  describe('multiple files', () => {
    it('should process all files from both base and target', () => {
      const base = {
        'unchanged.ts': 'aaa',
        'to-update.ts': 'bbb',
        'conflicted.ts': 'ccc',
        'to-remove.ts': 'ddd'
      }
      const current = {
        'unchanged.ts': 'aaa',
        'to-update.ts': 'bbb', // untouched
        'conflicted.ts': 'ccc-modified', // user modified
        'to-remove.ts': 'ddd' // untouched
      }
      const target = {
        'unchanged.ts': 'aaa', // no change
        'to-update.ts': 'bbb-new', // template updated
        'conflicted.ts': 'ccc-new', // template also changed
        'new-file.ts': 'eee' // new file
        // 'to-remove.ts' removed
      }

      const updates = computeFileUpdates(base, current, target)

      expect(updates).toHaveLength(4)
      expect(findUpdate(updates, 'to-update.ts')?.action).toBe('update')
      expect(findUpdate(updates, 'conflicted.ts')?.action).toBe('conflict')
      expect(findUpdate(updates, 'new-file.ts')?.action).toBe('add')
      expect(findUpdate(updates, 'to-remove.ts')?.action).toBe('remove')
    })
  })
})

describe('enforceAtomicImpactValidationBundles', () => {
  it('sidecars every changed member when a generated package contract conflicts', () => {
    const updates: FileUpdate[] = [
      { path: 'apps/acme-api/package.json', action: 'conflict' },
      { path: 'apps/acme-api/.github/workflows/test.yml', action: 'update' },
      { path: 'apps/acme-api/.husky/pre-commit', action: 'update' },
      { path: 'apps/acme-api/.saasfoundry/validation.json', action: 'add' },
      { path: 'apps/acme-api/scripts/saasfoundry/impact-classifier.mjs', action: 'add' },
      { path: 'README.md', action: 'update' }
    ]

    expect(enforceAtomicImpactValidationBundles(updates)).toEqual([
      { path: 'apps/acme-api/package.json', action: 'conflict' },
      { path: 'apps/acme-api/.github/workflows/test.yml', action: 'conflict' },
      { path: 'apps/acme-api/.husky/pre-commit', action: 'conflict' },
      { path: 'apps/acme-api/.saasfoundry/validation.json', action: 'conflict' },
      { path: 'apps/acme-api/scripts/saasfoundry/impact-classifier.mjs', action: 'conflict' },
      { path: 'README.md', action: 'update' }
    ])
  })

  it('keeps an independently updatable validation bundle unchanged', () => {
    const updates: FileUpdate[] = [
      { path: '.saasfoundry/validation.json', action: 'add' },
      { path: '.github/workflows/test.yml', action: 'update' }
    ]
    expect(enforceAtomicImpactValidationBundles(updates)).toEqual(updates)
  })

  it('discovers a later validation bundle release from any changed member', () => {
    const updates: FileUpdate[] = [
      { path: 'apps/acme-api/.github/workflows/test.yml', action: 'update' },
      { path: 'apps/acme-api/.husky/pre-commit', action: 'update' }
    ]
    const baseHashes = {
      'apps/acme-api/package.json': 'package-base',
      'apps/acme-api/.github/workflows/test.yml': 'workflow-old',
      'apps/acme-api/.husky/pre-commit': 'hook-old'
    }
    const currentHashes = { ...baseHashes, 'apps/acme-api/package.json': 'package-user' }
    const targetHashes = { ...baseHashes, 'apps/acme-api/.github/workflows/test.yml': 'workflow-new', 'apps/acme-api/.husky/pre-commit': 'hook-new' }

    expect(enforceAtomicImpactValidationBundles(updates, { baseHashes, currentHashes, targetHashes })).toEqual([
      { path: 'apps/acme-api/.github/workflows/test.yml', action: 'conflict' },
      { path: 'apps/acme-api/.husky/pre-commit', action: 'conflict' },
      { path: 'apps/acme-api/package.json', action: 'conflict' }
    ])
  })

  it('does not surface an unchanged user-modified bundle member by itself', () => {
    const baseHashes = { 'package.json': 'package-base', 'README.md': 'readme-old' }
    const currentHashes = { 'package.json': 'package-user', 'README.md': 'readme-old' }
    const targetHashes = { 'package.json': 'package-base', 'README.md': 'readme-new' }
    const updates: FileUpdate[] = [{ path: 'README.md', action: 'update' }]

    expect(enforceAtomicImpactValidationBundles(updates, { baseHashes, currentHashes, targetHashes })).toEqual(updates)
  })
})

describe('applyFileUpdates (conflict strategies)', () => {
  // Minimal spinner stub — applyFileUpdates only reads/writes `spinner.text`.
  const stubSpinner = () => ({ text: '' }) as unknown as Parameters<typeof applyFileUpdates>[2]

  let tempDir: string
  let originalCwd: string
  let tempProjectDir: string

  beforeEach(async () => {
    tempDir = join(tmpdir(), `sf-unit-apply-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    tempProjectDir = join(tempDir, 'src')
    await mkdir(tempProjectDir, { recursive: true })
    // The "current" project lives at tempDir/project. applyFileUpdates uses relative destPaths.
    const projectDir = join(tempDir, 'project')
    await mkdir(projectDir, { recursive: true })
    originalCwd = process.cwd()
    process.chdir(projectDir)
  })

  afterEach(async () => {
    process.chdir(originalCwd)
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  })

  const setupConflictCase = async () => {
    // User's version of the file (current working dir).
    await writeFile('conflict.ts', 'user-modified-content')
    // Template version lives in the temp "regenerated" project dir.
    await writeFile(join(tempProjectDir, 'conflict.ts'), 'template-version-content')
  }

  it('keep: leaves the user file untouched and writes no sidecar', async () => {
    await setupConflictCase()

    const { conflicts } = await applyFileUpdates([{ path: 'conflict.ts', action: 'conflict' }], tempProjectDir, stubSpinner(), 'keep')

    expect(conflicts).toHaveLength(1)
    expect(await readFile('conflict.ts', 'utf8')).toBe('user-modified-content')
    await expect(readFile('conflict.ts.saasfoundry.new', 'utf8')).rejects.toThrow()
  })

  it('replace: overwrites the user file with the template version', async () => {
    await setupConflictCase()

    const { conflicts } = await applyFileUpdates([{ path: 'conflict.ts', action: 'conflict' }], tempProjectDir, stubSpinner(), 'replace')

    expect(conflicts).toHaveLength(1)
    expect(await readFile('conflict.ts', 'utf8')).toBe('template-version-content')
    await expect(readFile('conflict.ts.saasfoundry.new', 'utf8')).rejects.toThrow()
  })

  it('save-new: writes the template version as a .saasfoundry.new sidecar and preserves the original', async () => {
    await setupConflictCase()

    const { conflicts } = await applyFileUpdates([{ path: 'conflict.ts', action: 'conflict' }], tempProjectDir, stubSpinner(), 'save-new')

    expect(conflicts).toHaveLength(1)
    expect(await readFile('conflict.ts', 'utf8')).toBe('user-modified-content')
    expect(await readFile('conflict.ts.saasfoundry.new', 'utf8')).toBe('template-version-content')
  })

  it('checks the destination again immediately before a managed write', async () => {
    await setupConflictCase()
    const checks: string[] = []
    await expect(
      applyFileUpdates([{ path: 'conflict.ts', action: 'conflict' }], tempProjectDir, stubSpinner(), 'replace', async (path) => {
        checks.push(path)
        throw new Error('destination changed')
      })
    ).rejects.toThrow('destination changed')
    expect(checks).toEqual(['conflict.ts'])
    expect(await readFile('conflict.ts', 'utf8')).toBe('user-modified-content')
  })

  it('deletes a removed template file only after the three-way comparison marked it unchanged', async () => {
    const content = 'old template\n'
    await writeFile('obsolete.config.js', content)

    const update: FileUpdate = { path: 'obsolete.config.js', action: 'remove', expectedCurrentHash: hashFileContent(content) }
    const { removed } = await applyFileUpdates([update], tempProjectDir, stubSpinner(), 'save-new')

    expect(removed).toEqual([update])
    await expect(readFile('obsolete.config.js', 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('preserves an obsolete template file changed after planning', async () => {
    await writeFile('obsolete.config.js', 'user edit after planning\n')

    await expect(
      applyFileUpdates([{ path: 'obsolete.config.js', action: 'remove', expectedCurrentHash: hashFileContent('old template\n') }], tempProjectDir, stubSpinner(), 'save-new')
    ).rejects.toThrow('changed before deletion')

    expect(await readFile('obsolete.config.js', 'utf8')).toBe('user edit after planning\n')
  })

  it('never absorbs adoption-compatible user paths into refreshed ownership', () => {
    const target = { 'user-owned.ts': hashFileContent('same as template'), 'generated.ts': hashFileContent('generated') }
    const hashes = templateBaselines({ unmanagedPaths: ['user-owned.ts'], fileHashes: {} } as never, target)
    expect(hashes['user-owned.ts']).toBeUndefined()
    expect(hashes['generated.ts']).toBe(target['generated.ts'])
  })
})

// #879 — the refreshed baselines used to be a sweep of the disk.
describe('templateBaselines', () => {
  it("records the template version, not the project's edit, and tracks nothing the CLI does not generate", () => {
    const target = { 'src/app.module.ts': hashFileContent('template wiring\n') }
    // On disk: the project's own wiring, and a module the project wrote.
    const manifest = { fileHashes: { 'src/app.module.ts': hashFileContent('older template\n') } } as never

    expect(templateBaselines(manifest, target)).toEqual(target)
  })

  // #937 — the CLI no longer generates CLAUDE.md. A template refresh of a project generated
  // before it would delete its CLAUDE.md files and add AGENTS.md ones; that move is the harness v3 → v4 migration (#938).
  it('never adds, updates or removes an instruction file through the template merge', () => {
    const legacy = {
      'CLAUDE.md': hashFileContent('root rules\n'),
      'apps/api/CLAUDE.md': hashFileContent('api rules\n'),
      '.claude/rules/claude-code.md': hashFileContent('old rule\n'),
      'README.md': hashFileContent('readme\n')
    }
    const target = {
      'AGENTS.md': hashFileContent('root rules\n'),
      'apps/api/AGENTS.md': hashFileContent('api rules\n'),
      '.claude/rules/claude-code.md': hashFileContent('new rule\n'),
      'README.md': hashFileContent('new readme\n')
    }
    const comparable = comparableTemplateHashes(legacy, legacy, target)
    expect(computeFileUpdates(comparable.baseHashes, comparable.currentHashes, comparable.targetHashes)).toEqual([{ path: 'README.md', action: 'update' }])
    expect(templateBaselines({ fileHashes: legacy } as never, target)).toEqual({ ...legacy, 'README.md': target['README.md'] })
  })

  // #935 — a settings.json the scaffold deposited is the project's: `sf update` merges the capture hooks and the
  // permissions into it on every run. Swept as a template too, a file the merge already brought up to date read
  // as edited by the project and came back as a `.saasfoundry.new` proposal of its own content.
  it('leaves .claude/settings.json to its merge: never added, updated, removed or conflicted by the template sweep', () => {
    const old = { '.claude/settings.json': hashFileContent('old template\n'), 'apps/acme-api/.claude/settings.json': hashFileContent('old template\n'), 'README.md': hashFileContent('readme\n') }
    const merged = { ...old, '.claude/settings.json': hashFileContent('merged by sf update\n'), 'apps/acme-api/.claude/settings.json': hashFileContent('merged by sf update\n') }
    const target = {
      '.claude/settings.json': hashFileContent('new template\n'),
      'apps/acme-api/.claude/settings.json': hashFileContent('new template\n'),
      'README.md': hashFileContent('new readme\n')
    }

    const comparable = comparableTemplateHashes(old, merged, target)

    expect(computeFileUpdates(comparable.baseHashes, comparable.currentHashes, comparable.targetHashes)).toEqual([{ path: 'README.md', action: 'update' }])
    // The baseline the manifest recorded stays: the sweep does not rewrite what it does not own.
    expect(templateBaselines({ fileHashes: old } as never, target)).toEqual({ ...old, 'README.md': target['README.md'] })
  })

  // #1387 — a repository where the harness writes no scan (the project runs its own, or kept it): the refresh neither adds the scan files the
  // project removed nor rewrites the ones it kept. Left out of the comparison there, and only there.
  describe('the scan of a repository the harness left alone (#1387)', () => {
    const WORKFLOW = '.github/workflows/dependency-security.yml'
    const SCRIPT = 'scripts/saasfoundry/dependency-scan.cjs'
    const template = { [SCRIPT]: hashFileContent('script v1\n'), [WORKFLOW]: hashFileContent('workflow v1\n'), 'README.md': hashFileContent('readme\n') }
    const target = { [SCRIPT]: hashFileContent('script v2\n'), [WORKFLOW]: hashFileContent('workflow v2\n'), 'README.md': hashFileContent('readme v2\n') }
    const updatesOf = (refused: string[], current: Record<string, string>) => {
      const comparable = comparableTemplateHashes(template, current, target, refused)
      return computeFileUpdates(comparable.baseHashes, comparable.currentHashes, comparable.targetHashes)
    }

    it('does not add the files the project removed', () => {
      const removed = { 'README.md': template['README.md'] }
      expect(updatesOf([], removed).map((update) => update.path)).toEqual(expect.arrayContaining([SCRIPT, WORKFLOW]))
      expect(updatesOf(['.'], removed)).toEqual([{ path: 'README.md', action: 'update' }])
    })

    it('does not rewrite, conflict or remove the files the project kept', () => {
      const edited = { ...template, [WORKFLOW]: hashFileContent('workflow edited\n') }
      expect(updatesOf(['.'], edited)).toEqual([{ path: 'README.md', action: 'update' }])
      expect(updatesOf(['.'], template)).toEqual([{ path: 'README.md', action: 'update' }])
    })

    it('leaves the policy file of the repository out as well, and keeps refreshing the repositories it did not refuse', () => {
      const withPolicy = {
        'security/dependencies.json': hashFileContent('policy\n'),
        'apps/acme-web/security/dependencies.json': hashFileContent('policy\n'),
        'apps/acme-web/scripts/saasfoundry/dependency-scan.cjs': hashFileContent('script v1\n')
      }
      const tracked = { ...template, ...withPolicy }
      const next = { ...target, ...withPolicy, 'apps/acme-web/scripts/saasfoundry/dependency-scan.cjs': hashFileContent('script v2\n'), 'security/dependencies.json': hashFileContent('new policy\n') }
      const comparable = comparableTemplateHashes(tracked, tracked, next, ['.'])
      expect(Object.keys(comparable.targetHashes)).not.toContain('security/dependencies.json')
      expect(computeFileUpdates(comparable.baseHashes, comparable.currentHashes, comparable.targetHashes).map((update) => update.path)).toEqual(
        expect.arrayContaining(['apps/acme-web/scripts/saasfoundry/dependency-scan.cjs', 'README.md'])
      )
    })

    it('refuses the scan of one repository of a multirepo and not the other', () => {
      const api = (path: string) => `apps/acme-api/${path}`
      const web = (path: string) => `apps/acme-web/${path}`
      const base = { [api(SCRIPT)]: hashFileContent('v1\n'), [web(SCRIPT)]: hashFileContent('v1\n') }
      const next = { [api(SCRIPT)]: hashFileContent('v2\n'), [web(SCRIPT)]: hashFileContent('v2\n') }
      const comparable = comparableTemplateHashes(base, base, next, ['apps/acme-api'])
      expect(computeFileUpdates(comparable.baseHashes, comparable.currentHashes, comparable.targetHashes)).toEqual([{ path: web(SCRIPT), action: 'update' }])
    })

    it('changes nothing when no repository is refused', () => {
      expect(comparableTemplateHashes(template, template, target)).toEqual(comparableTemplateHashes(template, template, target, []))
    })
  })

  it('keeps the shared agent adapter baselines the previous manifest recorded', () => {
    const manifest = { fileHashes: { 'AGENTS.md': hashFileContent('adopted adapter\n') } } as never

    expect(templateBaselines(manifest, { 'AGENTS.md': hashFileContent('fresh adapter\n'), 'README.md': hashFileContent('readme\n') })).toEqual({
      'AGENTS.md': hashFileContent('adopted adapter\n'),
      'README.md': hashFileContent('readme\n')
    })
  })
})
