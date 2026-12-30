import inquirer from 'inquirer'
import chalk from 'chalk'
import fs from 'fs/promises'
import { readFileSync } from 'fs'
import path from 'path'
import os from 'os'
import { spawnSync } from 'child_process'
import { isDeepStrictEqual } from 'util'
import {
  DEFAULT_ISSUE_TYPES,
  DEFAULT_WORKING_BRANCH,
  promptWorkflowConfiguration,
  listGlobalWorkflows,
  loadGlobalWorkflow,
  saveGlobalWorkflow,
  setupGitHubProjectWithAutoCreation,
  updateGitHubProjectStatuses,
  WORKFLOW_PRESETS
} from '../prompts/workflow.prompts'
import { pathExists } from 'fs-extra'
import { hasWorkflowSection, installWorkflowSkill, RETIRED_STATUS_SUFFIX, WORKFLOW_SKILL_DIR, type WorkflowSkillInstallResult } from '../installers/workflow-skill.installer'
import { hashFileContent, readManifest } from '../utils'
import { mutateProjectManifestSafe } from '../manifest-file'
import { assertGitBranchName } from '../run'
import {
  assertBoardUrl,
  boardRemediation,
  createBoardRefusal,
  isMissingBoard,
  JIRA_PROJECT_KEY_STEP,
  jiraSetupStep,
  missingBoardNotice,
  missingJiraSetup,
  NO_JIRA_MAPPING,
  NO_JIRA_PROJECT_KEY,
  templateArgument
} from '../utils/workflow-board'
import { isRealFolder, refreshToolFiles, tracesOfJira } from '../installers/workflow-tool-files'
import { claudeSettingsRoots, logHarnessSettings, syncHarnessSettings } from '../harness/harness-settings'
import { boardToolRefusal } from '../utils/board-adapter-contract'
import { getRemoteUrl } from '../utils/git-info'
import { LOCAL_PROBE_BOUNDS } from '../utils/local-probe-bounds'
import { AGENT_LOCAL_CI_CONTEXT, moltenPublishesToGithub, moltenStatusContexts } from '../local-ci-gate'
import { pullRequestGateApplies } from '../lines/pull-requests'
import { readLineSettings } from '../lines/settings'
import { applyTicketKey } from '../workflow/apply-ticket-key'
import { commitPatternInStyle } from '../workflow/commitlint-config'
import { isJiraLabel, readJiraMapping } from '../workflow/jira-mapping'
import type { JiraMappingBlock } from '../workflow/jira-proposal'
import { boardUrlOf, withoutJiraSite } from '../workflow/jira-url'
import { expectedForm, readTicketKey, type TicketKeyStyle } from '../workflow/ticket-key'
import { definitionsStatus } from '../ci/generate'
import { readCiPlacement } from '../ci/placement'
import { prReadyGateSummary, resolvePrReadyGate } from '../ci/pr-ready-gate'
import { localPlatformOf, readRepositoryFacts } from '../ci/repo-context'
import { NOTHING_IN_FOLDER, type JiraSetup, type JiraUseOptions } from './workflow-jira'
import { personThere, setUpJira } from './workflow-jira-create'
import { workflowLine } from './workflow-line'
import { formerTools, settleJiraListener, settleOtherListener } from './workflow-review-listener'
import { reportTicketKeyChange, reportTicketKeyRefusal, setTicketKeyCommand } from './workflow-ticket-key'
import { MOLTEN_PROJECT_FILE } from '../molten-pipeline'
import { workflowStatusNames } from '../status/render'
import type { AIRules, SaaSFoundryManifest, WorkflowStatus, WorkflowTemplate } from '../types'

const WORKFLOWS_DIR = path.join(os.homedir(), '.claude', 'workflows')
const HISTORY_FILE = path.join(WORKFLOWS_DIR, '.history.json')

/**
 * Main workflow command handler
 */
export async function workflowCommand(subcommand?: string, ...args: string[]) {
  // Commands that don't require a project
  const globalCommands = ['list', 'create', 'delete', 'show-template']

  if (!subcommand || subcommand === 'help') {
    showUsage()
    return
  }

  // Options reach the subcommands as arguments; only these take any (#821, #1104, #1433, #1575)
  const stray = ['use', 'set-local-ci', 'set-ticket-key', 'line'].includes(subcommand) ? undefined : args.find((arg) => arg.startsWith('-'))
  if (stray) {
    console.error(chalk.red(`\n❌ Unknown option for \`sf workflow ${subcommand}\`: ${stray}\n`))
    showUsage()
    process.exit(1)
  }

  // Check if we're in a project (unless it's a global command)
  const manifest = await readManifest(process.cwd())

  if (!globalCommands.includes(subcommand) && !manifest) {
    console.error(chalk.red('\n❌ Not a SaaSFoundryAI project (no .saasfoundry.json found)\n'))
    console.log(chalk.gray('Global commands available everywhere:'))
    console.log(chalk.gray('  sf workflow list'))
    console.log(chalk.gray('  sf workflow create <name>'))
    console.log(chalk.gray('  sf workflow show-template <name>\n'))
    process.exit(1)
  }

  switch (subcommand) {
    // Project-level commands
    case 'show':
      showWorkflowConfig(manifest!)
      break
    case 'use':
      await useTemplate(manifest!, args)
      break
    case 'set-working-branch':
      await setWorkflowBranch(manifest!, 'workingBranch', args[0])
      break
    case 'set-pr-target-branch':
      await setWorkflowBranch(manifest!, 'prTargetBranch', args[0])
      break
    case 'set-local-ci':
      await setLocalCi(manifest!, args)
      break
    case 'set-ticket-key':
      await setTicketKeyCommand(process.cwd(), args)
      break
    case 'set-ai-rules':
      await setAIRules(manifest!)
      break
    case 'validate':
      await validateWorkflowConfig(manifest!)
      break
    case 'line':
      await workflowLine(manifest!, args)
      break
    case 'save':
      await saveAsTemplate(manifest!, args[0])
      break

    // Global template commands
    case 'list':
      await listTemplates()
      break
    case 'create':
      await createTemplate(args[0])
      break
    case 'delete':
      await deleteTemplate(args[0])
      break
    case 'show-template':
      await showTemplate(args[0])
      break

    default:
      console.log(chalk.red(`\n❌ Unknown subcommand: ${subcommand}\n`))
      showUsage()
      process.exit(1)
  }
}

