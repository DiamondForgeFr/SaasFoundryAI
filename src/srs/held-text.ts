import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { CAPABILITIES_TIMEOUT_MS, declaredCommands } from '../security/blocker/ticket/board'
import { installedAdapterPath, LEGACY_UNDECLARED_TOOL } from '../utils/board-adapter-contract'
import { appendStoryMarker, FreshStory, markerOf, parseStoryBody, plainTitle } from './story-body'

// The text of a ticket as its tool gives it back (#1579). GitHub gives back what it was given. Jira holds another format: `* item` comes
// back as `- item`, and a link whose text is its address as the bare address. A hash of the text that was sent would then never match the
// text that is read later, and every Story would look edited. So the hashes of a Story are the ones of the text its tool gives back, while
// the text that is sent stays the one the SRS wrote: what comes back has lost links.

/** Gives the text as the tool of the project will give it back. Throws when the tool can not hold it. */
export interface HeldText {
  (text: string): string
  /** The same for a title, or undefined for a tool that gives every text back as it was. */
  title?: (title: string) => string | undefined
}

/** The tool answered that it can not hold a text as it is. Any other error is a tool that gave no answer, which says nothing of the text. */
export class TextNotHeld extends Error {}

const UNCHANGED: HeldText = (text) => text

/** What the adapter said on stderr when it refused, on one line, or how it ended. */
function refusalOf(error: unknown): string {
  const { stderr, status } = error as { stderr?: unknown; status?: number | null }
  const said =
    typeof stderr === 'string'
      ? stderr
          .split('\n')
          .map((line) => line.trim().replace(/^Error: /, ''))
          .filter(Boolean)
      : []
  if (said.length > 0) return said.join(' ')
  return typeof status === 'number' ? `normal-text exited ${status}` : 'normal-text gave no answer'
}

/** The one place that asks an adapter for the normal form of a text. A file, since a text on the stdin of a child can stall on macOS. */
function normalText(adapter: string): HeldText {
  return (text) => {
    const folder = mkdtempSync(join(tmpdir(), 'sf-held-text-'))
    try {
      const file = join(folder, 'text.md')
      writeFileSync(file, text, { mode: 0o600 })
      return execFileSync('bash', [adapter, 'normal-text', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: CAPABILITIES_TIMEOUT_MS })
    } catch (error) {
      throw (error as { status?: unknown }).status === 2 ? new TextNotHeld(refusalOf(error)) : new Error(refusalOf(error))
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  }
}

/** The text a tool gives back: the text itself for GitHub, with no process started, and for any tool that declares no `normal-text`. */
export function heldTextOf(tool: string | undefined): HeldText {
  if (tool === undefined || tool === 'none' || tool === LEGACY_UNDECLARED_TOOL) return UNCHANGED
  const adapter = resolve(installedAdapterPath('.', tool))
  let normal: HeldText | undefined
  const own = (): HeldText => {
    if (!normal) {
      const answer = execFileSync('bash', [adapter, 'capabilities', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: CAPABILITIES_TIMEOUT_MS })
      const declared = declaredCommands(JSON.parse(answer))
      if (!declared) throw new Error(`the ${tool} adapter declares no contract this command reads`)
      normal = declared.has('normal-text') ? normalText(adapter) : UNCHANGED
    }
    return normal
  }
  return Object.assign((text: string) => own()(text), { title: (title: string) => (own() === UNCHANGED ? undefined : plainTitle(title)) })
}

/**
 * A Story of the SRS whose title and sections also hold the text the tool will give back. `body` is the one spawn sends: a section is read in
 * it, and not alone, by both spawn and the re-sync, or one of them would hash another text than the other.
 *
 * Throws, too, for a text that would swallow what follows it: a block of code that is opened and never closed takes the next sections, the link
 * to the FR page and the marker with it, and the Story could never be found again. GitHub, which gives every text back, is asked nothing.
 */
export function heldFresh(fresh: FreshStory, held: HeldText, body = fresh.sections.map((section) => `## ${section.heading}\n\n${section.content}`).join('\n\n')): FreshStory {
  const heldTitle = held.title?.(fresh.title)
  const given = appendStoryMarker(body, markerOf(fresh))
  const back = held(given)
  if (back === given && heldTitle === undefined) return fresh
  const { sections, marker } = parseStoryBody(back, true)
  const text = (heading: string): string | undefined => sections.find((section) => section.heading === heading)?.text
  const swallowed = fresh.sections.findIndex((section) => text(section.heading) === undefined)
  if (swallowed !== -1 || !marker) {
    const opened = fresh.sections.at(swallowed === -1 ? -1 : Math.max(swallowed - 1, 0))
    throw new TextNotHeld(`its section "${opened?.heading}" opens a block of code (a line of three backticks) that it never closes, and what follows would be part of it: close it in the FR page`)
  }
  return { ...fresh, ...(heldTitle !== undefined ? { heldTitle } : {}), sections: fresh.sections.map((section) => ({ ...section, held: text(section.heading) })) }
}

/**
 * The same for a Story whose body the tool can not hold, and which only gets a comment: each section by itself, and as the SRS wrote it when even
 * that is too much. Nothing is written from it.
 */
export function heldApart(fresh: FreshStory, held: HeldText): FreshStory {
  const alone = (heading: string, content: string): string => {
    try {
      return parseStoryBody(held(`## ${heading}\n\n${content}`), true).sections[0]?.text ?? content
    } catch (error) {
      if (!(error instanceof TextNotHeld)) throw error
      return content
    }
  }
  return { ...fresh, heldTitle: held.title?.(fresh.title) ?? fresh.title, sections: fresh.sections.map((section) => ({ ...section, held: alone(section.heading, section.content) })) }
}

/**
 * The body spawn sends for a Story, whose marker holds the hashes of the sections the tool will give back. The text that is measured has a
 * marker of the same length, so a body the tool takes here is one it takes when it is sent.
 */
export function heldStoryBody(body: string, fresh: FreshStory, held: HeldText): string {
  return appendStoryMarker(body, markerOf(heldFresh(fresh, held, body)))
}
