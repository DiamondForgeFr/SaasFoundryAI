import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { load } from 'js-yaml'

import { lineBranchGlobs } from '../../../lines/ci-branches'
import { renderDependencySecurityWorkflow, resolveSecurityBranches } from '../../../installers/dependency-security'
import { matchesBranchGlob } from '../../helpers/branch-glob'

// #1434 (FR-LINES-003, AC-4): a ticket's pull request targets its line, so the workflows of this repository run on a pull
// request into a release, a milestone or a stream line, the way the workflows it generates do. The branches come from
// the branch patterns of the manifest, never from a literal.

const ROOT = join(__dirname, '../../../..')
const manifest = JSON.parse(readFileSync(join(ROOT, '.saasfoundry.json'), 'utf8')) as {
  mainBranch?: string
  workflow: { workingBranch: string; releaseBranch: string; branchNaming?: unknown }
  fileHashes: Record<string, string>
}
const workflowOf = (file: string) => load(readFileSync(join(ROOT, '.github/workflows', file), 'utf8')) as { on: Record<string, { branches?: string[] }> }

const LINES = lineBranchGlobs(manifest.workflow)
const LINE_BRANCHES = ['rc-1.7.0', 'milestone/1.7.0', 'stream/skylode']

describe('the branches of the lines in the workflows of this repository', () => {
  it('are the globs of the branch patterns of the manifest', () => {
    expect(LINES).toEqual(['rc-*', 'milestone/**', 'stream/**'])
  })

  it('run the tests on a push to, and a pull request or a merge group into, the working branch, the release branch and every line', () => {
    const { on } = workflowOf('test.yml')
    for (const event of ['push', 'pull_request', 'merge_group']) {
      expect(on[event].branches).toEqual([manifest.workflow.releaseBranch, manifest.workflow.workingBranch, ...LINES])
      for (const branch of LINE_BRANCHES) expect(on[event].branches!.some((glob) => matchesBranchGlob(glob, branch))).toBe(true)
    }
  })

  it('run the dependency security scan on a pull request into every line, with the bytes the CLI deposits and the manifest records', async () => {
    const { on } = workflowOf('dependency-security.yml')
    for (const branch of LINE_BRANCHES) expect(on.pull_request.branches!.some((glob) => matchesBranchGlob(glob, branch))).toBe(true)

    const file = readFileSync(join(ROOT, '.github/workflows/dependency-security.yml'), 'utf8')
    expect(file).toBe(await renderDependencySecurityWorkflow(resolveSecurityBranches({ mainBranch: manifest.mainBranch, workflow: manifest.workflow })))
    expect(manifest.fileHashes['.github/workflows/dependency-security.yml']).toBe(createHash('sha256').update(file).digest('hex'))
  })

  it('do not run on the branch of a ticket', () => {
    for (const file of ['test.yml', 'dependency-security.yml']) {
      expect(workflowOf(file).on.pull_request.branches!.some((glob) => matchesBranchGlob(glob, 'feature/1434-line-base-target'))).toBe(false)
    }
  })
})
