import chalk from 'chalk'
import { existsSync } from 'fs'
import { lstat, mkdir, readdir, readFile, rmdir, unlink, writeFile } from 'fs/promises'
import { dirname, join } from 'path'

import { applyClaudeMdMigration, planClaudeMdMigration, previewClaudeMdMigration } from '../harness/claude-md-migration'
import { logHarnessSettings, previewHarnessSettings, syncHarnessSettingsForProject } from '../harness/harness-settings'
import { writeMigratedFile } from '../migrations/module/conflict'
import type { ModuleMigration, ModuleMigrationPreview } from '../migrations/module/types'
import { hasTechnicalStack } from '../project-capabilities'
import { SaaSFoundryManifest, isScaffoldManifest, skillsTemplatesPath } from '../types'
import { hashFileContent } from '../utils'
import { STACK_SKILLS } from './core-skills.installer'
import {
  DEPENDENCY_SCAN_SCRIPT,
  DependencySecurityFile,
  assertDependencySecurityWritePathsSafe,
  planDependencySecurity,
  renderDependencySecurityFiles,
  resolveSecurityBranches
} from './dependency-security'
import { rootScanGate } from './dependency-security-choice'

/** Where a deposited skill lives: the Claude copy first, then the shared-agent mirror projected from it. */
const SKILL_ROOTS = ['.claude/skills', '.agents/skills'] as const

/**
 * harness v1 → v2 (#831). Harness v1 deposited `sf-integration-rules` on every
 * project, and on a codebase without the generated stack it triggers on generic
 * requests ("add a module") with conventions that do not apply. The refresh
 * never deletes a file, so this migration removes what the harness deposited:
 *
 * - only files tracked in `fileHashes` whose content still matches — an edited
 *   copy, or a file the harness never deposited, is kept and reported;
 * - a mirror under `.agents/skills` only once its `.claude` source is gone,
 *   since the mirror is re-projected from it on every update;
 * - never on a project with a technical stack, where the skill belongs.
 *
 * The removed files leave `fileHashes` with them. Idempotent: a second run
 * finds no tracked entry left.
 */
export const dropStackSkillsWithoutStack: ModuleMigration = {
  from: 1,
  to: 2,
  name: 'drop-stack-skills-without-stack',
  up: async (projectDir, manifest) => {
    if (hasTechnicalStack(manifest) || !manifest.fileHashes) return
    const hashes = manifest.fileHashes
    const kept: string[] = []
    const removed: string[] = []

    for (const skill of STACK_SKILLS) {
      for (const root of SKILL_ROOTS) {
        const skillDir = `${root}/${skill}`
        for (const relPath of Object.keys(hashes).filter((path) => path.startsWith(`${skillDir}/`))) {
          const fullPath = join(projectDir, relPath)
          if (!existsSync(fullPath)) {
            delete hashes[relPath]
            continue
          }
          // A mirror whose source was kept is projected again from it: it stays, and the source is what is reported
          if (root === '.agents/skills' && existsSync(join(projectDir, '.claude/skills', relPath.slice('.agents/skills/'.length)))) continue
          if (hashFileContent(await readFile(fullPath)) !== hashes[relPath]) {
            kept.push(relPath)
            continue
          }
          await unlink(fullPath)
          delete hashes[relPath]
          removed.push(relPath)
        }
        if (root === '.claude/skills') kept.push(...(await untrackedFiles(projectDir, skillDir, hashes)))
        await removeEmptyDirs(join(projectDir, skillDir))
      }
    }

    if (removed.length > 0) console.log(chalk.gray(`  Removed ${removed.length} file(s) of ${STACK_SKILLS.join(', ')}: it describes the generated SaaS stack, which this project does not have.`))
    if (kept.length > 0) {
      console.log(chalk.yellow(`  Kept ${STACK_SKILLS.join(', ')} files you edited or added — delete them if this project has no generated SaaS stack:`))
      for (const path of [...new Set(kept)].sort()) console.log(chalk.yellow(`    • ${path}`))
    }
  }
}

/**
 * Every version of the per-app `.claude/` files the api and web blueprints ever
 * shipped, by sha256. A monorepo copied them into `apps/{api,web}/.claude/` until
 * #425; a file still matching one of these was never edited.
 */