function showUsage() {
  console.log(chalk.blue('\nUsage: sf workflow <subcommand> [options]\n'))
  console.log(chalk.bold('Project-level commands:'))
  console.log('  show                        Display current workflow configuration')
  console.log('  use <template>              Apply a global template to current project')
  console.log('      [--project-url <url> | --create-board]  Attach an existing board, or create a GitHub Projects one')
  console.log('      [--project-key <KEY>] [--mapping <file>]  Jira: the project, and which status and issue type stand for each one (exit 0, 2 refused, 1 not checked)')
  console.log('      --create-project [--project-key <KEY>] [--project-name <name>] [--account <setup account>]  Jira: create the project, then map it; asks, on a terminal only')
  console.log('      --create-project … --dry-run  Show what a creation would send, and create nothing')
  console.log('      [--pr-listener]  Jira: install the job that moves tickets on pull request events; it needs a Jira token in the GitHub secrets')
  console.log('  set-working-branch <branch> Change the working branch')
  console.log('  set-pr-target-branch <branch> Change the branch pull requests target')
  console.log('  set-local-ci <context...>   Record the commit statuses that must be green before review (local CI gate)')
  console.log('      [--from-molten | --none | --clear]  From the jobs of .molten/project.json, "no local CI", or back to the derived list')
  console.log('  set-ticket-key <KEY>        Write tickets as keys (PROJ-12): the manifest, commitlint and the branch guard follow (exit 0, 2 refused, 1 failed and put back)')
  console.log('      [--number]              Back to issue numbers (#12), instead of a key')
  console.log('  set-ai-rules                Modify AI development rules')
  console.log('  validate                    Validate workflow configuration')
  console.log('  line list                   List the release line, the working branch, the milestone lines and the streams, in release order')
  console.log('      [--json] [--no-network] [--fetch] [--timeout <s>]  As JSON, without asking the ticket tool, after fetching origin, or with a time limit per call')
  console.log('  line gate <freeze|release>  Check that the milestone of a line holds no open ticket before it is frozen or released (exit 0, 2 refused, 1 unknown)')
  console.log('      [<version|branch>] [--ticket <id>] [--json] [--timeout <s>]  The version or branch, the release ticket to leave out, as JSON, or with a time limit per call')
  console.log('  line create                 Cut a line on origin and protect it: --milestone <version>, --stream <name> [--label <label>], or --freeze [<version>] (gated)')
  console.log('      [--ticket <id>] [--dry-run] [--timeout <s>]  The release ticket to leave out of the gate, print the plan and change nothing, or a time limit per call')
  console.log('  line sync                   Bring each line onto the line before it, nearest first, with its open ticket branches (rebase or merge, exit 0, 2 refused or conflict, 1 failed)')
  console.log('      [--dry-run] [--timeout <s>]  Print the plan and change nothing, or a time limit per call')
  console.log('  line move <ticket> <ver>    Move a ticket to the line of another milestone: retarget its open pull request, or apply its merged work again (exit 0, 2 refused, 1 failed)')
  console.log('      [--dry-run] [--timeout <s>]  Print the plan and change nothing, or a time limit per call')
  console.log('  line land <ver|branch>      Land a line on the working branch through a draft pull request you merge, then retarget its pull requests and delete it (exit 0, 2 refused, 1 failed)')
  console.log('      [--stream <name>] [--ticket <id>] [--dry-run] [--timeout <s>]  A stream instead of a version, a ticket for the title, print the plan and change nothing, or a time limit per call')
  console.log('  save <name>                 Save as global template')
  console.log()
  console.log(chalk.bold('Global template commands:'))
  console.log('  list                        List all templates')
  console.log('  create <name>               Create new template')
  console.log('  delete <name>               Delete template')
  console.log('  show-template <name>        View template details\n')
}

// ============================================================================
// Project-level commands
// ============================================================================

function showWorkflowConfig(manifest: SaaSFoundryManifest) {
  const { workflow, aiRules } = manifest

  if (!workflow) {
    console.log(chalk.yellow('\n⚠️  No workflow configured\n'))
    return
  }

  console.log(chalk.blue('\n📋 Workflow Configuration\n'))

  if (workflow.template) {
    console.log(chalk.bold('Template:'), chalk.cyan(workflow.template))
  }
  console.log(chalk.bold('Tool:'), workflow.tool)
  const boardUrl = boardUrlOf(workflow)
  if (boardUrl) {
    console.log(chalk.bold('Project URL:'), boardUrl)
  }
  // One line for the key, in the words of the tool. Number style is what a project has without the field, so outside Jira only another style is worth a line (#1575)
  const ticketKey = readTicketKey(manifest)
  if (!ticketKey.ok) console.log(chalk.bold('Tickets:'), chalk.red(ticketKey.issue))
  else if (workflow.tool === 'jira') console.log(chalk.bold('Project key:'), ticketKey.key.style === 'key' ? ticketKey.key.projectKey : chalk.yellow('not set'))
  else if (ticketKey.key.style === 'key') console.log(chalk.bold('Tickets:'), expectedForm(ticketKey.key))
  console.log(chalk.bold('Working branch:'), chalk.cyan(workflow.workingBranch))
  console.log(chalk.bold('PR target branch:'), workflow.prTargetBranch)
  console.log(chalk.bold('Require code review:'), workflow.requireCodeReview ? 'Yes' : 'No')
  // The check that makes a pull request ready, where the placement puts it: the statuses the local CI gate requires before review and where that
  // list comes from (#1104), or the required checks of the base branch on GitHub (#1417)
  const prReady = resolvePrReadyGate(process.cwd(), manifest)
  const gate = prReady.statuses
  const gateColour = gate === undefined ? (text: string) => text : 'error' in gate ? chalk.red : gate.unrequiredMoltenStatuses ? chalk.yellow : (text: string) => text
  console.log(chalk.bold(prReady.mode === 'forge' ? 'Pull-request-ready gate:' : 'Local CI gate:'), gateColour(prReadyGateSummary(prReady)))
  if (gate !== undefined && !('error' in gate) && gate.source !== 'manifest-none') {
    for (const context of gate.requiredStatuses) console.log(chalk.gray(`  - ${context}`))
  }

  if (workflow.validated !== undefined) {
    console.log(chalk.bold('Validated:'), workflow.validated ? chalk.green('Yes') : chalk.yellow('No'))
    if (workflow.lastValidated) {
      console.log(chalk.gray(`  Last validated: ${workflow.lastValidated}`))
    }
  }

  printAIRules(aiRules, 'Not set. Run `sf workflow set-ai-rules` to choose them.')

  // The statuses in the order of the manifest, by name: each entry is an object, which printed as [object Object] (#1249)
  console.log(chalk.blue('\n📊 Workflow Statuses\n'))
  const statuses = workflowStatusNames(workflow)
  if (statuses.length) {
    statuses.forEach((name, index) => console.log(`  ${chalk.gray(`${index + 1}.`)} ${name}`))
  } else {
    console.log(chalk.gray('  (none recorded)'))
  }
  console.log()
}

interface UseOptions {
  templateName?: string
  projectUrl?: string
  createBoard: boolean
  jira: JiraUseOptions
  /** Installs the job that moves Jira tickets on pull request events (#1582). */
  prListener: boolean
}

const USE_USAGE = [
  'Usage: sf workflow use <template-name> [--project-url <url> | --create-board]',
  '       sf workflow use <template-name> [--project-key <KEY>] [--mapping <file>]   (Jira)',
  '       sf workflow use <template-name> --create-project [--project-key <KEY>] [--project-name <name>] [--account <setup account>] [--dry-run]   (Jira)',
  '       Add --pr-listener to install the job that moves tickets on pull request events. It needs a Jira token in the GitHub secrets.   (Jira)\n'
].join('\n')

/** The options of `USE_USAGE`; any other flag is refused rather than ignored. */
export function parseUseArgs(args: string[]): UseOptions {
  const options: UseOptions = { createBoard: false, jira: {}, prListener: false }
  const withValue = new Map<string, { needs: string; set: (value: string) => void }>([
    ['--project-url', { needs: 'the board URL', set: (value) => void (options.projectUrl = value) }],
    ['--project-key', { needs: 'the key of the Jira project', set: (value) => void (options.jira.projectKey = value) }],
    ['--mapping', { needs: 'a file that holds the Jira mapping', set: (value) => void (options.jira.mapping = value) }],
    ['--project-name', { needs: 'the name of the Jira project to create', set: (value) => void (options.jira.projectName = value) }],
    ['--account', { needs: 'the label of the account that administers Jira', set: (value) => void (options.jira.account = value) }]
  ])
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    const [flag] = arg.split('=', 1)
    const option = withValue.get(flag)
    if (option) {
      const value = arg === flag ? args[++i] : arg.slice(flag.length + 1)
      if (!value || value.startsWith('-')) throw new Error(`${flag} needs ${option.needs}`)
      option.set(value)
    } else if (arg === '--create-board') {
      options.createBoard = true
    } else if (arg === '--create-project') {
      options.jira.create = true
    } else if (arg === '--pr-listener') {
      options.prListener = true
    } else if (arg === '--dry-run') {
      options.jira.dryRun = true
    } else if (arg.startsWith('-')) {
      // Without its value: it could be a token, which no option takes
      throw new Error(`Unknown option for \`sf workflow use\`: ${flag}`)
    } else if (options.templateName === undefined) {
      options.templateName = arg
    } else {
      throw new Error(`Unexpected argument for \`sf workflow use\`${isJiraLabel(arg) ? `: ${arg}` : ''}`)
    }
  }
  if (options.projectUrl && options.createBoard) throw new Error('--project-url and --create-board are exclusive: attach an existing board, or create one.')
  const { create, mapping, projectName, account, dryRun } = options.jira
  if (create && mapping !== undefined) throw new Error('--mapping and --create-project are exclusive: map a Jira project that exists, or create one.')
  if (!create && (projectName !== undefined || account !== undefined || dryRun)) throw new Error('--project-name, --account and --dry-run go with --create-project.')
  return options
}

