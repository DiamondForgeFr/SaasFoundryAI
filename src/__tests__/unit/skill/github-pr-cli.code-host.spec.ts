import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { execFileSync } from '../../helpers/bounded-child'
import { installWorkflowWithPrStub } from '../../helpers/pr-script-stub'

/**
 * #1513 — the code host. `workflow-cli.sh` asks "is the code on GitHub?" and both scripts point gh at a repository read from `origin`:
 * one block, the same in both, answers the question and reads the repository, from the one URL git uses (`git remote get-url origin`).
 * A rewrite (`url.<base>.insteadOf`) is applied by git, so the URL that was configured before it decides nothing, and gh is never
 * sent to a host the question did not look at. The one exception is a URL that git uses and that names no host (a rewrite to a local
 * mirror, a path): it cannot point gh anywhere, so the repository is the one the configured URL names, its host checked the same way.
 */
const ROOT = path.resolve(__dirname, '../../../..')
const WORKFLOW_CLI = path.join(ROOT, '.claude/skills/sf-workflow/workflow-cli.sh')
const PR_CLI = path.join(ROOT, '.claude/skills/sf-workflow/github-pr-cli.sh')
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

const BLOCK_START = '# >>> the code host'
const BLOCK_END = '# <<< the code host'

/** The block of a script between two markers, markers included. */
function markedBlock(script: string, from: string, to: string): string {
  const text = readFileSync(script, 'utf8')
  const start = text.indexOf(from)
  const end = text.indexOf(to)
  expect({ script: path.basename(script), found: start >= 0 && end > start }).toEqual({ script: path.basename(script), found: true })
  return text.slice(start, end + to.length)
}

const codeHostBlock = (script: string): string => markedBlock(script, BLOCK_START, BLOCK_END)

describe('the ticket key block (#1575)', () => {
  it('is the same in workflow-cli.sh and github-pr-cli.sh, so that neither runs without the grammar', () => {
    const [from, to] = ['# >>> the ticket key', '# <<< the ticket key']
    const block = markedBlock(WORKFLOW_CLI, from, to)

    expect(block).toContain('load_ticket_key()')
    expect(markedBlock(PR_CLI, from, to)).toBe(block)
  })
})

const git = (dir: string, ...args: string[]): void => {
  execFileSync('git', args, { cwd: dir, env: GIT_ENV, stdio: 'ignore' })
}

