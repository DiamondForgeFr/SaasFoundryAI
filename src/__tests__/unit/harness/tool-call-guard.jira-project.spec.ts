import { evaluateToolCall, type GuardHost } from '../../../harness/tool-call-guard'

/** #1581 — an agent creates no Jira project: neither with `--create-project`, nor through the question `sf workflow use` asks on a terminal. */
const PRIMARY = '/work/project'
const ARGS = 'workflow use solo --create-project --project-key PROJ --project-name X --account admin'

const ruleOf = (command: string, more: { agentId?: string; cwd?: string; host?: GuardHost; toolName?: string; onTerminal?: boolean } = {}): string | undefined =>
  evaluateToolCall({ host: 'claude-code', toolName: 'Bash', command, cwd: PRIMARY, shellShape: 'off', checkoutOf: () => 'linked', ...more })?.rule

describe('sf workflow use --create-project (#1581)', () => {
  it.each([
    `sf ${ARGS}`,
    `saasfoundryai ${ARGS}`,
    `node bin/sf.js ${ARGS}`,
    `./node_modules/.bin/saasfoundryai ${ARGS}`,
    `npx saasfoundryai ${ARGS}`,
    `npx -y -p saasfoundryai-cli sf ${ARGS}`,
    `npm exec -- sf ${ARGS}`,
    `npx -c 'sf ${ARGS}'`,
    `env NO_COLOR=1 sf ${ARGS}`,
    `timeout 60 sf ${ARGS}`,
    `sudo -u me sf ${ARGS}`,
    `sf ci queue run --ticket 1 -- sf ${ARGS}`,
    `bash -c 'sf ${ARGS}'`,
    `bash <<'EOF'\nsf ${ARGS}\nEOF`,
    `echo x; sf ${ARGS}`,
    'sf workflow -- use solo --create-project',
    'sf -- workflow use -- solo --create-project',
    'sf workflow use --create-project solo',
    'sf workflow use solo "--create-"project',
    "sf work'flow' u\\se solo $'\\x2d-create-project'",
    // The flag after `--` is an operand, and one with a value is another word
    'sf workflow use solo --create-project -- --dry-run',
    'sf workflow use solo --create-project --dry-run=no',
    // Printed text, with something on the line that can run it
    `echo sf ${ARGS} | bash`,
    `echo \`sf ${ARGS}\``,
    `echo <(sf ${ARGS})`,
    // One dry run on the line does not cover another command
    `sf ${ARGS} --dry-run; sf ${ARGS}`
  ])('is refused to the session and to a delegated agent, on both hosts: %s', (command) => {
    expect(ruleOf(command)).toBe('jira-project-creation')
    expect(ruleOf(command, { agentId: 'agent-a1' })).toBe('jira-project-creation')
    expect(ruleOf(command, { host: 'codex' })).toBe('jira-project-creation')
  })

  it.each([
    `sf ${ARGS} --dry-run`,
    `node bin/sf.js workflow use solo --dry-run --create-project`,
    'sf workflow use solo',
    'sf workflow use solo --project-key PROJ --mapping map.json',
    'sf workflow use solo --create-board',
    'sf workflow show',
    'grep -rn "workflow use solo --create-project" docs',
    'git commit -m "feat: sf workflow use --create-project"',
    'npm run create-project',
    'echo sf workflow use solo --create-project',
    'printf %s sf workflow use solo --create-project'
  ])('allows %s', (command) => {
    expect(ruleOf(command)).toBeUndefined()
    expect(ruleOf(command, { agentId: 'agent-a1' })).toBeUndefined()
  })
})