async function useTemplate(manifest: SaaSFoundryManifest, args: string[]) {
  let options: UseOptions
  try {
    options = parseUseArgs(args)
  } catch (error) {
    console.error(chalk.red(`\n❌ ${error instanceof Error ? error.message : String(error)}\n`))
    console.log(USE_USAGE)
    process.exit(1)
  }
  const templateName = options.templateName
  if (!templateName) {
    console.error(chalk.red('\n❌ Template name is required\n'))
    console.log(USE_USAGE)
    process.exit(1)
  }

  // Saved templates first, then built-in presets (saasfoundry | solo) — the
  // preset path is the in-place upgrade/downgrade between team and solo:
  // tool, URLs and branch config come from the current manifest, only the
  // status set (and docs) change. Tickets, issue types and labels stay valid.
  let template = await loadGlobalWorkflow(templateName)
  let templateFromManifest = false

  if (!template) {
    const presetKey = templateName.toLowerCase() as keyof typeof WORKFLOW_PRESETS
    const preset = WORKFLOW_PRESETS[presetKey]
    if (preset) {
      templateFromManifest = true
      template = {
        name: preset.name,
        tool: manifest.workflow?.tool ?? 'none',
        workingBranch: manifest.workflow?.workingBranch,
        prTargetBranch: manifest.workflow?.prTargetBranch,
        requireCodeReview: manifest.workflow?.requireCodeReview,
        statuses: preset.statuses,
        issueTypes: preset.issueTypes,
        branchNaming: manifest.workflow?.branchNaming,
        commitFormat: manifest.workflow?.commitFormat,
        aiRules: manifest.aiRules
      }
    }
  }

  if (!template) {
    console.error(chalk.red(`\n❌ Template "${templateName}" not found\n`))
    console.log('Run: sf workflow list (or use a built-in preset: saasfoundry | solo)\n')
    process.exit(1)
  }

  // A tool whose adapter declares no contract would be refused by every workflow script (#1503): nothing is written
  const refusal = boardToolRefusal(template.tool)
  if (refusal) {
    // A preset takes its tool from the manifest of the project, not from itself: say whose tool it is
    const subject = templateFromManifest
      ? `The workflow tool of this project is ${template.tool}`
      : `Template "${templateName}" names ${/^[A-Za-z][\w-]{0,31}$/.test(template.tool) ? template.tool : 'an unknown tool'}`
    console.error(chalk.red(`\n❌ ${subject}, which cannot be used yet.`))
    console.error(chalk.red(`   ${refusal}\n`))
    console.log('Run: sf workflow create <name> to pick a supported tool, then sf workflow use <name>\n')
    process.exit(1)
  }

  if (template.tool !== 'jira' && options.jira.create) {
    console.error(chalk.red(`\n❌ --create-project creates a Jira project, and this workflow uses ${template.tool === 'none' ? 'no ticket tool' : template.tool}.`))
    console.error('   Make a template that uses Jira with `sf workflow create <name>`, then run `sf workflow use <name> --create-project`.\n')
    process.exit(1)
  }
  if (template.tool !== 'jira' && (options.jira.projectKey !== undefined || options.jira.mapping !== undefined)) {
    console.error(chalk.red(`\n❌ --project-key and --mapping set up a Jira project, and this workflow uses ${template.tool}.\n`))
    process.exit(1)
  }
  if (template.tool !== 'jira' && options.prListener) {
    console.error(chalk.red(`\n❌ --pr-listener installs the job that moves Jira tickets, and this workflow uses ${template.tool === 'none' ? 'no ticket tool' : template.tool}.\n`))
    process.exit(1)
  }
  const projectUrl = await resolveUseBoard(manifest, template, options)
  // A template recorded before Jira had types to map declares none (#1577)
  const appliedTemplate = template.tool === 'jira' ? { ...template, issueTypes: template.issueTypes ?? DEFAULT_ISSUE_TYPES } : template
  const workflowWith = (jira: JiraMappingBlock | undefined) => workflowAfterUse(manifest.workflow, appliedTemplate, templateName, projectUrl, jira)
  const applyTemplateWith =
    (setup: JiraSetup | undefined) =>
    (current: SaaSFoundryManifest): void => {
      current.workflow = workflowAfterUse(current.workflow, appliedTemplate, templateName, projectUrl, setup?.jira)
      if (appliedTemplate.aiRules !== undefined) current.aiRules = appliedTemplate.aiRules
      setup?.assertVerified(current)
    }
  /** Every refusal of the write below that can be known before a Jira project is created (#1581). */
  const rehearse = async (key: TicketKeyStyle): Promise<void> => {
    await applyTicketKey(process.cwd(), key, { also: applyTemplateWith(undefined), dryRun: true })
  }
  const jiraSetup =
    appliedTemplate.tool === 'jira' ? await setUpJira({ root: process.cwd(), manifest, templateName, options: options.jira, prListener: options.prListener, workflowWith, rehearse }) : undefined
  // Said, with its exit code, by the setup: nothing is written
  if (appliedTemplate.tool === 'jira' && jiraSetup === undefined) return

  let applied = false
  const write = async (recorded?: () => void): Promise<boolean> =>
    (applied = await writeTemplate({ manifest, appliedTemplate, templateName, jiraSetup, applyTemplate: applyTemplateWith(jiraSetup), recorded }))
  if (jiraSetup?.created) await jiraSetup.created.record(write)
  else await write()

  // Last, so that the secrets to set end the output
  if (applied && appliedTemplate.tool === 'jira') {
    await settlingListener(async () =>
      settleJiraListener({ root: process.cwd(), manifest: (await readManifest(process.cwd()))!, templateName, requested: options.prListener, personThere: personThere() })
    )
  }
}

/** The workflow is written by now: a listener that cannot be is one thing left to do, with exit 1. */
async function settlingListener(settle: () => Promise<void>): Promise<void> {
  try {
    await settle()
  } catch (error) {
    console.error(chalk.red(`\n❌ The workflow is applied, but the job that moves tickets on pull request events is not settled: ${error instanceof Error ? error.message : String(error)}`))
    console.error('   Once that is fixed, run the command again.\n')
    process.exitCode = 1
  }
}

interface TemplateWrite {
  /** The manifest before the command. */
  manifest: SaaSFoundryManifest
  appliedTemplate: WorkflowTemplate
  templateName: string
  jiraSetup: JiraSetup | undefined
  applyTemplate: (current: SaaSFoundryManifest) => void
  /** Called once the manifest holds the template. */
  recorded?: () => void
}

