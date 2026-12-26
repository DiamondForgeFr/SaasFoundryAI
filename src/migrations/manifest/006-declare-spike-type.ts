import type { SaaSFoundryManifest } from '../../types'
import { SPIKE_ISSUE_TYPE, declaresIssueType } from '../../workflow/issue-types'
import type { ManifestMigration } from './types'

/**
 * `workflow.issueTypes` is read as a closed list: `create-ticket spike` refuses while the list has no `sf-spike`, and no step of `sf update` merges the
 * defaults of the harness into it. A project generated before the type existed (#1528) therefore gets it from a migration (#1533, FR-SPIKE-006).
 *
 * - The entry is added at the end; every other entry is kept as written, in its place: a fifth type, a renamed or recoloured one. A type the project
 *   removed is not put back.
 * - A list that already names `sf-spike`, in any case and with any description, is left alone.
 * - No list, an empty one, or a value that is no list: left as written. That project gives its tickets no type, and declaring a single one would turn
 *   the typing of every other ticket on.
 *
 * It runs once: a project that removes `sf-spike` afterwards keeps it out.
 */
export const migration006: ManifestMigration = {
  from: 5,
  to: 6,
  name: 'declare-spike-type',
  up(manifest) {
    const next: SaaSFoundryManifest = { ...manifest, manifestVersion: 6 }
    const types: unknown = manifest.workflow?.issueTypes
    if (!Array.isArray(types) || types.length === 0 || declaresIssueType(manifest, SPIKE_ISSUE_TYPE.name)) return next
    next.workflow = { ...manifest.workflow!, issueTypes: [...manifest.workflow!.issueTypes!, { ...SPIKE_ISSUE_TYPE }] }
    return next
  }
}
