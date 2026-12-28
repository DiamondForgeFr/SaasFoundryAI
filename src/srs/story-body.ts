import { createHash } from 'node:crypto'

import { STORY_HEADINGS, StorySection, storyTicketSections } from '../builders/srs/templates/tickets/story.tpl'
import { Complexity, isComplexity } from '../builders/srs/types'
import { nestedCodeLines, plainCodeLines } from './code-lines'
import { StoryFromPages } from './spawn/story-spec'

// The body of a Story, as a model (#1057). Spawn writes a Story from an FR page; once the FR is amended, `sf srs resync-story`
// has to say which parts of the body still are what the SRS proposed and which the developer has touched since. The body is read
// as a preamble and its level-2 sections; the sections whose text derives from the FR are the managed ones, everything else is
// the developer's and stays where it is. A marker, the last line of the body, records the hash of what the SRS last proposed for
// each managed part: a part whose text still hashes to it has not been touched.

/** The sections whose text derives from the FR page. `Dependencies` is the developer's: spawn writes a placeholder and nothing else ever fills it. */
export const MANAGED_KEYS = ['objective', 'context', 'scope', 'criteria', 'specs', 'constraints', 'design'] as const
export type ManagedKey = (typeof MANAGED_KEYS)[number]
export type FieldKey = 'title' | ManagedKey

const FIELD_KEYS: FieldKey[] = ['title', ...MANAGED_KEYS]

/** Line endings, trailing spaces and the blank edges are not content: GitHub's web editor writes CRLF. */
export function canon(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .trim()
}

/** The first 8 hex digits of the sha256 of the canonical text. */
export function hashOf(text: string): string {
  return createHash('sha256').update(canon(text)).digest('hex').slice(0, 8)
}

// ── The sync marker ──────────────────────────────────────────────────────────────────────────────

export interface StoryMarker {
  frId: string
  /** The hash of the text the SRS last proposed for each field, which is not always the text the body holds. */
  hashes: Partial<Record<FieldKey, string>>
  /** The complexity the SRS last proposed; absent when it proposed none. */
  complexity?: Complexity
}

const MARKER_LINE = /^<!--\s*sf-srs-story:\s*(\S+)((?:\s+[a-z]+=\S+)*)\s*-->$/
const HASH = /^[0-9a-f]{8}$/

export function formatMarker(marker: StoryMarker): string {
  const hashes = FIELD_KEYS.filter((key) => marker.hashes[key]).map((key) => `${key}=${marker.hashes[key]}`)
  return `<!-- sf-srs-story: ${[marker.frId, ...hashes, `complexity=${marker.complexity ?? '-'}`].join(' ')} -->`
}

export function parseMarker(line: string): StoryMarker | undefined {
  const match = MARKER_LINE.exec(line.trim())
  if (!match) return undefined
  const marker: StoryMarker = { frId: match[1].toUpperCase(), hashes: {} }
  for (const pair of match[2].trim().split(/\s+/).filter(Boolean)) {
    const [name, value] = pair.split('=')
    if (name === 'complexity') {
      if (isComplexity(value)) marker.complexity = value
    } else if ((FIELD_KEYS as string[]).includes(name) && HASH.test(value)) {
      marker.hashes[name as FieldKey] = value
    }
  }
  return marker
}

