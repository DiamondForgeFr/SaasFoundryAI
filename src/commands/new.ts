import chalk from 'chalk'
import inquirer from 'inquirer'
import { mkdir, writeFile } from 'fs/promises'
import ora from 'ora'
import { execSync } from 'child_process'
import terminalLink from 'terminal-link'

import { commitBootstrap, describeBootstrapCommit } from '../builders/bootstrap-commit'
import { defaultCiBlock } from '../ci/placement'
import { inquirerRenderer } from '../config-engine/renderers/inquirer.renderer'
import { runConfigSession } from '../config-engine/session'
import { foundScanNotice, pendingScanQuestion, scanGate } from '../installers/dependency-security-choice'
import { emailInstallerMeta } from '../installers/email.installer'
import { computeHarnessFileHashes, harnessInstallerMeta, installHarness } from '../installers/harness.installer'
import { describeBranchProvision, ensureWorkingBranch, provisionWorkflowLabels } from '../installers/harness-provisioning'
import { missingBoardWarning } from '../utils/workflow-board'
import { boardUrlOf } from '../workflow/jira-url'
import { pwaInstallerMeta } from '../installers/pwa.installer'
import { installSkills } from '../installers/skills.installer'
import { installSelectedAgentInstructions, writeMultirepoAgentManifests } from '../installers/agent-topology'
import { installSrsSkill } from '../installers/srs-skill.installer'
import { initAndStartDb } from '../runners/database.runner'
import { initAndStartMailCatcher } from '../runners/mail.runner'
import { initAndStartS3 } from '../runners/s3.runner'
import { startBackend, startFrontend, startMonorepoApps, waitForServer } from '../runners/server.runner'
import { bootstrapSrs } from '../runners/srs.runner'
import { getHuskySetupCommand, openTerminal } from '../runners/terminal.runner'
import { languageConfigFromAnswers } from '../language'
import { declareNotices, declareProjectScan } from '../security/declare'
import { applyScanChoice, askScanQuestion, describeChoiceResult, type ScanQuestionResult } from '../security/scan-choice'
import { targetManifestVersion } from '../migrations/manifest/registry'
import { resolvePorts } from '../ports'
import { renderTechnicalStack } from '../renderers/technical-stack.renderer'
import { NotionSrsAdapter } from '../tools/notion/srs.adapter'
import { Answers, manifestSchemaUrl, SaaSFoundryManifest, SrsToolConfig } from '../types'
import type { HarnessAgent } from '../harness/agent-registry'
import { upsertEnvKey } from '../utils/env-file'
import { reconcileSrsIntentHook } from '../utils/claude-settings'
import { describeCliVersion, resolveCliChannel } from '../cli-channel'
import { ensureGitignorePatterns } from '../utils/gitignore'
import { checkNodeVersion, computeFileHashes, fileExists, setDefaultDbCredentials } from '../utils'
import { version as cliVersion } from '../../package.json'
import { buildManifestTools } from './new.manifest-tools'
import { agentProfileLines, documentationLines, labelColumn, projectUrlLines } from './new.summary'
import { NewCommandOptions, buildPrefillFromOptions } from './new.options'

/**
 * Main function
 */
