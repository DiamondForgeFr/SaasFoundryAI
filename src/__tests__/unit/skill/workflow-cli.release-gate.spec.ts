import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'fs'
import { mkdir, realpath, rm } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { type BoardContract, declaredContract, stubDeclares } from '../../helpers/board-contract'
import { hermeticPath } from '../../helpers/hermetic-path'
import { installWorkflowWithPrStub, setOrigin } from '../../helpers/pr-script-stub'

const execFileP = promisify(execFile)

const BASH = '/bin/bash'

jest.setTimeout(60_000)

// #1436 (FR-LINES-005) — `ready-pr` of a release ticket asks `sf workflow line gate release <head> --ticket <ticket>` before the
// adapter marks the pull request ready. The board adapter, `gh` and the SaaSFoundryAI CLI are scripts here that write every call
// down, so that each answer a real one can give is one a test writes. The project sits under a temporary directory, never under
// a delegated worktree, which refuses `ready-pr` on its own (#1106).

interface PullRequest {
  number: number
  headRefName: string
  body: string
  isCrossRepository: boolean
}

const release = (number: number, head: string, ticket = '1436', over: Partial<PullRequest> = {}): PullRequest => ({
  number,
  headRefName: head,
  body: `Closes #${ticket}`,
  isCrossRepository: false,
  ...over
})

/** The directory of the first entry of PATH that holds `name`: jq is not at the same place on every machine. */
function toolPath(name: string): string {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    try {
      readFileSync(path.join(dir, name))
      return path.join(dir, name)
    } catch {
      // not here
    }
  }
  throw new Error(`${name} is not on the PATH`)
}