const SHIPPED_PER_APP_CLAUDE: Record<string, string[]> = {
  'settings.json': ['09b82b52a1ef0a4f38ca0e9a191bdf59494ae85414e9415e1db010194cce9d94', '5b70f3a0ba1389474f0cf4a5344f2b67e3d8b5b565fa3bf726fed761a08fd79e'],
  'README.md': [
    '3de8b4ba4238fe575cdf1035216388f3f9ba90b03916fbd125fbc73a8f65e6e0',
    '6131510f86d99976e9b00c895d9bac26041da4e6638c8321a7e09b3e091b09fe',
    '6682d728953167633a4c96afa691d8fd1bec3909e117f4185d05b65685233b1b',
    '6f22c3772ff25248c4ec7ac75ea3b550f7184a8df3291fcfe0126fc0848b36de',
    '8a2d0055a6fce90a15c9c267a57bfa42b77d73766b48b85e4a60b7a6f1d90f7b',
    '9d38ab654d15539321a49746626a30faadb3597d5381b4ab00d088dfaeef62b6',
    'ae271c504ecdf7b2a624e19b1e851c5ad06e1ae08c6253ac71d693e2ad99a14f',
    'bffdfadd6ba1a085586c030b553de44f8063a5f3eeef1f4f28159554c8e1967c',
    'c9c55af2de399d523b73dda65098c30321232ec1f8b85377cd60a58d47166e66'
  ]
}

/**
 * harness v2 → v3 (#425). A monorepo has a single `.claude/`, at its root, but
 * the api and web blueprints used to leave a copy in each app: a second
 * `SessionStart` hook and a README listing skills the app does not hold.
 *
 * Only files identical to a shipped version are removed; anything edited or
 * added is kept and reported. Multirepo projects are untouched: each repository
 * is a root. Idempotent: a second run finds nothing to remove.
 */
export const dropPerAppClaudeInMonorepo: ModuleMigration = {
  from: 2,
  to: 3,
  name: 'drop-per-app-claude-in-monorepo',
  up: async (projectDir, manifest) => {
    if (manifest.structure !== 'monorepo') return
    const removed: string[] = []
    const kept: string[] = []
    for (const app of ['apps/api', 'apps/web']) {
      const claudeDir = `${app}/.claude`
      if (!existsSync(join(projectDir, claudeDir))) continue
      for (const [name, hashes] of Object.entries(SHIPPED_PER_APP_CLAUDE)) {
        const relPath = `${claudeDir}/${name}`
        const fullPath = join(projectDir, relPath)
        if (!existsSync(fullPath)) continue
        if (hashes.includes(hashFileContent(await readFile(fullPath)))) {
          await unlink(fullPath)
          removed.push(relPath)
        }
      }
      kept.push(...(await untrackedFiles(projectDir, claudeDir, {})))
      await removeEmptyDirs(join(projectDir, claudeDir))
    }

    if (removed.length > 0) console.log(chalk.gray(`  Removed ${removed.length} per-app .claude file(s): a monorepo keeps its Claude configuration at the root.`))
    if (kept.length > 0) {
      console.log(chalk.yellow('  Kept per-app .claude files you edited or added — move what you need to the root .claude/, then delete them:'))
      for (const path of kept.sort()) console.log(chalk.yellow(`    • ${path}`))
    }
  }
}

/**
 * harness v3 → v4 (#938). AGENTS.md is the single instruction file since #937; a project
 * installed before keeps its instructions in CLAUDE.md, which hides AGENTS.md from Claude Code.
 * The instructions move to AGENTS.md section by section — see claude-md-migration.ts for what
 * moves where — and CLAUDE.md goes once every section is read back in AGENTS.md. An AGENTS.md
 * the user wrote gets a `.saasfoundry.new` proposal instead, and CLAUDE.md stays.
 */
