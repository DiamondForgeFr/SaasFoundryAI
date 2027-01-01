import { showTicket } from '../../../../workflow/ticket-key'
import { AcceptanceCriterion, AmendmentStoryBodySpec, AmendmentStoryFr, DsRef, StoryTicketBodySpec, UrItem } from '../../types'

function bulletList(items: string[] | undefined, placeholder: string): string {
  if (!items || items.length === 0) return `_${placeholder}_`
  return items.map((item) => `- ${item}`).join('\n')
}

function urRefsList(refs: UrItem[] | undefined): string {
  if (!refs || refs.length === 0) return '_No UR references yet._'
  return refs.map((ur) => `- **${ur.id}**${ur.narrative ? ` — ${ur.narrative}` : ''}`).join('\n')
}

function frRefsList(refs: StoryTicketBodySpec['frRefs'], currentFrId: string): string {
  const resolved = refs && refs.length > 0 ? refs : [{ id: currentFrId }]
  return resolved.map((fr) => `- **${fr.id}**${fr.title ? ` — ${fr.title}` : ''}`).join('\n')
}

function acceptanceCriteriaTable(criteria: AcceptanceCriterion[] | undefined): string {
  if (!criteria || criteria.length === 0) return '_No acceptance criteria yet._'
  const header = ['| AC | Criterion | Source FR |', '| --- | --- | --- |']
  // A `|` in a criterion would split the Markdown table cell
  const rows = criteria.map((ac) => `| ${ac.id} | ${ac.text.replace(/\|/g, '\\|').replace(/\n/g, ' ')} | ${ac.sourceFr ?? '—'} |`)
  return [...header, ...rows].join('\n')
}

function dsRefsList(refs: DsRef[] | undefined): string {
  if (!refs || refs.length === 0) return '_No design references yet._'
  return refs.map((ds) => `- **${ds.id}**${ds.title ? ` — ${ds.title}` : ''}`).join('\n')
}

function specReferenceBlock(spec: StoryTicketBodySpec): string {
  const lines: string[] = []
  if (spec.frPageUrl) lines.push(`- FR page: [${spec.fr.id} — ${spec.fr.title}](${spec.frPageUrl})`)
  else lines.push(`- FR page: _Link the FR SRS page here once the spec is published._`)
  if (spec.mainSpecUrl) lines.push(`- Epic spec: [${spec.mainSpecUrl}](${spec.mainSpecUrl})`)
  return lines.join('\n')
}

/** The level-2 headings of a Story body, in the order the template writes them. */
export const STORY_HEADINGS = {
  objective: 'Objective',
  context: 'Context (User Requirements)',
  scope: 'Scope (Functional Requirements)',
  criteria: 'Acceptance Criteria',
  specs: 'Specifications',
  dependencies: 'Dependencies',
  constraints: 'Constraints',
  design: 'Design References'
} as const

export type StorySectionKey = keyof typeof STORY_HEADINGS

export interface StorySection {
  key: StorySectionKey
  heading: string
  /** What follows the heading line. */
  content: string
}

/** The sections of a Story body, each with its text apart from its heading: what `renderStoryTicketBody` joins, and what a re-sync compares (#1057). */
export function storyTicketSections(spec: StoryTicketBodySpec): StorySection[] {
  const { fr } = spec
  const content: Record<StorySectionKey, string> = {
    objective: fr.description ?? `Implement ${fr.id} — ${fr.title}.`,
    context: urRefsList(spec.urRefs),
    scope: frRefsList(spec.frRefs, fr.id),
    criteria: acceptanceCriteriaTable(spec.acceptanceCriteria),
    specs: specReferenceBlock(spec),
    dependencies: bulletList(spec.dependencies, 'List upstream tickets or services this Story depends on.'),
    constraints: bulletList(spec.constraints, 'List technical or business constraints.'),
    design: dsRefsList(spec.dsRefs)
  }
  return (Object.keys(STORY_HEADINGS) as StorySectionKey[]).map((key) => ({ key, heading: STORY_HEADINGS[key], content: content[key] }))
}

