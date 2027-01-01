import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { load } from 'js-yaml'

import { impactValidationPlaceholders, installImpactValidation, ImpactValidationProfile } from '../../../builders/impact-validation'

const ROOT = path.resolve(__dirname, '../../../..')
const CLASSIFIER = path.join(ROOT, 'scaffolds/shared/validation/impact-classifier.mjs')
const RUNNER = path.join(ROOT, 'scaffolds/shared/validation/run-impact-validation.mjs')

it('serializes branch placeholders as YAML-safe JSON data instead of shell source', () => {
  const placeholders = impactValidationPlaceholders('$(echo${IFS}PWN>&2)', 'feature/[review]')
  expect(JSON.parse(placeholders.VALIDATION_MAIN_BRANCH_JSON)).toBe('$(echo${IFS}PWN>&2)')
  expect(JSON.parse(placeholders.CI_PR_BRANCHES_JSON)).toEqual(['feature/[review]', '$(echo${IFS}PWN>&2)', 'rc-*', 'milestone/**', 'stream/**'])
  expect(JSON.parse(placeholders.CI_PUSH_BRANCHES_JSON)).toEqual(['feature/[review]', '$(echo${IFS}PWN>&2)', 'rc-*', 'milestone/**', 'stream/**'])
})

// #1434 (FR-LINES-003, AC-4): a pull request into a line runs the CI workflow, so its required checks report on it.
describe('the branches of the CI workflow', () => {
  it('are the working branch, the main branch and the release, milestone and stream lines of the default patterns', () => {
    const placeholders = impactValidationPlaceholders('master', 'develop')
    const expected = ['develop', 'master', 'rc-*', 'milestone/**', 'stream/**']
    expect(JSON.parse(placeholders.CI_PR_BRANCHES_JSON)).toEqual(expected)
    expect(JSON.parse(placeholders.CI_PUSH_BRANCHES_JSON)).toEqual(expected)
  })

  it('follow the branch patterns the manifest declares', () => {
    const workflow = { branchNaming: { release: 'release/{version}', milestone: 'lines/{version}', stream: 'work/{name}' } }
    const placeholders = impactValidationPlaceholders('main', 'develop', workflow)
    expect(JSON.parse(placeholders.CI_PR_BRANCHES_JSON)).toEqual(['develop', 'main', 'release/**', 'lines/**', 'work/**'])
    expect(JSON.parse(placeholders.CI_PUSH_BRANCHES_JSON)).toEqual(['develop', 'main', 'release/**', 'lines/**', 'work/**'])
  })

  it('name one branch once when the project has no separate working branch', () => {
    expect(JSON.parse(impactValidationPlaceholders('main').CI_PR_BRANCHES_JSON)).toEqual(['main', 'rc-*', 'milestone/**', 'stream/**'])
  })

  it('render a workflow that runs on a pull request into each kind of line', async () => {
    const template = await readFile(path.join(ROOT, 'scaffolds/shared/validation/test.workflow.yml'), 'utf8')
    const placeholders = impactValidationPlaceholders('master', 'develop')
    const rendered = Object.entries(placeholders).reduce((text, [key, value]) => text.replaceAll(`{{${key}}}`, value), template.replaceAll('{{VALIDATION_PROFILE}}', 'api'))
    const { on } = load(rendered) as { on: { push: { branches: string[] }; pull_request: { branches: string[] }; merge_group: { branches: string[] } } }
    for (const event of [on.push, on.pull_request, on.merge_group]) expect(event.branches).toEqual(['develop', 'master', 'rc-*', 'milestone/**', 'stream/**'])
  })
})

