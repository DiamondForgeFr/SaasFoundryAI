import { isDeepStrictEqual } from 'node:util'

import type { CiKind, CiKindNeeds, CiPlatform } from '../types'
import { isObject, orList } from './config-issue'
import { changeRows } from './machine/change-preview'
import { CI_KIND_LABELS, CI_KINDS, defaultCiBlock, diffPlacement, readCiPlacement, type CiPlacementReading, type PlacementChange } from './placement'
import { CiPlacementError, readProjectManifest, recordCiPolicy } from './placement-record'
import { issueLines } from './placement-view'
import { blockingIssues, type PolicySetDeps, type PolicySetOutcome } from './policy-set'
import { contextOf } from './repo-context'
import { CI_PLATFORMS } from './resources'

/**
 * `sf ci policy set-needs [kind]` (#1425): record what a kind of work needs (`ci.needs.<kind>.secrets` and `.platform`) and whether GitHub keeps the secrets of the jobs
 * (`ci.resources.github.trusted`), the facts the hard constraints read and that no command wrote. It is named under `policy set` so that every project's rules for
 * `sf ci policy set` (the permission prompt, the guard that refuses a delegated agent) cover it too. Same terms: it shows the need and where each kind of work then
 * runs, writes only once the developer validated it (`--yes`, or a yes at a prompt), never asks under `--json`, and writes nothing if the block changed since.
 * It records no placement: a placement the need no longer allows is recorded again with `sf ci policy set`.
 */

export const NEEDS_VERSION = 1

/** What `--platform` takes to say that a kind runs on any platform. */
const ANY_PLATFORM = 'any'

export interface NeedsSetOptions {
  /** `--secrets` is `true`, `--no-secrets` is `false`: recorded either way, so that a question answered no is not asked again. */
  secrets?: boolean
  platform?: string
  /** `--github-trusted` is `true`, `--no-github-trusted` is `false`. */
  githubTrusted?: boolean
  yes?: boolean
  dryRun?: boolean
  json?: boolean
}

interface Wanted {
  kind?: CiKind
  secrets?: boolean
  platform?: CiPlatform | typeof ANY_PLATFORM
  githubTrusted?: boolean
}

const refused = (message: string, remediation: string): CiPlacementError => new CiPlacementError(message, 1, remediation)

/** The arguments, checked before anything is read. A value that does not hold is named by its option and never said back. */
function wantedOf(kind: string | undefined, options: NeedsSetOptions): Wanted {
  if (kind !== undefined && !(CI_KINDS as readonly string[]).includes(kind)) throw refused('there is no kind of work of that name.', `The kinds are ${orList(CI_KINDS)}.`)
  const platform = options.platform
  if (platform !== undefined && platform !== ANY_PLATFORM && !(CI_PLATFORMS as readonly string[]).includes(platform))
    throw refused('--platform does not hold.', `--platform takes ${orList([...CI_PLATFORMS, ANY_PLATFORM])}.`)
  const need = options.secrets !== undefined || platform !== undefined
  if (need && kind === undefined) throw refused('--secrets and --platform say what one kind of work needs.', `Name the kind: sf ci policy set-needs <kind>, with ${orList(CI_KINDS)}.`)
  if (kind !== undefined && !need) throw refused('there is nothing to record for this kind.', 'Pass --secrets or --no-secrets, or --platform.')
  if (!need && options.githubTrusted === undefined)
    throw refused('there is nothing to record.', 'Name a kind with --secrets, --no-secrets or --platform, or pass --github-trusted or --no-github-trusted.')
  return {
    ...(kind === undefined ? {} : { kind: kind as CiKind }),
    ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
    ...(platform === undefined ? {} : { platform: platform as Wanted['platform'] }),
    ...(options.githubTrusted === undefined ? {} : { githubTrusted: options.githubTrusted })
  }
}

