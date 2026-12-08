import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  DEPENDENCY_SCANNERS,
  declaredScanOf,
  describeExistingScan,
  detectDeclaredScans,
  detectExistingScans,
  detectProjectScans,
  detectWorkflowScans,
  inRepository
} from '../../../installers/dependency-scan-detection'
import { DEPENDENCY_WORKFLOW_FILE, renderDependencySecurityWorkflow } from '../../../installers/dependency-security'
import { harnessScanDeclaration } from '../../../security/scan-declaration'

// #1387 — before the harness writes its own dependency scan, it finds the one the project already runs: a job of a workflow that runs a
// known scanner, `security.scan` of the manifest, `ci.security` of `.molten/project.json`.

const workflow = (name: string, jobs: string) => `name: ${name}\non: [push]\njobs:\n${jobs}`
const job = (id: string, steps: string, extra = '') => `  ${id}:\n${extra}    runs-on: ubuntu-latest\n    steps:\n${steps}`
const run = (command: string) => `      - run: ${command}\n`
const uses = (action: string) => `      - uses: ${action}\n`

describe('dependency scan detection (#1387)', () => {
  let root: string

  const put = async (path: string, content: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-scan-detection-'))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  describe('a job of a workflow', () => {
    it.each([
      ['npm audit', run('npm audit --audit-level=high'), 'npm audit'],
      ['npm audit with options before the verb', run('npm --prefix api audit'), 'npm audit'],
      ['npm run audit', run('npm run audit:prod'), 'npm audit'],
      ['yarn audit', run('yarn audit --level high'), 'yarn audit'],
      ['yarn npm audit', run('yarn npm audit --severity high'), 'yarn audit'],
      ['pnpm audit', run('pnpm audit --prod'), 'pnpm audit'],
      ['audit-ci', run('npx audit-ci --high'), 'audit-ci'],
      ['govulncheck', run('govulncheck ./...'), 'govulncheck'],
      ['the govulncheck action', uses('golang/govulncheck-action@v1'), 'govulncheck'],
      ['snyk test', run('npx snyk test'), 'snyk'],
      ['the snyk action', uses('snyk/actions/node@master'), 'snyk'],
      ['osv-scanner', run('osv-scanner --lockfile=package-lock.json'), 'osv-scanner'],
      ['the osv-scanner action', uses('google/osv-scanner-action/osv-scanner-action@v1'), 'osv-scanner'],
      ['trivy fs', run('trivy fs .'), 'trivy'],
      ['the trivy action', uses('aquasecurity/trivy-action@0.20.0'), 'trivy'],
      ['the anchore action', uses('anchore/scan-action@v3'), 'anchore scan'],
      ['the dependency review action', uses('actions/dependency-review-action@v4'), 'dependency review'],
      ['OWASP dependency-check', run('dependency-check.sh --scan .'), 'OWASP dependency-check']
    ])('is found: %s', async (_name, steps, scanner) => {
      await put('.github/workflows/security.yml', workflow('Security', job('audit', steps)))
      expect(await detectWorkflowScans(root, '.')).toEqual([{ source: 'workflow', repository: '.', path: '.github/workflows/security.yml', check: 'Security / audit', scanner, wholeFile: true }])
    })

    it.each([
      ['an install', run('npm ci')],
      ['a build', run('npm run build')],
      ['a test run', run('npm test')],
      ['a command that only contains the word', run('npm run auditor-notes-generator --help')],
      ['a checkout', uses('actions/checkout@v4')],
      ['a commented command', '      # - run: npm audit\n      - run: npm ci\n']
    ])('is not found: %s', async (_name, steps) => {
      await put('.github/workflows/ci.yml', workflow('CI', job('build', steps)))
      expect(await detectWorkflowScans(root, '.')).toEqual([])
    })

    it('reads a run block scalar, and a comment inside it does not count', async () => {
      await put('.github/workflows/audit.yml', workflow('Audit', job('deps', '      - name: Audit\n        run: |\n          npm ci\n          # npm audit later\n          npm audit --omit=dev\n')))
      expect(await detectWorkflowScans(root, '.')).toMatchObject([{ check: 'Audit / deps', scanner: 'npm audit' }])
      await put('.github/workflows/audit.yml', workflow('Audit', job('deps', '      - name: Audit\n        run: |\n          npm ci\n          # npm audit later\n')))
      expect(await detectWorkflowScans(root, '.')).toEqual([])
    })

    it('shows the check as a pull request does: the job name over its id, and an expression as *', async () => {
      await put('.github/workflows/audit.yml', workflow('Audit ${{ github.ref_name }}', job('deps', run('npm audit'), '    name: Dependencies ${{ matrix.node }}\n')))
      expect((await detectWorkflowScans(root, '.'))[0].check).toBe('Audit * / Dependencies *')
    })

    it('stands for a workflow with no name by its path', async () => {
      await put('.github/workflows/audit.yml', `on: [push]\njobs:\n${job('deps', run('npm audit'))}`)
      expect((await detectWorkflowScans(root, '.'))[0].check).toBe('.github/workflows/audit.yml / deps')
    })

    it('reads .yaml files as well, and nothing else in the folder', async () => {
      await put('.github/workflows/audit.yaml', workflow('Audit', job('deps', run('npm audit'))))
      await put('.github/workflows/README.md', 'npm audit\n')
      await put('.github/workflows/old.yml.bak', workflow('Old', job('deps', run('npm audit'))))
      expect((await detectWorkflowScans(root, '.')).map((scan) => scan.path)).toEqual(['.github/workflows/audit.yaml'])
    })

    it('leaves a sidecar of a refresh alone: it is a proposal, not a workflow', async () => {
      await put('.github/workflows/audit.yml.saasfoundry.new', workflow('Audit', job('deps', run('npm audit'))))
      expect(await detectWorkflowScans(root, '.')).toEqual([])
    })

    it('finds nothing in a project with no workflows', async () => {
      expect(await detectWorkflowScans(root, '.')).toEqual([])
    })
  })

  describe('whole file', () => {
    it('is true when every job of the workflow is a scan', async () => {
      await put('.github/workflows/audit.yml', workflow('Audit', `${job('npm', run('npm audit'))}${job('osv', run('osv-scanner .'))}`))
      expect((await detectWorkflowScans(root, '.')).map((scan) => scan.wholeFile)).toEqual([true, true])
    })

    it('is false for a scan job that shares its workflow with other jobs: the CLI never edits a workflow', async () => {
      await put('.github/workflows/ci.yml', workflow('CI', `${job('build', run('npm run build'))}${job('audit', run('npm audit'))}`))
      expect(await detectWorkflowScans(root, '.')).toEqual([{ source: 'workflow', repository: '.', path: '.github/workflows/ci.yml', check: 'CI / audit', scanner: 'npm audit', wholeFile: false }])
    })

    it('is true for a workflow of one job that installs, scans and tests: the file is the scan, whatever else the job does', async () => {
      await put('.github/workflows/ci.yml', workflow('CI', job('check', `${run('npm ci')}${run('npm audit')}${run('npm test')}`)))
      expect((await detectWorkflowScans(root, '.'))[0].wholeFile).toBe(true)
    })
  })

  describe("the harness's own scan", () => {
    it('is never found, whatever the workflow and the job are called', async () => {
      await put(DEPENDENCY_WORKFLOW_FILE, await renderDependencySecurityWorkflow({ mainBranch: 'master' }))
      expect(await detectWorkflowScans(root, '.')).toEqual([])
      const renamed = (await renderDependencySecurityWorkflow({ mainBranch: 'master' })).replace(/Dependency security/g, 'Our scan')
      await put(DEPENDENCY_WORKFLOW_FILE, renamed)
      expect(await detectWorkflowScans(root, '.')).toEqual([])
    })

    it('is not a declaration to keep either', async () => {
      expect(await detectDeclaredScans(root, '.', harnessScanDeclaration(), '.saasfoundry.json')).toEqual([])
    })
  })

  describe('a declaration', () => {
    it('is the check security.scan names', async () => {
      expect(await detectDeclaredScans(root, '.', { checks: ['Scan dependencies'] }, '.saasfoundry.json')).toEqual([
        { source: 'declaration', repository: '.', path: '.saasfoundry.json', check: 'Scan dependencies', scanner: 'declared in security.scan', wholeFile: false }
      ])
    })

    it('is the check .molten/project.json names in ci.security', async () => {
      await put('.molten/project.json', `${JSON.stringify({ ci: { security: { checks: ['osv / scan'] } } })}\n`)
      expect(await detectDeclaredScans(root, '.', undefined, '.saasfoundry.json')).toEqual([
        { source: 'declaration', repository: '.', path: '.molten/project.json', check: 'osv / scan', scanner: 'declared in ci.security', wholeFile: false }
      ])
    })

    it('is not listed twice when a workflow of the repository runs that check', async () => {
      await put('.github/workflows/audit.yml', workflow('Audit', job('deps', run('npm audit'))))
      const scans = await detectExistingScans(root, '.', { checks: ['Audit / deps'] })
      expect(scans.map((scan) => scan.source)).toEqual(['workflow'])
    })

    it('is left out when only the workflows are asked for (the project replaces its scan with the harness one)', async () => {
      await put('.github/workflows/audit.yml', workflow('Audit', job('deps', run('npm audit'))))
      const scans = await detectExistingScans(root, '.', { checks: ['Scan dependencies'] }, { workflowsOnly: true })
      expect(scans.map((scan) => scan.check)).toEqual(['Audit / deps'])
    })
  })

  describe('a project', () => {
    it('reads the single repository of a project, with the declaration of its manifest', async () => {
      await put('.github/workflows/audit.yml', workflow('Audit', job('deps', run('npm audit'))))
      const scans = await detectProjectScans(root, { structure: 'cli', projectName: 'acme', security: { scan: { checks: ['Scan dependencies'] } } })
      expect([...scans.keys()]).toEqual(['.'])
      expect(scans.get('.')?.map((scan) => scan.check)).toEqual(['Audit / deps', 'Scan dependencies'])
    })

    it('reads each repository of a multirepo, and finds a scan in the api only', async () => {
      await put('apps/acme-api/.github/workflows/audit.yml', workflow('Audit', job('deps', run('npm audit'))))
      await put('apps/acme-web/.github/workflows/ci.yml', workflow('CI', job('build', run('npm run build'))))
      const scans = await detectProjectScans(root, { structure: 'multirepo', projectName: 'acme' })
      expect([...scans.keys()]).toEqual(['apps/acme-api', 'apps/acme-web'])
      expect(scans.get('apps/acme-api')).toMatchObject([{ path: 'apps/acme-api/.github/workflows/audit.yml', repository: 'apps/acme-api', wholeFile: true }])
      expect(scans.get('apps/acme-web')).toEqual([])
    })

    it("takes the declaration of a repository from its own manifest in a multirepo, not from the root's", async () => {
      await put('apps/acme-api/.saasfoundry.json', `${JSON.stringify({ security: { scan: { checks: ['API scan'] } } })}\n`)
      const manifest = { structure: 'multirepo' as const, projectName: 'acme', security: { scan: { checks: ['Root scan'] } } }
      expect(await declaredScanOf(root, manifest, 'apps/acme-api')).toEqual({ checks: ['API scan'] })
      expect(await declaredScanOf(root, manifest, 'apps/acme-web')).toBeUndefined()
      const scans = await detectProjectScans(root, manifest)
      expect(scans.get('apps/acme-api')?.map((scan) => scan.check)).toEqual(['API scan'])
    })

    it('says a scan as a sentence, and names the file of a repository', () => {
      expect(describeExistingScan({ source: 'workflow', repository: '.', path: '.github/workflows/a.yml', check: 'A / b', scanner: 'npm audit', wholeFile: true })).toBe(
        'A / b (.github/workflows/a.yml, npm audit)'
      )
      expect(inRepository('.', 'scripts/x.cjs')).toBe('scripts/x.cjs')
      expect(inRepository('apps/acme-api', 'scripts/x.cjs')).toBe('apps/acme-api/scripts/x.cjs')
    })
  })

  it('knows each scanner by a command, an action or both: adding one is a line of data', () => {
    expect(DEPENDENCY_SCANNERS.length).toBeGreaterThan(10)
    for (const scanner of DEPENDENCY_SCANNERS) expect(scanner.command ?? scanner.action).toBeDefined()
  })
})
