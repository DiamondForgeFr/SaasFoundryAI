import { BoardError, type TicketBoard } from './board'
import { BLOCK_BEGIN, BLOCK_END, blocksOf, codeLines, UNBLOCK_BEGIN, UNBLOCK_END } from './body'
import { showTicket } from '../../../workflow/ticket-key'
import type { FoundTicket, TicketId } from './found'

/**
 * One write into the ticket of a shared blocker, for `sf security ticket` (#1523) and `sf security unblock` (#1525): read the ticket as it is now, merge into
 * **that** body what is missing, write it, and read it back. A body is never merged from the copy a search returned, minutes ago: a person who typed in the
 * meantime would lose it. The ticket is checked again before every write, and what is written is checked after it: a concurrent edit that landed over ours is
 * merged again, on top of what the ticket holds then, and the text a person wrote that is gone after the write is named in a warning.
 *
 * What stays open: GitHub does not write a body on the condition that it is still the one that was read, so a text saved by someone else between the read and
 * the write is replaced. It is found out afterwards, from the history of the edits when the forge gives it (`warnLostEdits`), and named. The adapter of a key
 * tool reads the ticket again just before it writes and refuses when it changed (`changed`): the merge is then made again from what it holds.
 */

/** How long after a write the ticket is read once more: a concurrent edit that read the old body saves after ours. */
export const SETTLE_MS = 2_000
/** How many times a write is made before the ticket is said not to hold it. */
export const WRITE_ATTEMPTS = 3

export interface TicketWrite<Added> {
  number: TicketId
  /** The ticket as it was just read (`null`: there is none), when it is one to write to; throws when it is not. */
  accept(current: FoundTicket | null): FoundTicket
  /** The body to write, made from the body just read, whether anything is missing, and what the merge adds. Throws when the two cannot be merged. */
  merge(body: string): { body: string; changed: boolean; added: Added }
  /** Does a body read back hold everything the write was for? */
  holds(body: string): boolean
  /** Throws when the ticket read back is no longer one this write is for. */
  checkBack?(back: FoundTicket): void
  /** A body was saved. */
  saved?(): void
  /** Nobody can say whether a body was saved. */
  uncertain?(): void
  /** What to throw when the tool cannot hold the merged body, or cannot write this ticket without destroying what a person put in it (`kinds`). Nothing was sent. */
  refuse(reason: 'too-large' | 'locked', kinds?: string[]): Error
}

export interface WriteContext {
  board: TicketBoard
  sleep: (ms: number) => Promise<void>
  /** Where what a write replaced is said. */
  warnings: string[]
}

export interface Written<Added> {
  ticket: FoundTicket
  /** What the run meant to add, from the first merge. */
  added: Added
  wrote: boolean
}

/** Throws `BoardError('write')` when the body cannot be written, or does not hold what was written after `WRITE_ATTEMPTS` tries. */
export async function writeTicket<Added>(write: TicketWrite<Added>, context: WriteContext): Promise<Written<Added>> {
  const { board, warnings } = context
  const { number } = write
  let first: { added: Added } | null = null
  let wrote = false
  let unsure = false
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const current = write.accept(await board.read(number))
    const merged = write.merge(current.body)
    first ??= { added: merged.added }
    if (!merged.changed) {
      // the write that got no answer was made
      if (unsure && !wrote) write.saved?.()
      return { ticket: current, added: first.added, wrote: wrote || unsure }
    }
    if ((await board.held(merged.body)) === null) throw write.refuse('too-large')

    try {
      await board.edit(number, merged.body, current.body)
    } catch (error) {
      if (!(error instanceof BoardError)) throw error
      if (error.detail.locked !== undefined) throw write.refuse('locked', error.detail.locked)
      // somebody saved the ticket since it was read, and nothing was sent: what they wrote is read, and merged into
      if (error.detail.changed === true) continue
      if (error.detail.uncertain !== true) throw error
      // the ticket says whether the text is there. One that arrives after that read changes the ticket, and the next write is then refused as `changed`
      unsure = true
      write.uncertain?.()
      await context.sleep(SETTLE_MS)
      continue
    }
    wrote = true
    write.saved?.()
    let back = await board.read(number, { edits: true })
    if (back === null) throw new BoardError('write')
    write.checkBack?.(back)
    warnLostEdits(warnings, number, current, back, merged.body)
    if (!write.holds(back.body)) continue
    // a concurrent edit that read the old body saves after ours: read once more after a moment
    await context.sleep(SETTLE_MS)
    back = await board.read(number)
    if (back === null) throw new BoardError('write')
    write.checkBack?.(back)
    if (!write.holds(back.body)) continue
    const lines = linesOf(back.body)
    if (personsLines(current.body).some((line) => !lines.has(line.replace(/\r$/, '')))) {
      warnings.push(`Text that was in ${showTicket(number)} when this run read it is no longer in it: another edit saved over this one. Check the ticket.`)
    }
    return { ticket: back, added: first.added, wrote }
  }
  throw new BoardError('write')
}

/** The lines of a body that a person wrote: those outside its generated blocks. */
function personsLines(body: string): string[] {
  const lines = body.split('\n')
  const { code } = codeLines(lines)
  const generated = [...blocksOf(lines, code, BLOCK_BEGIN, BLOCK_END), ...blocksOf(lines, code, UNBLOCK_BEGIN, UNBLOCK_END)]
  return lines.filter((line, index) => line.trim() !== '' && !generated.some((block) => index >= block.begin && index <= block.end))
}

const linesOf = (body: string): Set<string> => new Set(body.split('\n').map((line) => line.replace(/\r$/, '')))

/** Two bodies are the same text when they differ by nothing but the line endings and the white space at the end: a forge may store a body that way. */
export const sameBody = (a: string, b: string): boolean => a.replace(/\r\n/g, '\n').trimEnd() === b.replace(/\r\n/g, '\n').trimEnd()

/**
 * A write replaces the whole body with one made from the body read just before it, so a text saved by someone else after that read and before the write is
 * gone. The forge keeps the history of the saves, each with the time of the save and the whole body it wrote. This run's own save is the one that wrote the
 * body it wrote; any other save made from the time of the last change this run read (the forge's times are whole seconds, so the same second counts), whoever
 * made it (a developer and their agent share one account, so the account says nothing), that wrote a line which is neither in the body this run read nor in
 * the ticket now, is found out with one warning: the ticket and the time of the save, and where to look. No account and no text of it is printed. The
 * first save of a ticket is recorded twice by the forge, the second entry holding the body it replaced with the time the ticket was created: that body is the
 * one this run read, so it holds no line of someone else's. Nothing is said when the forge gives no history.
 */
function warnLostEdits(warnings: string[], number: TicketId, read: FoundTicket, back: FoundTicket, written: string): void {
  if (back.edits === null) return
  const before = linesOf(read.body)
  const after = linesOf(back.body)
  const lost = back.edits
    .filter((edit) => edit.at >= read.updatedAt && !sameBody(edit.diff, written))
    .filter((edit) => [...linesOf(edit.diff)].some((line) => line.trim() !== '' && !before.has(line) && !after.has(line)))
    .sort((a, b) => a.at - b.at)[0]
  if (lost === undefined) return
  warnings.push(
    `A text saved in ${showTicket(number)} at ${new Date(lost.at).toISOString()}, after this run read the ticket and before it wrote, was replaced by this write: look at the edit history of the ticket to restore it.`
  )
}