export async function newCommand(opts: NewCommandOptions = {}) {
  // Verify Node.js version before proceeding
  checkNodeVersion()

  const cliChannel = resolveCliChannel()
  if (cliChannel.channel === 'checkout') {
    // The manifest will record the last release's number for unreleased templates (#859).
    console.log(chalk.yellow(`  ⚠ This sf runs from a development checkout (${describeCliVersion(cliVersion, cliChannel)}): the project will be generated from its unreleased templates.\n`))
  }

  const prefill = buildPrefillFromOptions(opts)
  const nonInteractive = opts.nonInteractive === true

  // Chat with user — collection runs through the config-engine session;
  // everything below this line is pure execution on the validated config.
  const { config: startProjectAnswers } = await runConfigSession({ renderer: inquirerRenderer, prefill, nonInteractive })
  // A scripted caller that omits --agents retains the historical implicit
  // Claude-only declaration. Interactive users reviewed the checkbox choice,
  // so their selection is explicit and belongs in the manifest.
  if (nonInteractive && opts.agents === undefined) startProjectAnswers.agents = undefined

  // Harness profile: install the AI harness onto the existing repository and
  // stop — no scaffold, no project directory, no post-setup services.
  if (startProjectAnswers.profile === 'harness') {
    await runHarnessInstall(startProjectAnswers, { nonInteractive })
    return
  }

  /**
   * Ports, resolved before a single file is written.
   *
   * Read from `opts` rather than from the credentials, because `setDefaultDbCredentials`
   * below fills an empty port with 5435 — after which "the user asked for 5435" and "the
   * user asked for nothing" are the same value, and a default that must scan looks like a
   * flag that must not.
   */
  const ports = await resolvePorts({
    dbSetup: startProjectAnswers.dbSetup,
    s3Setup: startProjectAnswers.s3Setup,
    // The email module brings its own inbox, which needs a host port as much as MinIO does (#976)
    mailCatcher: startProjectAnswers.emailService === 'mailersend',
    requested: {
      db: opts.dbPort ?? startProjectAnswers.dbCredentials?.port,
      api: opts.apiPort,
      web: opts.webPort
    }
  })

  // The flat shape the builders and the manifest consume. `ports` keeps the richer one —
  // which default each port moved off — because the closing summary has to say so (#585).
  // The storage entries are absent unless this project hosts its own MinIO (#623), the mail
  // entry unless it installed the email module (#976).
  const projectPorts = { db: ports.db.port, api: ports.api.port, web: ports.web.port, s3: ports.s3?.port, s3Console: ports.s3Console?.port, mail: ports.mail?.port }
  const apiDocsUrl = `http://localhost:${projectPorts.api}/api/docs`
  const webUrl = `http://localhost:${projectPorts.web}`

  // Set default values for database credentials
  if (startProjectAnswers.dbCredentials) {
    startProjectAnswers.dbCredentials = setDefaultDbCredentials({ ...startProjectAnswers.dbCredentials, port: String(ports.db.port) })
  }

  /**
   * Project setup
   */
  // Create a main spinner with a progress indicator
  const spinner = ora({
    text: 'Setting up your project...',
    spinner: 'dots'
  }).start()

  // Calculate total steps
  const hasDevServices = startProjectAnswers.dbSetup === 'docker' || startProjectAnswers.s3Setup === 'docker' || startProjectAnswers.emailService === 'mailersend'
  const totalSteps = 3 + (hasDevServices ? 1 : 0) + (startProjectAnswers.isMonorepo ? 1 : 0)
  let currentStep = 0

  const updateProgress = () => {
    currentStep++
    const percentage = Math.floor((currentStep / totalSteps) * 100)
    spinner.text = `Setting up your project... ${percentage}%`
  }

  // Disable console logs during setup to keep the UI clean
  const originalConsoleLog = console.log
  const originalConsoleError = console.error

  // Best-effort provisioning notes, surfaced after the spinner stops (as on the harness path).
  const provisioning: string[] = []

  try {
    console.log = (message) => {
      // Only allow critical errors to pass through
      if (message && typeof message === 'string' && message.includes('ERROR')) {
        originalConsoleLog(message)
      }
    }

    console.error = (message) => {
      // Allow spinner to display errors properly
      if (message && typeof message === 'object' && message.message) {
        spinner.text = `Error: ${message.message}`
      } else {
        spinner.text = `Error: ${message}`
      }
      originalConsoleError(message)
    }

    // Create project directory
    spinner.text = 'Creating project directory...'
    await mkdir(`${startProjectAnswers.projectName}/apps`, { recursive: true })
    process.chdir(startProjectAnswers.projectName)
    updateProgress()

    spinner.text = 'Rendering technical stack...'
    await renderTechnicalStack({ targetDir: '.', config: startProjectAnswers, ports: projectPorts, externalEffects: true })
    currentStep = totalSteps
    spinner.text = 'Setting up your project... 100%'

    // Install Claude Code skills
    spinner.text = 'Installing Claude Code skills...'
    const apiPath = startProjectAnswers.isMonorepo ? 'apps/api' : `apps/${startProjectAnswers.projectName}-api`
    const webPath = startProjectAnswers.isMonorepo ? 'apps/web' : `apps/${startProjectAnswers.projectName}-web`
    await installSkills({
      isMonorepo: startProjectAnswers.isMonorepo,
      apiPath,
      webPath,
      projectName: startProjectAnswers.projectName,
      version: cliVersion,
      mainBranch: startProjectAnswers.mainBranch,
      advancedSkills: startProjectAnswers.advancedSkills,
      context7ApiKey: startProjectAnswers.context7ApiKey,
      atlassianEmail: startProjectAnswers.atlassianEmail,
      atlassianApiToken: startProjectAnswers.atlassianApiToken,
      atlassianSite: startProjectAnswers.atlassianSite,
      atlassianCloudId: startProjectAnswers.atlassianCloudId,
      notionApiToken: startProjectAnswers.notionApiToken,
      notionApiVersion: startProjectAnswers.notionApiVersion,
      figmaApiToken: startProjectAnswers.figmaApiToken
    })

    // SRS bootstrap (skill install + Notion pages creation) — opt-in
    const srsTools = await bootstrapSrsWorkspace(startProjectAnswers, (text) => {
      spinner.text = text
    })
    await reconcileSrsIntentHook('.', Boolean(srsTools?.enabled))

    // Generate .saasfoundry.json manifest with file hashes
    spinner.text = 'Computing file hashes for update tracking...'
    const fileHashes = await computeFileHashes('.')
    const manifest: SaaSFoundryManifest = {
      $schema: manifestSchemaUrl,
      manifestVersion: targetManifestVersion(),
      version: cliVersion,
      generatedAt: new Date().toISOString(),
      structure: startProjectAnswers.isMonorepo ? 'monorepo' : 'multirepo',
      projectName: startProjectAnswers.projectName,
      mainBranch: startProjectAnswers.mainBranch,
      ports: projectPorts,
      modules: {
        email: { provider: startProjectAnswers.emailService, version: emailInstallerMeta.currentVersion },
        s3Setup: startProjectAnswers.s3Setup,
        dbSetup: startProjectAnswers.dbSetup,
        includeAnalytics: startProjectAnswers.includeAnalytics,
        advancedSkills: startProjectAnswers.advancedSkills || [],
        // Every scaffolded profile deposits harness artefacts (core skills +
        // docs at minimum — stack profile included) — track them so sf update
        // can refresh the deposits on any profile.
        harness: { version: harnessInstallerMeta.currentVersion, managed: startProjectAnswers.profile !== 'stack' },
        // Recorded only when installed, so `--no-pwa` leaves no trace and the
        // dispatcher has nothing to replay. Its presence IS the enabled flag.
        ...((startProjectAnswers.includePwa ?? true) ? { pwa: { version: pwaInstallerMeta.currentVersion } } : {})
      },
      language: languageConfigFromAnswers(startProjectAnswers),
      workflow: startProjectAnswers.workflow,
      aiRules: startProjectAnswers.aiRules,
      fileHashes,
      tools: buildManifestTools(srsTools, startProjectAnswers),
      // Where each kind of CI work runs (#1415): the default, which is what a project without the block does
      ci: defaultCiBlock()
    }
    const selectedAgents = (startProjectAnswers as Answers & { agents?: HarnessAgent[] }).agents
    if (selectedAgents?.length) {
      manifest.modules = {
        ...manifest.modules,
        harness: { ...manifest.modules?.harness, version: manifest.modules?.harness?.version ?? harnessInstallerMeta.currentVersion, agents: selectedAgents }
      }
    }
    // The scan the builders deposited, declared where tools read it, before the manifest is written (and projected into each repository)
    provisioning.push(...(await declareScan(manifest)))
    await writeFile('.saasfoundry.json', JSON.stringify(manifest, null, 2))
    await writeMultirepoAgentManifests(manifest, startProjectAnswers.projectName)
    await installSelectedAgentInstructions(manifest, startProjectAnswers.projectName, selectedAgents)

    // The first commit, now that everything this command writes is on disk: the repositories are born
    // clean instead of with the harness and the manifest left over (#969). A workflow's own `bootstrap`
    // makes it instead when the project has one.
    spinner.text = 'Committing the generated project...'
    const gitRoots = startProjectAnswers.isMonorepo ? [{ dir: '.', label: 'The monorepo' }] : [apiPath, webPath].map((dir) => ({ dir, label: dir }))
    provisioning.push(
      ...commitBootstrap({ repositories: gitRoots, mainBranch: startProjectAnswers.mainBranch, workflow: manifest.workflow })
        .map(describeBootstrapCommit)
        .map((note) => (note.ok ? chalk.green(`✓ ${note.message}`) : chalk.yellow(`⚠️  ${note.message}`)))
    )

    // The guard labels, on the repository each git root pushes to: the monorepo, or each multirepo app (#973)
    spinner.text = 'Provisioning workflow labels...'
    provisioning.push(...workflowLabelLines(manifest, startProjectAnswers.isMonorepo ? ['.'] : [apiPath, webPath]))

    spinner.succeed(chalk.green('Project setup completed successfully'))
  } catch (error) {
    spinner.fail(chalk.red('Failed to setup project'))
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  } finally {
    console.log = originalConsoleLog
    console.error = originalConsoleError
  }

  // Printed once the console is restored: setup silences every line that is not an error
  if (provisioning.length > 0) {
    console.log()
    for (const line of provisioning) console.log(`  ${line}`)
  }

  /**
   * Project start
   */
  const needsDbInit = startProjectAnswers.dbSetup === 'docker' || startProjectAnswers.dbSetup === 'credentials'

  /**
   * Steps that were attempted and did not work.
   *
   * `servicesOk` lived inside the post-setup block and gated one thing: whether to offer
   * starting the apps. It never reached the closing banner or the exit code, so a failed
   * database init still printed "successfully set up" with clickable URLs and returned 0
   * — to the user, and to every agent and CI job driving this command. See #590.
   */
  const failedSteps: { step: string; fix: string }[] = []

  /**
   * What actually came up, as opposed to what was asked for.
   *
   * The closing screen used to build its URLs from the configuration alone, so it could not
   * tell a live address from a dead one and printed both identically. It also never learned
   * which apps the user chose to start, so "only backend" still advertised the frontend
   * (#622). These three carry the observation down to the summary.
   */
  let appsRequested: 'all' | 'backend' | 'frontend' | 'none' = 'none'
  let apiUp = false
  let webUp = false
  // Whether `sf new` itself started the mail catcher: the inbox URL is not claimed live otherwise (#976)
  let mailUp = false
  const needsS3Start = startProjectAnswers.s3Setup === 'docker'
  // The email module's inbox (#976) starts with the Docker services the user chose. A project that
  // hosts none of them in Docker (a hosted database, a hosted bucket) keeps its inbox in the compose
  // for `npm run services:up`, but `sf new` does not start a container for someone who never asked
  // for Docker: without it the step would fail, and so would the command.
  const needsMailStart = startProjectAnswers.emailService === 'mailersend' && (startProjectAnswers.dbSetup === 'docker' || needsS3Start)
  const needsServiceSetup = needsDbInit || needsS3Start

  if (needsServiceSetup) {
    // Build a question that accurately describes what will happen
    let initMessage: string
    if (needsDbInit && needsS3Start) {
      initMessage = 'Do you want to start dev services and initialize the database now?'
    } else if (needsS3Start) {
      initMessage = `Do you want to start dev services (MinIO${needsMailStart ? ' + Mailpit' : ''}) now?`
    } else {
      initMessage = 'Do you want to initialize the database now?'
    }

    let startServices: boolean
    if (opts.startServices !== undefined) {
      startServices = opts.startServices
    } else if (nonInteractive) {
      startServices = false
    } else {
      ;({ startServices } = await inquirer.prompt<{ startServices: boolean }>([
        {
          type: 'confirm',
          name: 'startServices',
          message: initMessage,
          default: true
        }
      ]))
    }

    if (startServices) {
      let servicesOk = true

      // Initialize database (start container if Docker, then run migrations)
      if (needsDbInit) {
        const dbSpinner = ora(startProjectAnswers.dbSetup === 'docker' ? 'Starting database and running initial setup...' : 'Initializing database...').start()

        try {
          await initAndStartDb(startProjectAnswers.projectName, startProjectAnswers.dbSetup, startProjectAnswers.isMonorepo, dbSpinner, startProjectAnswers.dbCredentials?.port)
          dbSpinner.succeed(chalk.green('Database initialized successfully'))
        } catch (error) {
          dbSpinner.fail(chalk.red('Failed to initialize database'))
          console.error(error)
          servicesOk = false
          failedSteps.push({
            step: 'Database initialization',
            fix: `cd ${startProjectAnswers.projectName} && docker compose -f ${startProjectAnswers.isMonorepo ? 'apps/api' : `apps/${startProjectAnswers.projectName}-api`}/docker-compose.dev-services.yml up -d db-dev && npm run db:setup:dev --prefix ${startProjectAnswers.isMonorepo ? 'apps/api' : `apps/${startProjectAnswers.projectName}-api`}`
          })
        }
      }

      // Start S3 independently from database
      if (needsS3Start) {
        const s3Spinner = ora('Starting MinIO S3 storage...').start()
        try {
          await initAndStartS3(startProjectAnswers.projectName, startProjectAnswers.isMonorepo, s3Spinner)
          s3Spinner.succeed(chalk.green('MinIO S3 storage started successfully'))
          console.log(chalk.blue(`MinIO Console available at: http://localhost:${projectPorts.s3Console ?? 9001}`))
        } catch (error) {
          s3Spinner.fail(chalk.red('Failed to start MinIO S3 storage'))
          console.error(error)
          failedSteps.push({
            step: 'MinIO S3 storage',
            fix: `docker compose -f ${startProjectAnswers.isMonorepo ? 'apps/api' : `apps/${startProjectAnswers.projectName}-api`}/docker-compose.dev-services.yml up -d s3-dev s3-init`
          })
        }
      }

      // Start the mail catcher independently as well: an inbox that is down must not leave the schema unapplied
      if (needsMailStart) {
        const mailSpinner = ora('Starting the mail catcher (Mailpit)...').start()
        try {
          await initAndStartMailCatcher(startProjectAnswers.projectName, startProjectAnswers.isMonorepo, mailSpinner)
          mailUp = true
          mailSpinner.succeed(chalk.green('Mail catcher started successfully'))
          console.log(chalk.blue(`Mail inbox available at: http://localhost:${projectPorts.mail ?? 8025}`))
        } catch (error) {
          mailSpinner.fail(chalk.red('Failed to start the mail catcher'))
          console.error(error)
          failedSteps.push({
            step: 'Mail catcher (Mailpit)',
            fix: `docker compose -f ${startProjectAnswers.isMonorepo ? 'apps/api' : `apps/${startProjectAnswers.projectName}-api`}/docker-compose.dev-services.yml up -d mail-dev`
          })
        }
      }

      // Propose to start apps
      if (servicesOk) {
        let startApps: 'backend' | 'frontend' | 'all' | 'none'
        if (opts.startApps !== undefined) {
          startApps = opts.startApps
        } else if (nonInteractive) {
          startApps = 'none'
        } else {
          ;({ startApps } = await inquirer.prompt<{
            startApps: 'backend' | 'frontend' | 'all' | 'none'
          }>([
            {
              type: 'list',
              name: 'startApps',
              message: 'Do you want to start apps?',
              choices: [
                { name: 'Yes, start all', value: 'all' },
                { name: 'Yes, only backend', value: 'backend' },
                { name: 'Yes, only frontend', value: 'frontend' },
                { name: "No, I'll do it myself", value: 'none' }
              ],
              default: 'backend'
            }
          ]))
        }

        /**
         * A launch that did not launch is a failed step, not a silent one.
         *
         * The runners now verify the port instead of trusting that an emulator accepted a
         * keystroke, so they can finally fail — and a failure here has to land in the same
         * `failedSteps` collector as the database and MinIO, or it reaches the user as four
         * URLs that answer nothing (#621, and #590 for why this collector exists).
         */
        const appsFix = startProjectAnswers.isMonorepo
          ? `cd ${startProjectAnswers.projectName} && ${{ all: 'npm run dev', backend: 'npm run dev:api', frontend: 'npm run dev:web' }[startApps as 'all' | 'backend' | 'frontend']}`
          : `cd ${startProjectAnswers.projectName} && npm run dev --prefix apps/${startProjectAnswers.projectName}-api`
        try {
          appsRequested = startApps
          if (startProjectAnswers.isMonorepo) {
            if (startApps !== 'none') await startMonorepoApps(startApps, { api: projectPorts.api, web: projectPorts.web })
          } else {
            if (startApps === 'backend' || startApps === 'all') await startBackend(startProjectAnswers.projectName, startProjectAnswers.isMonorepo, true, projectPorts.api)
            if (startApps === 'frontend' || startApps === 'all') await startFrontend(startProjectAnswers.projectName, startProjectAnswers.isMonorepo, true, projectPorts.web)

            // If user didn't choose to start the backend, open a contextualized terminal for it
            if (!nonInteractive && startApps !== 'backend' && startApps !== 'all') {
              const apiPath = `apps/${startProjectAnswers.projectName}-api`
              await openTerminal(apiPath, {
                command: getHuskySetupCommand(),
                description: 'Opening terminal for backend...'
              })
            }

            // If user didn't choose to start the frontend, open a contextualized terminal for it
            if (!nonInteractive && startApps !== 'frontend' && startApps !== 'all') {
              const webPath = `apps/${startProjectAnswers.projectName}-web`
              await openTerminal(webPath, {
                command: getHuskySetupCommand(),
                description: 'Opening terminal for frontend...'
              })
            }
          }
        } catch (error) {
          console.error(error)
          failedSteps.push({ step: 'Starting the apps', fix: appsFix })
        }

        // Open browsers in order: GitHub Board → API Docs → Frontend
        // This ensures the frontend is the active tab at the end

        // 1. Open GitHub Project board first if configured
        const attachedBoard = boardUrlOf(startProjectAnswers.workflow)
        if (!nonInteractive && attachedBoard) {
          try {
            const boardUrl = `${attachedBoard}?layout=board`
            console.log(chalk.blue('Opening GitHub Project board in browser...'))
            const openCommand = process.platform === 'win32' ? 'start' : process.platform === 'darwin' ? 'open' : 'xdg-open'
            execSync(`${openCommand} "${boardUrl}"`)
          } catch {
            console.warn(chalk.yellow(`Could not open GitHub Project automatically. Please navigate to ${attachedBoard}?layout=board`))
          }
        }

        /**
         * A dead server and a stubborn browser are not the same event.
         *
         * Both used to land in one `catch` printing "Could not open browser automatically",
         * so a total boot failure read as a cosmetic nuisance — the day this was found, the
         * API was not running at all and the screen said the browser would not open (#622).
         *
         * Splitting them also fixes the order: there is no point asking a browser to open a
         * page that nothing is serving.
         */
        // 2. Open API docs if backend is started
        if (!nonInteractive && (startApps === 'backend' || startApps === 'all')) {
          console.log(chalk.blue('Waiting for backend to be ready...'))
          try {
            await waitForServer(`http://localhost:${projectPorts.api}/api/health`)
            apiUp = true
          } catch {
            console.warn(chalk.yellow(`The API never answered on http://localhost:${projectPorts.api} — it is not running.`))
          }

          if (apiUp) {
            try {
              console.log(chalk.blue('Opening API documentation in browser...'))
              const openCommand = process.platform === 'win32' ? 'start' : process.platform === 'darwin' ? 'open' : 'xdg-open'
              execSync(`${openCommand} ${apiDocsUrl}`)
            } catch {
              console.warn(chalk.yellow(`Could not open your browser — the API documentation is at ${apiDocsUrl}`))
            }
          }
        }

        // 3. Open frontend last (will be the active tab)
        if (!nonInteractive && (startApps === 'frontend' || startApps === 'all')) {
          console.log(chalk.blue('Waiting for frontend to be ready...'))
          try {
            await waitForServer(webUrl)
            webUp = true
          } catch {
            console.warn(chalk.yellow(`The web app never answered on ${webUrl} — it is not running.`))
          }

          if (webUp) {
            try {
              console.log(chalk.blue('Opening frontend application in browser...'))
              const openCommand = process.platform === 'win32' ? 'start' : process.platform === 'darwin' ? 'open' : 'xdg-open'
              execSync(`${openCommand} ${webUrl}`)
            } catch {
              console.warn(chalk.yellow(`Could not open your browser — the web app is at ${webUrl}`))
            }
          }
        }
      }
    } else if (!nonInteractive) {
      // User doesn't want to start services, open terminals
      console.log(chalk.blue('Opening terminals for your project...'))

      if (startProjectAnswers.isMonorepo) {
        await openTerminal('.', { description: 'Opening terminal at monorepo root...' })
      } else {
        const apiPath = `apps/${startProjectAnswers.projectName}-api`
        const webPath = `apps/${startProjectAnswers.projectName}-web`

        await openTerminal(apiPath, {
          command: getHuskySetupCommand(),
          description: 'Opening terminal for backend...'
        })
        await openTerminal(webPath, {
          command: getHuskySetupCommand(),
          description: 'Opening terminal for frontend...'
        })
      }
    }
  } else if (!nonInteractive) {
    // Nothing to start (DB=manual, S3=manual/credentials), open terminals
    console.log(chalk.blue('Opening terminals for your project...'))

    if (startProjectAnswers.isMonorepo) {
      await openTerminal('.', { description: 'Opening terminal at monorepo root...' })
    } else {
      const apiPath = `apps/${startProjectAnswers.projectName}-api`
      const webPath = `apps/${startProjectAnswers.projectName}-web`

      await openTerminal(apiPath, {
        command: getHuskySetupCommand(),
        description: 'Opening terminal for backend...'
      })
      await openTerminal(webPath, {
        command: getHuskySetupCommand(),
        description: 'Opening terminal for frontend...'
      })
    }
  }

  // A step was attempted and did not work. The project exists and is one step short, so
  // nothing is rolled back — but it must not be announced as ready, and the exit code has
  // to say so too: for an agent driving this command, the code is the whole signal.
  if (failedSteps.length > 0) {
    console.log('\n')
    console.log(chalk.yellow('='.repeat(80)))
    console.log(
      chalk.yellow.bold(`⚠  Your project "${startProjectAnswers.projectName}" was created, but ${failedSteps.length === 1 ? 'one step did' : `${failedSteps.length} steps did`} not complete.`)
    )
    console.log(chalk.yellow('='.repeat(80)))
    console.log('\n')
    console.log(chalk.gray('  Everything was written to disk. What is missing:'))
    console.log()
    for (const { step, fix } of failedSteps) {
      console.log(chalk.yellow(`  ✗ ${step}`))
      console.log(chalk.gray(`    finish it with:  ${fix}`))
      console.log()
    }
    console.log(chalk.gray('  Finish all of it with one command:  ') + chalk.cyan('sf resume'))
    console.log()
    console.log(chalk.gray('  The URLs below will work once those steps do.'))
    console.log('\n')
    // Not process.exit: let stdout flush and the rest of the summary print.
    process.exitCode = 1
  } else {
    console.log('\n')
    console.log(chalk.green('='.repeat(80)))
    console.log(chalk.green.bold(`🚀 Congratulations! Your project "${startProjectAnswers.projectName}" has been successfully set up by SaaSFoundryAI!`))
    console.log(chalk.green.bold(`🌍 It's now ready to become the next SaaS that will conquer the world!`))
    console.log(chalk.green.bold(`🧠 "What are we going to do tonight, Brain?" "The same thing we do every night, Pinky - try to take over the world!"`))
    console.log(chalk.green('='.repeat(80)))
    console.log('\n')
  }

  /**
   * Two lists, and the line between them is what can be read versus what is running.
   *
   * This section used to hold one entry — a link to a site that had never been deployed —
   * while the API reference sat in the URL list among the services. So on a run where the
   * apps did not start, the only documentation on screen was the one that needed them.
   * Local paths lead now: no port, no boot and no network can make `./README.md` wrong.
   */
  console.log(chalk.cyan('📚 Documentation & Resources:'))
  const docLines = documentationLines({
    isMonorepo: startProjectAnswers.isMonorepo,
    projectName: startProjectAnswers.projectName,
    apiPort: projectPorts.api,
    hasHarness: startProjectAnswers.profile !== 'stack'
  })
  const docColumn = labelColumn(docLines.map((l) => ({ label: l.label, url: l.target })))
  for (const line of docLines) {
    const target = line.target.startsWith('http') ? terminalLink(line.target, line.target, { fallback: () => chalk.blue(line.target) }) : chalk.blue(line.target)
    console.log(chalk.gray(docColumn({ label: line.label, url: line.target })) + target + (line.condition ? chalk.gray(`   (${line.condition})`) : ''))
  }
  console.log()

  console.log(chalk.cyan('🤖 Configured coding-agent profiles (runtime not checked):'))
  for (const profile of agentProfileLines((startProjectAnswers as Answers & { agents?: HarnessAgent[] }).agents)) {
    console.log(chalk.gray(`  • ${profile.displayName} (${profile.id}) — ${profile.instructionFile}`))
  }
  console.log()

  console.log(chalk.cyan('🔗 Your Project URLs:'))
  const urlLines = projectUrlLines({
    ports,
    s3Setup: startProjectAnswers.s3Setup,
    emailService: startProjectAnswers.emailService,
    mailCatcherUp: mailUp,
    dbSetup: startProjectAnswers.dbSetup,
    dbCredentials: startProjectAnswers.dbCredentials,
    projectUrl: boardUrlOf(startProjectAnswers.workflow),
    // Omitted when nothing was attempted: no liveness was observed, so none is claimed.
    apps: appsRequested === 'none' && !apiUp && !webUp ? undefined : { requested: appsRequested, apiUp, webUp }
  })
  const column = labelColumn(urlLines)
  for (const line of urlLines) {
    const link = terminalLink(line.url, line.url, { fallback: () => chalk.blue(line.url) })
    // A dead address is dimmed and named. Printing it in the same ink as a working one is
    // what made a failed boot look like a finished setup (#622).
    const address = line.unreachable ? chalk.dim(line.url) : link
    const suffix = line.unreachable ? chalk.red(`   ✗ ${line.unreachable}`) : line.note ? chalk.yellow(`   ← ${line.note}`) : ''
    console.log(chalk.gray(column(line)) + address + suffix)
  }
  const board = missingBoardWarning(startProjectAnswers.workflow)
  if (board) console.log(chalk.yellow(`\n⚠️  ${board}`))

  console.log('\n')
  console.log(chalk.green('='.repeat(80)))
  console.log('\n')
}

