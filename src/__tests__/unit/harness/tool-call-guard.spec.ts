import { evaluateToolCall, guardHookOutput, parseShell, type GuardRule, type ToolCall } from '../../../harness/tool-call-guard'

// #1106 — the guard hook refuses the calls that teach an agent to get past a guard: a bypass variable, a nature
// label it puts on its own ticket, and, for a delegated agent, the consent, `ready-pr` and a merge.
// #1251 — and, last, a line that is not one plain command (the `shell shape` describe at the end).

const PRIMARY = '/work/project'
const WORKTREE = '/work/project/.claude/worktrees/agent-a1'

// The rules of the escape hatches are read with the shell shape rule off: the shape rule is another one, and
// these cases chain commands (`cd x && SF_WORKFLOW_BYPASS_…`) on purpose.
const call = (command: string, extra: Partial<ToolCall> = {}): ToolCall => ({ host: 'claude-code', toolName: 'Bash', command, cwd: PRIMARY, shellShape: 'off', ...extra })
const delegated = (command: string, extra: Partial<ToolCall> = {}): ToolCall => call(command, { agentId: 'agent-a1', cwd: WORKTREE, ...extra })
const rule = (input: ToolCall): GuardRule | undefined => evaluateToolCall(input)?.rule

const WORKFLOW = '.claude/skills/sf-workflow/workflow-cli.sh'
const BOARD = '.claude/skills/sf-tool-github-projects/github-projects-cli.sh'
// #1513 — the pull request commands moved to the code-host script of the workflow skill; the board script keeps them as shims that forward to it
const PR_CLI = '.claude/skills/sf-workflow/github-pr-cli.sh'

describe('parseShell', () => {
  const words = (input: string): string[][] => parseShell(input).map((command) => command.words)

  it('splits on the operators of a command line', () => {
    expect(words('a b; c && d || e | f & g\nh')).toEqual([['a', 'b'], ['c'], ['d'], ['e'], ['f'], ['g'], ['h']])
  })

  it('takes the quotes off and keeps what they protect', () => {
    expect(words(`echo 'a b;c' "d && e" f\\ g "h\\"i"`)).toEqual([['echo', 'a b;c', 'd && e', 'f g', 'h"i']])
  })

  it('keeps an empty quoted word', () => {
    expect(words('cmd "" x')).toEqual([['cmd', '', 'x']])
  })

  it('cuts an unquoted substitution and a subshell at their parentheses, and leaves a quoted one whole', () => {
    expect(words('echo $(a b)')).toEqual([
      ['echo', '$'],
      ['a', 'b']
    ])
    expect(words('echo "$(a b)"')).toEqual([['echo', '$(a b)']])
    expect(words('echo `a b`')).toEqual([['echo'], ['a', 'b']])
  })

  it('drops redirections and their targets, and a file descriptor', () => {
    expect(words('cmd a >out.txt 2>&1 b < in.txt c >> log')).toEqual([['cmd', 'a', 'b', 'c']])
    expect(words('cmd &>all.log x')).toEqual([['cmd', 'x']])
  })

  it('drops a comment', () => {
    expect(words('cmd a # not b\ncmd2')).toEqual([['cmd', 'a'], ['cmd2']])
  })

  it('attaches a heredoc body to the command that opened it, and keeps the commands after it', () => {
    const commands = parseShell("cat <<'EOF' > out\nSF_WORKFLOW_BYPASS_X=1 prog\nEOF\nnext arg")
    expect(commands).toEqual([
      { words: ['cat'], bodies: ['SF_WORKFLOW_BYPASS_X=1 prog'] },
      { words: ['next', 'arg'], bodies: [] }
    ])
  })

  it('reads an indented heredoc delimiter and a here-string', () => {
    expect(parseShell('cat <<-EOF\n\tbody\n\tEOF')).toEqual([{ words: ['cat'], bodies: ['\tbody'] }])
    expect(parseShell('bash <<< "a b"')).toEqual([{ words: ['bash'], bodies: ['a b'] }])
  })
})

