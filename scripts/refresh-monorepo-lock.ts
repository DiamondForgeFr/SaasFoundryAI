#!/usr/bin/env node

/**
 * Refresh the lockfile a generated monorepo installs from (#1405).
 *
 * The multirepo locks sit in a directory npm can resolve directly. The monorepo lock cannot: its
 * workspaces are spread over three overlays and named with `{{PROJECT_NAME}}`. This renders a
 * complete monorepo (every dependency-adding module on) under a placeholder-free name, resolves
 * the lock there, checks it with `npm ci --dry-run`, and writes it back with the placeholder.
 *
 *   npm run locks:monorepo                          # sync the lock with the templates, keep every other resolution
 *   npm run locks:monorepo -- --update <pkg>...     # targeted update, for an advisory
 *   npm run locks:monorepo -- --regenerate          # from an empty resolution, for a dependency-upgrade ticket
 *
 * Run it under the generated projects' runtime (Node 24, npm 11 or later): the lock a user
 * installs from is the lock that npm would write.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { renderTechnicalStack } from '../src/renderers/technical-stack.renderer'
import { LOCK_RESOLUTION_NAME, MONOREPO_LOCK_PORTS, MONOREPO_LOCK_TEMPLATE, monorepoLockResolutionConfig, renderMonorepoLock, templateMonorepoLock } from '../src/utils/monorepo-lockfile'

interface Options {
  regenerate: boolean
  update: string[]
}

function parseOptions(argv: string[]): Options {
  const options: Options = { regenerate: false, update: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--regenerate') options.regenerate = true
    else if (argument === '--update') {
      while (index + 1 < argv.length && !argv[index + 1].startsWith('--')) options.update.push(argv[++index])
      if (options.update.length === 0) throw new Error('--update needs at least one package name.')
    } else throw new Error(`Unknown argument: ${argument}`)
  }
  if (options.regenerate && options.update.length > 0) throw new Error('--regenerate already resolves every package: drop --update.')
  return options
}

function npm(args: string[], cwd: string): string {
  return execFileSync('npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}

function assertRuntime(): void {
  const nodeMajor = Number(process.versions.node.split('.')[0])
  const npmMajor = Number(npm(['--version'], process.cwd()).trim().split('.')[0])
  if (nodeMajor !== 24 || npmMajor < 11) {
    throw new Error(`Run this under the generated projects' runtime (Node 24, npm 11 or later; their .nvmrc says 24.19.0). Found Node ${process.versions.node}, npm ${npmMajor}.`)
  }
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2))
  assertRuntime()

  const workspace = await mkdtemp(join(tmpdir(), 'sf-monorepo-lock-'))
  try {
    await renderTechnicalStack({ targetDir: workspace, config: monorepoLockResolutionConfig(), ports: MONOREPO_LOCK_PORTS })
    const lockPath = join(workspace, 'package-lock.json')
    await rm(lockPath, { force: true })
    if (!options.regenerate && existsSync(MONOREPO_LOCK_TEMPLATE)) {
      await writeFile(lockPath, renderMonorepoLock(await readFile(MONOREPO_LOCK_TEMPLATE, 'utf8'), LOCK_RESOLUTION_NAME))
    }

    const quiet = ['--ignore-scripts', '--no-audit', '--no-fund']
    npm(['install', '--package-lock-only', ...quiet], workspace)
    if (options.update.length > 0) npm(['update', ...options.update, '--package-lock-only', ...quiet], workspace)
    npm(['ci', '--dry-run', ...quiet], workspace)

    await writeFile(MONOREPO_LOCK_TEMPLATE, templateMonorepoLock(await readFile(lockPath, 'utf8')))
    console.log(`Wrote ${MONOREPO_LOCK_TEMPLATE}. Run the lock guard next: npx jest src/__tests__/unit/scaffold-lockfiles.spec.ts`)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
