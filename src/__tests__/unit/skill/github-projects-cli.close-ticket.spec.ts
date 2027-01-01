import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { spawnSync } from '../../helpers/bounded-child'

// The capability "close" of the GitHub adapter (#1530): `close-ticket <ticket> --reason <completed|not-planned>`. `gh` keeps the state of one issue in
// a file and, as GitHub does, leaves the reason of an issue that is already closed.
const SCRIPT = path.resolve(__dirname, '../../../../scaffolds/skills-templates/tools/github-projects/github-projects-cli.sh')

const GH = `#!/bin/bash
here=$(cd "$(dirname "$0")/.." && pwd)
echo "$*" >> "$here/calls.log"
case "$1 $2" in
  "issue view") [ -z "$FAKE_VIEW_FAILS" ] || exit 1; cat "$here/issue.json" ;;
  "issue close")
    [ -z "$FAKE_CLOSE_FAILS" ] || exit 1
    [ -z "$FAKE_CLOSE_IGNORED" ] || exit 0
    jq -nc --arg r "$5" '{state: "CLOSED", stateReason: ($r | ascii_upcase | gsub(" "; "_"))}' > "$here/issue.json" ;;
esac
`

describe('github-projects-cli.sh close-ticket', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'sf-close-ticket-'))
    mkdirSync(path.join(dir, 'bin'))
    writeFileSync(path.join(dir, 'bin/gh'), GH)
    chmodSync(path.join(dir, 'bin/gh'), 0o755)
    writeFileSync(path.join(dir, 'calls.log'), '')
    issue('OPEN', '')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const issue = (state: string, stateReason: string): void => writeFileSync(path.join(dir, 'issue.json'), JSON.stringify({ state, stateReason }))
  const calls = (): string => readFileSync(path.join(dir, 'calls.log'), 'utf8')
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    spawnSync('/bin/bash', [SCRIPT, 'close-ticket', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, GH_REPO: 'FakeOrg/FakeRepo', ...env }
    })

  it.each([
    ['completed', 'completed', 'completed'],
    ['not-planned', 'not planned', 'not planned']
  ])('closes an open issue as %s', (reason, sent, said) => {
    const res = run(['12', '--reason', reason])
    expect(res.stderr).toBe('')
    expect(res.status).toBe(0)
    expect(res.stdout).toContain(`#12 closed as ${said}`)
    expect(calls()).toContain(`issue close 12 --reason ${sent}\n`)
  })

  it('leaves an issue that is already closed with that reason', () => {
    issue('CLOSED', 'NOT_PLANNED')
    const res = run(['12', '--reason', 'not-planned'])
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('already closed as not planned')
    expect(calls()).not.toContain('issue close')
  })

  it('refuses an issue closed with another reason: closing it again would change nothing', () => {
    issue('CLOSED', 'COMPLETED')
    const res = run(['12', '--reason', 'not-planned'])
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('already closed, and not as not planned')
    expect(calls()).not.toContain('issue close')
  })

  it.each([
    ['a state that cannot be read', { FAKE_VIEW_FAILS: '1' }, 'could not read the state'],
    ['a close that fails', { FAKE_CLOSE_FAILS: '1' }, 'could not close #12'],
    ['a close that changed nothing', { FAKE_CLOSE_IGNORED: '1' }, 'does not read so']
  ])('fails on %s', (_, env, why) => {
    const res = run(['12', '--reason', 'completed'], env)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain(why)
  })

  it.each([[[]], [['12']], [['12', '--reason', 'done']], [['x', '--reason', 'completed']], [['12', '--reason', 'completed', 'more']]])('refuses the arguments %j', (args) => {
    const res = run(args)
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('Usage:')
    expect(calls()).toBe('')
  })
})