export const moveClaudeMdToAgentsMd: ModuleMigration = {
  from: 3,
  to: 4,
  name: 'move-claude-md-to-agents-md',
  preview: async (projectDir, manifest) => previewClaudeMdMigration(await planClaudeMdMigration(projectDir, manifest)),
  up: async (projectDir, manifest) => {
    const result = await applyClaudeMdMigration(projectDir, manifest, await planClaudeMdMigration(projectDir, manifest))
    for (const path of result.migrated) console.log(chalk.gray(`  Moved ${path} into ${path.replace(/CLAUDE\.md$/, 'AGENTS.md')}, the instruction file every agent reads, and removed it.`))
    for (const { path, rewrites, mentions } of result.rewritten) {
      if (rewrites > 0) console.log(chalk.gray(`  Rewrote ${rewrites} reference(s) in ${path} to a removed CLAUDE.md: each now names the AGENTS.md beside it.`))
      if (mentions > 0) console.log(chalk.yellow(`  ${path}: ${mentions} mention(s) of a removed CLAUDE.md in running text were kept as you wrote them — edit those that mean the file.`))
    }
    for (const path of result.removedBridges) console.log(chalk.gray(`  Removed ${path}: a generated bridge to AGENTS.md, which Claude Code now reads directly.`))
    for (const path of result.keptForReview)
      console.log(chalk.yellow(`  ${path}: sections you had edited are kept under "Kept from CLAUDE.md for review" — merge what you still need, then delete them.`))
    for (const path of result.sidecars) {
      const claude = path.replace(/AGENTS\.md\.saasfoundry\.new$/, 'CLAUDE.md')
      console.log(
        chalk.yellow(`  Wrote ${path}: your AGENTS.md was kept as is. Review the proposal, replace AGENTS.md with it, then delete ${claude} — while it exists, Claude Code ignores AGENTS.md.`)
      )
    }
    for (const path of result.localShadows)
      console.log(chalk.yellow(`  Kept ${path}: while it exists, Claude Code ignores AGENTS.md. Move its notes into AGENTS.md or .claude/rules/, then delete it.`))
  }
}

/**
 * harness v4 → v5 (#935). A harness installed before the delegation routing shipped has none of what
 * measures a routed delegation: the `SubagentStop` and `PostToolUse` hooks in `.claude/settings.json`
 * that record each `sf-<tier>` run in the clone's ledger, and the permission rules that read a route, the
 * delegation consent and the routing report without asking. Only the first install and `sf agents refresh`
 * merged them, so a plain `sf update` left an installed project running every delegation unrecorded.
 *
 * This deposits only that file, through the merge `sf update` runs on every run (harness-settings.ts):
 * the project's own keys, hooks and rules are kept, a file that cannot be merged in place (a link, text
 * that is not JSON, a `hooks` or `permissions` of another shape) is left as it is and the proposal goes
 * to `.claude/settings.json.saasfoundry.new`. It is not `writeMigratedFile`, which would replace an
 * untracked file the user owns. This one-shot step, like `sf agents refresh`, also takes away the two
 * `sf agents outcome` rules a pre-release build had pre-approved, and names each one it removes: the
 * every-update merge never removes a rule.
 *
 * Everything else the routing needs follows the CLI by its own path and is not repeated here: the tier
 * agents and the Codex hooks on every update, the AGENTS.md region with the v3 → v4 move. The consent to
 * delegate is never written: only the developer's own answer records it (`sf agents delegation`).
 */
export const wireDelegationCapture: ModuleMigration = {
  from: 4,
  to: 5,
  name: 'wire-delegation-capture',
  preview: async (projectDir, manifest) => previewHarnessSettings(await syncHarnessSettingsForProject(projectDir, manifest, { dryRun: true, revoke: true })),
  up: async (projectDir, manifest) => {
    logHarnessSettings(await syncHarnessSettingsForProject(projectDir, manifest, { revoke: true }))
    // A Codex declaration kept in this clone's Git directory is invisible to the manifest: the refresh wires its hook.
    if (existsSync(join(projectDir, '.codex')) && !manifest.modules?.harness?.agents?.includes('codex')) {
      console.log(chalk.gray('  Run sf agents refresh to wire the Codex delegation capture hook (.codex/hooks.json) for a Codex setup local to this clone.'))
    }
  }
}

type SecurityFileAction = 'create' | 'update' | 'unchanged' | 'sidecar' | 'keep'

