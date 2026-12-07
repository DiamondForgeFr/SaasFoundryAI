import chalk from 'chalk'
import { Command } from 'commander'

import { readManifestFileSafe, replaceManifestFileSafe } from '../manifest-file'
import { acquireManifestMutationLock } from '../scaffold/technical-stack.transaction'
import { declareNotices, declareProjectScan, MOLTEN_CHOICES, promptMoltenChoice, type MoltenChoice } from '../security/declare'
import { describeDeclaration } from '../security/scan-declaration'
import { collectDependencyScan } from '../status/collect'
import { dependencyScanSummary } from '../status/render'
import type { SaaSFoundryManifest } from '../types'
import { fileExists } from '../utils'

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
      const manifest = JSON.parse(snapshot.bytes.toString('utf8')) as SaaSFoundryManifest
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
    const manifest = JSON.parse(snapshot.bytes.toString('utf8')) as SaaSFoundryManifest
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
}
