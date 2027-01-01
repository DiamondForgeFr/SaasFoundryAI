import { lstat, readFile } from 'fs/promises'
import { join, resolve } from 'path'

import { type CiRulesVariant, ciRulesBlockOf, renderCiRulesBlock, withCiRulesBlock } from '../ci/agent-rules'
import { readCiPlacement } from '../ci/placement'
import { resolvePrReadyGate } from '../ci/pr-ready-gate'
import { localPlatformOf } from '../ci/repo-context'
import { skillsTemplatesPath } from '../types'

/**
 * The AI testing status of the workflow skill follows the placement (#1418, FR-CIP-004). `sf agents refresh` and the refresh of `sf update`
 * render the block between the markers of that document for the placement the manifest records (`src/ci/agent-rules.ts` holds the text), and
 * `sf ci policy set` asks this module whether the document still says what the placement does.
 *
 * The document is the project's own, like the generated region of `AGENTS.md`: only the text between the markers is rewritten, the rest is
 * never read as anything but text, and a document without the markers (a project whose workflow skill predates them) is left as it is. The
 * default block is the one the template of the same document ships, so a project that places the check on this computer reads exactly what
 * a project that never heard of the placement reads.
 */

/** The directory the installed workflow skill keeps its status documents in. */
export const CI_RULES_DIRECTORY = '.claude/skills/sf-workflow/statuses'

/** The two status documents that carry the block, with the template that ships each one's default. */
const CI_RULES_DOCUMENTS: readonly { file: string; template: string; variant: CiRulesVariant }[] = [
  { file: '3-ai-testing.md', template: 'statuses-solo/3-ai-testing.md', variant: 'solo' },
  { file: '4-ai-testing.md', template: 'statuses/4-ai-testing.md', variant: 'team' }
]

export interface CiRulesDocument {
  /** Project-relative path of the installed document. */
  path: string
  mode: number
  /** What is on disk. */
  current: Buffer
  /** What the placement renders. */
  content: Buffer
  /** Whether the block on disk is not what the placement renders. */
  stale: boolean
}

export interface CiRulesRender {
  documents: CiRulesDocument[]
  warnings: string[]
}

/** A project-relative path, read when it is a regular file reached through no link: nothing else is ever a status document. */
async function readRegularFile(root: string, relativePath: string): Promise<{ bytes: Buffer; mode: number } | undefined> {
  const parts = relativePath.split('/')
  let current = resolve(root)
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
      throw error
    })
    if (stat === undefined || stat.isSymbolicLink()) return undefined
    if (index === parts.length - 1) return stat.isFile() ? { bytes: await readFile(current), mode: stat.mode & 0o777 } : undefined
  }
  return undefined
}

/**
 * The status documents of `targetPath` rendered for the placement of `manifest` (the parsed `.saasfoundry.json`, or what stands for it).
 * Nothing is written: a document that already says what the placement does comes back with `stale: false`, and the caller plans only
 * the others. Reading is local: the placement is read against the platform of this computer and asks no network.
 */
export async function renderCiRulesDocuments(targetPath: string, manifest: unknown): Promise<CiRulesRender> {
  const render: CiRulesRender = { documents: [], warnings: [] }
  const reading = readCiPlacement(manifest, { context: { localPlatform: localPlatformOf() } })
  const gate = resolvePrReadyGate(targetPath, manifest, reading)
  // the placement departs from what the template ships, so a document that cannot follow it is worth a word
  const departs = gate.mode === 'forge' || gate.stateIssues.length > 0 || gate.fallback !== undefined || gate.resource !== 'local' || reading.placement.agentTests !== 'local'
  for (const { file, template, variant } of CI_RULES_DOCUMENTS) {
    const path = `${CI_RULES_DIRECTORY}/${file}`
    const installed = await readRegularFile(targetPath, path)
    if (installed === undefined) continue
    const current = installed.bytes.toString('utf8')
    if (ciRulesBlockOf(current) === undefined) {
      // an older document has no block to render: the placement then reaches it with `sf update`, which brings the markers
      if (departs) render.warnings.push(`${path}: no placement block, so it cannot follow ci.placement; run sf update to bring it.`)
      continue
    }
    const shipped = ciRulesBlockOf(await readFile(join(skillsTemplatesPath, 'workflow', template), 'utf8'))
    if (shipped === undefined) throw new Error(`The shipped ${template} has no placement block.`)
    const rendered = withCiRulesBlock(current, renderCiRulesBlock({ gate, agentTests: reading.placement.agentTests, variant }, shipped))
    if (rendered === undefined) continue
    const content = Buffer.from(rendered)
    render.documents.push({ path, mode: installed.mode, current: installed.bytes, content, stale: !content.equals(installed.bytes) })
  }
  return render
}
