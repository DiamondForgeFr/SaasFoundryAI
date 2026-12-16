import { readSrsTicketGate, recordSrsTicketGate, type SrsTicketGateRecord } from '../../harness/agent-support'
import { SrsUsageError } from './args'
import { NoSrsBackendError, parseSrsExempt, srsTicketGateSummary, type SrsExemptKind, type SrsTicketGateState } from '../ticket-gate'

const USAGE = 'sf srs ticket-gate [status] | exempt <bug|internal-task|task...|none> [--json]'

/** What each kind covers, said the way the board CLI classifies a ticket: the developer reads it to choose. */
const MEANING =
  'A bug is a ticket of type issue, or a task created with --complexity bug; an internal task is a task created with --internal (or the nature internal); task is any task. A story and an epic always come from a drafted SRS page. A ticket that drafts the SRS (--drafting new|update) passes whatever this list says: it writes the SRS, and the drafting guards hold it.'

function describe(state: SrsTicketGateState): string {
  const origin = state.source === 'manifest' ? 'recorded in .saasfoundry.json' : 'the default: nothing is recorded in .saasfoundry.json'
  const kinds = state.exempt.length === 0 ? 'no ticket kind' : state.exempt.join(', ')
  return `SRS ticket gate: ${kinds} pass without an SRS page (${origin}). ${MEANING} The CLI records the kind on the ticket (srs-exempt: <kind>).`
}

interface TicketGateIo {
  stdout: (chunk: string) => void
  stderr: (chunk: string) => void
  cwd: string
}

const processIo = (): TicketGateIo => ({ stdout: (chunk) => process.stdout.write(chunk), stderr: (chunk) => process.stderr.write(chunk), cwd: process.cwd() })

/**
 * `sf srs ticket-gate` (#1380): read or record which tickets the board CLI creates without an SRS page on a project
 * with `tools.srs.backend` set. Only this command writes `tools.srs.ticketGate.exempt`; choosing the kinds is the
 * developer's decision, not an agent's. Exit 2 on bad input, 3 on a project without an SRS backend.
 */
export async function runTicketGate(argv: string[], io: TicketGateIo = processIo()): Promise<number> {
  const json = argv.includes('--json')
  const [action = 'status', ...words] = argv.filter((arg) => arg !== '--json')
  if (action !== 'status' && action !== 'exempt') throw new SrsUsageError(`unknown action '${action}': ${USAGE}`)
  if (action === 'status' && words.length > 0) throw new SrsUsageError(`status takes no argument: ${USAGE}`)
  let record: SrsTicketGateRecord | undefined
  if (action === 'exempt') {
    let exempt: SrsExemptKind[]
    try {
      exempt = parseSrsExempt(words)
    } catch (error) {
      throw new SrsUsageError((error as Error).message)
    }
    try {
      record = await recordSrsTicketGate({ targetPath: io.cwd, exempt })
    } catch (error) {
      if (!(error instanceof NoSrsBackendError)) throw error
      io.stderr(`sf srs ticket-gate: ${error.message}\n`)
      return 3
    }
  }
  const state: SrsTicketGateState & { applies: boolean } = record ? { ...record, applies: true } : await readSrsTicketGate(io.cwd)
  if (json) {
    io.stdout(JSON.stringify({ ticketGateVersion: 1, applies: state.applies, exempt: state.exempt, source: state.source, ...(record ? { changed: record.changed } : {}) }, null, 2) + '\n')
    return 0
  }
  io.stdout(
    (state.applies ? describe(state) : 'SRS ticket gate: this project has no SRS backend (tools.srs.backend), so rule 8 does not apply and every ticket is created without an SRS page.') + '\n'
  )
  if (record) io.stdout((record.changed ? `Recorded: ${srsTicketGateSummary(state)}. Commit .saasfoundry.json to share it with the team.` : 'Already recorded; .saasfoundry.json is unchanged.') + '\n')
  return 0
}
