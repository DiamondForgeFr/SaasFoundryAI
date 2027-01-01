import { join } from 'node:path'

import chalk from 'chalk'
import { Command } from 'commander'

import { readPushRepository } from '../ci/repo-context'
import type { ExistingScan } from '../installers/dependency-scan-detection'
import { assertRemovable, readScanChoice, scanGate } from '../installers/dependency-security-choice'
import type { GithubRepository } from '../lines/protection'
import { readManifestFileSafe, replaceManifestFileSafe } from '../manifest-file'
import { parseManifestText } from '../manifest-text'
import { acquireManifestMutationLock } from '../scaffold/technical-stack.transaction'
import { classifyBlocker } from '../security/blocker/classify'
import { CLASSIFY_VERSION, type ClassifyFailure } from '../security/blocker/contract'
import { ghApiIn, type GhApi } from '../security/blocker/forge'
import { describeAnswer } from '../security/blocker/render'
import { clean } from '../security/blocker/text'
import { declareNotices, declareProjectScan, MOLTEN_CHOICES, promptMoltenChoice, type MoltenChoice } from '../security/declare'
import { applyScanChoice, askConfirm, clearChoice, confirmRemovals, describeChoiceResult, planScanChoice, scanLine } from '../security/scan-choice'
import { describeDeclaration, harnessScanInstalled, type ScanChoiceKind } from '../security/scan-declaration'
import { collectDependencyScan } from '../status/collect'
import { dependencyScanSummary } from '../status/render'
import type { SaaSFoundryManifest } from '../types'
import { fileExists } from '../utils'
import { securityTicketCommand, type SecurityTicketOptions } from './security-ticket'
import { securityUnblockListCommand, securityUnblockVerifyCommand, type SecurityUnblockOptions } from './security-unblock'

const MANIFEST_FILE = '.saasfoundry.json'

export interface SecurityDeclareOptions {
  /** What to do when `.molten/project.json` declares another scan: replace it, adopt it into the manifest, or leave both. */
  molten?: string
  /** Never ask: a difference is reported and nothing is written. */
  nonInteractive?: boolean
  /** Report what would be written, write nothing. */
  dryRun?: boolean
  json?: boolean
}

export interface SecurityStatusOptions {
  json?: boolean
}

function parseMoltenChoice(value: string | undefined): MoltenChoice | undefined {
  if (value === undefined) return undefined
  if ((MOLTEN_CHOICES as readonly string[]).includes(value)) return value as MoltenChoice
  throw new Error(`--molten must be one of ${MOLTEN_CHOICES.join(', ')} (got '${value}').`)
}

function fail(message: string, json: boolean | undefined): void {
  if (json) process.stdout.write(`${JSON.stringify({ error: message })}\n`)
  else console.error(chalk.red(`Error: ${message}`))
  process.exitCode = 1
}

/**
 * `sf security declare` (#1386): declare the project's dependency scan where tools read it, `security.scan` in `.saasfoundry.json`
 * and `ci.security` in a `.molten/project.json` the repository already has. It is what `sf new` and every `sf update` run too, so
 * this is the command that resolves a difference they only reported.
 */