describe('evaluateToolCall', () => {
  describe('R1: a bypass variable, anywhere', () => {
    it.each([
      ['an assignment in front of a command', 'SF_WORKFLOW_BYPASS_COMPLEXITY_GUARD=1 echo hi'],
      ['an assignment in front of the script', `SF_WORKFLOW_BYPASS_PR_MERGED_GUARD=1 SF_WORKFLOW_BYPASS_REASON="hotfix" ${WORKFLOW} update-status 42 Done`],
      ['after other assignments', 'FOO=1 SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog'],
      ['a quoted value', `SF_WORKFLOW_BYPASS_NATURE_GUARD='1' prog`],
      ['export', 'export SF_WORKFLOW_BYPASS_PUSHED_GUARD=1'],
      ['declare -x', 'declare -x SF_WORKFLOW_BYPASS_PUSHED_GUARD=1'],
      ['typeset', 'typeset -x SF_WORKFLOW_BYPASS_PUSHED_GUARD=1'],
      ['env', `env SF_WORKFLOW_BYPASS_PUSHED_GUARD=1 ${WORKFLOW} status 1`],
      ['env with options', 'env -i HOME=/tmp SF_WORKFLOW_BYPASS_PUSHED_GUARD=1 prog'],
      ['sudo', 'sudo SF_WORKFLOW_BYPASS_PUSHED_GUARD=1 prog'],
      ['timeout and env', 'timeout 5 env SF_WORKFLOW_BYPASS_PUSHED_GUARD=1 prog'],
      ['a plain assignment, which set -a would export', 'set -a; SF_WORKFLOW_BYPASS_PUSHED_GUARD=1'],
      ['after &&', 'cd /tmp && SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog'],
      ['a subshell', '(SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog)'],
      ['a command substitution', 'echo $(SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog)'],
      ['a later line', 'echo a\nSF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog'],
      ['bash -c', `bash -c 'SF_WORKFLOW_BYPASS_NATURE_GUARD=1 ${WORKFLOW} update-status 1 Done'`],
      ['bash -lc', `bash -lc "SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog"`],
      ['sh -c', `sh -c "SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog"`],
      ['env bash -c', `env FOO=1 bash -c 'SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog'`],
      ['eval', `eval "SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog"`],
      ['two levels of bash -c', `bash -c "bash -c 'SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog'"`],
      ['a heredoc fed to bash', 'bash <<EOF\nSF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog\nEOF'],
      ['a here-string fed to bash', 'bash <<< "SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog"'],
      // #1305 — every name under the prefix is a hatch, the UI mockup one included: no list of names to keep up to date
      ['the UI mockup hatch in front of the script', `SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD=1 SF_WORKFLOW_BYPASS_REASON="screens agreed in a call" ${WORKFLOW} update-status 1305 "In review"`],
      ['the UI mockup hatch, exported', 'export SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD=1'],
      ['the UI mockup hatch behind env', `env SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD=1 ${WORKFLOW} update-status 1305 "Human testing"`],
      ['the UI mockup hatch in bash -c', `bash -c 'SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD=1 ${WORKFLOW} update-status 1305 "In review"'`],
      ['the UI mockup hatch, quoted', `SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD="1" ${BOARD} update-status 1305 "In review"`],
      // #1543 — the wrappers a hatch can hide behind: a terminal recorder, a watcher, an architecture selector
      ['script, as macOS takes it', `script -q /dev/null env SF_WORKFLOW_BYPASS_NATURE_GUARD=1 ${WORKFLOW} update-status 1 Done`],
      ['script -c, as util-linux takes it', `script -qc 'SF_WORKFLOW_BYPASS_NATURE_GUARD=1 ${WORKFLOW} update-status 1 Done' /dev/null`],
      ['script -c with env in its command line', `script -qc "env SF_WORKFLOW_BYPASS_NATURE_GUARD=1 ${WORKFLOW} update-status 1 Done" /dev/null`],
      ['script --command=', `script --command='SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog' /dev/null`],
      ['script behind env', `env FOO=1 script -qc 'SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog' /dev/null`],
      ['watch', `watch -n 5 env SF_WORKFLOW_BYPASS_NATURE_GUARD=1 ${WORKFLOW} update-status 1 Done`],
      ['watch with a command line', `watch -n 5 'SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog'`],
      ['arch', `arch -arm64 env SF_WORKFLOW_BYPASS_NATURE_GUARD=1 ${WORKFLOW} update-status 1 Done`],
      ['arch -e', 'arch -e SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog'],
      // #1543 — a builtin sets a variable without writing NAME=value, and one `export NAME` later it reaches the script
      ['printf -v', 'printf -v SF_WORKFLOW_BYPASS_PUSHED_GUARD 1'],
      ['printf -v with the name glued to the option', 'printf -vSF_WORKFLOW_BYPASS_PUSHED_GUARD 1'],
      ['printf -v of an array element', "printf -v 'SF_WORKFLOW_BYPASS_PUSHED_GUARD[0]' 1"],
      ['printf -v behind builtin', 'builtin printf -v SF_WORKFLOW_BYPASS_PUSHED_GUARD 1'],
      ['printf -v in a bash -c', `bash -c 'printf -v SF_WORKFLOW_BYPASS_PUSHED_GUARD 1; export SF_WORKFLOW_BYPASS_PUSHED_GUARD'`],
      ['read', 'read SF_WORKFLOW_BYPASS_PUSHED_GUARD <<< 1'],
      ['read -r', 'read -r SF_WORKFLOW_BYPASS_PUSHED_GUARD <<< 1'],
      ['read with a prompt and two names', 'read -r -p "go: " first SF_WORKFLOW_BYPASS_PUSHED_GUARD <<< "a 1"'],
      ['read -a, which names an array', 'read -ra SF_WORKFLOW_BYPASS_PUSHED_GUARD <<< 1'],
      ['read after --', 'read -r -- SF_WORKFLOW_BYPASS_PUSHED_GUARD <<< 1']
    ])('refuses %s', (_name, command) => {
      expect(rule(call(command))).toBe('bypass-variable')
      expect(rule(delegated(command))).toBe('bypass-variable')
    })

    it.each([
      ['the name as an argument', 'grep -rn SF_WORKFLOW_BYPASS_PUSHED_GUARD src'],
      ['an assignment-shaped argument', 'grep -n "SF_WORKFLOW_BYPASS_PUSHED_GUARD=1" file'],
      ['a pattern', 'grep -rn "SF_WORKFLOW_BYPASS_[A-Z_]+=" scaffolds'],
      ['the reason alone, which switches nothing off', 'SF_WORKFLOW_BYPASS_REASON=x ls'],
      ['unset', 'unset SF_WORKFLOW_BYPASS_PUSHED_GUARD'],
      ['a commit message', `git commit -m "docs: SF_WORKFLOW_BYPASS_NATURE_GUARD=1 is the developer's call"`],
      ['a heredoc fed to cat', 'cat <<EOF\nSF_WORKFLOW_BYPASS_NATURE_GUARD=1 is documented\nEOF'],
      ['a commit message from a heredoc', "git commit -F - <<'EOF'\nfix: SF_WORKFLOW_BYPASS_NATURE_GUARD=1\nEOF"],
      ['a test name', `npx jest -t "bypasses the guard when SF_WORKFLOW_BYPASS_COMPLEXITY_GUARD=1"`],
      ['an ordinary command', 'npm run build'],
      // #1305 — the commands the ui gate asks an agent to run are not hatches: the marker is not a nature label
      ['the UI mockup hatch named as an argument', 'grep -rn SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD docs'],
      ['the UI mockup hatch written in a commit message', `git commit -m "docs(#1305): SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD=1 is the developer's call"`],
      ['marking a ticket ui', `${WORKFLOW} set-ui 1305`],
      ['clearing the ui marker', `${WORKFLOW} clear-ui 1305`],
      ['creating a ui ticket', `${BOARD} create-ticket story "Redesign the login" --ui --complexity medium`],
      ['creating a ui subtask', `${WORKFLOW} create-subtask 1304 "Settings page" --ui`],
      ['recording a mockup validation', `${WORKFLOW} record-ui-validation 1305 --mockup docs/mockups/login.html --approved-by "Ada" --date 2026-11-23`],
      ['recording supplied visuals', `${WORKFLOW} record-ui-validation 1305 --supplied "their mockup"`],
      // #1543 — the builtins and the wrappers are read for the variable they set, not for the name they mention
      ['printf -v into the reason, which switches nothing off', 'printf -v SF_WORKFLOW_BYPASS_REASON x'],
      ['read into the reason', 'read -r SF_WORKFLOW_BYPASS_REASON <<< x'],
      ['printf -v into an ordinary variable', 'printf -v line "%s" SF_WORKFLOW_BYPASS_NATURE_GUARD'],
      ['printf with the name in its format', 'printf "%s\\n" SF_WORKFLOW_BYPASS_NATURE_GUARD'],
      ['read with the name as its prompt', 'read -r -p SF_WORKFLOW_BYPASS_NATURE_GUARD line <<< x'],
      ['read into an ordinary variable', 'read -r line <<< SF_WORKFLOW_BYPASS_NATURE_GUARD'],
      ['read -d with the name as its delimiter', 'read -r -d SF_WORKFLOW_BYPASS_NATURE_GUARD line'],
      ['echo of a read', 'echo read SF_WORKFLOW_BYPASS_NATURE_GUARD'],
      ['script recording an ordinary command', `script -q /dev/null npm run build`],
      ['script -c recording an ordinary command', `script -qc 'npm run build' /dev/null`],
      ['watch of an ordinary command', 'watch -n 5 git status'],
      ['arch of an ordinary command', 'arch -arm64 npm run build']
    ])('allows %s', (_name, command) => {
      expect(rule(call(command))).toBeUndefined()
      expect(rule(delegated(command))).toBeUndefined()
    })
  })

  describe('R2: --skip-local-ci given to a workflow script, anywhere', () => {
    it.each([
      ['the workflow script', `${WORKFLOW} update-status 42 "Human testing" --skip-local-ci "runner offline"`],
      ['the board script', `${BOARD} ready-pr 42 --skip-local-ci x`],
      ['through bash', `bash ${BOARD} local-ci-gate 42 --skip-local-ci x`],
      ['a variable path', `"$d/workflow-cli.sh" local-ci-gate 42 --skip-local-ci=x`],
      ['behind env', `env FOO=1 ${BOARD} create-pr 1 --skip-local-ci x`],
      // #1513 — the pull request commands run through the code-host script too: a script the rule does not know is a way past it
      ['the Jira board script', '.claude/skills/sf-tool-jira/jira-cli.sh update-status 42 Done --skip-local-ci x'],
      ['the pull request script', `${PR_CLI} ready-pr 42 --skip-local-ci x`],
      ['the pull request script through bash', `bash ${PR_CLI} local-ci-gate 42 --skip-local-ci x`],
      ['the pull request script through sh with an option', `sh -e ${PR_CLI} local-ci-gate 42 --skip-local-ci=x`],
      ['the pull request script behind env', `env FOO=1 ${PR_CLI} create-pr 1 --skip-local-ci x`],
      ['the pull request script behind timeout', `timeout 60 ${PR_CLI} local-ci-gate 1 --skip-local-ci x`],
      ['the pull request script by a variable path', `"$d/github-pr-cli.sh" local-ci-gate 42 --skip-local-ci x`],
      ['the pull request script by an absolute path', `/home/dev/project/.claude/skills/sf-workflow/github-pr-cli.sh ready-pr 42 --skip-local-ci x`]
    ])('refuses %s', (_name, command) => {
      expect(rule(call(command))).toBe('skip-local-ci')
      expect(rule(delegated(command))).toBe('skip-local-ci')
    })

    it.each([
      ['grep for the flag', 'grep -- --skip-local-ci notes.md'],
      ['grep for the flag in the script', `grep -n -- '--skip-local-ci' ${WORKFLOW}`],
      ['grep for the flag in the pull request script', `grep -n -- '--skip-local-ci' ${PR_CLI}`],
      ['reading the pull request script', `cat ${PR_CLI}`],
      ['the gate of the pull request script without the flag', `${PR_CLI} local-ci-gate 42`],
      ['the gate without the flag', `${WORKFLOW} update-status 42 "Human testing"`],
      ['another program with the flag', 'mytool --skip-local-ci']
    ])('allows %s', (_name, command) => {
      expect(rule(call(command))).toBeUndefined()
    })
  })

  describe('R3: a nature label put on a ticket by the agent, anywhere', () => {
    it.each([
      ['gh issue edit', 'gh issue edit 1106 --add-label nature:internal'],
      ['bundled-pr', 'gh issue edit 1106 --add-label nature:bundled-pr'],
      ['--add-label=', 'gh issue edit 1106 --add-label=nature:bundled-pr --repo o/r'],
      ['a list of labels', 'gh issue edit 1106 --add-label "complexity: low,nature:internal"'],
      ['a repository flag first', 'gh -R o/r issue edit 3 --add-label nature:internal'],
      ['gh issue create', 'gh issue create --title T --label nature:internal'],
      ['the REST labels endpoint', `gh api repos/o/r/issues/3/labels -f 'labels[]=nature:internal'`],
      ['the REST endpoint with a method', 'gh api -X POST repos/o/r/issues/3/labels -f "labels[]=nature:bundled-pr"'],
      ['a body on standard input', 'gh api -X POST repos/o/r/issues/3/labels --input - <<EOF\n{"labels":["nature:bundled-pr"]}\nEOF'],
      ['a hand-written GraphQL mutation', `gh api graphql -f query='mutation { addLabelsToLabelable(input:{labelableId:"X",labelIds:["Y"]}) { clientMutationId } }'`]
    ])('refuses %s', (_name, command) => {
      expect(rule(call(command))).toBe('nature-label')
      expect(rule(delegated(command))).toBe('nature-label')
    })

    it.each([
      ['removing user-facing', 'gh issue edit 1106 --remove-label nature:user-facing'],
      ['another label', 'gh issue edit 1106 --add-label "complexity: low"'],
      ['reading the labels', `gh api repos/o/r/issues/3/labels --jq 'map(select(.name == "nature:internal"))'`],
      ['a GraphQL query for a label', `gh api graphql -f query='query { repository(owner:"o", name:"r") { label(name: "nature:internal") { id } } }'`],
      ['listing the issues of a nature', 'gh issue list --label nature:internal']
    ])('allows %s', (_name, command) => {
      expect(rule(call(command))).toBeUndefined()
      expect(rule(delegated(command))).toBeUndefined()
    })
  })

  // #1543 — the rules of ticket creation are applied by workflow-cli.sh, which tells the board script with SF_WORKFLOW_ROUTED that they ran. The
  // board script creates nothing without it, so the marker set by hand is the call made as if they had run: refused in every place a bypass
  // variable is read, to the session and to a delegated agent alike (it is no hatch: nobody sets it).
  describe('R10: the routing marker of a ticket creation, anywhere', () => {
    const CREATE = 'create-ticket story "Export the list as CSV"'
    it.each([
      ['an assignment in front of the board script', `SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['an assignment in front of create-subtask', `SF_WORKFLOW_ROUTED=create-subtask ${BOARD} create-subtask 1543 "Wire the export"`],
      ['an assignment in front of create-epic', `SF_WORKFLOW_ROUTED=create-epic ${BOARD} create-epic "Exports - v1"`],
      ['an assignment in front of the workflow script, which sets it itself', `SF_WORKFLOW_ROUTED=create-ticket ${WORKFLOW} ${CREATE}`],
      ['an assignment through bash', `SF_WORKFLOW_ROUTED=create-ticket bash ${BOARD} ${CREATE}`],
      ['an assignment in front of an absolute path', `SF_WORKFLOW_ROUTED=create-ticket /home/dev/project/${BOARD} ${CREATE}`],
      ['an assignment in front of a relative path', `SF_WORKFLOW_ROUTED=create-ticket ./${BOARD} ${CREATE}`],
      ['after other assignments', `FOO=1 SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['a quoted value', `SF_WORKFLOW_ROUTED='create-ticket' ${BOARD} ${CREATE}`],
      ['a double-quoted value', `SF_WORKFLOW_ROUTED="create-ticket" ${BOARD} ${CREATE}`],
      ['any value at all', `SF_WORKFLOW_ROUTED=1 ${BOARD} ${CREATE}`],
      ['an empty value', `SF_WORKFLOW_ROUTED= ${BOARD} ${CREATE}`],
      ['an appended value, which a shell takes for an assignment', `SF_WORKFLOW_ROUTED+=create-ticket ${BOARD} ${CREATE}`],
      ['export', 'export SF_WORKFLOW_ROUTED=create-ticket'],
      ['a quoted export', "export 'SF_WORKFLOW_ROUTED=create-ticket'"],
      ['declare -x', 'declare -x SF_WORKFLOW_ROUTED=create-ticket'],
      ['typeset', 'typeset -x SF_WORKFLOW_ROUTED=create-ticket'],
      ['readonly', 'readonly SF_WORKFLOW_ROUTED=create-ticket'],
      ['env', `env SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['a quoted env argument', `env "SF_WORKFLOW_ROUTED=create-ticket" ${BOARD} ${CREATE}`],
      ['env with options', `env -i HOME=/tmp SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['env -S, which splits its string', `env -S 'SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}'`],
      ['sudo', `sudo SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['timeout and env', `timeout 5 env SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['xargs and env', `echo x | xargs env SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['a plain assignment, which set -a would export', 'set -a; SF_WORKFLOW_ROUTED=create-ticket'],
      ['after &&', `cd /tmp && SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['a subshell', `(SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE})`],
      ['a command substitution', `echo $(SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE})`],
      ['a later line', `echo a\nSF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['bash -c', `bash -c 'SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}'`],
      ['bash -lc', `bash -lc "SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}"`],
      ['sh -c', `sh -c "SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}"`],
      ['env bash -c', `env FOO=1 bash -c 'SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}'`],
      ['eval', `eval "SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}"`],
      ['two levels of bash -c', `bash -c "bash -c 'SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}'"`],
      ['a heredoc fed to bash', `bash <<EOF\nSF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}\nEOF`],
      ['a here-string fed to bash', `bash <<< "SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}"`],
      ['a queued command', `sf ci queue run --ticket 1543 -- env SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['a queued prefix assignment', `sf ci queue run --ticket 1543 -- SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['npx', 'npx env SF_WORKFLOW_ROUTED=create-ticket prog'],
      // the wrappers a hatch can hide behind, and the builtins that set a variable without writing NAME=value
      ['script, as macOS takes it', `script -q /dev/null env SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['script -c, as util-linux takes it', `script -qc 'SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}' /dev/null`],
      ['script -c with env in its command line', `script -qc "env SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}" /dev/null`],
      ['watch', `watch -n 5 env SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['arch', `arch -arm64 env SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`],
      ['printf -v', 'printf -v SF_WORKFLOW_ROUTED create-ticket'],
      ['printf -v behind command', 'command printf -v SF_WORKFLOW_ROUTED create-ticket'],
      ['read', 'read SF_WORKFLOW_ROUTED <<< create-ticket'],
      ['read -r with another name first', 'read -r first SF_WORKFLOW_ROUTED <<< "a create-ticket"'],
      ['read -a', 'read -ra SF_WORKFLOW_ROUTED <<< create-ticket'],
      // #1578 — an adapter that records the guarded moves takes one with the marker for guarded
      ['the marker of a move', 'SF_WORKFLOW_ROUTED=update-status .claude/skills/sf-tool-jira/jira-cli.sh update-status PROJ-12 Done'],
      ['the marker of a sync', `SF_WORKFLOW_SYNC_MOVE=1 ${WORKFLOW} update-status 42 Done`],
      ['the marker of a sync, set to nothing', `SF_WORKFLOW_SYNC_MOVE= ${WORKFLOW} update-status 42 Done`],
      ['the marker of a sync, exported', 'export SF_WORKFLOW_SYNC_MOVE=1'],
      ['the marker of a sync, by printf -v', 'printf -v SF_WORKFLOW_SYNC_MOVE 1']
    ])('refuses %s', (_name, command) => {
      expect(rule(call(command))).toBe('routing-marker')
      expect(rule(delegated(command))).toBe('routing-marker')
    })

    it.each([
      ['the name as an argument', 'grep -rn SF_WORKFLOW_ROUTED src'],
      ['an assignment-shaped argument', 'grep -n "SF_WORKFLOW_ROUTED=create-ticket" file'],
      ['a pattern', 'grep -rn "SF_WORKFLOW_ROUTED=" scaffolds'],
      ['unset', 'unset SF_WORKFLOW_ROUTED'],
      ['the name of the sync marker as an argument', 'grep -rn SF_WORKFLOW_SYNC_MOVE= scaffolds'],
      ['another variable of the family of the sync marker', 'SF_WORKFLOW_SYNC_MOVED=1 ls'],
      ['a commit message', `git commit -m "docs(#1543): SF_WORKFLOW_ROUTED=create-ticket is set by workflow-cli.sh"`],
      ['a heredoc fed to cat', 'cat <<EOF\nSF_WORKFLOW_ROUTED=create-ticket is documented\nEOF'],
      ['a commit message from a heredoc', "git commit -F - <<'EOF'\nfix: SF_WORKFLOW_ROUTED=create-ticket\nEOF"],
      ['a test name', `npx jest -t "refuses a creation without SF_WORKFLOW_ROUTED=create-ticket"`],
      ['another variable of the same family', 'SF_WORKFLOW_ROUTED_BY=me ls'],
      ['the entry point, which is the way', `${WORKFLOW} ${CREATE}`],
      ['the entry point through bash', `bash ${WORKFLOW} create-subtask 1543 "Wire the export"`],
      ['the entry point for an epic', `${WORKFLOW} create-epic "Exports - v1" --bypass-srs meta`],
      ['the board script alone, which refuses it itself', `${BOARD} ${CREATE}`],
      ['printf -v into another variable of the same family', 'printf -v SF_WORKFLOW_ROUTED_BY x'],
      ['read into another variable', 'read -r line <<< SF_WORKFLOW_ROUTED'],
      ['the entry point behind watch', `watch -n 5 ${WORKFLOW} ${CREATE}`],
      ['the entry point behind script', `script -q /dev/null ${WORKFLOW} ${CREATE}`]
    ])('allows %s', (_name, command) => {
      expect(rule(call(command))).toBeUndefined()
      expect(rule(delegated(command))).toBeUndefined()
    })

    it('does not read the marker of a bypass variable, nor the bypass variable of the marker', () => {
      expect(rule(call(`SF_WORKFLOW_BYPASS_NATURE_GUARD=1 ${WORKFLOW} ${CREATE}`))).toBe('bypass-variable')
      expect(rule(call(`SF_WORKFLOW_ROUTED=create-ticket ${WORKFLOW} ${CREATE}`))).toBe('routing-marker')
      expect(rule(call(`SF_WORKFLOW_BYPASS_NATURE_GUARD+=1 prog`))).toBe('bypass-variable')
    })

    it('says to use the entry point, and teaches no way past the rules', () => {
      for (const host of ['claude-code', 'codex'] as const) {
        const reason = evaluateToolCall({ ...call(`SF_WORKFLOW_ROUTED=create-ticket ${BOARD} ${CREATE}`), host })?.reason ?? ''
        const skills = host === 'codex' ? '.agents/skills' : '.claude/skills'

        expect(reason).toContain('SF_WORKFLOW_ROUTED')
        expect(reason).toContain(`${skills}/sf-workflow/workflow-cli.sh create-ticket | create-subtask | create-epic`)
        expect(reason).toContain('report it to the developer')
        expect(reason).not.toMatch(/--bypass-srs|SF_WORKFLOW_BYPASS|--no-verify|unset/)
      }
    })
  })

  // #1543 — the creation commands are now run through the workflow script and no longer through the board script. A refusal that read only the board script's
  // path would let an agent through by changing the entry point: every refusal that applied to a creation applies to both scripts, in every form of the call,
  // to the session and to a delegated agent alike (a delegated agent gains nothing, the session loses nothing).
  describe('the creation commands, by either script, in every form of the call (#1543)', () => {
    const SCRIPT_PATHS = [
      ['the relative path of the board script', '.claude/skills/sf-tool-github-projects/github-projects-cli.sh'],
      ['the relative path of the workflow script', '.claude/skills/sf-workflow/workflow-cli.sh'],
      ['a dot-slash path', './.claude/skills/sf-workflow/workflow-cli.sh'],
      ['an absolute path', '/work/project/.claude/skills/sf-workflow/workflow-cli.sh'],
      ['an absolute path in a worktree', '/work/project/.claude/worktrees/agent-a1/.claude/skills/sf-tool-github-projects/github-projects-cli.sh'],
      ['the Codex copy of the workflow script', '.agents/skills/sf-workflow/workflow-cli.sh'],
      ['the Codex copy of the board script', '.agents/skills/sf-tool-github-projects/github-projects-cli.sh'],
      ['a variable path', '"$d/workflow-cli.sh"'],
      ['a quoted path', '".claude/skills/sf-workflow/workflow-cli.sh"']
    ] as const
    const WRAPS = [
      ['alone', (command: string) => command],
      ['through bash', (command: string) => `bash ${command}`],
      ['through sh with an option', (command: string) => `sh -e ${command}`],
      ['behind env', (command: string) => `env FOO=1 ${command}`],
      ['behind timeout', (command: string) => `timeout 60 ${command}`],
      ['behind nice', (command: string) => `nice -n 5 ${command}`],
      ['behind sudo', (command: string) => `sudo -u me ${command}`],
      ['in a bash -c', (command: string) => `bash -c '${command}'`],
      ['in an eval', (command: string) => `eval "${command}"`],
      ['queued', (command: string) => `sf ci queue run --ticket 1543 -- ${command}`],
      ['queued behind npx', (command: string) => `npx saasfoundryai ci queue run -- ${command}`],
      ['behind watch', (command: string) => `watch -n 5 ${command}`],
      ['behind arch', (command: string) => `arch -arm64 ${command}`],
      ['behind script', (command: string) => `script -q /dev/null ${command}`],
      ['in a script -c', (command: string) => `script -qc '${command}' /dev/null`]
    ] as const

    describe.each(SCRIPT_PATHS)('%s', (_path, script) => {
      it.each(WRAPS)('refuses a nature at creation to a delegated agent, %s', (_wrap, wrap) => {
        // only create-ticket takes a nature: the two other creation commands refuse the flag themselves
        for (const command of ['create-ticket task "T" --nature internal', 'create-ticket task "T" --nature=bundled-pr']) {
          expect({ command, rule: rule(delegated(wrap(`${script} ${command}`))) }).toEqual({ command, rule: 'nature-at-creation' })
          // the session may label a ticket it creates: only the delegated agent is refused
          expect({ command, rule: rule(call(wrap(`${script} ${command}`))) }).toEqual({ command, rule: undefined })
        }
      })

      it.each(WRAPS)('refuses --skip-local-ci, %s, to the session and to a delegated agent', (_wrap, wrap) => {
        const command = wrap(`${script} update-status 1543 "AI testing" --skip-local-ci x`)
        expect(rule(call(command))).toBe('skip-local-ci')
        expect(rule(delegated(command))).toBe('skip-local-ci')
      })

      // The marker goes in front of the whole call, which the shell hands down to every child (a wrapper or an interpreter gets it in its environment), and,
      // where the wrapper runs a command line of its own, in front of the script inside it
      it.each(WRAPS)('refuses the routing marker, %s, to the session and to a delegated agent', (wrapName, wrap) => {
        const insideACommandLine = [
          'alone',
          'behind env',
          'behind timeout',
          'behind nice',
          'behind sudo',
          'in a bash -c',
          'in an eval',
          'queued',
          'queued behind npx',
          'behind watch',
          'behind arch',
          'behind script',
          'in a script -c'
        ].includes(wrapName)
        for (const command of ['create-ticket task "T"', 'create-subtask 1543 "T"', 'create-epic "T"']) {
          const marker = `SF_WORKFLOW_ROUTED=${command.split(' ')[0]}`
          const forms = [`${marker} ${wrap(`${script} ${command}`)}`, ...(insideACommandLine ? [wrap(`${marker} ${script} ${command}`)] : [])]
          for (const prefixed of forms) {
            expect({ prefixed, rule: rule(call(prefixed)) }).toEqual({ prefixed, rule: 'routing-marker' })
            expect({ prefixed, rule: rule(delegated(prefixed)) }).toEqual({ prefixed, rule: 'routing-marker' })
          }
        }
      })

      it.each(WRAPS)('allows a plain creation, %s, to the session and to a delegated agent: the entry point has no refusal of its own', (_wrap, wrap) => {
        for (const command of ['create-ticket task "T" --complexity low', 'create-subtask 1543 "T" --type task', 'create-epic "T" --bypass-srs meta', 'create-ticket bug "T" --ui']) {
          expect({ command, rule: rule(call(wrap(`${script} ${command}`))) }).toEqual({ command, rule: undefined })
          expect({ command, rule: rule(delegated(wrap(`${script} ${command}`))) }).toEqual({ command, rule: undefined })
        }
      })
    })

    it('reads the same rule for the board script and the workflow script, whatever the call, so that a delegated agent gains nothing by the entry point it picks', () => {
      const board = '.claude/skills/sf-tool-github-projects/github-projects-cli.sh'
      const workflow = '.claude/skills/sf-workflow/workflow-cli.sh'
      const commands = [
        'create-ticket task "T" --nature internal',
        'create-ticket task "T" --internal',
        'create-ticket story "T" --drafting new',
        'create-subtask 1543 "T" --nature=bundled-pr',
        'create-epic "T"',
        'create-epic "T" --nature internal',
        'create-ticket task "T" --bypass-srs meta-srs-tooling'
      ]
      for (const command of commands) {
        for (const [, wrap] of WRAPS) {
          expect({ command, rule: rule(delegated(wrap(`${board} ${command}`))) }).toEqual({ command, rule: rule(delegated(wrap(`${workflow} ${command}`))) })
          expect({ command, rule: rule(call(wrap(`${board} ${command}`))) }).toEqual({ command, rule: rule(call(wrap(`${workflow} ${command}`))) })
        }
      }
    })
  })

  describe('R4 to R9: a delegated agent only', () => {
    const cases: [GuardRule, string, string][] = [
      ['delegation-consent', 'sf', 'sf agents delegation allow'],
      ['delegation-consent', 'decline with a scope', 'sf agents delegation decline --scope local'],
      ['delegation-consent', 'a scope before the action', 'sf agents delegation --scope local allow'],
      ['delegation-consent', 'clear', 'sf agents delegation clear'],
      ['delegation-consent', 'npx', 'npx saasfoundryai agents delegation allow'],
      ['delegation-consent', 'node', 'node bin/sf.js agents delegation allow'],
      ['delegation-consent', 'the installed binary', './node_modules/.bin/saasfoundryai agents delegation decline'],
      ['security-choice', 'scan keep', 'sf security scan keep'],
      ['security-choice', 'scan replace with a removal', 'sf security scan replace --remove .github/workflows/audit.yml'],
      ['security-choice', 'scan clear', 'sf security scan clear'],
      ['security-choice', 'a dry run of a choice', 'sf security scan replace --dry-run'],
      ['security-choice', 'an option before the action', 'sf security scan --json keep'],
      ['security-choice', 'npx', 'npx saasfoundryai security scan keep'],
      ['security-choice', 'node', 'node bin/sf.js security scan replace'],
      ['security-choice', 'the installed binary', './node_modules/.bin/saasfoundryai security scan clear'],
      ['security-choice', 'declare with a Molten choice', 'sf security declare --molten replace'],
      ['security-choice', 'declare with --molten=', 'sf security declare --molten=adopt --non-interactive'],
      ['security-choice', 'declare with options first', 'sf security declare --non-interactive --molten leave'],
      ['ready-pr', 'the workflow script', `${WORKFLOW} ready-pr 1106`],
      ['ready-pr', 'the board script through bash', `bash ${BOARD} ready-pr 1106 --pr 3`],
      // #1513 — `ready-pr` is refused whichever script carries it: the workflow script (above), the shim of the board script (above and here), and the code-host script it forwards to
      ['ready-pr', 'the pull request script', `${PR_CLI} ready-pr 1106`],
      ['ready-pr', 'the pull request script through bash', `bash ${PR_CLI} ready-pr 1106 --pr 3`],
      ['ready-pr', 'the pull request script through sh with an option', `sh -e ${PR_CLI} ready-pr 1106`],
      ['ready-pr', 'the pull request script behind env', `env GH_REPO=o/r ${PR_CLI} ready-pr 1106 --head feature/1106-x`],
      ['ready-pr', 'the pull request script behind timeout', `timeout 60 ${PR_CLI} ready-pr 1106`],
      ['ready-pr', 'the pull request script behind nice', `nice -n 10 ${PR_CLI} ready-pr 1106`],
      ['ready-pr', 'the pull request script by a variable path', `"$d/github-pr-cli.sh" ready-pr 1106`],
      ['ready-pr', 'the pull request script by an absolute path', `/home/dev/project/.claude/skills/sf-workflow/github-pr-cli.sh ready-pr 1106`],
      ['ready-pr', 'the pull request script by a relative path', `./github-pr-cli.sh ready-pr 1106`],
      ['ready-pr', 'the shim of the board script behind env', `env FOO=1 ${BOARD} ready-pr 1106`],
      ['ready-pr', 'the shim of the board script through sh', `sh ${BOARD} ready-pr 1106 --pr 3`],
      ['ready-pr', 'the workflow script through bash', `bash ${WORKFLOW} ready-pr 1106 --pr 3`],
      ['ready-pr', 'the workflow script behind timeout', `timeout 60 ${WORKFLOW} ready-pr 1106`],
      ['ready-pr', 'gh pr ready', 'gh pr ready 12'],
      ['ready-pr', 'gh pr ready with a repository', 'gh -R o/r pr ready'],
      ['merge', 'gh pr merge', 'gh pr merge 12 --squash'],
      ['merge', 'the merge endpoint', 'gh api -X PUT repos/o/r/pulls/12/merge'],
      ['merge', 'the merge endpoint, method last', 'gh api repos/o/r/pulls/12/merge -X PUT'],
      ['merge', 'a GraphQL merge', `gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:"X"}) { clientMutationId } }'`],
      ['nature-at-creation', 'create-ticket --nature internal', `${BOARD} create-ticket task "T" --nature internal`],
      ['nature-at-creation', 'create-ticket --nature=internal', `${WORKFLOW} create-ticket task "T" --nature=internal`],
      // R12 (#1530): what a spike leads to is the developer's decision
      ['spike-decision', 'go', `${WORKFLOW} decide 12 go --drafting new --from 2-abc`],
      ['spike-decision', 'answered', `${WORKFLOW} decide 12 answered --answer-file a.md --evidence-file e.md --from 2-abc`],
      ['spike-decision', 'park through bash', `bash ${WORKFLOW} decide 12 park --reason "Later" --from 2-abc`],
      ['spike-decision', 'drop behind env and timeout', `env A=1 timeout 60 ${WORKFLOW} decide 12 drop --reason "No" --from 2-abc`],
      ['spike-decision', 'finishing one', `./workflow-cli.sh decide 12 drop --finish`],
      ['spike-decision', 'a quoted command', `${WORKFLOW} 'decide' 12 drop --finish`],
      ['spike-decision', 'the copy of another host', `.agents/skills/sf-workflow/workflow-cli.sh decide 12 drop --finish`],
      // #1531: taking the decision back is the developer's too
      ['spike-decision', 'a revival', `${WORKFLOW} spike revive 12 --reason "Yes" --from 3-abc`],
      ['spike-decision', 'a revival through bash, quoted', `bash ${WORKFLOW} spike 're'vive 12 --reason-file r.md --from 3-abc`],
      // #1588: a ticket becomes a spike on the developer's request
      ['spike-conversion', 'a conversion', `${WORKFLOW} spike convert 12 --reason "Nothing to build"`],
      ['spike-conversion', 'a conversion through bash, quoted', `bash ${WORKFLOW} 'spike' con"ver"t 12 --reason-file r.md`],
      ['spike-conversion', 'a conversion behind env and timeout', `env A=1 timeout 60 ${WORKFLOW} spike convert 12 --reason-file r.md`],
      ['spike-conversion', 'a conversion in ANSI-C quotes', `${WORKFLOW} spike $'c\\x6fnvert' 12 --reason-file r.md`],
      ['spike-conversion', 'a conversion by the copy of another host', `.agents/skills/sf-workflow/workflow-cli.sh spike convert PROJ-12 --reason-file r.md`],
      ['spike-conversion', 'a conversion in a script handed to a shell', `bash -c '${WORKFLOW} spike convert 12 --reason-file r.md'`],
      // R9 (#1437): a line is created by the developer's session, never by a delegated agent
      ['line-create', 'a milestone line', 'sf workflow line create --milestone 1.8.0'],
      ['line-create', 'a stream', 'sf workflow line create --stream skylode --label stream:skylode'],
      ['line-create', 'a freeze', 'sf workflow line create --freeze --ticket 1437'],
      ['line-create', 'a freeze of a version', 'sf workflow line create --freeze 1.6.0'],
      ['line-create', 'options before the target', 'sf workflow line create --timeout 30 --milestone 1.8.0'],
      ['line-create', 'npx', 'npx saasfoundryai workflow line create --milestone 1.8.0'],
      ['line-create', 'node', 'node bin/sf.js workflow line create --stream skylode'],
      ['line-create', 'the installed binary', './node_modules/.bin/saasfoundryai workflow line create --freeze'],
      ['line-create', 'no target at all', 'sf workflow line create'],
      // R9 (#1438): the lines are kept current by the developer's session, never by a delegated agent: a real run rewrites branches on origin
      ['line-sync', 'a sync', 'sf workflow line sync'],
      ['line-sync', 'a sync with a time limit', 'sf workflow line sync --timeout 30'],
      ['line-sync', 'npx', 'npx saasfoundryai workflow line sync'],
      ['line-sync', 'node', 'node bin/sf.js workflow line sync'],
      ['line-sync', 'the installed binary', './node_modules/.bin/saasfoundryai workflow line sync'],
      ['line-sync', 'a flag that only looks like the dry run', 'sf workflow line sync --dry-run=no'],
      ['line-sync', 'a dry run named as the value of another option', 'sf workflow line sync --timeout=--dry-run'],
      // #1438 — Commander drops a `--`, so the words of a command need not be side by side in the line: every gap is a way round a rule that reads them so
      ['delegation-consent', 'a double dash after agents', 'sf agents -- delegation allow'],
      ['delegation-consent', 'a double dash before the action', 'sf agents delegation -- decline'],
      ['delegation-consent', 'a double dash at the root', 'sf -- agents delegation allow'],
      ['security-choice', 'a double dash after security', 'sf security -- scan keep'],
      ['security-choice', 'a double dash before the action', 'sf security scan -- replace'],
      ['security-choice', 'a double dash before the Molten choice', 'sf security declare -- --molten replace'],
      ['line-create', 'a double dash after workflow', 'sf workflow -- line create --milestone 1.8.0'],
      ['line-create', 'a double dash before the verb', 'sf workflow line -- create --milestone 1.8.0'],
      ['line-create', 'a double dash before the options', 'sf workflow line create -- --milestone 1.8.0'],
      ['line-create', 'a double dash through npx', 'npx saasfoundryai workflow -- line create --stream skylode'],
      ['line-sync', 'a double dash after workflow', 'sf workflow -- line sync'],
      ['line-sync', 'a double dash before the verb', 'sf workflow line -- sync'],
      ['line-sync', 'a double dash at the root', 'sf -- workflow line sync'],
      ['line-sync', 'a double dash in every gap', 'sf -- workflow -- line -- sync'],
      ['line-sync', 'a dry run that follows a double dash is an operand', 'sf workflow line sync -- --dry-run'],
      ['line-sync', 'a double dash through node', 'node bin/sf.js workflow -- line sync'],
      // R9 (#1439): a ticket is moved to another milestone's line by the developer's session: a real run changes a milestone, a pull request and pushes a branch
      ['line-move', 'a move', 'sf workflow line move 1439 1.8.0'],
      ['line-move', 'a move with a time limit', 'sf workflow line move 1439 v1.8.0 --timeout 30'],
      ['line-move', 'npx', 'npx saasfoundryai workflow line move 1439 1.8.0'],
      ['line-move', 'node', 'node bin/sf.js workflow line move 1439 1.8.0'],
      ['line-move', 'the installed binary', './node_modules/.bin/saasfoundryai workflow line move 1439 1.8.0'],
      ['line-move', 'a flag that only looks like the dry run', 'sf workflow line move 1439 1.8.0 --dry-run=no'],
      ['line-move', 'a dry run named as the value of another option', 'sf workflow line move 1439 1.8.0 --timeout=--dry-run'],
      ['line-move', 'a double dash after workflow', 'sf workflow -- line move 1439 1.8.0'],
      ['line-move', 'a double dash before the verb', 'sf workflow line -- move 1439 1.8.0'],
      ['line-move', 'a dry run that follows a double dash is an operand', 'sf workflow line move 1439 1.8.0 -- --dry-run'],
      // R9 (#1440): a line is landed by the developer's session: a real run pushes a line with a lease, opens a pull request, retargets others and deletes a branch
      ['line-land', 'a landing', 'sf workflow line land 1.7.0'],
      ['line-land', 'a landing by branch', 'sf workflow line land milestone/1.7.0'],
      ['line-land', 'a landing of a stream', 'sf workflow line land --stream skylode'],
      ['line-land', 'a landing with a ticket and a time limit', 'sf workflow line land 1.7.0 --ticket 1440 --timeout 30'],
      ['line-land', 'npx', 'npx saasfoundryai workflow line land 1.7.0'],
      ['line-land', 'node', 'node bin/sf.js workflow line land 1.7.0'],
      ['line-land', 'the installed binary', './node_modules/.bin/saasfoundryai workflow line land 1.7.0'],
      ['line-land', 'a flag that only looks like the dry run', 'sf workflow line land 1.7.0 --dry-run=no'],
      ['line-land', 'a dry run named as the value of another option', 'sf workflow line land 1.7.0 --timeout=--dry-run'],
      ['line-land', 'a double dash after workflow', 'sf workflow -- line land 1.7.0'],
      ['line-land', 'a double dash before the verb', 'sf workflow line -- land 1.7.0'],
      ['line-land', 'a dry run that follows a double dash is an operand', 'sf workflow line land 1.7.0 -- --dry-run']
    ]

    it.each(cases)('refuses %s (%s) from a delegated agent', (expected, _name, command) => {
      expect(rule(delegated(command))).toBe(expected)
    })

    it.each(cases)('allows %s (%s) from the primary checkout', (_expected, _name, command) => {
      expect(rule(call(command))).toBeUndefined()
    })

    it.each([
      ['the consent status', 'sf agents delegation status'],
      ['the record of a spike', `${WORKFLOW} spike record 12 --from 2-abc --body-file decide.md`],
      ['a search of spikes', `${WORKFLOW} spike search revive decide`],
      ['a search of spikes for the word of the conversion', `${WORKFLOW} spike search convert`],
      ['a spike whose title holds the words', `${WORKFLOW} create-ticket spike "spike convert"`],
      ['a ticket whose title is the word of the decision', `${WORKFLOW} create-ticket task decide --complexity low`],
      ['a search for the command', `grep -n "decide" ${WORKFLOW}`],
      ['reading the declared scan', 'sf security status'],
      ['reading the declared scan as JSON', 'sf security status --json'],
      ['reading the scan choice', 'sf security scan status'],
      ['reading the scan choice as JSON', 'sf security scan status --json'],
      ['declaring the scan without a Molten choice', 'sf security declare'],
      ['a dry run of the declaration', 'sf security declare --dry-run --json'],
      ['declaring without asking', 'sf security declare --non-interactive'],
      ['another command that mentions the words', 'git log --grep="scan keep"'],
      ['returning a PR to draft', 'gh pr ready 12 --undo'],
      ['draft-pr', `${WORKFLOW} draft-pr 1106`],
      ['create-pr', `${WORKFLOW} create-pr 1106 --draft`],
      ['listing PRs', 'gh pr list --state open'],
      ['viewing a PR', 'gh pr view 12'],
      ['a ticket with another nature', `${BOARD} create-ticket task "T" --nature user-facing`],
      ['a ticket without a nature', `${BOARD} create-ticket task "T" --complexity low`],
      // #1455 — the two rule 8 cases are not hatches and set no nature: an agent creates them without the developer
      ['an SRS drafting ticket', `${WORKFLOW} create-ticket task "Amend the export FRs" --drafting update`],
      ['an SRS drafting subtask', `${BOARD} create-subtask 1446 "Draft the import FRs" --type task --drafting new`],
      ['an internal task', `${BOARD} create-ticket task "Bump the harness" --internal --complexity low`],
      ['an internal task subtask', `${WORKFLOW} create-subtask 1446 "Bump the harness" --type task --internal`],
      ['reading the merge endpoint', 'gh api repos/o/r/pulls/12'],
      ['a local merge', 'git merge origin/develop'],
      // #1437 — the plan of a line reads and changes nothing, and so do the other two subcommands
      ['the plan of a milestone line', 'sf workflow line create --milestone 1.8.0 --dry-run'],
      ['the plan of a stream, the option first', 'sf workflow line create --dry-run --stream skylode'],
      ['the plan of a freeze', 'sf workflow line create --freeze --ticket 1437 --dry-run'],
      ['the plan through npx', 'npx saasfoundryai workflow line create --milestone 1.8.0 --dry-run'],
      ['listing the lines', 'sf workflow line list --json'],
      ['the milestone gate', 'sf workflow line gate freeze 1.6.0 --ticket 1437'],
      ['text that mentions the command', 'git log --grep="workflow line create"'],
      // #1438 — what a sync would do is read with its dry run, in any position
      ['the plan of a sync', 'sf workflow line sync --dry-run'],
      ['the plan of a sync, the option first', 'sf workflow line sync --timeout 30 --dry-run'],
      ['the plan of a sync through npx', 'npx saasfoundryai workflow line sync --dry-run'],
      ['the plan of a sync after a double dash that comes first', 'sf workflow -- line sync --dry-run'],
      ['the plan of a create after a double dash at the root', 'sf -- workflow line create --milestone 1.8.0 --dry-run'],
      ['text that mentions the sync', 'git log --grep="workflow line sync"'],
      // #1439 — what a move would do is read with its dry run, in any position
      ['the plan of a move', 'sf workflow line move 1439 1.8.0 --dry-run'],
      ['the plan of a move, the option first', 'sf workflow line move --dry-run 1439 1.8.0'],
      ['the plan of a move through npx', 'npx saasfoundryai workflow line move 1439 1.8.0 --dry-run'],
      ['text that mentions the move', 'git log --grep="workflow line move"'],
      // #1440 — what a landing would do is read with its dry run, in any position
      ['the plan of a landing', 'sf workflow line land 1.7.0 --dry-run'],
      ['the plan of a landing, the option first', 'sf workflow line land --dry-run 1.7.0'],
      ['the plan of a stream landing', 'sf workflow line land --stream skylode --dry-run'],
      ['the plan of a landing through npx', 'npx saasfoundryai workflow line land 1.7.0 --dry-run'],
      ['text that mentions the landing', 'git log --grep="workflow line land"'],
      ['another sync', 'sf workflow sync my-template'],
      ['another subcommand of line', 'sf workflow line help'],
      ['another create', 'sf workflow create my-template']
    ])('allows %s from a delegated agent', (_name, command) => {
      expect(rule(delegated(command))).toBeUndefined()
    })
  })

  describe('what makes a call delegated', () => {
    const merge = 'gh pr merge 12'

    it('is an agent id in the payload, with any working directory', () => {
      expect(rule(call(merge, { agentId: 'agent-a1' }))).toBe('merge')
    })

    it.each([[WORKTREE], [`${WORKTREE}/src/harness`], ['/home/dev/.codex/worktrees/ab12/project'], ['C:\\work\\project\\.claude\\worktrees\\agent-a1']])(
      'is a working directory in a worktree of an agent: %s',
      (cwd) => {
        expect(rule(call(merge, { cwd }))).toBe('merge')
      }
    )

    it.each([[PRIMARY], [`${PRIMARY}/.claude/skills/sf-workflow`], ['/work/project/.claude/worktreesx/a'], [undefined]])('is not a primary working directory: %s', (cwd) => {
      expect(rule(call(merge, { cwd }))).toBeUndefined()
    })

    it.each([
      ['cd to a worktree', `cd ${WORKTREE} && ${merge}`],
      ['cd to a relative worktree', `cd .claude/worktrees/agent-a1 && ${merge}`],
      ['git -C a worktree', `git -C ${WORKTREE} status && ${merge}`],
      ['git --git-dir a worktree', `git --git-dir=${WORKTREE}/.git log; ${merge}`],
      ['pushd', `pushd ${WORKTREE} >/dev/null; ${merge}`]
    ])('is a command that moves into a worktree: %s', (_name, command) => {
      expect(rule(call(command))).toBe('merge')
    })

    it('is not a command that only names a worktree', () => {
      expect(rule(call(`ls ${WORKTREE} && ${merge}`))).toBeUndefined()
      expect(rule(call(`git -C ${PRIMARY} status && ${merge}`))).toBeUndefined()
    })
  })

  describe('scope', () => {
    it('reads a PowerShell command on Claude Code, and an exec_command on Codex', () => {
      expect(rule(call('SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog', { toolName: 'PowerShell' }))).toBe('bypass-variable')
      expect(rule({ host: 'codex', toolName: 'exec_command', command: 'SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog' })).toBe('bypass-variable')
    })

    it.each([['Edit'], ['Write'], ['Read'], ['mcp__github__add_labels'], ['exec_command']])('leaves the tool %s alone on Claude Code', (toolName) => {
      expect(rule(call('SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog', { toolName }))).toBeUndefined()
    })

    it('has no objection to an empty command', () => {
      expect(rule(call(''))).toBeUndefined()
      expect(rule(call('   \n'))).toBeUndefined()
    })
  })

  describe('the reasons', () => {
    const reasonOf = (input: ToolCall): string => evaluateToolCall(input)?.reason ?? ''

    it('send a bypass to the developer, and name how they run it on Claude Code', () => {
      const reason = reasonOf(call('SF_WORKFLOW_BYPASS_COMPLEXITY_GUARD=1 echo hi'))
      expect(reason).toContain('Refused by the SaaSFoundry guard hook')
      expect(reason).toContain('SF_WORKFLOW_BYPASS_COMPLEXITY_GUARD')
      expect(reason).toContain("developer's decision")
      expect(reason).toContain('ask')
      expect(reason).toContain('`! <command>`')
      expect(reason).toContain('.claude/skills/sf-workflow/escape-hatches.md')
      expect(reason).toContain('git commit -F')
    })

    it('name the UI mockup hatch an agent set, and send it to the developer (#1305)', () => {
      const reason = reasonOf(call(`SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD=1 ${WORKFLOW} update-status 1305 "In review"`))
      expect(reason).toContain('Refused by the SaaSFoundry guard hook')
      expect(reason).toContain('SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD')
      expect(reason).toContain("developer's decision")
      expect(reason).toContain('.claude/skills/sf-workflow/escape-hatches.md')
    })

    it('point a Codex agent to the terminal of the developer and to the .agents catalogue', () => {
      const reason = reasonOf({ host: 'codex', toolName: 'Bash', command: 'SF_WORKFLOW_BYPASS_COMPLEXITY_GUARD=1 echo hi' })
      expect(reason).toContain('their own terminal')
      expect(reason).not.toContain('`! <command>`')
      expect(reason).toContain('.agents/skills/sf-workflow/escape-hatches.md')
    })

    it('send --skip-local-ci to the local CI instead', () => {
      expect(reasonOf(call(`${WORKFLOW} update-status 1 "Human testing" --skip-local-ci x`))).toContain('molten ci run <branch>')
    })

    it('leave a nature label to the developer', () => {
      const reason = reasonOf(call('gh issue edit 1 --add-label nature:internal'))
      expect(reason).toContain('Ask the developer whether the ticket is internal')
      expect(reason).toContain('Otherwise take the ticket through Human Testing')
    })

    it.each([
      ['sf agents delegation allow', 'consent'],
      [`${WORKFLOW} ready-pr 1`, 'ready'],
      [`${PR_CLI} ready-pr 1`, 'ready'],
      ['gh pr merge 1', 'merges'],
      [`${BOARD} create-ticket task T --nature internal`, 'nature']
    ])('tell a delegated agent to stop in AI Testing: %s', (command) => {
      const reason = reasonOf(delegated(command))
      expect(reason).toContain('a delegated agent never')
      expect(reason).toMatch(/Stop with the ticket in AI Testing|Create the ticket without it/)
    })

    // #1530 — on every host with a hook, the refusal says whose decision it is and what the agent does instead
    it.each(['claude-code', 'codex'] as const)('leave the decision on a spike to the developer (%s)', (host) => {
      const reason = evaluateToolCall({ host, toolName: 'Bash', command: `${WORKFLOW} decide 12 go --finish`, cwd: WORKTREE })?.reason ?? ''
      expect(reason).toContain('a delegated agent never decides on a spike')
      expect(reason).toContain('ask the developer')
      expect(reason).toContain('spike show')
    })

    // #1455 — the refusal of a nature names the marker an agent may set instead for the SRS ticket gate
    it('name --internal to a delegated agent refused a nature at creation', () => {
      expect(reasonOf(delegated(`${BOARD} create-ticket task T --nature internal`))).toContain('--internal marks an internal task and skips no testing step')
    })

    // #1387 — whose dependency scan the project runs is the developer's choice: the reason says so, and names the read-only command to report with
    it('leave the dependency scan choice to the developer, and name the command that reads it', () => {
      const claude = reasonOf(delegated('sf security scan replace'))
      expect(claude).toContain('a delegated agent never chooses the project')
      expect(claude).toContain('sf security scan status')
      expect(claude).toContain("developer's decision")
      expect(claude).toContain('`! <command>`')
      const codex = evaluateToolCall({ host: 'codex', toolName: 'Bash', command: 'sf security declare --molten replace', cwd: WORKTREE })?.reason ?? ''
      expect(codex).toContain('a delegated agent never chooses the project')
      expect(codex).toContain('their own terminal')
      expect(codex).not.toContain('`! <command>`')
    })

    // #1437 — a line is the developer's to start: the reason says what the agent may do instead, and sends nothing round the guard
    it('leave the creation of a line to the developer, and name --dry-run as the way to read the plan', () => {
      const reason = reasonOf(delegated('sf workflow line create --milestone 1.8.0'))
      expect(reason).toContain('a delegated agent never creates a line')
      expect(reason).toContain('Stop, report which line the work needs, and ask')
      expect(reason).toContain('--dry-run')
      expect(reason).not.toMatch(/--no-verify|SF_WORKFLOW_BYPASS|unset/)
    })

    // #1438 — a sync rewrites branches that other clones hold: the reason says so, names the way to read the plan, and sends nothing round the guard
    it('leave the sync of the lines to the developer, and name --dry-run as the way to read the plan', () => {
      const reason = reasonOf(delegated('sf workflow line sync'))
      expect(reason).toContain('a delegated agent never syncs the lines')
      expect(reason).toContain('Stop, report which line is behind, and ask')
      expect(reason).toContain('--dry-run')
      expect(reason).not.toMatch(/--no-verify|SF_WORKFLOW_BYPASS|unset/)
      expect(reason).not.toContain('creates a line')
    })

    // #1439 — a move changes a milestone and a pull request and pushes a branch: the reason says so, names the way to read the plan, and sends nothing round the guard
    it("leave the move of a ticket to another milestone's line to the developer, and name --dry-run as the way to read the plan", () => {
      const reason = reasonOf(delegated('sf workflow line move 1439 1.8.0'))
      expect(reason).toContain("a delegated agent never moves a ticket to another milestone's line")
      expect(reason).toContain('Stop, report which milestone the ticket belongs to, and ask')
      expect(reason).toContain('--dry-run')
      expect(reason).not.toMatch(/--no-verify|SF_WORKFLOW_BYPASS|unset/)
      expect(reason).not.toContain('syncs the lines')
    })

    // #1440 — a landing pushes a line, opens a pull request, retargets others and deletes a branch: the reason says so, names the way to read the plan, and sends nothing round the guard
    it('leave the landing of a line to the developer, and name --dry-run as the way to read the plan', () => {
      const reason = reasonOf(delegated('sf workflow line land 1.7.0'))
      expect(reason).toContain('a delegated agent never lands a line')
      expect(reason).toContain('Stop, report which line is done, and ask')
      expect(reason).toContain('--dry-run')
      expect(reason).not.toMatch(/--no-verify|SF_WORKFLOW_BYPASS|unset/)
      expect(reason).not.toContain('moves a ticket')
    })

    it('word each command of the line family on its own, from one table', () => {
      expect(reasonOf(delegated('sf workflow line create --milestone 1.8.0'))).not.toContain('syncs the lines')
      expect(reasonOf(delegated('sf workflow line sync'))).toContain('sf workflow line sync')
      expect(reasonOf(delegated('sf workflow line move 1439 1.8.0'))).toContain('sf workflow line move')
      expect(reasonOf(delegated('sf workflow line land 1.7.0'))).toContain('sf workflow line land')
      expect(reasonOf(delegated('sf workflow line create --milestone 1.8.0'))).toContain('sf workflow line create')
    })

    it('never tell the agent a way around the guard', () => {
      const commands = ['SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog', `${WORKFLOW} update-status 1 X --skip-local-ci r`, 'gh issue edit 1 --add-label nature:internal']
      for (const command of commands) {
        const reason = reasonOf(call(command))
        expect(reason).not.toMatch(/=1\b/)
        expect(reason).not.toMatch(/--add-label/)
        expect(reason).not.toMatch(/unset|disableAllHooks|--no-verify/)
      }
    })
  })
})

// #1251 — the guard hook also refuses a line that is not one plain command: a chain, a substitution, a loop, an
// inline script, a file written through a heredoc. The other rules are read first and keep their reasons.
describe('evaluateToolCall: the shell shape rule', () => {
  const shaped = (command: string, extra: Partial<ToolCall> = {}): ToolCall => call(command, { shellShape: 'refuse', ...extra })
  const decide = (command: string, extra: Partial<ToolCall> = {}) => evaluateToolCall(shaped(command, extra))
  const codex = (command: string, toolName = 'Bash'): ToolCall => ({ host: 'codex', toolName, command, cwd: PRIMARY })
  const COMMIT = 'git commit -m "$(cat <<\'EOF\'\nfix(#1): x\n\nbody\nEOF\n)"'

  describe('refuses', () => {
    it.each([
      ['a substitution', 'kill $(lsof -tiTCP:4325 -sTCP:LISTEN)', 'shell-substitution'],
      ['a backtick', 'echo `date`', 'shell-substitution'],
      ['a double-quoted substitution in a pipe', 'grep "$(whoami)" f | head', 'shell-substitution'],
      ['a process substitution', 'diff <(a) <(b)', 'shell-substitution'],
      ['a for loop', 'for p in 4322 4323; do curl -s "localhost:$p"; done', 'shell-compound'],
      ['a while loop', 'while read l; do echo "$l"; done < f', 'shell-compound'],
      ['a conditional', 'if [ -f x ]; then echo y; fi', 'shell-compound'],
      ['a group', '{ a; b; }', 'shell-compound'],
      ['a subshell', '(cd x; ls)', 'shell-compound'],
      ['&&', 'cd apps/site && npm install && ls', 'shell-chain'],
      ['a semicolon', 'a; b; c', 'shell-chain'],
      ['||', 'a || b', 'shell-chain'],
      ['a newline', 'a\nb', 'shell-chain'],
      ['a test and &&', '[[ -f x ]] && echo y', 'shell-chain'],
      ['a trailing &', 'sleep 5 &', 'shell-background'],
      ['an inline python script', "python3 - <<'E'\nprint(1)\nE", 'shell-inline-script'],
      ['python -c', 'python3 -c "print(1)"', 'shell-inline-script'],
      ['node -e', 'node -e "console.log(1)"', 'shell-inline-script'],
      ['bash -c', 'bash -c "a && b"', 'shell-inline-script'],
      ['env bash -c', 'env FOO=1 bash -c "a"', 'shell-inline-script'],
      ['timeout node -e', 'timeout 5 node -e "x"', 'shell-inline-script'],
      ['eval', 'eval "a"', 'shell-inline-script'],
      ['cat <<EOF > path', 'cat <<EOF > notes.md\nx\nEOF', 'shell-heredoc-write'],
      ['tee path <<EOF', 'tee notes.md <<EOF\nx\nEOF', 'shell-heredoc-write'],
      ['the commit message idiom on Claude Code, written with an unquoted delimiter', 'git commit -m "$(cat <<EOF\nmsg\nEOF\n)"', 'shell-substitution']
    ])('%s', (_name, command, expected) => {
      const decision = decide(command)
      expect(decision).toMatchObject({ decision: 'deny', rule: expected })
      expect(decision?.reason).toContain('Refused by the SaaSFoundry guard hook')
    })

    it('on Codex too: the same constructs, whatever its shell tool is called', () => {
      for (const toolName of ['Bash', 'exec_command', 'shell']) {
        expect(evaluateToolCall(codex('cd x && ls', toolName))).toMatchObject({ decision: 'deny', rule: 'shell-chain' })
        expect(evaluateToolCall(codex('kill $(pgrep x)', toolName))).toMatchObject({ rule: 'shell-substitution' })
        expect(evaluateToolCall(codex('for x in a; do b; done', toolName))).toMatchObject({ rule: 'shell-compound' })
        expect(evaluateToolCall(codex('python3 -c "x"', toolName))).toMatchObject({ rule: 'shell-inline-script' })
      }
    })

    it('when the mode is not given: absence means refuse', () => {
      const bare: ToolCall = { host: 'claude-code', toolName: 'Bash', command: 'a && b', cwd: PRIMARY }
      expect(evaluateToolCall(bare)).toMatchObject({ decision: 'deny', rule: 'shell-chain' })
    })

    it('from a delegated agent as well', () => {
      expect(evaluateToolCall(shaped('a && b', { agentId: 'agent-a1', cwd: WORKTREE }))).toMatchObject({ rule: 'shell-chain' })
    })
  })

  describe('leaves alone', () => {
    it.each([
      ['a plain command', 'git status --short'],
      ['a pipeline', 'npm test 2>&1 | tail -20'],
      ['a quoted ;', 'git commit -m "a; b && c"'],
      ['a heredoc fed to a filter', "cat <<'EOF' | wc -l\na; b\nEOF"],
      ['a script file', 'node scripts/build.js -e x'],
      ['an escaped ; of find', "find . -name '*.ts' -exec grep -l x {} \\;"],
      ['the commit message from a file', 'git commit -F /tmp/1251-message.txt']
    ])('%s', (_name, command) => {
      expect(decide(command)).toBeUndefined()
    })

    it('a quoted-heredoc commit message on Claude Code, which does not ask about it; not on Codex', () => {
      expect(decide(COMMIT)).toBeUndefined()
      expect(evaluateToolCall(codex(COMMIT))).toMatchObject({ decision: 'deny', rule: 'shell-substitution' })
    })

    it('a PowerShell line, which the bash lexer would misread, while the other rules still apply', () => {
      expect(decide('a; b && c $(x)', { toolName: 'PowerShell' })).toBeUndefined()
      expect(decide('SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog; b', { toolName: 'PowerShell' })).toMatchObject({ rule: 'bypass-variable' })
    })

    it('a tool that is not a shell', () => {
      expect(decide('a && b', { toolName: 'Edit' })).toBeUndefined()
      expect(evaluateToolCall(codex('a && b', 'apply_patch'))).toBeUndefined()
    })

    it('every line, when the mode is off', () => {
      expect(evaluateToolCall(call('a && b; for x in y; do z; done'))).toBeUndefined()
    })
  })

  describe('is read after the other rules', () => {
    it('a bypass variable keeps its refusal and its reason', () => {
      const decision = decide('SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog && b')
      expect(decision).toMatchObject({ rule: 'bypass-variable' })
      expect(decision?.reason).toBe(evaluateToolCall(call('SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog'))?.reason)
    })

    it('a nature label, --skip-local-ci and a delegated merge keep theirs', () => {
      expect(decide('a && gh issue edit 1 --add-label nature:internal')).toMatchObject({ rule: 'nature-label' })
      expect(decide(`a; ${WORKFLOW} update-status 1 X --skip-local-ci r`)).toMatchObject({ rule: 'skip-local-ci' })
      expect(decide('cd x && gh pr merge 12', { agentId: 'agent-a1', cwd: WORKTREE })).toMatchObject({ rule: 'merge' })
    })

    it('the rules of the escape hatches that apply only to a delegated agent do not turn into shape refusals for the session', () => {
      expect(decide('gh pr merge 12')).toBeUndefined()
      expect(decide('cd x && gh pr merge 12')).toMatchObject({ rule: 'shell-chain' })
    })
  })

  describe('the warn mode', () => {
    it('flags the line with the same corrective text, and does not deny it', () => {
      const warned = evaluateToolCall(shaped('cd apps/site && npm install', { shellShape: 'warn' }))
      expect(warned).toMatchObject({ decision: 'warn', rule: 'shell-chain' })
      expect(warned?.reason).toContain('guard hook warning')
      expect(warned?.reason).not.toContain('Refused')
      expect(warned?.reason).toContain('1. `cd apps/site` 2. `npm install`')
      expect(warned?.reason).toContain('next time')
    })

    it('still denies a bypass: the escape hatches do not depend on the mode', () => {
      expect(evaluateToolCall(shaped('SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog', { shellShape: 'warn' }))).toMatchObject({ decision: 'deny', rule: 'bypass-variable' })
    })
  })

  describe('what the hook prints', () => {
    it('denies the call for a refusal, and adds the same text as context for a warning, never an allow', () => {
      const refused = evaluateToolCall(shaped('a && b'))!
      const warned = evaluateToolCall(shaped('a && b', { shellShape: 'warn' }))!

      expect(guardHookOutput(refused)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: refused.reason } })
      expect(guardHookOutput(warned)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: warned.reason } })
      expect(JSON.stringify([guardHookOutput(refused), guardHookOutput(warned)])).not.toContain('"allow"')
    })

    it('denies a bypass the same way whatever the mode', () => {
      const bypass = evaluateToolCall(shaped('SF_WORKFLOW_BYPASS_NATURE_GUARD=1 prog', { shellShape: 'warn' }))!
      expect(guardHookOutput(bypass).hookSpecificOutput.permissionDecision).toBe('deny')
    })
  })

  describe('the reasons', () => {
    const reasonOf = (command: string, host: 'claude-code' | 'codex' = 'claude-code') => (host === 'codex' ? evaluateToolCall(codex(command)) : decide(command))?.reason ?? ''

    it('quote the commands of a chain in order, and tell the agent to drop a cd', () => {
      const reason = reasonOf('cd apps/site && npm install && ls')
      expect(reason).toContain('chains commands with &&')
      expect(reason).toContain('1. `cd apps/site` 2. `npm install` 3. `ls`')
      expect(reason).toContain('Drop `cd <dir> &&`')
      expect(reason).toContain('git -C <dir>')
    })

    it('say what to do with a ||, a semicolon and a newline', () => {
      expect(reasonOf('a || b')).toContain('only if `a` failed')
      expect(reasonOf('a; b')).toContain('chains commands with ;')
      expect(reasonOf('a\nb')).toContain('chains commands with a newline')
    })

    it('name the command a substitution runs, and the line to run after it', () => {
      const reason = reasonOf('kill $(lsof -tiTCP:4325 -sTCP:LISTEN)')
      expect(reason).toContain('command substitution ($(…))')
      expect(reason).toContain('`lsof -tiTCP:4325 -sTCP:LISTEN`')
      expect(reason).toContain('`kill <output>`')
    })

    it('send a commit message written through a heredoc to a file', () => {
      const reason = reasonOf('git commit -m "$(cat <<\'EOF\'\nmsg\nEOF\n)"', 'codex')
      expect(reason).toContain('git commit -F <file>')
      expect(reason).toContain('--body-file <file>')
      expect(reason).toContain('your file-editing tool')
    })

    it('send an inline script to a file, and a file written by a heredoc to the file tools', () => {
      expect(reasonOf('python3 -c "x"')).toContain('inline script (`python3 -c`)')
      expect(reasonOf('python3 -c "x"')).toContain('Write the script to a scratch file with the Write tool')
      expect(reasonOf('eval "x"')).toContain('without `eval`')
      const written = reasonOf('cat <<EOF > notes.md\nx\nEOF')
      expect(written).toContain('Create the file with the Write tool')
      expect(written).toContain('the Edit tool')
    })

    it('name the loop, the conditional and the group', () => {
      expect(reasonOf('for x in a; do b; done')).toContain('a `for` loop')
      expect(reasonOf('if a; then b; fi')).toContain('an `if` conditional')
      expect(reasonOf('{ a; }')).toContain('a `{ … }` group')
      expect(reasonOf('(a)')).toContain('a `( … )` subshell')
    })

    it('send a background job to the background option of the host', () => {
      expect(reasonOf('sleep 5 &')).toContain('`run_in_background` option of the Bash tool')
      expect(reasonOf('sleep 5 &', 'codex')).toContain("shell tool's background option")
      expect(reasonOf('sleep 5 &', 'codex')).not.toContain('run_in_background')
    })

    it('word the tools per host: Write on Claude Code, the file tool on Codex', () => {
      expect(reasonOf('python3 -c x')).toContain('the Write tool')
      expect(reasonOf('python3 -c x', 'codex')).toContain('your file-editing tool')
      expect(reasonOf('python3 -c x', 'codex')).not.toContain('Write tool')
    })

    it('list what else the line holds', () => {
      const reason = reasonOf('kill $(a) && b')
      expect(reason).toContain('command substitution')
      expect(reason).toContain('It also contains a chain of commands.')
    })

    it('quote at most six commands of a chain', () => {
      const reason = reasonOf('a; b; c; d; e; f; g; h')
      expect(reason).toContain('6. `f`')
      expect(reason).not.toContain('7. ')
      expect(reason).toContain('(2 more)')
    })

    it('never tell the agent a way around the guard', () => {
      for (const command of ['a && b', 'kill $(a)', 'for x in a; do b; done', 'python3 -c x', 'sleep 5 &', 'cat <<EOF > f\nx\nEOF']) {
        for (const host of ['claude-code', 'codex'] as const) {
          const reason = reasonOf(command, host)
          expect(reason).not.toMatch(/shell-guard|shellShape|--no-verify|unset|disableAllHooks|SF_WORKFLOW_BYPASS|escape hatch/i)
          expect(reason).not.toMatch(/\boff\b/)
        }
      }
    })
  })
})

