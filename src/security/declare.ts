import { join } from 'node:path'

import inquirer from 'inquirer'

import { readManifestFileSafe, replaceManifestFileSafe } from '../manifest-file'
import { parseManifestText } from '../manifest-text'
import type { SaaSFoundryManifest } from '../types'
import { readMoltenSecurity, writeMoltenSecurity } from './molten-security'
import {
  declarationProblems,
  describeDeclaration,
  harnessScanDeclaration,
  harnessScanInstalled,
  parseDeclaration,
  sameDeclaration,
  scanRepositories,
  type DependencyScanDeclaration
} from './scan-declaration'

/**
 * Declaring the scan where tools read it: `security.scan` in `.saasfoundry.json`, and `ci.security` in a repository's
 * `.molten/project.json` when it has one. `sf new`, every `sf update` and `sf security declare` call it.
 *
 * It reads the disk and is idempotent. It declares only a scan that is there: the harness's own (its script, and the workflow that runs
 * it under the expected names), or a declaration the manifest already holds. It never overwrites a `security.scan`, never creates a
 * `.molten/project.json`, and never replaces a `ci.security` that says something else without the developer's choice.
 */

/** What the developer chooses when `.molten/project.json` already declares a scan that differs from the project's. */
export type MoltenChoice = 'replace' | 'adopt' | 'leave'

export const MOLTEN_CHOICES: readonly MoltenChoice[] = ['replace', 'adopt', 'leave']

export interface MoltenChoiceContext {
  /** The repository the question is about: `the project`, or `apps/<name>-api`. */
  repository: string
  /** The `ci.security` the file holds, as it is written. */
  existing: unknown
  /** `existing` as a declaration, when it has the shape of one. */
  existingDeclaration?: DependencyScanDeclaration
  /** The declaration of the project. */
  proposed: DependencyScanDeclaration
  /** Whether `existing` is a declaration the manifest could hold: adopting an unusable one is refused. */
  canAdopt: boolean
}

export type MoltenChoicePrompt = (context: MoltenChoiceContext) => Promise<MoltenChoice>

export type MoltenOutcome =
  /** The scan is not declared for this repository (nothing installed, nothing in the manifest). */
  | { state: 'not-declared' }
  /** The declaration the manifest holds is not one MoltenTerm accepts: the file is not written. */
  | { state: 'invalid'; problems: string[] }
  /** No `.molten/project.json`: nothing to write, and the CLI never creates it. */
  | { state: 'no-file' }
  /** The file cannot be read or edited safely: it was not touched. */
  | { state: 'unreadable'; message: string }
  /** The file already declares the same scan. */
  | { state: 'same' }
  /** `ci.security` was absent and the declaration was added. */
  | { state: 'added' }
  /** The developer chose to replace the file's `ci.security`. */
  | { state: 'replaced' }
  /** The developer chose to record the file's `ci.security` in the manifest. */
  | { state: 'adopted' }
  /** The developer chose to leave both as they are. */
  | { state: 'left' }
  /** The file declares another scan and nobody chose: nothing was written. */
  | { state: 'differs'; existing: unknown; existingDeclaration?: DependencyScanDeclaration; proposed: DependencyScanDeclaration; reason?: string }

export interface RepositoryDeclaration {
  dir: string
  label: string
  /** The harness's own scan is installed here. */
  installed: boolean
  /** The `security.scan` the repository's manifest holds once this ran. */
  scan?: DependencyScanDeclaration
  /** The manifest of the repository takes `scan` (it did not hold it, or the developer adopted another). */
  manifestChanged: boolean
  molten: MoltenOutcome
  /** `.molten/project.json` was written (on a dry run: would be). */
  moltenWritten: boolean
}

