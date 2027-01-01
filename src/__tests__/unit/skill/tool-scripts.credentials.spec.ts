import { spawn } from 'child_process'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { copyFile, mkdir, realpath, rm } from 'fs/promises'
import { createServer, type IncomingHttpHeaders } from 'http'
import { AddressInfo } from 'net'
import { tmpdir } from 'os'
import path from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { hermeticPath } from '../../helpers/hermetic-path'

const TEMPLATES = path.resolve(__dirname, '../../../../scaffolds/skills-templates')
const BASH = '/bin/bash'

jest.setTimeout(60_000)

// #1585 — the scripts of Atlassian, Figma, Notion and Linear passed their token to `curl` as an argument, where every process of the machine reads it, and
// ran their credentials file with `source`. Every value here is a placeholder, and `curl` is a stub: no request leaves the machine.
const TOKEN = 'dummy-token-not-a-secret'
const EMAIL = 'dev@example.com'

interface Tool {
  name: string
  template: string
  token: string
  /** Every credential the script reads, with a placeholder. */
  values: Record<string, string>
  /** The option curl must receive on its stdin, for a token. */
  option: (token: string) => string
  /** What the API then receives, for a token. */
  header: (token: string) => [string, string]
  /** Every command that calls the API, with the number of its requests. */
  commands: [string[], number?][]
  /** A command that sends a body, and the request the API must receive. */
  write: { args: string[]; method: string; url: string; body: unknown }
}

const TOOLS: Tool[] = [
  {
    name: 'atlassian',
    template: 'optional/sf-tool-atlassian/atlassian-cli.sh',
    token: 'ATLASSIAN_API_TOKEN',
    values: { ATLASSIAN_EMAIL: EMAIL, ATLASSIAN_API_TOKEN: TOKEN, ATLASSIAN_CLOUD_ID: 'dummy-cloud' },
    option: (token) => `user = "${EMAIL}:${token}"`,
    header: (token) => ['authorization', `Basic ${Buffer.from(`${EMAIL}:${token}`).toString('base64')}`],
    commands: [
      [['jira', 'projects']],
      [['jira', 'issue', 'SW-1']],
      [['jira', 'search', 'project = SW']],
      [['jira', 'create', 'SW', 'Task', 'Title', '--desc', 'Text']],
      [['jira', 'edit', 'SW-1', '{"summary":"x"}']],
      [['jira', 'transitions', 'SW-1']],
      [['jira', 'transition', 'SW-1', '31']],
      [['jira', 'comment', 'SW-1', 'Text']],
      [['jira', 'worklog', 'SW-1', '2h']],
      [['confluence', 'spaces']],
      [['confluence', 'pages', '1']],
      [['confluence', 'page', '1']],
      [['confluence', 'search', 'text ~ 1']],
      [['confluence', 'create', '1', 'Title', '<p>x</p>']],
      [['confluence', 'update', '1', '2', 'Title', '<p>x</p>']],
      [['confluence', 'comments', '1']]
    ],
    write: { args: ['jira', 'edit', 'SW-1', '{"summary":"a \\"b\\""}'], method: 'PUT', url: '/ex/jira/dummy-cloud/rest/api/3/issue/SW-1', body: { fields: { summary: 'a "b"' } } }
  },
  {
    name: 'figma',
    template: 'optional/sf-tool-figma/figma-cli.sh',
    token: 'FIGMA_API_TOKEN',
    values: { FIGMA_API_TOKEN: TOKEN },
    option: (token) => `header = "X-Figma-Token: ${token}"`,
    header: (token) => ['x-figma-token', token],
    commands: [
      [['me']],
      [['file', 'KEY']],
      [['file-nodes', 'KEY', '1:2']],
      [['images', 'KEY', '1:2']],
      [['image-fills', 'KEY']],
      [['components', 'KEY']],
      [['component-sets', 'KEY']],
      [['styles', 'KEY']],
      [['team-components', '1']],
      [['team-styles', '1']],
      [['team-projects', '1']],
      [['project-files', '1']],
      [['comments', 'KEY']],
      [['add-comment', 'KEY', 'Text']],
      [['variables', 'KEY']],
      [['variable-collections', 'KEY']],
      [['versions', 'KEY']]
    ],
    write: { args: ['add-comment', 'KEY', 'Text'], method: 'POST', url: '/v1/files/KEY/comments', body: { message: 'Text' } }
  },
  {
    name: 'notion',
    template: 'tools/notion/notion-cli.sh',
    token: 'NOTION_API_TOKEN',
    values: { NOTION_API_TOKEN: TOKEN, NOTION_API_VERSION: '2022-06-28' },
    option: (token) => `header = "Authorization: Bearer ${token}"`,
    header: (token) => ['authorization', `Bearer ${token}`],
    commands: [
      [['search', 'x']],
      [['page', '1']],
      [['page-content', '1']],
      [['create-page', '1', 'Title', 'Text']],
      [['update-page', '1', '{}']],
      [['archive-page', '1']],
      [['database', '1']],
      [['query-database', '1']],
      [['create-database', '1', 'Title', '{}']],
      [['comments', '1']],
      [['add-comment', '1', 'Text']],
      [['users']],
      [['me']]
    ],
    write: { args: ['archive-page', '1'], method: 'PATCH', url: '/v1/pages/1', body: { archived: true } }
  },
  {
    name: 'linear',
    template: 'tools/linear/linear-cli.sh',
    token: 'LINEAR_API_TOKEN',
    values: { LINEAR_API_TOKEN: TOKEN, LINEAR_TEAM_ID: 'dummy-team' },
    option: (token) => `header = "Authorization: ${token}"`,
    header: (token) => ['authorization', token],
    commands: [[['create-issue', 'Title', 'Text']], [['create-sub-issue', 'ABC-1', 'Title'], 2], [['update-status', 'ABC-1', 'Done'], 2], [['status', 'ABC-1']], [['list']], [['list', 'Done']]],
    write: { args: ['status', 'ABC-1'], method: 'POST', url: '/graphql', body: { query: expect.stringContaining('issue(id: "ABC-1")') } }
  }
]

