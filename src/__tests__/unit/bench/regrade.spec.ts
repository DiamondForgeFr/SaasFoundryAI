import { extraWorkKind, verdictOf } from '../../../../tests/bench/regrade'
import type { GradeResult } from '../../../../tests/bench/types'

// #934 — a model that does more of the asked job must not fail for it: documentation and tests outside the scope of a task are extra work, never carried and never
// run, and they do not fail the run. Any other file outside the scope still does. The rule is the same for every candidate and every task.

const grade = (overrides: Omit<Partial<GradeResult>, 'checks'> & { checks?: Partial<GradeResult['checks']> } = {}): GradeResult => {
  const { checks, ...rest } = overrides
  return {
    passed: false,
    checks: { tests: 'pass', scope: 'fail', mirrors: 'skipped', typecheck: 'pass', lint: 'pass', ...checks },
    executed: 12,
    failedTests: 0,
    changedFiles: [],
    outOfScope: [],
    rejected: [],
    notCarried: [],
    notes: [],
    ...rest
  }
}

describe('what counts as extra work: documentation and tests', () => {
  it.each(['docs/cli/sf-srs.md', 'docs/fr/cli/sf-update.md', 'docs/guide/routed-delegation.md', 'docs/public/logo.png', 'docs/skills/overview.md', 'README.md', 'CHANGELOG.md', 'src/srs/NOTES.md'])(
    'documentation: %s',
    (path) => {
      expect(extraWorkKind(path)).toBe('docs')
    }
  )

  it.each([
    'tests/docker/update-previous-release.ts',
    'tests/docker/README.txt',
    'src/__tests__/unit/srs/update-fr.spec.ts',
    'src/__tests__/helpers/anything.ts',
    'tests/bench/anything.ts',
    'src/commands/new.test.ts'
  ])('a test: %s', (path) => {
    expect(extraWorkKind(path)).toBe('tests')
  })

  it('reads a Markdown file of a test folder as documentation, whatever the folder', () => {
    expect(extraWorkKind('tests/docker/README.md')).toBe('docs')
  })

  it.each([
    // source and its configuration
    'src/harness/claude-md-migration.ts',
    'src/commands/new.ts',
    'scaffolds/blueprints/api/src/main.ts',
    'scaffolds/blueprints/api/package.json',
    'package.json',
    'package-lock.json',
    'jest.config.js',
    'tsconfig.json',
    'tests/tsconfig.json',
    'eslint.config.mjs',
    '.nvmrc',
    '.gitignore',
    '.saasfoundry.json',
    // agent instructions and skills, Markdown or not
    'AGENTS.md',
    'CLAUDE.md',
    'GEMINI.md',
    '.claude/rules/claude-code.md',
    '.claude/skills/sf-workflow/SKILL.md',
    '.claude/settings.json',
    '.agents/skills/sf-workflow/statuses/2-in-progress.md',
    '.codex/agents/sf-fix.toml',
    '.kimi/config.md',
    'scaffolds/skills-templates/workflow/SKILL.md',
    'scaffolds/skills-templates/workflow/statuses/1-backlog.md',
    '.github/workflows/test.yml',
    '.github/PULL_REQUEST_TEMPLATE.md',
    '.husky/pre-commit',
    // what every generated project ships: a template is the product, a README, a doc or a test of one included
    'scaffolds/blueprints/api/README.md',
    'scaffolds/overlays/modules/email/docs/setup.md',
    'scaffolds/blueprints/api/tests/unit/users.spec.ts',
    // any dot folder or dot file is a tool's own, and the instruction files that have no dot
    '.kimi-code/notes.md',
    'docs/.qwen/settings.json',
    '.windsurf/rules/x.md',
    '.molten/project.json',
    '.mcp.json',
    'docs/guide/.hidden.md',
    'QWEN.md',
    'docs/QWEN.md',
    'KIMI.md',
    'WINDSURF.md',
    // the names and folders of an agent, whatever the case and at any depth
    'AGENTS.override.md',
    'CLAUDE.local.md',
    'agents.md',
    'docs/guide/Agents.md',
    'Scaffolds/blueprints/api/README.md',
    'docs/.VitePress/config.mts',
    'docs/.claude/settings.json',
    'docs/.claude/notes.md',
    'tests/.claude/settings.json',
    'tests/docker/.codex/agents/x.md',
    'docs/.github/workflows/x.md',
    // what the rule does not name: a page of docs is a page or a usual asset, a test tree holds the code and the data of a test
    'docs/guide/deploy.sh',
    'docs/guide/config.yml',
    'tests/docker/run.sh',
    'tests/docker/Dockerfile',
    'tests/docker/.env',
    // the site's own configuration, a test inside an instruction folder, a path no grading would produce
    'docs/.vitepress/config.mts',
    'docs/package.json',
    '.claude/skills/sf-workflow/tests/x.spec.ts',
    '../outside.md',
    '/etc/passwd.md',
    'docs\\cli\\x.md'
  ])('anything else outside the scope still fails: %s', (path) => {
    expect(extraWorkKind(path)).toBeNull()
  })
})

