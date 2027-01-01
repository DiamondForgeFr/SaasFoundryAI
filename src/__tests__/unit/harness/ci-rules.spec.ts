import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join, resolve } from 'path'

import { CI_RULES_END, CI_RULES_START, ciRulesBlockOf } from '../../../ci/agent-rules'
import { GENERATED_REGION_END, GENERATED_REGION_START, installAgentInstructions, planAgentInstructions, previewPlannedAgentInstructions } from '../../../harness/agent-instructions'
import { CI_RULES_DIRECTORY, renderCiRulesDocuments } from '../../../harness/ci-rules'

// #1418 (FR-CIP-004, AC-2) — `sf agents refresh` writes the block of the AI testing status for the placement the manifest records, in the
// project's own document and in the shared copy, and leaves the rest of the document alone. The text is `agent-rules.spec.ts`; this is the
// path from the manifest to the files.

const REPO_ROOT = resolve(__dirname, '../../../..')
const SOLO = 'scaffolds/skills-templates/workflow/statuses-solo/3-ai-testing.md'
const TEAM = 'scaffolds/skills-templates/workflow/statuses/4-ai-testing.md'
const SOLO_DOC = `${CI_RULES_DIRECTORY}/3-ai-testing.md`
const TEAM_DOC = `${CI_RULES_DIRECTORY}/4-ai-testing.md`
const SHARED_SOLO_DOC = '.agents/skills/sf-workflow/statuses/3-ai-testing.md'

const github = { ci: { placement: { prReady: 'github' } } }
const flat = (text: string): string => text.replace(/\s+/g, ' ')