describe('workflow-cli ready-pr: the milestone gate of a release pull request (#1436)', () => {
  let base: string
  afterEach(async () => base && rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  /** `contract`: what the adapter declares (#1503), the real GitHub adapter's by default. */
  async function project(tool = 'github-projects', contract?: BoardContract) {
    base = await realpath(mkdtempSync(path.join(tmpdir(), 'sf-release-gate-')))
    const dir = path.join(base, 'project')
    const data = path.join(base, 'data')
    const binDir = path.join(base, 'bin')
    const toolDir = path.join(dir, `.claude/skills/sf-tool-${tool}`)
    await mkdir(toolDir, { recursive: true })
    await mkdir(binDir, { recursive: true })
    await mkdir(data, { recursive: true })
    await mkdir(path.join(dir, 'node_modules/.bin'), { recursive: true })
    writeFileSync(
      path.join(dir, '.saasfoundry.json'),
      JSON.stringify({
        workflow: {
          tool,
          projectUrl: 'https://github.com/orgs/Fake/projects/42',
          workingBranch: 'develop',
          prTargetBranch: 'develop',
          releaseBranch: 'master',
          branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' }
        }
      })
    )

    const toolScript = path.join(toolDir, `${tool}-cli.sh`)
    writeFileSync(
      toolScript,
      `#!/bin/bash
${stubDeclares(contract)}echo "$*" >> '${data}/tool.log'
case "$1" in
  get-issue-type) printf '%s' '{"name":"sf-story"}' ;;
esac
`
    )
    chmodSync(toolScript, 0o755)
    // The pull request commands are the code-host script's (#1513): a stub that logs next to the adapter's calls and answers what the adapter used to
    const { cli } = installWorkflowWithPrStub(dir, { logPath: `${data}/tool.log`, body: `printf 'ran %s\\n' "$*"` })
    // A project whose tickets are not on GitHub keeps its code there: the pull request commands read the host of origin
    if (tool !== 'github-projects') setOrigin(dir)

    // gh: the open pull requests from prs.json, or a failure when gh-fail is there
    const ghScript = path.join(binDir, 'gh')
    writeFileSync(
      ghScript,
      `#!/bin/bash
echo "$*" >> '${data}/gh.log'
if [ "$1 $2" = "pr list" ]; then
  [ -f '${data}/gh-fail' ] && { echo "HTTP 502" >&2; exit 1; }
  cat '${data}/prs.json' 2>/dev/null || printf '[]'
  exit 0
fi
exit 1
`
    )
    chmodSync(ghScript, 0o755)
    symlinkSync(toolPath('jq'), path.join(binDir, 'jq'))

    // the CLI of the project: its stdout is the verdict a person reads; its exit code is the gate's (file gate-exit-<head>, else gate-exit)
    const sfScript = path.join(dir, 'node_modules/.bin/saasfoundryai')
    writeFileSync(
      sfScript,
      `#!/bin/sh
echo "$*" >> '${data}/sf.log'
echo "Milestone gate ($4 $5)"
code=0
[ -f '${data}/gate-exit' ] && code=$(cat '${data}/gate-exit')
[ -f "${data}/gate-exit-$5" ] && code=$(cat "${data}/gate-exit-$5")
exit "$code"
`
    )
    chmodSync(sfScript, 0o755)

    const read = (file: string): string[] => {
      try {
        return readFileSync(path.join(data, file), 'utf8').split('\n').filter(Boolean)
      } catch {
        return []
      }
    }
    // no saasfoundryai on this PATH, whatever this machine has installed globally
    const env: NodeJS.ProcessEnv = { PATH: `${binDir}:${hermeticPath('/usr/bin:/bin')}`, HOME: base, NO_COLOR: '1' }

    return {
      prs: (...list: PullRequest[]) => writeFileSync(path.join(data, 'prs.json'), JSON.stringify(list)),
      rawPrs: (text: string) => writeFileSync(path.join(data, 'prs.json'), text),
      ghFails: () => writeFileSync(path.join(data, 'gh-fail'), ''),
      gate: (code: number, head?: string) => writeFileSync(path.join(data, head ? `gate-exit-${head}` : 'gate-exit'), String(code)),
      withoutCli: () => rm(sfScript),
      /** The project is a git checkout on `branch` (nothing committed: the branch is all the script reads). */
      onBranch: async (branch: string) => {
        await execFileP('git', ['init', '-q'], { cwd: dir })
        await execFileP('git', ['symbolic-ref', 'HEAD', `refs/heads/${branch}`], { cwd: dir })
      },
      run: async (args: string[]) => {
        try {
          const { stdout, stderr } = await execFileP(BASH, [cli, ...args], { cwd: dir, env })
          return { stdout, stderr, code: 0 }
        } catch (error) {
          const failure = error as { stdout?: string; stderr?: string; code?: number }
          return { stdout: failure.stdout ?? '', stderr: failure.stderr ?? '', code: typeof failure.code === 'number' ? failure.code : 1 }
        }
      },
      toolCalls: () => read('tool.log').filter((call) => !call.startsWith('get-issue-type')),
      ghCalls: () => read('gh.log'),
      sfCalls: () => read('sf.log')
    }
  }

  describe('AC-3: a release pull request is marked ready only when the gate passes', () => {
    it('asks the gate for the head and the release ticket, then lets the adapter mark the pull request ready', async () => {
      const p = await project()
      p.prs(release(7, 'rc-1.6.0'))

      const run = await p.run(['ready-pr', '1436'])

      expect(run.code).toBe(0)
      expect(p.sfCalls()).toEqual(['workflow line gate release rc-1.6.0 --ticket 1436'])
      expect(p.toolCalls()).toEqual(['ready-pr 1436'])
      // the verdict is for the person at the terminal: stdout stays what the adapter printed
      expect(run.stdout).toBe('ran ready-pr 1436\n')
      expect(run.stderr).toContain('Milestone gate (release rc-1.6.0)')
      expect(p.ghCalls()).toEqual(['pr list --state open --base master --limit 1000 --json number,headRefName,body,isCrossRepository'])
    })

    it('refuses with exit 2, and never reaches the adapter, when the gate refuses', async () => {
      const p = await project()
      p.prs(release(7, 'rc-1.6.0'))
      p.gate(2)

      const run = await p.run(['ready-pr', '1436'])

      expect(run.code).toBe(2)
      expect(run.stderr).toContain('Milestone gate (release rc-1.6.0)')
      expect(run.stderr).toContain('Pull request #7 (rc-1.6.0) is not marked ready: the milestone gate refused it')
      expect(p.toolCalls()).toEqual([])
    })

    it('refuses with exit 2 when the gate could not tell: not knowing refuses', async () => {
      const p = await project()
      p.prs(release(7, 'rc-1.6.0'))
      p.gate(1)

      const run = await p.run(['ready-pr', '1436'])

      expect(run.code).toBe(2)
      expect(run.stderr).toContain('Pull request #7 (rc-1.6.0) is not marked ready: the milestone gate could not tell (exit 1')
      expect(p.toolCalls()).toEqual([])
    })

    it('refuses on any exit code that is not 0, a crash included', async () => {
      const p = await project()
      p.prs(release(7, 'rc-1.6.0'))
      p.gate(137)

      const run = await p.run(['ready-pr', '1436'])

      expect(run.code).toBe(2)
      expect(run.stderr).toContain('could not tell (exit 137')
      expect(p.toolCalls()).toEqual([])
    })

    it('refuses when the open pull requests cannot be read: it cannot tell whether this is a release pull request', async () => {
      const p = await project()
      p.ghFails()

      const run = await p.run(['ready-pr', '1436'])

      expect(run.code).toBe(2)
      expect(run.stderr).toContain('Cannot tell whether #1436 has a release pull request')
      expect(run.stderr).toContain('into master could not be read')
      expect(p.sfCalls()).toEqual([])
      expect(p.toolCalls()).toEqual([])
    })

    it.each([
      ['empty, as no list', ''],
      ['not JSON', 'HTTP 502 Bad Gateway'],
      ['not a list', '{"message":"rate limited"}'],
      ['a list of the wrong shape', '[{"number":"7","headRefName":"rc-1.6.0","body":"Closes #1436","isCrossRepository":false},3]']
    ])('refuses when the answer of gh is %s', async (_name, text) => {
      const p = await project()
      p.rawPrs(text)

      const run = await p.run(['ready-pr', '1436'])

      expect(run.code).toBe(2)
      expect(run.stderr).toContain('Cannot tell whether #1436 has a release pull request')
      expect(p.toolCalls()).toEqual([])
    })

    it('reads the `Closes` line without caring for its case or its line endings', async () => {
      const p = await project()
      p.prs(release(7, 'rc-1.6.0', '1436', { body: 'Release 1.6.0\r\n\r\ncloses #1436\r\n' }))

      await p.run(['ready-pr', '1436'])

      expect(p.sfCalls()).toEqual(['workflow line gate release rc-1.6.0 --ticket 1436'])
    })
  })

  describe('a pull request that is not the release pull request of the ticket is marked ready as before', () => {
    it.each([
      ['no open pull request', []],
      ['a delivery pull request of the ticket', [release(7, 'feature/1436-the-gate')]],
      ['a release pull request of another ticket', [release(7, 'rc-1.6.0', '1500')]],
      ['a release pull request that names the ticket twice', [release(7, 'rc-1.6.0', '1436', { body: 'Closes #1436\nCloses #1500' })]],
      ['a release pull request that only mentions the ticket', [release(7, 'rc-1.6.0', '1436', { body: 'Part of #1436, the release of 1.6.0' })]],
      ['a release pull request that resolves the ticket, which is not a closing line of a release', [release(7, 'rc-1.6.0', '1436', { body: 'Resolves #1436' })]],
      ['a pull request of a fork', [release(7, 'rc-1.6.0', '1436', { isCrossRepository: true })]],
      ['a head that is not a release branch, whatever its body says', [release(7, 'hotfix-1.6.0')]]
    ])('%s', async (_name, list) => {
      const p = await project()
      p.prs(...list)
      p.gate(2)

      const run = await p.run(['ready-pr', '1436'])

      expect(run.code).toBe(0)
      expect(p.sfCalls()).toEqual([])
      expect(p.toolCalls()).toEqual(['ready-pr 1436'])
    })

    it('asks nothing of GitHub, even when it fails, for a head that is named and is no release branch', async () => {
      const p = await project()
      p.ghFails()
      p.gate(2)

      const run = await p.run(['ready-pr', '1436', '--head', 'feature/1436-the-gate'])

      expect(run.code).toBe(0)
      expect(p.ghCalls()).toEqual([])
      expect(p.sfCalls()).toEqual([])
      expect(p.toolCalls()).toEqual(['ready-pr 1436 --head feature/1436-the-gate'])
    })

    it('asks nothing of GitHub for a checkout that is on the delivery branch of the ticket', async () => {
      const p = await project()
      await p.onBranch('feature/1436-the-gate')
      p.ghFails()
      p.gate(2)

      const run = await p.run(['ready-pr', '1436'])

      expect(run.code).toBe(0)
      expect(p.ghCalls()).toEqual([])
      expect(p.toolCalls()).toEqual(['ready-pr 1436'])
    })

    it.each([
      ['the working branch (the primary checkout, where the session marks a pull request ready)', 'develop'],
      ['the delivery branch of another ticket', 'feature/1500-another']
    ])('still asks GitHub for a checkout that is on %s', async (_name, branch) => {
      const p = await project()
      await p.onBranch(branch)
      p.prs(release(7, 'rc-1.6.0'))
      p.gate(2)

      const run = await p.run(['ready-pr', '1436'])

      expect(run.code).toBe(2)
      expect(p.sfCalls()).toEqual(['workflow line gate release rc-1.6.0 --ticket 1436'])
    })

    it('still asks GitHub when --pr names the pull request, whatever the checkout is on', async () => {
      const p = await project()
      await p.onBranch('feature/1436-the-gate')
      p.prs(release(7, 'rc-1.6.0'))
      p.gate(2)

      const run = await p.run(['ready-pr', '1436', '--pr', '7'])

      expect(run.code).toBe(2)
      expect(p.sfCalls()).toEqual(['workflow line gate release rc-1.6.0 --ticket 1436'])
    })

    it('lists the pull requests into the release branch of the project, not a fixed one', async () => {
      const p = await project()

      await p.run(['ready-pr', '1436'])

      expect(p.ghCalls()[0]).toContain('--base master')
    })
  })

  describe('--pr and --head choose the pull request, as they do for the adapter', () => {
    it('--pr gates the pull request it names and no other', async () => {
      const p = await project()
      p.prs(release(7, 'rc-1.6.0'), release(8, 'rc-1.7.0'))

      const run = await p.run(['ready-pr', '1436', '--pr', '8'])

      expect(run.code).toBe(0)
      expect(p.sfCalls()).toEqual(['workflow line gate release rc-1.7.0 --ticket 1436'])
      expect(p.toolCalls()).toEqual(['ready-pr 1436 --pr 8'])
    })

    it('--head gates the branch it names and no other', async () => {
      const p = await project()
      p.prs(release(7, 'rc-1.6.0'), release(8, 'rc-1.7.0'))

      await p.run(['ready-pr', '1436', '--head', 'rc-1.6.0'])

      expect(p.sfCalls()).toEqual(['workflow line gate release rc-1.6.0 --ticket 1436'])
    })

    it('--pr on a pull request that is not a release one asks nothing', async () => {
      const p = await project()
      p.prs(release(7, 'rc-1.6.0'))
      p.gate(2)

      const run = await p.run(['ready-pr', '1436', '--pr', '9'])

      expect(run.code).toBe(0)
      expect(p.sfCalls()).toEqual([])
    })

    it('without either, gates every release pull request of the ticket, and refuses if one is refused', async () => {
      const p = await project()
      p.prs(release(7, 'rc-1.6.0'), release(8, 'rc-1.7.0'))
      p.gate(2, 'rc-1.7.0')

      const run = await p.run(['ready-pr', '1436'])

      expect(run.code).toBe(2)
      expect(p.sfCalls()).toEqual(['workflow line gate release rc-1.6.0 --ticket 1436', 'workflow line gate release rc-1.7.0 --ticket 1436'])
      expect(run.stderr).toContain('Pull request #8 (rc-1.7.0) is not marked ready')
      expect(run.stderr).not.toContain('Pull request #7 (rc-1.6.0) is not marked ready')
      expect(p.toolCalls()).toEqual([])
    })
  })

  describe('AC-4: a project that has no milestone to wait for marks a release ready as before', () => {
    it('does not ask a tool that has no milestones, nor GitHub', async () => {
      // an adapter that declares the pull request commands and no milestone
      const p = await project('jira', declaredContract({ keep: ['pull-request'] }))
      p.prs(release(7, 'rc-1.6.0'))
      p.gate(2)

      const run = await p.run(['ready-pr', '1436'])

      expect(run.code).toBe(0)
      expect(p.sfCalls()).toEqual([])
      expect(p.ghCalls()).toEqual([])
      expect(p.toolCalls()).toEqual(['ready-pr 1436'])
    })

    it('warns, and carries on, when the project has no SaaSFoundryAI CLI to ask', async () => {
      const p = await project()
      p.prs(release(7, 'rc-1.6.0'))
      await p.withoutCli()

      const run = await p.run(['ready-pr', '1436'])

      expect(run.code).toBe(0)
      expect(run.stderr).toContain('The milestone gate was not run: no SaaSFoundryAI CLI was found')
      expect(run.stderr).toContain('sf workflow line gate release rc-1.6.0 --ticket 1436')
      expect(p.toolCalls()).toEqual(['ready-pr 1436'])
    })

    it('says nothing of a missing CLI for a ticket that has no release pull request', async () => {
      const p = await project()
      p.prs(release(7, 'feature/1436-the-gate'))
      await p.withoutCli()

      const run = await p.run(['ready-pr', '1436'])

      expect(run.code).toBe(0)
      expect(run.stderr).not.toContain('milestone gate')
    })
  })

  describe('only ready-pr is gated', () => {
    it.each([
      ['create-pr', ['create-pr', '1436', '--draft']],
      ['draft-pr', ['draft-pr', '1436']],
      ['local-ci-gate', ['local-ci-gate', '1436']]
    ])('%s of a release ticket asks nothing of the gate', async (command, args) => {
      const p = await project()
      p.prs(release(7, 'rc-1.6.0'))
      p.gate(2)

      const run = await p.run(args)

      expect(run.code).toBe(0)
      expect(p.sfCalls()).toEqual([])
      expect(p.ghCalls().filter((call) => call.startsWith('pr list'))).toEqual([])
      expect(p.toolCalls().some((call) => call.startsWith(command))).toBe(true)
    })

    it('does not look at a ticket number that is not one: the adapter reports it', async () => {
      const p = await project()
      p.gate(2)

      const run = await p.run(['ready-pr', 'abc'])

      expect(p.sfCalls()).toEqual([])
      expect(p.ghCalls()).toEqual([])
      expect(run.stdout).toContain('ran ready-pr abc')
    })
  })
})
