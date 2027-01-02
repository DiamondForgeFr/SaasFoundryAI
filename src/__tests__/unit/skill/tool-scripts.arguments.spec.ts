import { spawn } from 'child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { copyFile, mkdir, realpath, rm } from 'fs/promises'
import { createServer, type Server } from 'http'
import { AddressInfo } from 'net'
import { tmpdir } from 'os'
import path from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { hermeticPath } from '../../helpers/hermetic-path'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const TEMPLATES = path.join(REPO_ROOT, 'scaffolds/skills-templates')
const BASH = '/bin/bash'

jest.setTimeout(60_000)

// #1666 — the scripts of Atlassian, Figma and Context7 pasted their arguments between the quotes of a `python3 -c`: an apostrophe broke the command, and a
// crafted text ran as Python on the machine of the developer. Every request here goes to a server of this machine, and every credential is a placeholder.

/** What a shell, Python, JSON, curl (`[1-3]`, `{a,b}`) and a URL could each misread. */
const TEXT = ' it\'s "quoted" \\ back\\nslash\nsecond line $(touch marker) `touch marker` $HOME ${HOME} é à ü 漢 %41 a+b &x=1 ?y #z [1-3] {a,b} <p>c</p> ; end '
/** The former scripts ran this one: it closes the Python string, runs a command, and opens the string again. */
const CRAFTED = `a'+str(__import__("os").system("touch marker"))+'b`
/** The commands that pasted their arguments into Python. */
const PASTED = [
  'atlassian jira search',
  'atlassian jira create',
  'atlassian jira comment',
  'atlassian confluence search',
  'atlassian confluence create',
  'atlassian confluence update',
  'figma file-nodes',
  'figma images',
  'context7 search',
  'context7 docs'
]

interface Call {
  method: string
  /** The decoded segments of the path. */
  path: string[]
  query?: Record<string, string>
  body?: unknown
}

interface Case {
  name: string
  args: (text: string) => string[]
  expected: (text: string) => Call[]
}

interface Tool {
  name: string
  template: string
  env?: Record<string, string>
  cases: Case[]
}

const get = (segments: string[], query: Record<string, string> = {}): Call => ({ method: 'GET', path: segments, query })
const send = (method: string, segments: string[], body: unknown): Call => ({ method, path: segments, query: {}, body })
const richText = (text: string) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
const storage = (value: string) => ({ representation: 'storage', value })

