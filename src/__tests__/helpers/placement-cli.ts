import { chmodSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { readCiPlacement } from '../../ci/placement'
import { placementJson } from '../../ci/placement-view'
import { localPlatformOf } from '../../ci/repo-context'

/**
 * The CLI of a project, for the specs that run the shell gate in a sandbox (#1417). The gate reads the placement through the CLI
 * (`sf ci placement --json`), never from the manifest alone, so a sandbox whose manifest records a `ci` block needs a `saasfoundryai` on its PATH.
 * This one answers with what the real reader says of the manifest (`writePlacement`), which a test may change to make the reader report what
 * the manifest alone does not say (a state issue, a resource, a version it does not know); `CLI_MODE` makes it fail or print what is not JSON,
 * and any other call is a call the gate must not make. Every call is logged in the file `CALLS` names, when it names one.
 */
const SCRIPT = `#!/bin/bash
[ -z "$CALLS" ] || printf 'saasfoundryai %s\\n' "$*" >> "$CALLS"
case "$CLI_MODE" in
  fail) echo 'something went wrong' >&2; exit 1;;
  garbage) echo 'this is not JSON'; exit 0;;
esac
if [ "$*" = 'ci placement --json' ]; then cat "$PLACEMENT_FILE"; exit 0; fi
exit 2
`

/** Puts the stand-in CLI as `saasfoundryai` in a folder of the sandbox's PATH. */
export function installPlacementCli(binDir: string): void {
  const file = path.join(binDir, 'saasfoundryai')
  writeFileSync(file, SCRIPT)
  chmodSync(file, 0o755)
}

/** The variables the stand-in CLI reads: where the answer is, and that it works. */
export const placementCliEnv = (root: string): NodeJS.ProcessEnv => ({ PLACEMENT_FILE: path.join(root, 'placement.json'), CLI_MODE: '' })

/** What `sf ci placement --json` prints for a manifest, as the real reader says it; `answering` changes it. */
export function writePlacement(root: string, manifest: unknown, answering?: (placement: Record<string, unknown>) => Record<string, unknown>): void {
  // the platform of this computer is what the real command reads beside the manifest, and what the TypeScript gate reads when no reading is given
  const reading = placementJson(readCiPlacement(manifest, { context: { localPlatform: localPlatformOf() } }))
  writeFileSync(path.join(root, 'placement.json'), JSON.stringify(answering === undefined ? reading : answering(reading)))
}
