import { execFile } from 'node:child_process'
import { execFileSync } from '../../helpers/bounded-child'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { installPlacementCli, placementCliEnv, writePlacement } from '../../helpers/placement-cli'

const exec = promisify(execFile)
const CLI = path.resolve(__dirname, '../../../../.claude/skills/sf-tool-github-projects/github-projects-cli.sh')
const AGENT_CONTEXT = 'AI testing / Local CI'
const NOT_STATED = 'this computer (not stated)'

// #1456 (FR-CIP-003, AC-4) — the gate reads the statuses of the head commit by name and state, wherever the job ran, so a status
// published from a run of the same commit on the overflow target (GitHub, or a lent machine) opens it like one published here. What
// it adds is where each ran: the description of a status that starts `ran on ` is shown as it is, any other is this computer.
// #1417 — the gate that follows the placement checks that statement against `ci.placement.prReady` and `ci.overflow`: a green status
// that says it ran where the placement does not allow is refused (the rule P block below; the whole table is in
// github-projects-cli.pr-ready-placement.spec.ts). The project of these specs declares the overflow `github`, so that the statuses
// they publish from a run on GitHub are where the placement lets them be. A real Git repository with a bare origin stands in for the
// project; only `gh` is a shim, and it answers the combined status of one SHA in the shape GitHub does, then applies the `--jq`
// expression the script sends, so that the projection of the script is the one under test.
describe('github-projects-cli local CI gate: where each status ran (#1456)', () => {
  let root: string
  let work: string
  let env: NodeJS.ProcessEnv
  let log: string

  interface Published {
    context: string
    state: string
    description?: string | null
  }

  const git = (...args: string[]) => execFileSync('git', args, { cwd: work, env, encoding: 'utf8' }).trim()
  const head = () => git('rev-parse', 'HEAD')
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '')
  const pr = () => ({
    number: 123,
    url: 'https://github.com/FakeOrg/FakeRepo/pull/123',
    title: '[#42] Sample ticket',
    headRefName: 'feature/42-work',
    headRefOid: head(),
    baseRefName: 'develop',
    isCrossRepository: false,
    body: 'Resolves #42',
    closingIssuesReferences: [{ number: 42, url: 'https://github.com/FakeOrg/FakeRepo/issues/42' }],
    isDraft: true
  })
  // the combined status of a commit, with the fields GitHub sends besides the three the script reads
  const combined = (...entries: Published[]) =>
    JSON.stringify({
      state: 'success',
      sha: 'x',
      total_count: entries.length,
      statuses: entries.map((entry) => ({ id: 1, url: 'https://api.github.com/x', target_url: null, created_at: '2026-12-16T10:00:00Z', ...entry }))
    })
  // `localCi` is the list the gate requires: null leaves it out, so that the agent's own status is the one required. `extra` replaces the
  // `ci` block, which declares the overflow `github` unless a test says otherwise.
  const manifest = async (extra: Record<string, unknown> = {}, localCi: unknown = { requiredStatuses: ['local-unit', 'local-lint'] }) => {
    const content = {
      workflow: {
        workingBranch: 'develop',
        prTargetBranch: 'develop',
        releaseBranch: 'master',
        branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' },
        ...(localCi === null ? {} : { localCi })
      },
      ci: { overflow: { to: 'github', when: 'loaded' } },
      ...extra
    }
    await writeFile(path.join(work, '.saasfoundry.json'), JSON.stringify(content))
    // the gate reads the placement through the CLI of the project, which answers with what the reader says of this manifest
    writePlacement(root, content)
  }
  const ok = (context: string, description?: string | null): Published => ({ context, state: 'success', ...(description === undefined ? {} : { description }) })

  async function run(args: string[], changes: NodeJS.ProcessEnv = {}) {
    try {
      const result = await exec('/bin/bash', [CLI, ...args], { cwd: work, env: { ...env, STATUS_SHA: head(), PRS: JSON.stringify([pr()]), ...changes } })
      return { code: 0, ...result }
    } catch (error) {
      return error as { code: number; stdout: string; stderr: string }
    }
  }
  const gate = (statuses: string, changes: NodeJS.ProcessEnv = {}) => run(['local-ci-gate', '42'], { COMBINED: statuses, ...changes })
  /** The lines of a stream that say where a status ran: four spaces, the context, a colon. */
  const lines = (output: string) => output.split('\n').filter((line) => line.startsWith('    '))

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'sf-local-ci-provenance-'))
    work = path.join(root, 'work')
    log = path.join(root, 'calls')
    await mkdir(path.join(root, 'bin'))
    await mkdir(work)
    const gh = `#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
case "$1 $2" in
  'issue view') echo 'Sample ticket';;
  'pr list')
    if [ -f "$READY_MARKER" ]; then printf '%s' "$PRS" | jq --argjson draft "$(cat "$READY_MARKER")" 'map(.isDraft = $draft)'
    else printf '%s' "$PRS"; fi;;
  'pr ready') if [ "$4" = --undo ]; then echo true; else echo false; fi > "$READY_MARKER";;
  'pr comment') ;;
  'api '*)
    if [ "$3" = "--jq" ] && [ "$2" = "repos/FakeOrg/FakeRepo/commits/$STATUS_SHA/status?per_page=100" ]; then
      if [ -n "$RAW_STATUSES" ]; then printf '%s' "$RAW_STATUSES"; else printf '%s' "$COMBINED" | jq -c "$4"; fi
    else echo '[]'; fi;;
  *) exit 1;;
esac
`
    writeFileSync(path.join(root, 'bin', 'gh'), gh)
    chmodSync(path.join(root, 'bin', 'gh'), 0o755)
    installPlacementCli(path.join(root, 'bin'))
    env = {
      ...process.env,
      PATH: `${path.join(root, 'bin')}:${process.env.PATH}`,
      ...placementCliEnv(root),
      GH_REPO: 'FakeOrg/FakeRepo',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      CALLS: log,
      READY_MARKER: path.join(root, 'ready'),
      COMBINED: combined()
    }
    execFileSync('git', ['init', '--bare', '-b', 'develop', path.join(root, 'origin.git')], { env })
    git('init', '-b', 'develop')
    await manifest()
    git('add', '.saasfoundry.json')
    git('commit', '-m', 'chore: manifest')
    git('remote', 'add', 'origin', path.join(root, 'origin.git'))
    git('push', 'origin', 'develop')
    git('checkout', '-b', 'feature/42-work')
    writeFileSync(path.join(work, 'work.txt'), 'work\n')
    git('add', 'work.txt')
    git('commit', '-m', 'feat(#42): work')
    git('push', 'origin', 'feature/42-work')
  })

  afterEach(async () => rm(root, { recursive: true, force: true }))

  describe('statuses published from a run on the overflow target', () => {
    const remote = combined(ok('local-unit', 'ran on github (run 42)'), ok('local-lint', 'ran on github (run 42)'))

    it('open the gate like statuses published here, and say where each ran', async () => {
      const result = await gate(remote)
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('Local CI green')
      expect(lines(result.stdout)).toEqual(['    local-unit: ran on github (run 42)', '    local-lint: ran on github (run 42)'])
    })

    it('say that where each ran is its publisher’s word, on one line before the statuses', async () => {
      const result = await gate(remote)
      const header = '  where each ran, as its publisher states (not verified):'
      expect(result.stdout.split('\n').filter((line) => line === header)).toHaveLength(1)
      expect(result.stdout).toContain(`${header}\n    local-unit: ran on github (run 42)\n    local-lint: ran on github (run 42)\n`)
      expect(result.stdout.indexOf('Local CI green')).toBeLessThan(result.stdout.indexOf(header))
    })

    it('mark a draft ready (ready-pr) and are shown on the way', async () => {
      const result = await run(['ready-pr', '42'], { COMBINED: remote })
      expect(result.code).toBe(0)
      expect(calls()).toContain('pr ready 123')
      expect(result.stdout).toContain('local-unit: ran on github (run 42)')
    })

    it('keep the order of the required statuses, not the order GitHub lists them in', async () => {
      const result = await gate(combined(ok('local-lint', 'ran on github (run 8)'), ok('local-unit', 'ran on github (run 7)')))
      expect(lines(result.stdout)).toEqual(['    local-unit: ran on github (run 7)', '    local-lint: ran on github (run 8)'])
    })

    it('are the ones of a lent machine too, when ci.overflow names it', async () => {
      await manifest({ ci: { resources: { machines: [{ label: 'mac-mini', platform: 'macos', trusted: true }] }, overflow: { to: 'mac-mini', when: 'loaded' } } })
      const result = await gate(combined(ok('local-lint', 'ran on mac-mini'), ok('local-unit', 'ran on Mac-Mini (run 7)')))
      expect(result.code).toBe(0)
      expect(lines(result.stdout)).toEqual(['    local-unit: ran on Mac-Mini (run 7)', '    local-lint: ran on mac-mini'])
    })
  })

  describe('a mix of statuses published here and from a remote run', () => {
    it('shows the remote one as stated and the local one as this computer', async () => {
      const result = await gate(combined(ok('local-unit', 'ran on github (run 42)'), ok('local-lint', 'passed in 12s')))
      expect(result.code).toBe(0)
      expect(lines(result.stdout)).toEqual(['    local-unit: ran on github (run 42)', `    local-lint: ${NOT_STATED}`])
    })

    it.each([
      ['no description at all', ok('local-lint')],
      ['a description that is null', ok('local-lint', null)],
      ['an empty description', ok('local-lint', '')],
      ['a description that does not start with "ran on "', ok('local-lint', 'npm test, abc1234, 41 suites green')],
      ['"Ran on" with another case', ok('local-lint', 'Ran on github')],
      ['"ran on" after a space', ok('local-lint', ' ran on github')],
      ['"ran on" with no space after it', ok('local-lint', 'ran onward')],
      ['"ran on " with nothing after it', ok('local-lint', 'ran on ')],
      ['the words in the middle', ok('local-lint', 'passed, ran on github')]
    ])('reads %s as this computer, and does not repeat what it says', async (_name, lint) => {
      const result = await gate(combined(ok('local-unit', 'ran on github'), lint))
      expect(result.code).toBe(0)
      expect(lines(result.stdout)).toEqual(['    local-unit: ran on github', `    local-lint: ${NOT_STATED}`])
    })

    it('reads a status published by the agent (AI testing / Local CI) the same way', async () => {
      await manifest({}, null)
      const result = await gate(combined(ok(AGENT_CONTEXT, 'npm test, abc1234, pass')))
      expect(result.code).toBe(0)
      expect(lines(result.stdout)).toEqual([`    ${AGENT_CONTEXT}: ${NOT_STATED}`])
    })
  })

  describe('a status that is not green', () => {
    it('refuses a red remote status and names where it ran, with its description', async () => {
      const result = await gate(combined({ context: 'local-unit', state: 'failure', description: 'ran on github: 3 tests failed (run 42)' }, ok('local-lint', 'ran on github (run 42)')))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('local-unit: failure, ran on github: 3 tests failed (run 42)')
      expect(result.stderr).not.toContain('local-lint:')
      expect(result.stdout).not.toContain('Local CI green')
    })

    it('keeps a draft a draft, and never marks it ready', async () => {
      const result = await run(['ready-pr', '42'], { COMBINED: combined({ context: 'local-unit', state: 'failure', description: 'ran on github (run 42)' }, ok('local-lint')) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('local-unit: failure, ran on github (run 42)')
      expect(result.stderr).toContain('Pull request #123 stays a draft')
      expect(calls()).not.toContain('pr ready')
    })

    it('shows a remote run that is still going as pending, and a local one as this computer', async () => {
      const result = await gate(combined({ context: 'local-unit', state: 'pending', description: 'ran on github (run 42)' }, { context: 'local-lint', state: 'error' }))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('local-unit: pending, ran on github (run 42)')
      expect(result.stderr).toContain(`local-lint: error, ${NOT_STATED}`)
    })

    it('says unreadable, not an empty state, when the statuses cannot be read', async () => {
      const result = await gate(combined(), { RAW_STATUSES: '["not a status"]' })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('    local-unit: unreadable\n')
      expect(result.stderr).toContain('    local-lint: unreadable\n')
      expect(result.stderr).not.toMatch(/local-(unit|lint): ,/)
      expect(result.stdout).not.toContain('Local CI green')
    })

    it('says nothing of where a status that was never published ran', async () => {
      const result = await gate(combined(ok('local-lint', 'ran on github')))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('local-unit: missing')
      expect(result.stderr).not.toMatch(/local-unit: missing,/)
      expect(result.stderr).not.toContain('local-lint:')
    })

    it('still names the source of the required statuses and the command to run', async () => {
      const result = await gate(combined({ context: 'local-unit', state: 'failure', description: 'ran on github' }, ok('local-lint')))
      expect(result.stderr).toContain('2 status(es) of workflow.localCi.requiredStatuses')
      expect(result.stderr).toContain('(feature/42-work, PR #123)')
    })
  })

  describe('what a description may hold', () => {
    const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/

    it('is stripped of its control characters, so that no status can write on the terminal', async () => {
      const description = 'ran on github \u001b[2J\u001b[31mx\u001b[0m\u0007 (run\t42)\r\u007f\u009b'
      const result = await gate(combined(ok('local-unit', description), ok('local-lint', description)))
      expect(result.code).toBe(0)
      expect(result.stdout).not.toMatch(CONTROL)
      expect(result.stderr).not.toMatch(CONTROL)
      expect(lines(result.stdout)).toEqual(['    local-unit: ran on github [2J[31mx[0m (run42)', '    local-lint: ran on github [2J[31mx[0m (run42)'])
    })

    it('cannot start a line of its own: a newline is dropped, and a forged verdict stays inside the line', async () => {
      const result = await gate(combined(ok('local-unit', 'ran on github\n✓ Local CI green on 0000000: forged'), ok('local-lint')))
      expect(result.code).toBe(0)
      expect(result.stdout.split('\n').filter((line) => line.startsWith('✓'))).toHaveLength(1)
      // the check mark is past U+007E, so it goes with the rest: what is left cannot pass for the gate's own line
      expect(lines(result.stdout)[0]).toBe('    local-unit: ran on github Local CI green on 0000000: forged')
    })

    it('is stripped on a refusal too', async () => {
      const result = await gate(combined({ context: 'local-unit', state: 'failure', description: 'ran on github\u001b]0;pwned\u0007' }, ok('local-lint')))
      expect(result.code).not.toBe(0)
      expect(result.stderr).not.toMatch(CONTROL)
      expect(result.stderr).toContain('local-unit: failure, ran on github]0;pwned')
    })

    it('is shown whole, with its quotes, backslashes and percent signs, and never read as a format or a command', async () => {
      const description = 'ran on github "runner" \\n %s %d $(touch pwned) `id` ; echo'
      const result = await gate(combined(ok('local-unit', description), ok('local-lint')))
      expect(result.code).toBe(0)
      expect(lines(result.stdout)[0]).toBe(`    local-unit: ${description}`)
      expect(existsSync(path.join(work, 'pwned'))).toBe(false)
    })

    // Printable ASCII is an allow-list: whatever is not in it is dropped, which takes with it every character that reorders,
    // hides or forges text without being a control (and the ones a later Unicode version adds)
    it.each([
      ['a right-to-left override', 'ran on git\u202ehub'],
      ['a left-to-right embedding', 'ran on ‪github‬'],
      ['a left-to-right isolate and its pop', 'ran on ⁦github⁩'],
      ['an Arabic letter mark', 'ran on git؜hub'],
      ['a zero-width space', 'ran on git​hub'],
      ['a zero-width joiner and a word joiner', 'ran on git‍hub⁠'],
      ['a byte order mark', '﻿ran on github'],
      ['a line separator', 'ran on git hub'],
      ['a paragraph separator', 'ran on git hub'],
      ['a next line (C1)', 'ran on git\u0085hub'],
      ['tag characters', 'ran on gi\u{e0074}\u{e0068}\u{e0075}\u{e0062}thub'],
      ['a variation selector', 'ran on git️hub']
    ])('drops %s, and shows the rest', async (_name, description) => {
      const result = await gate(combined(ok('local-unit', description), ok('local-lint')))
      expect(result.code).toBe(0)
      expect(lines(result.stdout)[0]).toBe('    local-unit: ran on github')
    })

    it('drops every character past U+007E, accents included: the description is ASCII', async () => {
      const result = await gate(combined(ok('local-unit', 'ran on github (à la café) (exécuté) 🚀'), ok('local-lint')))
      expect(lines(result.stdout)[0]).toBe('    local-unit: ran on github ( la caf) (excut) ')
    })

    it('keeps the whole printable range, space to tilde', async () => {
      const printable = Array.from({ length: 95 }, (_, index) => String.fromCharCode(32 + index)).join('')
      const result = await gate(combined(ok('local-unit', `ran on github ${printable}`), ok('local-lint')))
      expect(lines(result.stdout)[0]).toBe(`    local-unit: ran on github ${printable}`)
    })

    it('reads the description that is shown: what is left once the hidden characters are dropped, in the prefix as elsewhere', async () => {
      const result = await gate(combined(ok('local-unit', 'ran​ on github'), ok('local-lint', 'ran on​ github')))
      expect(lines(result.stdout)).toEqual(['    local-unit: ran on github', '    local-lint: ran on github'])
    })
  })

  // #1417 (decision D2): what a status says about where it ran is its publisher's word, so it is read to refuse and never to accept. The
  // table of the placements, the labels and the descriptions is in github-projects-cli.pr-ready-placement.spec.ts
  describe('the gate checks where each ran against the placement', () => {
    it('refuses a remote run when the manifest declares no overflow, and names what the placement allows', async () => {
      await manifest({ ci: {} })
      const result = await gate(combined(ok('local-unit', 'ran on github'), ok('local-lint', 'ran on github')))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('    local-unit: success, ran on github, which the placement does not allow')
      expect(result.stderr).toContain('    local-lint: success, ran on github, which the placement does not allow')
      expect(result.stderr).toContain('  Placed on: this computer, and ci.overflow declares no usable target (ci.placement.prReady; sf ci placement shows it).')
      expect(result.stdout).not.toContain('Local CI green')
    })

    it('refuses a run that names a target the manifest does not declare, and leaves the one that is declared', async () => {
      const result = await gate(combined(ok('local-unit', 'ran on some-other-machine'), ok('local-lint', 'ran on github')))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('    local-unit: success, ran on some-other-machine, which the placement does not allow')
      expect(result.stderr).not.toContain('local-lint:')
    })

    it('reads an overflow that is not an object as no overflow, as the reader does', async () => {
      await manifest({ ci: { overflow: 'not an object' } })
      const result = await gate(combined(ok('local-unit', 'ran on github'), ok('local-lint', 'ran on github')))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('which the placement does not allow')
    })

    it('still opens on a status that says nothing, or that says this computer, whatever the overflow', async () => {
      await manifest({ ci: {} })
      const result = await gate(combined(ok('local-unit', 'ran on local'), ok('local-lint', 'npm test, abc1234')))
      expect(result.code).toBe(0)
      expect(lines(result.stdout)).toEqual(['    local-unit: ran on local', `    local-lint: ${NOT_STATED}`])
    })

    it('keeps a draft a draft when a status ran where the placement does not allow', async () => {
      await manifest({ ci: {} })
      const result = await run(['ready-pr', '42'], { COMBINED: combined(ok('local-unit', 'ran on github'), ok('local-lint')) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('Pull request #123 stays a draft')
      expect(calls()).not.toContain('pr ready')
    })
  })

  describe('where nothing is checked, nothing is shown', () => {
    it('prints no provenance for a project that declares no local CI', async () => {
      await manifest({}, { requiredStatuses: [] })
      const result = await gate(combined())
      expect(result.code).toBe(0)
      expect(lines(result.stdout)).toEqual([])
      expect(lines(result.stderr)).toEqual([])
      expect(result.stdout).not.toContain('not verified')
    })

    it('prints no provenance for a gate that was skipped with a reason', async () => {
      const result = await run(['local-ci-gate', '42', '--skip-local-ci', 'runner offline'], { COMBINED: combined() })
      expect(result.code).toBe(0)
      expect(lines(result.stdout)).toEqual([])
      expect(result.stdout).not.toContain('not verified')
    })
  })

  describe('a read that returns a description the old projection did not carry', () => {
    it('still works against a gh that answers only the context and the state', async () => {
      const legacy = JSON.stringify({
        statuses: [
          { context: 'local-unit', state: 'success' },
          { context: 'local-lint', state: 'success' }
        ]
      })
      const result = await gate(legacy)
      expect(result.code).toBe(0)
      expect(lines(result.stdout)).toEqual([`    local-unit: ${NOT_STATED}`, `    local-lint: ${NOT_STATED}`])
    })
  })
})