/** Writes the manifest, then every file that follows it. False when the project refused, which is said, and nothing was written. */
async function writeTemplate({ manifest, appliedTemplate, templateName, jiraSetup, applyTemplate, recorded }: TemplateWrite): Promise<boolean> {
  let appliedManifest: SaaSFoundryManifest
  // The root leaves Jira once, and an app that could not follow then does on a later run
  const traces = appliedTemplate.tool === 'jira' ? undefined : await tracesOfJira(process.cwd(), manifest)
  const leavesJira = traces !== undefined && (manifest.workflow?.tool === 'jira' || traces.manifests)
  const former = traces === undefined ? new Map<string, string | undefined>() : await formerTools(process.cwd(), manifest)
  // The tickets become GitHub issues, or Jira keys (#1575, #1577): commitlint and the files that show a commit follow in the same write. A project that leaves
  // Jira for no tool keeps its key, and goes the same way: the apps of a multirepo project follow
  const declared = readTicketKey(manifest)
  const key =
    jiraSetup?.key ??
    (appliedTemplate.tool === 'github-projects' && (leavesJira || !hasNumberTickets(manifest.workflow)) ? { style: 'number' as const } : leavesJira && declared.ok ? declared.key : undefined)
  if (key !== undefined) {
    try {
      const change = await applyTicketKey(process.cwd(), key, { also: applyTemplate, appsLeaveJira: leavesJira })
      reportTicketKeyChange(change)
      appliedManifest = change.manifest
    } catch (error) {
      if (reportTicketKeyRefusal(error, jiraSetup?.created && NOTHING_IN_FOLDER)) return false
      throw error
    }
  } else appliedManifest = await mutateProjectManifestSafe(process.cwd(), applyTemplate)
  recorded?.()
  await updateWorkflowHistory(templateName)

  // Regenerate the workflow skill so SKILL.md and the statuses/ docs match
  // the new status set — without this, an in-place preset upgrade leaves the
  // agent documentation describing the previous workflow.
  if (appliedManifest.workflow?.tool !== 'none') {
    const result = await switchWorkflowSkill(process.cwd(), manifest.workflow, appliedManifest)
    console.log(chalk.green('✅ Workflow skill regenerated (SKILL.md + statuses docs)'))
    if (result.removed.length) console.log(chalk.gray(`   Removed ${result.removed.length} status document(s) of the previous preset, which this one does not ship.`))
    for (const { path: docPath, keptAs } of result.kept) {
      console.log(
        chalk.yellow(
          keptAs === docPath
            ? `⚠️  ${docPath}: edited, and an earlier ${path.basename(docPath)}${RETIRED_STATUS_SUFFIX} exists; left in place. Reconcile both, then delete it: this preset does not ship it.`
            : `⚠️  ${docPath}: edited, and this preset does not ship it; kept as ${keptAs}. Merge what you still need, then delete it.`
        )
      )
    }
    if (await pathExists(path.join(process.cwd(), '.agents/skills/sf-workflow'))) {
      console.log(chalk.gray('   The shared copy under .agents/skills follows with `sf agents refresh --scope shared`.'))
    }
  }

  const followed = jiraSetup === undefined && !leavesJira && !traces?.files ? true : await followTool(process.cwd(), appliedManifest, templateName)

  // The commands of the Jira board that only read are allowed like those of the GitHub one. The merge adds, and takes nothing away
  if (appliedManifest.workflow?.tool === 'jira') {
    // An app reached through a link belongs to another checkout, and is not touched
    for (const root of await claudeSettingsRoots(process.cwd(), appliedManifest)) {
      if (await isRealFolder(process.cwd(), root)) logHarnessSettings([await syncHarnessSettings(process.cwd(), root, { tool: 'jira' })])
    }
  } else await settlingListener(() => settleOtherListener(process.cwd(), appliedManifest, former, leavesJira || traces?.files === true))

  // Align the GitHub Project board with the new status set (best-effort).
  if (appliedManifest.workflow?.tool === 'github-projects' && appliedManifest.workflow.projectUrl && appliedManifest.workflow.statuses?.length) {
    await updateGitHubProjectStatuses(appliedManifest.workflow.projectUrl, appliedManifest.workflow.statuses)
  }

  console.log(
    followed
      ? chalk.green(`\n✅ Workflow template "${templateName}" applied\n`)
      : chalk.yellow(`\n⚠️  Workflow template "${templateName}" recorded, but the project does not follow it everywhere yet: see above\n`)
  )
  if (appliedManifest.workflow && isMissingBoard(appliedManifest.workflow)) {
    console.log(chalk.yellow(`⚠️  ${missingBoardNotice(appliedManifest.workflow)}`))
    console.log(chalk.gray(`   ${boardRemediation(appliedManifest.workflow)}\n`))
  }
  return true
}

type ManifestWorkflow = NonNullable<SaaSFoundryManifest['workflow']>

/**
 * The adapter of the root and the workflow files of each app, on the way to Jira or back (#1577). False when an app or a file does not follow yet: the developer
 * is told which, and the command does not end on a plain success.
 */
async function followTool(root: string, applied: SaaSFoundryManifest, templateName: string): Promise<boolean> {
  const { written, kept, setAside, unfinished, failed } = await refreshToolFiles(root, applied)
  if (written.length > 0) console.log(chalk.green(`✅ ${written.length} file(s) of the ${applied.workflow?.tool} adapter and of the apps written`))
  for (const file of setAside) console.log(chalk.yellow(`⚠️  ${file}: edited, and this preset does not ship it. Merge what you still need, then delete it.`))
  for (const file of kept) console.log(chalk.yellow(`⚠️  ${file} may hold your edits, so it is kept: merge ${file}.saasfoundry.new into it, then delete that file.`))
  for (const { path: app, why } of unfinished) console.log(chalk.yellow(`⚠️  ${app} does not follow yet: ${why}.`))
  if (unfinished.length > 0) console.log(chalk.gray(`   Once that is settled, run \`sf workflow use ${templateName}\` again in the project root.`))
  // The root says so for its own copy, when it has one
  const copies = await Promise.all(['api', 'web'].map((name) => pathExists(path.join(root, `apps/${applied.projectName}-${name}`, '.agents/skills/sf-workflow'))))
  if (applied.structure === 'multirepo' && copies.some(Boolean)) console.log(chalk.gray('   The copies under .agents/skills of the apps follow with `sf agents refresh --scope shared`.'))
  if (failed) process.exitCode = 1
  return kept.length === 0 && unfinished.length === 0
}

/**
 * Regenerate the workflow skill for the preset `sf workflow use` applied (#1248). On a project that already had
 * a workflow, the switch changes the skill and nothing else outside the manifest's workflow block and the board:
 * the "Workflow System" section of the instructions is refreshed only where it already exists, and the PR-review
 * listener is left to the install that first chose GitHub Projects. The status documents of the previous preset
 * are retired (removed, or set aside when edited), and a project that tracks its harness in `fileHashes` keeps
 * baselines that match the disk: a retired document drops its own, a written file gets the hash of what was written.
 */
export async function switchWorkflowSkill(targetPath: string, previous: ManifestWorkflow | undefined, applied: SaaSFoundryManifest): Promise<WorkflowSkillInstallResult> {
  const hadWorkflow = previous?.tool !== undefined && previous.tool !== 'none'
  const result = await installWorkflowSkill({
    targetPath,
    workflow: applied.workflow!,
    projectUrl: applied.workflow?.projectUrl,
    baselines: applied.fileHashes,
    injectSection: hadWorkflow ? await hasWorkflowSection(targetPath) : true,
    // From Jira, `settleOtherListener` does it: a Jira listener may be there
    depositListener: previous?.tool !== 'github-projects' && previous?.tool !== 'jira'
  })
  const prefix = `${WORKFLOW_SKILL_DIR}/`
  if (Object.keys(applied.fileHashes ?? {}).some((file) => file.startsWith(prefix))) {
    const written: Record<string, string> = {}
    for (const file of result.written) written[file] = hashFileContent(await fs.readFile(path.join(targetPath, file)))
    const follow = (hashes: Record<string, string> = {}): Record<string, string> => ({
      ...Object.fromEntries(Object.entries(hashes).filter(([file]) => !file.startsWith(`${prefix}statuses/`) || file in written)),
      ...written
    })
    // Writing the same hashes again would still change the layout of the manifest
    if (isDeepStrictEqual(follow(applied.fileHashes), applied.fileHashes)) return result
    await mutateProjectManifestSafe(targetPath, (current) => {
      current.fileHashes = follow(current.fileHashes)
    })
  }
  return result
}

