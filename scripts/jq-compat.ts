/**
 * The jq-driven specs under the jq of the GitHub runner (#1308).
 *
 * The workflow and board CLIs are bash over jq, and their specs run whatever `jq` comes first on
 * the PATH: jq 1.7.1 on macOS (`/usr/bin/jq`), so in the local CI, and jq 1.8.1 on GitHub's
 * `ubuntu-latest` (Ubuntu 26.04). The two disagree: since jq 1.8 `null | rtrimstr(...)` is an
 * error where 1.7 passed null through, and a filter green on 11 local jobs failed only on GitHub,
 * after the pull request had left draft (#1305).
 *
 * `npm run test:jq-compat` downloads the pinned jq release once, checks its SHA-256, keeps it in
 * `node_modules/.cache/` (nothing is installed on the machine), and runs those specs again with it
 * first on the PATH. When the jq on the PATH already is the pinned release, the unit job covers it
 * and the run stops there.
 *
 * `--check-runner` runs on GitHub, where the runner image decides the jq: it warns when that jq is
 * no longer the pinned release, which means the pin below has to follow it.
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export interface JqAsset {
  name: string
  sha256: string
}

export interface JqPin {
  version: string
  assets: Record<string, JqAsset>
}

/** The jq of GitHub's `ubuntu-latest` runner (Ubuntu 26.04, apt `1.8.1-4ubuntu2`). Checksums from the release's sha256sum.txt. */
export const JQ_PIN: JqPin = {
  version: '1.8.1',
  assets: {
    'darwin-arm64': { name: 'jq-macos-arm64', sha256: 'a9fe3ea2f86dfc72f6728417521ec9067b343277152b114f4e98d8cb0e263603' },
    'darwin-x64': { name: 'jq-macos-amd64', sha256: 'e80dbe0d2a2597e3c11c404f03337b981d74b4a8504b70586c354b7697a7c27f' },
    'linux-arm64': { name: 'jq-linux-arm64', sha256: '6bc62f25981328edd3cfcfe6fe51b073f2d7e7710d7ef7fcdac28d4e384fc3d4' },
    'linux-x64': { name: 'jq-linux-amd64', sha256: '020468de7539ce70ef1bceaf7cde2e8c4f2ca6c3afb84642aabc5c97d9fc2a0d' }
  }
}

/** Set by the runner for the specs it starts: the jq version they must find on the PATH. */
export const EXPECTED_VERSION_ENV = 'SF_JQ_EXPECTED_VERSION'
/** A jq binary to use instead of the download (an offline machine): it must report the pinned version. */
export const BINARY_OVERRIDE_ENV = 'SF_JQ_COMPAT_BIN'

/** A spec drives jq when it runs one of the bash CLIs or hooks, or names jq itself. */
const DRIVES_JQ = /\.sh\b|\bjq\b/
const UNIT_SPECS = 'src/__tests__/unit'

export function assetFor(platform: string, arch: string, pin: JqPin = JQ_PIN): JqAsset | null {
  return pin.assets[`${platform}-${arch}`] ?? null
}

export function releaseUrl(asset: JqAsset, pin: JqPin = JQ_PIN): string {
  return `https://github.com/jqlang/jq/releases/download/jq-${pin.version}/${asset.name}`
}

/** `jq-1.8.1` → `1.8.1`, `jq-1.7.1-apple` → `1.7.1`; null for anything else. */
export function parseJqVersion(output: string): string | null {
  const match = /^jq-(\d+\.\d+(?:\.\d+)?)/.exec(output.trim())
  return match ? match[1] : null
}

export function cachedBinaryPath(root: string, pin: JqPin = JQ_PIN): string {
  return path.join(root, 'node_modules', '.cache', 'saasfoundry-jq', pin.version, 'jq')
}

/** The version a jq binary reports, or null when it does not run. */
export function jqVersionOf(binary: string): string | null {
  const result = spawnSync(binary, ['--version'], { encoding: 'utf8' })
  if (result.error || result.status !== 0) return null
  return parseJqVersion(result.stdout)
}

export type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>

/**
 * The pinned jq, downloaded once into `node_modules/.cache/` and checked against its SHA-256.
 * A wrong checksum writes nothing: the lane fails rather than run an unverified binary.
 */
