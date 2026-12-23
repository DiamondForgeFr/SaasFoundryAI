import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { mutateProjectManifestSafe } from '../manifest-file'
import type { SaaSFoundryManifest } from '../types'
import { isObject } from './config-issue'
import { defaultCiBlock } from './placement'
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
 * Write the `ci` block of the manifest, and nothing else of it: through the atomic, edit-detecting, locked manifest replacement the other
 * writers use (a technical transition in progress refuses it). Inside the lock the block must still be the one that was previewed: if someone
 * changed it since, nothing is written. Every key outside `ci` is kept as it is. A project is never written with a value the reader refuses: the
 * block the caller passes is the plan's.
 */
export async function recordCiPolicy(params: { root: string; expected: unknown; next: Record<string, unknown> }): Promise<void> {
  try {
    await mutateProjectManifestSafe(params.root, (manifest: SaaSFoundryManifest) => {
      if (JSON.stringify(manifest.ci) !== JSON.stringify(params.expected)) {
        throw new CiPlacementError('the ci block of .saasfoundry.json changed since the preview: nothing was written.', 1, 'Run sf ci policy set again to see the placement as it is now.')
      }
      return { ...manifest, ci: params.next } as SaaSFoundryManifest
    })
  } catch (error) {
    if (error instanceof CiPlacementError) throw error
    throw new CiPlacementError(`.saasfoundry.json was not written: ${(error as Error).message}`, 1, 'Nothing was changed. Run the command again once the cause is gone.')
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
    throw new CiPlacementError(`.saasfoundry.json was not written: ${(error as Error).message}`, 1, 'Nothing was changed. Run the command again once the cause is gone.')
  }
}
