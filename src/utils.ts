import crypto from 'crypto'
import { execSync } from 'child_process'
import fs from 'fs'
import path from 'path'

import { parseManifestText } from './manifest-text'
import { DbCredentials, SaaSFoundryManifest } from './types'

/**
 * Patterns to ignore when computing file hashes for the manifest.
 * These files are either auto-generated, contain secrets, or are not managed by SaaSFoundryAI.
 */
const HASH_IGNORE_PATTERNS = ['node_modules', '.git', 'dist', 'build', '.next', '.turbo', 'coverage', '.env', '.env.test', 'package-lock.json', '.saasfoundry.json', '.DS_Store', '.saasfoundry.new']

/**
 * Outputs of the generated project's own code generators. The templates ship a first
 * snapshot, then the project regenerates them from its schema and its API: the Prisma
 * client (`src/generated/prisma`), the orval API client (`packages/api-client/src/generated`)
 * and the OpenAPI document the API writes at every start. Tracked as templates, they
 * conflicted on every update and were deleted when a regeneration did not run the
 * generator — 105 of 164 conflicts and 22 of 35 removals on a real project (#874).
 */
const DERIVED_ARTEFACTS = [/(^|\/)src\/generated(\/|$)/, /^apps\/[^/]+\/docs\/openapi\.json$/]

/** Whether `relativePath` is codegen output the project owns, never a template. */
export function isDerivedArtefact(relativePath: string): boolean {
  const normalized = relativePath.split(path.sep).join('/')
  return DERIVED_ARTEFACTS.some((pattern) => pattern.test(normalized))
}

/**
 * Check if a file path should be ignored for hash computation.
 */
function shouldIgnore(filePath: string): boolean {
  const parts = filePath.split(path.sep)
  // `.saasfoundry.new` sidecars are conflict artifacts, never templates —
  // hashing them would pollute the baseline after a conflicted update.
  return parts.some((part) => HASH_IGNORE_PATTERNS.includes(part) || part.endsWith('.saasfoundry.new')) || isDerivedArtefact(filePath)
}

/**
 * Compute SHA-256 hash of a file's content.
 */
export function hashFileContent(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex')
}

/**
 * Walk a directory recursively and compute SHA-256 hashes for all tracked files.
 * Returns a map of relative file paths to their hashes.
 */
export async function computeFileHashes(dir: string): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {}

  async function walk(currentDir: string) {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name)
      const relativePath = path.relative(dir, fullPath)

      if (shouldIgnore(relativePath)) continue

      if (entry.isDirectory()) {
        await walk(fullPath)
      } else if (entry.isFile()) {
        const content = await fs.promises.readFile(fullPath)
        hashes[relativePath] = hashFileContent(content)
      }
    }
  }

  await walk(dir)
  return hashes
}

/**
 * Floor for the CLI's own runtime, and the fallback for a project that declares nothing.
 *
 * It is NOT the version a generated project runs on — that project says so itself, in its
 * `.nvmrc`, and today it says 24. Node 22 ships npm 10.9.7 while the generated
 * `package.json` demands `npm >= 11` with `onFail: "error"`, so driving a generated
 * project from this constant makes every `npm run` refuse to start. See #589.
 */
const REQUIRED_NODE_MAJOR = 22

/**
 * The Node version a project asks for, read from the nearest `.nvmrc` at or above `dir`.
 *
 * Returns null when there is none, which is the signal to fall back rather than to guess.
 */
