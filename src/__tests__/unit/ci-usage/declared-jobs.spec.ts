import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readDeclaredJobs } from '../../../ci/declared-jobs'

// #1423 — the jobs that a project declares are what `sf ci events` may print of the `job` of a line of the journal of an executor: a name that IS one of them, in the
// spelling of the project, and nothing else. Which places declare them, what is read of each, and what is said when one cannot be read.

const WORKFLOW = (name: string, jobs: string): string => `name: ${name}\n\non: push\n\njobs:\n${jobs}`
const JOB = (id: string, name?: string): string => `  ${id}:\n${name === undefined ? '' : `    name: ${name}\n`}    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n`

describe('readDeclaredJobs', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-declared-jobs-'))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const write = async (path: string, text: string): Promise<void> => {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), text)
  }

  describe('the workflow that sf ci generate writes', () => {
    it.each(['CI / Classify impact', 'CI / Commitment gate', 'CI / Impact validation', 'CI / Lifecycle validation', 'CI / Local statuses', 'CI / Required gate', 'CI / Validation result'])(
      'declares %s, from its template, in any project',
      async (name) => {
        const jobs = await readDeclaredJobs(root, {})
        expect(jobs.resolve(name)).toBe(name)
        expect(jobs.why).toBeUndefined()
      }
    )

    it('declares it as a pull request shows it, with the name of the workflow', async () => {
      expect((await readDeclaredJobs(root, {})).resolve('Tests / CI / Impact validation')).toBe('Tests / CI / Impact validation')
    })

    it('is read from the template that is given, and says when it cannot be read', async () => {
      const unreadable = await readDeclaredJobs(root, {}, { template: () => Promise.reject(new Error('gone')) })
      expect(unreadable.resolve('CI / Impact validation')).toBeUndefined()
      expect(unreadable.why).toBe('no job name is shown: the places that declare the jobs of this project gave none, and the workflow that sf ci generate writes could not be read')

      const given = await readDeclaredJobs(root, {}, { template: async () => WORKFLOW('W', JOB('one', 'Only one')) })
      expect(given.resolve('Only one')).toBe('Only one')
      expect(given.resolve('CI / Impact validation')).toBeUndefined()
    })

    it('says that this project declares none, when no place gave a name and every place could be read', async () => {
      const none = await readDeclaredJobs(root, {}, { template: async () => 'name: Empty\n' })
      expect(none.resolve('anything')).toBeUndefined()
      expect(none.why).toBe('no job name is shown: this project declares none')
    })
  })

  describe('the workflows of the project', () => {
    it('declares each job by its name, by its id when it has none, and as a pull request shows it', async () => {
      await write('.github/workflows/site.yml', WORKFLOW('Site', `${JOB('build', 'Build the site')}${JOB('deploy')}`))
      const jobs = await readDeclaredJobs(root, {})
      expect(jobs.resolve('Build the site')).toBe('Build the site')
      expect(jobs.resolve('deploy')).toBe('deploy')
      expect(jobs.resolve('Site / Build the site')).toBe('Site / Build the site')
      expect(jobs.resolve('Site / deploy')).toBe('Site / deploy')
      expect(jobs.why).toBeUndefined()
    })

    it('reads .yaml too, and leaves out what is not a workflow file', async () => {
      await write('.github/workflows/a.yaml', WORKFLOW('A', JOB('from-yaml')))
      await write('.github/workflows/notes.txt', WORKFLOW('N', JOB('from-text')))
      await write('.github/workflows/a.yml.saasfoundry.new', WORKFLOW('S', JOB('from-sidecar')))
      const jobs = await readDeclaredJobs(root, {})
      expect(jobs.resolve('from-yaml')).toBe('from-yaml')
      expect(jobs.resolve('from-text')).toBeUndefined()
      expect(jobs.resolve('from-sidecar')).toBeUndefined()
    })

    it('leaves out a job named by an expression: it names no job', async () => {
      await write('.github/workflows/matrix.yml', WORKFLOW('M', JOB('test', 'test (${{ matrix.node }})')))
      const jobs = await readDeclaredJobs(root, {})
      expect(jobs.resolve('test (*)')).toBeUndefined()
      expect(jobs.resolve('test (20)')).toBeUndefined()
    })

    it('reads the workflows of each repository of a multirepo', async () => {
      await write('apps/shop-api/.github/workflows/test.yml', WORKFLOW('API', JOB('api-tests', 'API tests')))
      await write('apps/shop-web/.github/workflows/test.yml', WORKFLOW('Web', JOB('web-tests', 'Web tests')))
      const jobs = await readDeclaredJobs(root, { structure: 'multirepo', projectName: 'shop' })
      expect(jobs.resolve('API tests')).toBe('API tests')
      expect(jobs.resolve('Web tests')).toBe('Web tests')
      // a project that is not a multirepo declares the workflows of its root only
      expect((await readDeclaredJobs(root, { structure: 'monorepo', projectName: 'shop' })).resolve('API tests')).toBeUndefined()
    })

    it.each(['../outside', 'a/../../b', 'a b', '..'])('does not follow a project name that goes elsewhere: %j', async (projectName) => {
      await write('apps/x/.github/workflows/test.yml', WORKFLOW('X', JOB('hidden')))
      expect((await readDeclaredJobs(root, { structure: 'multirepo', projectName })).resolve('hidden')).toBeUndefined()
    })

    it('does not read a link, and says it', async () => {
      await write('elsewhere.yml', WORKFLOW('E', JOB('through-a-link')))
      await mkdir(join(root, '.github', 'workflows'), { recursive: true })
      await symlink(join(root, 'elsewhere.yml'), join(root, '.github', 'workflows', 'link.yml'))
      const jobs = await readDeclaredJobs(root, {})
      expect(jobs.resolve('through-a-link')).toBeUndefined()
      expect(jobs.why).toBe('.github/workflows/link.yml (it is not a regular file) could not be read, so a job that it declares may be shown as undeclared')
    })

    it('does not read a file over a mebibyte, and says it', async () => {
      await write('.github/workflows/big.yml', WORKFLOW('Big', JOB('huge')) + '#'.repeat(1024 * 1024))
      const jobs = await readDeclaredJobs(root, {})
      expect(jobs.resolve('huge')).toBeUndefined()
      expect(jobs.why).toContain('.github/workflows/big.yml (it is larger than 1 MiB)')
    })

    it('reads no more than a hundred files of a folder', async () => {
      for (let index = 0; index < 101; index += 1) await write(`.github/workflows/w${String(index).padStart(3, '0')}.yml`, WORKFLOW(`W${index}`, JOB(`job-${index}`)))
      const jobs = await readDeclaredJobs(root, {})
      expect(jobs.resolve('job-99')).toBe('job-99')
      expect(jobs.resolve('job-100')).toBeUndefined()
      expect(jobs.why).toBe('the list of names is not complete (more than 100 workflow files in .github/workflows), so a job that the project declares may be shown as undeclared')
    })

    it('says nothing of a limit when a folder holds exactly a hundred files', async () => {
      for (let index = 0; index < 100; index += 1) await write(`.github/workflows/w${String(index).padStart(3, '0')}.yml`, WORKFLOW(`W${index}`, JOB(`job-${index}`)))
      const jobs = await readDeclaredJobs(root, {})
      expect(jobs.resolve('job-99')).toBe('job-99')
      expect(jobs.why).toBeUndefined()
    })
  })

  describe('the CI jobs of .molten/project.json', () => {
    it('declares the name of each, its title, and the commit status it publishes', async () => {
      await write('.molten/project.json', JSON.stringify({ ci: { statuses: 'github', jobs: [{ name: 'unit', title: 'Unit tests' }, { name: 'lint' }, { title: 'no name' }, 7] } }))
      const jobs = await readDeclaredJobs(root, {})
      for (const name of ['unit', 'Unit tests', 'local-unit', 'lint', 'local-lint']) expect(jobs.resolve(name)).toBe(name)
      expect(jobs.resolve('no name')).toBeUndefined()
      expect(jobs.why).toBeUndefined()
    })

    it('declares nothing, and says nothing, when the file is not there', async () => {
      const jobs = await readDeclaredJobs(root, {})
      expect(jobs.resolve('unit')).toBeUndefined()
      expect(jobs.why).toBeUndefined()
    })

    it('says that it could not be read when it is not JSON, without what it holds', async () => {
      await write('.molten/project.json', '{ "secret": nope')
      const jobs = await readDeclaredJobs(root, {})
      expect(jobs.why).toBe('.molten/project.json (it is not valid JSON) could not be read, so a job that it declares may be shown as undeclared')
      expect(jobs.why).not.toContain('secret')
    })

    it('does not read it through a link', async () => {
      await write('elsewhere.json', JSON.stringify({ ci: { jobs: [{ name: 'through-a-link' }] } }))
      await mkdir(join(root, '.molten'), { recursive: true })
      await symlink(join(root, 'elsewhere.json'), join(root, '.molten', 'project.json'))
      const jobs = await readDeclaredJobs(root, {})
      expect(jobs.resolve('through-a-link')).toBeUndefined()
      expect(jobs.why).toContain('.molten/project.json (it is not a regular file)')
    })
  })

  describe('the statuses that the gate of the project requires', () => {
    it('declares each one', async () => {
      const jobs = await readDeclaredJobs(root, { workflow: { localCi: { requiredStatuses: ['local-unit', 'AI testing / Local CI'] } } })
      expect(jobs.resolve('local-unit')).toBe('local-unit')
      expect(jobs.resolve('AI testing / Local CI')).toBe('AI testing / Local CI')
    })

    const malformed: Array<[string, unknown]> = [
      ['a text', 'local-unit'],
      ['a list with a number in it', ['local-unit', 7]],
      ['an object', { a: 1 }]
    ]
    it.each(malformed)('says that it could not be read when it is %s', async (_name, requiredStatuses) => {
      const jobs = await readDeclaredJobs(root, { workflow: { localCi: { requiredStatuses } } })
      expect(jobs.resolve('local-unit')).toBeUndefined()
      expect(jobs.why).toBe('workflow.localCi.requiredStatuses (it is not a list of names) could not be read, so a job that it declares may be shown as undeclared')
    })

    it('declares nothing from an empty list, and says nothing', async () => {
      expect((await readDeclaredJobs(root, { workflow: { localCi: { requiredStatuses: [] } } })).why).toBeUndefined()
    })
  })

  describe('what it keeps of a name', () => {
    it("matches the name exactly: the case, the spaces inside and the slashes are the project's own", async () => {
      await write('.molten/project.json', JSON.stringify({ ci: { jobs: [{ name: 'lint/unit' }, { name: 'release 1.0.0.1' }] } }))
      const jobs = await readDeclaredJobs(root, {})
      expect(jobs.resolve('lint/unit')).toBe('lint/unit')
      expect(jobs.resolve('release 1.0.0.1')).toBe('release 1.0.0.1')
      expect(jobs.resolve('Lint/Unit')).toBeUndefined()
      expect(jobs.resolve('release  1.0.0.1')).toBeUndefined()
      expect(jobs.resolve('lint')).toBeUndefined()
    })

    it('trims a blank around the name of the journal, as the parser does', async () => {
      await write('.molten/project.json', JSON.stringify({ ci: { jobs: [{ name: 'unit' }] } }))
      expect((await readDeclaredJobs(root, {})).resolve('  unit ')).toBe('unit')
    })

    it('shows a name plain and cut, as the project spells it, whatever the name holds', async () => {
      const long = `long-${'x'.repeat(150)}`
      await write('.molten/project.json', JSON.stringify({ ci: { jobs: [{ name: 'unit\u001b[2J\u202e' }, { name: long }] } }))
      const jobs = await readDeclaredJobs(root, {})
      const plain = jobs.resolve('unit\u001b[2J\u202e') as string
      expect(plain).toBe('unit?[2J?')
      expect(plain).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/)
      const cut = jobs.resolve(long) as string
      expect(cut.length).toBe(80)
      expect(cut.endsWith('...')).toBe(true)
    })

    it('keeps no name past 200 characters, and no more than 5000 names', async () => {
      const jobs = Array.from({ length: 5100 }, (_, index) => ({ name: `job-${index}` }))
      await write('.molten/project.json', JSON.stringify({ ci: { jobs: [{ name: 'x'.repeat(201) }, ...jobs] } }))
      const read = await readDeclaredJobs(root, {})
      expect(read.resolve('x'.repeat(201))).toBeUndefined()
      expect(read.resolve('job-0')).toBe('job-0')
      expect(read.resolve('job-5099')).toBeUndefined()
      expect(read.why).toBe('the list of names is not complete (a name is over 200 characters, more than 5000 names), so a job that the project declares may be shown as undeclared')
    })

    it('says that the list is not complete, beside what could not be read, and when no name was kept at all', async () => {
      await write('.molten/project.json', '{ nope')
      const some = await readDeclaredJobs(root, { workflow: { localCi: { requiredStatuses: ['x'.repeat(201)] } } })
      expect(some.why).toBe(
        '.molten/project.json (it is not valid JSON) could not be read, so a job that it declares may be shown as undeclared; the list of names is not complete (a name is over 200 characters), so a job that the project declares may be shown as undeclared'
      )

      const none = await readDeclaredJobs(root, { workflow: { localCi: { requiredStatuses: ['x'.repeat(201)] } } }, { template: async () => 'name: Empty\n' })
      expect(none.why).toContain('no job name is shown')
      expect(none.why).toContain('the list of names is not complete (a name is over 200 characters)')
    })
  })

  it('never throws, whatever the project is', async () => {
    for (const manifest of [undefined, null, 7, 'text', [], { workflow: 7 }, { workflow: { localCi: 7 } }]) {
      await expect(readDeclaredJobs(root, manifest)).resolves.toBeDefined()
    }
    await expect(readDeclaredJobs(join(root, 'missing'), {})).resolves.toBeDefined()
  })
})