/** What the migration does with one file of the scan in this project. */
async function planSecurityFile(projectDir: string, file: DependencySecurityFile, manifest: SaaSFoundryManifest): Promise<SecurityFileAction> {
  const fullPath = join(projectDir, file.path)
  if (!existsSync(fullPath)) return 'create'
  const current = await readFile(fullPath, 'utf8')
  if (current === file.content) return 'unchanged'
  // The policy file holds the project's own reviewed findings: once it exists it is never rewritten.
  if (file.userOwned) return 'keep'
  // A file of that name the harness never wrote (a scan the project had already) is not ours to replace, nor is one the user edited.
  const baseline = manifest.fileHashes?.[file.path]
  return baseline && hashFileContent(current) === baseline ? 'update' : 'sidecar'
}

/**
 * The scan goes to a harness project that has something to scan and no scan of its own (#1387): one that already runs a dependency scan, or
 * whose developer chose to keep it, is left as it is, and the reason names the scan found and the command that decides.
 */
async function decideDependencySecurity(projectDir: string, manifest: SaaSFoundryManifest): Promise<{ deposit: true } | { deposit: false; reason: string }> {
  const root = await rootScanGate(projectDir, { ...manifest, structure: 'cli', projection: undefined })
  const plan = await planDependencySecurity(projectDir, root.verdict)
  return plan.install ? { deposit: true } : { deposit: false, reason: plan.reason }
}

/**
 * harness v5 → v6 (#1384). A project installed before the dependency security scan has none: no script, no policy
 * and no workflow, so a blocking advisory in a runtime dependency is found only when a pull request happens to fail on it.
 * This deposits `scripts/saasfoundry/dependency-scan.cjs` and its policy module, the JSON Schema of the report the scan writes
 * (`scripts/saasfoundry/dependency-report.schema.json`, #1385), `security/dependencies.json` (the project's own from then on:
 * written when absent, never rewritten) and `.github/workflows/dependency-security.yml`, with the same bytes `sf new` writes
 * (`renderDependencySecurityFiles`).
 *
 * A generated project is left alone: the template refresh that follows adds the same files from the builders, as it adds any
 * new template file, and tracks them like the rest of the template. A harness project with no npm lockfile and no go.mod gets
 * nothing, and the update says why. A file of that name that the harness
 * did not write, or that the user edited, stays as it is and the proposal goes to `<path>.saasfoundry.new`. The files
 * written, and those already identical, become the baseline of the next refresh (`fileHashes`), which then follows the CLI
 * like the other harness deposits. Idempotent: a second run finds every file identical.
 */
export const addDependencySecurity: ModuleMigration = {
  from: 5,
  to: 6,
  name: 'add-dependency-security',
  preview: async (projectDir, manifest) => {
    if (isScaffoldManifest(manifest)) return []
    const decision = await decideDependencySecurity(projectDir, manifest)
    if (!decision.deposit) return [{ action: 'skip', source: DEPENDENCY_SCAN_SCRIPT, reason: `dependency security scan not installed: ${decision.reason}` }]
    const files = await renderDependencySecurityFiles(resolveSecurityBranches({ mainBranch: manifest.mainBranch, workflow: manifest.workflow }))
    const previews: ModuleMigrationPreview[] = []
    for (const file of files) {
      const action = await planSecurityFile(projectDir, file, manifest)
      if (action === 'unchanged' || action === 'keep') continue
      previews.push({
        action: action === 'create' ? 'add' : action,
        source: file.path,
        ...(action === 'sidecar' ? { target: `${file.path}.saasfoundry.new` } : {}),
        reason: action === 'sidecar' ? 'a file of that name exists that the harness did not write or you edited: the proposal goes to a sidecar' : 'dependency security scan'
      })
    }
    return previews
  },
  up: async (projectDir, manifest) => {
    if (isScaffoldManifest(manifest)) return
    const decision = await decideDependencySecurity(projectDir, manifest)
    if (!decision.deposit) {
      console.log(chalk.yellow(`  Dependency security scan not installed: ${decision.reason}.`))
      return
    }
    // The scan is written here: a link in the way of its files stops the migration, which the update reports, and nothing else of the harness
    await assertDependencySecurityWritePathsSafe(projectDir)
    const files = await renderDependencySecurityFiles(resolveSecurityBranches({ mainBranch: manifest.mainBranch, workflow: manifest.workflow }))
    const fileHashes: Record<string, string> = {}
    const installed: string[] = []
    const sidecars: string[] = []
    for (const file of files) {
      const action = await planSecurityFile(projectDir, file, manifest)
      if (action === 'keep') continue
      if (action === 'sidecar') {
        const sidecar = join(projectDir, `${file.path}.saasfoundry.new`)
        await mkdir(dirname(sidecar), { recursive: true })
        await writeFile(sidecar, file.content)
        sidecars.push(file.path)
        continue
      }
      if (action !== 'unchanged') {
        await writeMigratedFile(projectDir, file.path, file.content, manifest)
        installed.push(file.path)
      }
      // A baseline is for a file the refresh follows: the policy file is the project's own, it has none
      if (!file.userOwned) fileHashes[file.path] = hashFileContent(file.content)
    }
    if (installed.length > 0) console.log(chalk.gray(`  Installed the dependency security scan: ${installed.join(', ')}. Its policy is security/dependencies.json.`))
    for (const path of sidecars) console.log(chalk.yellow(`  Kept ${path}, which the harness did not write: the scan's version is in ${path}.saasfoundry.new — merge it, or keep your own scan.`))
    return { fileHashes }
  }
}

