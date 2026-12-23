import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describeFailure, ForgeFailure, ghApiIn, readDiff, runOfUrl } from '../../../security/blocker/forge'
import { REPOSITORY, scenario } from '../../helpers/blocker-forge'

// #1522 — what is read from GitHub: how a failure is told, how `gh` is run, and which address is the run of a check.

describe('what sf security classify reads from GitHub (#1522)', () => {
  describe('a failure of gh, told apart', () => {
    it.each([
      [{ code: 'ENOENT' }, '', 'gh-missing'],
      [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, '', 'too-large'],
      [{ killed: true }, '', 'no-network'],
      [{ code: 'ETIMEDOUT' }, '', 'no-network'],
      [{}, 'gh: API rate limit exceeded for user ID 1 (HTTP 403)', 'rate-limited'],
      [{}, 'gh: You have exceeded a secondary rate limit (HTTP 403)', 'rate-limited'],
      [{}, 'gh: Bad credentials (HTTP 401)', 'no-access'],
      [{}, 'gh: Resource not accessible by integration (HTTP 403)', 'no-access'],
      [{}, 'gh: Not Found (HTTP 404)', 'not-found'],
      [{}, 'gh: Gone (HTTP 410)', 'gone'],
      [{}, 'To get started with GitHub CLI, please run:  gh auth login', 'no-access'],
      [{}, 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com', 'no-network'],
      [{}, 'dial tcp: lookup api.github.com: no such host', 'no-network'],
      [{}, 'gh: Server Error (HTTP 500)', 'forge-error'],
      [{}, '', 'forge-error']
    ] as const)('%j with %j is %s', (error, stderr, kind) => {
      expect(describeFailure(error, stderr)).toBe(kind)
    })
  })

  describe('gh, run as a program', () => {
    let dir: string
    let env: NodeJS.ProcessEnv
    const fakeGh = (script: string) => {
      mkdirSync(join(dir, 'bin'), { recursive: true })
      writeFileSync(join(dir, 'bin', 'gh'), `#!${process.execPath}\n${script}\n`)
      chmodSync(join(dir, 'bin', 'gh'), 0o755)
    }
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'sf-classify-gh-'))
      env = { PATH: join(dir, 'bin'), HOME: dir }
    })
    afterEach(() => rmSync(dir, { recursive: true, force: true }))

    it('runs gh with the argument list it was given, no shell, no prompt, no colour, in the directory it was given', async () => {
      fakeGh(
        `require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'seen.json'))}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), prompt: process.env.GH_PROMPT_DISABLED, color: process.env.NO_COLOR })); process.stdout.write('{"ok":true}')`
      )
      const gh = ghApiIn(dir, env)
      const hostile = 'repos/acme/app/pulls/1; echo pwned $(id) `id` | cat'
      expect((await gh(['api', '--hostname', 'github.com', hostile])).toString()).toBe('{"ok":true}')
      const seen = JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8')) as { argv: string[]; cwd: string; prompt: string; color: string }
      expect(seen.argv).toEqual(['api', '--hostname', 'github.com', hostile])
      expect(seen.prompt).toBe('1')
      expect(seen.color).toBe('1')
      expect(seen.cwd.endsWith(dir.split('/').pop() as string)).toBe(true)
    })

    it('returns the bytes of a binary answer untouched', async () => {
      fakeGh(`process.stdout.write(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0xfe]))`)
      expect([...(await ghApiIn(dir, env)(['api', 'x']))]).toEqual([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0xfe])
    })

    it('rejects with what the failure is, never with what gh said', async () => {
      fakeGh(`process.stderr.write('gh: Not Found (HTTP 404) https://api.github.com/repos/acme/app token ghp_secret\\n'); process.exit(1)`)
      const failure = await ghApiIn(dir, env)(['api', 'x']).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(ForgeFailure)
      expect((failure as ForgeFailure).kind).toBe('not-found')
      expect(JSON.stringify([(failure as Error).message, (failure as Error).stack?.split('\n')[0]])).not.toMatch(/acme|ghp_|github\.com/)
    })

    it('says gh is missing when it is not installed, and too large when the answer passes the limit', async () => {
      const failure = await ghApiIn(dir, { PATH: join(dir, 'nowhere') })(['api', 'x']).catch((error: unknown) => error)
      expect((failure as ForgeFailure).kind).toBe('gh-missing')
      fakeGh(`process.stdout.write('x'.repeat(5000))`)
      const big = await ghApiIn(dir, env)(['api', 'x'], 1000).catch((error: unknown) => error)
      expect((big as ForgeFailure).kind).toBe('too-large')
    })
  })

  describe('the run of a check', () => {
    it.each([
      ['https://github.com/acme/app/actions/runs/555/job/777', 555],
      ['https://github.com/acme/app/actions/runs/555', 555],
      ['https://GitHub.com/ACME/App/actions/runs/555/job/1/', 555]
    ])('is the run %s names', (url, run) => {
      expect(runOfUrl(url, REPOSITORY)).toBe(run)
    })

    it.each([
      ['no address', undefined],
      ['an address that is not text', 42],
      ['text that is no address', 'actions/runs/555'],
      ['another host', 'https://example.com/acme/app/actions/runs/555'],
      ['another owner', 'https://github.com/other/app/actions/runs/555'],
      ['another repository', 'https://github.com/acme/other/actions/runs/555'],
      ['http', 'http://github.com/acme/app/actions/runs/555'],
      ['a credential', 'https://user:pw@github.com/acme/app/actions/runs/555'],
      ['a port', 'https://github.com:444/acme/app/actions/runs/555'],
      ['a check that is no run', 'https://github.com/acme/app/runs/555'],
      ['a run that is no number', 'https://github.com/acme/app/actions/runs/abc'],
      ['a run with more digits than an id has', `https://github.com/acme/app/actions/runs/${'9'.repeat(16)}`],
      ['something after the job', 'https://github.com/acme/app/actions/runs/555/job/1/x'],
      ['an address that is too long', `https://github.com/acme/app/actions/runs/555?${'a'.repeat(600)}`]
    ])('is no run for %s', (_, url) => {
      expect(runOfUrl(url, REPOSITORY)).toBeNull()
    })
  })

  describe('the diff', () => {
    it('is read page by page until it is whole, and is truncated when GitHub lists fewer files than the pull request changes', async () => {
      const files = Array.from({ length: 250 }, (_, index) => `src/f${index}.ts`)
      const forge = scenario({ files })
      const read = await readDiff(forge.gh, REPOSITORY, 12, 250)
      expect(read === 'truncated' ? [] : read.map((file) => file.path)).toEqual(files)
      expect(forge.endpoints()).toEqual(['pulls/12/files?per_page=100&page=1', 'pulls/12/files?per_page=100&page=2', 'pulls/12/files?per_page=100&page=3'])
      expect(await readDiff(forge.gh, REPOSITORY, 12, 251)).toBe('truncated')
      expect(await readDiff(forge.gh, REPOSITORY, 12, 3001)).toBe('truncated')
      expect(await readDiff(forge.gh, REPOSITORY, 12, 0)).toEqual([])
    })
  })
})