describe('the code host block (#1513)', () => {
  it('is the same in workflow-cli.sh and github-pr-cli.sh, so that the two cannot read an origin differently', () => {
    const block = codeHostBlock(WORKFLOW_CLI)

    expect(block).toContain('sf_remote_parts()')
    expect(block).toContain('code_host_is_github()')
    expect(block).toContain('refuse_not_github()')
    expect(codeHostBlock(PR_CLI)).toBe(block)
  })

  // [origin URL, workflow.tool, GH_HOST, is it GitHub, the host / owner / name read from it]
  const URLS: Array<[string, string, string, boolean, string | null]> = [
    ['git@github.com:team/app.git', 'none', '', true, 'github.com team app'],
    ['https://github.com/team/app.git', 'none', '', true, 'github.com team app'],
    ['https://github.com/team/app', 'none', '', true, 'github.com team app'],
    ['https://github.com/team/app/', 'none', '', true, 'github.com team app'],
    ['https://user@github.com/team/app.git', 'none', '', true, 'github.com team app'],
    ['git://github.com/team/app.git', 'none', '', true, 'github.com team app'],
    // a port, and a host in capitals: the two the old expression did not read
    ['ssh://git@github.com:22/team/app.git', 'none', '', true, 'github.com team app'],
    ['https://GitHub.com/team/app.git', 'none', '', true, 'github.com team app'],
    // look-alikes
    ['https://github.com.evil.example/team/app.git', 'none', '', false, 'github.com.evil.example team app'],
    ['git@github.com.evil.example:team/app.git', 'none', '', false, 'github.com.evil.example team app'],
    ['https://github.com@evil.example/team/app.git', 'none', '', false, 'evil.example team app'],
    ['https://evil.example/github.com/app.git', 'none', '', false, 'evil.example github.com app'],
    ['https://evil.example/github.com/team/app.git', 'none', '', false, null],
    // other hosts, a Server named by GH_HOST, and the tool whose tickets are on GitHub
    ['https://gitlab.example.test/team/app.git', 'none', '', false, 'gitlab.example.test team app'],
    ['git@ghe.example.test:team/app.git', 'none', '', false, 'ghe.example.test team app'],
    ['git@ghe.example.test:team/app.git', 'none', 'ghe.example.test', true, 'ghe.example.test team app'],
    ['git@ghe.example.test:team/app.git', 'none', 'GHE.Example.Test', true, 'ghe.example.test team app'],
    ['https://gitlab.example.test/team/app.git', 'github-projects', '', true, 'gitlab.example.test team app'],
    // no host to read
    ['https://github.com/group/sub/app.git', 'none', '', false, null],
    ['/srv/repos/app.git', 'none', '', false, null],
    ['file:///srv/github.com/team/app.git', 'none', '', false, null],
    ['', 'none', '', false, null],
    ['', 'github-projects', '', true, null]
  ]

  describe.each([
    ['workflow-cli.sh', WORKFLOW_CLI],
    ['github-pr-cli.sh', PR_CLI]
  ])('as %s carries it', (_name, script) => {
    let dir: string
    beforeAll(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'sf-code-host-'))
      git(dir, 'init', '-q')
      writeFileSync(path.join(dir, 'block.sh'), codeHostBlock(script))
    })
    afterAll(async () => rm(dir, { recursive: true, force: true }))

    /** What the block says of the origin URL: whether it is GitHub, and the host, owner and name it reads. */
    const readOrigin = (url: string, tool: string, ghHost: string): { github: boolean; parts: string | null } => {
      git(dir, 'remote', 'remove', 'origin')
      if (url !== '') git(dir, 'remote', 'add', 'origin', url)
      const out = execFileSync(
        '/bin/bash',
        [
          '-c',
          'source "$1"; if code_host_is_github; then echo github=yes; else echo github=no; fi; if sf_remote_parts "$(sf_origin_url)"; then echo "parts=$SF_REMOTE_HOST $SF_REMOTE_OWNER $SF_REMOTE_NAME"; else echo parts=; fi',
          '_',
          path.join(dir, 'block.sh')
        ],
        { cwd: dir, env: { ...GIT_ENV, WORKFLOW_TOOL: tool, GH_HOST: ghHost }, encoding: 'utf8' }
      )
      const lines = out.trim().split('\n')
      return { github: lines[0] === 'github=yes', parts: lines[1] === 'parts=' ? null : lines[1].slice('parts='.length) }
    }

    beforeEach(() => {
      // `git remote remove` fails when there is no origin yet
      try {
        git(dir, 'remote', 'add', 'origin', 'https://placeholder.example.test/x/y.git')
      } catch {
        /* already there */
      }
    })

    it.each(URLS)('reads %s (tool %s, GH_HOST %s) as GitHub=%s, parts %s', (url, tool, ghHost, github, parts) => {
      expect(readOrigin(url, tool, ghHost)).toEqual({ github, parts })
    })

    /** What the block says of `url` once git rewrites the prefix `instead` to `base` (`url.<base>.insteadOf`). */
    const rewritten = (instead: string, base: string, url: string): { github: boolean; parts: string | null } => {
      git(dir, 'config', `url.${base}.insteadOf`, instead)
      try {
        return readOrigin(url, 'none', '')
      } finally {
        git(dir, 'config', '--unset', `url.${base}.insteadOf`)
      }
    }

    it('takes the URL git uses: a GitHub URL that git rewrites to another host is no GitHub, and the repository is read from that host', () => {
      expect(rewritten('https://github.com/', 'https://mirror.example.test/', 'https://github.com/team/app.git')).toEqual({ github: false, parts: 'mirror.example.test team app' })
    })

    it('takes the URL git uses: an alias that git rewrites to a GitHub URL is GitHub', () => {
      expect(rewritten('work:', 'git@github.com:', 'work:team/app')).toEqual({ github: true, parts: 'github.com team app' })
    })

    it('reads the configured URL when the one git uses names no host (a rewrite to a local mirror): its host is checked, and the repository is the one it names', () => {
      expect(rewritten('https://github.com/', '/srv/mirrors/', 'https://github.com/team/app.git')).toEqual({ github: true, parts: 'github.com team app' })
      expect(rewritten('https://gitlab.example.test/', '/srv/mirrors/', 'https://gitlab.example.test/team/app.git')).toEqual({ github: false, parts: 'gitlab.example.test team app' })
    })
  })
})