const jira = (...segments: string[]): string[] => ['ex', 'jira', 'dummy-cloud', 'rest', 'api', '3', ...segments]
const confluence = (...segments: string[]): string[] => ['ex', 'confluence', 'dummy-cloud', 'api', 'v2', ...segments]
/** A query of Linear whose strings are these texts: GraphQL reads the escapes of JSON. */
const linear = (...parts: string[]): Call => send('POST', ['graphql'], { query: expect.stringMatching(new RegExp(parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]*'))) })

/** A command that only reads, with the text as its one ID. */
const reads = (name: string, args: string[], expected: (text: string) => Call): Case => ({ name, args: (text) => [...args, text], expected: (text) => [expected(text)] })

const TOOLS: Tool[] = [
  {
    name: 'atlassian',
    template: 'optional/sf-tool-atlassian/atlassian-cli.sh',
    env: { ATLASSIAN_EMAIL: 'dev@example.com', ATLASSIAN_API_TOKEN: 'dummy-token-not-a-secret', ATLASSIAN_CLOUD_ID: 'dummy-cloud' },
    cases: [
      { name: 'jira search', args: (t) => ['jira', 'search', t, t], expected: (t) => [get(jira('search'), { jql: t, maxResults: t })] },
      {
        name: 'jira create',
        args: (t) => ['jira', 'create', t, t, t, '--desc', t],
        expected: (t) => [send('POST', jira('issue'), { fields: { project: { key: t }, issuetype: { name: t }, summary: t, description: richText(t) } })]
      },
      {
        name: 'jira create without a description',
        args: (t) => ['jira', 'create', 'SW', 'Task', t],
        expected: (t) => [send('POST', jira('issue'), { fields: { project: { key: 'SW' }, issuetype: { name: 'Task' }, summary: t } })]
      },
      { name: 'jira comment', args: (t) => ['jira', 'comment', t, t], expected: (t) => [send('POST', jira('issue', t, 'comment'), { body: richText(t) })] },
      { name: 'jira edit', args: (t) => ['jira', 'edit', t, JSON.stringify({ summary: t })], expected: (t) => [send('PUT', jira('issue', t), { fields: { summary: t } })] },
      { name: 'jira transition', args: (t) => ['jira', 'transition', t, t], expected: (t) => [send('POST', jira('issue', t, 'transitions'), { transition: { id: t } })] },
      { name: 'jira worklog', args: (t) => ['jira', 'worklog', t, t], expected: (t) => [send('POST', jira('issue', t, 'worklog'), { timeSpent: t })] },
      reads('jira issue', ['jira', 'issue'], (t) => get(jira('issue', t), { expand: 'renderedFields' })),
      reads('jira transitions', ['jira', 'transitions'], (t) => get(jira('issue', t, 'transitions'))),
      reads('confluence search', ['confluence', 'search'], (t) => get(['ex', 'confluence', 'dummy-cloud', 'rest', 'api', 'content', 'search'], { cql: t, limit: '25' })),
      {
        name: 'confluence create',
        args: (t) => ['confluence', 'create', t, t, t],
        expected: (t) => [send('POST', confluence('pages'), { spaceId: t, title: t, body: storage(t), status: 'current' })]
      },
      {
        name: 'confluence update',
        args: (t) => ['confluence', 'update', t, '7', t, t],
        expected: (t) => [send('PUT', confluence('pages', t), { id: t, version: { number: 7 }, title: t, body: storage(t), status: 'current' })]
      },
      reads('confluence pages', ['confluence', 'pages'], (t) => get(confluence('spaces', t, 'pages'), { limit: '50' })),
      reads('confluence page', ['confluence', 'page'], (t) => get(confluence('pages', t), { 'body-format': 'atlas_doc_format' })),
      reads('confluence comments', ['confluence', 'comments'], (t) => get(confluence('pages', t, 'footer-comments'), { limit: '25' }))
    ]
  },
  {
    name: 'figma',
    template: 'optional/sf-tool-figma/figma-cli.sh',
    env: { FIGMA_API_TOKEN: 'dummy-token-not-a-secret' },
    cases: [
      { name: 'file-nodes', args: (t) => ['file-nodes', t, t], expected: (t) => [get(['v1', 'files', t, 'nodes'], { ids: t })] },
      { name: 'images', args: (t) => ['images', t, t, t, t], expected: (t) => [get(['v1', 'images', t], { ids: t, format: t, scale: t })] },
      { name: 'images with its defaults', args: (t) => ['images', 'KEY', t], expected: (t) => [get(['v1', 'images', 'KEY'], { ids: t, format: 'png', scale: '2' })] },
      { name: 'add-comment', args: (t) => ['add-comment', t, t], expected: (t) => [send('POST', ['v1', 'files', t, 'comments'], { message: t })] },
      reads('file', ['file'], (t) => get(['v1', 'files', t], { depth: '2' })),
      reads('image-fills', ['image-fills'], (t) => get(['v1', 'files', t, 'images'])),
      reads('components', ['components'], (t) => get(['v1', 'files', t, 'components'])),
      reads('component-sets', ['component-sets'], (t) => get(['v1', 'files', t, 'component_sets'])),
      reads('styles', ['styles'], (t) => get(['v1', 'files', t, 'styles'])),
      reads('team-components', ['team-components'], (t) => get(['v1', 'teams', t, 'components'])),
      reads('team-styles', ['team-styles'], (t) => get(['v1', 'teams', t, 'styles'])),
      reads('team-projects', ['team-projects'], (t) => get(['v1', 'teams', t, 'projects'])),
      reads('project-files', ['project-files'], (t) => get(['v1', 'projects', t, 'files'])),
      reads('comments', ['comments'], (t) => get(['v1', 'files', t, 'comments'])),
      reads('variables', ['variables'], (t) => get(['v1', 'files', t, 'variables', 'local'])),
      reads('variable-collections', ['variable-collections'], (t) => get(['v1', 'files', t, 'variables', 'local'])),
      reads('versions', ['versions'], (t) => get(['v1', 'files', t, 'versions']))
    ]
  },
  {
    name: 'context7',
    template: 'optional/sf-tool-context7/context7-cli.sh',
    cases: [
      reads('search', ['search'], (t) => get(['api', 'v1', 'search'], { query: t })),
      // The slash of `owner/repo` stays one.
      { name: 'docs', args: (t) => ['docs', `/owner/${t}`, t], expected: (t) => [get(['api', 'v1', 'owner', ...t.split('/')], { topic: t })] }
    ]
  },
  {
    name: 'notion',
    template: 'tools/notion/notion-cli.sh',
    env: { NOTION_API_TOKEN: 'dummy-token-not-a-secret' },
    cases: [
      { name: 'search', args: (t) => ['search', t], expected: (t) => [send('POST', ['v1', 'search'], { query: t, page_size: 20 })] },
      {
        name: 'create-page',
        args: (t) => ['create-page', t, t, t],
        expected: (t) => [
          send('POST', ['v1', 'pages'], {
            parent: { page_id: t },
            properties: { title: [{ text: { content: t } }] },
            children: [{ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: t } }] } }]
          })
        ]
      },
      { name: 'update-page', args: (t) => ['update-page', t, JSON.stringify({ a: t })], expected: (t) => [send('PATCH', ['v1', 'pages', t], { properties: { a: t } })] },
      { name: 'query-database', args: (t) => ['query-database', t, JSON.stringify({ a: t })], expected: (t) => [send('POST', ['v1', 'databases', t, 'query'], { a: t })] },
      { name: 'query-database without a filter', args: (t) => ['query-database', t], expected: (t) => [send('POST', ['v1', 'databases', t, 'query'], {})] },
      { name: 'add-comment', args: (t) => ['add-comment', t, t], expected: (t) => [send('POST', ['v1', 'comments'], { parent: { page_id: t }, rich_text: [{ text: { content: t } }] })] },
      { name: 'archive-page', args: (t) => ['archive-page', t], expected: (t) => [send('PATCH', ['v1', 'pages', t], { archived: true })] },
      reads('page', ['page'], (t) => get(['v1', 'pages', t])),
      reads('page-content', ['page-content'], (t) => get(['v1', 'blocks', t, 'children'], { page_size: '100' })),
      reads('database', ['database'], (t) => get(['v1', 'databases', t])),
      reads('comments', ['comments'], (t) => get(['v1', 'comments'], { block_id: t }))
    ]
  },
  {
    name: 'linear',
    template: 'tools/linear/linear-cli.sh',
    env: { LINEAR_API_TOKEN: 'dummy-token-not-a-secret', LINEAR_TEAM_ID: 'dummy-team' },
    cases: [
      { name: 'create-issue', args: (t) => ['create-issue', t, t], expected: (t) => [linear(`title: ${JSON.stringify(t)}\n`, `description: ${JSON.stringify(t)}\n`)] },
      {
        name: 'create-sub-issue',
        args: (t) => ['create-sub-issue', t, t],
        expected: (t) => [linear(`issue(id: ${JSON.stringify(t)}) {`), linear(`title: ${JSON.stringify(t)}\n`, 'parentId: "parent"\n')]
      },
      // The status is looked up by its name among the states the API gives.
      { name: 'update-status', args: (t) => ['update-status', t, t], expected: (t) => [linear('team(id: "dummy-team")'), linear(`issueUpdate(id: ${JSON.stringify(t)}, `, 'stateId: "state"')] },
      { name: 'status', args: (t) => ['status', t], expected: (t) => [linear(`issue(id: ${JSON.stringify(t)}) {`)] },
      { name: 'list', args: (t) => ['list', t], expected: (t) => [linear(`name: { eq: ${JSON.stringify(t)} }`)] }
    ]
  }
]