export async function ensurePinnedJq(options: { root: string; platform?: string; arch?: string; pin?: JqPin; fetcher?: Fetcher }): Promise<string> {
  const pin = options.pin ?? JQ_PIN
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const asset = assetFor(platform, arch, pin)
  if (!asset) throw new Error(`No jq ${pin.version} release is pinned for ${platform}-${arch}: add it to JQ_PIN in scripts/jq-compat.ts, or set ${BINARY_OVERRIDE_ENV}.`)
  const target = cachedBinaryPath(options.root, pin)
  if (existsSync(target) && sha256(readFileSync(target)) === asset.sha256) return target

  const fetcher = options.fetcher ?? (fetch as unknown as Fetcher)
  const url = releaseUrl(asset, pin)
  const response = await fetcher(url)
  if (!response.ok) throw new Error(`Could not download jq ${pin.version} from ${url} (HTTP ${response.status}).`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const actual = sha256(bytes)
  if (actual !== asset.sha256) throw new Error(`jq ${pin.version} from ${url} has SHA-256 ${actual}, expected ${asset.sha256}: refusing to run it.`)

  mkdirSync(path.dirname(target), { recursive: true })
  const partial = `${target}.${process.pid}.partial`
  writeFileSync(partial, bytes)
  chmodSync(partial, 0o755)
  renameSync(partial, target)
  return target
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** The unit specs that drive jq, relative to the repository root, sorted. */
export function jqSpecs(root: string): string[] {
  const found: string[] = []
  const walk = (relative: string): void => {
    for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const child = path.posix.join(relative, entry.name)
      if (entry.isDirectory()) walk(child)
      else if (entry.name.endsWith('.spec.ts') && DRIVES_JQ.test(readFileSync(path.join(root, child), 'utf8'))) found.push(child)
    }
  }
  walk(UNIT_SPECS)
  return found.sort()
}

/** What `--check-runner` says about the runner's jq: a notice when it is the pinned release, a warning otherwise. */
export function runnerVerdict(runnerVersion: string | null, pin: JqPin = JQ_PIN): { warning: boolean; message: string } {
  if (runnerVersion === pin.version) return { warning: false, message: `The runner's jq is ${pin.version}, the release the local CI pins (test:jq-compat).` }
  const found = runnerVersion ? `jq ${runnerVersion}` : 'no readable jq'
  return {
    warning: true,
    message: `The runner ships ${found}, but the local CI tests under jq ${pin.version} (JQ_PIN in scripts/jq-compat.ts). Move the pin to the runner's release, or a jq filter can again pass locally and fail only here (#1308).`
  }
}

function checkRunner(): number {
  const verdict = runnerVerdict(jqVersionOf('jq'))
  console.log(verdict.warning ? `::warning title=jq pin (#1308)::${verdict.message}` : verdict.message)
  return 0
}

async function runSpecs(root: string, jestArgs: string[]): Promise<number> {
  const onPath = jqVersionOf('jq')
  if (onPath === JQ_PIN.version && !process.env[BINARY_OVERRIDE_ENV]) {
    console.log(`The jq on the PATH is already ${JQ_PIN.version}: the unit job runs the specs under it, nothing more to run.`)
    return 0
  }
  const override = process.env[BINARY_OVERRIDE_ENV]
  const binary = override ? path.resolve(override) : await ensurePinnedJq({ root })
  const version = jqVersionOf(binary)
  if (version !== JQ_PIN.version) {
    console.error(`${binary} reports jq ${version ?? '(unreadable)'}, expected ${JQ_PIN.version}.`)
    return 1
  }
  const specs = jestArgs.length > 0 ? jestArgs : jqSpecs(root)
  console.log(`Running ${jestArgs.length > 0 ? 'the given specs' : `${specs.length} jq-driven unit specs`} under jq ${version} (${binary}); the jq on the PATH is ${onPath ?? 'missing'}.`)
  // jq gets a directory of its own: the cache directory holds nothing else, so only jq is shadowed.
  const env = { ...process.env, PATH: `${path.dirname(binary)}${path.delimiter}${process.env.PATH ?? ''}`, [EXPECTED_VERSION_ENV]: version }
  // The specs go before `--selectProjects`, which takes every name that follows it as a project.
  const jest = spawnSync('npx', ['jest', ...specs, '--selectProjects', 'unit'], { cwd: root, stdio: 'inherit', env })
  if (jest.error) throw jest.error
  return jest.status ?? 1
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === '--check-runner') return checkRunner()
  return runSpecs(path.resolve(__dirname, '..'), argv)
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error)
      process.exitCode = 1
    }
  )
}
