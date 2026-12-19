import { Command } from 'commander'
import { createInterface } from 'readline/promises'

import { aliasSpecs, aliasStatus, readAliasPool } from '../harness/kimi-alias-pool'
import { installKimiPool, type KimiPoolResult, type PoolChange } from '../harness/kimi-pool-write'
import { readManifest } from '../utils'
import { runAgentsSubcommand } from './agents.shared'

interface KimiPoolOptions {
  dryRun?: boolean
  yes?: boolean
}

/** The change as a diff: each added line with the place it goes, then the warnings. Nothing is written by printing it. */
function describeChange(change: PoolChange): string {
  const lines: string[] = []
  for (const hunk of change.hunks) {
    lines.push(`@@ ${hunk.where} @@`)
    for (const line of hunk.lines) lines.push(`+${line}`)
  }
  return lines.join('\n') + '\n'
}

async function askYesNo(question: string): Promise<boolean> {
  const readline = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await readline.question(question)).trim())
  } finally {
    readline.close()
  }
}

/**
 * `sf agents kimi-pool install [--dry-run] [--yes]` (#1331): write the `sf-*` model aliases of the routing into the Kimi Code
 * configuration, so `sf agents route --provider kimi` reports `aliasPool: present`. Only the missing tables and keys are added.
 */
async function kimiPoolInstall(options: KimiPoolOptions): Promise<void> {
  await runAgentsSubcommand({}, async () => {
    const specs = aliasSpecs((await readManifest(process.cwd()))?.modules?.harness?.routing)
    const interactive = process.stdin.isTTY === true
    const result: KimiPoolResult = await installKimiPool({
      specs,
      dryRun: options.dryRun === true,
      yes: options.yes === true,
      interactive,
      confirm: async (change, label) => {
        process.stdout.write(describeChange(change))
        for (const warning of change.warnings) process.stderr.write(`Warning: ${warning}\n`)
        return askYesNo(`Write these lines to ${label}? A backup of the file is kept next to it. [y/N] `)
      }
    })
    if (result.status === 'blocked') throw new Error(result.reason)
    if (result.status === 'present') {
      for (const warning of result.warnings) process.stderr.write(`Warning: ${warning}\n`)
      process.stdout.write('aliasPool: present\n')
      return
    }
    if (result.status === 'needs-yes') {
      process.stdout.write(describeChange(result.change))
      for (const warning of result.change.warnings) process.stderr.write(`Warning: ${warning}\n`)
      process.stderr.write(`Error: this writes ${result.label}, and there is no terminal to ask in: pass --yes to write it, or --dry-run to read the change first.\n`)
      process.exitCode = 2
      return
    }
    if (result.status === 'declined') {
      process.stdout.write(`Nothing was written to ${result.label}.\n`)
      return
    }
    if (result.status === 'dry-run') {
      process.stdout.write(describeChange(result.change))
      for (const warning of result.change.warnings) process.stderr.write(`Warning: ${warning}\n`)
      process.stdout.write(`Nothing was written (--dry-run). ${result.label} is unchanged.\n`)
      return
    }
    // A write: the route check runs again on the file as it now stands.
    for (const warning of result.change.warnings) process.stderr.write(`Warning: ${warning}\n`)
    process.stdout.write(`Wrote ${result.label}. The file as it was before is in ${result.backup}.\n`)
    const check = await readAliasPool()
    const missing = specs.map((spec) => spec.alias).filter((alias) => aliasStatus(check, alias) !== 'present')
    if (result.present && missing.length === 0) process.stdout.write('aliasPool: present\n')
    else {
      process.stdout.write(`aliasPool: missing (${missing.join(', ')})\n`)
      process.exitCode = 1
    }
  })
}

/** Register `sf agents kimi-pool install`. */
export function registerKimiPoolCommands(agents: Command): Command {
  const pool = agents.command('kimi-pool').description('Kimi Code: declare the sf-* model aliases of the routing in your Kimi Code configuration')
  pool
    .command('install')
    .description('Add the missing [models.sf-*] tables and [secondary_model.models] keys to your Kimi Code config.toml, after a backup; never changes an existing table')
    .option('--dry-run', 'Print the change and write nothing')
    .option('--yes', 'Write without asking (required when there is no terminal to ask in)')
    .action((options: KimiPoolOptions) => kimiPoolInstall(options))
  return pool
}
