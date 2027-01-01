import { parseArgs as parseApplyArgs, runApplyUpdate } from '../srs/bin/apply-srs-update'
import { SrsUsageError } from '../srs/bin/args'
import { parseArgs as parseBrowseArgs, runBrowseTree } from '../srs/bin/browse-tree'
import { parseArgs as parseDraftCodebaseArgs, runDraftFromCodebase } from '../srs/bin/draft-from-codebase'
import { parseArgs as parseDraftNotionPagesArgs, runDraftFromNotionPages } from '../srs/bin/draft-from-notion-pages'
import { parseArgs as parseEvalArgs, runEvalSrs } from '../srs/bin/eval-srs'
import { parseArgs as parseListVersionsArgs, runListVersions } from '../srs/bin/list-versions'
import { parseArgs as parseNextIdsArgs, runNextIds } from '../srs/bin/next-ids'
import { parseArgs as parseNormalizeArgs, runNormalize } from '../srs/bin/normalize'
import { parseArgs as parseResyncArgs, runResyncStory } from '../srs/bin/resync-story'
import { parseArgs as parseSpawnArgs, runSpawn } from '../srs/bin/spawn'
import { runTicketGate } from '../srs/bin/ticket-gate'
import { parseArgs as parseValidateArgs, runValidate } from '../srs/bin/validate'
import { parseArgs as parseWriteArgs, runWriteSrs } from '../srs/bin/write-srs'

const USAGE = `Usage: sf srs <action> [args...]

Actions:
  help                                   Print this message
  validate [manifest]                    Smoke-test the configured backend via adapter.init()
  validate --spec <path>                 Check a DraftCandidate spec offline, as write does before any page
  browse --parent <id> [--manifest]      List direct children of a parent page (JSON)
  draft --from notion-pages --ids <id1,id2,...> [--manifest]
                                         Fetch pages from the backend as RawContent (JSON)
  draft --from codebase [--path <dir>] [--manifest]
                                         Scan the local codebase and emit structured findings (JSON)
  write --spec <path> [--manifest] [--no-clear-pending]
                                         Apply a DraftCandidate[] spec file through the adapter
  versions [--root-page <id>] [--manifest]
                                         List the versions the SRS declares (JSON) — what a release scope is proposed from
  next-ids --feature <page-url-or-id> [--json] [--manifest]
                                         The next version number and free UR/FR/DS/TC/NFR ids of a feature, read from the SRS
  spawn --epic <page-url-or-id> [--ticket <n>] [--version <title-url-or-id>] [--milestone <name>] [--complexity <level>] [--reconciliation-plan <path>] [--drafting-ticket <n>] [--dry-run] [--manifest] [--bypass-reason <text>]
                                         --milestone declares the release these tickets ship in: created or reused,
                                         the version page is linked to it, and every ticket spawned joins it
                                         --reconciliation-plan requires verified board, SRS, and implementation
                                         evidence, reuses exact canonical FR tickets, and blocks ambiguity;
                                         without --ticket the version Epic is created, or adopted on a re-run
                                         --amendment --drafting-ticket <n> [--fr <FR-A,FR-B>] files the one Story of an
                                         srs:update ticket, from the "Changed for #N" lines of the FR pages, under the Epic
                                         of the version that records the change; no plan, and a Done Epic is never reopened
  normalize [--feature <url-or-id>] [--version-name <name>] [--apply] [--manifest] [--root-page <id>]
                                         Enumerate FR page children of an Epic and create Story sub-tickets
  apply-update [--patch <path>] [--dry-run] [--manifest]
                                         Apply a conversational eval-hook patch: add-ur | add-fr | add-ds | add-tc | add-nfr
                                         place the item in the feature and version tables; update-fr changes an
                                         existing FR in place (FR page, version table, feature table, one change line);
                                         update-epic rewords the Scope or Business Value of a feature or version.
                                         --dry-run (update-fr and update-epic only) prints the old to new plan and writes nothing
  resync-story --fr <FR-ID> [--page <fr-page-id>] [--ticket <n>] [--dry-run] [--manifest]
                                         Bring the Story spawned from an FR back in line with the FR page after it was
                                         amended. A Story in the first status of the workflow is rewritten where the
                                         SRS wrote it and no one has since; any other open Story is told by a comment.
                                         Closed Stories are not touched. --dry-run reads everything and writes nothing
  eval [--path <dir>] [--root-page <id>] [--threshold <pct>] [--json] [--manifest]
                                         Score SRS freshness vs. codebase (batch)
  ticket-gate [status] | exempt <bug|internal-task|task...|none> [--json]
                                         Read or record which tickets the board CLI creates without an SRS page
                                         (rule 8; default bug and internal-task). The developer's decision

Common options:
  --manifest <path>                      Manifest file to read (default: .saasfoundry.json)

Exit codes (shared contract):
  0 success · 2 bad input · 3 missing backend · 4 unknown backend · 5 runtime ·
  6 write partial (rollbackHint; for apply-update: applied / pending / before; for resync-story: applied / pending) · 7 write ok but pendingIngestion clear failed

For details, see .claude/skills/sf-srs/SKILL.md.
`

