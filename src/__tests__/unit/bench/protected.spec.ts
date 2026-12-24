import { loadCorpus, taskIssues } from '../../../../tests/bench/corpus'
import { globBase, neededDirectories, neededFiles, needsPath, protectedReason, scopeProblems } from '../../../../tests/bench/protected'
import type { BenchTask } from '../../../../tests/bench/types'
import { makeMiniRepository } from '../../helpers/bench-fixtures'
import { neededFoldersOf } from '../../../../tests/bench/protected'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// #934 — the calibration of 2026-12-24 lost 16 runs of four tickets because their scope was under `.claude`, which Claude Code protects whatever the permission
// rules say. These specs hold the proof that comes from the documented rules, free and before anything is spent; the proof from the host is the probe's
// (probe.spec.ts), and the run-time guard is the runner's (runner.spec.ts).

describe('the paths the host refuses to write', () => {
  it('knows the folders and files the documentation lists, and the exception a repository can meet', () => {
    expect(protectedReason('.claude/skills/sf-workflow/workflow-cli.sh')).toMatch(/inside \.claude/)
    expect(protectedReason('.claude/settings.json')).not.toBeNull()
    expect(protectedReason('packages/api/.git/hooks/pre-commit')).toMatch(/inside \.git/)
    expect(protectedReason('.husky/pre-commit')).not.toBeNull()
    expect(protectedReason('docs/.vscode/settings.json')).not.toBeNull()
    expect(protectedReason('app/.npmrc')).toMatch(/\.npmrc, a file/)
    expect(protectedReason('.mcp.json')).not.toBeNull()
    // The exception of the documentation: Claude's own worktrees are not protected.
    expect(protectedReason('.claude/worktrees/agent-1/src/index.ts')).toBeNull()
  })

  it('does not refuse the places the corpus asks for, the template copy of a skill included', () => {
    for (const path of [
      'src/commands/new.options.ts',
      'src/config-engine/steps/tools.step.ts',
      'scaffolds/skills-templates/workflow/workflow-cli.sh',
      'scaffolds/skills-templates/tools/github-projects/github-projects-cli.sh',
      'docs/fr/guide/updating-projects.md',
      '.agents/skills/sf-workflow/workflow-cli.sh',
      'package.json'
    ])
      expect({ path, reason: protectedReason(path) }).toEqual({ path, reason: null })
  })

  it('reads the base of a glob: what comes before its first wildcard', () => {
    expect(globBase('src/commands/**')).toBe('src/commands')
    expect(globBase('docs/guide/*.md')).toBe('docs/guide')
    expect(globBase('src/index.ts')).toBe('src/index.ts')
    expect(globBase('**/*.ts')).toBe('')
    expect(globBase('src/new*.ts')).toBe('src')
  })

  it('refuses a scope that asks the model for a write the host refuses: the shape of the sixteen lost runs', () => {
    expect(scopeProblems({ inScope: ['.claude/skills/sf-tool-github-projects/github-projects-cli.sh'] })).toHaveLength(1)
    expect(scopeProblems({ inScope: ['.claude/skills/**'] })[0]).toMatch(/the scope ".claude\/skills\/\*\*" asks the model for a write the host refuses/)
    expect(scopeProblems({ inScope: ['src/commands/**', 'src/index.ts', 'docs/cli/sf-new.md'] })).toEqual([])
    expect(scopeProblems({ inScope: ['**/*.ts'] })).toEqual([])
  })

  it('makes the corpus refuse such a task, before any command of the bench can start from it', () => {
    const [task] = loadCorpus()
    expect(taskIssues(task)).toEqual([])
    const lost: BenchTask = { ...task, inScope: ['.claude/skills/sf-workflow/workflow-cli.sh'] }
    expect(taskIssues(lost).join('\n')).toMatch(/asks the model for a write the host refuses: .*inside \.claude/)
  })

  it('has no task of the corpus whose scope is one the host refuses', () => {
    for (const task of loadCorpus()) expect({ ticket: task.ticket, problems: scopeProblems(task) }).toEqual({ ticket: task.ticket, problems: [] })
  })

  it('has the skill tasks edit the template copy, and leaves the protected copies to the grading', () => {
    const skills = loadCorpus().filter((task) => [562, 838, 839, 920].includes(task.ticket))
    expect(skills).toHaveLength(4)
    // #562 and #920 were revised a third time, to say what the stand-ins of their tests answer (corpus.spec.ts).
    const revisions: Record<number, number> = { 562: 3, 838: 2, 839: 2, 920: 3 }
    for (const task of skills) {
      expect(task.inScope).toHaveLength(1)
      expect(task.inScope[0]).toMatch(/^scaffolds\/skills-templates\//)
      // The group of mirrors holds the three copies, the template first, and the grading writes the two others from the model's edit.
      expect(task.mirrors[0][0]).toBe(task.inScope[0])
      expect(task.mirrors[0].filter((path) => protectedReason(path) !== null)).toHaveLength(1)
      expect(task.promptRevision).toBe(revisions[task.ticket])
      // The prompt says so, without naming a fix: where to edit, and that the other copies are written by the grading.
      expect(task.notes[0]).toContain(`Edit the first one only`)
      expect(task.notes[0]).toContain('cannot write the `.claude` folder')
    }
  })
})

describe('the files a fix changes, and which of them the model has to write', () => {
  const task = (inScope: string[], fixFiles: string[] = []): Pick<BenchTask, 'inScope' | 'fixFiles'> => ({ inScope, fixFiles })

  it('keeps the files of the scope, and drops the specs, the graded files and what the real fix changed beyond the scope', () => {
    const changed = [
      '.agents/skills/sf-workflow/SKILL.md',
      '.saasfoundry.json',
      'scaffolds/skills-templates/workflow/SKILL.md',
      'scaffolds/skills-templates/workflow/workflow-cli.sh',
      'src/__tests__/unit/skill/workflow-cli.spec.ts'
    ]
    expect(neededFiles(task(['scaffolds/skills-templates/workflow/workflow-cli.sh'], ['src/__tests__/unit/skill/workflow-cli.spec.ts']), changed)).toEqual([
      'scaffolds/skills-templates/workflow/workflow-cli.sh'
    ])
    expect(neededFiles(task(['scaffolds/skills-templates/workflow/**']), changed)).toEqual(['scaffolds/skills-templates/workflow/SKILL.md', 'scaffolds/skills-templates/workflow/workflow-cli.sh'])
  })

  it('lists the folders once, sorted: one write per folder is the probe', () => {
    expect(neededDirectories(['src/commands/a.ts', 'src/commands/b.ts', 'src/index.ts', 'docs/guide/x.md'])).toEqual(['docs/guide', 'src', 'src/commands'])
  })

  it("counts a refused write as the task's when it is a file of the scope, never a spec of the model's own or a mirror it did not need", () => {
    const scope = { inScope: ['scaffolds/skills-templates/workflow/workflow-cli.sh'] }
    expect(needsPath(scope, 'scaffolds/skills-templates/workflow/workflow-cli.sh')).toBe(true)
    // A model that asks for the protected copy and is refused loses nothing while it edits the file of the scope.
    expect(needsPath(scope, '.claude/skills/sf-workflow/workflow-cli.sh')).toBe(false)
    expect(needsPath(scope, 'src/__tests__/unit/skill/x.spec.ts')).toBe(false)
  })

  describe('read from the history of a repository', () => {
    let scratch: string
    beforeAll(() => {
      scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-protected-')))
    })
    afterAll(() => rmSync(scratch, { recursive: true, force: true }))

    it('finds the folders of the files a fix changes inside its scope, and no problem when none is protected', async () => {
      const mini = makeMiniRepository(join(scratch, 'repo'))
      const found = await neededFoldersOf(mini.root, mini.tasks)
      expect(found.problems).toEqual([])
      expect(found.directories).toEqual(['src'])
    })

    it('says so when the scope of a task is under a protected folder, and when the history of a fix cannot be read', async () => {
      const mini = makeMiniRepository(join(scratch, 'repo-2'))
      const found = await neededFoldersOf(mini.root, [
        { ...mini.tasks[0], inScope: ['.claude/skills/greet.sh'] },
        { ...mini.tasks[1], fix: 'f'.repeat(40) }
      ])
      expect(found.problems.join('\n')).toMatch(/#1: the scope ".claude\/skills\/greet.sh" asks the model for a write the host refuses/)
      expect(found.problems.join('\n')).toMatch(/#2: the files its fix changes could not be read/)
    })
  })
})