export function resolveProjectNodeVersion(dir: string): string | null {
  let current = path.resolve(dir)
  // Stop at the filesystem root; `dirname('/')` is `/`, which is the loop's own guard.
  for (;;) {
    const candidate = path.join(current, '.nvmrc')
    if (fs.existsSync(candidate)) {
      const version = fs.readFileSync(candidate, 'utf8').trim()
      if (version) {
        if (!/^v?\d+(?:\.\d+){0,2}$/.test(version)) throw new Error(`Invalid Node.js version in ${candidate}: ${JSON.stringify(version)}`)
        return version
      }
    }
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/**
 * Returns a shell prefix that loads nvm and switches to the Node version the target
 * project declares. Falls back silently if nvm is not available (the user may already
 * have the right version).
 *
 * Pass the directory the command will run in. Without it — or when that directory
 * declares nothing — the CLI's own floor is used, which is what every caller did before
 * `.nvmrc` was allowed to have an opinion.
 */
export function getNvmPrefix(targetDir?: string): string {
  const requested = targetDir ? resolveProjectNodeVersion(targetDir) : null
  const version = requested || String(REQUIRED_NODE_MAJOR)
  return `export NVM_DIR="$HOME/.nvm" && [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" && nvm use ${version} --silent 2>/dev/null; `
}

/**
 * Check that the required Node.js version is available (either active or via nvm).
 * Throws with a clear message if not.
 */
export function checkNodeVersion(): void {
  const currentMajor = parseInt(process.versions.node.split('.')[0], 10)
  if (currentMajor >= REQUIRED_NODE_MAJOR) return

  // Current Node is too old — check if nvm can help
  try {
    const result = execSync(`export NVM_DIR="$HOME/.nvm" && [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" && nvm ls ${REQUIRED_NODE_MAJOR} 2>/dev/null`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    })
    if (result && !result.includes('N/A')) return // nvm has Node 22 available
  } catch {
    // nvm not available or Node 22 not installed
  }

  throw new Error(
    `Node.js >= ${REQUIRED_NODE_MAJOR} is required (current: ${process.versions.node}).\n` +
      `Please install Node ${REQUIRED_NODE_MAJOR} via nvm:\n` +
      `  nvm install ${REQUIRED_NODE_MAJOR}\n` +
      `  nvm use ${REQUIRED_NODE_MAJOR}`
  )
}

/**
 * Validate the name of a project about to be generated or given a technical stack.
 *
 * The stack names its npm packages, its multirepo directories (`apps/<name>-api`), its Docker
 * resources and its default bucket after it, and all of these want a lowercase slug.
 */
export function validateProjectName(name: string): void {
  if (!isProjectSlug(name)) {
    throw new Error(`Invalid project name "${name}": can only contain lowercase letters, numbers, and hyphens`)
  }
}

/** Whether a name meets the slug rule of `validateProjectName`. */
export function isProjectSlug(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z0-9-]+$/.test(name)
}

/**
 * Validate the `projectName` an existing manifest declares (#966).
 *
 * An existing project keeps the name it was given: a harness adopted as `Notulia` or
 * `SaaSFoundryAI` is not renamed by an update, and the harness only prints the name. The name
 * still reaches file paths and shell arguments, so it must be one path segment of letters (any
 * case), digits, dots, underscores and hyphens, starting with a letter or a digit. Every name the
 * slug rule accepts stays accepted, so no project that updated before is refused now.
 *
 * A project with a technical stack keeps the slug rule of `validateProjectName`: its live
 * directories, packages and Docker resources were named after that slug, and the update
 * regenerates them from it.
 */
export function validateManifestProjectName(name: unknown, { technicalStack = false }: { technicalStack?: boolean } = {}): asserts name is string {
  if (technicalStack) {
    validateProjectName(name as string)
    return
  }
  if (isProjectSlug(name)) return
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new Error(`Invalid projectName ${JSON.stringify(name)} in .saasfoundry.json: it must start with a letter or a digit and contain only letters, digits, dots, underscores and hyphens`)
  }
}

/**
 * Generate a secure random string for JWT secrets
 * @param length Length of the secret (default: 64)
 * @returns A secure random string
 */
export function generateJwtSecret(length: number = 64): string {
  return crypto.randomBytes(length).toString('hex')
}

/**
 * Set default values for database credentials if they are empty
 */
export function setDefaultDbCredentials(credentials?: DbCredentials): DbCredentials | undefined {
  if (!credentials) return undefined

  // define db type first
  const dbType = credentials.dbType || 'postgresql'

  return {
    dbType,
    host: credentials.host || 'localhost',
    port: credentials.port || (dbType === 'postgresql' ? '5435' : '1433'),
    user: credentials.user || 'db_dev_user',
    password: credentials.password || 'db_dev_password',
    database: credentials.database || 'db_dev'
  }
}