export async function securityDeclareCommand(options: SecurityDeclareOptions = {}): Promise<void> {
  try {
    const choice = parseMoltenChoice(options.molten)
    if (!(await fileExists(MANIFEST_FILE))) throw new Error(`No ${MANIFEST_FILE} found in the current directory: run this from the root of a SaaSFoundryAI project.`)
    const dryRun = options.dryRun === true
    const lock = dryRun ? undefined : await acquireManifestMutationLock(process.cwd())
    try {
      const snapshot = await readManifestFileSafe(MANIFEST_FILE)
      const manifest = parseManifestText(snapshot.bytes.toString('utf8'))
      const mode = dryRun ? 'dry-run' : 'apply'
      const declaration = await declareProjectScan({
        projectRoot: '.',
        manifest,
        mode,
        interactive: options.nonInteractive !== true && options.json !== true && !dryRun && choice === undefined,
        prompt: promptMoltenChoice,
        choice
      })
      if (declaration.manifestChanged && !dryRun) await replaceManifestFileSafe(snapshot, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`))
      const notices = declareNotices(declaration, { mode })
      if (declaration.repositories.some((repository) => repository.molten.state === 'unreadable')) process.exitCode = 1

      if (options.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              securityDeclareVersion: 1,
              dryRun,
              declared: manifest.security?.scan ?? null,
              manifestChanged: declaration.manifestChanged,
              repositories: declaration.repositories.map(({ dir, installed, molten, moltenWritten }) => ({ repository: dir, installed, molten: molten.state, moltenWritten })),
              notices: notices.map((notice) => notice.text)
            },
            null,
            2
          )}\n`
        )
        return
      }

      const declared = manifest.security?.scan
      if (declared) {
        console.log(chalk.bold(`Dependency scan${dryRun && declaration.manifestChanged ? ' (would be recorded in .saasfoundry.json)' : ''}`))
        for (const line of describeDeclaration(declared)) console.log(`  ${line}`)
      } else if (!declaration.repositories.some((repository) => repository.molten.state === 'differs')) {
        console.log(chalk.gray("No dependency scan to declare: the harness's scan is not installed here, and .saasfoundry.json holds no security.scan."))
      }
      for (const notice of notices) console.log(notice.level === 'warn' ? chalk.yellow(notice.text) : chalk.green(notice.text))
      if (declaration.manifestChanged) console.log(chalk.green(`${dryRun ? 'Would record' : 'Recorded'} security.scan in ${MANIFEST_FILE}.`))
    } finally {
      await lock?.close()
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), options.json)
  }
}