const received: Call[] = []
let server: Server
let base = ''
/** The text the commands are given, which Linear must find among its states. */
let status = ''

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => (body += String(chunk)))
    request.on('end', () => {
      const [pathname, query = ''] = (request.url ?? '').split('?')
      received.push({
        method: request.method ?? '',
        path: pathname.slice(1).split('/').map(decodeURIComponent),
        query: Object.fromEntries(new URLSearchParams(query)),
        ...(body ? { body: JSON.parse(body) as unknown } : {})
      })
      const issue = { id: 'parent', identifier: 'ABC-2', url: 'u', title: 't', state: { name: 'Todo' } }
      const states = { nodes: [{ id: 'state', name: status }] }
      response.end(JSON.stringify({ data: { issueCreate: { success: true, issue }, issueUpdate: { success: true }, issue, team: { states }, issues: { nodes: [] } } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})
afterAll(() => new Promise((resolve) => server.close(resolve)))
beforeEach(() => received.splice(0))
afterEach(async () => {
  if (base) await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  base = ''
})

const RUN_LIMIT_MS = 20_000

/** Runs a script from a folder of its own, where a payload would leave its `marker`. Its curl is the real one, sent to the server above. */
async function run(tool: Tool, args: string[]): Promise<{ code: number; stdout: string; stderr: string; ran: boolean }> {
  base = await realpath(mkdtempSync(path.join(tmpdir(), 'sf-tool-arguments-')))
  const [project, bin, skill] = ['project', 'bin', 'skill'].map((name) => path.join(base, name))
  for (const folder of [project, bin, skill]) await mkdir(folder)
  const cli = path.join(skill, path.basename(tool.template))
  await copyFile(path.join(TEMPLATES, tool.template), cli)
  const pairs = Object.entries(tool.env ?? {}).map(([key, value]) => `${key}=${value}\n`)
  if (pairs.length > 0) writeFileSync(path.join(skill, '.env'), pairs.join(''))

  const curl = execFileSync('/usr/bin/which', ['curl'], { encoding: 'utf8' }).trim()
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  const lines = [
    '#!/bin/bash',
    'for arg in "$@"; do',
    `  case "$arg" in https://*) arg="${local}\${arg#https://*/}" ;; esac`,
    '  args+=("$arg")',
    'done',
    `exec "${curl}" -q --max-time 10 "\${args[@]}"`,
    ''
  ]
  writeFileSync(path.join(bin, 'curl'), lines.join('\n'))
  chmodSync(path.join(bin, 'curl'), 0o755)

  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) if (/^(ATLASSIAN|FIGMA|NOTION|LINEAR)_|_proxy$/i.test(key)) delete env[key]
  Object.assign(env, { HOME: base, PATH: `${bin}:${hermeticPath(process.env.PATH)}`, NO_COLOR: '1' })
  return new Promise((resolve, reject) => {
    const child = spawn(BASH, [cli, ...args], { cwd: project, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let late = false
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += String(chunk)))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += String(chunk)))
    const limit = setTimeout(() => {
      late = true
      if (child.pid) process.kill(-child.pid, 'SIGKILL')
    }, RUN_LIMIT_MS)
    child.on('error', (error) => {
      clearTimeout(limit)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(limit)
      if (late) reject(new Error(`${path.basename(cli)} ${args[0]} was still running after ${RUN_LIMIT_MS} ms`))
      else resolve({ code: code ?? 1, stdout, stderr, ran: existsSync(path.join(project, 'marker')) })
    })
  })
}

