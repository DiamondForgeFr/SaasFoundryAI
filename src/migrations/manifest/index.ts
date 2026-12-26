import { migration001 } from './001-add-schema-url'
import { migration002 } from './002-restructure-email'
import { migration003 } from './003-classify-harness-capability'
import { migration004 } from './004-ticket-scoped-branch-naming'
import { migration005 } from './005-declare-ci-placement'
import { migration006 } from './006-declare-spike-type'
import { migration007 } from './007-jira-project-key'
import type { ManifestMigration } from './types'

/**
 * Ordered registry of every manifest migration shipped by the CLI.
 *
 * To add a new migration:
 * 1. Create `NNN-<name>.ts` in this folder, exporting a `ManifestMigration`
 *    with `from = N - 1`, `to = N`.
 * 2. Append it here in order. The dispatcher validates contiguity at runtime —
 *    a gap or duplicate `to` value throws before any user manifest is touched.
 */
export const manifestMigrations: ManifestMigration[] = [migration001, migration002, migration003, migration004, migration005, migration006, migration007]