export function renderStoryTicketBody(spec: StoryTicketBodySpec): string {
  return storyTicketSections(spec)
    .map((section) => `## ${section.heading}\n\n${section.content}`)
    .join('\n\n')
}

/**
 * The marker an amendment Story carries (#1445): `inspect-srs-tickets` reads it as `amends`, so the
 * ticket is found again by the amendment it was spawned for, and left out of the FR matching.
 */
export function amendmentMarker(ticket: string): string {
  return `<!-- sf-srs-amendment: ${showTicket(ticket)} -->`
}

/** `SRS amendment #2964 — FR-A, FR-B (+3)`: the ticket, and the first FRs it amends. */
export function amendmentStoryTitle(ticket: string, frIds: string[], listed = 2): string {
  const shown = frIds.slice(0, listed).join(', ')
  return `SRS amendment ${showTicket(ticket)} — ${shown}${frIds.length > listed ? ` (+${frIds.length - listed})` : ''}`
}

/** Every criterion the FR page lists now, with what the amendment did to it; the removed ones are quoted below, since no page holds them. */
function amendedCriteria(entry: AmendmentStoryFr): string[] {
  const marks = new Map(entry.acChanges.filter((change) => change.kind !== 'removed').map((change): [string, string] => [change.id, change.kind]))
  const lines: string[] = []
  if (entry.acceptanceCriteria.length === 0) lines.push('_No acceptance criteria listed on the page._')
  else {
    lines.push('| AC | Criterion | Change |', '| --- | --- | --- |')
    // A `|` in a criterion would split the Markdown table cell
    for (const ac of entry.acceptanceCriteria) lines.push(`| ${ac.id} | ${ac.text.replace(/\|/g, '\\|').replace(/\n/g, ' ')} | ${marks.get(ac.id) ?? '—'} |`)
  }
  const removed = entry.acChanges.filter((change) => change.kind === 'removed')
  if (removed.length > 0) {
    lines.push('', '**Removed criteria** (the page no longer lists them; do not deliver them):')
    for (const change of removed) lines.push(`- ${change.id}${change.was ? ` — "${change.was}"` : ''}`)
  }
  return lines
}

function amendedFr(entry: AmendmentStoryFr): string {
  const lines = [`## ${entry.fr.id} — ${entry.fr.title}`, '', `- FR page: [${entry.fr.id} — ${entry.fr.title}](${entry.frPageUrl})`]
  for (const change of entry.changes) lines.push(`- Amended: ${change}`)
  lines.push('', entry.fr.description ? entry.fr.description : '_The FR page states no description._', '', ...amendedCriteria(entry))
  return lines.join('\n')
}

/**
 * The body of the Story that carries the amendments made for one ticket (#1445). An FR amended
 * after its Story was spawned keeps the text it had then; this Story says what to deliver now. Per
 * FR: its page, what was amended, its description as the page reads today, its criteria with the
 * changed ones marked, and the removed ones quoted.
 */
export function renderAmendmentStoryBody(spec: AmendmentStoryBodySpec): string {
  const sections: string[] = [amendmentMarker(spec.ticket)]
  sections.push(
    `## Objective\n\nDeliver the SRS amendment made for ${showTicket(spec.ticket)}: ${spec.frs.length === 1 ? 'one FR was' : `${spec.frs.length} FRs were`} amended after ${spec.frs.length === 1 ? 'its' : 'their'} Story was spawned. The sections below state what to deliver now; the FR pages are the source of truth.`
  )
  sections.push(`## Scope (Functional Requirements)\n\n${spec.frs.map((entry) => `- **${entry.fr.id}** — ${entry.fr.title}`).join('\n')}`)
  for (const entry of spec.frs) sections.push(amendedFr(entry))
  const links = [...spec.frs.map((entry) => `- FR page: [${entry.fr.id}](${entry.frPageUrl})`), ...(spec.mainSpecUrl ? [`- Version spec: [${spec.mainSpecUrl}](${spec.mainSpecUrl})`] : [])]
  sections.push(`## Specifications\n\n${links.join('\n')}`)
  return sections.join('\n\n')
}
