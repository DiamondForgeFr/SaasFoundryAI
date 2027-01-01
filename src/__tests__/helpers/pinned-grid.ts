import type { RoutingOverrides } from '../../harness/routing-grid'

/**
 * What the shipped grid named for Claude Code up to #1516: an exact version per tier. The grid now names a family (`haiku`, `sonnet`,
 * `opus`), so a spec that holds the two to one behaviour (NFR-AEX-008: the switch moves nothing) injects the old names as a project's
 * own tiers, and so does a spec of a project that pins a version on purpose (AC-4).
 */
export const PINNED_TIERS: NonNullable<RoutingOverrides['tiers']> = {
  light: { 'claude-code': { model: 'claude-haiku-5-5', effort: 'medium' } },
  edit: { 'claude-code': { model: 'claude-haiku-5-5', effort: 'high' } },
  build: { 'claude-code': { model: 'claude-sonnet-5-5', effort: 'xhigh' } },
  fix: { 'claude-code': { model: 'claude-opus-5-5', effort: 'medium' } },
  plan: { 'claude-code': { model: 'claude-opus-5-5', effort: 'high' } },
  terminal: { 'claude-code': { model: 'claude-opus-5-5', effort: 'xhigh' } }
}

export const PINNED: RoutingOverrides = { tiers: PINNED_TIERS }