/**
 * The workflow guard labels (`complexity:*`, `nature:*`, `srs:*`) on the GitHub repository of each
 * directory, as summary lines. Shared by the harness and full paths (#973): the full path used to
 * skip them, and the first `create-ticket --complexity` of a new project failed half-way.
 */
function workflowLabelLines(manifest: SaaSFoundryManifest, dirs: string[]): string[] {
  if (manifest.workflow?.tool !== 'github-projects') return []
  return provisionWorkflowLabels({ srs: Boolean(manifest.tools?.srs?.enabled), dirs }).map((note) => (note.ok ? chalk.green(`✓ ${note.message}`) : chalk.yellow(`⚠️  ${note.message}`)))
}

/**
 * SRS workspace bootstrap shared by the scaffold and harness install paths:
 * skill deposit, Notion root page creation, optional pending-ingestion stamp,
 * token persistence to .env (gitignored).
 */
async function bootstrapSrsWorkspace(startProjectAnswers: Answers, onProgress: (text: string) => void): Promise<SrsToolConfig | undefined> {
  if (!startProjectAnswers.srsEnable) return undefined

  const missing: string[] = []
  if (!startProjectAnswers.srsBackend) missing.push('srsBackend (--srs-backend)')
  if (!startProjectAnswers.srsParentPageInput) missing.push('srsParentPageInput (--srs-parent-page-input)')
  if (!startProjectAnswers.notionApiToken) missing.push('notionApiToken (NOTION_API_TOKEN or --notion-api-token)')
  if (startProjectAnswers.srsIngestEnable && !startProjectAnswers.srsIngestParentInput) {
    missing.push('srsIngestParentInput (--srs-ingest-parent-input)')
  }
  if (missing.length > 0) {
    throw new Error(`SRS bootstrap was enabled but the following values are missing: ${missing.join(', ')}. Either provide them or pass --no-srs-enable.`)
  }

  onProgress('Bootstrapping SRS workspace...')
  await installSrsSkill({ targetPath: '.' })
  const adapter = new NotionSrsAdapter({
    apiToken: startProjectAnswers.notionApiToken!,
    notionVersion: startProjectAnswers.notionApiVersion
  })
  const result = await bootstrapSrs({
    projectName: startProjectAnswers.projectName,
    parentInput: startProjectAnswers.srsParentPageInput!,
    adapter
  })
  const srsTools: SrsToolConfig = {
    enabled: true,
    backend: startProjectAnswers.srsBackend!,
    rootPage: result.rootPage
  }

  // Optional ingestion flag — resolve the source parent and record pendingIngestion.
  if (startProjectAnswers.srsIngestEnable) {
    onProgress('Resolving SRS ingestion source page...')
    const sourceParent = await adapter.resolveParent(startProjectAnswers.srsIngestParentInput!)
    srsTools.pendingIngestion = {
      sourceBackend: 'notion',
      sourceParent: { id: sourceParent.id, url: sourceParent.url ?? '', name: sourceParent.name },
      createdAt: new Date().toISOString()
    }
  }

  upsertEnvKey('.env', 'NOTION_API_TOKEN', startProjectAnswers.notionApiToken!)
  if (startProjectAnswers.notionApiVersion) {
    upsertEnvKey('.env', 'NOTION_API_VERSION', startProjectAnswers.notionApiVersion)
  }
  ensureGitignorePatterns('.gitignore', ['.env', '.env.local', '.env*.local'])

  return srsTools
}

