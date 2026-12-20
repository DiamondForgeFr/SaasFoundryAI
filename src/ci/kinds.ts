import type { CiKind } from '../types'

/**
 * The kinds of work a CI placement places (DS-CIP-002). They live apart from `placement.ts` so that what reads them (`ci.needs`, the hard
 * constraints) and what resolves a placement (`placement.ts`) do not import each other.
 */

/** The kinds of work, in the order they are shown. */
export const CI_KINDS: readonly CiKind[] = ['agentTests', 'prReady', 'nightly', 'release']

/** How a kind is named to the developer. */
export const CI_KIND_LABELS: Readonly<Record<CiKind, string>> = {
  agentTests: 'agent tests while coding',
  prReady: 'pull-request-ready check',
  nightly: 'nightly full suites',
  release: 'release builds'
}
