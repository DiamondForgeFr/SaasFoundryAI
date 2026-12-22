import type { Frame, Identity } from './parse'
import { frameOf, parseCount, parseExists, parseListingCount, parseProcessLimit, parseShell, stateOf } from './parse'

/**
 * Shared web hosting reached over SSH is not a VPS (#1420, FR-CIP-006, AC-2): the account is one of many on a machine, its limits are the provider's,
 * and its terms of use very likely forbid heavy jobs such as CI. The analysis says so **before any placement is proposed**, from signals the machine
 * shows without anyone's help, and it says so in the report itself: the statement does not depend on a skill or an agent reading a flow.
 *
 * A signal is an id of this release, never a text of the machine: the report names what a person recognises (cPanel, CloudLinux, a restricted
 * shell), from a fixed list. The verdict is a judgement on signals, not a reading of a contract, and the statement says "looks like" and "very likely"
 * for that reason. The CLI cannot read a provider's terms; asking which provider it is, and reading its public terms with consent, is the
 * conversation that follows.
 */

export type HostingSignal = 'cpanel' | 'plesk' | 'directadmin' | 'cloudlinux' | 'cagefs' | 'restricted-shell' | 'cores-capped' | 'process-limit-low' | 'many-sites' | 'no-service-manager'

/** What each signal says to a person. */
export const HOSTING_SIGNAL_LABELS: Record<HostingSignal, string> = {
  cpanel: 'cPanel',
  plesk: 'Plesk',
  directadmin: 'DirectAdmin',
  cloudlinux: 'CloudLinux',
  cagefs: 'CageFS-jailed accounts',
  'restricted-shell': 'a restricted login shell',
  'cores-capped': 'fewer cores for this account than the machine has',
  'process-limit-low': 'a low limit on processes',
  'many-sites': 'many sites hosted side by side',
  'no-service-manager': 'no service manager'
}

/** One of these alone is enough: they are what a hosting panel or a hosting-grade kernel leaves on a machine. */
export const STRONG_SIGNALS: readonly HostingSignal[] = ['cpanel', 'plesk', 'directadmin', 'cloudlinux', 'cagefs', 'restricted-shell']
/** Each of these happens on a machine that is not shared hosting, so it takes two. */
export const WEAK_SIGNALS: readonly HostingSignal[] = ['cores-capped', 'process-limit-low', 'many-sites', 'no-service-manager']

/** A login shell that jails, or forbids running a command: the shell of a shared account. */
const RESTRICTED_SHELLS = /^(jailshell|rssh|scponly|rbash|lshell|noshell)$/

/** An account that may run fewer processes than this is not on a machine of its own. */
export const LOW_PROCESS_LIMIT = 512
/** This many accounts or virtual hosts side by side is a machine that hosts sites for many. */
export const MANY_SITES = 3
/** The signals that must have been read for a machine to be called a server of its own rather than unknown. */
export const MIN_ANSWERED = 2

export type HostingVerdict = 'shared-hosting' | 'vps-or-dedicated' | 'unknown'

export interface HostingAssessment {
  verdict: HostingVerdict
  /** The signals found, in the order of `HOSTING_SIGNAL_LABELS`. */
  signals: HostingSignal[]
  /** How many of the probes that tell were read: below `MIN_ANSWERED` nothing is concluded. */
  answered: number
  /**
   * The sentence the report opens with when the verdict is `shared-hosting`, and `null` otherwise. It holds no text of the machine: the signals are
   * named from `HOSTING_SIGNAL_LABELS`.
   */
  statement: string | null
}

/** The statement that opens the report of a machine that looks like shared hosting. It comes before any proposal. */
export function sharedHostingStatement(signals: readonly HostingSignal[]): string {
  const names = signals.map((signal) => HOSTING_SIGNAL_LABELS[signal]).join(', ')
  return `This looks like shared web hosting (${names}). Its terms very likely forbid heavy jobs such as CI: shared hosting reached over SSH is not a VPS.`
}

/** What the signals are read from: the frames of the session and what the identity said. Any of them may be missing. */
export function assessHosting(frames: readonly Frame[], identity: Identity | null): HostingAssessment {
  const signals = new Set<HostingSignal>()
  let answered = 0
  const exists = (id: string, signal: HostingSignal) => {
    const found = parseExists(frameOf(frames, id))
    if (found !== null) answered += 1
    if (found === true) signals.add(signal)
  }
  exists('host-cpanel', 'cpanel')
  exists('host-plesk', 'plesk')
  exists('host-directadmin', 'directadmin')
  exists('host-cloudlinux', 'cloudlinux')
  exists('host-cagefs', 'cagefs')
  if (identity?.lve === true) signals.add('cloudlinux')

  const shell = parseShell(frameOf(frames, 'host-shell'))
  if (shell !== null) {
    answered += 1
    if (RESTRICTED_SHELLS.test(shell)) signals.add('restricted-shell')
  }

  const limit = parseProcessLimit(frameOf(frames, 'host-procs'))
  if (limit !== null) {
    answered += 1
    if (limit < LOW_PROCESS_LIMIT) signals.add('process-limit-low')
  }

  const usable = parseCount(frameOf(frames, 'nproc'))
  const installed = parseCount(frameOf(frames, 'nproc-all'))
  if (usable !== null && installed !== null) {
    answered += 1
    if (usable * 2 <= installed) signals.add('cores-capped')
  }

  const homes = parseListingCount(frameOf(frames, 'host-homes'), '/public_html')
  const vhosts = parseListingCount(frameOf(frames, 'host-vhosts'), '')
  if (homes !== null || vhosts !== null) {
    answered += 1
    if ((homes ?? 0) >= MANY_SITES || (vhosts ?? 0) >= MANY_SITES) signals.add('many-sites')
  }

  // a system that has no service manager (systemctl does not answer, or says it is not booted) is a weak signal, read only when the probe ran
  const services = frameOf(frames, 'services')
  if (services !== undefined && (stateOf(services) === 'absent' || stateOf(services) === 'failed')) signals.add('no-service-manager')

  const found = (Object.keys(HOSTING_SIGNAL_LABELS) as HostingSignal[]).filter((signal) => signals.has(signal))
  const strong = found.filter((signal) => STRONG_SIGNALS.includes(signal)).length
  const weak = found.filter((signal) => WEAK_SIGNALS.includes(signal)).length
  const verdict: HostingVerdict = strong >= 1 || weak >= 2 ? 'shared-hosting' : answered >= MIN_ANSWERED ? 'vps-or-dedicated' : 'unknown'
  return { verdict, signals: found, answered, statement: verdict === 'shared-hosting' ? sharedHostingStatement(found) : null }
}