export interface ReconcileRepositoryOptions {
  /** Where the repository is on disk. */
  repoDir: string
  /** Where it is, relative to the project root: `.`, or `apps/<name>-api`. */
  dir: string
  label: string
  /** The `security.scan` the repository's manifest holds. */
  current?: DependencyScanDeclaration
  mode: 'apply' | 'dry-run'
  interactive: boolean
  prompt?: MoltenChoicePrompt
  /** The choice already made (`sf security declare --molten`): no question is asked. */
  choice?: MoltenChoice
  /**
   * The declaration the developer's choice of scan puts in the manifest in place of the one it holds (#1387): the kept scan, or the harness's
   * after a replacement. It is not asked about: the developer decided it through `sf security scan keep|replace`.
   */
  propose?: DependencyScanDeclaration
}

/**
 * Declare the scan of one repository. The declaration is the manifest's, or the harness's when the manifest holds none and the harness's
 * scan is installed. The manifest is the caller's to write (`manifestChanged` says so); `.molten/project.json` is edited here.
 */
export async function reconcileRepository({ repoDir, dir, label, current, mode, interactive, prompt, choice, propose }: ReconcileRepositoryOptions): Promise<RepositoryDeclaration> {
  const installed = await harnessScanInstalled(repoDir)
  const proposed = propose ?? current ?? (installed ? harnessScanDeclaration() : undefined)
  const base = { dir, label, installed, scan: current, manifestChanged: false, moltenWritten: false }
  if (!proposed) return { ...base, molten: { state: 'not-declared' } }

  const problems = declarationProblems(proposed)
  if (problems.length > 0) return { ...base, molten: { state: 'invalid', problems } }

  const recorded = { ...base, scan: proposed, manifestChanged: !current || (propose !== undefined && !sameDeclaration(propose, current)) }
  const write = async (declaration: DependencyScanDeclaration): Promise<{ ok: true } | { ok: false; message: string }> => {
    try {
      await writeMoltenSecurity(repoDir, declaration, { dryRun: mode === 'dry-run' })
      return { ok: true }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  const read = await readMoltenSecurity(repoDir)
  if (read.state === 'no-file') return { ...recorded, molten: { state: 'no-file' } }
  if (read.state === 'error') return { ...recorded, molten: { state: 'unreadable', message: read.message } }
  if (read.state === 'absent') {
    const written = await write(proposed)
    return written.ok ? { ...recorded, molten: { state: 'added' }, moltenWritten: true } : { ...recorded, molten: { state: 'unreadable', message: written.message } }
  }

  const parsed = parseDeclaration(read.security)
  const existingDeclaration = parsed.ok ? parsed.declaration : undefined
  if (existingDeclaration && sameDeclaration(existingDeclaration, proposed)) return { ...recorded, molten: { state: 'same' } }

  const canAdopt = existingDeclaration !== undefined && declarationProblems(existingDeclaration).length === 0
  const context: MoltenChoiceContext = { repository: label, existing: read.security, existingDeclaration, proposed, canAdopt }
  const chosen = choice ?? (interactive && mode === 'apply' && prompt ? await prompt(context) : undefined)
  // The manifest takes the declaration the developer chose a scan for; the file waits for its own choice
  if (chosen === undefined) return { ...(propose ? recorded : base), molten: { state: 'differs', existing: read.security, existingDeclaration, proposed } }

  if (chosen === 'leave') return { ...recorded, molten: { state: 'left' } }
  if (chosen === 'adopt') {
    if (!canAdopt || !existingDeclaration) {
      const reason = parsed.ok ? `it is not usable by MoltenTerm (${declarationProblems(existingDeclaration!).join('; ')})` : `it is not a declaration (${parsed.reason})`
      return { ...base, molten: { state: 'differs', existing: read.security, existingDeclaration, proposed, reason: `the ci.security of .molten/project.json cannot be adopted: ${reason}` } }
    }
    return { ...base, scan: existingDeclaration, manifestChanged: true, molten: { state: 'adopted' } }
  }
  const written = await write(proposed)
  return written.ok ? { ...recorded, molten: { state: 'replaced' }, moltenWritten: true } : { ...recorded, molten: { state: 'unreadable', message: written.message } }
}

export interface DeclareProjectScanOptions {
  /** The project root, where the root manifest is. */
  projectRoot: string
  /** The root manifest, which this updates in place when it takes `security.scan`; the caller writes it. */
  manifest: SaaSFoundryManifest
  mode: 'apply' | 'dry-run'
  interactive: boolean
  prompt?: MoltenChoicePrompt
  choice?: MoltenChoice
  /** The declaration to record for a repository, by its directory (`.`, or `apps/<name>-api`), in place of the one its manifest holds (#1387). */
  proposals?: Record<string, DependencyScanDeclaration>
}

export interface ProjectScanDeclaration {
  repositories: RepositoryDeclaration[]
  /** The root manifest took a `security.scan`: the caller writes it. */
  manifestChanged: boolean
  /** The manifests of a multirepo's repositories this wrote (or would write), relative to the project root. */
  repositoryManifests: string[]
  /** `.molten/project.json` files this wrote (or would write), relative to the project root. */
  moltenFiles: string[]
}

const repositoryPath = (projectRoot: string, dir: string): string => (dir === '.' ? projectRoot : join(projectRoot, dir))

/**
 * Declare the scan of a project, on every repository it has: the project root, or each repository of a multirepo, whose own manifest
 * and `.molten/project.json` are read and written one by one. The root manifest of a multirepo holds the declaration the repositories'
 * manifests are projected from; it takes it only when no repository is waiting for a choice.
 */
export async function declareProjectScan({ projectRoot, manifest, mode, interactive, prompt, choice, proposals }: DeclareProjectScanOptions): Promise<ProjectScanDeclaration> {
  const repositories = scanRepositories(manifest)
  const multirepo = repositories.length > 0 && repositories[0].dir !== '.'
  const result: ProjectScanDeclaration = { repositories: [], manifestChanged: false, repositoryManifests: [], moltenFiles: [] }

  for (const repository of repositories) {
    const repoDir = repositoryPath(projectRoot, repository.dir)
    const manifestPath = join(repoDir, '.saasfoundry.json')
    // A multirepo's repository has its own manifest, unless `sf new` has not projected it yet.
    const snapshot = multirepo ? await readManifestFileSafe(manifestPath).catch(() => undefined) : undefined
    const own = snapshot ? parseManifestText(snapshot.bytes.toString('utf8')) : undefined
    const current = multirepo ? (own ?? manifest).security?.scan : manifest.security?.scan

    const declared = await reconcileRepository({ repoDir, dir: repository.dir, label: repository.label, current, mode, interactive, prompt, choice, propose: proposals?.[repository.dir] })
    result.repositories.push(declared)
    if (declared.moltenWritten) result.moltenFiles.push(repository.dir === '.' ? '.molten/project.json' : `${repository.dir}/.molten/project.json`)
    if (!declared.manifestChanged || !declared.scan) continue

    if (!multirepo) {
      manifest.security = { ...manifest.security, scan: declared.scan }
      result.manifestChanged = true
    } else if (snapshot && own) {
      result.repositoryManifests.push(`${repository.dir}/.saasfoundry.json`)
      if (mode === 'apply') {
        own.security = { ...own.security, scan: declared.scan }
        const text = snapshot.bytes.toString('utf8')
        await replaceManifestFileSafe(snapshot, Buffer.from(`${JSON.stringify(own, null, 2)}${text.endsWith('\n') ? '\n' : ''}`))
      }
    }
  }

  if (multirepo && !manifest.security?.scan && result.repositories.some((declared) => declared.installed) && !result.repositories.some((declared) => declared.molten.state === 'differs')) {
    manifest.security = { ...manifest.security, scan: harnessScanDeclaration() }
    result.manifestChanged = true
  }
  return result
}

/** One thing a declaration run says: `warn` when the developer has something to do, `info` otherwise. The text may span lines. */
export interface DeclareNotice {
  level: 'info' | 'warn'
  text: string
}

/** What a declaration run says, for `sf update`, `sf new` and `sf security declare`. */
export function declareNotices(declaration: ProjectScanDeclaration, { mode }: { mode: 'apply' | 'dry-run' }): DeclareNotice[] {
  const would = mode === 'dry-run'
  const multirepo = declaration.repositories.some((repository) => repository.dir !== '.')
  const notices: DeclareNotice[] = []
  for (const repository of declaration.repositories) {
    const where = multirepo ? `${repository.label}: ` : ''
    const file = multirepo ? `${repository.dir}/.molten/project.json` : '.molten/project.json'
    const outcome = repository.molten
    switch (outcome.state) {
      case 'added':
        notices.push({ level: 'info', text: `${where}${would ? 'Would declare' : 'Declared'} the dependency scan in ${file} (ci.security), where MoltenTerm reads it.` })
        break
      case 'replaced':
        notices.push({ level: 'info', text: `${where}${would ? 'Would replace' : 'Replaced'} ci.security of ${file} with the declaration of the project.` })
        break
      case 'adopted':
        notices.push({ level: 'info', text: `${where}${would ? 'Would record' : 'Recorded'} ci.security of ${file} as security.scan in .saasfoundry.json.` })
        break
      case 'left':
        notices.push({ level: 'warn', text: `${where}${file} and security.scan declare different scans: both were left as they are (sf security declare chooses again).` })
        break
      case 'differs':
        notices.push({ level: 'warn', text: differsNotice(where, file, outcome) })
        break
      case 'unreadable':
        notices.push({ level: 'warn', text: `${where}${outcome.message}: it was not touched. Fix it, then run sf security declare.` })
        break
      case 'invalid':
        notices.push({ level: 'warn', text: `${where}security.scan is not a declaration MoltenTerm accepts (${outcome.problems.join('; ')}): ${file} was not written.` })
        break
      default:
        break
    }
  }
  return notices
}

function differsNotice(where: string, file: string, outcome: Extract<MoltenOutcome, { state: 'differs' }>): string {
  const lines = [`${where}${file} declares a dependency scan (ci.security) that differs from the project's. Nothing was written.`]
  lines.push(`  ${file}:`)
  lines.push(...(outcome.existingDeclaration ? describeDeclaration(outcome.existingDeclaration) : [JSON.stringify(outcome.existing)]).map((line) => `    ${line}`))
  lines.push('  the project:')
  lines.push(...describeDeclaration(outcome.proposed).map((line) => `    ${line}`))
  if (outcome.reason) lines.push(`  ${outcome.reason}.`)
  lines.push(
    "  Choose with sf security declare --molten <replace|adopt|leave>: replace writes the project's declaration into the file, adopt records the file's in .saasfoundry.json, leave keeps both."
  )
  return lines.join('\n')
}

/** Ask which of the two declarations stands: the question `sf update` and `sf new` put to the developer. */
export const promptMoltenChoice: MoltenChoicePrompt = async (context) => {
  const file = context.repository === 'the project' ? '.molten/project.json' : `${context.repository}/.molten/project.json`
  console.log(`\n  ${file} declares a dependency scan (ci.security) that differs from the project's:`)
  console.log(`    ${file}:`)
  for (const line of context.existingDeclaration ? describeDeclaration(context.existingDeclaration) : [JSON.stringify(context.existing)]) console.log(`      ${line}`)
  console.log('    the project:')
  for (const line of describeDeclaration(context.proposed)) console.log(`      ${line}`)
  const choices = [
    { name: `Replace it: write the project's declaration into ${file}`, value: 'replace' },
    ...(context.canAdopt ? [{ name: `Adopt it: record ${file}'s declaration in .saasfoundry.json`, value: 'adopt' }] : []),
    { name: 'Leave both as they are (asked again on the next update)', value: 'leave' }
  ]
  const { choice } = await inquirer.prompt<{ choice: MoltenChoice }>([{ type: 'list', name: 'choice', message: 'Which declaration stands?', choices, default: 'leave' }])
  return choice
}
