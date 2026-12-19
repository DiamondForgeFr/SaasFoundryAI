import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { declareStream, ensureStreamLabel, streamLabelDescription, undeclareStream } from '../../../lines/stream-declare'

// #1437 (FR-LINES-006) — what a stream line needs besides its branch: its manifest entry, and the label its tickets carry

describe('declareStream', () => {
  let root: string
  const manifestPath = () => path.join(root, '.saasfoundry.json')
  const write = (value: unknown, raw = false) => writeFile(manifestPath(), raw ? String(value) : `${JSON.stringify(value, null, 2)}\n`)
  const read = async () => JSON.parse(await readFile(manifestPath(), 'utf8')) as Record<string, unknown>

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'sf-stream-declare-'))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  it('adds the entry to a manifest that has no lines block, and keeps every other key', async () => {
    await write({ version: '1', projectName: 'p', workflow: { tool: 'github-projects', workingBranch: 'develop' }, language: { srs: 'en' } })

    const result = await declareStream(root, 'skylode', 'stream:skylode')

    expect(result).toEqual({ state: 'declared', message: null })
    expect(await read()).toEqual({
      version: '1',
      projectName: 'p',
      workflow: { tool: 'github-projects', workingBranch: 'develop', lines: { streams: [{ name: 'skylode', label: 'stream:skylode' }] } },
      language: { srs: 'en' }
    })
  })

  it('creates the workflow block when there is none', async () => {
    await write({ version: '1' })

    await declareStream(root, 'skylode', 'stream:skylode')

    expect(await read()).toEqual({ version: '1', workflow: { lines: { streams: [{ name: 'skylode', label: 'stream:skylode' }] } } })
  })

  it('appends to the streams that exist, and keeps sync, land and the milestones of the others', async () => {
    const lines = { sync: 'merge', land: 'rebase', streams: [{ name: 'api', label: 'stream:api', milestones: ['v2'] }] }
    await write({ workflow: { lines } })

    await declareStream(root, 'skylode', 'Skylode work')

    expect(await read()).toEqual({
      workflow: {
        lines: {
          sync: 'merge',
          land: 'rebase',
          streams: [
            { name: 'api', label: 'stream:api', milestones: ['v2'] },
            { name: 'skylode', label: 'Skylode work' }
          ]
        }
      }
    })
  })

  it('keeps an entry that is invalid, since it is not ours to repair', async () => {
    await write({ workflow: { lines: { streams: ['junk', { name: 'api' }] } } })

    await declareStream(root, 'skylode', 'stream:skylode')

    expect((await read()).workflow).toEqual({ lines: { streams: ['junk', { name: 'api' }, { name: 'skylode', label: 'stream:skylode' }] } })
  })

  it('does not write when the stream is declared with that label: the file stays byte for byte', async () => {
    const raw = '{"workflow":{"lines":{"streams":[{"name":"skylode","label":"stream:skylode"}]}}}'
    await write(raw, true)

    const result = await declareStream(root, 'skylode', 'stream:skylode')

    expect(result).toEqual({ state: 'already', message: null })
    expect(await readFile(manifestPath(), 'utf8')).toBe(raw)
  })

  it('leaves a stream declared with another label as it is, and fails with what it found', async () => {
    const raw = '{"workflow":{"lines":{"streams":[{"name":"skylode","label":"Sky"}]}}}'
    await write(raw, true)

    const result = await declareStream(root, 'skylode', 'stream:skylode')

    expect(result).toEqual({ state: 'failed', message: 'the stream "skylode" is already declared with the label "Sky"' })
    expect(await readFile(manifestPath(), 'utf8')).toBe(raw)
  })

  it.each([
    [{ workflow: 'nope' }, 'workflow in .saasfoundry.json is not an object'],
    [{ workflow: { lines: [] } }, 'workflow.lines in .saasfoundry.json is not an object'],
    [{ workflow: { lines: { streams: { skylode: true } } } }, 'workflow.lines.streams in .saasfoundry.json is not a list']
  ])('fails, and writes nothing, for a block that is not what the schema says: %j', async (manifest, message) => {
    await write(manifest)
    const before = await readFile(manifestPath(), 'utf8')

    const result = await declareStream(root, 'skylode', 'stream:skylode')

    expect(result).toEqual({ state: 'failed', message })
    expect(await readFile(manifestPath(), 'utf8')).toBe(before)
  })

  it('fails when there is no manifest, and creates none', async () => {
    const result = await declareStream(root, 'skylode', 'stream:skylode')

    expect(result.state).toBe('failed')
    expect(result.message).not.toBeNull()
    expect(await readdir(root)).toEqual([])
  })

  it('fails while another writer holds the manifest lock, and changes nothing', async () => {
    await write({ version: '1' })
    await writeFile(path.join(root, '.saasfoundry.agents.lock'), 'another writer')
    const before = await readFile(manifestPath(), 'utf8')

    const result = await declareStream(root, 'skylode', 'stream:skylode')

    expect(result.state).toBe('failed')
    expect(await readFile(manifestPath(), 'utf8')).toBe(before)
  })

  it('leaves no lock behind', async () => {
    await write({ version: '1' })

    await declareStream(root, 'skylode', 'stream:skylode')

    expect((await readdir(root)).sort()).toEqual(['.saasfoundry.json'])
  })
})