/** The `ci` block with the need and the trust of GitHub recorded, every other key kept as it is. */
function nextBlock(current: unknown, wanted: Wanted): Record<string, unknown> {
  const base = isObject(current) ? current : {}
  const next: Record<string, unknown> = { ...base }
  if (wanted.kind !== undefined) {
    const needs: Record<string, unknown> = isObject(base.needs) ? { ...base.needs } : {}
    const need: Record<string, unknown> = isObject(needs[wanted.kind]) ? { ...(needs[wanted.kind] as Record<string, unknown>) } : {}
    if (wanted.secrets !== undefined) need.secrets = wanted.secrets
    if (wanted.platform === ANY_PLATFORM) {
      delete need.platform
      delete need.arch
    } else if (wanted.platform !== undefined) {
      // the architecture recorded beside a platform says nothing about another one
      if (need.platform !== undefined && need.platform !== wanted.platform) delete need.arch
      need.platform = wanted.platform
    }
    if (Object.keys(need).length === 0) delete needs[wanted.kind]
    else needs[wanted.kind] = need
    if (Object.keys(needs).length === 0) delete next.needs
    else next.needs = needs
  }
  if (wanted.githubTrusted !== undefined) {
    const resources: Record<string, unknown> = isObject(base.resources) ? base.resources : { ...defaultCiBlock().resources }
    const github = isObject(resources.github) ? resources.github : {}
    // nothing recorded is "not trusted": saying so changes nothing, and writes nothing
    if ((github.trusted === true) !== wanted.githubTrusted) next.resources = { ...resources, github: { ...github, trusted: wanted.githubTrusted } }
  }
  return next
}

const secretsText = (value: boolean | undefined): string => (value === undefined ? 'not recorded' : value ? 'yes' : 'no')
const platformText = (need: CiKindNeeds | undefined): string => (need?.platform === undefined ? 'any' : need.arch === undefined ? need.platform : `${need.platform} ${need.arch}`)
const change = (before: string, after: string): string => (before === after ? `${before} (unchanged)` : `${before} -> ${after}`)

function needsLines(wanted: Wanted, before: CiPlacementReading, after: CiPlacementReading, placement: readonly PlacementChange[]): string[] {
  const lines: string[] = []
  if (wanted.kind !== undefined) {
    const was = before.needs[wanted.kind]
    const now = after.needs[wanted.kind]
    lines.push(
      `Needs of the ${CI_KIND_LABELS[wanted.kind]}:`,
      `  secrets   ${change(secretsText(was?.secrets), secretsText(now?.secrets))}`,
      `  platform  ${change(platformText(was), platformText(now))}`
    )
  }
  if (wanted.githubTrusted !== undefined) {
    lines.push(`GitHub trusted with the secrets of the jobs: ${change(secretsText(before.resources.github.trusted === true), secretsText(wanted.githubTrusted))}`)
  }
  lines.push('', 'Where each kind of work runs with it, before and after:', ...changeRows(placement))
  return lines
}

/** What is written, in the words of the manifest: what the next block holds that the current one does not. */
const writesText = (current: unknown, next: Record<string, unknown>): string => {
  const was = isObject(current) ? current : {}
  return [isDeepStrictEqual(next.needs, was.needs) ? undefined : 'ci.needs', isDeepStrictEqual(next.resources, was.resources) ? undefined : 'ci.resources.github.trusted']
    .filter((part) => part !== undefined)
    .join(' and ')
}