/** `sf security status` (#1386): the declared scan and where `.molten/project.json` stands against it. Reads only. */
export async function securityStatusCommand(options: SecurityStatusOptions = {}): Promise<void> {
  try {
    if (!(await fileExists(MANIFEST_FILE))) throw new Error(`No ${MANIFEST_FILE} found in the current directory: run this from the root of a SaaSFoundryAI project.`)
    const snapshot = await readManifestFileSafe(MANIFEST_FILE)
    const manifest = parseManifestText(snapshot.bytes.toString('utf8'))
    const scan = await collectDependencyScan(process.cwd(), manifest)
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ securityStatusVersion: 1, dependencyScan: scan }, null, 2)}\n`)
      return
    }
    console.log(`dependency-scan: ${dependencyScanSummary(scan)}`)
    if (scan.declared) for (const line of describeDeclaration(scan.declared)) console.log(`  ${line}`)
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), options.json)
  }
}

export interface SecurityScanChoiceOptions {
  /** The files to remove, project-relative: each must be one the command lists as removable. Without any, the command asks (and removes nothing unconfirmed). */
  remove?: string[]
  /** What to do when `.molten/project.json` declares another scan than the one the choice declares: replace it, adopt it into the manifest, or leave both. */
  molten?: string
  nonInteractive?: boolean
  dryRun?: boolean
  json?: boolean
}

export interface SecurityScanReadOptions {
  json?: boolean
}

const collectRemove = (value: string, previous: string[] = []): string[] => [...previous, value]

const jsonScan = (scan: ExistingScan) => ({ repository: scan.repository, source: scan.source, path: scan.path, check: scan.check, scanner: scan.scanner, wholeFile: scan.wholeFile })

/** The manifest, parsed, with the snapshot it was read from. */
async function readManifest(): Promise<{ snapshot: Awaited<ReturnType<typeof readManifestFileSafe>>; manifest: SaaSFoundryManifest }> {
  if (!(await fileExists(MANIFEST_FILE))) throw new Error(`No ${MANIFEST_FILE} found in the current directory: run this from the root of a SaaSFoundryAI project.`)
  const snapshot = await readManifestFileSafe(MANIFEST_FILE)
  return { snapshot, manifest: parseManifestText(snapshot.bytes.toString('utf8')) }
}

/** Write the manifest when it differs from what was read. Returns whether it was written. */
async function writeManifest(snapshot: Awaited<ReturnType<typeof readManifestFileSafe>>, manifest: SaaSFoundryManifest): Promise<boolean> {
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)
  if (bytes.equals(snapshot.bytes)) return false
  await replaceManifestFileSafe(snapshot, bytes)
  return true
}

/**
 * `sf security scan keep|replace` (#1387): the developer's choice of dependency scan, recorded once in `.saasfoundry.json` (`security.choice`)
 * and never asked again. `keep` leaves the project's own scan the only one (the harness installs none, and declares the kept scan);
 * `replace` makes the harness's scan the project's, removing only the workflows the developer names or confirms and installing the scan
 * once no other runs one. It is the developer's decision: the guard hook refuses it to a delegated agent.
 */
export async function securityScanChoiceCommand(action: 'keep' | 'replace', options: SecurityScanChoiceOptions = {}): Promise<void> {
  try {
    const moltenChoice = parseMoltenChoice(options.molten)
    if (!(await fileExists(MANIFEST_FILE))) throw new Error(`No ${MANIFEST_FILE} found in the current directory: run this from the root of a SaaSFoundryAI project.`)
    const dryRun = options.dryRun === true
    const choice: ScanChoiceKind = action === 'keep' ? 'project' : 'harness'
    const lock = dryRun ? undefined : await acquireManifestMutationLock(process.cwd())
    try {
      const { snapshot, manifest } = await readManifest()
      const plan = await planScanChoice('.', manifest, choice)
      const named = options.remove ?? []
      const interactive = options.nonInteractive !== true && options.json !== true && !dryRun
      let remove = named
      if (named.length === 0 && interactive && plan.removable.length > 0) {
        remove =
          choice === 'harness'
            ? await confirmRemovals(plan.removable, (path) => `Remove ${path}, the workflow the harness's scan replaces?`)
            : (await askConfirm(`Remove the harness's own scan, now redundant (${plan.removable.join(', ')})?`))
              ? plan.removable
              : []
      }

      if (dryRun) {
        assertRemovable(remove, plan.removable)
        const recorded = readScanChoice(manifest)
        const report = {
          securityScanVersion: 1,
          action,
          dryRun: true,
          choice,
          alreadyRecorded: recorded?.scan === choice,
          found: plan.found.map(jsonScan),
          wouldRemove: remove,
          removable: plan.removable,
          editedHarnessFiles: plan.editedHarnessFiles
        }
        if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
        else {
          console.log(chalk.bold(`sf security scan ${action} (dry run)`))
          console.log(`  would record security.choice: ${choice}${report.alreadyRecorded ? ' (already recorded)' : ''}`)
          for (const scan of plan.found) console.log(`  found: ${scanLine(scan)}`)
          for (const path of remove) console.log(`  would remove: ${path}`)
          const rest = plan.removable.filter((path) => !remove.includes(path))
          if (rest.length > 0) console.log(chalk.gray(`  not removed unless named with --remove: ${rest.join(', ')}`))
        }
        return
      }

      const result = await applyScanChoice({ projectDir: '.', manifest, choice, remove, moltenChoice, interactive: interactive && moltenChoice === undefined, prompt: promptMoltenChoice })
      const written = await writeManifest(snapshot, manifest)
      const notices = declareNotices(result.declaration, { mode: 'apply' })
      if (result.declaration.repositories.some((repository) => repository.molten.state === 'unreadable')) process.exitCode = 1
      const lines = describeChoiceResult(
        action,
        result,
        notices.map((notice) => notice.text)
      )

      if (options.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              securityScanVersion: 1,
              action,
              dryRun: false,
              choice: result.choice,
              changed: result.changed,
              manifestWritten: written,
              found: result.found.map(jsonScan),
              removed: result.removed,
              keptHarnessFiles: result.keptHarnessFiles,
              blocking: result.blocking.map(jsonScan),
              deposits: result.deposits,
              declared: manifest.security?.scan ?? null,
              notices: lines.map((line) => line.text)
            },
            null,
            2
          )}\n`
        )
        return
      }
      for (const line of lines) console.log(line.warn ? chalk.yellow(line.text) : line.text)
    } finally {
      await lock?.close()
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), options.json)
  }
}

/** `sf security scan clear` (#1387): take the recorded choice back, so the developer is asked again. Nothing else changes. */
export async function securityScanClearCommand(options: SecurityScanReadOptions = {}): Promise<void> {
  try {
    if (!(await fileExists(MANIFEST_FILE))) throw new Error(`No ${MANIFEST_FILE} found in the current directory: run this from the root of a SaaSFoundryAI project.`)
    const lock = await acquireManifestMutationLock(process.cwd())
    try {
      const { snapshot, manifest } = await readManifest()
      const { cleared, was } = clearChoice(manifest)
      if (cleared) await writeManifest(snapshot, manifest)
      if (options.json) {
        process.stdout.write(`${JSON.stringify({ securityScanVersion: 1, action: 'clear', cleared, was: was ?? null }, null, 2)}\n`)
        return
      }
      if (cleared)
        console.log(chalk.green(`Cleared security.choice (${was?.scan ?? 'unknown'}) from ${MANIFEST_FILE}: the developer is asked again on the next sf update, and nothing was installed or removed.`))
      else console.log(chalk.gray('No scan choice was recorded: nothing to clear.'))
    } finally {
      await lock.close()
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), options.json)
  }
}

/** `sf security scan status` (#1387): the recorded choice, and for each repository the scans found and whether the harness may install its own. Reads only. */
export async function securityScanStatusCommand(options: SecurityScanReadOptions = {}): Promise<void> {
  try {
    const { manifest } = await readManifest()
    const gate = await scanGate(process.cwd(), manifest)
    const installed = await Promise.all(gate.roots.map((root) => harnessScanInstalled(root.dir === '.' ? process.cwd() : join(process.cwd(), root.dir))))
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            securityScanStatusVersion: 1,
            choice: gate.choice ?? null,
            repositories: gate.roots.map((root, index) => ({
              repository: root.dir,
              harnessScanInstalled: installed[index],
              harnessMayInstall: root.verdict.deposit,
              ...(root.verdict.deposit ? {} : { reason: root.verdict.reason }),
              found: root.found.map(jsonScan)
            }))
          },
          null,
          2
        )}\n`
      )
      return
    }
    console.log(`scan choice: ${gate.choice ? `${gate.choice.scan} (recorded ${gate.choice.decidedAt})` : 'not asked'}`)
    gate.roots.forEach((root, index) => {
      const where = gate.roots.length > 1 ? `${root.label}: ` : ''
      console.log(
        `  ${where}harness scan ${installed[index] ? 'installed' : 'not installed'}; ${root.verdict.deposit ? 'the harness may install it' : `the harness installs none: ${root.verdict.reason}`}`
      )
      for (const scan of root.found) console.log(`    found: ${scanLine(scan)}`)
    })
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), options.json)
  }
}