/** Where the GitHub Projects review listener lives, from the project root. */
export const REVIEW_LISTENER_PATH = '.github/workflows/pr-review-sync.yml'

/**
 * sha256 of every review listener the workflow template shipped before #1409, all on `pull_request_target`: #658, #808,
 * #876, #845 and #848 (the bytes releases 1.0.0 to 1.5.0 deposit). A listener with one of these bytes was never edited.
 */
export const SHIPPED_TARGET_REVIEW_LISTENERS = [
  'd671fc9b1a970a70b8ecb0e95db09a3be649874d6d988918bcffafd273744241',
  '58e653c3b159ee398070e0fb6809263f9c535c9d6c4a45a96492bc09a54010f0',
  'b8c7695e45f86815ef872aee2b3857fc286a95e2a12f4496783b12a7f2a7fc0c',
  '1f765c1e3319f90385992ec62a9df45a3fc0a6da8c04ebd05d21cce07f167e47',
  'a12e811a3a3a17321c9b4e20ebcbde9ab0ed23921b8349122ff6ead2d1315964'
]

const LISTENS_TO_PULL_REQUEST_TARGET = /^\s*pull_request_target\s*:/m

type ReviewListenerAction = 'absent' | 'unchanged' | 'update' | 'sidecar' | 'keep' | 'unsafe'

/** The listener the workflow template ships today: the bytes `sf new` deposits. */
async function shippedReviewListener(): Promise<string> {
  return readFile(join(skillsTemplatesPath, 'workflow', 'github', 'pr-review-sync.yml'), 'utf8')
}