export async function setCiNeeds(params: { root: string; kind: string | undefined; options: NeedsSetOptions }, deps: PolicySetDeps): Promise<PolicySetOutcome> {
  const { root, options } = params
  const wanted = wantedOf(params.kind, options)

  const manifest = await readProjectManifest(root)
  const current = isObject(manifest) ? manifest.ci : undefined
  // what does not hold is the same whatever is read about the repository, so the refusals come before GitHub is asked
  if (current !== undefined && !isObject(current))
    throw new CiPlacementError('ci in .saasfoundry.json is not an object, so no need can be written in it.', 2, 'Fix it first, then run the command again (sf workflow validate says what is wrong).')
  const blocking = blockingIssues(readCiPlacement(manifest))
  if (blocking.length > 0)
    throw new CiPlacementError(
      `the ci block of .saasfoundry.json does not hold, so a need written beside it could not be trusted: ${blocking.map((issue) => issue.issue).join(' ')}`,
      2,
      'Fix it first, then run the command again (sf workflow validate says what is wrong).'
    )

  const context = contextOf(deps.readFacts === undefined ? undefined : await deps.readFacts())
  const before = readCiPlacement(manifest, { context })
  const next = nextBlock(current, wanted)
  const after = readCiPlacement({ ...(manifest as Record<string, unknown>), ci: next }, { context })
  const placement = diffPlacement(before.kinds, after.kinds)
  // a project with no ci block is not given an empty one
  const unchanged = isDeepStrictEqual(next, current ?? {})
  const stale = after.issues.filter((issue) => issue.kind === 'state')

  const json = (written: boolean, flags: { refused?: boolean; unchanged?: boolean; instructionsStale?: readonly string[]; definitions?: string } = {}) => {
    if (!options.json) return
    deps.out(
      JSON.stringify(
        {
          needsVersion: NEEDS_VERSION,
          kind: wanted.kind ?? null,
          need: wanted.kind === undefined ? null : { before: before.needs[wanted.kind] ?? {}, after: after.needs[wanted.kind] ?? {} },
          githubTrusted: { before: before.resources.github.trusted === true, after: after.resources.github.trusted === true },
          placement,
          written,
          ...(flags.unchanged ? { unchanged: true } : {}),
          ...(flags.refused ? { refused: true } : {}),
          ...(flags.instructionsStale !== undefined && flags.instructionsStale.length > 0 ? { instructionsStale: flags.instructionsStale } : {}),
          ...(flags.definitions !== undefined ? { definitions: flags.definitions } : {})
        },
        null,
        2
      )
    )
  }

  if (!options.json) {
    const lines = needsLines(wanted, before, after, placement)
    if (stale.length > 0) lines.push('', 'The recorded placement no longer holds with it (sf ci policy set fixed <resource> records it again):', ...issueLines(stale))
    lines.push('', unchanged ? 'Nothing changes: nothing to write.' : `Writes ${writesText(current, next)} in .saasfoundry.json, and records no placement.`)
    deps.out(lines.join('\n'))
  }

  if (unchanged) {
    json(false, { unchanged: true })
    return 'unchanged'
  }
  if (options.dryRun) {
    json(false)
    return 'previewed'
  }
  if (options.yes !== true) {
    if (!deps.interactive) {
      json(false, { refused: true })
      throw new CiPlacementError(
        'not written: the developer validates the needs above.',
        2,
        'Read them, then run it again with --yes to write them. An agent shows the preview to the developer and passes --yes only on their answer.'
      )
    }
    // `--json` has no room for a question: the output is the preview, which a prompt would hold back until it is answered
    if (options.json) {
      json(false, { refused: true })
      throw new CiPlacementError(
        'not written: --json does not ask for a confirmation, so nobody validated the needs above.',
        2,
        'Read them, then run it again with --yes to write them, or without --json to be asked. --dry-run --json only shows them.'
      )
    }
    if (!(await deps.confirm('Record these needs in .saasfoundry.json?'))) {
      deps.out('Nothing written.')
      return 'declined'
    }
  }

  await recordCiPolicy({ root, expected: current, next, command: 'sf ci policy set-needs' })
  // a need can move a kind, so the instructions an agent reads and the CI definitions may no longer say where the work runs: say which, as `policy set` does
  const instructionsStale = (await deps.staleInstructions?.().catch(() => [])) ?? []
  const definitions = await deps.definitions?.()
  if (options.json) json(true, { instructionsStale, definitions: definitions?.state })
  else {
    deps.out('Recorded in .saasfoundry.json.')
    if (instructionsStale.length > 0) deps.out(`The agent instructions follow the placement: run sf agents refresh to update ${instructionsStale.join(', ')}.`)
    for (const line of definitions?.lines ?? []) deps.out(line)
  }
  return 'written'
}