function emitUsage(): void {
  process.stdout.write(USAGE)
}

function runDraft(argv: string[]): Promise<number> {
  let source = 'notion-pages'
  const forwarded: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--from') {
      source = argv[++i] ?? ''
    } else if (arg.startsWith('--from=')) {
      source = arg.slice('--from='.length)
    } else {
      forwarded.push(arg)
    }
  }
  if (!source) {
    process.stderr.write('sf srs draft: --from <source> is required (notion-pages | codebase).\n')
    return Promise.resolve(2)
  }
  if (source === 'notion-pages') {
    const { pageIds, manifestPath } = parseDraftNotionPagesArgs(forwarded)
    return runDraftFromNotionPages({ pageIds, manifestPath })
  }
  if (source === 'codebase') {
    const { scanPath, manifestPath, unknown } = parseDraftCodebaseArgs(forwarded)
    if (unknown) {
      process.stderr.write(`sf srs draft --from codebase: unknown option '${unknown}'\n`)
      return Promise.resolve(2)
    }
    return runDraftFromCodebase({ scanPath, manifestPath })
  }
  process.stderr.write(`sf srs draft: unknown --from value '${source}' (expected: notion-pages | codebase).\n`)
  return Promise.resolve(2)
}

export async function srsCommand(subcommand?: string, ...rest: string[]): Promise<void> {
  const action = subcommand ?? 'help'
  const argv = rest.filter((arg): arg is string => typeof arg === 'string' && arg !== undefined)

  let code = 0
  try {
    switch (action) {
      case 'help':
      case '-h':
      case '--help':
        emitUsage()
        code = 0
        break
      case 'validate':
        code = await runValidate(parseValidateArgs(argv))
        break
      case 'browse': {
        const { parentId, manifestPath } = parseBrowseArgs(argv)
        code = await runBrowseTree({ parentId, manifestPath })
        break
      }
      case 'draft':
        code = await runDraft(argv)
        break
      case 'write': {
        const options = parseWriteArgs(argv)
        code = await runWriteSrs(options)
        break
      }
      case 'versions': {
        const options = parseListVersionsArgs(argv)
        code = await runListVersions(options)
        break
      }
      case 'next-ids':
        code = await runNextIds(parseNextIdsArgs(argv))
        break
      case 'spawn': {
        const options = parseSpawnArgs(argv)
        code = await runSpawn(options)
        break
      }
      case 'normalize': {
        const options = parseNormalizeArgs(argv)
        code = await runNormalize(options, { stdout: (c) => process.stdout.write(c), stderr: (c) => process.stderr.write(c) })
        break
      }
      case 'apply-update': {
        const options = parseApplyArgs(argv)
        code = await runApplyUpdate(options)
        break
      }
      case 'resync-story': {
        const options = parseResyncArgs(argv)
        code = await runResyncStory(options)
        break
      }
      case 'eval': {
        const options = parseEvalArgs(argv)
        code = await runEvalSrs(options)
        break
      }
      case 'ticket-gate':
        code = await runTicketGate(argv)
        break
      default:
        process.stderr.write(`sf srs: unknown action '${action}'\n`)
        emitUsage()
        code = 2
        break
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof SrsUsageError) {
      // Bad input, refused before anything is read or written (#877)
      process.stderr.write(`sf srs ${action}: ${message}\n`)
      code = 2
    } else {
      process.stderr.write(`sf srs ${action}: unexpected error — ${message}\n`)
      code = 1
    }
  }

  if (code !== 0) process.exitCode = code
}