/**
 * Rename every scaffold-owned resource to the project's own.
 *
 * The blueprints name their network, containers and hosts `saasfoundry-<something>`, and a
 * generated project must own all of them. That was done by hand at fourteen sites across
 * six builders, each covering a different subset — so `nginx.conf` proxied to a host called
 * `saasfoundry-api` while the API container was `<project>-api`, and the containerised web
 * app could not reach its backend at all (#606).
 *
 * One rule instead of fourteen partial lists. `saasfoundry.json`, `saasfoundryai` and
 * `saasfoundry.git` are untouched — the pattern requires the hyphen, which is what makes it
 * a resource name rather than a mention of the tool.
 *
 * The S3 bucket is deliberately NOT covered: it comes from the user's credentials, not from
 * the project name, so its call sites substitute it explicitly and must do so first.
 */
export function applyProjectIdentity(content: string, projectName: string): string {
  return content.replace(/saasfoundry-([a-z0-9-]+)/g, `${projectName}-$1`)
}

/**
 * Point an app's `docker-compose.yml` build at the monorepo root.
 *
 * The blueprint builds from the app's own directory, which is right for a multirepo app.
 * A monorepo Dockerfile copies the root manifests and `packages/`, so building it from
 * `apps/<app>` failed on the first `COPY` (#861).
 */
export function monorepoBuildContext(content: string, app: 'api' | 'web'): string {
  return content.replace(/^(\s+)context: \.\/\n(\s+)dockerfile: Dockerfile$/m, `$1context: ../..\n$2dockerfile: apps/${app}/Dockerfile`)
}

/**
 * Apply regex replacements to a file, skipping it when it does not exist.
 *
 * Overlay-driven scaffolds do not materialise every file on every topology, and a
 * substitution that throws on a missing file would make the port pass topology-aware
 * for no reason.
 */
export async function replaceInFile(filePath: string, replacements: [RegExp, string][]): Promise<void> {
  if (!(await fileExists(filePath))) return
  let content = await fs.promises.readFile(filePath, 'utf8')
  for (const [pattern, replacement] of replacements) content = content.replace(pattern, replacement)
  await fs.promises.writeFile(filePath, content, 'utf8')
}

/**
 * Replace `{{KEY}}` placeholders in the given files with the supplied values.
 * Files that do not exist are skipped silently — overlay-driven scaffolds may
 * not always materialise every targeted file.
 */
export async function substitutePlaceholdersInFiles(filePaths: string[], replacements: Record<string, string>): Promise<void> {
  for (const filePath of filePaths) {
    if (!(await fileExists(filePath))) continue
    let content = await fs.promises.readFile(filePath, 'utf8')
    for (const [key, value] of Object.entries(replacements)) {
      content = content.replace(new RegExp(`\\{\\{${key}\\}\\}`, 'g'), value)
    }
    await fs.promises.writeFile(filePath, content, 'utf8')
  }
}

/**
 * Check if a file exists
 */
export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath, fs.constants.F_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Read the .saasfoundry.json manifest from a project directory
 * Returns null if the file doesn't exist
 */
export async function readManifest(projectPath: string): Promise<SaaSFoundryManifest | null> {
  const manifestPath = path.join(projectPath, '.saasfoundry.json')

  if (!(await fileExists(manifestPath))) {
    return null
  }

  try {
    const content = await fs.promises.readFile(manifestPath, 'utf8')
    return parseManifestText(content)
  } catch (error) {
    console.error(`Error reading manifest: ${error}`)
    return null
  }
}

/**
 * Write the .saasfoundry.json manifest to a project directory
 * Preserves all existing fields and updates only the provided ones
 */
export async function writeManifest(projectPath: string, updates: Partial<SaaSFoundryManifest>): Promise<void> {
  const manifestPath = path.join(projectPath, '.saasfoundry.json')

  // Read existing manifest if it exists
  let manifest: Partial<SaaSFoundryManifest> = {}
  if (await fileExists(manifestPath)) {
    const content = await fs.promises.readFile(manifestPath, 'utf8')
    manifest = parseManifestText(content)
  }

  // Merge updates into existing manifest
  manifest = { ...manifest, ...updates }

  // Write back to file
  await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
}