// #1440 — a stream that landed has no branch any more: its entry leaves the manifest of the checkout, which is not committed
describe('undeclareStream', () => {
  let root: string
  const manifestPath = () => path.join(root, '.saasfoundry.json')
  const write = (value: unknown, raw = false) => writeFile(manifestPath(), raw ? String(value) : `${JSON.stringify(value, null, 2)}\n`)
  const read = async () => JSON.parse(await readFile(manifestPath(), 'utf8')) as Record<string, unknown>

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'sf-stream-undeclare-'))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  it('removes the entry, and keeps the other streams, sync, land and every other key', async () => {
    await write({
      version: '1',
      workflow: {
        tool: 'github-projects',
        lines: {
          sync: 'merge',
          land: 'rebase',
          streams: [
            { name: 'api', label: 'stream:api', milestones: ['v2'] },
            { name: 'skylode', label: 'stream:skylode' }
          ]
        }
      },
      language: { srs: 'en' }
    })

    expect(await undeclareStream(root, 'skylode')).toEqual({ state: 'removed', message: null })

    expect(await read()).toEqual({
      version: '1',
      workflow: { tool: 'github-projects', lines: { sync: 'merge', land: 'rebase', streams: [{ name: 'api', label: 'stream:api', milestones: ['v2'] }] } },
      language: { srs: 'en' }
    })
  })

  it('leaves an empty list of streams when it was the only one', async () => {
    await write({ workflow: { lines: { streams: [{ name: 'skylode', label: 'stream:skylode' }] } } })

    await undeclareStream(root, 'skylode')

    expect(await read()).toEqual({ workflow: { lines: { streams: [] } } })
  })

  it.each([
    ['a stream that is not declared', { workflow: { lines: { streams: [{ name: 'api', label: 'stream:api' }] } } }],
    ['no streams', { workflow: { lines: {} } }],
    ['no lines', { workflow: {} }],
    ['no workflow', { version: '1' }]
  ])('says "absent" for %s, and leaves the file byte for byte', async (_name, manifest) => {
    await write(manifest)
    const before = await readFile(manifestPath(), 'utf8')

    expect(await undeclareStream(root, 'skylode')).toEqual({ state: 'absent', message: null })

    expect(await readFile(manifestPath(), 'utf8')).toBe(before)
  })

  it('fails, and changes nothing, on a manifest that is not JSON or that is missing', async () => {
    await write('{ nope', true)
    expect(await undeclareStream(root, 'skylode')).toMatchObject({ state: 'failed' })
    expect(await readFile(manifestPath(), 'utf8')).toBe('{ nope')

    await rm(manifestPath())
    expect(await undeclareStream(root, 'skylode')).toMatchObject({ state: 'failed' })
  })
})

describe('ensureStreamLabel', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'sf-stream-label-'))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  /** A workflow CLI that logs its arguments and answers as `script` says. */
  async function workflowCli(script: string): Promise<string> {
    const dir = path.join(root, '.claude/skills/sf-workflow')
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, 'workflow-cli.sh')
    await writeFile(file, `#!/bin/bash\nprintf '%s\\n' "$*" >> '${path.join(root, 'calls.log')}'\n${script}\n`)
    await chmod(file, 0o755)
    return file
  }
  const calls = async () => (await readFile(path.join(root, 'calls.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean)

  it('asks the ticket tool to ensure the label, with its description, and reads "created"', async () => {
    await workflowCli('echo created')

    const result = await ensureStreamLabel(root, 'skylode', 'stream:skylode')

    expect(result).toEqual({ state: 'created', message: null })
    expect(await calls()).toEqual([`label ensure stream:skylode --description ${streamLabelDescription('skylode')}`])
  })

  it('reads "already"', async () => {
    await workflowCli('echo already')

    expect(await ensureStreamLabel(root, 'skylode', 'stream:skylode')).toEqual({ state: 'already', message: null })
  })

  it('passes a label with spaces and punctuation as one argument', async () => {
    await workflowCli('echo created')

    await ensureStreamLabel(root, 'skylode', 'Sky lode; $(touch pwned) *')

    expect(await calls()).toEqual([`label ensure Sky lode; $(touch pwned) * --description Tickets of the skylode stream`])
    expect(await readdir(root)).not.toContain('pwned')
  })

  it('is skipped, with the reason, by a ticket tool that cannot create labels (exit 2)', async () => {
    await workflowCli(`echo "The 'jira' adapter does not implement labels yet." >&2\nexit 2`)

    expect(await ensureStreamLabel(root, 'skylode', 'stream:skylode')).toEqual({ state: 'skipped', message: "The 'jira' adapter does not implement labels yet." })
  })

  it('is skipped when the project has no workflow skill', async () => {
    const result = await ensureStreamLabel(root, 'skylode', 'stream:skylode')

    expect(result.state).toBe('skipped')
    expect(result.message).toContain('no workflow skill in this project')
  })

  it('fails with the first line of what the tool said when it exits 1', async () => {
    await workflowCli(`echo "Error: could not create the label: HTTP 403" >&2\necho "second line" >&2\nexit 1`)

    expect(await ensureStreamLabel(root, 'skylode', 'stream:skylode')).toEqual({ state: 'failed', message: 'Error: could not create the label: HTTP 403' })
  })

  it('fails when the tool answers something that is not the contract, rather than guess', async () => {
    await workflowCli('echo "label created, probably"')

    const result = await ensureStreamLabel(root, 'skylode', 'stream:skylode')

    expect(result.state).toBe('failed')
    expect(result.message).toContain('where created or already was expected')
  })

  it('fails when the tool answers nothing', async () => {
    await workflowCli('exit 0')

    expect((await ensureStreamLabel(root, 'skylode', 'stream:skylode')).state).toBe('failed')
  })

  it('fails when the tool does not answer in time, and says how long it waited', async () => {
    await workflowCli('sleep 30')

    const result = await ensureStreamLabel(root, 'skylode', 'stream:skylode', { timeoutMs: 300 })

    expect(result).toEqual({ state: 'failed', message: 'the ticket tool did not answer within 0.3 s' })
  })
})