/** One answer that satisfies every command: the Atlassian, Figma and Notion ones read lists, the Linear ones its own fields. */
const ANSWER = JSON.stringify({
  data: {
    issueCreate: { success: true, issue: { id: 'i', identifier: 'ABC-2', url: 'u', title: 't' } },
    issueUpdate: { success: true },
    issue: { id: 'i', title: 't', state: { name: 'Todo' } },
    team: { states: { nodes: [{ id: 's', name: 'Done' }] } },
    issues: { nodes: [] }
  }
})

interface Sandbox {
  project: string
  home: string
  bin: string
  log: string
  cli: string
  tool: Tool
}

let base = ''
afterEach(async () => {
  if (base) await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  base = ''
})

/**
 * A stub never has the folder of the stubs on its PATH: a `grep` stub that runs `grep` would start itself without end. Under an exported SHELLOPTS it would
 * also take the `set -euo pipefail` of the script for its own.
 */
const stub = (file: string, lines: string[]): void => {
  writeFileSync(file, ['#!/bin/bash', 'set +e +u +o pipefail', `PATH="${hermeticPath('/usr/bin:/bin')}"`, ...lines, ''].join('\n'))
  chmodSync(file, 0o755)
}
const realTool = (name: string): string => execFileSync('/usr/bin/which', [name], { encoding: 'utf8' }).trim()
const read = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '')
const pairs = (values: Record<string, string>): string =>
  Object.entries(values)
    .map(([key, value]) => `${key}=${value}\n`)
    .join('')

