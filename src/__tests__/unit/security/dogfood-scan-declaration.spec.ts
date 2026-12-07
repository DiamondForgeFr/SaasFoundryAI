import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { declarationProblems, harnessScanDeclaration, harnessScanInstalled, parseDeclaration, sameDeclaration } from '../../../security/scan-declaration'

const ROOT = join(__dirname, '../../../..')
const manifest = JSON.parse(readFileSync(join(ROOT, '.saasfoundry.json'), 'utf8'))
const pipeline = JSON.parse(readFileSync(join(ROOT, '.molten/project.json'), 'utf8'))

// #1386 — this repository runs the scan it ships, so it declares it the way a generated project does: written by `sf security declare`,
// never by hand. A declaration that drifts from the installer's names, or from the one in .molten/project.json, fails here.
describe('this repository declares the dependency scan it runs (#1386, dogfooding)', () => {
  it('runs the harness scan, so there is a declaration to make', async () => {
    expect(await harnessScanInstalled(ROOT)).toBe(true)
  })

  it('records it in .saasfoundry.json as the installer names it', () => {
    const parsed = parseDeclaration(manifest.security?.scan)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(sameDeclaration(parsed.declaration, harnessScanDeclaration())).toBe(true)
  })

  it('records the same declaration where MoltenTerm reads it, in .molten/project.json', () => {
    const parsed = parseDeclaration(pipeline.ci?.security)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(sameDeclaration(parsed.declaration, harnessScanDeclaration())).toBe(true)
      expect(declarationProblems(parsed.declaration)).toEqual([])
    }
  })

  it('keeps the two declarations equal, so a tool reading either follows the same scan', () => {
    const declared = parseDeclaration(manifest.security?.scan)
    const molten = parseDeclaration(pipeline.ci?.security)
    expect(declared.ok && molten.ok && sameDeclaration(declared.declaration, molten.declaration)).toBe(true)
  })

  it('leaves the pipeline it already declared as it was: the jobs are still there', () => {
    expect(Array.isArray(pipeline.ci.jobs)).toBe(true)
    expect(pipeline.ci.jobs.length).toBeGreaterThan(0)
  })
})
