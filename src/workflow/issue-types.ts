import type { SaaSFoundryManifest, WorkflowIssueType } from '../types'

/**
 * The type of a ticket that explores an idea (#1528). One value for the presets `sf new` writes and for migration 006, so that a new project and an
 * updated one declare the same entry.
 */
export const SPIKE_ISSUE_TYPE: Readonly<WorkflowIssueType> = { name: 'sf-spike', description: 'An idea to explore, which ends on a decision (no PR, no branch)', color: 'YELLOW' }

type ManifestTypes = Pick<SaaSFoundryManifest, 'workflow'>

const entriesOf = (manifest: ManifestTypes): unknown[] => {
  const types: unknown = manifest.workflow?.issueTypes
  return Array.isArray(types) ? types : []
}

const nameOf = (entry: unknown): string | undefined => {
  const name: unknown = (entry as { name?: unknown } | null)?.name
  return typeof name === 'string' ? name : undefined
}

const sameName = (one: string | undefined, other: string): boolean => one?.toLowerCase() === other.toLowerCase()

/**
 * Whether `workflow.issueTypes` names a type, compared without case, as the workflow scripts and GitHub do. A hand-edited list may name it as a bare
 * string: it counts here, so that the migration does not add a second entry beside it, but the scripts read objects only and refuse such a list (see
 * `hasUnreadableIssueType`).
 */
export function declaresIssueType(manifest: ManifestTypes, name: string): boolean {
  return entriesOf(manifest).some((entry) => sameName(typeof entry === 'string' ? entry : nameOf(entry), name))
}

/** The entry of a type, when the list holds it as an object. */
export function declaredIssueType(manifest: ManifestTypes, name: string): WorkflowIssueType | undefined {
  return entriesOf(manifest).find((entry) => sameName(nameOf(entry), name)) as WorkflowIssueType | undefined
}

/** Whether an entry is not an object with a name. The workflow scripts read `.name` of every entry, so a single one makes them refuse the whole list. */
export function hasUnreadableIssueType(manifest: ManifestTypes): boolean {
  return entriesOf(manifest).some((entry) => nameOf(entry) === undefined)
}