/**
 * Declare the dependency scan the project received, in the manifest about to be written and in a `.molten/project.json` the repository
 * already has (#1386). `sf new` never asks a question while it works: a declaration that differs from the one the file holds is left as
 * it is and reported, and `sf security declare` decides it.
 */
async function declareScan(manifest: SaaSFoundryManifest): Promise<string[]> {
  const declaration = await declareProjectScan({ projectRoot: '.', manifest, mode: 'apply', interactive: false })
  return declareNotices(declaration, { mode: 'apply' }).map((notice) => (notice.level === 'warn' ? chalk.yellow(`⚠️  ${notice.text}`) : chalk.green(`✓ ${notice.text}`)))
}

/** The question of #1387 for a repository the harness is installed onto: asked once, and only when it already runs a scan the harness would repeat. */
async function askNewProjectScanQuestion(projectName: string): Promise<ScanQuestionResult | undefined> {
  const seed = { structure: 'cli' as const, projectName }
  const found = await pendingScanQuestion('.', seed)
  if (found.length === 0) return undefined
  return askScanQuestion('.', seed, found)
}

/**
 * Harness-profile execution: deposit the AI harness onto the existing
 * repository (cwd) and write a minimal `cli` manifest. Harness-only manifests
 * retain deposit baselines but omit scaffold module markers, so `sf update`
 * refreshes the harness without attempting stack regeneration.
 */
