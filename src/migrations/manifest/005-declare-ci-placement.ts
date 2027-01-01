import { defaultCiBlock } from '../../ci/placement'
import type { SaaSFoundryManifest } from '../../types'
import type { ManifestMigration } from './types'

/**
 * Before the placement existed (#1415, FR-CIP-001) nothing recorded where each kind of CI work runs: the agent's tests and the
 * pull-request-ready check ran on the computer that drives the ticket, the nightly and release builds on GitHub, and a developer could not
 * see that, or change it, in the manifest. The migration records that default (`defaultCiBlock`, the value `sf new` writes too), so that
 * it is visible where `sf ci policy set` changes it and where the instructions and the workflows of the later tickets read it.
 *
 * - `ci` absent: the default block is added.
 * - `ci` an object: `resources`, `policy` and `placement` are added beside what is there (`overflow` and every other key are kept as
 *   written), unless one of the three is already recorded (a hand edit, or `sf ci policy set` run before `sf update`): the block is then the
 *   developer's and is left alone.
 * - `ci` anything else (hand-edited): left as written, only the version moves. `sf workflow validate` reports it.
 *
 * Written for every manifest, a harness-only project included. The readers still accept an absent block: a project `sf update` has not reached,
 * a hand edit and the bash gate meet it, and read it as this same default.
 */
export const migration005: ManifestMigration = {
  from: 4,
  to: 5,
  name: 'declare-ci-placement',
  up(manifest) {
    const next: SaaSFoundryManifest = { ...manifest, manifestVersion: 5 }
    const ci: unknown = manifest.ci
    if (ci === undefined) {
      next.ci = defaultCiBlock()
      return next
    }
    if (typeof ci !== 'object' || ci === null || Array.isArray(ci)) return next
    const block = ci as Record<string, unknown>
    if (block.resources !== undefined || block.policy !== undefined || block.placement !== undefined) return next
    next.ci = { ...defaultCiBlock(), ...manifest.ci }
    return next
  }
}
