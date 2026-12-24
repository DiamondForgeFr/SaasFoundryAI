/**
 * The SRS ticket gate (rule 8 of the workflow skill, #1380). On a project with `tools.srs.backend` set, the workflow
 * script (`create-ticket`, `create-subtask`, `create-epic` of `workflow-cli.sh`, which applies `ticket-rules.sh` before it
 * calls the board adapter, #1543) refuses a ticket that carries a
 * product requirement unless it comes from a drafted SRS page. A ticket that cannot map to an SRS page is one of the
 * kinds below, and the project decides which of them pass without the developer's `--bypass-srs` hatch:
 *
 * - `bug`: type `issue` (the bug report), or a `task` created with `--complexity bug`;
 * - `internal-task`: a `task` created with `--internal`, the `internal` label any session may set (#1455), or with the
 *   developer's `--nature internal` (a harness or dependency upgrade, infrastructure);
 * - `task`: any `task`, whatever its nature. Not exempt by default; a team that does not label the nature widens to it.
 *
 * A story and an epic are never exempt: they hold the product requirements the SRS describes. A ticket that drafts the
 * SRS (`--drafting new|update`, #1455) is no kind of this list: it passes on its own case, whatever the list says,
 * because it writes the SRS page instead of coming from one, and its `srs:*` label puts it under the drafting guards.
 *
 * The value lives in `tools.srs.ticketGate.exempt`, written only by `sf srs ticket-gate`; **absence means the default**
 * (`bug`, `internal-task`), so a project that already runs the harness gets the new behaviour through `sf update`
 * without a manifest change. Optional with a default, so it needs no migration (see .claude/docs/migration-framework.md,
 * "When NOT to add a migration"). The rules of the workflow skill read the same field with the same default.
 */
export const SRS_EXEMPT_KINDS = ['bug', 'internal-task', 'task'] as const
export type SrsExemptKind = (typeof SRS_EXEMPT_KINDS)[number]

export const DEFAULT_SRS_EXEMPT: readonly SrsExemptKind[] = ['bug', 'internal-task']

/** `tools.srs.ticketGate` in `.saasfoundry.json`. */
export interface SrsTicketGate {
  exempt?: SrsExemptKind[]
}

export interface SrsTicketGateState {
  exempt: SrsExemptKind[]
  /** `manifest`: recorded in `.saasfoundry.json`. `default`: nothing is recorded, and absence means bug and internal-task. */
  source: 'manifest' | 'default'
}

/** A project without `tools.srs.backend` has no gate to set (exit code 3, missing manifest configuration). */
export class NoSrsBackendError extends Error {
  constructor() {
    super('this project has no SRS backend (tools.srs.backend): rule 8 does not apply, so there is no ticket gate to set.')
  }
}

export const isSrsExemptKind = (value: unknown): value is SrsExemptKind => (SRS_EXEMPT_KINDS as readonly unknown[]).includes(value)

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The exempt kinds a manifest records, or `undefined` when it records none, or a list this release cannot read (the default applies). */
export function recordedSrsExempt(manifest: unknown): SrsExemptKind[] | undefined {
  const tools = isObject(manifest) ? manifest.tools : undefined
  const srs = isObject(tools) ? tools.srs : undefined
  const gate = isObject(srs) ? srs.ticketGate : undefined
  const exempt = isObject(gate) ? gate.exempt : undefined
  return Array.isArray(exempt) && exempt.every(isSrsExemptKind) ? [...exempt] : undefined
}

/** The effective gate of a manifest: what it records, or the default. */
export function srsTicketGateOf(manifest: unknown): SrsTicketGateState {
  const recorded = recordedSrsExempt(manifest)
  return { exempt: recorded ?? [...DEFAULT_SRS_EXEMPT], source: recorded === undefined ? 'default' : 'manifest' }
}

/** Parse the kinds given to `sf srs ticket-gate exempt`: `none`, or one or more kinds, in the order of `SRS_EXEMPT_KINDS`. */
export function parseSrsExempt(words: readonly string[]): SrsExemptKind[] {
  const usage = `name the kinds that pass without an SRS page: sf srs ticket-gate exempt <${SRS_EXEMPT_KINDS.join('|')}...|none>`
  if (words.length === 0) throw new Error(usage)
  if (words.length === 1 && words[0] === 'none') return []
  const unknown = words.filter((word) => !isSrsExemptKind(word))
  if (unknown.length > 0) throw new Error(`unknown kind ${unknown.map((word) => `'${word}'`).join(', ')}: ${usage}. A story and an epic are never exempt.`)
  return SRS_EXEMPT_KINDS.filter((kind) => words.includes(kind))
}

/** One line, the way `sf status` and `sf srs ticket-gate status` say it. */
export function srsTicketGateSummary(state: SrsTicketGateState): string {
  const kinds = state.exempt.length === 0 ? 'nothing' : state.exempt.join(', ')
  return `ticket gate exempts ${kinds} (${state.source === 'manifest' ? 'recorded' : 'default'}; sf srs ticket-gate)`
}