export interface SecurityClassifyOptions {
  /** The pull request, as the text of its number. */
  pr?: string
  /** The failing check, as the pull request shows it. */
  check?: string
  json?: boolean
}

/** What the command reads from outside the project: `gh`, and the repository `origin` names. The specs stand in for both. */
export interface SecurityClassifyDeps {
  gh?: GhApi
  repository?: () => Promise<GithubRepository | null>
}

/**
 * `sf security classify` (#1522, FR-WORKFLOW-09): is a failing check of a pull request the project's declared dependency scan, and if so which of the
 * blocking advisories of its report are the pull request's own and which are shared. It reads the declaration in `.saasfoundry.json`, then the pull
 * request, its check, the report in the artifact of the run and the diff, on the repository `origin` names. It writes nothing, anywhere.
 *
 * The answer is a versioned document (`securityClassifyVersion`, `contract.ts`); a shared blocker is a verdict (`shared`), never the default: whatever
 * cannot be said safely is `not-classified`, with its reason, and the agent goes on as for an ordinary red check. The exit code is `0` for every answer,
 * `not-classified` ones included, so that an agent reads the verdict and not the failure of a command; it is `1` only when the command cannot be used
 * (no manifest, a pull request that is not a number, no check) (.claude/docs/exit-codes.md).
 */