describe('the AI testing status follows the placement (#1418)', () => {
  let root: string
  const put = async (path: string, content: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  const get = (path: string) => readFile(join(root, path), 'utf8')
  const template = (path: string) => readFile(join(REPO_ROOT, path), 'utf8')

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-ci-rules-'))
    // a scaffolded project: its instructions carry the generated region, which makes AGENTS.md the source
    await put('AGENTS.md', `# Project\n\n${GENERATED_REGION_START}\n${GENERATED_REGION_END}\n`)
    await put('.claude/skills/sf-workflow/SKILL.md', '---\nname: sf-workflow\ndescription: Workflow\n---\n# Workflow\n')
    await put(SOLO_DOC, await template(SOLO))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  describe('renderCiRulesDocuments', () => {
    it('finds the installed document current when the project places the check on this computer, or records nothing', async () => {
      for (const manifest of [undefined, {}, { ci: { placement: { prReady: 'local' } } }]) {
        const render = await renderCiRulesDocuments(root, manifest)
        expect(render.documents).toHaveLength(1)
        expect(render.documents[0]).toMatchObject({ path: SOLO_DOC, stale: false })
        expect(render.documents[0].content.equals(render.documents[0].current)).toBe(true)
        expect(render.warnings).toEqual([])
      }
    })

    it('renders the placement of a check on GitHub into the block, and nothing else of the document', async () => {
      const original = await get(SOLO_DOC)
      const { documents } = await renderCiRulesDocuments(root, github)
      expect(documents[0].stale).toBe(true)
      const rendered = documents[0].content.toString('utf8')
      expect(flat(ciRulesBlockOf(rendered)!)).toContain('6. **Wait for the pull-request-ready check on GitHub**')
      expect(rendered.slice(0, rendered.indexOf(CI_RULES_START))).toBe(original.slice(0, original.indexOf(CI_RULES_START)))
      expect(rendered.slice(rendered.indexOf(CI_RULES_END))).toBe(original.slice(original.indexOf(CI_RULES_END)))
    })

    it('brings the default back when the placement does, so the document is never anything but the render of the placement', async () => {
      await put(SOLO_DOC, (await renderCiRulesDocuments(root, github)).documents[0].content.toString('utf8'))
      const { documents } = await renderCiRulesDocuments(root, { ci: { placement: { prReady: 'local' } } })
      expect(documents[0].stale).toBe(true)
      expect(documents[0].content.toString('utf8')).toBe(await template(SOLO))
    })

    it('renders the Team document too, with its own words, when it is installed', async () => {
      await put(TEAM_DOC, await template(TEAM))
      const { documents } = await renderCiRulesDocuments(root, github)
      expect(documents.map((document) => document.path)).toEqual([SOLO_DOC, TEAM_DOC])
      expect(flat(documents[1].content.toString('utf8'))).toContain('`create-pr` (without `--draft`), `ready-pr` and the move to **Human Testing** refuse a head whose checks are not green')
    })

    it('leaves a document with no block alone, and says so only when the placement is not the default one', async () => {
      await put(SOLO_DOC, '# STATUS: AI Testing\n\n6. **Run the heavy local validation**\n')
      expect(await renderCiRulesDocuments(root, {})).toEqual({ documents: [], warnings: [] })
      const { documents, warnings } = await renderCiRulesDocuments(root, github)
      expect(documents).toEqual([])
      expect(warnings).toEqual([`${SOLO_DOC}: no placement block, so it cannot follow ci.placement; run sf update to bring it.`])
    })

    it('reads nothing through a link and nothing that is not a file', async () => {
      await rm(join(root, SOLO_DOC))
      await put('elsewhere.md', await template(SOLO))
      await symlink(join(root, 'elsewhere.md'), join(root, SOLO_DOC))
      expect((await renderCiRulesDocuments(root, github)).documents).toEqual([])
      await rm(join(root, SOLO_DOC))
      await mkdir(join(root, SOLO_DOC))
      expect((await renderCiRulesDocuments(root, github)).documents).toEqual([])
    })

    it('finds nothing in a project that installed no workflow skill', async () => {
      await rm(join(root, '.claude'), { recursive: true })
      expect(await renderCiRulesDocuments(root, github)).toEqual({ documents: [], warnings: [] })
    })
  })

  describe('the refresh', () => {
    const refresh = (manifest: Record<string, unknown>, fileHashes?: Record<string, string>) => installAgentInstructions({ targetPath: root, agents: ['codex'], manifest: { ...manifest, fileHashes } })

    it('writes the render into the project document and into the shared copy, which is what AC-2 asks of a refresh', async () => {
      const first = await refresh({})
      expect(await get(SHARED_SOLO_DOC)).toBe(await template(SOLO))
      const report = await refresh(github, first.fileHashes)
      expect(report.written).toEqual(expect.arrayContaining([SOLO_DOC, SHARED_SOLO_DOC]))
      expect(report.conflicts).toEqual([])
      for (const path of [SOLO_DOC, SHARED_SOLO_DOC]) expect(flat(await get(path))).toContain('6. **Wait for the pull-request-ready check on GitHub**')
      expect(await get(SOLO_DOC)).toBe(await get(SHARED_SOLO_DOC))
      // the document is the project's: it holds no baseline, the shared copy does
      expect(report.fileHashes[SOLO_DOC]).toBeUndefined()
      expect(report.fileHashes[SHARED_SOLO_DOC]).toEqual(expect.any(String))
    })

    it('writes nothing for a placement the document already says, and the next refresh is quiet', async () => {
      const first = await refresh(github)
      const second = await refresh(github, first.fileHashes)
      expect(second.written.filter((path) => path.includes('3-ai-testing'))).toEqual([])
      expect(second.conflicts).toEqual([])
    })

    it('goes back to the template text when the placement goes back, in both copies', async () => {
      const first = await refresh(github)
      const second = await refresh({ ci: { placement: { prReady: 'local' } } }, first.fileHashes)
      expect(second.written).toEqual(expect.arrayContaining([SOLO_DOC, SHARED_SOLO_DOC]))
      expect(await get(SOLO_DOC)).toBe(await template(SOLO))
      expect(await get(SHARED_SOLO_DOC)).toBe(await template(SOLO))
    })

    it('leaves what the developer wrote outside the block, in the document and in its shared copy', async () => {
      const first = await refresh({})
      const edited = (await get(SOLO_DOC)).replace('# STATUS: AI Testing', '# STATUS: AI Testing\n\nOur own rule: ask the lead first.')
      await put(SOLO_DOC, edited)
      const report = await refresh(github, first.fileHashes)
      expect(await get(SOLO_DOC)).toContain('Our own rule: ask the lead first.')
      expect(await get(SOLO_DOC)).toContain('6. **Wait for the pull-request-ready check on GitHub**')
      expect(await get(SHARED_SOLO_DOC)).toContain('Our own rule: ask the lead first.')
      expect(report.conflicts).toEqual([])
    })

    it('says in the plan which document the refresh rewrites, and a preview lists it as an update', async () => {
      await refresh({})
      const plan = await planAgentInstructions({ targetPath: root, agents: ['codex'], manifest: github })
      expect(plan.files.find((file) => file.path === SOLO_DOC)).toMatchObject({ merge: true })
      const preview = await previewPlannedAgentInstructions(root, plan, {})
      expect(preview.update).toContain(SOLO_DOC)
    })

    it('renders nothing for an adoption, which only references the project own instructions', async () => {
      const plan = await planAgentInstructions({ targetPath: root, agents: ['codex'], manifest: github, referenceOnly: true })
      expect(plan.files.map((file) => file.path)).not.toContain(SOLO_DOC)
    })
  })
})
