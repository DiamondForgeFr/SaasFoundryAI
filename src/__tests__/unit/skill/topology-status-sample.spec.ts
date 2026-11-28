import { mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { collectStatus } from '../../../status/collect'
import { renderAgentFriendly } from '../../../status/render'

// #1297 — the sf-integration-rules topology guide shows a sample of `sf status`, with the manifest it
// comes from. #1249 changed the workflow line (the preset and its statuses follow the tool) and the
// sample kept the old one for a release. The sample is rendered by the real renderer here, so the next
// change to that line fails this spec instead of leaving every copy of the guide stale.
const ROOT = resolve(__dirname, '../../../..')
const COPIES = {
  template: 'scaffolds/skills-templates/core/sf-integration-rules/topology.md',
  dogfood: '.claude/skills/sf-integration-rules/topology.md',
  agents: '.agents/skills/sf-integration-rules/topology.md'
} as const

const WORKFLOW_LINE = /^- workflow: .*$/gm
const MANIFEST_SAMPLE = /```jsonc\n([\s\S]*?)\n```/

/** The manifest sample of the guide: a jsonc block whose only comments sit on lines of their own. */
function sampleManifest(guide: string): Record<string, unknown> {
  const block = MANIFEST_SAMPLE.exec(guide)?.[1]
  if (!block) throw new Error('topology.md has no jsonc manifest sample')
  return JSON.parse(
    block
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n')
  )
}

describe('the sf status sample of the topology guide (#1297)', () => {
  let root: string

  /** The workflow line `sf status --agent-friendly` prints for the manifest the guide itself shows. */
  async function printedWorkflowLine(manifest: Record<string, unknown>): Promise<string> {
    await writeFile(join(root, '.saasfoundry.json'), JSON.stringify({ generatedAt: '2026-11-28T08:00:00.000Z', ...manifest }, null, 2) + '\n')
    const report = await collectStatus(root, { checkNetwork: false })
    const lines = renderAgentFriendly({ report, preconditions: [] }).match(WORKFLOW_LINE)
    if (lines?.length !== 1) throw new Error(`the renderer printed ${lines?.length ?? 0} workflow lines`)
    return lines[0]
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'sf-topology-sample-')))
  })
  afterEach(async () => rm(root, { recursive: true, force: true }))

  it.each(Object.entries(COPIES))('the %s copy shows the workflow line exactly as the renderer prints it for the sample manifest (%s)', async (_name, file) => {
    const guide = await readFile(join(ROOT, file), 'utf8')
    expect(guide.match(WORKFLOW_LINE)).toEqual([await printedWorkflowLine(sampleManifest(guide))])
  })

  it('shows the same workflow line in the template, the dogfood copy and the .agents copy', async () => {
    const lines = await Promise.all(Object.values(COPIES).map(async (file) => (await readFile(join(ROOT, file), 'utf8')).match(WORKFLOW_LINE)))
    expect(new Set(lines.map((found) => found?.join('\n'))).size).toBe(1)
  })
})