/** What the v6 → v7 migration does with the review listener of this project. */
async function planReviewListener(projectDir: string, shipped: string): Promise<ReviewListenerAction> {
  for (const path of ['.github', '.github/workflows', REVIEW_LISTENER_PATH, `${REVIEW_LISTENER_PATH}.saasfoundry.new`]) {
    const stat = await lstat(join(projectDir, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!stat) {
      if (path.endsWith('.saasfoundry.new')) continue
      return 'absent'
    }
    if (stat.isSymbolicLink() || (path === REVIEW_LISTENER_PATH && (!stat.isFile() || stat.nlink > 1))) return 'unsafe'
  }
  const current = await readFile(join(projectDir, REVIEW_LISTENER_PATH), 'utf8')
  if (current === shipped) return 'unchanged'
  if (SHIPPED_TARGET_REVIEW_LISTENERS.includes(hashFileContent(current))) return 'update'
  // An edited listener that no longer uses pull_request_target was already moved by its owner
  return LISTENS_TO_PULL_REQUEST_TARGET.test(current) ? 'sidecar' : 'keep'
}

/**
 * harness v6 → v7 (#1409). Since 2026-12-02 GitHub blocks `pull_request_target` in public repositories unless an Actions
 * policy allows it, so the review listener every GitHub Projects harness deposited ends each run in `startup_failure` and
 * no ticket moves when a pull request leaves draft or is merged. The listener now runs on `pull_request`.
 *
 * The first install deposits the listener and no refresh ever replaces it (`installWorkflowSkill` keeps an existing file),
 * so this is the only way a harness project receives the change. A listener with the bytes of a shipped version is
 * replaced in place; an edited one that still listens to `pull_request_target` is kept, and the new version goes to
 * `.github/workflows/pr-review-sync.yml.saasfoundry.new`; an edited one already off that trigger, or no listener at all
 * (another tool, or one the project deleted), is left alone. A generated project is left alone too: the template refresh
 * that follows updates the listener `sf new` tracked in `fileHashes`, like any template file. Idempotent: a second run
 * finds the listener identical.
 */
export const moveReviewListenerToPullRequest: ModuleMigration = {
  from: 6,
  to: 7,
  name: 'move-review-listener-to-pull-request',
  preview: async (projectDir, manifest) => {
    if (isScaffoldManifest(manifest)) return []
    const action = await planReviewListener(projectDir, await shippedReviewListener())
    if (action === 'update') return [{ action: 'update', source: REVIEW_LISTENER_PATH, reason: 'review listener moves from pull_request_target to pull_request' }]
    if (action === 'sidecar')
      return [
        {
          action: 'sidecar',
          source: REVIEW_LISTENER_PATH,
          target: `${REVIEW_LISTENER_PATH}.saasfoundry.new`,
          reason: 'your edited review listener still uses pull_request_target: the pull_request version goes to a sidecar'
        }
      ]
    if (action === 'unsafe') return [{ action: 'skip', source: REVIEW_LISTENER_PATH, reason: 'review listener not updated: a link is in its path' }]
    return []
  },
  up: async (projectDir, manifest) => {
    if (isScaffoldManifest(manifest)) return
    const shipped = await shippedReviewListener()
    const action = await planReviewListener(projectDir, shipped)
    if (action === 'update') {
      await writeFile(join(projectDir, REVIEW_LISTENER_PATH), shipped)
      console.log(chalk.gray(`  Moved ${REVIEW_LISTENER_PATH} to the pull_request trigger: GitHub blocks pull_request_target in public repositories by default since 2026-12-02.`))
    } else if (action === 'sidecar') {
      await writeFile(join(projectDir, `${REVIEW_LISTENER_PATH}.saasfoundry.new`), shipped)
      console.log(
        chalk.yellow(
          `  Kept your edited ${REVIEW_LISTENER_PATH}: it still listens to pull_request_target, which GitHub blocks by default in public repositories. The pull_request version is in ${REVIEW_LISTENER_PATH}.saasfoundry.new — merge it.`
        )
      )
    } else if (action === 'unsafe') {
      console.log(chalk.yellow(`  ${REVIEW_LISTENER_PATH} was not updated: a link is in its path. Compare it with the listener the CLI ships and move it to pull_request yourself.`))
    }
  }
}

export const harnessMigrations: ModuleMigration[] = [
  dropStackSkillsWithoutStack,
  dropPerAppClaudeInMonorepo,
  moveClaudeMdToAgentsMd,
  wireDelegationCapture,
  addDependencySecurity,
  moveReviewListenerToPullRequest
]

/** Files under `dir` with no `fileHashes` entry: not deposited by the harness, so never removed. */
async function untrackedFiles(projectDir: string, dir: string, hashes: Record<string, string>): Promise<string[]> {
  const found: string[] = []
  const walk = async (relDir: string): Promise<void> => {
    const entries = await readdir(join(projectDir, relDir), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const relPath = `${relDir}/${entry.name}`
      if (entry.isDirectory()) await walk(relPath)
      else if (!(relPath in hashes)) found.push(relPath)
    }
  }
  await walk(dir)
  return found
}

/** Remove `dir` and its subdirectories bottom-up, stopping at the first one that still holds a file. */
async function removeEmptyDirs(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null)
  if (!entries) return
  for (const entry of entries) if (entry.isDirectory()) await removeEmptyDirs(join(dir, entry.name))
  if ((await readdir(dir)).length === 0) await rmdir(dir)
}
