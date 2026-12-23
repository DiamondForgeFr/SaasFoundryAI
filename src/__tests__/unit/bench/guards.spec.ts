import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { main, parseCandidates, type CliIo } from '../../../../tests/bench/cli'
import { makeStub } from '../../helpers/bench-fixtures'

// #934 — the bench is a maintainer tool: never in the package, never run by accident, never able to change the routing.

const ROOT = resolve(__dirname, '..', '..', '..', '..')
const BENCH = join(ROOT, 'tests', 'bench')

const sourcesOf = (directory: string): string[] =>
  readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) return name === 'fixtures' || name === 'tasks' ? [] : sourcesOf(path)
    return /\.(ts|cjs)$/.test(name) ? [path] : []
  })

const capture = (): { io: CliIo; out: string[]; err: string[] } => {
  const out: string[] = []
  const err: string[] = []
  return { io: { out: (line) => out.push(line), err: (line) => err.push(line), cwd: ROOT, env: { PATH: process.env.PATH } }, out, err }
}

describe('the bench stays a maintainer tool', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { files: string[]; scripts: Record<string, string> }

  it('is run with `npm run bench` and is not a script of the package lifecycle', () => {
    expect(pkg.scripts.bench).toBe('tsx tests/bench/cli.ts')
    for (const name of ['prepare', 'prepack', 'prepublishOnly', 'postinstall', 'test', 'test:unit', 'test:pre-push', 'test:full']) expect(pkg.scripts[name] ?? '').not.toContain('bench')
  })

  it('is not among the files of the npm package', () => {
    for (const entry of pkg.files) expect(entry.startsWith('tests')).toBe(false)
    expect(pkg.files).toEqual(expect.arrayContaining(['dist']))
  })

  it('keeps its ledgers, reports and transcripts out of git', () => {
    expect(readFileSync(join(ROOT, '.gitignore'), 'utf8').split('\n')).toContain('/.bench/')
  })

  it('has no `apply`: nothing it writes can reach the routing grid, the prices or the tier agents', () => {
    const files = sourcesOf(BENCH)
    expect(files.length).toBeGreaterThan(10)
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      expect(source).not.toMatch(/\b(writeFile|appendFile|rename|copyFile|rm)\([^)]*(routing-grid|model-prices|\.claude\/agents|\.codex\/agents|\.saasfoundry\.json)/)
      expect(source).not.toMatch(/from '[./]*\/src\/harness\/routing/)
      expect(source).not.toMatch(/\b(spawn|exec|execFile)\w*\([^)]*'agents'/)
    }
    expect(readFileSync(join(BENCH, 'cli.ts'), 'utf8')).not.toMatch(/case 'apply'/)
  })

  it('refuses an `apply` command and prints a usage that does not mention one', async () => {
    const { io, out, err } = capture()
    expect(await main(['apply'], io)).toBe(2)
    expect(out.join('\n')).toContain('Usage: npm run bench -- <list | verify | plan | run | report>')
    expect(out.join('\n')).not.toMatch(/apply/)
    expect(err).toEqual([])
  })
})

describe('the command line of the bench', () => {
  let scratch: string
  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-cli-')))
  })
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  it('lists the corpus, with whether each task was verified', async () => {
    const { io, out } = capture()
    expect(await main(['list'], io)).toBe(0)
    expect(out).toHaveLength(12)
    expect(out[0]).toMatch(/^#562 {2}bug-fix {2}milestone assign .* \(verified \d{4}-\d{2}-\d{2}\)$/)
  })

  it('refuses a run without --budget: the ceiling is never optional', async () => {
    const { io, err } = capture()
    expect(await main(['run', '--candidates', 'claude-sonnet-5-6@high'], io)).toBe(1)
    expect(err.join('\n')).toContain('--budget <usd> is required')
  })

  it('refuses a run without a candidate, an unknown option, and an unknown auth mode', async () => {
    const { io, err } = capture()
    expect(await main(['run', '--budget', '10'], io)).toBe(1)
    expect(err.join('\n')).toContain('--candidates names no candidate')
    expect(await main(['run', '--budget', '10', '--nothing'], io)).toBe(2)
    expect(await main(['run', '--budget', '10', '--candidates', 'claude-sonnet-5-6@high', '--auth', 'key'], io)).toBe(1)
    expect(err.join('\n')).toContain('--auth is login or token')
  })

  it('refuses another provider than the one it has an adapter for', async () => {
    const { io, err } = capture()
    expect(await main(['plan', '--budget', '10', '--candidates', 'gpt-6.1-sol@high', '--provider', 'codex'], io)).toBe(1)
    expect(err.join('\n')).toContain('No adapter for codex')
  })

  it('plans without calling a model: it lists the runs in order and what they can cost', async () => {
    const stub = makeStub(join(scratch, 'stub'), {})
    const { io, out } = capture()
    await main(['plan', '--tasks', '890,903', '--candidates', 'claude-haiku-5-5@high:0.75,claude-sonnet-5-6@high:1.50', '--budget', '40', '--claude', stub.bin], io)
    const text = out.join('\n')
    expect(text).toContain('Plan: 2 task(s) x 2 candidate(s) = 4 run(s)')
    expect(text.indexOf('#890 (scoped-edit)  claude-haiku-5-5')).toBeLessThan(text.indexOf('#890 (scoped-edit)  claude-sonnet-5-6'))
    expect(text.indexOf('#890 (scoped-edit)  claude-sonnet-5-6')).toBeLessThan(text.indexOf('#903 (scoped-edit)  claude-haiku-5-5'))
    expect(text).toContain('Budget ceiling: $40.00. Every cap added: $4.50')
    expect(text).toContain('Every run fits in the budget.')
    expect(text).toContain('estimate at list price')
    expect(text).toContain('Nothing was run: `plan` calls no model.')
    expect(stub.calls()).toEqual([])
  })

  it('says when the caps added exceed the budget, which is where the bench will stop', async () => {
    const stub = makeStub(join(scratch, 'stub'), {})
    const { io, out } = capture()
    await main(['plan', '--tasks', '890', '--candidates', 'claude-opus-5-6@high:3', '--budget', '2', '--claude', stub.bin], io)
    expect(out.join('\n')).toContain('The caps added exceed the budget')
  })

  describe('candidates', () => {
    it('reads model@effort with an optional cap, and falls back to the default cap', () => {
      expect(parseCandidates('claude-sonnet-5-6@high:1.50, claude-haiku-5-5@medium', '2.00')).toEqual([
        { provider: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high', capUsd: '1.50' },
        { provider: 'claude-code', model: 'claude-haiku-5-5', effort: 'medium', capUsd: '2.00' }
      ])
    })

    it.each(['claude-sonnet-5-6', 'claude-sonnet-5-6@huge', '@high', 'claude sonnet@high', 'claude-sonnet-5-6@high:cheap'])('refuses %p', (spec) => {
      expect(() => parseCandidates(spec, '1')).toThrow('Not a candidate')
    })

    it('refuses the same candidate twice, which would make two rows of one', () => {
      expect(() => parseCandidates('claude-sonnet-5-6@high,claude-sonnet-5-6@high:1', '1')).toThrow('the same candidate twice')
    })
  })
})