/**
 * The `workflow` block `sf workflow use` writes (#1233): the project's current block, with only what the template
 * sets replaced. Every template sets its name, its status set and its issue types, and the switch resets
 * `validated`; a saved template also sets the tool and the branch, review and commit conventions it recorded. Every
 * other field the project declares (`releaseBranch`, `localCi`, `lines`, and any field added later) survives by
 * construction, which a list of copied fields could not promise. The branch patterns are merged key by key: a template
 * recorded before the milestone and stream patterns (#1432) carries no such key, and must not take the project's away.
 * A Jira workflow keeps no URL (#1577), and takes the mapping it is given; any other tool keeps no mapping.
 *
 * `ticketKey` survives like the rest, except on GitHub Projects, whose tickets are issue numbers (#1575). A template records its commit pattern
 * with numbers: a project with keys gets it without the `#`.
 */
export function workflowAfterUse(
  current: ManifestWorkflow | undefined,
  template: WorkflowTemplate,
  templateName: string,
  projectUrl: string | undefined,
  jira?: ManifestWorkflow['jira']
): ManifestWorkflow {
  const conventions: Partial<ManifestWorkflow> = {}
  for (const key of ['workingBranch', 'prTargetBranch', 'requireCodeReview', 'branchNaming', 'commitFormat'] as const) {
    if (template[key] !== undefined) Object.assign(conventions, { [key]: template[key] })
  }
  if (template.branchNaming !== undefined) {
    const recorded = Object.fromEntries(Object.entries(template.branchNaming).filter(([, pattern]) => pattern !== undefined))
    conventions.branchNaming = { ...current?.branchNaming, ...recorded }
  }
  const applied: ManifestWorkflow = {
    ...current,
    ...conventions,
    tool: template.tool,
    projectUrl: withoutJiraSite({ tool: template.tool, projectUrl }).projectUrl,
    template: template.name ?? templateName,
    statuses: template.statuses && keepStatusSpelling(template.statuses, current?.statuses),
    issueTypes: template.issueTypes,
    validated: false
  }
  if (template.tool !== 'jira') delete applied.jira
  else if (jira !== undefined) applied.jira = jira
  // As a file holds it: a field that is undefined would make an unchanged manifest look changed
  for (const key of Object.keys(applied) as (keyof ManifestWorkflow)[]) if (applied[key] === undefined) delete applied[key]
  if (hasNumberTickets(current)) return applied
  if (template.tool === 'github-projects') delete applied.ticketKey
  else if (readTicketKey({ workflow: applied }).ok) applied.commitFormat = commitFormatInStyle(applied.commitFormat, 'key')
  return applied
}

/** Whether tickets are issue numbers. A `ticketKey` that does not hold is not: nothing reads it as numbers. */
function hasNumberTickets(workflow: ManifestWorkflow | undefined): boolean {
  const read = readTicketKey({ workflow: { ticketKey: workflow?.ticketKey } })
  return read.ok && read.key.style === 'number'
}

function commitFormatInStyle(commitFormat: ManifestWorkflow['commitFormat'], style: TicketKeyStyle['style']): ManifestWorkflow['commitFormat'] {
  return commitFormat?.pattern === undefined ? commitFormat : { ...commitFormat, pattern: commitPatternInStyle(commitFormat.pattern, style) }
}

/**
 * A status the project already names, compared without case, keeps the project's spelling (`In progress` stays
 * `In progress` when the preset says `In Progress`). The board keeps its own option too
 * (`updateGitHubProjectStatuses` matches without case), and the workflow scripts lower-case every status they
 * compare, so either spelling works; keeping the project's one leaves the manifest, the regenerated docs and the
 * board naming a status the same way.
 */
function keepStatusSpelling(statuses: WorkflowStatus[], currentStatuses: WorkflowStatus[] | undefined): WorkflowStatus[] {
  return statuses.map((status) => {
    const existing = currentStatuses?.find((candidate) => candidate.name.toLowerCase() === status.name.toLowerCase())
    return existing ? { ...status, name: existing.name } : status
  })
}

/**
 * The board `use` applies: `--project-url`, a board created by `--create-board`,
 * the project's current board when the tool is unchanged (never re-asked), or a
 * prompt on a terminal. Without a terminal it stays empty and is reported (#821).
 */
async function resolveUseBoard(manifest: SaaSFoundryManifest, template: WorkflowTemplate, options: UseOptions): Promise<string | undefined> {
  const fail = (message: string): never => {
    console.error(chalk.red(`\n❌ ${message}\n`))
    process.exit(1)
  }
  if (template.tool === 'none') return undefined
  if (options.projectUrl) {
    try {
      return assertBoardUrl(template.tool, options.projectUrl)
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error))
    }
  }
  if (options.createBoard) {
    if (template.tool !== 'github-projects') return fail(createBoardRefusal(template.tool))
    const created = await setupGitHubProjectWithAutoCreation(manifest.projectName, template.statuses ?? [], getRemoteUrl(), { interactive: false })
    return created ?? fail('--create-board: the GitHub Projects board was not created (see the reason above). Fix it and re-run, or attach an existing board with --project-url <url>.')
  }
  // A Jira project is reached by its key and its mapping (#1577): no URL is kept, and none is asked for
  if (template.tool === 'jira') return undefined
  if (manifest.workflow?.projectUrl && manifest.workflow.tool === template.tool) return manifest.workflow.projectUrl
  if (!process.stdin.isTTY) return undefined

  const { projectUrl } = await inquirer.prompt([
    {
      type: 'input',
      name: 'projectUrl',
      message: `${template.tool} project URL (leave empty to attach it later):`
    }
  ])
  return projectUrl?.trim() ? projectUrl.trim() : undefined
}

const BRANCH_FIELDS = {
  workingBranch: { label: 'working branch', prompt: 'Working branch:' },
  prTargetBranch: { label: 'PR target branch', prompt: 'Branch pull requests target:' }
} as const

/**
 * `set-working-branch` / `set-pr-target-branch`. A PR target that followed the
 * working branch keeps following it, as when both were chosen at setup.
 */
async function setWorkflowBranch(manifest: SaaSFoundryManifest, field: keyof typeof BRANCH_FIELDS, branch?: string) {
  if (!manifest.workflow) {
    console.error(chalk.red('\n❌ No workflow configured\n'))
    process.exit(1)
  }

  if (!branch) {
    const answer = await inquirer.prompt([{ type: 'input', name: 'branch', message: BRANCH_FIELDS[field].prompt, default: manifest.workflow[field] || DEFAULT_WORKING_BRANCH }])
    branch = answer.branch as string
  }
  try {
    assertGitBranchName(branch)
  } catch (error) {
    console.error(chalk.red(`\n❌ ${error instanceof Error ? error.message : String(error)}\n`))
    process.exit(1)
  }

  const previous = manifest.workflow
  const followsWorkingBranch = field === 'workingBranch' && (!previous.prTargetBranch || previous.prTargetBranch === previous.workingBranch)
  await mutateProjectManifestSafe(process.cwd(), (current) => {
    if (!current.workflow) throw new Error('No workflow configured in the current project manifest.')
    current.workflow[field] = branch!
    if (followsWorkingBranch) current.workflow.prTargetBranch = branch!
  })

  console.log(chalk.green(`\n✅ ${BRANCH_FIELDS[field].label[0].toUpperCase()}${BRANCH_FIELDS[field].label.slice(1)} set to: ${chalk.cyan(branch)}`))
  if (followsWorkingBranch) console.log(chalk.gray(`   Pull requests target it too (PR target branch: ${branch}).`))
  if (!branchExists(branch)) {
    console.log(chalk.yellow(`⚠️  Branch "${branch}" does not exist yet — create it: git branch ${branch} && git push -u origin ${branch}`))
  }
  console.log()
}

