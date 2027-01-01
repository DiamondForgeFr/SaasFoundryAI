import type { ImpactValidationProfile } from '../builders/impact-validation'

/**
 * What a Linux machine lent to the CI as a runner must have for the jobs that the generated workflow puts on it (#1425). GitHub-hosted runners ship all of it,
 * so nothing says it until a job fails on a lent machine: without Docker the lifecycle job fails at its set-up, before its first step, because it starts a
 * PostgreSQL service container; without `psql` the test database script of the API fails and hides why. This is the one list: the workflow checks on the
 * machine what a shell command can check (`runnerToolsStep`), and the guide (`sf ci guide`) and `sf ci machine join --as runner` say all of it.
 */
export interface RunnerTool {
  /** What the developer reads, and what the workflow names when it is missing. */
  name: string
  /** A shell command that succeeds when the user of the runner has the tool and can use it. Absent when no command says it before the repository is fetched. */
  check?: string
  /** What installs it on Debian or Ubuntu. No quote, backtick or `$`: the workflow writes it between quotes in a shell. */
  install: string
  /** The project profiles whose jobs need it, when not all do. */
  profiles?: readonly ImpactValidationProfile[]
  /** Read in the sources, and not seen on a real machine: said as such wherever it is said. */
  unverified?: true
}

/** Named apart: the analysis of a machine already looks for containers, and says when it could not use Docker. */
export const DOCKER_TOOL: RunnerTool = {
  name: 'Docker, usable by the user the runner runs as',
  check: 'docker version',
  install: 'sudo apt-get install -y docker.io, sudo usermod -aG docker <user of the runner>, then restart the runner service'
}

export const RUNNER_TOOLS: readonly RunnerTool[] = [
  DOCKER_TOOL,
  { name: 'psql, the PostgreSQL client', check: 'command -v psql', install: 'sudo apt-get install -y postgresql-client', profiles: ['api', 'monorepo'] },
  // the web app's `npm ci` downloads them with `npx playwright install --with-deps` (its postinstall), which runs apt-get through sudo and, refused, downloads
  // nothing and only warns: read in Playwright's sources, not seen on a lent machine
  {
    name: 'the browsers of Playwright',
    install: 'without passwordless sudo, run sudo npx playwright install-deps once, then npx playwright install as the runner user',
    profiles: ['monorepo', 'web'],
    unverified: true
  }
]

/** Said wherever Docker is asked for: it is not a detail of the install, it is what the machine gives away. */
export const DOCKER_GROUP_NOTE = 'Membership of the docker group gives root on the machine.'

/** One tool in the words the developer reads: what it is, for which projects, and what installs it. */
export function runnerToolText(tool: RunnerTool): string {
  const projects = tool.profiles === undefined ? '' : ` (${tool.profiles.join(' and ')} projects)`
  return `${tool.name}${projects}: ${tool.install}${tool.unverified === true ? '. Not verified on a real machine.' : ''}`
}

/** The name of the step, which the specs and whoever reads a run look for. */
export const RUNNER_TOOLS_STEP = 'Check the tools of the machine'

/**
 * The lines of the step of the workflow, from the list above and at no indentation. It runs on a self-hosted machine only (a GitHub-hosted runner has all of
 * it), and fails with one sentence that names every missing tool and what installs it. `PROFILE` is the profile of the project, which the render writes.
 */
export function runnerToolsStep(): string[] {
  const checks = RUNNER_TOOLS.filter((tool) => tool.check !== undefined).map((tool) => {
    const needed = tool.profiles === undefined ? '' : `[[ ${tool.profiles.map((profile) => `"$PROFILE" == '${profile}'`).join(' || ')} ]] && `
    return `    if ${needed}! ${tool.check} >/dev/null 2>&1; then missing+=' ${tool.name} (${tool.install}).'; fi`
  })
  return [
    `- name: ${RUNNER_TOOLS_STEP}`,
    "  if: runner.environment == 'self-hosted'",
    '  shell: bash',
    '  env:',
    "    PROFILE: '{{VALIDATION_PROFILE}}'",
    '  run: |',
    '    missing=""',
    ...checks,
    '    if [[ -n "$missing" ]]; then',
    '      echo "::error title=Tools missing on the machine::This machine lacks what the jobs need.${missing} These commands are for Debian and Ubuntu, run on the machine: then re-run the failed jobs."',
    '      exit 1',
    '    fi'
  ]
}
