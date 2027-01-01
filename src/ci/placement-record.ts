import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { mutateProjectManifestSafe } from '../manifest-file'
import type { CiKind, SaaSFoundryManifest } from '../types'
import { isObject, type CiConfigIssue } from './config-issue'
import type { PlacementContext } from './constraints'
import { CI_KINDS } from './kinds'
import { defaultCiBlock, readCiPlacement, type CiPlacementReading } from './placement'
import { readCiResources } from './resources'

/** A run that is an error for the placement commands: the caller prints the message and the remediation, then exits with `exitCode` (1: cannot be used, 2: the CLI said no on purpose). */
export class CiPlacementError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly remediation?: string
  ) {
    super(message)
  }
}

/**
 * `.saasfoundry.json` of a checkout, parsed. A manifest that cannot be read is an error and never a silent default: a placement read from nothing
 * would be shown as if it were the project's own.
 */
export async function readProjectManifest(root: string): Promise<unknown> {
  let text: string
  try {
    text = await readFile(join(root, '.saasfoundry.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new CiPlacementError('there is no .saasfoundry.json in this checkout.', 1, 'Run it from a SaaSFoundryAI project, or create the manifest with sf new.')
    throw new CiPlacementError(`.saasfoundry.json cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`, 1, 'Check its permissions.')
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new CiPlacementError('.saasfoundry.json is not valid JSON.', 1, 'Fix the file, then run the command again.')
  }
}

/**
 * What a failed write says of its cause. The system's own errors carry the path of the file in their message, and a path is the developer's own business (a home
 * folder, a user name): the refusal says the **code** (`EACCES`) and never the message. The writer's own refusals (a manifest that changed while it was written, a
 * transition that must be recovered first) are fixed sentences that name no path, and are said as they are; anything else is an unknown error. A message that holds a
 * path separator, a quote or a brace is never said: a parser quotes the piece of the file it stumbled on.
 */
export function writeFailureCause(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,30}$/.test(code)) return code
  const message = error instanceof Error ? error.message : ''
  return /^[A-Z][^/\\\r\n"'`{}[\]]{5,200}$/.test(message) ? message.replace(/\.$/, '') : 'unknown error'
}

const writeFailure = (error: unknown): CiPlacementError =>
  new CiPlacementError(`.saasfoundry.json was not written (${writeFailureCause(error)}).`, 1, 'Nothing was changed. Run the command again once the cause is gone.')

/**
 * Write the `ci` block of the manifest, and nothing else of it: through the atomic, edit-detecting, locked manifest replacement the other
 * writers use (a technical transition in progress refuses it). Inside the lock the block must still be the one that was previewed: if someone
 * changed it since, nothing is written. Every key outside `ci` is kept as it is. A project is never written with a value the reader refuses: the
 * block the caller passes is the plan's.
 */
export async function recordCiPolicy(params: { root: string; expected: unknown; next: Record<string, unknown>; command?: string }): Promise<void> {
  try {
    await mutateProjectManifestSafe(params.root, (manifest: SaaSFoundryManifest) => {
      if (JSON.stringify(manifest.ci) !== JSON.stringify(params.expected)) {
        throw new CiPlacementError(
          'the ci block of .saasfoundry.json changed since the preview: nothing was written.',
          1,
          `Run ${params.command ?? 'sf ci policy set'} again to see the placement as it is now.`
        )
      }
      return { ...manifest, ci: params.next } as SaaSFoundryManifest
    })
  } catch (error) {
    if (error instanceof CiPlacementError) throw error
    throw writeFailure(error)
  }
}

const sameLabel = (value: unknown, label: string): boolean => isObject(value) && typeof value.label === 'string' && value.label.toLowerCase() === label.toLowerCase()

const BLOCK_FIRST = 'Fix it first, then run the command again (sf workflow validate says what is wrong).'

/**
 * The `ci` block with one machine added or replaced (#1420), and nothing else of it changed: the other machines, `github`, `local`, `needs`, `policy`,
 * `placement` and `overflow` stay as they are, key for key. A block that records no resources gets the ones the default records (GitHub and this
 * computer) beside the machine. The machine replaces the entry of the same label (compared without regard to case) where it stands, so the order of the
 * list, which the placement walks to find where a refused kind goes, is the developer's; a new machine goes last. The block it is given is not changed.
 * The preview and the write build the block with this one function, so that what was shown is what is written.
 */
export function ciBlockWithMachine(current: unknown, label: string, next: Record<string, unknown>): Record<string, unknown> {
  if (!sameLabel(next, label)) throw new CiPlacementError('the machine to record does not carry the label it is recorded under.', 1, 'Record one machine at a time, under its own label.')
  if (current !== undefined && !isObject(current)) throw new CiPlacementError('ci in .saasfoundry.json is not an object, so no machine can be recorded beside it.', 2, BLOCK_FIRST)
  const base = isObject(current) ? current : {}
  const resources = base.resources === undefined ? defaultCiBlock().resources : base.resources
  if (!isObject(resources)) throw new CiPlacementError('ci.resources in .saasfoundry.json is not an object, so no machine can be recorded beside it.', 2, BLOCK_FIRST)
  const machines = resources.machines === undefined ? [] : resources.machines
  if (!Array.isArray(machines)) throw new CiPlacementError('ci.resources.machines in .saasfoundry.json is not a list, so no machine can be recorded in it.', 2, BLOCK_FIRST)
  const at = machines.flatMap((machine, index) => (sameLabel(machine, label) ? [index] : []))
  if (at.length > 1) throw new CiPlacementError('ci.resources.machines in .saasfoundry.json lists this label more than once, so it is not clear which entry to replace.', 2, BLOCK_FIRST)
  const list = at.length === 0 ? [...machines, next] : machines.map((machine, index) => (index === at[0] ? next : machine))
  return { ...base, resources: { ...resources, machines: list } }
}

/**
 * Record one machine in `ci.resources.machines` of the manifest, and nothing else of it. Through the same atomic, edit-detecting, locked writer as the
 * placement, and only when the `ci` block is still the one the developer was shown: `expected` is that block (`undefined` when the manifest records
 * none), and a block that changed since, in any key, writes nothing, because the placement the preview showed would no longer be the one that results.
 *
 * What is written is checked before it is: the entry must read back, through the reader of the block, as exactly the entry given, and the block must
 * not carry an issue it did not carry before. That keeps an address, a host name, a user, a key or a token (a key the manifest never holds), and a
 * value the reader refuses, out of the repository whatever the caller built. The refusal names the keys and never the values.
 */
export async function recordMachine(params: { root: string; label: string; expected: unknown; next: Record<string, unknown> }): Promise<void> {
  try {
    await mutateProjectManifestSafe(params.root, (manifest: SaaSFoundryManifest) => {
      if (JSON.stringify(manifest.ci) !== JSON.stringify(params.expected)) {
        throw new CiPlacementError(
          'the ci block of .saasfoundry.json changed since the preview: nothing was written.',
          1,
          'Run the command again to see the machine and the placement as they are now.'
        )
      }
      const ci = ciBlockWithMachine(manifest.ci, params.label, params.next)
      const known = new Set(readCiResources(manifest).issues.map((issue) => `${issue.path}\n${issue.issue}`))
      const reading = readCiResources({ ci })
      const added = reading.issues.filter((issue) => !known.has(`${issue.path}\n${issue.issue}`))
      const found = reading.machines.find((machine) => machine.label.toLowerCase() === params.label.toLowerCase())
      if (found === undefined || !isDeepStrictEqual(found, params.next) || added.length > 0) {
        throw new CiPlacementError(
          `the machine does not hold, so nothing was written: ${added.length > 0 ? added.map((issue) => issue.issue).join(' ') : 'it does not read back as it is.'}`,
          1,
          'A machine holds a label, a platform, an architecture, whether secrets may go there and a commitment, and never an address, a user, a key or a token.'
        )
      }
      return { ...manifest, ci } as SaaSFoundryManifest
    })
  } catch (error) {
    if (error instanceof CiPlacementError) throw error
    throw writeFailure(error)
  }
}

// ── removing a machine (#1421, FR-CIP-007) ─────────────────────────────────

/** Whether a value is a string that names the label, without regard to case: the way every reference to a machine in the `ci` block is read. */
const namesLabel = (value: unknown, label: string): boolean => typeof value === 'string' && value.toLowerCase() === label.toLowerCase()

/** The places of the `ci` block, besides its own entry, that name a machine: the resource of the policy, the resource of each kind, the target of the overflow. */
export function referencesTo(ci: unknown, label: string): string[] {
  if (!isObject(ci)) return []
  const found: string[] = []
  if (isObject(ci.policy) && namesLabel(ci.policy.resource, label)) found.push('ci.policy.resource')
  if (isObject(ci.placement)) for (const kind of CI_KINDS) if (namesLabel(ci.placement[kind], label)) found.push(`ci.placement.${kind}`)
  if (isObject(ci.overflow) && namesLabel(ci.overflow.to, label)) found.push('ci.overflow.to')
  return found
}

/**
 * What a reading of a block carries that the reading before it did not (#1421): the issues a change adds. A value that does not hold is added when its path and its
 * words are new. **Where the placement stands against the constraints is added when its path is new** (`state`: a kind that no resource can take, a recorded value
 * that is no longer what the policy gives): it is what `sf ci generate` and `sf ci policy set` refuse, and a removal must not leave a project in a state that
 * neither accepts. A kind that had no place before the change and has none after keeps its issue (the same path), which the change did not cause and is not hidden by it;
 * **a kind that has a place after is told apart by the words**: an old issue at its key does not stand for a new one with another reason (a kind that had no place and is
 * given one a constraint refuses, a value that was stale for another reason).
 */
export function addedIssues(before: Pick<CiPlacementReading, 'issues'>, after: Pick<CiPlacementReading, 'issues' | 'placement'>): CiConfigIssue[] {
  const text = (issue: CiConfigIssue): string => `${issue.path}\n${issue.issue}`
  const known = new Set(before.issues.filter((issue) => issue.kind !== 'state').map(text))
  const stoodTexts = new Set(before.issues.filter((issue) => issue.kind === 'state').map(text))
  const stoodPaths = new Set(before.issues.filter((issue) => issue.kind === 'state').map((issue) => issue.path))
  return after.issues.filter((issue) => {
    if (issue.kind !== 'state') return !known.has(text(issue))
    if (!stoodPaths.has(issue.path)) return true
    const kind = CI_KINDS.find((candidate) => issue.path === `ci.placement.${candidate}`)
    return kind !== undefined && after.placement[kind] !== null && !stoodTexts.has(text(issue))
  })
}

/**
 * The `ci` block with one machine taken out, and everything that names it moved with it, and nothing else of it changed (#1421): the other machines, `github`,
 * `local`, `needs` and every key that does not name the machine stay as they are, key for key. What names it is dealt with in one place, so that the preview
 * and the write build the block with this one function, as `ciBlockWithMachine` does for an addition:
 * - the resource of the policy (`ci.policy.resource`) goes: a policy that is fixed on a machine that is no longer there is a policy without a resource, which every
 *   kind is then recorded under in `ci.placement`;
 * - the kinds named in `placement` are set to the resource given, or removed from `ci.placement` for `null` (a kind that nothing can take is not recorded);
 * - the overflow (`ci.overflow`) goes when it names the machine: its target would be a machine that is not declared.
 * A key is changed where it stands, so that the order of the block, which is the developer's, is kept; a key that is new goes last, in the order of the kinds.
 * The block it is given is not changed.
 */
export function ciBlockWithoutMachine(current: unknown, label: string, placement: Partial<Record<CiKind, string | null>> = {}): Record<string, unknown> {
  if (current !== undefined && !isObject(current)) throw new CiPlacementError('ci in .saasfoundry.json is not an object, so no machine can be removed from it.', 2, BLOCK_FIRST)
  const base = isObject(current) ? current : {}
  const resources = base.resources
  if (!isObject(resources)) throw new CiPlacementError('ci.resources in .saasfoundry.json is not an object, so no machine can be removed from it.', 2, BLOCK_FIRST)
  const machines = resources.machines
  if (!Array.isArray(machines)) throw new CiPlacementError('ci.resources.machines in .saasfoundry.json is not a list, so no machine can be removed from it.', 2, BLOCK_FIRST)
  const at = machines.flatMap((machine, index) => (sameLabel(machine, label) ? [index] : []))
  if (at.length === 0) throw new CiPlacementError('no machine is recorded under this label.', 1, 'Nothing was removed.')
  if (at.length > 1) throw new CiPlacementError('ci.resources.machines in .saasfoundry.json lists this label more than once, so it is not clear which entry to remove.', 2, BLOCK_FIRST)

  const next: Record<string, unknown> = { ...base, resources: { ...resources, machines: machines.filter((_machine, index) => index !== at[0]) } }
  if (isObject(base.policy) && namesLabel(base.policy.resource, label)) {
    const policy: Record<string, unknown> = { ...base.policy }
    delete policy.resource
    next.policy = policy
  }
  if (isObject(base.overflow) && namesLabel(base.overflow.to, label)) delete next.overflow
  const kinds = CI_KINDS.filter((kind) => placement[kind] !== undefined)
  if (kinds.length > 0) {
    if (base.placement !== undefined && !isObject(base.placement)) throw new CiPlacementError('ci.placement in .saasfoundry.json is not an object, so no kind can be placed in it.', 2, BLOCK_FIRST)
    const recorded: Record<string, unknown> = { ...(isObject(base.placement) ? base.placement : {}) }
    for (const kind of kinds) {
      const value = placement[kind]
      if (value === null || value === undefined) delete recorded[kind]
      else recorded[kind] = value
    }
    // a block that is left with nothing in it is no block: it reads as the placement of before the placement existed, which is what it was
    if (Object.keys(recorded).length === 0) delete next.placement
    else next.placement = recorded
  }
  return next
}

/**
 * Take one machine out of `ci.resources.machines` of the manifest, with what names it, in ONE change through the same atomic, edit-detecting, locked writer as the
 * placement. `expected` is the `ci` block the developer was shown, and a block that changed since, in any key, writes nothing: the placement the preview showed
 * would no longer be the one that results. A technical transition in progress refuses it, as it does the other writers.
 *
 * What is written is checked inside the lock, before it is: the machine is no longer read, no other machine changed, nothing names the machine any more, and the
 * block carries no issue it did not carry before. The refusal names where, and never a value.
 */
export async function recordMachineRemoval(params: { root: string; label: string; expected: unknown; next: Record<string, unknown>; context?: PlacementContext }): Promise<void> {
  try {
    await mutateProjectManifestSafe(params.root, (manifest: SaaSFoundryManifest) => {
      if (JSON.stringify(manifest.ci) !== JSON.stringify(params.expected)) {
        throw new CiPlacementError(
          'the ci block of .saasfoundry.json changed since the preview: nothing was written.',
          1,
          'Run the command again to see the machine and the placement as they are now.'
        )
      }
      const before = readCiPlacement(manifest, { context: params.context })
      const held = readCiPlacement({ ...manifest, ci: params.next }, { context: params.context })
      const added = addedIssues(before, held)
      const others = before.resources.machines.filter((machine) => machine.label.toLowerCase() !== params.label.toLowerCase())
      const gone = !held.resources.machines.some((machine) => machine.label.toLowerCase() === params.label.toLowerCase())
      if (!gone || !isDeepStrictEqual(held.resources.machines, others) || referencesTo(params.next, params.label).length > 0 || added.length > 0) {
        throw new CiPlacementError(
          `the removal does not hold, so nothing was written: ${added.length > 0 ? added.map((issue) => issue.path).join(', ') : 'the machine is still named, or another machine would change.'}`,
          1,
          'Nothing was changed. Run the command again to see the machine and the placement as they are now.'
        )
      }
      return { ...manifest, ci: params.next } as SaaSFoundryManifest
    })
  } catch (error) {
    if (error instanceof CiPlacementError) throw error
    throw writeFailure(error)
  }
}
