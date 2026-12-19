import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { mutateProjectManifestSafe } from '../manifest-file'
import type { SaaSFoundryManifest } from '../types'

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
