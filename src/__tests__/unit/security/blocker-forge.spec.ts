import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describeFailure, ForgeFailure, ghApiIn, jobOfUrl, readDiff, readFileAt, readJobAttempt, readMergeBase, runOfUrl, type GhApi } from '../../../security/blocker/forge'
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
      // gh 2.106 and later refuse to print a log that holds terminal escape sequences unless told to (#1525)
      [{}, 'the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway', 'escape-sequences'],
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

  describe('a job, the merge base and a file at a commit (review of #1541)', () => {
    const answering = (answers: Record<string, unknown>): { gh: GhApi; asked: string[] } => {
      const asked: string[] = []
      const gh: GhApi = async (args) => {
        const path = args[3].replace('repos/acme/app/', '')
        asked.push(path)
        const answer = answers[path]
        if (answer === undefined) throw new ForgeFailure('not-found')
        return Buffer.from(JSON.stringify(answer))
      }
      return { gh, asked }
    }
    const file = (text: string, extra: Record<string, unknown> = {}) => ({
      type: 'file',
      encoding: 'base64',
      size: Buffer.byteLength(text),
      sha: 'f'.repeat(40),
      content: Buffer.from(text).toString('base64'),
      ...extra
    })

    it('reads the attempt of a job of the run, and nothing else of the job: no log', async () => {
      const { gh, asked } = answering({ 'actions/jobs/777': { id: 777, run_id: 555, run_attempt: 3 } })
      expect(await readJobAttempt(gh, REPOSITORY, 777, 555)).toBe(3)
      expect(asked).toEqual(['actions/jobs/777'])
      for (const body of [
        { id: 778, run_id: 555, run_attempt: 1 },
        { id: 777, run_id: 556, run_attempt: 1 },
        { id: 777, run_id: 555, run_attempt: 0 },
        { id: 777, run_id: 555 },
        { id: 777, run_id: 555, run_attempt: '1' }
      ]) {
        await expect(readJobAttempt(answering({ 'actions/jobs/777': body }).gh, REPOSITORY, 777, 555)).rejects.toMatchObject({ kind: 'forge-error' })
      }
    })

    it('reads the merge base of the pull request from its base and head, and nothing that is not a commit id', async () => {
      const base = 'b'.repeat(40)
      const head = 'a'.repeat(40)
      const { gh, asked } = answering({ [`compare/${base}...${head}?per_page=1&page=1`]: { merge_base_commit: { sha: 'c'.repeat(40) } } })
      expect(await readMergeBase(gh, REPOSITORY, base, head)).toBe('c'.repeat(40))
      expect(asked).toEqual([`compare/${base}...${head}?per_page=1&page=1`])
      for (const body of [
        {},
        { merge_base_commit: null },
        { merge_base_commit: { sha: 'main' } },
        { merge_base_commit: { sha: 'c'.repeat(39) } },
        { merge_base_commit: { sha: `${'c'.repeat(39)}/` } }
      ]) {
        await expect(readMergeBase(answering({ [`compare/${base}...${head}?per_page=1&page=1`]: body }).gh, REPOSITORY, base, head)).rejects.toMatchObject({ kind: 'forge-error' })
      }
    })

    it('reads a file at a commit, inline when GitHub gives it and by its blob when it does not, each segment of the path encoded', async () => {
      const commit = 'c'.repeat(40)
      const { gh, asked } = answering({
        [`contents/web%20app/package-lock.json?ref=${commit}`]: file('{"a":1}'),
        [`contents/big/lock.json?ref=${commit}`]: file('', { size: 5, encoding: 'none', content: '' }),
        [`git/blobs/${'f'.repeat(40)}`]: { encoding: 'base64', size: 5, content: Buffer.from('hello').toString('base64') }
      })
      expect(await readFileAt(gh, REPOSITORY, 'web app/package-lock.json', commit, 1000)).toEqual({ ok: true, data: Buffer.from('{"a":1}') })
      expect(await readFileAt(gh, REPOSITORY, 'big/lock.json', commit, 1000)).toEqual({ ok: true, data: Buffer.from('hello') })
      expect(asked).toEqual([`contents/web%20app/package-lock.json?ref=${commit}`, `contents/big/lock.json?ref=${commit}`, `git/blobs/${'f'.repeat(40)}`])
    })

    it('says a file is missing when the commit has none, and too large before it reads a byte of it', async () => {
      const commit = 'c'.repeat(40)
      const { gh, asked } = answering({ [`contents/huge.json?ref=${commit}`]: file('', { size: 9_000_000, content: '' }) })
      expect(await readFileAt(gh, REPOSITORY, 'none.json', commit, 1000)).toEqual({ ok: false, reason: 'missing' })
      expect(await readFileAt(gh, REPOSITORY, 'huge.json', commit, 1000)).toEqual({ ok: false, reason: 'too-large' })
      expect(asked).toEqual([`contents/none.json?ref=${commit}`, `contents/huge.json?ref=${commit}`])
    })

    it('does not read a path that leaves the repository, a commit that is not an id, or an answer that is not the file it says', async () => {
      const commit = 'c'.repeat(40)
      const { gh, asked } = answering({
        [`contents/dir?ref=${commit}`]: { type: 'dir', size: 0 },
        [`contents/lie.json?ref=${commit}`]: file('abc', { size: 4 }),
        [`contents/bad64.json?ref=${commit}`]: file('abc', { content: '!!!!' }),
        [`contents/blob.json?ref=${commit}`]: file('', { size: 3, encoding: 'none', content: '', sha: 'e'.repeat(40) }),
        [`git/blobs/${'e'.repeat(40)}`]: { encoding: 'base64', size: 9, content: Buffer.from('abc').toString('base64') }
      })
      for (const path of ['../x', 'a/../x', './x', 'a//b', '/abs', 'a/', '']) expect([path, await readFileAt(gh, REPOSITORY, path, commit, 1000)]).toEqual([path, { ok: false, reason: 'unreadable' }])
      for (const ref of ['main', 'c'.repeat(39), `${commit}?x=1`, '']) expect(await readFileAt(gh, REPOSITORY, 'lie.json', ref, 1000)).toEqual({ ok: false, reason: 'unreadable' })
      expect(asked).toEqual([])
      expect(await readFileAt(gh, REPOSITORY, 'dir', commit, 1000)).toEqual({ ok: false, reason: 'unreadable' })
      expect(await readFileAt(gh, REPOSITORY, 'lie.json', commit, 1000)).toEqual({ ok: false, reason: 'unreadable' })
      expect(await readFileAt(gh, REPOSITORY, 'bad64.json', commit, 1000)).toEqual({ ok: false, reason: 'unreadable' })
      expect(await readFileAt(gh, REPOSITORY, 'blob.json', commit, 1000)).toEqual({ ok: false, reason: 'unreadable' })
    })

    it('names the job as well as the run in the address of a check, and no job for an address that names none', () => {
      expect(jobOfUrl('https://github.com/acme/app/actions/runs/555/job/777', REPOSITORY)).toEqual({ runId: 555, jobId: 777 })
      expect(jobOfUrl('https://github.com/acme/app/actions/runs/555', REPOSITORY)).toEqual({ runId: 555, jobId: null })
      expect(jobOfUrl('https://github.com/other/app/actions/runs/555/job/777', REPOSITORY)).toBeNull()
    })
  })
})