export type SetLocalCiMode = { kind: 'list'; contexts: string[] } | { kind: 'from-molten' } | { kind: 'none' } | { kind: 'clear' }

/**
 * `set-local-ci <context...> | --from-molten | --none | --clear` (#1104): exactly one of the four, and no other
 * flag. A list is checked here so that a bad entry never reaches the manifest: no blank context, no duplicate.
 */
export function parseSetLocalCiArgs(args: string[]): SetLocalCiMode {
  const flags = args.filter((arg) => arg.startsWith('-'))
  const contexts = args.filter((arg) => !arg.startsWith('-'))
  const known = ['--from-molten', '--none', '--clear']
  const unknown = flags.find((flag) => !known.includes(flag))
  if (unknown) throw new Error(`Unknown option for \`sf workflow set-local-ci\`: ${unknown}`)
  if (flags.length > 1) throw new Error(`${flags.join(' and ')} are exclusive: pick one.`)
  if (flags.length === 1) {
    if (contexts.length > 0) throw new Error(`${flags[0]} takes no status context (got: ${contexts.join(', ')}).`)
    return { kind: flags[0] === '--from-molten' ? 'from-molten' : flags[0] === '--none' ? 'none' : 'clear' }
  }
  if (contexts.length === 0) throw new Error('Name the commit status contexts to require, or pass --from-molten, --none or --clear.')
  const blank = contexts.find((context) => context.trim() === '')
  if (blank !== undefined) throw new Error('A status context cannot be blank.')
  const duplicate = contexts.find((context, index) => contexts.indexOf(context) !== index)
  if (duplicate !== undefined) throw new Error(`Status context listed twice: ${duplicate}`)
  return { kind: 'list', contexts }
}

/**
 * `set-local-ci`: records `workflow.localCi.requiredStatuses`, the commit statuses that `create-pr`, `ready-pr` and
 * the move to Human Testing require on a pull request's head. The field already exists in the manifest: this
 * command is the way to write it, there is no manifest shape change. `--from-molten` pins the `local-<job>` list
 * of `.molten/project.json` (a job added later is required only once the list is recorded again), `--none` records
 * a deliberate "no local CI" and `--clear` removes the key, which hands the list back to the derivation.
 */
async function setLocalCi(manifest: SaaSFoundryManifest, args: string[]) {
  const fail = (message: string): never => {
    console.error(chalk.red(`\n❌ ${message}\n`))
    process.exit(1)
  }
  if (!manifest.workflow) return fail('No workflow configured')

  let mode: SetLocalCiMode
  try {
    mode = parseSetLocalCiArgs(args)
  } catch (error) {
    console.log('Usage: sf workflow set-local-ci <context...> | --from-molten | --none | --clear\n')
    return fail(error instanceof Error ? error.message : String(error))
  }

  let requiredStatuses: string[] | undefined
  if (mode.kind === 'list') requiredStatuses = mode.contexts
  else if (mode.kind === 'none') requiredStatuses = []
  else if (mode.kind === 'from-molten') requiredStatuses = moltenRequiredStatuses(process.cwd(), fail)

  await mutateProjectManifestSafe(process.cwd(), (current) => {
    if (!current.workflow) throw new Error('No workflow configured in the current project manifest.')
    if (requiredStatuses === undefined) delete current.workflow.localCi
    else current.workflow.localCi = { requiredStatuses }
  })

  if (requiredStatuses === undefined) {
    console.log(chalk.green('\n✅ workflow.localCi removed'))
    console.log(chalk.gray(`   The gate derives its list again: the jobs of ${MOLTEN_PROJECT_FILE} when they publish to GitHub, otherwise ${AGENT_LOCAL_CI_CONTEXT}.`))
  } else if (requiredStatuses.length === 0) {
    console.log(chalk.green('\n✅ Recorded: this project declares no local CI'))
    console.log(chalk.gray('   The gate prints a notice and checks nothing (workflow.localCi.requiredStatuses is an empty list).'))
  } else {
    console.log(chalk.green(`\n✅ Required local CI statuses recorded (${requiredStatuses.length}):`))
    for (const context of requiredStatuses) console.log(`   - ${chalk.cyan(context)}`)
    if (mode.kind === 'from-molten') {
      console.log(chalk.gray(`   The list is pinned: a job added to ${MOLTEN_PROJECT_FILE} later is not required until you record it again (or run --clear to follow the pipeline).`))
    }
  }
  if (!pullRequestGateApplies(process.cwd(), manifest.workflow.tool)) {
    console.log(chalk.yellow(`⚠️  The gate reads commit statuses on GitHub, and this project has no pull request there (no workflow tool, or an origin that is not on GitHub): it is not applied.`))
  }
  // The workflow GitHub runs waits for these statuses when the pull-request-ready check is on this computer (#1419): say when it no longer matches them.
  const definitions = await definitionsStatus({ root: process.cwd() }, { readFacts: () => readRepositoryFacts({ cwd: process.cwd() }) }).catch(() => undefined)
  if (definitions !== undefined && (definitions.state === 'refused' || (definitions.state === 'outdated' && definitions.placed === true))) {
    for (const line of definitions.lines) console.log(chalk.yellow(`⚠️  ${line}`))
  }
  console.log(chalk.gray('   Commit the manifest change with your branch.\n'))
}

/** The `local-<job>` list `.molten/project.json` declares, or a reason why it cannot be recorded. */
function moltenRequiredStatuses(projectRoot: string, fail: (message: string) => never): string[] {
  const file = path.join(projectRoot, MOLTEN_PROJECT_FILE)
  let project: unknown
  try {
    project = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'the file does not exist' : error instanceof Error ? error.message : String(error)
    return fail(`Could not read ${MOLTEN_PROJECT_FILE}: ${reason}`)
  }
  const statuses = moltenStatusContexts(project)
  if (statuses.length === 0) return fail(`${MOLTEN_PROJECT_FILE} declares no job in ci.jobs: there is no pipeline to derive the required statuses from.`)
  if (!moltenPublishesToGithub(project)) {
    return fail(`${MOLTEN_PROJECT_FILE} does not publish its verdicts as GitHub commit statuses: set "ci": { "statuses": "github" } in it, so that the gate can read local-<job>.`)
  }
  return statuses
}

/** Local or on origin. Outside a git repository nothing can be checked, so the branch is not reported missing. */
function branchExists(branch: string): boolean {
  const git = (...args: string[]) => spawnSync('git', args, { stdio: 'ignore', ...LOCAL_PROBE_BOUNDS }).status === 0
  if (!git('rev-parse', '--git-dir')) return true
  return git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`) || git('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`)
}