async function build(tool: Tool): Promise<Sandbox> {
  base = await realpath(mkdtempSync(path.join(tmpdir(), 'sf-tool-credentials-')))
  const at = (name: string) => path.join(base, name)
  const skill = path.join(at('project'), '.claude/skills', `sf-tool-${tool.name}`)
  for (const folder of [skill, at('home'), at('bin'), at('log')]) await mkdir(folder, { recursive: true })
  const s: Sandbox = { project: at('project'), home: at('home'), bin: at('bin'), log: at('log'), cli: path.join(skill, path.basename(tool.template)), tool }
  await copyFile(path.join(TEMPLATES, tool.template), s.cli)

  // Every command the script may start records its arguments, which `ps` would show, and the credentials of its environment.
  const records = (name: string) => [`env | grep -E '^(ATLASSIAN|FIGMA|NOTION|LINEAR)_' >> "${s.log}/childenv"`, `printf '%s\\n' "${name} $*" >> "${s.log}/argv"`]
  for (const name of ['python3', 'jq', 'sed', 'dirname', 'cat', 'grep', 'tail']) stub(path.join(s.bin, name), [...records(name), `exec "${realTool(name)}" "$@"`])
  stub(path.join(s.bin, 'curl'), [...records('curl'), `n=1; while [ -e "${s.log}/config.$n" ]; do n=$((n + 1)); done`, `cat > "${s.log}/config.$n"`, `printf '%s' '${ANSWER}'`])
  return s
}

const SOURCES = ['credentials entry', 'skill .env'] as const

/** Writes the credentials file, as the account of the manifest or next to the script. */
async function credentials(s: Sandbox, content: string, source: (typeof SOURCES)[number] = 'skill .env'): Promise<string> {
  let file = path.join(path.dirname(s.cli), '.env')
  if (source === 'credentials entry') {
    writeFileSync(path.join(s.project, '.saasfoundry.json'), JSON.stringify({ skillsAccounts: { [s.tool.name]: 'acme' } }))
    file = path.join(s.home, '.claude/credentials', s.tool.name, 'acme.env')
    await mkdir(path.dirname(file), { recursive: true })
  }
  writeFileSync(file, content)
  return file
}

const RUN_LIMIT_MS = 20_000