/** The repository gh is pointed at by each script, from the one origin URL the question reads. */
describe('the repository gh is pointed at (#1513)', () => {
  let dir: string
  let log: string
  let env: NodeJS.ProcessEnv

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'sf-code-host-gh-'))
    log = path.join(dir, 'calls.log')
    await mkdir(path.join(dir, 'bin'))
    // gh answers nothing and fails: what the script does with it does not matter, only what gh was given
    writeFileSync(path.join(dir, 'bin/gh'), `#!/bin/bash\nprintf 'gh GH_REPO=%s %s\\n' "\${GH_REPO:-unset}" "$*" >> '${log}'\nexit 1\n`)
    chmodSync(path.join(dir, 'bin/gh'), 0o755)
    git(dir, 'init', '-q', '-b', 'feature/42-work')
    git(dir, '-c', 'user.email=spec@example.test', '-c', 'user.name=spec', 'commit', '--allow-empty', '-qm', 'init')
    env = { ...GIT_ENV, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}` }
    delete env.GH_REPO
    delete env.GH_HOST
  })

  afterEach(async () => rm(dir, { recursive: true, force: true }))

  const manifest = (tool: string): void => {
    writeFileSync(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { tool, workingBranch: 'develop' } }))
  }
  const calls = (): string[] => {
    try {
      return readFileSync(log, 'utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }
  const run = (script: string, args: string[], extra: NodeJS.ProcessEnv = {}): { code: number; stderr: string } => {
    try {
      execFileSync('/bin/bash', [script, ...args], { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      return { code: 0, stderr: '' }
    } catch (err) {
      const e = err as { status?: number; stderr?: string }
      return { code: e.status ?? 1, stderr: String(e.stderr ?? '') }
    }
  }

  describe('the pull request script, called on its own', () => {
    it.each([
      ['create-pr', ['create-pr', '42', '--draft']],
      ['ready-pr', ['ready-pr', '42']],
      ['draft-pr', ['draft-pr', '42']],
      ['local-ci-gate', ['local-ci-gate', '42']]
    ])('refuses %s, with exit 2 and no call to gh, when origin names a host that is not GitHub', (_command, args) => {
      manifest('none')
      git(dir, 'remote', 'add', 'origin', 'https://token@gitlab.example.test/team/secret-project.git')

      const res = run(PR_CLI, args)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain('needs the code on GitHub')
      expect(res.stderr).toContain('it is on gitlab.example.test')
      expect(res.stderr).toContain('Nothing was sent to GitHub')
      expect(res.stderr).not.toContain('token')
      expect(res.stderr).not.toContain('secret-project')
      expect(calls()).toEqual([])
    })

    it('says the same words as workflow-cli.sh', () => {
      manifest('none')
      git(dir, 'remote', 'add', 'origin', 'git@gitlab.example.test:team/app.git')
      const pr = run(PR_CLI, ['draft-pr', '42'])
      const { cli } = installWorkflowWithPrStub(dir, { logPath: path.join(dir, 'pr-stub.log') })
      const wf = run(cli, ['draft-pr', '42'])

      expect(wf.code).toBe(2)
      expect(pr.stderr).toBe(wf.stderr)
    })

    it('does not refuse a GitHub origin, the Server a GH_HOST names, or a project whose tickets are GitHub issues', () => {
      for (const [tool, url, extra] of [
        ['none', 'ssh://git@github.com:22/team/app.git', {}],
        ['none', 'git@ghe.example.test:team/app.git', { GH_HOST: 'ghe.example.test' }],
        ['github-projects', 'https://gitlab.example.test/team/app.git', {}]
      ] as Array<[string, string, NodeJS.ProcessEnv]>) {
        manifest(tool)
        try {
          git(dir, 'remote', 'remove', 'origin')
        } catch {
          /* no origin yet */
        }
        git(dir, 'remote', 'add', 'origin', url)

        const res = run(PR_CLI, ['draft-pr', '42'], extra)

        expect({ tool, url, refused: res.stderr.includes('needs the code on GitHub') }).toEqual({ tool, url, refused: false })
      }
    })

    it('leaves an origin that names no host to gh, as before: no GH_REPO, no refusal', () => {
      manifest('none')
      git(dir, 'remote', 'add', 'origin', path.join(dir, 'elsewhere.git'))

      const res = run(PR_CLI, ['draft-pr', '42'])

      expect(res.stderr).not.toContain('needs the code on GitHub')
      expect(calls().length).toBeGreaterThan(0)
      expect(calls().every((line) => line.startsWith('gh GH_REPO=unset '))).toBe(true)
    })

    it('answers help whatever the origin is', () => {
      manifest('none')
      git(dir, 'remote', 'add', 'origin', 'https://gitlab.example.test/team/app.git')

      expect(run(PR_CLI, ['help']).code).toBe(0)
    })
  })

  describe.each([
    ['ssh://git@github.com:22/team/app.git', 'team/app'],
    ['https://GitHub.com/team/app.git', 'team/app'],
    ['git@github.com:team/app', 'team/app'],
    ['https://token@github.com/team/app/', 'team/app']
  ])('with origin %s', (url, repo) => {
    it(`points gh at ${repo}, through the pull request script`, () => {
      manifest('none')
      git(dir, 'remote', 'add', 'origin', url)

      run(PR_CLI, ['draft-pr', '42'])

      expect(calls().length).toBeGreaterThan(0)
      expect(calls().every((line) => line.startsWith(`gh GH_REPO=${repo} `))).toBe(true)
    })

    it(`hands ${repo} to the script it routes to, from workflow-cli.sh`, () => {
      manifest('none')
      git(dir, 'remote', 'add', 'origin', url)
      const { cli } = installWorkflowWithPrStub(dir, { logPath: path.join(dir, 'pr-stub.log'), body: `printf 'GH_REPO=%s\\n' "\${GH_REPO:-unset}" >> '${log}'` })

      run(cli, ['draft-pr', '42'])

      expect(calls()).toEqual([`GH_REPO=${repo}`])
    })
  })

  it('points gh at the host of a Server that GH_HOST names, with the host in the repository', () => {
    manifest('none')
    git(dir, 'remote', 'add', 'origin', 'git@ghe.example.test:team/app.git')

    run(PR_CLI, ['draft-pr', '42'], { GH_HOST: 'ghe.example.test' })

    expect(calls().length).toBeGreaterThan(0)
    expect(calls().every((line) => line.startsWith('gh GH_REPO=ghe.example.test/team/app '))).toBe(true)
  })

  it('never points gh at the host a rewrite took the URL away from: the question and the repository read the URL git uses', () => {
    manifest('none')
    git(dir, 'remote', 'add', 'origin', 'https://github.com/team/app.git')
    git(dir, 'config', 'url.https://mirror.example.test/.insteadOf', 'https://github.com/')

    const res = run(PR_CLI, ['draft-pr', '42'])

    expect(res.code).toBe(2)
    expect(res.stderr).toContain('it is on mirror.example.test')
    expect(calls()).toEqual([])
  })

  describe('with a GitHub URL that git rewrites to a local mirror (the URL git uses names no host)', () => {
    beforeEach(() => {
      manifest('none')
      git(dir, 'remote', 'add', 'origin', 'https://github.com/team/app.git')
      git(dir, 'config', `url.${path.join(dir, 'mirror')}/.insteadOf`, 'https://github.com/')
    })

    it('points gh at the repository the configured URL names, on the host that was checked: github.com', () => {
      run(PR_CLI, ['draft-pr', '42'])

      expect(calls().length).toBeGreaterThan(0)
      expect(calls().every((line) => line.startsWith('gh GH_REPO=team/app '))).toBe(true)
    })

    it('hands that repository to the script workflow-cli.sh routes to', () => {
      const { cli } = installWorkflowWithPrStub(dir, { logPath: path.join(dir, 'pr-stub.log'), body: `printf 'GH_REPO=%s\\n' "\${GH_REPO:-unset}" >> '${log}'` })

      const res = run(cli, ['draft-pr', '42'])

      expect(res.code).toBe(0)
      expect(calls()).toEqual(['GH_REPO=team/app'])
    })
  })
})
