/**
 * The release of the GitHub Actions runner that the kit of `sf ci machine join --as runner` downloads (#1420, FR-CIP-006). The kit names this exact version and
 * compares what it downloaded with the SHA-256 pinned here, before it unpacks anything: it never pipes a download into a shell and never follows "latest".
 *
 * **Where the values come from.** The release notes of the version name the SHA-256 of each archive, and so does the `digest` field the GitHub API gives each
 * asset of the release; the four values below were read from both and agree, and the archive of macOS on arm64 was downloaded and hashed on 2026-12-23 to the
 * same value. Source of the release: https://github.com/actions/runner/releases/tag/v2.339.1 (published 2026-12-16).
 *
 * **Keeping it current.** The runner updates itself once it is registered (GitHub documents that a self-hosted runner receives automatic updates of the runner
 * application unless they are disabled: https://docs.github.com/en/actions/concepts/runners/self-hosted-runners), so an older pinned version still works. A
 * later release of the CLI moves the pin: change `version` and the four checksums together, and let the spec of this file check their shape. The kit never
 * takes a version or a checksum from the machine, the manifest or the developer's input.
 *
 * **How a bump is verified, so that a wrong value is not copied silently** (#1420): the spec checks the shape of a checksum, not that it is the right one, so
 * the check is the maintainer's. Take each SHA-256 from the `digest` field (`sha256:<hex>`, one per asset) that the releases API of GitHub returns for the new
 * tag, `gh api repos/actions/runner/releases/tags/v<version>` (https://api.github.com/repos/actions/runner/releases/tags/v<version>), and compare it with the
 * value in the release notes of that version. Both agreed for 2.339.1. Then download one archive yourself and hash it (`shasum -a 256`): a value is pinned
 * only when the three sources give the same one, and never copy a value from one place alone (a page, a message, another project) without that comparison.
 */

/** The archives the kit may download: Linux and macOS, x64 and arm64, named as the runner names them. Windows has its own script and is declared by hand. */
export const RUNNER_RELEASE_ASSETS = ['linux-x64', 'linux-arm64', 'osx-x64', 'osx-arm64'] as const

export type RunnerAsset = (typeof RUNNER_RELEASE_ASSETS)[number]

export interface RunnerRelease {
  /** `major.minor.patch`, as in the name of the archive. */
  version: string
  /** The lowercase hexadecimal SHA-256 of each archive. */
  checksums: Record<RunnerAsset, string>
}

export const RUNNER_RELEASE: RunnerRelease = {
  version: '2.339.1',
  checksums: {
    'linux-x64': '54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f',
    'linux-arm64': 'e281e58381a03c67a5f4387b0323ac57c879e24872a46e14570b1ef0690f49d0',
    'osx-x64': 'f959dbe3ace5e5a606cddbdd3ea71f0fedaffcb9b65e1d1e12732a4282287c35',
    'osx-arm64': '7858ee3f0b31047857e4d2a5ab1858ac57dc585152033cc3c806434376826962'
  }
}

const VERSION = /^[0-9]{1,3}\.[0-9]{1,4}\.[0-9]{1,4}$/
const SHA256 = /^[0-9a-f]{64}$/

/** Whether a value is exactly a release the kit can quote: a plain version and one lowercase SHA-256 for each archive of the list, and no other key. */
export function isRunnerRelease(value: unknown): value is RunnerRelease {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { version, checksums, ...rest } = value as Record<string, unknown>
  if (Object.keys(rest).length > 0 || typeof version !== 'string' || !VERSION.test(version)) return false
  if (typeof checksums !== 'object' || checksums === null || Array.isArray(checksums)) return false
  const keys = Object.keys(checksums)
  if (keys.length !== RUNNER_RELEASE_ASSETS.length || !RUNNER_RELEASE_ASSETS.every((asset) => keys.includes(asset))) return false
  return RUNNER_RELEASE_ASSETS.every((asset) => {
    const sum = (checksums as Record<string, unknown>)[asset]
    return typeof sum === 'string' && SHA256.test(sum)
  })
}