describe.each(TOOLS.map((tool) => [path.basename(tool.template), tool] as const))('%s', (_script, tool) => {
  const pasted = tool.cases.filter(({ name }) => PASTED.includes(`${tool.name} ${name}`))

  it.each([...tool.cases.map((one) => [one.name, 'any text', TEXT, one] as const), ...pasted.map((one) => [one.name, 'a text that closes a Python string', CRAFTED, one] as const)])(
    '%s sends %s unchanged, and runs nothing of it',
    async (_name, _case, text, one) => {
      status = text

      const result = await run(tool, one.args(text))

      expect(result).toMatchObject({ ran: false, code: 0, stderr: '' })
      expect(received).toEqual(one.expected(text))
    }
  )
})

const tool = (name: string): Tool => TOOLS.find((one) => one.name === name) as Tool

describe('what is not the data a command expects', () => {
  it.each([
    ['a page version that is no number', 'atlassian', ['confluence', 'update', '1', CRAFTED, 'Title', '<p>x</p>'], 'the version of the page must be a whole number'],
    ['fields that are not JSON', 'atlassian', ['jira', 'edit', 'SW-1', "it's"], 'the fields are not valid JSON'],
    ['fields that add to the request', 'atlassian', ['jira', 'edit', 'SW-1', '{},"update":{}'], 'the fields are not valid JSON'],
    // curl reads the file a body names after an @
    ['a filter that names a file', 'notion', ['query-database', '1', '@/etc/hosts'], 'the filter is not valid JSON']
  ])('%s is refused, and nothing is sent', async (_case, name, args, message) => {
    const result = await run(tool(name), args)

    expect(result).toMatchObject({ ran: false, code: 1 })
    expect(result.stderr).toContain(message)
    expect(received).toEqual([])
  })

  // A plain ID is not encoded, and a letter with an accent sits between `a` and `z` in some locales.
  it.each(['KEY', 'é', 'aéz', '漢', 'a b', 'a/b'])('the ID `%s` reaches the API as it is', async (id) => {
    expect(await run(tool('figma'), ['image-fills', id])).toMatchObject({ code: 0, stderr: '' })
    expect(received).toEqual([get(['v1', 'files', id, 'images'])])
  })

  it('figma parse-url writes JSON whatever the URL holds', async () => {
    const plain = await run(tool('figma'), ['parse-url', 'https://figma.com/design/KEY/Name?node-id=1-2'])
    expect(plain).toMatchObject({ code: 0, stdout: '{"fileKey":"KEY","nodeId":"1:2"}\n' })
    await rm(base, { recursive: true, force: true })

    const odd = await run(tool('figma'), ['parse-url', 'https://figma.com/design/a"b\'c\\d/Name'])
    expect(JSON.parse(odd.stdout)).toEqual({ fileKey: 'a"b\'c\\d', nodeId: '' })
  })
})