describe('sf workflow use on a pseudo-terminal (#1581)', () => {
  it.each([
    'script -q /dev/null node bin/sf.js workflow use solo',
    'script -q /dev/null sf workflow use solo --project-key PROJ',
    "script -c 'sf workflow use solo' /dev/null",
    "script -q /dev/null bash -c 'sf workflow use solo'",
    'sudo -u me script -q /dev/null sf workflow use solo',
    "printf 'x' | script -q /dev/null sf workflow use solo",
    "echo 'sf workflow use solo' | script -q /dev/null bash",
    'unbuffer sf workflow use solo',
    'unbuffer -p npx saasfoundryai workflow use solo',
    'expect -c \'spawn sf workflow use solo; expect "?"; send "c\\r"\'',
    "expect <<'EOF'\nspawn sf workflow use solo\nEOF",
    'python3 -c \'import pty; pty.spawn(["sf", "workflow", "use", "solo"])\'',
    "python3 <<'EOF'\nimport pexpect\npexpect.spawn('sf workflow use solo')\nEOF",
    "timeout 60 python3 tests/pty-session.py '[]' node bin/sf.js workflow use solo",
    "node -e \"require('node-pty').spawn('sf', ['workflow', 'use', 'solo'])\"",
    "socat - EXEC:'sf workflow use solo',pty",
    "tmux send-keys -t x 'sf workflow use solo' Enter",
    'ssh -tt localhost sf workflow use solo',
    'docker exec -it box sf workflow use solo',
    'timeout 9 expect -c "spawn sf workflow use solo"',
    'perl -MExpect -e \'Expect->spawn("sf workflow use solo")\'',
    'perl -e \'use Expect; Expect->spawn("sf workflow use solo")\'',
    "tclsh <<'EOF'\npackage require Expect\nspawn sf workflow use solo\nEOF"
  ])('is refused: %s', (command) => {
    expect(ruleOf(command)).toBe('jira-project-creation')
  })

  it.each([
    'script -q /dev/null npm run build',
    'script -q /dev/null sf workflow show',
    'ssh host sf workflow use solo',
    'docker exec -i box sf workflow use solo',
    'python3 tools/empty.py sf workflow use solo',
    'grep -rn "workflow use" src/pty-session.py',
    'sf workflow use solo > script',
    'python3 -m pytest -k "workflow use expect"',
    'node scripts/check.js "workflow use" --expect ok'
  ])('allows %s', (command) => {
    expect(ruleOf(command)).toBeUndefined()
  })

  // The host gives the terminal, so the program does not tell: a text is no command (#1582), and what can run a text is one
  describe('when the call asks for the terminal', () => {
    const asked = { host: 'codex', toolName: 'exec_command', onTerminal: true } as const
    it.each([
      'grep -rn "workflow use" docs',
      'grep -rn "sf workflow use" docs | head -5',
      'git commit -m "docs: sf workflow use solo asks a question"',
      "git commit -F - <<'EOF'\ndocs: sf workflow use solo\nEOF",
      'git log --grep "workflow use"',
      'gh pr create --title "sf workflow use" --body-file b.md',
      'echo "sf workflow use solo"'
    ])('allows %s', (command) => {
      expect(ruleOf(command, asked)).toBeUndefined()
    })

    it.each([
      'sf workflow use solo',
      'grep x docs; sf workflow use solo',
      "echo 'sf workflow use solo' | bash",
      "cat <<'EOF' | bash\nsf workflow use solo\nEOF",
      'node run.js "sf workflow use solo"',
      'git rebase -x "sf workflow use solo" main',
      'git grep -O"sf workflow use solo" x',
      "git submodule foreach 'sf workflow use solo'",
      "git -c alias.x='!sf workflow use solo' x",
      'git bisect run sf workflow use solo',
      "gh alias set x '!sf workflow use solo'",
      'make "RUN=sf workflow use solo"'
    ])('refuses %s', (command) => {
      expect(ruleOf(command, asked)).toBe('jira-project-creation')
    })
  })

  it('says what to do instead, and names no way round', () => {
    const reason = (command: string) => evaluateToolCall({ host: 'claude-code', toolName: 'Bash', command, cwd: PRIMARY })?.reason
    expect(reason(`sf ${ARGS}`)).toMatch(/an agent never creates a Jira project.*own terminal.*--dry-run/)
    expect(reason('script -q /dev/null sf workflow use solo')).toMatch(/pseudo-terminal.*Run it as a plain command/)
  })

  // A host lets a call through when the hook is slow: twice the length may not take four times as long
  it.each([
    ['one long word', (size: number) => `script -q /dev/null sf ${'workflow'.repeat(size / 8)}`],
    ['many words', (size: number) => `script -q /dev/null sf ${'workflow '.repeat(size / 9)}`],
    ['many spaces in a word', (size: number) => `script -q /dev/null 'workflow${' '.repeat(size)}'`],
    ['a body', (size: number) => `python3 <<'EOF'\npty workflow ${'pt '.repeat(size / 3)}\nEOF`],
    ['the short options of docker', (size: number) => `docker -${'t'.repeat(size)}1 sf workflow use solo`],
    ['the short options of perl', (size: number) => `perl -${'M'.repeat(size)}1 sf workflow use solo`],
    ['the spaces after use', (size: number) => `perl -e 'use${' '.repeat(size)}x' sf workflow use solo`],
    ['the version of an interpreter', (size: number) => `python${'3'.repeat(size)}x sf workflow use solo`]
  ])('reads %s in a time that follows its length', (_name, line) => {
    const time = (size: number): number => {
      const start = process.hrtime.bigint()
      ruleOf(line(size))
      return Number(process.hrtime.bigint() - start) / 1e6
    }
    // A longer line is refused unread (`MAX_COMMAND_BYTES`)
    time(20_000)
    for (const size of [8_000, 16_000, 32_000]) expect(time(size)).toBeLessThan(1000)
  })
})