/** The start of a line that opens a block which would not come back as it is typed, or would take what follows it: it is never cut from a marker. */
const OPENS_BLOCK = /^(?:[*+](?: |$)|[>#|]|`{3}|~{3}|-{3})/

/**
 * A marker with words on its line, for a tool that shows it as text (#1579). In Jira it is the last line of a Story, and the caret goes to its
 * end: what a person types there goes on the marker's own line. The rule that tells such a marker from one a sentence quotes:
 * - a line that is only a marker is the marker, and then no other line is read for one;
 * - else it is the last line, out of code, lists, quotes and tables, that starts or ends with a marker. With words on both sides of it, and so
 *   between backticks, it is a quotation.
 */
function parseTypedMarker(line: string): { marker: StoryMarker; words: string } | undefined {
  const [, before, quoted, after] = /^(.*?)(<!--\s*sf-srs-story:\s*[^\s<>]+(?:\s+[a-z]+=[^\s<>]+)*\s*-->)(.*)$/.exec(line) ?? []
  const marker = quoted === undefined ? undefined : parseMarker(quoted)
  if (!marker || (before.trim() !== '' && after.trim() !== '')) return undefined
  const words = (before.trim() === '' ? after : before).trim()
  // An indented line belongs to an item, and so does one that starts with its dash or its number
  const inside = /^(?: |- |\d{1,9}\. )/.test(line)
  return inside || OPENS_BLOCK.test(words) ? undefined : { marker, words }
}

// ── The body ─────────────────────────────────────────────────────────────────────────────────────

export interface BodySection {
  heading: string
  /** What follows the heading line, as the ticket holds it. */
  text: string
}

export interface ParsedBody {
  /** What comes before the first level-2 heading. */
  preamble: string
  sections: BodySection[]
  marker?: StoryMarker
  /** The heading of the section that words typed beside or below the marker are read in, for a tool with its own text form. */
  belowMarker?: string
}

function trimBlankLines(lines: string[]): string {
  let start = 0
  let end = lines.length
  while (start < end && lines[start].trim() === '') start++
  while (end > start && lines[end - 1].trim() === '') end--
  return lines.slice(start, end).join('\n')
}

/**
 * Reads a body as a preamble and its level-2 sections. A `## ` inside a code fence starts no section, and the marker line,
 * wherever it stands outside a fence, is taken out of the text and returned apart. The ticket's own line endings are dropped.
 *
 * `ownForm`: for a tool that gives a text back in a form of its own (#1579). A fence is then seen behind a list marker too: the hashes on
 * GitHub were made without. And blank lines never follow each other in it. What is typed
 * below the marker is then joined to the section above by one blank line, as the tool gives it back once it is written: with the ones
 * the marker leaves, its hash would change between two runs, and the same comment would be posted twice. GitHub keeps every blank line
 * it is sent, so its hash does not move, and there nothing is joined.
 */
export function parseStoryBody(body: string, ownForm = false): ParsedBody {
  const preamble: string[] = []
  const sections: Array<{ heading: string; lines: string[] }> = []
  let marker: StoryMarker | undefined
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const code = lines.map(ownForm ? nestedCodeLines() : plainCodeLines())
  const typedOn = ownForm && !lines.some((line, at) => !code[at] && parseMarker(line)) ? lines.map((line, at) => !code[at] && parseTypedMarker(line) !== undefined).lastIndexOf(true) : -1
  let cut = false
  let below = false
  let belowMarker: string | undefined
  for (const [at, read] of lines.entries()) {
    let line = read
    if (at === typedOn) {
      const typed = parseTypedMarker(line)!
      marker = typed.marker
      below = true
      line = typed.words
    } else if (!code[at]) {
      const found = parseMarker(line)
      if (found) {
        marker = found
        cut = ownForm
        below = ownForm
        continue
      }
      const heading = /^##(?!#)[ \t]+(.*\S)[ \t]*$/.exec(line)
      if (heading) {
        sections.push({ heading: heading[1], lines: [] })
        below = false
        continue
      }
    }
    const into = sections.length > 0 ? sections[sections.length - 1].lines : preamble
    if (cut && line.trim() === '' && (into.length === 0 || into[into.length - 1].trim() === '')) continue
    cut = false
    into.push(line)
    if (below && line.trim() !== '') belowMarker ??= sections[sections.length - 1]?.heading
  }
  return {
    preamble: trimBlankLines(preamble),
    sections: sections.map((section) => ({ heading: section.heading, text: trimBlankLines(section.lines) })),
    marker,
    ...(belowMarker !== undefined ? { belowMarker } : {})
  }
}

export function renderStoryBody(parsed: ParsedBody): string {
  const parts: string[] = []
  if (parsed.preamble) parts.push(parsed.preamble)
  for (const section of parsed.sections) parts.push(section.text ? `## ${section.heading}\n\n${section.text}` : `## ${section.heading}`)
  if (parsed.marker) parts.push(formatMarker(parsed.marker))
  return parts.join('\n\n')
}

const sameText = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

function keyOfHeading(heading: string): ManagedKey | undefined {
  return MANAGED_KEYS.find((key) => sameText(STORY_HEADINGS[key], heading))
}

// ── What the SRS says now ────────────────────────────────────────────────────────────────────────

/** A section as the SRS writes it, and `held`, the text the ticket tool will give back for it, when that is another one (#1579, `held-text.ts`). */
export interface FreshSection extends StorySection {
  held?: string
}

/** What a section is compared with and hashed as: a ticket is only ever read as its tool gives it back. */
const heldOf = (section: FreshSection): string => section.held ?? section.content

/**
 * A title as Jira takes it, which is one line with no invisible character: the rule of `jira_read_title` in the Jira adapter, and the
 * two change together (held-text.spec.ts compares them).
 */
export function plainTitle(title: string): string {
  const seen = (code: number): boolean =>
    code >= 32 &&
    (code < 127 || code > 159) &&
    ![0x61c, 0xfeff].includes(code) &&
    !(code >= 0xe0000 && code <= 0xe007f) &&
    (code < 0x200b || [0x200c, 0x200d].includes(code) || (code > 0x200f && code < 0x202a) || (code > 0x202e && code < 0x2066) || code > 0x2069)
  return [...title.replace(/[\t\n\r\v\f\u2028\u2029]+/g, ' ')]
    .filter((char) => seen(char.codePointAt(0)!))
    .join('')
    .replace(/^ +| +$/g, '')
}

/** A Story as the SRS pages say it now: its title, its sections and the complexity of its FR. */
export interface FreshStory {
  frId: string
  title: string
  /** The title as the ticket tool gives it back, for a tool that gives texts back in a form of its own. Both titles are then compared in that form. */
  heldTitle?: string
  sections: FreshSection[]
  complexity?: Complexity
}

export function freshStory(frId: string, story: StoryFromPages): FreshStory {
  return { frId: frId.toUpperCase(), title: story.title, sections: storyTicketSections(story.spec), complexity: story.complexity }
}

/** What the marker of a Story holds when it is written from `fresh`: the hash of each field, and the level proposed. */
export function markerOf(fresh: FreshStory, complexity: Complexity | undefined = fresh.complexity): StoryMarker {
  const hashes: Partial<Record<FieldKey, string>> = { title: hashOf(fresh.heldTitle ?? fresh.title) }
  for (const section of fresh.sections) if (section.key !== 'dependencies') hashes[section.key] = hashOf(heldOf(section))
  return { frId: fresh.frId, hashes, ...(complexity ? { complexity } : {}) }
}

/** The body spawn files: the sections the template writes, then the marker. */
export function appendStoryMarker(body: string, marker: StoryMarker): string {
  return `${body}\n\n${formatMarker(marker)}`
}

// ── What a legacy Story holds ────────────────────────────────────────────────────────────────────

const PLACEHOLDERS: Partial<Record<ManagedKey, string>> = {
  context: '_No UR references yet._',
  criteria: '_No acceptance criteria yet._',
  design: '_No design references yet._'
}

const everyLine = (text: string, accepts: (line: string) => boolean): boolean => {
  const lines = canon(text)
    .split('\n')
    .filter((line) => line.trim() !== '')
  return lines.length > 0 && lines.every(accepts)
}

/**
 * Whether a section reads as the template writes it. A Story spawned before the marker has no record of what the SRS proposed,
 * so a structured section is rewritten only when nothing in it is the developer's; the free text of the Objective and of the
 * Constraints cannot be told apart from an edit, and is rewritten (it is quoted in the comment).
 */
export function isTemplateShaped(key: ManagedKey, text: string): boolean {
  if (canon(text) === PLACEHOLDERS[key]) return true
  switch (key) {
    case 'objective':
    case 'constraints':
      return true
    case 'context':
      return everyLine(text, (line) => /^- \*\*UR-[A-Za-z0-9-]+\*\*( — .*)?$/.test(line))
    case 'design':
      return everyLine(text, (line) => /^- \*\*DS-[A-Za-z0-9-]+\*\*( — .*)?$/.test(line))
    case 'scope':
      return everyLine(text, (line) => /^- \*\*FR-[A-Za-z0-9-]+\*\*( — .*)?$/.test(line))
    case 'specs':
      return everyLine(text, (line) => /^- (FR page|Epic spec): /.test(line))
    case 'criteria': {
      const lines = canon(text).split('\n')
      return lines[0] === '| AC | Criterion | Source FR |' && lines[1] === '| --- | --- | --- |' && lines.slice(2).every((line) => line.startsWith('| '))
    }
  }
}

// ── The sync ─────────────────────────────────────────────────────────────────────────────────────

export type FieldOutcome = 'unchanged' | 'rewrite' | 'held'

export interface FieldResult {
  key: FieldKey
  heading: string
  outcome: FieldOutcome
  /** Why a field is held. */
  reason?: string
  /** What decided: the marker's hash of the last proposal, or, for a Story that has none, the shape of the text. */
  basis?: 'marker' | 'shape'
  /** What the ticket holds now; absent when the section is not on it. */
  current?: string
  /** What the FR page says now. */
  fresh: string
}

export interface SyncOptions {
  /** Why nothing is rewritten (the Story is past Backlog): every field that differs is held with this reason. */
  readOnly?: string
  /** The level to record in the marker: the caller reads the label, which is not in the body. */
  complexity?: Complexity
}

export interface BodySync {
  fields: FieldResult[]
  /** The marker the ticket carries now. */
  marker?: StoryMarker
  /** The title after the sync: the ticket's own when nothing is rewritten. */
  title: string
  /** The body after the sync, in the ticket's own text when nothing is rewritten. */
  body: string
  titleChanged: boolean
  bodyChanged: boolean
}

function decide(
  key: FieldKey,
  current: string,
  fresh: string,
  marker: StoryMarker | undefined,
  options: SyncOptions,
  legacy: () => { rewrite: boolean; reason: string }
): Pick<FieldResult, 'outcome' | 'reason' | 'basis'> {
  if (canon(current) === canon(fresh)) return { outcome: 'unchanged' }
  if (options.readOnly) return { outcome: 'held', reason: options.readOnly }
  const proposed = marker?.hashes[key]
  if (proposed) {
    return hashOf(current) === proposed ? { outcome: 'rewrite', basis: 'marker' } : { outcome: 'held', basis: 'marker', reason: 'edited since the last sync' }
  }
  const shape = legacy()
  return shape.rewrite ? { outcome: 'rewrite', basis: 'shape' } : { outcome: 'held', basis: 'shape', reason: shape.reason }
}

/**
 * Works out what a re-sync does to a Story: for the title and for each managed section, whether it is already what the FR says,
 * rewritten, or held back because someone has written in it. The body it returns keeps the preamble, `Dependencies` and every
 * section the template does not write, in place and in order; a managed section that is absent is never added.
 */
export function syncStoryBody(current: { title: string; body: string }, fresh: FreshStory, options: SyncOptions = {}): BodySync {
  const ownForm = fresh.heldTitle !== undefined
  const parsed = parseStoryBody(current.body, ownForm)
  const marker = parsed.marker
  const fields: FieldResult[] = []

  const titleLegacy = (): { rewrite: boolean; reason: string } => ({
    rewrite: current.title.trim().toUpperCase().startsWith(`${fresh.frId}:`),
    reason: `it does not read "${fresh.frId}: …", the form spawn gives`
  })
  fields.push({
    key: 'title',
    heading: 'Title',
    current: current.title,
    fresh: fresh.title,
    ...decide('title', ownForm ? plainTitle(current.title) : current.title, fresh.heldTitle ?? fresh.title, marker, options, titleLegacy)
  })

  for (const key of MANAGED_KEYS) {
    const heading = STORY_HEADINGS[key]
    const proposed = fresh.sections.find((section) => section.key === key)
    // What is written is the text of the SRS, what is compared is the one the tool gives back: that one has lost links
    const freshText = proposed?.content ?? ''
    const freshHeld = proposed ? heldOf(proposed) : ''
    const found = parsed.sections.filter((section) => sameText(section.heading, heading))
    if (found.length === 0) {
      // A section the ticket lacks is never added; one the FR leaves empty has nothing to say about it
      const empty = canon(freshText) === PLACEHOLDERS[key]
      fields.push(empty ? { key, heading, outcome: 'unchanged', fresh: freshText } : { key, heading, outcome: 'held', reason: 'the section is not on the ticket', fresh: freshText })
    } else if (found.length > 1) {
      fields.push({ key, heading, outcome: 'held', reason: 'the section appears more than once', current: found.map((section) => section.text).join('\n\n'), fresh: freshText })
    } else {
      const text = found[0].text
      fields.push({
        key,
        heading,
        current: text,
        fresh: freshText,
        ...decide(key, text, freshHeld, marker, options, () => (isTemplateShaped(key, text) ? { rewrite: true, reason: '' } : { rewrite: false, reason: 'it holds text the template does not write' }))
      })
    }
  }

  const rewritten = new Map(fields.filter((field) => field.key !== 'title' && field.outcome === 'rewrite').map((field) => [field.key, field.fresh]))
  const titleRewritten = fields[0].outcome === 'rewrite'
  const title = titleRewritten ? fresh.title : current.title

  // Nothing is written past Backlog; a Story with no marker gets one only when something is rewritten in it
  let body = current.body
  if (!options.readOnly) {
    const proposed = markerOf(fresh, options.complexity ?? marker?.complexity)
    // A held field keeps the hash of what the SRS last proposed in it, not of what it says now: a run that only holds then writes
    // nothing, and a developer who reverts an edit finds the section rewritable again.
    for (const field of fields) {
      if (field.outcome !== 'held') continue
      const before = marker?.hashes[field.key]
      if (before) proposed.hashes[field.key] = before
      else delete proposed.hashes[field.key]
    }
    const next: ParsedBody = {
      preamble: parsed.preamble,
      sections: parsed.sections.map((section) => {
        const key = keyOfHeading(section.heading)
        return key && rewritten.has(key) ? { heading: section.heading, text: rewritten.get(key)! } : section
      }),
      marker: marker !== undefined || rewritten.size > 0 || titleRewritten ? proposed : undefined
    }
    body = renderStoryBody(next)
  }

  return { fields, marker, title, body, titleChanged: canon(title) !== canon(current.title), bodyChanged: canon(body) !== canon(current.body) }
}