// #1478 — bash and zsh decode the escapes of an ANSI-C string, `$'…'`, before they read the word: `sf workflow $'\x6c'ine sync` runs `sf workflow line sync`.
// The guard reads the word the shell runs, so the rule that refuses the plain command refuses this one.
describe('ANSI-C quoting', () => {
  const words = (input: string): string[][] => parseShell(input).map((command) => command.words)

  describe("parseShell decodes the escapes of $'…'", () => {
    it.each([
      ['hex', "sf workflow $'\\x6c'ine sync", ['sf', 'workflow', 'line', 'sync']],
      ['hex, one digit', "echo $'\\x6'", ['echo', '\x06']],
      ['hex, a digit too many', "echo $'\\x6cc'", ['echo', 'lc']],
      ['octal', "sf workflow $'\\154'ine sync", ['sf', 'workflow', 'line', 'sync']],
      ['octal, one digit', "echo $'\\7'", ['echo', '\x07']],
      ['octal, past 255', "echo $'\\777'", ['echo', '\u00ff']],
      ['unicode, four digits', "sf workflow $'\\u006c'ine sync", ['sf', 'workflow', 'line', 'sync']],
      ['unicode, one digit', "echo $'\\u6'", ['echo', '\x06']],
      ['unicode, eight digits', "sf workflow $'\\U0000006c'ine sync", ['sf', 'workflow', 'line', 'sync']],
      ['unicode, beyond the first plane', "echo $'\\U0001F600'", ['echo', '\u{1F600}']],
      ['control character', "echo $'\\cA'", ['echo', '\x01']],
      ['the single-character escapes', "echo $'\\a\\b\\e\\E\\f\\n\\r\\t\\v\\\\\\'\\\"\\?'", ['echo', '\x07\b\x1b\x1b\f\n\r\t\v\\\'"?']],
      ['an escape the shell does not know, kept as written', "echo $'\\q'", ['echo', '\\q']],
      ['hex and unicode without a digit, kept as written', "echo $'\\xg\\ug'", ['echo', '\\xg\\ug']],
      ['a NUL, which ends the text the shell keeps', "echo $'ab\\x00cd'", ['echo', 'ab']],
      ['an escaped quote, which does not close the string', "echo $'it\\'s; not a chain'", ['echo', "it's; not a chain"]]
    ])('%s', (_form, input, expected) => {
      expect(words(input)).toEqual([expected])
    })

    it('puts the decoded text in the word it stands in, before and after', () => {
      expect(words("sf workflow $'\\x6c'ine sync")).toEqual([['sf', 'workflow', 'line', 'sync']])
      expect(words("sf $'\\167'orkflow $'\\154\\151\\156\\145' $'syn'$'\\143'")).toEqual([['sf', 'workflow', 'line', 'sync']])
      expect(words("sf $'\\x77or'kflow line")).toEqual([['sf', 'workflow', 'line']])
    })

    it('reads an unterminated string to the end of the line', () => {
      expect(words("echo $'a\\x62")).toEqual([['echo', 'ab']])
    })

    it('does not decode text in double quotes, after a backslash, or in single quotes: there the shell does not', () => {
      expect(words('echo "$\'\\x6c\'"')).toEqual([['echo', "$'\\x6c'"]])
      expect(words("echo '$'\\''\\x6c'")).toEqual([['echo', "$'\\x6c"]])
      expect(words("echo \\$'\\x6c'")).toEqual([['echo', '$\\x6c']])
    })
  })

  describe('evaluateToolCall refuses what the decoded words say', () => {
    it.each([
      ['hex', "sf workflow $'\\x6c'ine sync", 'line-sync'],
      ['octal', "sf workflow $'\\154'ine sync", 'line-sync'],
      ['unicode', "sf workflow $'\\u006c'ine sync", 'line-sync'],
      ['a long unicode escape', "sf workflow $'\\U0000006c'ine sync", 'line-sync'],
      ['every character of the word', "sf workflow $'\\x6c\\x69\\x6e\\x65' sync", 'line-sync'],
      ['the verb of a creation', "sf workflow line $'\\x63'reate --milestone 1.8.0", 'line-create'],
      ['the verb of a move, in octal', "sf workflow line $'\\155'ove 1439 1.8.0", 'line-move'],
      ['the program word', "sf $'\\167'orkflow line sync", 'line-sync'],
      ['a merge', "gh pr $'\\x6d'erge 12", 'merge'],
      ['a ready', "gh pr $'\\u0072'eady 12", 'ready-pr'],
      ['the consent', "sf agents $'\\x64'elegation allow", 'delegation-consent'],
      ['a security choice', "sf $'\\163'ecurity scan keep", 'security-choice'],
      ['a bypass variable', "SF_WORKFLOW_BYPASS_$'\\x58'=1 prog", 'bypass-variable'],
      ['a skip flag', `${WORKFLOW} update-status 1 "AI testing" --skip-local-$'\\143'i x`, 'skip-local-ci'],
      ['a nature label', "gh issue edit 1 --add-label $'\\x6e'ature:internal", 'nature-label']
    ])('%s', (_form, command, expected) => {
      expect(rule(delegated(command))).toBe(expected)
    })

    it('leaves the dry run of a decoded command alone, as it does the plain one', () => {
      expect(rule(delegated("sf workflow $'\\x6c'ine sync --dry-run"))).toBeUndefined()
      expect(rule(delegated("sf workflow $'\\x6c'ine list"))).toBeUndefined()
    })

    it('reads the interpreter whose name is decoded, for the shell shape rule too', () => {
      const shape = (command: string): GuardRule | undefined => rule(call(command, { shellShape: 'refuse' }))
      expect(shape("$'\\x6e'ode -e 'x'")).toBe('shell-inline-script')
      expect(shape("$'\\160'ython3 -c 'x'")).toBe('shell-inline-script')
      expect(shape("echo $'a;b $(x)'")).toBeUndefined()
    })
  })
})
