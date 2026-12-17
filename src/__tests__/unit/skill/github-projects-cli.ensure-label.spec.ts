import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

const execFileP = promisify(execFile)

const CLI = path.resolve(__dirname, '../../../../.claude/skills/sf-tool-github-projects/github-projects-cli.sh')
const BASH = '/bin/bash'

interface Sandbox {
  dir: string
  env: NodeJS.ProcessEnv
  logPath: string
  cleanup: () => Promise<void>
}

/**
 * A sandbox whose `gh` logs every call. FAKE_LABEL_EXISTS makes `label create` answer that the label exists, FAKE_LABEL_ERROR
 * makes it fail with the given message.
 */
async function buildSandbox(): Promise<Sandbox> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-gh-ensure-label-'))
  const binDir = path.join(dir, 'bin')
  const cacheDir = path.join(dir, 'cache')
  const logPath = path.join(dir, 'gh-calls.log')
  await mkdir(binDir, { recursive: true })
  await mkdir(cacheDir, { recursive: true })
  await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop' } }))
  writeFileSync(
    path.join(binDir, 'gh'),
    `#!/bin/bash
printf '%s\\n' "$*" >> '${logPath}'
case "$1 $2" in
  "repo view") echo "FakeOrg/FakeRepo" ;;
  "label create")
    if [ -n "\${FAKE_LABEL_EXISTS:-}" ]; then echo 'label with name "x" already exists; use \`--force\` to update its color and description' >&2; exit 1; fi
    if [ -n "\${FAKE_LABEL_ERROR:-}" ]; then echo "\${FAKE_LABEL_ERROR}" >&2; exit 1; fi
    echo "https://github.com/FakeOrg/FakeRepo/labels/x" ;;
  *) echo '{}' ;;
esac
`
  )
  chmodSync(path.join(binDir, 'gh'), 0o755)
  return { dir, env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, SF_CACHE_DIR: cacheDir, PWD: dir }, logPath, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

const calls = (logPath: string): string[] => {
  try {
    return readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

// #1437 — the label of a stream line is made on demand, and the answer is one word a caller reads without parsing prose
describe('github-projects-cli.sh ensure-label (#1437)', () => {
  let sandbox: Sandbox

  beforeEach(async () => {
    sandbox = await buildSandbox()
  })
  afterEach(async () => {
    await sandbox.cleanup()
  })

  const run = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
    try {
      const { stdout, stderr } = await execFileP(BASH, [CLI, ...args], { cwd: sandbox.dir, env: { ...sandbox.env, ...env } })
      return { stdout, stderr, code: 0 }
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string; code?: number }
      return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: e.code ?? 1 }
    }
  }
  const labelCalls = () => calls(sandbox.logPath).filter((call) => call.startsWith('label '))

  it('creates a label that is missing, and prints "created" and nothing else', async () => {
    const res = await run(['ensure-label', 'stream:skylode', '--description', 'Tickets of the skylode stream'])

    expect(res.code).toBe(0)
    expect(res.stdout).toBe('created\n')
    expect(labelCalls()).toEqual(['label create stream:skylode --color C5DEF5 --description Tickets of the skylode stream'])
  })

  it('prints "already" for a label that exists, and exits 0: a rerun is not an error', async () => {
    const res = await run(['ensure-label', 'stream:skylode'], { FAKE_LABEL_EXISTS: '1' })

    expect(res.code).toBe(0)
    expect(res.stdout).toBe('already\n')
  })

  it('does not read the answer from the name of the label: a label called "already" is still created', async () => {
    const res = await run(['ensure-label', 'stream:already-done'])

    expect(res.stdout).toBe('created\n')
  })

  it("fails with exit 1 and gh's message, and prints nothing on stdout, when the label cannot be made", async () => {
    const res = await run(['ensure-label', 'stream:skylode'], { FAKE_LABEL_ERROR: 'HTTP 403: Resource not accessible by personal access token' })

    expect(res.code).toBe(1)
    expect(res.stdout).toBe('')
    expect(res.stderr).toContain("could not create the label 'stream:skylode'")
    expect(res.stderr).toContain('Resource not accessible')
  })

  it.each([[[]], [['']], [['--description', 'x']], [['-x']], [['stream:skylode', '--color', 'ff0000']], [['stream:skylode', '--description']]])(
    'refuses %j with its usage, and calls gh for no label',
    async (args) => {
      const res = await run(['ensure-label', ...args])

      expect(res.code).toBe(1)
      expect(res.stderr).toContain('Usage:')
      expect(res.stderr).toContain('ensure-label <name> [--description <text>]')
      expect(labelCalls()).toEqual([])
    }
  )

  it('is described in the usage of the CLI', async () => {
    const res = await run(['help'])

    expect(res.stdout).toContain('ensure-label <name> [--description <text>]')
  })

  it('is named by an unknown command', async () => {
    const res = await run(['nope'])

    expect(res.code).toBe(1)
    expect(res.stdout).toContain('ensure-label')
  })
})
