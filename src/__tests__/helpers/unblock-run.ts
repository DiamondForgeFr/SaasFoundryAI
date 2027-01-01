import { mergeBody } from '../../security/blocker/ticket/body'
import type { GateResult, UnblockDeps } from '../../security/blocker/unblock/run'
import type { TicketId } from '../../security/blocker/ticket/found'
import { harnessScanDeclaration } from '../../security/scan-declaration'
import { REPOSITORY } from './blocker-forge'
import { memoryBoard, type MemoryBoard, type MemoryOptions, type MemoryTicket } from './memory-ticket-board'
import { ADVISORY, FIX_HEAD, sha, world, type FakePull, type FakeRun, type World } from './unblock-forge'

/** What the specs of `sf security unblock` (#1525) start from: the ticket #41 of a shared blocker, the pull request #20 that fixes it, and the runs on both. */

export const TICKET = 41
export const FIX = 20
export const PATTERNS = ['feature/{N}-{description}', 'fix/{N}-{description}']

export const fixPull = (extra: Partial<FakePull> = {}): FakePull => ({ number: FIX, head: FIX_HEAD, headRef: 'fix/41-patch', body: 'Resolves #41', ...extra })

/** The head of a blocked pull request: a commit of its own. */
export const headOf = (pullRequest: number): string => sha(String(pullRequest % 10))

export const blockedPull = (number: number, extra: Partial<FakePull> = {}): FakePull => ({ number, head: headOf(number), ...extra })

/** The scan run that failed on a blocked pull request before the fix. */
export const redRun = (number: number, extra: Partial<FakeRun> = {}): FakeRun => ({ id: number * 100, head: headOf(number), conclusion: 'failure', blocking: [ADVISORY], ...extra })

/** The scan run of the fix, green. */
export const fixRun = (extra: Partial<FakeRun> = {}): FakeRun => ({ id: 2000, head: FIX_HEAD, conclusion: 'success', ...extra })

/** A declaration of two checks: the harness's scan, and an audit of the project's own. */
export const TWO_CHECKS = { checks: ['Dependency security / Dependency security', 'Audit / audit'], report: { artifact: 'dependency-security-*' } }

/** A run of the second check of `TWO_CHECKS`, green unless said otherwise. */
export const auditRun = (id: number, head: string, extra: Partial<FakeRun> = {}): FakeRun => ({ id, head, name: 'audit', workflow: 'Audit', conclusion: 'success', ...extra })

/** The body of the ticket as `sf security ticket` writes it, listing the pull requests given. */
export function blockerBody(pullRequests: number[], advisories: string[] = [ADVISORY]): string {
  const merged = mergeBody(null, {
    advisories: advisories.map((id) => ({ id, package: 'lodash', version: '4.17.20', fixedVersion: '4.17.21', surface: 'shipped-runtime', location: '.' })),
    pullRequests,
    earlier: []
  })
  if (!merged.ok) throw new Error(merged.reason)
  return merged.body
}

export interface Fixture {
  deps: UnblockDeps
  board: MemoryBoard
  ticket: MemoryTicket
  forge: ReturnType<typeof world>
  gated: Array<[TicketId, number]>
}

export function fixture(state: World, options: { listed?: number[]; body?: string; gate?: GateResult; board?: MemoryOptions; ticket?: Partial<MemoryTicket> } = {}): Fixture {
  const board = memoryBoard(options.board)
  const ticket = board.seed({
    number: options.board?.projectKey === undefined ? TICKET : `${options.board.projectKey}-${TICKET}`,
    body: options.body ?? blockerBody(options.listed ?? state.pulls.filter((pull) => pull.number !== FIX).map((pull) => pull.number)),
    ...options.ticket
  })
  const forge = world(state)
  const gated: Array<[TicketId, number]> = []
  const deps: UnblockDeps = {
    gh: forge.gh,
    repository: REPOSITORY,
    board,
    scan: harnessScanDeclaration(),
    patterns: PATTERNS,
    key: options.board?.projectKey === undefined ? { style: 'number' } : { style: 'key', projectKey: options.board.projectKey },
    gate: async (number, pullRequest) => {
      gated.push([number, pullRequest])
      return options.gate ?? 'green'
    },
    sleep: async (ms) => {
      board.clock.time += ms
    }
  }
  return { deps, board, ticket, forge, gated }
}