/**
 * The places of a shell script where the shell writes into the source code of Python or Node: a `$` or a backtick it expands in the word after `python3 -c` or
 * `node -e`, or in a heredoc whose delimiter is not quoted and that the interpreter runs.
 */
function expandedSources(script: string): string[] {
  const found: string[] = []
  const report = (at: number): void => {
    const lines = script.slice(0, at).split('\n')
    found.push(`${lines.length}: ${script.split('\n')[lines.length - 1].trim()}`)
  }
  const expands = (at: number): boolean => script[at] === '`' || (script[at] === '$' && /[\w{(@*#?!$-]/.test(script[at + 1] ?? ''))
  const isComment = (at: number): boolean => /^\s*#/.test(script.slice(script.lastIndexOf('\n', at - 1) + 1, at + 1))

  for (const match of script.matchAll(/\b(?:python[\d.]*|node)(?:\s+-\w+)*?\s+(?:-\w*[cep]|--eval|--print)\s+/g)) {
    if (isComment(match.index)) continue
    let quote = ''
    for (let at = match.index + match[0].length; at < script.length; at++) {
      const char = script[at]
      if (quote === "'") {
        if (char === "'") quote = ''
      } else if (char === '\\') at++
      else if (expands(at)) {
        report(at)
        break
      } else if (quote) {
        if (char === quote) quote = ''
      } else if (char === '"' || char === "'") quote = char
      else if (/[\s;|&)]/.test(char)) break
    }
  }
  for (const match of script.matchAll(/\b(?:python[\d.]*|node)(?:\s+-\w*)*\s*<<-?\s*([A-Za-z_]\w*)[^\n]*\n/g)) {
    if (isComment(match.index)) continue
    const start = match.index + match[0].length
    const end = script.slice(start).search(new RegExp(`^\\t*${match[1]}$`, 'm'))
    for (let at = start; at < (end < 0 ? script.length : start + end); at++) {
      if (script[at] === '\\') at++
      else if (expands(at)) {
        report(at)
        break
      }
    }
  }
  return found
}

describe('no deposited script lets the shell write into the source code of Python or Node', () => {
  const scripts = ['scaffolds', '.claude/skills', '.agents/skills'].flatMap((folder) =>
    readdirSync(path.join(REPO_ROOT, folder), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.sh') && !file.includes('node_modules'))
      .map((file) => path.join(folder, file))
  )

  it('in this repository', () => {
    for (const { template } of TOOLS) expect(scripts).toContain(path.join('scaffolds/skills-templates', template))

    expect(scripts.flatMap((file) => expandedSources(readFileSync(path.join(REPO_ROOT, file), 'utf8')).map((place) => `${file}:${place}`))).toEqual([])
  })

  it.each([
    ['an argument between single quotes', `python3 -c "print('$1')"`],
    ['a variable in braces', 'python3 -c "print(\'${NAME}\')"'],
    ['a command', `python3 -c "print('$(date)')"`],
    ['backticks', 'python3 -c "print(\'`date`\')"'],
    ['the whole source', 'python3 -c "$SOURCE"'],
    ['the whole source out of quotes', 'python3 -c $SOURCE'],
    ['a variable between two quoted parts', `python3 -c 'print("'"$1"'")'`],
    ['a later line', `X=$(python3 -c "\nimport json\nprint('$1')")`],
    ['another option before', `python3 -I -c "print('$1')"`],
    ['Node', `node -e "console.log('$1')"`],
    ['a heredoc', "python3 - <<PY\nprint('$1')\nPY"]
  ])('the check refuses %s', (_case, script) => {
    expect(expandedSources(script)).toHaveLength(1)
  })

  it.each([
    ['an argument after the source', `python3 -c 'import sys; print(sys.argv[1])' "$1"`],
    ['an argument after a source in double quotes', 'python3 -c "import sys; print(f\\"{sys.argv[1]}\\")" "$1"'],
    ['a dollar the shell leaves alone', `python3 -c "import re; re.search('a$', 'b')"`],
    ['an escaped dollar', 'python3 -c "print(\'\\$1\')"'],
    ['a quoted heredoc', `NAME="$1" python3 - <<'PY'\nprint('$1')\nPY`],
    ['a heredoc that is data', 'node "$DIR/x.js" <<EOF\n{"a": $A}\nEOF'],
    ['a comment', `# never python3 -c "print('$1')"`]
  ])('the check accepts %s', (_case, script) => {
    expect(expandedSources(script)).toEqual([])
  })
})