async function setAIRules(manifest: SaaSFoundryManifest) {
  console.log(chalk.blue('\n⚙️  AI Development Rules\n'))

  const current = manifest.aiRules || {
    alwaysCreateBranchFromWorking: false,
    alwaysCreateTicketBeforeCode: false,
    autoUpdateTicketStatus: false,
    requireHumanCheckOnPushedBranch: false
  }

  const { aiRules } = await inquirer.prompt([
    {
      type: 'checkbox',
      name: 'aiRules',
      message: 'Select rules for AI to follow:',
      choices: [
        {
          name: 'Always create branch from working branch',
          value: 'alwaysCreateBranchFromWorking',
          checked: current.alwaysCreateBranchFromWorking
        },
        {
          name: 'Always create ticket before writing code',
          value: 'alwaysCreateTicketBeforeCode',
          checked: current.alwaysCreateTicketBeforeCode
        },
        {
          name: 'Auto-update ticket status when creating branches/PRs',
          value: 'autoUpdateTicketStatus',
          checked: current.autoUpdateTicketStatus
        },
        {
          name: 'Require human validation before marking PR ready for review',
          value: 'requireHumanCheckOnPushedBranch',
          checked: current.requireHumanCheckOnPushedBranch
        }
      ]
    }
  ])

  const nextRules = {
    alwaysCreateBranchFromWorking: aiRules.includes('alwaysCreateBranchFromWorking'),
    alwaysCreateTicketBeforeCode: aiRules.includes('alwaysCreateTicketBeforeCode'),
    autoUpdateTicketStatus: aiRules.includes('autoUpdateTicketStatus'),
    requireHumanCheckOnPushedBranch: aiRules.includes('requireHumanCheckOnPushedBranch')
  }

  await mutateProjectManifestSafe(process.cwd(), (current) => {
    current.aiRules = nextRules
  })
  console.log(chalk.green('\n✅ AI rules updated\n'))
}

async function saveAsTemplate(manifest: SaaSFoundryManifest, templateName?: string) {
  if (!manifest.workflow) {
    console.error(chalk.red('\n❌ No workflow configured in this project\n'))
    process.exit(1)
  }
  // A template serves projects of both styles (#1575): recorded with numbers, written for keys when it is applied to a project that has them
  const recordedCommitFormat = hasNumberTickets(manifest.workflow) ? manifest.workflow.commitFormat : commitFormatInStyle(manifest.workflow.commitFormat, 'number')

  if (!templateName) {
    const { name, description } = await inquirer.prompt([
      {
        type: 'input',
        name: 'name',
        message: 'Template name:',
        validate: (input) => {
          if (!input || input.length === 0) return 'Name is required'
          if (!/^[a-z0-9-]+$/.test(input)) {
            return 'Use lowercase letters, numbers, and hyphens only'
          }
          return true
        }
      },
      {
        type: 'input',
        name: 'description',
        message: 'Description (optional):'
      }
    ])
    templateName = name

    const template: WorkflowTemplate = {
      name: templateName!,
      description,
      tool: manifest.workflow.tool,
      workingBranch: manifest.workflow.workingBranch,
      prTargetBranch: manifest.workflow.prTargetBranch,
      requireCodeReview: manifest.workflow.requireCodeReview,
      statuses: manifest.workflow.statuses,
      issueTypes: manifest.workflow.issueTypes,
      branchNaming: manifest.workflow.branchNaming,
      commitFormat: recordedCommitFormat,
      aiRules: manifest.aiRules || {
        alwaysCreateBranchFromWorking: false,
        alwaysCreateTicketBeforeCode: false,
        autoUpdateTicketStatus: false,
        requireHumanCheckOnPushedBranch: false
      }
    }

    await saveGlobalWorkflow(templateName!, template)
  } else {
    const template: WorkflowTemplate = {
      name: templateName!,
      tool: manifest.workflow.tool,
      workingBranch: manifest.workflow.workingBranch,
      prTargetBranch: manifest.workflow.prTargetBranch,
      requireCodeReview: manifest.workflow.requireCodeReview,
      statuses: manifest.workflow.statuses,
      issueTypes: manifest.workflow.issueTypes,
      branchNaming: manifest.workflow.branchNaming,
      commitFormat: recordedCommitFormat,
      aiRules: manifest.aiRules || {
        alwaysCreateBranchFromWorking: false,
        alwaysCreateTicketBeforeCode: false,
        autoUpdateTicketStatus: false,
        requireHumanCheckOnPushedBranch: false
      }
    }

    await saveGlobalWorkflow(templateName!, template)
  }

  console.log(chalk.green(`\n✅ Workflow saved as template: ${chalk.cyan(templateName!)}\n`))
}

export interface WorkflowConfigIssue {
  issue: string
  remediation: string
}

const capitalised = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * The checks behind `sf workflow validate`: the workflow block of the local
 * manifest only. The remote board is not queried — `github-projects-cli.sh`
 * reports a board that no longer matches the manifest.
 */
export function workflowConfigIssues(manifest: SaaSFoundryManifest): WorkflowConfigIssue[] {
  const workflow = manifest.workflow
  // The CI resources, the placement and where the jobs may overflow (#1415, #1456) live beside the workflow block, not in it: a value that
  // does not hold is read as its default ("nothing overflows" for `ci.overflow`) and is reported whether or not a workflow is configured.
  // A kind that no declared resource can take is reported here too (#1416): the platform of this computer is read, with no network, so that a
  // release kept on this computer is not reported as unplaceable; the visibility of the repository is not, since only a fork pull request reads it.
  const overflowIssues = readCiPlacement(manifest, { context: { localPlatform: localPlatformOf() } }).issues.map(({ issue, remediation }) => ({ issue, remediation }))
  if (!workflow)
    return [
      { issue: 'No workflow configuration found', remediation: 'Create a template with `sf workflow create <name>` (it asks for the tool), then apply it with `sf workflow use <name>`.' },
      ...overflowIssues
    ]

  const issues: WorkflowConfigIssue[] = []
  if (!workflow.tool) issues.push({ issue: 'Tool not specified', remediation: 'Set `workflow.tool` with `sf workflow use <template>`.' })
  // What a Jira project lacks is named with its mapping, below
  if (workflow.tool !== 'jira' && isMissingBoard(workflow)) {
    issues.push({ issue: `No ${workflow.tool} board attached (workflow.projectUrl is empty)`, remediation: boardRemediation(workflow) })
  }
  if (!workflow.workingBranch) issues.push({ issue: 'Working branch not specified', remediation: 'Run `sf workflow set-working-branch <branch>`.' })
  if (!workflow.prTargetBranch) issues.push({ issue: 'PR target branch not specified', remediation: 'Run `sf workflow set-pr-target-branch <branch>`.' })
  // A line setting that does not hold is read as its default (#1432): the CLI does not run the schema, so say so here.
  for (const { issue, remediation } of readLineSettings(manifest).issues) issues.push({ issue, remediation })
  // A ticket key that does not hold stops the workflow scripts (#1575): no default applies, so the remediation is the field's.
  const ticketKey = readTicketKey(manifest)
  if (!ticketKey.ok) issues.push({ issue: ticketKey.issue, remediation: ticketKey.remediation })
  else if (ticketKey.key.style === 'number' && workflow.ticketKey?.projectKey !== undefined) {
    issues.push({
      issue: 'workflow.ticketKey.projectKey is set and workflow.ticketKey.style is "number", so it is not used',
      remediation: 'Remove workflow.ticketKey.projectKey, or set the style to "key".'
    })
  }
  // The Jira mapping (#1577): each fault stops the Jira adapter, so each is named. A declared type with no entry is a warning of `jira-cli.sh verify`.
  const jira = readJiraMapping(manifest)
  if (!jira.ok) {
    // A workflow block that is no object is reported by the ticket key above
    issues.push(...jira.faults.filter(({ code }) => code !== 'unreadable').map(({ issue, remediation }) => ({ issue, remediation })))
  }
  if (workflow.tool === 'jira') {
    const missing = missingJiraSetup(workflow)
    if (missing.mapping) issues.push({ issue: capitalised(NO_JIRA_MAPPING), remediation: jiraSetupStep(`sf workflow use ${templateArgument(workflow)}`) })
    // A ticket key that does not hold is reported above, with its own remediation
    if (missing.projectKey && ticketKey.ok) issues.push({ issue: capitalised(NO_JIRA_PROJECT_KEY), remediation: JIRA_PROJECT_KEY_STEP })
  }
  issues.push(...overflowIssues)
  return issues
}