async function runHarnessInstall(config: Answers, { nonInteractive }: { nonInteractive: boolean }): Promise<void> {
  if (await fileExists('.saasfoundry.json')) {
    throw new Error('This project already has a .saasfoundry.json — use `sf update` to add modules or `sf workflow` to adjust the workflow configuration.')
  }

  // One dependency scan per project (#1387): a repository that already runs a scan gets one question, before the spinner needs the terminal.
  // A scripted run asks nothing and installs no second scan: the harness leaves the repository's scan alone and says which one it found.
  const scanAnswer = nonInteractive ? undefined : await askNewProjectScanQuestion(config.projectName)

  const spinner = ora({ text: 'Installing the AI harness...', spinner: 'dots' }).start()

  // Best-effort provisioning notes, surfaced after the spinner stops.
  const provisioning: string[] = []

  try {
    spinner.text = 'Installing skills and workflow artefacts...'
    const agentReport = await installHarness({
      targetPath: '.',
      projectName: config.projectName,
      version: cliVersion,
      mainBranch: config.mainBranch,
      workflow: config.workflow,
      advancedSkills: config.advancedSkills,
      agents: config.agents
    })

    const srsTools = await bootstrapSrsWorkspace(config, (text) => {
      spinner.text = text
    })
    await reconcileSrsIntentHook('.', Boolean(srsTools?.enabled))

    spinner.text = 'Writing .saasfoundry.json...'
    const manifest: SaaSFoundryManifest = {
      $schema: manifestSchemaUrl,
      manifestVersion: targetManifestVersion(),
      version: cliVersion,
      generatedAt: new Date().toISOString(),
      structure: 'cli',
      projectName: config.projectName,
      mainBranch: config.mainBranch,
      // Harness deposits are versioned + hash-tracked (scoped to .claude/skills
      // and .claude/docs) so `sf update` can refresh them conflict-aware.
      modules: {
        harness: {
          version: harnessInstallerMeta.currentVersion,
          managed: true,
          ...(config.agents?.length ? { agents: config.agents } : {})
        },
        advancedSkills: config.advancedSkills ?? []
      },
      language: languageConfigFromAnswers(config),
      fileHashes: { ...(await computeHarnessFileHashes('.')), ...(agentReport?.fileHashes ?? {}) },
      workflow: config.workflow,
      aiRules: config.aiRules,
      tools: buildManifestTools(srsTools, config),
      // Where each kind of CI work runs (#1415): the default, which is what a project without the block does
      ci: defaultCiBlock()
    }
    if (scanAnswer) {
      // The developer's answer: recorded, the workflows they confirmed removed, the harness's scan installed or the kept one declared
      const result = await applyScanChoice({ projectDir: '.', manifest, choice: scanAnswer.choice, remove: scanAnswer.remove, interactive: false })
      for (const line of describeChoiceResult(scanAnswer.choice === 'project' ? 'keep' : 'replace', result))
        provisioning.push(line.warn ? chalk.yellow(`⚠️  ${line.text}`) : chalk.green(`✓ ${line.text}`))
    } else {
      // A repository that had something to scan got the scan: declare it where tools read it (a project with nothing to scan declares nothing)
      provisioning.push(...(await declareScan(manifest)))
      // A scan the repository already ran, and nobody chose: the harness added none beside it
      const found = foundScanNotice(await scanGate('.', manifest))
      if (found) provisioning.push(chalk.yellow(`⚠️  ${found}`))
    }
    await writeFile('.saasfoundry.json', JSON.stringify(manifest, null, 2))

    // SRS is deposited after the initial harness bridge. Publish the complete
    // installed skill set and persist its shared-agent baselines now.
    if (srsTools?.enabled) await installSelectedAgentInstructions(manifest, config.projectName, config.agents)

    // Provision the workflow's prerequisites on the existing repo so it's
    // immediately runnable: the declared working branch and the guard labels
    // (#474). Both are best-effort — a git/gh hiccup must not fail the install.
    if (manifest.workflow && manifest.workflow.tool !== 'none') {
      spinner.text = 'Provisioning workflow branch + labels...'

      const branch = describeBranchProvision(ensureWorkingBranch({ workingBranch: manifest.workflow.workingBranch, mainBranch: manifest.mainBranch }))
      if (branch) provisioning.push(branch.ok ? chalk.green(`✓ ${branch.message}`) : chalk.yellow(`⚠️  ${branch.message}`))

      const board = missingBoardWarning(manifest.workflow)
      if (board) provisioning.push(chalk.yellow(`⚠️  ${board}`))

      provisioning.push(...workflowLabelLines(manifest, ['.']))
    }

    spinner.succeed(chalk.green('AI harness installed'))
  } catch (error) {
    spinner.fail(chalk.red('Failed to install the AI harness'))
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }

  if (provisioning.length > 0) {
    console.log()
    for (const line of provisioning) console.log(`  ${line}`)
  }

  console.log()
  const profiles = agentProfileLines(config.agents)
  console.log(chalk.cyan('Configured coding-agent profiles (runtime not checked):'))
  for (const profile of profiles) {
    console.log(chalk.gray(`  • ${profile.displayName} (${profile.id}) — ${profile.instructionFile}`))
  }
  console.log()
  console.log(chalk.cyan('Next steps:'))
  console.log(chalk.gray('  • sf status --agent-friendly --no-network  — verify project preconditions'))
  console.log(chalk.gray(`  • sf agents doctor ${profiles.map((profile) => profile.id).join(' ')}  — inspect configured support without changing the project`))
  console.log(chalk.gray('  • open the project in a configured coding agent and follow its entrypoint above'))
  if (config.workflow && config.workflow.tool !== 'none') {
    console.log(chalk.gray('  • .claude/skills/sf-workflow/SKILL.md  — workflow documentation'))
  }
  console.log()
}
