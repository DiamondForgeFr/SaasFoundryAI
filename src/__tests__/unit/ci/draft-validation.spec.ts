import { execFileSync, spawnSync } from '../../helpers/bounded-child'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { load } from 'js-yaml'

const ROOT = resolve(__dirname, '../../../..')
const FILES = ['.github/workflows/test.yml', 'scaffolds/shared/validation/test.workflow.yml']
interface Workflow {
  on: { pull_request: { types: string[]; branches: string[] }; push?: { branches: string[]; tags?: string[] }; schedule?: unknown; workflow_dispatch?: unknown }
  concurrency: { group: string; 'cancel-in-progress': boolean }
  jobs: Record<string, { if?: string; needs?: string | string[] }>
}

describe.each(FILES)('%s draft validation policy', (file) => {
  const workflow = load(
    readFileSync(join(ROOT, file), 'utf8')
      .replaceAll('{{CI_PR_BRANCHES_JSON}}', JSON.stringify(['develop', 'master']))
      .replaceAll('{{CI_PUSH_BRANCHES_JSON}}', JSON.stringify(['master', 'develop', 'rc-*']))
      .replaceAll('{{VALIDATION_MAIN_BRANCH_JSON}}', JSON.stringify('master'))
      .replaceAll('{{VALIDATION_PROFILE}}', 'monorepo')
  ) as Workflow
  it('handles draft creation, feedback pushes, reopening, promotion and returning to draft', () => {
    expect(workflow.on.pull_request.types).toEqual(expect.arrayContaining(['opened', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft']))
    expect(workflow.on.pull_request.branches).toEqual(expect.arrayContaining(['develop', 'master']))
    const expectedGroup = '${{ github.workflow }}-${{ github.event_name }}-${{ github.event.pull_request.number || github.event.merge_group.head_ref || github.ref || github.run_id }}'
    expect(workflow.concurrency).toEqual({ group: expectedGroup, 'cancel-in-progress': true })
  })
  it('skips every job on a draft PR, including dependency installation and Docker matrix resolution', () => {
    expect(Object.keys(workflow.jobs).length).toBeGreaterThan(0)
    expect(workflow.jobs.classify.if).toBeUndefined()
    expect(workflow.jobs.required_gate.if).toBe('always()')
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (name === 'classify' || name === 'required_gate' || name === 'validation_result') continue
      expect(job.if).toContain('needs.classify.outputs.')
    }
  })
  it('runs validation for ready PRs while preserving Docker target branch selection', () => {
    expect(workflow.jobs.classify).toBeDefined()
    expect(workflow.jobs.required_gate.needs).toBeUndefined()
    expect(workflow.jobs.validation_result.if).toBe('always()')
    expect(workflow.jobs.validation_result.needs).toEqual(expect.arrayContaining(['classify']))
  })
  it('keeps ordinary pushes selective and routes release, schedule and manual surfaces through classification', () => {
    expect(workflow.on.push?.branches).toEqual(expect.arrayContaining(['master', 'develop', 'rc-*']))
    expect(workflow.on.push?.tags).toEqual(['v*', 'rc-*'])
    expect(workflow.on.schedule).toBeDefined()
    expect(workflow.on.workflow_dispatch).toBeNull()
  })
})

describe('pre-push validation policy', () => {
  let dir: string
  let bin: string
  let calls: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sf-push-policy-'))
    bin = join(dir, 'bin')
    calls = join(dir, 'npm-calls')
    mkdirSync(bin)
    writeFileSync(join(bin, 'git'), '#!/bin/sh\ncase "$1" in symbolic-ref) echo "$SF_TEST_BRANCH";; log) exit 0;; ls-remote) exit "${SF_TEST_TAG_EXIT:-2}";; esac\n')
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$SF_TEST_CALLS"\nexit "${SF_TEST_NPM_EXIT:-0}"\n')
    chmodSync(join(bin, 'git'), 0o755)
    chmodSync(join(bin, 'npm'), 0o755)
    writeFileSync(calls, '')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  function env(branch: string, exit = '0'): NodeJS.ProcessEnv {
    return { ...process.env, PATH: `${bin}:${process.env.PATH}`, SF_TEST_BRANCH: branch, SF_TEST_CALLS: calls, SF_TEST_NPM_EXIT: exit, SF_TEST_TAG_EXIT: '2' }
  }
  it('allows feedback pushes without invoking Docker and points to the mandatory AI-testing validation', () => {
    const out = execFileSync('bash', [join(ROOT, '.husky/pre-push'), 'origin', 'unused'], { cwd: dir, env: env('feature/654-draft'), encoding: 'utf8' })
    expect(readFileSync(calls, 'utf8')).toBe('')
    expect(out).toContain('Before Human testing, run npm run test:pre-push during AI testing')
  })
  it('validates an already-committed RC version without mutating it or creating a tag', () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.2.3' }))
    const out = execFileSync('bash', [join(ROOT, '.husky/pre-push'), 'origin', 'unused'], { cwd: dir, env: env('rc-1.2.3'), encoding: 'utf8' })
    expect(readFileSync(calls, 'utf8')).toBe('')
    expect(out).toContain('RC version is committed')
    expect(out).toContain('tag only after this RC is merged')
  })

  it('rejects an RC push when the branch and committed package versions differ', () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.2.2' }))
    const result = spawnSync('bash', [join(ROOT, '.husky/pre-push'), 'origin', 'unused'], { cwd: dir, env: env('rc-1.2.3'), encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('Release version mismatch')
    expect(readFileSync(calls, 'utf8')).toBe('')
  })

  it('rejects an RC push when the release tag already exists', () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.2.3' }))
    const releaseEnv = { ...env('rc-1.2.3'), SF_TEST_TAG_EXIT: '0' }
    const result = spawnSync('bash', [join(ROOT, '.husky/pre-push'), 'origin', 'unused'], { cwd: dir, env: releaseEnv, encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('Tag v1.2.3 already exists')
  })

  // #1401 — rc-X.Y.Z holds the public X.Y.Z or a release candidate X.Y.Z-N of it, and nothing else
  describe('a release candidate on its RC branch', () => {
    const push = (branch: string, version: string, tagExit = '2') => {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }))
      return spawnSync('bash', [join(ROOT, '.husky/pre-push'), 'origin', 'unused'], { cwd: dir, env: { ...env(branch), SF_TEST_TAG_EXIT: tagExit }, encoding: 'utf8' })
    }

    it.each(['1.2.3-1', '1.2.3-2', '1.2.3-10'])('accepts %s, and says its tag publishes under next from this branch', (version) => {
      const result = push('rc-1.2.3', version)
      expect(result.status).toBe(0)
      expect(result.stdout).toContain(`Release candidate ${version} is committed and v${version} is still available.`)
      expect(result.stdout).toContain(`Tag this head v${version} on this branch to publish it to npm under next`)
      expect(result.stdout).not.toContain('Create the tag only after this RC is merged')
      expect(readFileSync(calls, 'utf8')).toBe('')
    })

    it('keeps saying that the public version is tagged after the merge', () => {
      const result = push('rc-1.2.3', '1.2.3')
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('RC version is committed and v1.2.3 is still available.')
      expect(result.stdout).toContain('Create the tag only after this RC is merged')
      expect(result.stdout).not.toContain('under next')
    })

    it.each(['1.2.3-0', '1.2.3-01', '1.2.3-x', '1.2.3-beta.1', '1.2.3-1.2', '1.2.3-1-2', '1.2.3-', '1.2.3+build', '1.2.4-1', '1.2.2-1', '1.2.30', '1.2.30-1', '1.2.3.4', '1.2'])(
      'refuses %s, which is neither 1.2.3 nor a release candidate of it',
      (version) => {
        const result = push('rc-1.2.3', version)
        expect(result.status).toBe(1)
        expect(result.stdout).toContain(`Release version mismatch: rc-1.2.3 expects 1.2.3 or a release candidate 1.2.3-N (N from 1), package.json contains ${version}.`)
        expect(result.stdout).toContain('npm version 1.2.3-1 --no-git-tag-version')
      }
    )

    it('refuses a candidate whose tag already exists, and asks for the next number', () => {
      const result = push('rc-1.2.3', '1.2.3-2', '0')
      expect(result.status).toBe(1)
      expect(result.stdout).toContain('Tag v1.2.3-2 already exists')
      expect(result.stdout).toContain('N above 2')
    })

    it('gives a branch that carries a prerelease of its own no candidate: only the exact version', () => {
      expect(push('rc-1.2.3-beta.1', '1.2.3-beta.1').status).toBe(0)
      const result = push('rc-1.2.3-beta.1', '1.2.3-beta.1-1')
      expect(result.status).toBe(1)
      expect(result.stdout).toContain('Release version mismatch: rc-1.2.3-beta.1 expects 1.2.3-beta.1, package.json contains 1.2.3-beta.1-1.')
    })
  })
})
