import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'

import { copy } from 'fs-extra'

import { regenerateInTempDir } from '../../commands/update'
import { projectMultirepoChildManifest } from '../../installers/agent-topology'
import type { SaaSFoundryManifest } from '../../types'
import { manifestOf } from './jira-site-stub'

/**
 * A project as `sf new` generates it, on GitHub Projects with the harness, written in `target` (replaced). `work` is where it is built first. In a multirepo
 * project each app has its own manifest, as its own repository would. A spec that uses it mocks `ora`.
 */
export async function generateProject(work: string, target: string, structure: 'multirepo' | 'monorepo'): Promise<void> {
  const { statuses, issueTypes } = manifestOf('solo').workflow
  const manifest = {
    version: '1.6.0',
    generatedAt: '2026-12-01T00:00:00.000Z',
    structure,
    projectName: 'acme',
    mainBranch: 'main',
    modules: { harness: { version: 5, managed: true }, email: { provider: 'none', version: 1 }, s3Setup: 'manual', dbSetup: 'manual', includeAnalytics: false, advancedSkills: [] },
    workflow: {
      tool: 'github-projects',
      template: 'SaaSFoundry AI Workflow',
      workingBranch: 'develop',
      prTargetBranch: 'develop',
      statuses,
      issueTypes,
      commitFormat: { pattern: 'type(#N): description', requireTicket: true, types: ['feat', 'fix'] }
    }
  } as unknown as SaaSFoundryManifest
  const { tempDir, hashes } = await regenerateInTempDir(manifest, work)
  rmSync(target, { recursive: true })
  await copy(join(tempDir, 'acme'), target)
  rmSync(tempDir, { recursive: true, force: true })
  writeFileSync(join(target, '.saasfoundry.json'), `${JSON.stringify({ ...manifest, fileHashes: hashes }, null, 2)}\n`)
  if (structure === 'monorepo') return
  for (const name of ['api', 'web'] as const) writeFileSync(join(target, `apps/acme-${name}/.saasfoundry.json`), JSON.stringify(projectMultirepoChildManifest(manifest, name), null, 2))
}

/** A workflow template of the user, `with-<tool>`, in the home folder `home`. */
export function saveTemplate(home: string, tool: string, name = `With ${tool}`): void {
  const folder = join(home, '.claude/workflows')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `with-${tool}.json`), JSON.stringify({ name, tool, statuses: manifestOf('solo').workflow.statuses, workingBranch: 'develop', prTargetBranch: 'develop' }))
}