export async function securityClassifyCommand(options: SecurityClassifyOptions = {}, deps: SecurityClassifyDeps = {}): Promise<void> {
  try {
    if (options.pr === undefined || !/^[1-9]\d{0,8}$/.test(options.pr.trim())) throw new Error('--pr takes the number of a pull request, for example --pr 123.')
    const check = options.check?.trim() ?? ''
    if (check === '' || check.length > 500) throw new Error('--check takes the name of a check, as the pull request shows it, for example --check "Dependency security / Dependency security".')
    const { manifest } = await readManifest()
    const answer = await classifyBlocker(
      { scan: manifest.security?.scan, repository: await (deps.repository ?? (() => readPushRepository(process.cwd())))(), pullRequest: Number(options.pr.trim()), check },
      { gh: deps.gh ?? ghApiIn(process.cwd()) }
    )
    if (options.json) {
      process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`)
      return
    }
    for (const line of describeAnswer(answer)) console.log(line)
  } catch (error) {
    failClassify(error instanceof Error ? error.message : String(error), options.json)
  }
}

/** The command cannot be used: exit `1`. With `--json` the failure is a document too, and it says which version of the answer it belongs to; its text is cleaned like every other one. */
function failClassify(message: string, json: boolean | undefined): void {
  const text = clean(message, 400)
  if (json) {
    const failure: ClassifyFailure = { securityClassifyVersion: CLASSIFY_VERSION, error: text }
    process.stdout.write(`${JSON.stringify(failure)}\n`)
  } else console.error(chalk.red(`Error: ${text}`))
  process.exitCode = 1
}

/** Register `sf security`. */
export function registerSecurityCommands(security: Command): void {
  security
    .command('declare')
    .description(
      'Declare the dependency scan in .saasfoundry.json (security.scan) and in .molten/project.json (ci.security), where tools read it. Never creates .molten/project.json and never replaces another declaration without a choice'
    )
    .option('--molten <choice>', `What to do when .molten/project.json declares another scan: ${MOLTEN_CHOICES.join(', ')}`)
    .option('--non-interactive', 'Never ask: a difference is reported and nothing is written')
    .option('--dry-run', 'Report what would be written, write nothing')
    .option('--json', 'Output the result as JSON (implies --non-interactive)')
    .action((options: SecurityDeclareOptions) => securityDeclareCommand(options))
  security
    .command('status')
    .description('Show the declared dependency scan and whether .molten/project.json says the same')
    .option('--json', 'Output the declaration and the state of each .molten/project.json as JSON')
    .action((options: SecurityStatusOptions) => securityStatusCommand(options))

  const scan = security
    .command('scan')
    .description(
      "One dependency scan per project: record whether the project keeps its own scan or uses the harness's. The choice is the developer's, recorded once in .saasfoundry.json (security.choice), and never asked again"
    )
  const choiceOptions = (command: Command): Command =>
    command
      .option('--remove <path>', 'Remove this file, a workflow the command lists as removable; repeat for several. Nothing is removed that is not named or confirmed', collectRemove, [])
      .option('--molten <choice>', `What to do when .molten/project.json declares another scan than the one this declares: ${MOLTEN_CHOICES.join(', ')}`)
      .option('--non-interactive', 'Never ask: only the files named with --remove are removed')
      .option('--dry-run', 'Report what would be recorded and removed, change nothing')
      .option('--json', 'Output the result as JSON (implies --non-interactive)')
  choiceOptions(scan.command('keep'))
    .description("Keep the project's own dependency scan: the harness installs none, and the kept scan is declared where tools read it. Offers to remove the harness's own scan if it is installed too")
    .action((options: SecurityScanChoiceOptions) => securityScanChoiceCommand('keep', options))
  choiceOptions(scan.command('replace'))
    .description(
      "Replace the project's dependency scan with the harness's: records the choice, removes only the workflows you name or confirm, and installs the harness's scan once no other workflow runs one. A job inside a workflow that does other things is named, never edited"
    )
    .action((options: SecurityScanChoiceOptions) => securityScanChoiceCommand('replace', options))
  scan
    .command('status')
    .description('Show the recorded scan choice, the scans found in each repository and whether the harness may install its own')
    .option('--json', 'Output the choice and the scans found as JSON')
    .action((options: SecurityScanReadOptions) => securityScanStatusCommand(options))
  scan
    .command('clear')
    .description('Take the recorded scan choice back, so the developer is asked again on the next sf update. Installs and removes nothing')
    .option('--json', 'Output the result as JSON')
    .action((options: SecurityScanReadOptions) => securityScanClearCommand(options))
  security
    .command('classify')
    .description(
      "Say whether a failing check of a pull request is the declared dependency scan and, if so, which blocking advisories of its report are the pull request's own and which are shared (a shared blocker). Reads GitHub and writes nothing; exits 0 with a verdict, whatever it is"
    )
    .requiredOption('--pr <number>', 'The pull request whose check failed')
    .requiredOption('--check <name>', 'The failing check, as the pull request shows it: "<workflow> / <job>", or the name of the job')
    .option('--json', 'Output the versioned answer as JSON (securityClassifyVersion)')
    .action((options: SecurityClassifyOptions) => securityClassifyCommand(options))
  security
    .command('ticket')
    .description(
      "File a shared blocker once: classify the failing check of a pull request and, for a shared blocker, add the advisories and the pull request to the open ticket that already lists them, or create one bug in the milestone being prepared. Writes tickets through the project's ticket tool; exits 0 with an answer, 2 when the tool cannot or a rule says no"
    )
    .requiredOption('--pr <number>', 'The pull request whose check failed')
    .requiredOption('--check <name>', 'The failing check, as the pull request shows it: "<workflow> / <job>", or the name of the job')
    .option('--dry-run', 'Say what would be created or changed, write nothing')
    .option('--json', 'Output the versioned answer as JSON (securityTicketVersion)')
    .action((options: SecurityTicketOptions) => securityTicketCommand(options))

  const unblock = security
    .command('unblock')
    .description(
      'Once the fix pull request of a shared blocker is ready: the merge message, then, after the merge, a new reading of each blocked pull request. Neither step merges, pushes or re-runs; each exits 0 with an answer, 2 when the ticket tool cannot or a rule says no'
    )
  const unblockOptions = (command: Command): Command =>
    command
      .requiredOption('--ticket <ticket>', 'The ticket of the shared blocker, as sf security ticket wrote it (its number, or its key on Jira)')
      .requiredOption('--fix <number>', 'The pull request that fixes it')
      .option('--json', 'Output the versioned answer as JSON (securityUnblockVersion)')
  unblockOptions(unblock.command('list'))
    .description(
      'Before the merge: "merge #F, it unblocks #A, #B", said only when the fix is out of draft and green on its exact head; the other pull requests the ticket lists apart, with what each needs. Writes nothing'
    )
    .action((options: SecurityUnblockOptions) => securityUnblockListCommand(options))
  unblockOptions(unblock.command('verify'))
    .description('After the merge: read each blocked pull request with the runs proven to hold the fix, and record in the ticket the run that turned green or the advisory still blocking it')
    .option('--dry-run', 'Say what would be recorded, write nothing')
    .action((options: SecurityUnblockOptions) => securityUnblockVerifyCommand(options))
}
