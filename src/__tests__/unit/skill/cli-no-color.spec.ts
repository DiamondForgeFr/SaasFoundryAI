import { execFile } from 'child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, realpath, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { spawnSync } from '../../helpers/bounded-child'

const execFileP = promisify(execFile)
const REPO_ROOT = path.resolve(__dirname, '../../../..')
const TEMPLATES = path.join(REPO_ROOT, 'scaffolds/skills-templates')
const WORKFLOW = path.join(TEMPLATES, 'workflow/workflow-cli.sh')
const BOARD = path.join(TEMPLATES, 'tools/github-projects/github-projects-cli.sh')
/** The code-host script the pull request commands moved to (#1513): its refusals and its colours are the ones it had in the board script. */
const PULL_REQUESTS = path.join(TEMPLATES, 'workflow/github-pr-cli.sh')
const BASH = '/bin/bash'
const ESC = '\u001b'

jest.setTimeout(60_000)

// #1346 — the workflow and board scripts printed ANSI colour codes on every stream, stderr included, and ignored
// NO_COLOR: a tool that runs them and reads their messages got escape sequences in the text. Colour is now kept for
// a terminal only, stdout and stderr checked apart, and NO_COLOR (https://no-color.org) turns it off everywhere.
describe('the workflow and board scripts colour a terminal only, and never under NO_COLOR', () => {
  let base: string
  afterEach(async () => base && rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  /** A delegated worktree (where ready-pr is refused on stderr) with a fake gh that answers nothing. */
  async function project() {
    base = await realpath(mkdtempSync(path.join(tmpdir(), 'sf-no-color-')))
    const dir = path.join(base, '.claude/worktrees/agent-x')
    const binDir = path.join(base, 'bin')
    await mkdir(dir, { recursive: true })
    await mkdir(binDir, { recursive: true })
    await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/Fake/projects/42', workingBranch: 'develop' } }))
    const ghPath = path.join(binDir, 'gh')
    writeFileSync(ghPath, '#!/bin/bash\nexit 1\n')
    chmodSync(ghPath, 0o755)
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` }
    delete env.NO_COLOR
    return { dir, env }
  }

  const run = async (script: string, p: Awaited<ReturnType<typeof project>>, args: string[], env: NodeJS.ProcessEnv = {}) => {
    try {
      const result = await execFileP(BASH, [script, ...args], { cwd: p.dir, env: { ...p.env, ...env } })
      return { stdout: result.stdout, stderr: result.stderr, code: 0 }
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; code?: number }
      return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', code: err.code ?? 1 }
    }
  }

  describe.each([
    ['workflow-cli.sh', WORKFLOW],
    ['github-projects-cli.sh', BOARD],
    ['github-pr-cli.sh', PULL_REQUESTS]
  ])('%s', (_name, script) => {
    it('prints a refusal with NO_COLOR=1 without any escape sequence', async () => {
      const p = await project()

      const refusal = await run(script, p, ['ready-pr', '42'], { NO_COLOR: '1' })
      const unknown = await run(script, p, ['no-such-command'], { NO_COLOR: '1' })

      expect(refusal.code).toBe(2)
      expect(refusal.stderr).toContain('ready-pr refused')
      expect(unknown.code).toBe(1)
      expect(unknown.stdout).toContain("Error: Unknown command 'no-such-command'")
      for (const text of [refusal.stdout, refusal.stderr, unknown.stdout, unknown.stderr]) expect(text).not.toContain(ESC)
    })

    it('prints no escape sequence when neither stream is a terminal, NO_COLOR unset', async () => {
      const p = await project()

      const refusal = await run(script, p, ['ready-pr', '42'])
      const unknown = await run(script, p, ['no-such-command'])

      expect(refusal.stderr).toContain('ready-pr refused')
      expect(unknown.stdout).toContain("Error: Unknown command 'no-such-command'")
      for (const text of [refusal.stdout, refusal.stderr, unknown.stdout, unknown.stderr]) expect(text).not.toContain(ESC)
    })
  })

  // A terminal is a pseudo-terminal opened by script(1); its arguments differ between BSD (macOS) and util-linux.
  const scriptBin = ['/usr/bin/script', '/bin/script'].find((candidate) => existsSync(candidate))
  const onTerminal = scriptBin ? describe : describe.skip

  onTerminal('on a terminal', () => {
    /**
     * Runs, on a pseudo-terminal, a refusal (written to stderr) and an unknown command (written to stdout). `mode`
     * sends one of the two streams to a file instead, so that stream is not a terminal. Returns what reached the
     * terminal and what reached the file.
     */
    async function onPty(script: string, mode: 'both' | 'stderr-to-file' | 'stdout-to-file', env: NodeJS.ProcessEnv = {}) {
      const p = await project()
      const file = path.join(base, 'stream.txt')
      writeFileSync(file, '')
      const redirect = mode === 'stderr-to-file' ? ' 2>>"$SF_STREAM_FILE"' : mode === 'stdout-to-file' ? ' >>"$SF_STREAM_FILE"' : ''
      const wrapper = path.join(base, 'wrapper.sh')
      writeFileSync(
        wrapper,
        ['#!/bin/bash', 'cd "$SF_PROJECT_DIR" || exit 9', `/bin/bash "$SF_SCRIPT" ready-pr 42${redirect}`, `/bin/bash "$SF_SCRIPT" no-such-command${redirect}`, 'exit 0', ''].join('\n')
      )
      const args = process.platform === 'darwin' ? ['-q', '/dev/null', BASH, wrapper] : ['-q', '-e', '-c', `${BASH} "$SF_WRAPPER"`, '/dev/null']
      const result = spawnSync(scriptBin as string, args, {
        env: { ...p.env, ...env, SF_PROJECT_DIR: p.dir, SF_SCRIPT: script, SF_STREAM_FILE: file, SF_WRAPPER: wrapper },
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 30_000
      })
      return { terminal: `${result.stdout ?? ''}${result.stderr ?? ''}`, file: readFileSync(file, 'utf8') }
    }

    describe.each([
      ['workflow-cli.sh', WORKFLOW],
      ['github-projects-cli.sh', BOARD],
      ['github-pr-cli.sh', PULL_REQUESTS]
    ])('%s', (_name, script) => {
      it('keeps the colour of both streams', async () => {
        const { terminal } = await onPty(script, 'both')

        expect(terminal).toContain(`${ESC}[0;31m✗ ready-pr refused`)
        expect(terminal).toContain(`${ESC}[0;31mError: Unknown command 'no-such-command'`)
      })

      it('drops it everywhere when NO_COLOR is set', async () => {
        const { terminal } = await onPty(script, 'both', { NO_COLOR: '1' })

        expect(terminal).toContain('ready-pr refused')
        expect(terminal).toContain("Error: Unknown command 'no-such-command'")
        expect(terminal).not.toContain(ESC)
      })

      it('checks stderr apart: a stderr that is not a terminal gets none, stdout on the terminal keeps it', async () => {
        const { terminal, file } = await onPty(script, 'stderr-to-file')

        expect(file).toContain('ready-pr refused')
        expect(file).not.toContain(ESC)
        expect(terminal).toContain(`${ESC}[0;31mError: Unknown command 'no-such-command'`)
      })

      it('checks stdout apart: a stdout that is not a terminal gets none, stderr on the terminal keeps it', async () => {
        const { terminal, file } = await onPty(script, 'stdout-to-file')

        expect(file).toContain("Error: Unknown command 'no-such-command'")
        expect(file).not.toContain(ESC)
        expect(terminal).toContain(`${ESC}[0;31m✗ ready-pr refused`)
      })
    })
  })

  it('leaves no colour definition outside the terminal check in any shipped script', () => {
    const scripts = [
      'workflow/workflow-cli.sh',
      'workflow/github-pr-cli.sh',
      'workflow/scripts/detect-complexity.sh',
      'tools/github-projects/github-projects-cli.sh',
      'tools/jira/jira-cli.sh',
      'tools/linear/linear-cli.sh'
    ]
    for (const relative of scripts) {
      const source = readFileSync(path.join(TEMPLATES, relative), 'utf8')
      // Every escape code is assigned on the two guarded lines, and nowhere else
      const assignments = source.split('\n').filter((line) => line.includes("'\\033["))
      expect({ relative, count: assignments.length }).toEqual({ relative, count: 2 })
      expect(source).toContain('if [[ -z "${NO_COLOR:-}" && -t 1 ]]; then')
      expect(source).toContain('if [[ -z "${NO_COLOR:-}" && -t 2 ]]; then')
      // A message sent to stderr uses the stderr colours
      const stderrWithStdoutColour = source.split('\n').filter((line) => />&2/.test(line) && /\$\{(RED|GREEN|YELLOW|BLUE|PURPLE|NC)\}/.test(line))
      expect({ relative, stderrWithStdoutColour }).toEqual({ relative, stderrWithStdoutColour: [] })
    }
  })
})