async function validateWorkflowConfig(manifest: SaaSFoundryManifest) {
  console.log(chalk.blue('\n🔍 Validating the workflow configuration in .saasfoundry.json'))
  const board = manifest.workflow?.tool === 'jira' ? 'project key, Jira mapping' : 'board URL'
  console.log(chalk.gray(`Checks the tool, ${board} and branches recorded locally; the remote board is not queried.\n`))

  const issues = workflowConfigIssues(manifest)
  if (issues.length === 0) {
    console.log(chalk.green('✅ Workflow configuration is valid\n'))
    return
  }

  console.log(chalk.red('❌ Validation failed:\n'))
  for (const { issue, remediation } of issues) {
    console.log(`  - ${issue}`)
    console.log(chalk.gray(`    ${remediation}`))
  }
  console.log()
  process.exit(1)
}

// ============================================================================
// Global template commands
// ============================================================================

async function listTemplates() {
  const templates = await listGlobalWorkflows()

  if (templates.length === 0) {
    console.log(chalk.yellow('\n⚠️  No workflow templates found\n'))
    console.log('Create one with: sf workflow create <name>\n')
    return
  }

  console.log(chalk.blue('\n📋 Global Workflow Templates\n'))

  templates.forEach((template) => {
    console.log(chalk.cyan(`  ${template.name}`))
    if (template.description) {
      console.log(chalk.gray(`    ${template.description}`))
    }
    console.log(chalk.gray(`    Tool: ${template.tool}`))
    console.log()
  })

  console.log(chalk.gray(`Total: ${templates.length} template(s)\n`))
}

async function createTemplate(templateName?: string) {
  if (!templateName) {
    const { name } = await inquirer.prompt([
      {
        type: 'input',
        name: 'name',
        message: 'Template name:',
        validate: (input) => {
          if (!input || input.length === 0) return 'Name is required'
          if (!/^[a-z0-9-]+$/.test(input)) {
            return 'Use lowercase letters, numbers, and hyphens only'
          }
          return true
        }
      }
    ])
    templateName = name
  }

  // Validate template name (even when passed as argument)
  if (!templateName || !/^[a-z0-9-]+$/.test(templateName)) {
    console.error(chalk.red('\n❌ Invalid template name'))
    console.log(chalk.gray('Use lowercase letters, numbers, and hyphens only\n'))
    process.exit(1)
  }

  // Check if template already exists (templateName is guaranteed to be string here)
  const existing = await loadGlobalWorkflow(templateName)
  if (existing) {
    const { overwrite } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'overwrite',
        message: `Template "${templateName}" already exists. Overwrite?`,
        default: false
      }
    ])

    if (!overwrite) {
      console.log(chalk.yellow('\n⚠️  Template creation cancelled\n'))
      return
    }
  }

  console.log(chalk.blue(`\n📋 Creating template: ${chalk.cyan(templateName!)}\n`))

  // Use the standard workflow configuration prompts (but skip project URL and template save)
  const { workflow, aiRules } = await promptWorkflowConfiguration()

  const template: WorkflowTemplate = {
    name: templateName!,
    description: workflow.template, // Reuse description if provided
    tool: workflow.tool,
    workingBranch: workflow.workingBranch,
    prTargetBranch: workflow.prTargetBranch,
    requireCodeReview: workflow.requireCodeReview,
    statuses: workflow.statuses,
    issueTypes: workflow.issueTypes,
    branchNaming: workflow.branchNaming,
    commitFormat: workflow.commitFormat,
    aiRules
  }

  await saveGlobalWorkflow(templateName!, template)

  console.log(chalk.green(`\n✅ Template "${templateName}" created\n`))
}

async function deleteTemplate(templateName?: string) {
  if (!templateName) {
    console.error(chalk.red('\n❌ Template name is required\n'))
    console.log('Usage: sf workflow delete <name>\n')
    process.exit(1)
  }

  const template = await loadGlobalWorkflow(templateName)
  if (!template) {
    console.error(chalk.red(`\n❌ Template "${templateName}" not found\n`))
    process.exit(1)
  }

  const { confirm } = await inquirer.prompt([
    {
      type: 'confirm',
      name: 'confirm',
      message: `Delete template "${templateName}"?`,
      default: false
    }
  ])

  if (!confirm) {
    console.log(chalk.yellow('\n⚠️  Deletion cancelled\n'))
    return
  }

  await fs.unlink(path.join(WORKFLOWS_DIR, `${templateName}.json`))
  console.log(chalk.green(`\n✅ Template "${templateName}" deleted\n`))
}

async function showTemplate(templateName?: string) {
  if (!templateName) {
    console.error(chalk.red('\n❌ Template name is required\n'))
    console.log('Usage: sf workflow show-template <name>\n')
    process.exit(1)
  }

  const template = await loadGlobalWorkflow(templateName)

  if (!template) {
    console.error(chalk.red(`\n❌ Template "${templateName}" not found\n`))
    process.exit(1)
  }

  console.log(chalk.blue(`\n📋 Template: ${chalk.cyan(templateName)}\n`))

  if (template.description) {
    console.log(chalk.bold('Description:'), template.description)
  }
  console.log(chalk.bold('Tool:'), template.tool)
  console.log(chalk.bold('Branch de travail:'), chalk.cyan(template.workingBranch))
  console.log(chalk.bold('PR target branch:'), template.prTargetBranch)
  console.log(chalk.bold('Require code review:'), template.requireCodeReview ? 'Yes' : 'No')

  printAIRules(template.aiRules, 'Not set in this template. Apply it with `sf workflow use`, then run `sf workflow set-ai-rules`.')

  console.log()
}

// ============================================================================
// Helper functions
// ============================================================================

/** The AI rules under their heading, or one line saying they are not set: never the heading alone (#1296). */
function printAIRules(aiRules: AIRules | undefined, notSet: string) {
  console.log(chalk.blue('\n⚙️  AI Development Rules\n'))
  const entries = Object.entries(aiRules ?? {})
  if (!entries.length) {
    console.log(chalk.gray(`  ${notSet}`))
    return
  }
  entries.forEach(([key, value]) => {
    const label = key
      .replace(/([A-Z])/g, ' $1')
      .toLowerCase()
      .replace(/^./, (str) => str.toUpperCase())
    console.log(`  ${value ? chalk.green('✅') : chalk.gray('❌')} ${label}`)
  })
}

async function ensureWorkflowsDir(): Promise<void> {
  try {
    await fs.mkdir(WORKFLOWS_DIR, { recursive: true })
  } catch {
    // Directory already exists
  }
}

async function updateWorkflowHistory(name: string): Promise<void> {
  await ensureWorkflowsDir()

  let history: {
    recentWorkflows: string[]
    usage: Record<string, { lastUsed: string; projectCount: number }>
  }

  try {
    const content = await fs.readFile(HISTORY_FILE, 'utf-8')
    history = JSON.parse(content)
  } catch {
    history = { recentWorkflows: [], usage: {} }
  }

  // Update recent workflows
  history.recentWorkflows = [name, ...history.recentWorkflows.filter((w) => w !== name)].slice(0, 10)

  // Update usage stats
  if (!history.usage[name]) {
    history.usage[name] = { lastUsed: new Date().toISOString(), projectCount: 0 }
  }
  history.usage[name].lastUsed = new Date().toISOString()
  history.usage[name].projectCount++

  await fs.writeFile(HISTORY_FILE, JSON.stringify(history, null, 2), 'utf-8')
}
