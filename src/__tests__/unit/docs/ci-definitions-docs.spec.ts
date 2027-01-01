import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { load } from 'js-yaml'

import { readValidationWorkflowTemplate, renderValidationWorkflow } from '../../../builders/impact-validation'
import { generateCiDefinitions } from '../../../ci/generate'
import type { CiWorkflowPlan } from '../../../ci/workflow-plan'
import { hashFileContent } from '../../../utils'

// #1419 (FR-CIP-005) — the CI definitions are documented where a person looks for them, in English and in French: the page of `sf ci`, the page of
// the GitHub integration and the guide of the impact-aware validation. The example a person reads is the output of the command, and the names the
// pages give (the job, the sidecar, the condition on forks, the wait) are the ones of the workflow and of the code.

const root = path.resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(path.resolve(root, file), 'utf8')
const flat = (file: string) => read(file).replace(/\s+/g, ' ')

const LOCAL_CI = { resources: { github: {}, local: {} }, policy: { mode: 'fixed', resource: 'local' }, placement: { agentTests: 'local', prReady: 'local', nightly: 'local', release: 'local' } }
const LOCAL_PLAN: CiWorkflowPlan = {
  places: { prReady: { type: 'elsewhere', resource: 'local' }, nightly: { type: 'elsewhere', resource: 'local' }, release: { type: 'elsewhere', resource: 'local' } },
  localStatuses: ['AI testing / Local CI']
}

describe.each([
  {
    name: 'the CLI page of sf ci',
    file: 'docs/cli/sf-ci.md',
    heading: '## Definitions',
    github: 'docs/workflow/github-integration.md',
    guide: 'docs/guide/impact-aware-validation.md',
    link: '/cli/sf-ci#definitions',
    words: { unread: 'treated as public', poll: 'every 30 seconds', link: 'symbolic link' }
  },
  {
    name: 'the French CLI page of sf ci',
    file: 'docs/fr/cli/sf-ci.md',
    heading: '## Définitions',
    github: 'docs/fr/workflow/github-integration.md',
    guide: 'docs/fr/guide/impact-aware-validation.md',
    link: '/fr/cli/sf-ci#definitions',
    words: { unread: 'traitée comme publique', poll: 'toutes les 30 secondes', link: 'lien symbolique' }
  }
])('$name', ({ file, heading, github, guide, link, words }) => {
  const page = read(file)
  const text = flat(file)

  it('has a section for the definitions and the verb in its usage and its table', () => {
    expect(page).toContain(`\n${heading}\n`)
    expect(page).toContain('sf ci generate [--dry-run] [--json]')
    expect(page).toMatch(/\| `generate`\s+\|/)
  })

  it('names the job, the sidecar, the condition on forks and the wait, as the workflow and the code have them', async () => {
    const template = await readValidationWorkflowTemplate()
    const workflow = load(renderValidationWorkflow(template, { profile: 'monorepo', mainBranch: 'main', plan: LOCAL_PLAN })) as { jobs: Record<string, { name: string }> }
    expect(text).toContain(`\`${workflow.jobs.local_statuses.name}\``)
    expect(text).toContain('github.event.pull_request.head.repo.fork')
    expect(text).toContain('.github/workflows/test.yml.saasfoundry.new')
    expect(text).toContain('80 minutes')
    expect(template).toContain('80 * 60 * 1000')
    for (const state of ['outdated', 'current', 'refused', 'none']) expect(text).toContain(`"${state}"`)
  })

  it('says what never leaves GitHub-hosted runners, and what a self-hosted runner is refused for', () => {
    for (const word of ['workflow_dispatch', 'merge queue', 'self-hosted', '`.molten/project.json`']) expect(text).toContain(word)
  })

  // what the review of the first delivery asked the pages to say (#1419): the lines are the ones of the code, so the page and the command cannot part
  it('says what the generation does not trust: an unread visibility, the status anyone can post, the jobs the list leaves out, a link', () => {
    expect(text).toContain(words.unread)
    expect(text).toContain(words.poll)
    expect(text).toContain('`statuses: write`')
    expect(text).toContain('`sf workflow set-local-ci --from-molten`')
    expect(text).toContain('"lentMachine": true')
    expect(text).toContain(words.link)
    expect(text).toContain('Apply these template updates now?')
    expect(text).toContain('`sf ci generate --dry-run`')
  })

  it('shows the output of the command: the example is what it prints for a project on this computer', async () => {
    const example = /```text\n(CI definitions, from the placement[\s\S]*?)\n```/.exec(page)
    expect(example).not.toBeNull()
    const dir = await mkdtemp(path.join(tmpdir(), 'sf-docs-definitions-'))
    try {
      const template = await readValidationWorkflowTemplate()
      const legacy = renderValidationWorkflow(template, { profile: 'monorepo', mainBranch: 'master', workingBranch: 'develop', workflow: { workingBranch: 'develop' } })
      await mkdir(path.join(dir, '.github/workflows'), { recursive: true })
      await writeFile(path.join(dir, '.github/workflows/test.yml'), legacy)
      await writeFile(
        path.join(dir, '.saasfoundry.json'),
        JSON.stringify({
          version: '1.6.0',
          manifestVersion: 5,
          structure: 'monorepo',
          projectName: 'shop',
          mainBranch: 'master',
          workflow: { tool: 'none', workingBranch: 'develop' },
          ci: LOCAL_CI,
          fileHashes: { '.github/workflows/test.yml': hashFileContent(legacy) }
        })
      )
      const output: string[] = []
      await generateCiDefinitions({ root: dir, options: {} }, { out: (line) => output.push(line) })
      expect(output.join('\n').split('\n').slice(0, 7).join('\n')).toBe(example![1])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('is told from the pages that explain the gate and the validation, which link to it', () => {
    expect(flat(github)).toContain(link)
    expect(flat(github)).toContain('CI / Local statuses')
    expect(flat(guide)).toContain(link)
  })
})