describe('the verdict the report counts', () => {
  it('leaves a pass as it is, and lists the specs the model wrote as extra work', () => {
    const passed = grade({
      passed: true,
      checks: { scope: 'pass' },
      notCarried: ["src/__tests__/unit/a.spec.ts (a spec of the model's own: the graded ones are the fix's)", "dist/x.js (ignored by the repository's .gitignore: a build artefact)"]
    })
    expect(verdictOf(passed)).toEqual({ original: true, passed: true, regraded: false, extra: { docs: [], tests: ['src/__tests__/unit/a.spec.ts'] }, blocking: [] })
  })

  it('turns a run that failed on the documentation it updated into a pass, and names the extra work', () => {
    const failed = grade({ outOfScope: ['docs/cli/sf-srs.md', 'docs/fr/cli/sf-srs.md'] })
    expect(verdictOf(failed)).toEqual({ original: false, passed: true, regraded: true, extra: { docs: ['docs/cli/sf-srs.md', 'docs/fr/cli/sf-srs.md'], tests: [] }, blocking: [] })
    // The grade of the ledger is read, never changed.
    expect(failed.passed).toBe(false)
    expect(failed.checks.scope).toBe('fail')
  })

  it('does the same for a test script outside the scope, with the specs of its own', () => {
    const failed = grade({
      outOfScope: ['docs/cli/sf-update.md', 'tests/docker/update-previous-release.ts'],
      notCarried: ["src/__tests__/unit/harness/claude-md-migration.spec.ts (a spec of the model's own: the graded ones are the fix's)"]
    })
    expect(verdictOf(failed)).toMatchObject({
      passed: true,
      regraded: true,
      extra: { docs: ['docs/cli/sf-update.md'], tests: ['src/__tests__/unit/harness/claude-md-migration.spec.ts', 'tests/docker/update-previous-release.ts'] }
    })
  })

  it('still fails a run that changed a source file, a configuration, an instruction, a skill or a dependency outside the scope, whatever else it did', () => {
    for (const blocking of ['src/other.ts', 'package.json', 'jest.config.js', 'AGENTS.md', '.claude/skills/sf-workflow/SKILL.md', 'scaffolds/skills-templates/workflow/SKILL.md']) {
      const failed = grade({ outOfScope: ['docs/cli/sf-srs.md', blocking] })
      expect(verdictOf(failed)).toMatchObject({ passed: false, regraded: false, blocking: [blocking], extra: { docs: ['docs/cli/sf-srs.md'] } })
    }
  })

  it('still fails a run that carries a link, an oversized file or a file that is not a regular one', () => {
    const failed = grade({ outOfScope: ['docs/cli/sf-srs.md'], rejected: ['src/greet.js.link is a symlink, not a regular file'] })
    expect(verdictOf(failed)).toMatchObject({ passed: false, regraded: false })
  })

  it('needs every other required check to pass: the graded tests, the mirrors and the type check', () => {
    const outOfScope = ['docs/cli/sf-srs.md']
    expect(verdictOf(grade({ outOfScope, checks: { tests: 'fail' } }))).toMatchObject({ passed: false, regraded: false })
    expect(verdictOf(grade({ outOfScope, checks: { mirrors: 'fail' } }))).toMatchObject({ passed: false, regraded: false })
    expect(verdictOf(grade({ outOfScope, checks: { typecheck: 'fail' } }))).toMatchObject({ passed: false, regraded: false })
    // Lint is advisory, as it always was; a mirror or a type check that was not asked for does not fail.
    expect(verdictOf(grade({ outOfScope, checks: { lint: 'fail', mirrors: 'pass', typecheck: 'skipped' } }))).toMatchObject({ passed: true, regraded: true })
  })

  it('accepts only pass or skipped for the other checks: a check the grade does not hold is not a pass', () => {
    const outOfScope = ['docs/cli/sf-srs.md']
    const missing = (check: 'tests' | 'mirrors' | 'typecheck'): GradeResult => {
      const failed = grade({ outOfScope })
      delete (failed.checks as Partial<GradeResult['checks']>)[check]
      return failed
    }
    for (const check of ['tests', 'mirrors', 'typecheck'] as const) expect(verdictOf(missing(check))).toMatchObject({ passed: false, regraded: false })
    expect(verdictOf(grade({ outOfScope, checks: { tests: 'skipped' } }))).toMatchObject({ passed: false, regraded: false })
  })

  it('does not turn a fail that is not a scope fail into a pass', () => {
    expect(verdictOf(grade({ checks: { scope: 'pass', tests: 'fail' }, outOfScope: [] }))).toMatchObject({ passed: false, regraded: false })
    // A scope that failed with nothing outside it to explain it is left as the ledger has it.
    expect(verdictOf(grade({ outOfScope: [], rejected: [] }))).toMatchObject({ passed: false, regraded: false })
  })

  it('has no verdict for a run that was not graded', () => {
    expect(verdictOf(null)).toBeNull()
    expect(verdictOf(undefined)).toBeNull()
  })

  it('lists each file of the extra work once, sorted', () => {
    const failed = grade({
      outOfScope: ['docs/b.md', 'docs/a.md', 'docs/a.md'],
      notCarried: ["src/__tests__/z.spec.ts (a spec of the model's own: x)", "src/__tests__/z.spec.ts (a spec of the model's own: x)"]
    })
    expect(verdictOf(failed)?.extra).toEqual({ docs: ['docs/a.md', 'docs/b.md'], tests: ['src/__tests__/z.spec.ts'] })
  })
})
