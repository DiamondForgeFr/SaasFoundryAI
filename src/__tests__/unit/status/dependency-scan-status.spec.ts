import { mkdir, mkdtemp, realpath, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import { DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_WORKFLOW_FILE, renderDependencySecurityWorkflow } from '../../../installers/dependency-security'
import { harnessScanDeclaration, type DependencyScanDeclaration } from '../../../security/scan-declaration'
import { collectStatus } from '../../../status/collect'
import { evaluatePreconditions } from '../../../status/preconditions'
import { dependencyScanSummary, renderAgentFriendly, renderHuman, renderJson } from '../../../status/render'

const AT = '2026-12-07T08:00:00.000Z'
const other: DependencyScanDeclaration = { checks: ['Scan dependencies'], report: { artifact: 'scan-*', format: 'osv' } }

describe('the dependency scan in sf status (#1386, AC-4)', () => {
  describe('dependencyScanSummary', () => {
    const declared = harnessScanDeclaration()

    it('names the check and where the report is, and says the file is the same', () => {
      expect(dependencyScanSummary({ installed: true, declared, molten: [{ repository: '.', file: '.molten/project.json', state: 'same' }] })).toBe(
        'Dependency security / Dependency security (report dependency-security-*/report.json, moltenterm; .molten/project.json: same)'
      )
    })

    it('says a file that differs, and the command that decides', () => {
      expect(dependencyScanSummary({ installed: true, declared, molten: [{ repository: '.', file: '.molten/project.json', state: 'differs' }] })).toBe(
        'Dependency security / Dependency security (report dependency-security-*/report.json, moltenterm; .molten/project.json ci.security differs (sf security declare))'
      )
    })

    it('says a file with no ci.security, and one it cannot read', () => {
      expect(dependencyScanSummary({ installed: true, declared, molten: [{ repository: '.', file: '.molten/project.json', state: 'absent' }] })).toContain(
        '.molten/project.json declares no ci.security (sf security declare adds it)'
      )
      expect(dependencyScanSummary({ installed: true, declared, molten: [{ repository: '.', file: '.molten/project.json', state: 'unreadable', message: 'nope' }] })).toContain(
        '.molten/project.json unreadable (nope)'
      )
    })

    it('says nothing of a repository with no .molten/project.json', () => {
      expect(dependencyScanSummary({ installed: true, declared, molten: [{ repository: '.', file: '.molten/project.json', state: 'no-file' }] })).toBe(
        'Dependency security / Dependency security (report dependency-security-*/report.json, moltenterm)'
      )
    })

    it('says a declaration with no report reads the advisories from the job log', () => {
      expect(dependencyScanSummary({ installed: false, declared: { checks: ['Scan'] }, molten: [] })).toBe('Scan (no report declared, the advisories are read from the job log)')
    })

    it('says a scan installed and not declared, with the state of the file, and none declared', () => {
      expect(dependencyScanSummary({ installed: true, molten: [] })).toBe('installed, not declared (run sf update)')
      expect(dependencyScanSummary({ installed: true, molten: [{ repository: '.', file: '.molten/project.json', state: 'differs' }] })).toBe(
        'installed, not declared (run sf update); .molten/project.json ci.security differs (sf security declare)'
      )
      expect(dependencyScanSummary({ installed: false, molten: [] })).toBe('none declared')
    })

    it('names each repository of a multirepo', () => {
      expect(
        dependencyScanSummary({
          installed: true,
          declared,
          molten: [
            { repository: 'apps/acme-api', file: 'apps/acme-api/.molten/project.json', state: 'same' },
            { repository: 'apps/acme-web', file: 'apps/acme-web/.molten/project.json', state: 'differs' }
          ]
        })
      ).toContain('apps/acme-api/.molten/project.json: same; apps/acme-web/.molten/project.json ci.security differs')
    })
  })

  describe('the status of a project', () => {
    let root: string
    const report = () => collectStatus(root, { checkNetwork: false })
    const render = async (renderer: typeof renderAgentFriendly) => renderer({ report: await report(), preconditions: [] })
    const put = async (path: string, content: string) => {
      await mkdir(dirname(join(root, path)), { recursive: true })
      await writeFile(join(root, path), content)
    }
    const manifest = (extra: object = {}) => put('.saasfoundry.json', `${JSON.stringify({ version: '1.4.0', projectName: 'status-demo', structure: 'cli', generatedAt: AT, ...extra }, null, 2)}\n`)
    const installScan = async (repo = '.') => {
      await put(join(repo, DEPENDENCY_SCAN_SCRIPT), '// the scan\n')
      await put(join(repo, DEPENDENCY_WORKFLOW_FILE), await renderDependencySecurityWorkflow({ mainBranch: 'master', workingBranch: 'develop' }))
    }
    const molten = (project: unknown, repo = '.') => put(join(repo, '.molten', 'project.json'), JSON.stringify(project))

    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'sf-status-dependency-scan-')))
    })
    afterEach(async () => rm(root, { recursive: true, force: true }))

    it('has no line on a directory that is not a project', async () => {
      expect((await report()).dependencyScan).toBeUndefined()
      expect(JSON.parse(await render(renderJson)).dependencyScan).toBeNull()
    })

    it('says none declared on a project with no scan', async () => {
      await manifest()
      expect((await report()).dependencyScan).toEqual({ installed: false, molten: [] })
      expect(await render(renderAgentFriendly)).toContain('- dependency-scan: none declared')
      expect(JSON.parse(await render(renderJson)).dependencyScan).toEqual({ installed: false, molten: [] })
    })

    it('shows the declared scan in the three outputs, with the state of .molten/project.json', async () => {
      await installScan()
      await manifest({ security: { scan: harnessScanDeclaration() } })
      await molten({ ci: { security: harnessScanDeclaration() } })
      const text = 'Dependency security / Dependency security (report dependency-security-*/report.json, moltenterm; .molten/project.json: same)'
      expect(await render(renderAgentFriendly)).toContain(`- dependency-scan: ${text}`)
      // The human output is coloured: match across the colour codes
      expect(await render(renderHuman)).toMatch(
        /dependency-scan:.*Dependency security \/ Dependency security \(report dependency-security-\*\/report\.json, moltenterm; \.molten\/project\.json: same\)/
      )
      expect(JSON.parse(await render(renderJson)).dependencyScan).toEqual({
        installed: true,
        declared: harnessScanDeclaration(),
        molten: [{ repository: '.', file: '.molten/project.json', state: 'same' }]
      })
    })

    it('says a scan installed and not declared yet', async () => {
      await installScan()
      await manifest()
      expect(await render(renderAgentFriendly)).toContain('- dependency-scan: installed, not declared (run sf update)')
    })

    it('says a .molten/project.json that declares something else', async () => {
      await installScan()
      await manifest({ security: { scan: harnessScanDeclaration() } })
      await molten({ ci: { security: other } })
      expect(await render(renderAgentFriendly)).toContain('.molten/project.json ci.security differs (sf security declare)')
      expect((await report()).dependencyScan?.molten).toEqual([{ repository: '.', file: '.molten/project.json', state: 'differs' }])
    })

    it('compares an installed, not yet declared scan with the file too: that is what the update would declare', async () => {
      await installScan()
      await manifest()
      await molten({ ci: { security: other } })
      expect(await render(renderAgentFriendly)).toContain('- dependency-scan: installed, not declared (run sf update); .molten/project.json ci.security differs (sf security declare)')
    })

    it('says a .molten/project.json with no ci.security, and says nothing of a project without the file', async () => {
      await installScan()
      await manifest({ security: { scan: harnessScanDeclaration() } })
      expect((await report()).dependencyScan?.molten).toEqual([{ repository: '.', file: '.molten/project.json', state: 'no-file' }])
      await molten({ name: 'demo' })
      expect((await report()).dependencyScan?.molten).toEqual([{ repository: '.', file: '.molten/project.json', state: 'absent' }])
      expect(await render(renderAgentFriendly)).toContain('declares no ci.security (sf security declare adds it)')
    })

    it('says an unreadable .molten/project.json, and never fails the status', async () => {
      await installScan()
      await manifest({ security: { scan: harnessScanDeclaration() } })
      await put('.molten/project.json', '{ nope')
      const scan = (await report()).dependencyScan
      expect(scan?.molten[0]).toMatchObject({ state: 'unreadable', file: '.molten/project.json' })
      expect(await render(renderAgentFriendly)).toContain('.molten/project.json unreadable (.molten/project.json:')
    })

    it('shows the declaration of a kept scan, not the harness`s, and compares the file with it', async () => {
      await manifest({ security: { scan: other } })
      await molten({ ci: { security: other } })
      expect((await report()).dependencyScan).toEqual({ installed: false, declared: other, molten: [{ repository: '.', file: '.molten/project.json', state: 'same' }] })
    })

    it('reports each repository of a multirepo against its own declaration', async () => {
      const repos = ['apps/status-demo-api', 'apps/status-demo-web']
      await manifest({ structure: 'multirepo', security: { scan: harnessScanDeclaration() } })
      for (const repo of repos) await installScan(repo)
      await put(join(repos[0], '.saasfoundry.json'), JSON.stringify({ version: '1.4.0', structure: 'cli', projectName: 'a', security: { scan: other } }))
      await molten({ ci: { security: other } }, repos[0])
      await molten({ ci: { security: harnessScanDeclaration() } }, repos[1])
      expect((await report()).dependencyScan?.molten).toEqual([
        { repository: repos[0], file: `${repos[0]}/.molten/project.json`, state: 'same' },
        { repository: repos[1], file: `${repos[1]}/.molten/project.json`, state: 'same' }
      ])
    })

    it('reads the files only: nothing runs', async () => {
      await installScan()
      await manifest({ security: { scan: harnessScanDeclaration() } })
      // The scan script is a stub that would fail loudly if status ran it
      await put(DEPENDENCY_SCAN_SCRIPT, 'throw new Error("status ran the scan")\n')
      expect((await report()).dependencyScan?.installed).toBe(true)
    })

    // #1387 — one scan per project: the scan the project already runs, and the developer's answer
    describe('a project that already runs a scan (#1387)', () => {
      const AUDIT = 'name: Audit\non: [push]\njobs:\n  deps:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit --audit-level=high\n'
      const FOUND = { repository: '.', source: 'workflow', path: '.github/workflows/audit.yml', check: 'Audit / deps', scanner: 'npm audit' }
      const harness = { modules: { harness: { version: 6, managed: true } } }
      const decided = (scan: 'harness' | 'project') => ({ security: { choice: { scan, decidedAt: AT } } })
      const warning = async () => evaluatePreconditions(await report()).find((precondition) => precondition.name === 'dependencyScan')

      beforeEach(async () => {
        await put('package-lock.json', '{}')
        await put('.github/workflows/audit.yml', AUDIT)
      })

      it('reports the scan it found, and tells the agent to ask the developer, then run the command the developer picks', async () => {
        await manifest(harness)
        expect((await report()).dependencyScan).toEqual({ installed: false, molten: [], found: [FOUND] })
        expect(await render(renderAgentFriendly)).toContain('- dependency-scan: none declared; scan choice: not asked: Audit / deps found, ask the developer, then sf security scan keep|replace')
        expect(JSON.parse(await render(renderJson)).dependencyScan).toEqual({ installed: false, molten: [], found: [FOUND] })
      })

      it('raises one warning with the remediation, and none once the developer chose', async () => {
        await manifest(harness)
        expect(await warning()).toMatchObject({
          status: 'warn',
          details: 'Audit / deps found and no choice recorded: the harness installs no second scan beside it',
          remediation: expect.stringContaining('sf security scan keep')
        })

        await manifest({ ...harness, ...decided('project') })
        expect(await warning()).toBeUndefined()
      })

      it('says the choice, and the scan kept', async () => {
        await manifest({ ...harness, ...decided('project') })
        expect((await report()).dependencyScan).toEqual({ installed: false, molten: [], choice: { scan: 'project', decidedAt: AT }, found: [FOUND] })
        expect(await render(renderAgentFriendly)).toContain('- dependency-scan: none declared; scan choice: project (kept: Audit / deps)')
      })

      it('says a choice of the harness scan, and the workflow that still runs one', async () => {
        await installScan()
        await manifest({ ...harness, ...decided('harness'), security: { ...decided('harness').security, scan: harnessScanDeclaration() } })
        expect(await render(renderAgentFriendly)).toContain('(report dependency-security-*/report.json, moltenterm); scan choice: harness')
        expect((await report()).dependencyScan?.found).toEqual([FOUND])
      })

      it('names the declaration of a kept scan when no workflow runs it', async () => {
        await rm(join(root, '.github/workflows/audit.yml'))
        await manifest({ ...harness, security: { scan: other, choice: { scan: 'project', decidedAt: AT } } })
        expect(await render(renderAgentFriendly)).toContain('scan choice: project (kept: Scan dependencies)')
      })

      it('has nothing to say of a project the harness does not manage, and no warning', async () => {
        await manifest()
        expect((await report()).dependencyScan).toEqual({ installed: false, molten: [] })
        expect(await warning()).toBeUndefined()
      })

      it('has nothing to say of a harness project with no other scan', async () => {
        await rm(join(root, '.github/workflows/audit.yml'))
        await manifest(harness)
        expect((await report()).dependencyScan).toEqual({ installed: false, molten: [] })
        expect(await warning()).toBeUndefined()
      })

      it('counts the declaration of MoltenTerm as a scan, and the harness`s own workflow as none', async () => {
        await rm(join(root, '.github/workflows/audit.yml'))
        await installScan()
        await manifest(harness)
        expect((await report()).dependencyScan?.found).toBeUndefined()
        await molten({ ci: { security: other } })
        expect((await report()).dependencyScan?.found).toEqual([
          { repository: '.', source: 'declaration', path: '.molten/project.json', check: 'Scan dependencies', scanner: 'declared in ci.security' }
        ])
      })
    })
  })
})
