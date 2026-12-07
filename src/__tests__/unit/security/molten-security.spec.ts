import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readMoltenSecurity, writeMoltenSecurity } from '../../../security/molten-security'
import { harnessScanDeclaration } from '../../../security/scan-declaration'
import { MOLTEN_PROJECT_WITHOUT_SECURITY } from '../../helpers/molten-project-fixture'

describe('ci.security of .molten/project.json (#1386, AC-3)', () => {
  let dir: string
  const file = () => join(dir, '.molten', 'project.json')
  const put = async (text: string) => {
    await mkdir(join(dir, '.molten'), { recursive: true })
    await writeFile(file(), text)
  }
  const read = () => readFile(file(), 'utf8')

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-molten-security-'))
  })
  afterEach(async () => rm(dir, { recursive: true, force: true }))

  describe('reading', () => {
    it('says no file when the repository has no .molten/project.json, with or without the directory', async () => {
      expect(await readMoltenSecurity(dir)).toEqual({ state: 'no-file' })
      await mkdir(join(dir, '.molten'))
      expect(await readMoltenSecurity(dir)).toEqual({ state: 'no-file' })
    })

    it.each([
      ['no ci block', { schema: 1, name: 'demo' }],
      ['a ci block with jobs only', { ci: { jobs: [{ name: 'unit', run: 'npm test' }] } }],
      ['a null ci.security', { ci: { security: null } }]
    ])('says absent for a file with %s', async (_case, project) => {
      await put(JSON.stringify(project))
      expect(await readMoltenSecurity(dir)).toEqual({ state: 'absent' })
    })

    it('hands back the ci.security as it is written, usable or not', async () => {
      await put(JSON.stringify({ ci: { security: { checks: 'not a list' } } }))
      expect(await readMoltenSecurity(dir)).toEqual({ state: 'present', security: { checks: 'not a list' } })
    })

    it.each([
      ['a file that is not JSON', '{ nope', '.molten/project.json:'],
      ['a file with comments, which MoltenTerm cannot read either', '{ // a comment\n "ci": {} }', '.molten/project.json:'],
      ['a root that is not an object', '[]', 'must hold a JSON object'],
      ['a ci that is not an object', '{ "ci": [] }', 'ci must be an object']
    ])('reports %s and never raises', async (_case, text, message) => {
      await put(text)
      const result = await readMoltenSecurity(dir)
      expect(result.state).toBe('error')
      expect(result.state === 'error' ? result.message : '').toContain(message)
    })

    it('refuses a link at .molten and a link at the file, and reads neither', async () => {
      const elsewhere = await mkdtemp(join(tmpdir(), 'sf-molten-elsewhere-'))
      try {
        await writeFile(join(elsewhere, 'project.json'), JSON.stringify({ ci: { security: { checks: ['X'] } } }))
        await symlink(elsewhere, join(dir, '.molten'))
        expect((await readMoltenSecurity(dir)).state).toBe('error')
        await rm(join(dir, '.molten'))
        await mkdir(join(dir, '.molten'))
        await symlink(join(elsewhere, 'project.json'), file())
        expect((await readMoltenSecurity(dir)).state).toBe('error')
      } finally {
        await rm(elsewhere, { recursive: true, force: true })
      }
    })
  })

  describe('writing', () => {
    const declaration = harnessScanDeclaration()

    it('never creates the file', async () => {
      await expect(writeMoltenSecurity(dir, declaration)).rejects.toThrow('does not exist')
      await mkdir(join(dir, '.molten'))
      await expect(writeMoltenSecurity(dir, declaration)).rejects.toThrow('does not exist')
      expect(await readdir(join(dir, '.molten'))).toEqual([])
    })

    it('adds ci with its security to a file that has none, and leaves the rest of it as it is', async () => {
      await put('{\n  "schema": 1,\n  "name": "demo"\n}\n')
      await writeMoltenSecurity(dir, declaration)
      expect(JSON.parse(await read())).toEqual({ schema: 1, name: 'demo', ci: { security: declaration } })
      expect((await read()).startsWith('{\n  "schema": 1,\n  "name": "demo",\n  "ci": {')).toBe(true)
    })

    it('adds security to a ci block that has jobs, and keeps the jobs byte for byte', async () => {
      const jobs = '    "jobs": [ { "name": "unit",   "run": "npm test" } ]'
      await put(`{\n  "schema": 1,\n  "ci": {\n    "statuses": "github",\n${jobs}\n  }\n}\n`)
      await writeMoltenSecurity(dir, declaration)
      const after = await read()
      expect(after).toContain(jobs)
      expect(JSON.parse(after).ci).toEqual({ statuses: 'github', jobs: [{ name: 'unit', run: 'npm test' }], security: declaration })
    })

    it.each([
      ['an empty file object', '{}\n', { ci: { security: undefined } }],
      ['an empty ci', '{\n  "name": "demo",\n  "ci": {}\n}\n', { name: 'demo', ci: { security: undefined } }],
      ['a ci written on one line', '{\n  "ci": { "jobs": [] }\n}\n', { ci: { jobs: [], security: undefined } }]
    ])('adds it to %s', async (_case, original, shape) => {
      await put(original)
      await writeMoltenSecurity(dir, declaration)
      const expected = JSON.parse(JSON.stringify(shape))
      expected.ci.security = declaration
      expect(JSON.parse(await read())).toEqual(expected)
    })

    it('replaces the ci.security the file has, and only it', async () => {
      await put('{\n  "name": "demo",\n  "ci": {\n    "security": { "checks": ["Old"] },\n    "jobs": [{ "name": "unit", "run": "npm test" }]\n  },\n  "icon": "a.svg"\n}\n')
      await writeMoltenSecurity(dir, declaration)
      const parsed = JSON.parse(await read())
      expect(parsed.ci.security).toEqual(declaration)
      expect(parsed).toMatchObject({ name: 'demo', icon: 'a.svg', ci: { jobs: [{ name: 'unit', run: 'npm test' }] } })
      expect(await read()).toContain('"jobs": [{ "name": "unit", "run": "npm test" }]')
    })

    it('replaces a null ci.security', async () => {
      await put('{ "ci": { "security": null } }')
      await writeMoltenSecurity(dir, declaration)
      expect(JSON.parse(await read()).ci.security).toEqual(declaration)
    })

    it('changes only the inserted lines of a file laid out like the CLI`s own: every other line is as it was', async () => {
      await put(MOLTEN_PROJECT_WITHOUT_SECURITY)
      const before = (await read()).split('\n')
      await writeMoltenSecurity(dir, declaration)
      const after = (await read()).split('\n')
      expect(after.length).toBeGreaterThan(before.length)
      // Walk the new file with the old one: each old line is there, in order, as it was or with the comma the new key needs
      const matched = new Set<number>()
      let cursor = 0
      let commas = 0
      for (const line of before) {
        while (cursor < after.length && after[cursor] !== line && after[cursor] !== `${line},`) cursor++
        expect(cursor).toBeLessThan(after.length)
        if (after[cursor] !== line) commas++
        matched.add(cursor)
        cursor++
      }
      expect(commas).toBe(1)
      // What is left is one block, in the file's own style: four spaces a level, the key at the depth of `jobs`
      const inserted = after.filter((_line, index) => !matched.has(index))
      expect(inserted).toHaveLength(after.length - before.length)
      expect(inserted[0]).toBe('        "security": {')
      expect(inserted[inserted.length - 1]).toBe('        }')
      expect(inserted.every((line) => line.startsWith('        '))).toBe(true)
      expect(JSON.parse(after.join('\n')).ci.security).toEqual(declaration)
      expect(JSON.parse(after.join('\n')).ci.jobs).toEqual(JSON.parse(before.join('\n')).ci.jobs)
    })

    it('lays the block out the way the file is laid out: tabs, or its own indent width, and Windows line ends', async () => {
      await put('{\n\t"name": "demo"\n}\n')
      await writeMoltenSecurity(dir, declaration)
      expect(await read()).toContain('\n\t"ci": {\n\t\t"security": {')

      await put('{\r\n    "name": "demo"\r\n}\r\n')
      await writeMoltenSecurity(dir, declaration)
      const crlf = await read()
      expect(crlf).toContain('\r\n    "ci": {\r\n        "security": {')
      expect(crlf.replaceAll('\r\n', '')).not.toContain('\n')
    })

    it('keeps the mode of the file and leaves no temporary file beside it', async () => {
      await put('{ "name": "demo" }\n')
      await chmod(file(), 0o640)
      await writeMoltenSecurity(dir, declaration)
      expect((await lstat(file())).mode & 0o777).toBe(0o640)
      expect(await readdir(join(dir, '.molten'))).toEqual(['project.json'])
    })

    it('computes the edit and writes nothing on a dry run', async () => {
      const original = '{\n  "name": "demo"\n}\n'
      await put(original)
      const result = await writeMoltenSecurity(dir, declaration, { dryRun: true })
      expect(JSON.parse(result.text).ci.security).toEqual(declaration)
      expect(await read()).toBe(original)
    })

    it.each([
      ['a file that is not JSON', '{ nope'],
      ['a file with a comment', '{ // c\n "name": "demo" }'],
      ['a root that is not an object', '[]']
    ])('refuses %s and leaves it as it is', async (_case, text) => {
      await put(text)
      await expect(writeMoltenSecurity(dir, declaration)).rejects.toThrow()
      expect(await read()).toBe(text)
    })

    it('refuses a file whose edit would not parse back to the same object, and leaves it as it is', async () => {
      // A duplicate key: the edit lands on the first `ci`, the parser reads the last one
      const text = '{ "ci": { "jobs": [] }, "ci": { "statuses": "github" } }'
      await put(text)
      await expect(writeMoltenSecurity(dir, declaration)).rejects.toThrow('was not changed')
      expect(await read()).toBe(text)
    })

    it('refuses to write through a link', async () => {
      const elsewhere = await mkdtemp(join(tmpdir(), 'sf-molten-elsewhere-'))
      try {
        await writeFile(join(elsewhere, 'project.json'), '{ "name": "elsewhere" }')
        await mkdir(join(dir, '.molten'))
        await symlink(join(elsewhere, 'project.json'), file())
        await expect(writeMoltenSecurity(dir, declaration)).rejects.toThrow('regular, non-linked file')
        expect(await readFile(join(elsewhere, 'project.json'), 'utf8')).toBe('{ "name": "elsewhere" }')
      } finally {
        await rm(elsewhere, { recursive: true, force: true })
      }
    })
  })
})
