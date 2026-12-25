import { chmodSync, copyFileSync, cpSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { execFileSync } from './bounded-child'

/**
 * The pull request layer of the workflow skill as a stub (#1513).
 *
 * `workflow-cli.sh` routes `create-pr`, `ready-pr`, `draft-pr` and `local-ci-gate` to `github-pr-cli.sh`, the script that sits next to it
 * in the workflow skill. A spec that pins what the workflow script does around those commands (the guards before them, the arguments it
 * passes) does not want the real script behind them, which would call GitHub: it runs a copy of the real `workflow-cli.sh` placed in
 * a skill directory of its own, beside a `github-pr-cli.sh` that answers as the spec says. The workflow script is the real one, byte for
 * byte; only what it routes to is a double.
 */
const REPO_ROOT = path.resolve(__dirname, '../../..')
const REAL_WORKFLOW_CLI = path.join(REPO_ROOT, '.claude/skills/sf-workflow/workflow-cli.sh')

/** Where the code of a project is, for the commands that read the host of `origin`: a GitHub repository, nothing fetched. */
export const FAKE_GITHUB_ORIGIN = 'https://github.com/FakeOrg/FakeRepo.git'

/** Makes `dir` a git repository whose `origin` is `url`; nothing is sent to it. */
export function setOrigin(dir: string, url: string = FAKE_GITHUB_ORIGIN): void {
  const run = (...args: string[]): void => {
    execFileSync('git', args, { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'ignore' })
  }
  run('init', '-q')
  run('remote', 'add', 'origin', url)
}

export interface WorkflowWithPrStub {
  /** The copy of `workflow-cli.sh` to run. */
  cli: string
  /** The stub `github-pr-cli.sh` next to it. */
  prScript: string
}

/**
 * Puts a copy of the real `workflow-cli.sh` and a stub `github-pr-cli.sh` in `<dir>/.claude/skills/sf-workflow/`.
 *
 * `body` is the bash of the stub, which receives the command and its arguments as `$1`, `$2`…; by default it appends them to `logPath`,
 * one line per call (`create-pr 42 --draft`), and exits 0. A body that answers on its own keeps that log line unless it says otherwise.
 * `skillDir` is somewhere else than `<dir>/.claude/skills/sf-workflow` when the project keeps a `workflow-cli.sh` of its own there.
 */
export function installWorkflowWithPrStub(
  dir: string,
  { logPath, body = '', skillDir = path.join(dir, '.claude/skills/sf-workflow') }: { logPath: string; body?: string; skillDir?: string }
): WorkflowWithPrStub {
  mkdirSync(skillDir, { recursive: true })
  const cli = path.join(skillDir, 'workflow-cli.sh')
  const prScript = path.join(skillDir, 'github-pr-cli.sh')
  copyFileSync(REAL_WORKFLOW_CLI, cli)
  chmodSync(cli, 0o755)
  // What the workflow script reads from its own directory (the status documents, the guides it prints, the scripts it runs, the rules of
  // ticket creation it applies, #1543, the ticket key grammar, #1575): the real ones
  for (const name of ['statuses', 'scripts', 'lib', 'SKILL.md', 'escape-hatches.md', 'ticket-rules.sh']) {
    cpSync(path.join(path.dirname(REAL_WORKFLOW_CLI), name), path.join(skillDir, name), { recursive: true })
  }
  writeFileSync(prScript, `#!/bin/bash\nprintf '%s\\n' "$*" >> '${logPath}'\n${body}\n`)
  chmodSync(prScript, 0o755)
  return { cli, prScript }
}