/** Runs the script under `bash -x`, in a process group of its own: past the limit the whole group is killed, whatever the script started. */
function run(s: Sandbox, args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const clean: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(clean)) if (/^(ATLASSIAN|FIGMA|NOTION|LINEAR)_|_proxy$/i.test(key)) delete clean[key]
  const PATH = `${s.bin}:${hermeticPath('/usr/bin:/bin')}`
  return new Promise((resolve, reject) => {
    const child = spawn(BASH, ['-x', s.cli, ...args], { cwd: s.project, env: { ...clean, HOME: s.home, PATH, NO_COLOR: '1', ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let late = false
    child.stdout.on('data', (chunk) => (stdout += String(chunk)))
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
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
      if (late) reject(new Error(`${path.basename(s.cli)} ${args[0]} was still running after ${RUN_LIMIT_MS} ms`))
      else resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

/** What each curl received on its stdin. */
const configs = (s: Sandbox): string[] =>
  readdirSync(s.log)
    .filter((name) => name.startsWith('config.'))
    .sort()
    .map((name) => read(path.join(s.log, name)))

/** The token of the one request that was sent, as curl reads it between the quotes of its config. */
function sentToken(s: Sandbox): string {
  const sent = configs(s)
  expect(sent).toHaveLength(1)
  const [before, after] = s.tool.option('\0').split('\0')
  const line = sent[0].replace(/\n$/, '')
  expect(line.startsWith(before) && line.endsWith(after) && !line.includes('\n')).toBe(true)
  return line.slice(before.length, line.length - after.length).replace(/\\(["\\])/g, '$1')
}

function expectNoLeak(s: Sandbox, result: { stdout: string; stderr: string }, secret = TOKEN): void {
  expect(read(path.join(s.log, 'argv'))).not.toContain(secret)
  expect(result.stdout).not.toContain(secret)
  expect(result.stderr).not.toContain(secret)
  expect(read(path.join(s.log, 'childenv'))).toBe('')
}

describe.each(TOOLS.map((tool) => [path.basename(tool.template), tool] as const))('%s', (_name, tool) => {
  const first = tool.commands[0][0]

  it.each([...tool.commands.map(([args, count]) => [args.join(' '), 'skill .env', args, count ?? 1] as const), [first.join(' '), 'credentials entry', first, 1] as const])(
    '`%s` with the %s shows the token in no argument, trace or environment',
    async (_command, source, args, count) => {
      const s = await build(tool)
      await credentials(s, pairs(tool.values), source)

      const result = await run(s, [...args])

      expect(result).toMatchObject({ code: 0 })
      expect(configs(s)).toEqual(Array(count).fill(`${tool.option(TOKEN)}\n`))
      expectNoLeak(s, result)
    }
  )

  it('shows it nowhere when the caller exports the credentials and asks for a trace of everything', async () => {
    const s = await build(tool)
    await credentials(
      s,
      Object.entries(tool.values)
        .map(([key, value]) => `export ${key}=${value}\n`)
        .join('')
    )

    const result = await run(s, [...first], { ...tool.values, SHELLOPTS: 'allexport:verbose:xtrace' })

    expect(result).toMatchObject({ code: 0 })
    expect(sentToken(s)).toBe(TOKEN)
    expectNoLeak(s, result)
  })

  it.each(SOURCES)('reads the %s and never runs it', async (source) => {
    const s = await build(tool)
    await credentials(s, `touch marker\nPATH=/nowhere\nexport OTHER=$(touch marker)\n${pairs({ ...tool.values, [tool.token]: '"$(touch marker)x"' })}curl() { touch marker; }\nexit 7\n`, source)

    const result = await run(s, [...first])

    expect(result).toMatchObject({ code: 0 })
    expect(sentToken(s)).toBe('$(touch marker)x')
    expect(existsSync(path.join(s.project, 'marker'))).toBe(false)
  })
})

// One script stands for the four: the last test of this file holds their blocks to be the same.
describe('the format of a credentials file', () => {
  const tool = TOOLS[1]
  const first = tool.commands[0][0]
  const withToken = (text: string): string => `${pairs({ ...tool.values, [tool.token]: 'replaced-below' })}${text}`

  // What `source` read before the change. The shell itself gives the expected value, so a reader that drifts from it fails here.
  it.each([
    ['a bare value', 'K=abc-DEF_12.3'],
    ['double quotes', 'K="abc"'],
    ['single quotes', "K='abc'"],
    ['export', 'export K=abc'],
    ['export, an indentation and a tab', '  export \t K="abc"'],
    ['spaces after the value', 'K=abc   '],
    ['a comment after a bare value', 'K=abc # the token'],
    ['a comment after a quoted value', 'K="abc" # the "token"'],
    ['comment lines and blank lines', '# K=no\n\nK=abc\n  # K=no'],
    ['a # inside a value', 'K=abc#def'],
    ['a # inside quotes', 'K="abc # def"'],
    ['spaces in double quotes', 'K=" abc  def "'],
    ['spaces in single quotes', "K=' abc  def '"],
    ['an escaped space', 'K=abc\\ def'],
    ['escapes in double quotes', 'K="a\\"b\\\\c\\$d\\`e\\f"'],
    ['escapes out of quotes', 'K=a\\"b\\\\c\\$d'],
    ['a backslash in single quotes', "K='a\\b\"c'"],
    ['quotes of both kinds side by side', `K="a'b"'c"d'e`],
    ['equal signs', 'K=abc=def=='],
    ['a value given twice', 'K=first\nK=abc'],
    ['no new line at the end', 'K=abc']
  ])('reads %s as the shell did', async (_case, text) => {
    const s = await build(tool)
    const content = text.replace(/\bK=/g, `${tool.token}=`)
    await credentials(s, withToken(content))
    const oracle = path.join(s.home, 'oracle.env')
    writeFileSync(oracle, content)
    const expected = execFileSync(BASH, ['-c', `. "$1"; printf '%s' "\${${tool.token}}"`, 'oracle', oracle], { encoding: 'utf8' })
    expect(expected).not.toBe('')

    const result = await run(s, [...first])

    expect(result).toMatchObject({ code: 0 })
    expect(sentToken(s)).toBe(expected)
    expectNoLeak(s, result, expected)
  })

  it('reads a file with Windows line ends', async () => {
    const s = await build(tool)
    await credentials(s, pairs(Object.fromEntries(Object.entries(tool.values).map(([key, value]) => [key, `"${value}"\r`]))))

    expect(await run(s, [...first])).toMatchObject({ code: 0 })
    expect(sentToken(s)).toBe(TOKEN)
  })

  it.each([
    ['a command in double quotes', '"$(touch marker)x"', '$(touch marker)x'],
    ['a command out of quotes', '$(touch\\ marker)x', '$(touch marker)x'],
    ['backticks', '"`touch marker`x"', '`touch marker`x'],
    ['a variable', '"$HOME/x"', '$HOME/x'],
    ['what curl reads in its config', `'a\\nb"c\\\\"'`, 'a\\nb"c\\\\"']
  ])('takes %s literally, and runs nothing', async (_case, written, expected) => {
    const s = await build(tool)
    await credentials(s, withToken(`${tool.token}=${written}\n`))

    const result = await run(s, [...first])

    expect(result).toMatchObject({ code: 0 })
    expect(sentToken(s)).toBe(expected)
    expect(existsSync(path.join(s.project, 'marker'))).toBe(false)
  })

  it.each([
    ['two words', `${TOKEN} touch`],
    ['a second command', `${TOKEN}; touch marker`],
    ['a semicolon at the end', `${TOKEN};`],
    ['a quote that is not closed', `"${TOKEN}`]
  ])('refuses %s, naming the variable and the file and not the value', async (_case, written) => {
    const s = await build(tool)
    const file = await credentials(s, withToken(`${tool.token}=${written}\n`))

    const result = await run(s, [...first])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain(`cannot read ${tool.token} in ${file}`)
    expect(configs(s)).toEqual([])
    expect(existsSync(path.join(s.project, 'marker'))).toBe(false)
    expectNoLeak(s, result)
  })
})

describe.each(TOOLS.map((tool) => [path.basename(tool.template), tool] as const))('what %s sends', (_name, tool) => {
  const first = tool.commands[0][0]

  it('still takes from the environment what the file does not give, and refuses a new line there', async () => {
    const s = await build(tool)
    const others = Object.fromEntries(Object.entries(tool.values).filter(([key]) => key !== tool.token))
    await credentials(s, `# nothing else\n${pairs(others)}`)

    const refused = await run(s, [...first], { [tool.token]: `${TOKEN}"\nurl = "https://elsewhere.example.com` })
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain('the credentials hold a control character, so nothing was sent')
    expect(configs(s)).toEqual([])
    expectNoLeak(s, refused)

    const result = await run(s, [...first], { [tool.token]: TOKEN })
    expect(result).toMatchObject({ code: 0 })
    expect(sentToken(s)).toBe(TOKEN)
    expectNoLeak(s, result)
  })

  // The real curl, sent to a server of this machine: what the API receives is what it received before the change.
  it('sends the same request as before, with a token that curl could misread', async () => {
    const token = 'a "b" \\n \\c #d'
    const received: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }[] = []
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += String(chunk)))
      request.on('end', () => {
        received.push({ method: request.method, url: request.url, headers: request.headers, body })
        response.end(ANSWER)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const s = await build(tool)
      const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
      stub(path.join(s.bin, 'curl'), [
        'for arg in "$@"; do',
        `  case "$arg" in https://api.*) arg="${local}\${arg#https://*/}" ;; esac`,
        '  args+=("$arg")',
        'done',
        `exec "${realTool('curl')}" -q --max-time 10 "\${args[@]}"`
      ])
      await credentials(s, pairs({ ...tool.values, [tool.token]: `'${token}'` }))

      expect(await run(s, tool.write.args)).toMatchObject({ code: 0 })

      expect(received).toHaveLength(1)
      const [name, value] = tool.header(token)
      expect(received[0]).toMatchObject({ method: tool.write.method, url: tool.write.url, headers: { [name]: value, 'content-type': 'application/json' } })
      expect(JSON.parse(received[0].body)).toEqual(tool.write.body)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

it('the four scripts hold the same block, since each is deposited on its own', () => {
  const blocks = TOOLS.map(
    ({ template }) => /^# --- Credentials as data \(#1585\): begin ---\n[\s\S]*^# --- Credentials as data \(#1585\): end ---$/m.exec(readFileSync(path.join(TEMPLATES, template), 'utf8'))?.[0]
  )

  expect(blocks[0]).toBeDefined()
  expect(new Set(blocks).size).toBe(1)
})
