import type { SaaSFoundryManifest } from '../../types'
import { commitPatternInStyle } from '../../workflow/commitlint-config'
import { legacyJiraUrl } from '../../workflow/jira-url'
import type { ManifestMigration } from './types'

/**
 * A Jira project used to be named by `workflow.projectUrl`, `https://<site>/browse/<KEY>`. The key now lives in `workflow.ticketKey`, and the site belongs to
 * no file of the repository (#1577, FR-BRD-003).
 *
 * - A URL that names a key is removed, and the key is written with the commit pattern that goes with it. `legacyJiraUrl` reads it.
 * - A URL that names none, or another key than `ticketKey`, is left as written: a key is never guessed. `sf update` says what to run, `sf status` warns.
 * - Any other tool, and a Jira project with no URL, change nothing but the version.
 *
 * The files generated from the key (commitlint, the hooks, the apps of a multirepo project) are the work of `sf update` (`update.ticket-key.ts`).
 */
export const migration007: ManifestMigration = {
  from: 6,
  to: 7,
  name: 'jira-project-key',
  up(manifest) {
    const next: SaaSFoundryManifest = { ...manifest, manifestVersion: 7 }
    const legacy = legacyJiraUrl(manifest)
    if (legacy.action !== 'remove') return next

    const workflow = { ...manifest.workflow! }
    delete workflow.projectUrl
    if (legacy.projectKey !== undefined) {
      workflow.ticketKey = { style: 'key', projectKey: legacy.projectKey }
      const pattern: unknown = workflow.commitFormat?.pattern
      if (typeof pattern === 'string') workflow.commitFormat = { ...workflow.commitFormat!, pattern: commitPatternInStyle(pattern, 'key') }
    }
    next.workflow = workflow
    return next
  }
}
