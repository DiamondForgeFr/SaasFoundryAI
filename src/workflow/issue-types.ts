import type { SaaSFoundryManifest, WorkflowIssueType } from '../types'

/**
 * The type of a ticket that explores an idea (#1528). One value for the presets `sf new` writes and for migration 006, so that a new project and an
 * updated one declare the same entry.
 */
export const SPIKE_ISSUE_TYPE: Readonly<WorkflowIssueType> = { name: 'sf-spike', description: 'An idea to explore, which ends on a decision (no PR, no branch)', color: 'YELLOW' }

/**
 * Whether `workflow.issueTypes` declares a type, its name compared without case, as the workflow scripts and GitHub do. The list may be hand-edited: an
 * entry that is a bare name counts, anything else is passed over.
 */
export function declaresIssueType(manifest: Pick<SaaSFoundryManifest, 'workflow'>, name: string): boolean {
  const types: unknown = manifest.workflow?.issueTypes
  if (!Array.isArray(types)) return false
  return types.some((entry: unknown) => {
    const declared: unknown = typeof entry === 'string' ? entry : (entry as { name?: unknown } | null)?.name
    return typeof declared === 'string' && declared.toLowerCase() === name.toLowerCase()
  })
}