describe.each<ImpactValidationProfile>(['monorepo', 'api', 'web'])('%s generated impact validation', (profile) => {
  let target: string

  beforeEach(async () => {
    target = await mkdtemp(path.join(tmpdir(), `sf-impact-${profile}-`))
    await writeFile(path.join(target, 'package.json'), `${JSON.stringify({ name: 'fixture', scripts: { existing: 'true' } }, null, 2)}\n`)
    await writeFile(path.join(target, 'README.md'), '# Fixture\n')
  })

  afterEach(async () => {
    await rm(target, { recursive: true, force: true })
  })

  it('deposits the canonical byte-identical classifier and runner', async () => {
    await installImpactValidation(target, profile)

    await expect(readFile(path.join(target, 'scripts/saasfoundry/impact-classifier.mjs'))).resolves.toEqual(await readFile(CLASSIFIER))
    await expect(readFile(path.join(target, 'scripts/saasfoundry/run-impact-validation.mjs'))).resolves.toEqual(await readFile(RUNNER))
  })

  it('writes a profile-specific data contract and non-mutating package scripts', async () => {
    await installImpactValidation(target, profile)

    const config = JSON.parse(await readFile(path.join(target, '.saasfoundry/validation.json'), 'utf8'))
    expect(config).toMatchObject({ version: 1, profile })
    expect(Object.keys(config.commands)).toEqual(['guards', 'docs', 'frontend', 'backend', 'shared', 'harnessScaffold', 'lifecycle', 'full'])
    for (const commands of Object.values(config.commands) as string[][][]) {
      for (const command of commands) expect(command.every((part) => typeof part === 'string')).toBe(true)
    }

    const packageJson = JSON.parse(await readFile(path.join(target, 'package.json'), 'utf8'))
    expect(packageJson.scripts).toMatchObject({
      existing: 'true',
      'format:check': 'prettier --check .',
      'test:impact': 'node scripts/saasfoundry/run-impact-validation.mjs --config .saasfoundry/validation.json',
      'test:staged': 'npm run test:impact -- --staged --config .saasfoundry/validation.commit.json'
    })
    expect(packageJson.scripts['test:full']).toContain('format:check')
    expect(packageJson.scripts['test:full']).not.toMatch(/npm run format(?:\s|$)/)
  })

  // Every API or web change selects the lifecycle lane: a hook that maps it to test:e2e
  // runs the whole E2E suite on almost every commit (#867).
  it('keeps the E2E suite out of the commit hook, and in CI', async () => {
    await installImpactValidation(target, profile)

    const read = async (file: string) => JSON.parse(await readFile(path.join(target, file), 'utf8'))
    const ci = await read('.saasfoundry/validation.json')
    const commit = await read('.saasfoundry/validation.commit.json')
    const { scripts } = (await read('package.json')) as { scripts: Record<string, string> }

    expect(ci.commands.lifecycle).toEqual([['npm', 'run', 'test:impact:lifecycle']])
    expect(scripts['test:impact:lifecycle']).toContain('test:e2e')
    expect(Object.keys(commit.commands)).toEqual(Object.keys(ci.commands))
    expect(commit.commands.lifecycle).toEqual([['npm', 'run', 'test:impact:guards']])
    expect(commit.commands.full).toEqual([
      ['npm', 'run', 'test:impact:guards'],
      ['npm', 'run', 'test:impact:shared']
    ])
    for (const commands of Object.values(commit.commands) as string[][][]) {
      for (const [, , script] of commands) expect(scripts[script]).not.toMatch(/test:e2e|test:full|test:impact:lifecycle/)
    }
  })

  // `prettier --check .` failed on the files the CLI itself writes (#867).
  it('keeps the files SaaSFoundryAI writes out of the format check', async () => {
    await installImpactValidation(target, profile)

    const ignored = (await readFile(path.join(target, '.prettierignore'), 'utf8')).split('\n')
    expect(ignored).toEqual(
      expect.arrayContaining(['.saasfoundry.json', '.saasfoundry/', 'scripts/saasfoundry/', '.github/workflows/test.yml', '.claude/', 'CLAUDE.md', 'AGENTS.md', '**/src/generated/'])
    )
    if (profile !== 'web') expect(ignored).toContain(profile === 'monorepo' ? 'apps/api/docs/openapi.json' : 'docs/openapi.json')
  })

  // A Playwright report holds megabytes of minified trace-viewer scripts (#1092)
  it('keeps the test and tool outputs out of the format check', async () => {
    await installImpactValidation(target, profile)

    const ignored = (await readFile(path.join(target, '.prettierignore'), 'utf8')).split('\n')
    expect(ignored).toEqual(expect.arrayContaining(['**/playwright-report/', '**/test-results/', '**/blob-report/', '**/coverage/', '**/coverage-e2e/', '**/dev-dist/']))
  })

  it('renders the shared trusted-base workflow with only project placeholders left', async () => {
    await installImpactValidation(target, profile)

    const workflow = await readFile(path.join(target, '.github/workflows/test.yml'), 'utf8')
    expect(workflow).toContain(`--profile ${profile}`)
    expect(workflow).not.toContain('{{VALIDATION_PROFILE}}')
    expect(workflow).toContain('{{CI_PR_BRANCHES_JSON}}')
    expect(workflow).toContain('{{CI_PUSH_BRANCHES_JSON}}')
    expect(workflow).toContain('{{VALIDATION_MAIN_BRANCH_JSON}}')
    expect(workflow).not.toContain('== "{{MAIN_BRANCH}}"')
    expect(workflow).toContain('scripts/saasfoundry/impact-classifier.mjs')
    expect(workflow).toContain('services:\n      postgres:')
    expect(workflow).toContain('needs: [classify, validate, lifecycle]')
    expect(workflow).toContain('Malformed boolean output')
    expect(workflow).toContain('name: CI / Required gate')

    const rendered = workflow
      .replaceAll('{{VALIDATION_MAIN_BRANCH_JSON}}', JSON.stringify('main'))
      .replaceAll('{{CI_PR_BRANCHES_JSON}}', JSON.stringify(['develop', 'main']))
      .replaceAll('{{CI_PUSH_BRANCHES_JSON}}', JSON.stringify(['develop', 'main', 'rc-*']))
    expect(() => load(rendered)).not.toThrow()
  })
})
