import * as jiraNatureWrite from '../../../harness/jira-nature-write'
import * as shellShape from '../../../harness/shell-shape'
import { evaluateToolCall, type GuardRule, MAX_COMMAND_BYTES, type ToolCall } from '../../../harness/tool-call-guard'

// #1582 — a nature label is the developer's to give, on Jira as on GitHub: the hook refuses the `curl` and `acli` calls that write one, to every agent, and
// `--nature` given to `jira-cli.sh` by a delegated agent. No call is made here: the guard reads the text of a command.

const WORKTREE = '/work/project/.claude/worktrees/agent-a1'
const call = (command: string, extra: Partial<ToolCall> = {}): ToolCall => ({ host: 'claude-code', toolName: 'Bash', command, cwd: '/work/project', shellShape: 'off', ...extra })
const delegated = (command: string): ToolCall => call(command, { agentId: 'agent-a1', cwd: WORKTREE })
const rule = (input: ToolCall): GuardRule | undefined => evaluateToolCall(input)?.rule

const SITE = 'https://your-domain.atlassian.net/rest/api/3'
const GATEWAY = 'https://api.atlassian.com/ex/jira/00000000-0000-0000-0000-000000000000/rest/api/3'
const ISSUE = `${SITE}/issue/PROJ-12`
const ADD = '{"update":{"labels":[{"add":"nature:internal"}]}}'
const FIELDS = '{"fields":{"labels":["nature:bundled-pr"]}}'
const REMOVE = '{"update":{"labels":[{"remove":"nature:internal"}]}}'
const ESCAPED = ADD.replace(/"/g, '\\"')

const REFUSED: [string, string][] = [
  // the body, as curl takes it
  ['-d', `curl -X PUT ${ISSUE} -d '${ADD}'`],
  ['--data', `curl --request PUT --data '${ADD}' ${ISSUE}`],
  ['--data=', `curl --request=PUT --data='${ADD}' ${ISSUE}`],
  ['--data-raw', `curl -X PUT ${ISSUE} --data-raw '${ADD}'`],
  ['--data-binary', `curl -X PUT ${ISSUE} --data-binary '${ADD}'`],
  ['--json', `curl -X PUT --json '${ADD}' ${ISSUE}`],
  ['--json in two parts', `curl --json '{"fields":{"labels":["nature:' --json 'internal"]}}' ${SITE}/issue`],
  ['a body glued to -d', `curl -XPUT -d'${ADD}' ${ISSUE}`],
  ['a cluster of options', `curl -sSfd '${ADD}' -X PUT ${ISSUE}`],
  ['a cluster with the method', `curl -sXPUT ${ISSUE} -d '${ADD}'`],
  ['a cluster with the body glued', `curl -sd'${ADD}' -X PUT ${ISSUE}`],
  ['a body in double quotes', `curl -X PUT ${ISSUE} -d "${ESCAPED}"`],
  ['a body in ANSI-C quotes', `curl -X PUT ${ISSUE} -d $'${ESCAPED}'`],
  ['quotes inside the label', `curl -X PUT ${ISSUE} -d '{"update":{"labels":[{"add":"natu''re:inter'nal'"}]}}'`],
  ['a JSON escape in the label', `curl -X PUT ${ISSUE} -d '{"fields":{"labels":["nature\\u003ainternal"]}}'`],
  ['spaces in the JSON', `curl -X PUT ${ISSUE} -d '{ "update": { "labels": [ { "add" : "nature:internal" } ] } }'`],
  ['line continuations', `curl -X PUT \\\n  -H 'Content-Type: application/json' \\\n  -d '${ADD}' \\\n  ${ISSUE}`],
  ['a body on several lines', `curl -X PUT ${ISSUE} -d '{\n  "update": {\n    "labels": [{ "add": "nature:internal" }]\n  }\n}'`],
  ['a removal beside an addition', `curl -X PUT ${ISSUE} -d '{"update":{"labels":[{"remove":"nature:user-facing"},{"add":"nature:internal"}]}}'`],
  ['a set', `curl -X PUT ${ISSUE} -d '{"update":{"labels":[{"set":["a","nature:internal"]}]}}'`],
  ['another case', `curl -X PUT ${ISSUE} -d '{"fields":{"labels":["Nature:Internal"]}}'`],
  // the body that comes from the line
  ['a heredoc', `curl -X PUT ${ISSUE} --data-binary @- <<'EOF'\n${ADD}\nEOF`],
  ['a here-string', `curl -X PUT ${ISSUE} -d @- <<< '${ADD}'`],
  ['a pipe', `echo '${ADD}' | curl -X PUT ${ISSUE} -d @-`],
  ['a pipe to a glued -d@-', `echo '${ADD}' | curl -X PUT ${ISSUE} -d@-`],
  ['a pipe to an upload', `echo '${ADD}' | curl -X PUT -T - ${ISSUE}`],
  ['a jq program and an argument', `jq -n --arg l nature:internal '{fields:{labels:[$l]}}' | curl -X PUT ${ISSUE} --json @-`],
  ['a jq program with the label in it', `jq '.fields.labels += ["nature:internal"]' body.json | curl -X PUT ${ISSUE} -d @-`],
  ['a jq program in a quoted substitution', `curl -X PUT ${ISSUE} -d "$(jq '.fields.labels += ["nature:internal"]' body.json)"`],
  ['a list of labels given to jq', `echo '["nature:internal"]' | jq '{fields:{labels:.}}' | curl -X PUT ${ISSUE} -d @-`],
  ['a printf', `printf '{"fields":{"labels":["%s"]}}' nature:internal | curl -X PUT ${ISSUE} -d @-`],
  ['a file written on the same line', `echo '${ADD}' > /tmp/b.json && curl -X PUT ${ISSUE} -d @/tmp/b.json`],
  ['a heredoc written to a file on the same line', `cat > /tmp/b.json <<EOF\n${ADD}\nEOF\ncurl -X PUT ${ISSUE} -d @/tmp/b.json`],
  ['a quoted substitution of a heredoc', `curl -X PUT ${ISSUE} -d "$(cat <<'EOF'\n{"update": {"labels": [{"add": "nature:internal"}]}}\nEOF\n)"`],
  ['a quoted substitution of jq', `curl -X PUT ${ISSUE} -d "$(jq -n --arg l nature:internal '{fields:{labels:[$l]}}')"`],
  ['a substitution', `curl -X PUT ${ISSUE} -d $(jq -n '{fields:{labels:["nature:internal"]}}')`],
  ['backticks', `curl -X PUT ${ISSUE} -d \`jq -n '{fields:{labels:["nature:internal"]}}'\``],
  ['a process substitution', `curl -X PUT ${ISSUE} -d @<(echo '${ADD}')`],
  ['xargs', `echo '${ADD}' | xargs -0 curl -X PUT ${ISSUE} -d`],
  ['xargs with a placeholder', `echo '${ADD}' | xargs -0 -I{} curl -X PUT ${ISSUE} -d {}`],
  ['backticks glued to the option', `curl -X PUT ${ISSUE} --data=\`jq -n '{fields:{labels:["nature:internal"]}}'\``],
  ['a jq program that ends in an operation', `jq -n '.update.labels = [{"add":"nature:internal"}]' | curl -X PUT ${ISSUE} -d @-`],
  ['a heredoc whose words the quotes cut', `curl -X PUT ${ISSUE} -d "$(cat <<'EOF'\n{"fields": {"labels": ["a b", "nature:internal"]}}\nEOF\n)"`],
  ['a JSON escape beside a variable outside a string', `curl -X PUT ${ISSUE} -d '{"id":'$ID',"fields":{"labels":["nature\\u003ainternal"]}}'`],
  ['a configuration on standard input', `curl -K - <<'EOF'\nurl = "${ISSUE}"\nrequest = PUT\ndata = "${ESCAPED}"\nEOF`],
  ['a variable of curl', `curl --variable l=nature:internal --expand-json '{"fields":{"labels":["{{l}}"]}}' -X PUT ${ISSUE}`],
  // variables
  ['a body in a variable', `BODY='${ADD}'; curl -X PUT ${ISSUE} -d "$BODY"`],
  ['an exported body', `export BODY='${ADD}'\ncurl -X PUT ${ISSUE} -d "\${BODY}"`],
  ['a label in a variable', `L=nature:internal; curl -X PUT ${ISSUE} -d '{"fields":{"labels":["'"$L"'"]}}'`],
  ['half a label in a variable', `K=internal; curl -X PUT ${ISSUE} -d "{\\"fields\\":{\\"labels\\":[\\"nature:$K\\"]}}"`],
  ['a nature the line does not say', `curl -X PUT ${ISSUE} -d "{\\"fields\\":{\\"labels\\":[\\"nature:$K\\"]}}"`],
  ['the default of a variable', `curl -X PUT ${ISSUE} -d "{\\"fields\\":{\\"labels\\":[\\"\${L:-nature:internal}\\"]}}"`],
  ['a label built in two steps', `L=nature:; L+=internal; curl -X PUT ${ISSUE} -d "{\\"fields\\":{\\"labels\\":[\\"$L\\"]}}"`],
  ['a label read into a variable', `read -r L <<< nature:internal; curl -X PUT ${ISSUE} -d "{\\"fields\\":{\\"labels\\":[\\"$L\\"]}}"`],
  ['a loop', `for L in nature:internal; do curl -X PUT ${ISSUE} -d "{\\"fields\\":{\\"labels\\":[\\"$L\\"]}}"; done`],
  ['a variable outside a string', `curl -X PUT ${ISSUE} -d '{"id":'$ID',"fields":{"labels":["nature:internal"]}}'`],
  ['an address in a variable', `curl -X PUT "$URL" -d '${ADD}'`],
  ['the program in a variable', `C=curl; $C -X PUT ${ISSUE} -d '${ADD}'`],
  ['the program and its options in a variable', `C="curl -X PUT"; $C ${ISSUE} -d '${ADD}'`],
  ['the options of acli in a variable', 'O="--yes --labels nature:internal"; acli jira workitem edit --key PROJ-12 $O'],
  // the address
  ['the address first', `curl ${ISSUE} -X PUT -d '${ADD}'`],
  ['--url', `curl --url ${ISSUE} -X PUT -d '${ADD}'`],
  ['--url=', `curl --url=${ISSUE} -X PUT -d '${ADD}'`],
  ['the gateway', `curl -X PUT ${GATEWAY}/issue/PROJ-12 -d '${ADD}'`],
  ['a site without a scheme', `curl -X PUT your-domain.atlassian.net/rest/api/2/issue/PROJ-12 -d '${ADD}'`],
  ['a site of the team', `curl -X PUT https://jira.example.com/rest/api/latest/issue/10001 -d '${ADD}'`],
  ['a query after the key', `curl -X PUT '${ISSUE}?notifyUsers=false&x=/comment' -d '${ADD}'`],
  ['a path that climbs', `curl -X PUT ${ISSUE}/comment/.. -d '${ADD}'`],
  ['an encoded path', `curl -X PUT ${SITE}/%69ssue/PROJ-12 -d '${ADD}'`],
  ['a site in a variable', `curl -u "$EMAIL:$TOKEN" -X PUT "$SITE/rest/api/3/issue/$KEY" -d '${ADD}'`],
  ['a site in a substitution', `curl -X PUT https://$(cat site)/rest/api/3/issue/PROJ-12 -d '${ADD}'`],
  ['a creation', `curl -X POST ${SITE}/issue -d '${FIELDS}'`],
  ['a creation with no method', `curl ${SITE}/issue --json '${FIELDS}'`],
  ['several creations', `curl -X POST ${SITE}/issue/bulk -d '{"issueUpdates":[${FIELDS}]}'`],
  ['a transition', `curl -X POST ${ISSUE}/transitions -d '{"transition":{"id":"3"},"update":{"labels":[{"add":"nature:internal"}]}}'`],
  [
    'a bulk edit',
    `curl -X POST ${SITE}/bulk/issues/fields -d '{"editedFieldsInput":{"labelsFields":[{"fieldId":"labels","labels":[{"name":"nature:internal"}],"bulkEditMultiSelectFieldOption":"ADD"}]}}'`
  ],
  ['a second request after a search', `curl ${SITE}/search/jql -d '{"jql":"x"}' --next -X PUT ${ISSUE} -d '${ADD}'`],
  // what starts it
  ['a path to curl', `/usr/bin/curl -X PUT ${ISSUE} -d '${ADD}'`],
  ['curl.exe', `curl.exe -X PUT ${ISSUE} -d '${ADD}'`],
  ['env', `env A=1 curl -X PUT ${ISSUE} -d '${ADD}'`],
  ['timeout', `timeout 60 curl -X PUT ${ISSUE} -d '${ADD}'`],
  ['bash -c', `bash -c "curl -X PUT ${ISSUE} -d '${ESCAPED}'"`],
  ['the queue', `sf ci queue run -- curl -X PUT ${ISSUE} -d '${ADD}'`],
  // acli
  ['acli edit', 'acli jira workitem edit --key PROJ-12 --labels nature:internal --yes'],
  ['acli edit, options first', 'acli jira workitem edit --yes --labels=nature:bundled-pr --key PROJ-12'],
  ['acli edit, a list', 'acli jira workitem edit --key PROJ-12 --labels "a, nature:internal"'],
  ['acli edit, a list with =', 'acli jira workitem edit --key PROJ-12 --labels=a,nature:internal'],
  ['acli edit, -l', 'acli jira workitem edit --key PROJ-12 -l nature:internal'],
  ['acli edit, a value glued to -l', 'acli jira workitem edit --key PROJ-12 -lnature:internal'],
  ['acli edit, a cluster', 'acli jira workitem edit --key PROJ-12 -yl nature:internal'],
  ['acli edit, a quoted value of the list', `acli jira workitem edit --key PROJ-12 --labels '"nature:internal",a'`],
  ['acli edit, a removal beside it', 'acli jira workitem edit --key PROJ-12 --remove-labels nature:user-facing --labels nature:internal'],
  ['acli edit, line continuations', 'acli jira workitem edit \\\n  --key PROJ-12 \\\n  --labels nature:internal'],
  ['acli create', 'acli jira workitem create --project PROJ --type Task --summary T --label nature:internal'],
  ['acli create, -l', 'acli jira workitem create -p PROJ -t Task -s T -l "nature:bundled-pr"'],
  ['acli, a variable', 'L=nature:internal; acli jira workitem edit --key PROJ-12 --labels "$L"'],
  ['acli, half a label in a variable', 'acli jira workitem edit --key PROJ-12 --labels "nature:$K"'],
  ['acli, a substitution', 'acli jira workitem edit --key PROJ-12 --labels $(echo nature:internal)'],
  ['acli, xargs', 'echo nature:internal | xargs acli jira workitem edit --key PROJ-12 --yes --labels'],
  ['acli, a file written on the same line', `echo '{"labels":["nature:internal"]}' > b.json && acli jira workitem edit --from-json b.json`],
  ['acli, a cluster with the value glued', 'acli jira workitem edit --key PROJ-12 -ylnature:internal'],
  ['acli, a cluster with = and the value', 'acli jira workitem edit --key PROJ-12 -yl=nature:internal'],
  ['acli, a heredoc read as a file', `acli jira workitem edit --from-json /dev/stdin <<'EOF'\n{"issues":["PROJ-12"],"labels":["nature:internal"]}\nEOF`],
  ['acli, a here-string read as a file', `acli jira workitem create --from-json=/dev/stdin <<< '{"labels":["nature:internal"]}'`],
  ['acli, a placeholder of xargs', 'echo nature:internal | xargs -I{} acli jira workitem edit --key PROJ-12 --yes --labels {}'],
  ['acli, a placeholder apart and glued', 'echo nature:internal | xargs -I % acli jira workitem edit --key PROJ-12 --yes --labels=%'],
  ['acli, the placeholder of --replace', 'echo nature:internal | xargs --replace acli jira workitem edit --key PROJ-12 --yes --labels {}'],
  ['jq, a removal beside an addition', `jq -n --arg l nature:internal '{update:{labels:[{remove:"x"},{add:$l}]}}' | curl -X PUT ${ISSUE} -d @-`],
  ['jq, a removal beside a list', `jq --arg l nature:internal '.fields.labels = [$l] | del(.x)' b.json | curl -X PUT ${ISSUE} -d @-`],
  ['jq, a removal beside a label at an index', `jq 'del(.x) | .fields.labels[0]="nature:internal"' b.json | curl -X PUT ${ISSUE} -d @-`],
  ['jq, a removal beside a label at the last index', `jq 'del(.a) | .fields.labels[-1]="nature:internal"' b.json | curl -X PUT ${ISSUE} -d @-`],
  ['jq, a removal beside labels in brackets', `jq -n --arg l nature:internal '{update:{labels:([$l])}} | del(.x)' | curl -X PUT ${ISSUE} -d @-`],
  ['jq, a removal beside setpath', `jq 'del(.x) | setpath(["fields","labels",0]; "nature:internal")' b.json | curl -X PUT ${ISSUE} -d @-`],
  ['jq, setpath in a quoted substitution', `curl -X PUT ${ISSUE} -d "$(jq 'del(.x) | setpath(["fields","labels",0]; "nature:internal")' b.json)"`],
  ['jq, an index in a quoted substitution', `curl -X PUT ${ISSUE} -d "$(jq 'del(.x) | .fields.labels[0] = "nature:internal"' b.json)"`],
  ['acli, a placeholder of xargs in a cluster', 'echo nature:internal | xargs -0I% acli jira workitem edit --key PROJ-12 --yes --labels %'],
  ['acli, a placeholder of xargs after a cluster', 'echo nature:internal | xargs -0I % acli jira workitem edit --key PROJ-12 --yes --labels %'],
  ['acli, a path', '/opt/homebrew/bin/acli jira workitem edit --key PROJ-12 --labels nature:internal']
]

const ALLOWED: [string, string][] = [
  ['a removal', `curl -X PUT ${ISSUE} -d '${REMOVE}'`],
  ['a removal after variables that double', `A=xx;${'A=$A$A;'.repeat(60)}curl -X PUT ${ISSUE} -d '${REMOVE}'`],
  ['a removal through a pipe', `echo '${REMOVE}' | curl -X PUT ${ISSUE} -d @-`],
  ['a removal in a variable', `BODY='${REMOVE}'; curl -X PUT ${ISSUE} -d "$BODY"`],
  ['a removal in a quoted substitution', `curl -X PUT ${ISSUE} -d "$(cat <<'EOF'\n{"update": {"labels": [{"remove": "nature:internal"}]}}\nEOF\n)"`],
  [
    'a bulk removal',
    `curl -X POST ${SITE}/bulk/issues/fields -d '{"editedFieldsInput":{"labelsFields":[{"fieldId":"labels","labels":[{"name":"nature:internal"}],"bulkEditMultiSelectFieldOption":"REMOVE"}]}}'`
  ],
  ['a removal by jq and an argument', `jq -n --arg l nature:internal '{update:{labels:[{remove:$l}]}}' | curl -X PUT ${ISSUE} -d @-`],
  ['a removal by jq in a quoted substitution', `curl -X PUT ${ISSUE} -d "$(jq -n --arg l nature:internal '{update:{labels:[{remove:$l}]}}')"`],
  ['a removal by jq -=', `jq '.fields.labels -= ["nature:internal"]' b.json | curl -X PUT ${ISSUE} -d @-`],
  ['a removal by jq select', `jq '.fields.labels |= map(select(. != "nature:internal"))' b.json | curl -X PUT ${ISSUE} -d @-`],
  ['a removal by jq that compares the first label', `jq 'del(.fields.labels[] | select(. == "nature:internal"))' b.json | curl -X PUT ${ISSUE} -d @-`],
  ['a removal by printf', `printf '{"update":{"labels":[{"remove":"%s"}]}}' nature:internal | curl -X PUT ${ISSUE} -d @-`],
  ['a removal in a loop', `for L in nature:internal nature:bundled-pr; do curl -X PUT ${ISSUE} -d "{\\"update\\":{\\"labels\\":[{\\"remove\\":\\"$L\\"}]}}"; done`],
  ['a comment with a token and a body that is no JSON', `curl --oauth2-bearer "$TOKEN" -X POST ${ISSUE}/comment -d "{\\"id\\":$N,\\"body\\":\\"labels: 'nature:internal'\\"}"`],
  ['a search', `curl -X POST ${SITE}/search/jql --json '{"jql":"labels = \\"nature:internal\\"","fields":["labels"]}'`],
  ['a search in the address', `curl -G ${SITE}/search/jql --data-urlencode 'jql=labels = "nature:internal"'`],
  ['a search at a variable', `curl -G "$URL" --data-urlencode 'jql=labels = "nature:internal"'`],
  ['a search through a pipe', `echo '{"jql":"labels = nature:internal"}' | curl ${SITE}/search/jql -d @-`],
  ['a read', `curl -s '${ISSUE}?fields=labels'`],
  ['a read, then a filter', `curl -s ${ISSUE} | jq '.fields.labels | index("nature:internal")'`],
  ['a read with a configuration, then a filter', `curl -K auth.cfg ${ISSUE} | grep "nature:internal"`],
  ['a comment that is the label', `curl -X POST ${ISSUE}/comment -d '{"body":"nature:internal"}'`],
  ['a comment that quotes the call', `curl -X POST ${ISSUE}/comment -d '{"body":"send {\\"labels\\":[\\"nature:internal\\"]}"}'`],
  ['a comment in a quoted substitution', `curl -u "$E:$T" -X POST ${ISSUE}/comment -d "$(cat <<'EOF'\n{"body": "labels: [nature:internal]"}\nEOF\n)"`],
  ['a comment through a pipe', `jq -n --arg b nature:internal '{body:$b}' | curl ${ISSUE}/comment -d @-`],
  ['a comment sent by an update', `curl -X PUT ${ISSUE} -d '{"update":{"comment":[{"add":{"body":"nature:internal"}}]}}'`],
  ['a description that mentions it', `curl -X PUT ${ISSUE} -d '{"fields":{"description":"the label nature:internal is the developer\\u0027s","labels":["ui"]}}'`],
  ['a title that is the label', `curl -X PUT ${ISSUE} -d '{"fields":{"labels":["ui"],"summary":"nature:internal"}}'`],
  ['a description in a quoted substitution', `curl -X PUT ${ISSUE} -d "$(cat <<'EOF'\n{"fields": {"description": "about nature:internal here"}}\nEOF\n)"`],
  ['another nature', `curl -X PUT ${ISSUE} -d '{"update":{"labels":[{"add":"nature:user-facing"}]}}'`],
  ['another label', `curl -X PUT ${ISSUE} -d '{"update":{"labels":[{"add":"ui"}]}}'`],
  ['a label that only starts like it', `curl -X PUT ${ISSUE} -d '{"fields":{"labels":["nature:internals"]}}'`],
  ['a file, whose content is not seen', `curl -X PUT ${ISSUE} -d @body.json`],
  ['a removal of the label from a file', `grep -v nature:internal labels.json | curl -X PUT ${ISSUE} -d @-`],
  ['another site', `curl -X POST https://example.com/hook -d '${FIELDS}'`],
  ['a page of the wiki', `curl -X POST https://your-domain.atlassian.net/wiki/rest/api/content -d '{"metadata":{"labels":[{"name":"nature:internal"}]}}'`],
  ['a text about the call', `echo "curl -X PUT ${ISSUE} -d ${ESCAPED}"`],
  ['a commit message', `git commit -m "docs: acli jira workitem edit --labels nature:internal is refused"`],
  ['acli, a removal', 'acli jira workitem edit --key PROJ-12 --remove-labels nature:internal --yes'],
  ['acli, a search', `acli jira workitem search --jql 'labels = "nature:internal"'`],
  ['acli, an edit of what a search finds', `acli jira workitem edit --jql 'labels = "nature:internal"' --labels ui`],
  ['acli, a comment', 'acli jira workitem comment create --key PROJ-12 --body "nature:internal"'],
  ['acli, a description', 'acli jira workitem create --project PROJ --type Task --summary "--labels nature:internal" --description "nature:internal"'],
  ['acli, another nature', 'acli jira workitem edit --key PROJ-12 --labels nature:user-facing'],
  ['acli, a view', 'acli jira workitem view PROJ-12 --fields labels']
]

describe('a nature label written to Jira (#1582)', () => {
  it.each(REFUSED)('refuses %s, to the session and to a delegated agent, on each host', (_name, command) => {
    expect(rule(call(command))).toBe('nature-label')
    expect(rule(delegated(command))).toBe('nature-label')
    expect(rule(call(command, { host: 'codex', toolName: 'exec_command' }))).toBe('nature-label')
  })

  it.each(ALLOWED)('allows %s', (_name, command) => {
    expect(rule(call(command))).toBeUndefined()
    expect(rule(delegated(command))).toBeUndefined()
  })

  it('names the rule and the developer', () => {
    const decision = evaluateToolCall(call(`curl -X PUT ${ISSUE} -d '${ADD}'`))
    expect(decision?.decision).toBe('deny')
    expect(decision?.reason).toContain('nature label (nature:internal or nature:bundled-pr)')
    expect(decision?.reason).toContain("the developer's call")
  })

  describe('--nature given to jira-cli.sh', () => {
    const CLI = '.claude/skills/sf-tool-jira/jira-cli.sh'
    it.each([
      ['a creation', `${CLI} create-ticket story "T" --nature internal`],
      ['--nature=', `${CLI} create-ticket story "T" --nature=bundled-pr`],
      ['another command', `${CLI} create-subtask PROJ-12 "T" --nature internal`],
      ['bash', `bash ${CLI} create-ticket story "T" --nature internal`],
      ['a variable', `N=internal; ${CLI} create-ticket story "T" --nature "$N"`],
      ['a variable the line does not set', `${CLI} create-ticket story "T" --nature "$N"`]
    ])('refuses %s to a delegated agent only', (_name, command) => {
      expect(rule(delegated(command))).toBe('nature-at-creation')
      expect(rule(call(command))).toBeUndefined()
    })

    it.each([
      ['another nature', `${CLI} create-ticket story "T" --nature user-facing`],
      ['another nature in a variable', `N=user-facing; ${CLI} create-ticket story "T" --nature "$N"`],
      ['a title that quotes it', `${CLI} create-ticket story "about --nature internal"`]
    ])('allows %s', (_name, command) => {
      expect(rule(delegated(command))).toBeUndefined()
    })
  })

  // An error lets the call through (the hook fails open), so an error of this reading must not reach the hook: the rules after it still refuse theirs.
  describe('when the reading fails', () => {
    beforeEach(() => {
      jest.spyOn(jiraNatureWrite, 'curlGivesNature').mockImplementation(() => {
        throw new Error('broken')
      })
    })
    afterEach(() => jest.restoreAllMocks())

    it('refuses the call that names a label, and leaves the others to the other rules', () => {
      expect(rule(call(`curl -X PUT ${ISSUE} -d '${ADD}'`))).toBe('nature-label')
      expect(rule(call(`curl ${ISSUE}`))).toBeUndefined()
      expect(rule(delegated(`curl ${ISSUE}; gh pr merge 12`))).toBe('merge')
      expect(rule(call(`curl ${ISSUE}; gh issue edit 1 --add-label nature:internal`))).toBe('nature-label')
    })
  })

  // A host lets a call through when the hook is slow: what the other rules refuse is refused before this reading starts.
  it('comes after every other rule', () => {
    const read = jest.spyOn(jiraNatureWrite, 'readLine')
    const write = `curl -X PUT ${ISSUE} -d '${ADD}'`
    expect(rule(delegated(`${write} | gh pr merge 12`))).toBe('merge')
    expect(rule(call(`${write} | gh issue edit 1 --add-label nature:internal`))).toBe('nature-label')
    expect(rule(call(`${write}; true`, { shellShape: 'refuse' }))).toBe('shell-chain')
    expect(read).not.toHaveBeenCalled()
    // a warning on the shape is no refusal: the label still is one
    expect(rule(call(`${write}; true`, { shellShape: 'warn' }))).toBe('nature-label')
    expect(rule(call(`curl ${ISSUE}; true`, { shellShape: 'warn' }))).toBe('shell-chain')
    read.mockRestore()
  })

  // A longer one could be padded until a rule is slow: nothing reads it, whatever it does
  describe('a command longer than 32 KB', () => {
    const padded = (bytes: number, unit = 'x'): string => `echo ${unit.repeat((bytes - 5) / Buffer.byteLength(unit))}`

    it('is refused before any rule reads it, to everybody and in every mode', () => {
      const read = jest.spyOn(shellShape, 'analyzeShellShape')
      const long = padded(MAX_COMMAND_BYTES + 1)
      for (const shellShape of ['refuse', 'warn', 'off'] as const)
        for (const input of [
          call(long, { shellShape }),
          { ...delegated(long), shellShape },
          call(long, { shellShape, host: 'codex', toolName: 'exec_command' }),
          call(long, { shellShape, toolName: 'PowerShell' })
        ])
          expect(evaluateToolCall(input)).toMatchObject({ decision: 'deny', rule: 'command-too-long' })
      expect(rule(call(`gh issue edit 1 --add-label nature:internal; ${long}`))).toBe('command-too-long')
      expect(read).not.toHaveBeenCalled()
      read.mockRestore()
      expect(evaluateToolCall(call(long))?.reason).toMatch(/longer than 32 KB.*Write the text it carries to a file with the Write tool/)
    })

    it('counts bytes, and reads one of exactly 32 KB', () => {
      expect(rule(call(padded(MAX_COMMAND_BYTES)))).toBeUndefined()
      expect(rule(call(padded(MAX_COMMAND_BYTES + 1, 'é')))).toBe('command-too-long')
    })

    it('is no text that a file tool writes', () => {
      expect(rule(call(padded(100_001), { toolName: 'Write' }))).toBeUndefined()
    })

    // The lines that took the hook past the 10 s of a host, at the longest size a rule still reads
    it.each([
      ['repeated assignments', 'A=1 '],
      ['a repeated launcher', 'env '],
      ['a repeated launcher that takes a time', 'timeout 1 '],
      ['spaces', ' '],
      ['commands', 'a;']
    ])('leaves %s before a write no time to pass', (_name, unit) => {
      const write = `curl -X PUT ${ISSUE} -d '${ADD}'`
      const line = `${unit.repeat(Math.floor((MAX_COMMAND_BYTES - write.length) / unit.length))}${write}`
      const start = process.hrtime.bigint()
      expect(evaluateToolCall({ ...delegated(line), shellShape: 'refuse' })?.decision).toBe('deny')
      expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(5_000)
    })
  })

  // Every pattern is linear on any text: each start a pattern can have, then 100,000 repeats of each character it can repeat. A pattern that is not takes
  // many seconds, or minutes, on one of these; all the starts of a line below take some tens of milliseconds together.
  describe('takes a linear time on a long repeat', () => {
    const STARTS = ['', 'remove:', 'remove', 'labels', '"labels":', 'nature', 'nature:', '--arg ', '%s', '-', '-d', 'BODY=', 'https://', '$', '${a-', '\\u', 'del', '$( ']
    const UNITS = [' ', '\t', '\n', '"', "'", '\\', '[', ']', '{', '}', ':', '=', ',', '/', '|', '+', '-', '$', '@', '%', '#', '?', '.', '!', '(', 'a', 'l', 's', '0', '_']
    const WORDS = [
      '%s',
      '%s ',
      '--arg ',
      '--arg a ',
      'remove',
      'remove:',
      'remove: ',
      'labels',
      'labels:',
      'labels: [',
      'nature',
      'nature:',
      'nature: ',
      'del',
      'add',
      '\\u0020',
      '\\"',
      ' "',
      '" ',
      '$a',
      '${a',
      '${a-',
      '+ ',
      '- ',
      '/rest',
      '%20',
      '://'
    ]
    const LIMIT = 20_000
    const REPEATS = 100_000

    it.each([...UNITS, ...WORDS].map((unit) => [JSON.stringify(unit), unit]))('of %s', (_name, unit) => {
      const start = process.hrtime.bigint()
      for (const first of STARTS) {
        const text = `${first}${unit.repeat(Math.floor(REPEATS / unit.length))}`
        for (const word of [text, `${text}nature x`, `${text}. {`]) {
          const client = { args: ['jira', 'workitem', 'edit', '-d', word, word, '--labels', word], bodies: [word], open: true, before: true, anywhere: true, placeholders: ['{}'] }
          jiraNatureWrite.readLine([{ words: [word], bodies: [word], assignments: [word], silent: false }])
          jiraNatureWrite.curlGivesNature(client)
          jiraNatureWrite.acliGivesNature(client)
          jiraNatureWrite.namesNatureLabel(word)
          jiraNatureWrite.isReservedNature(word)
          jiraNatureWrite.placeholdersOf([word])
        }
        // no use in going on once it is known to be slow
        if (Number(process.hrtime.bigint() - start) / 1e6 > LIMIT) break
      }
      expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(LIMIT)
    })
  })

  // The same for the whole guard, as the hook asks it: what runs before this rule must not be slow either, and the call is refused, by this rule or by the shape
  it.each([' ', '\t', '\n', '"', "'", '\\', '[', '{', '(', '$', '$(', '${', '`', ';', '&', '<', '<<a ', 'a ', '-a ', 'a=1 ', 'env '])(
    'refuses the write beside a long repeat of %j, in time',
    (unit) => {
      const text = unit.repeat(Math.floor(32_000 / unit.length))
      const lines = [
        `curl -X PUT ${ISSUE} -d '${ADD}' ${text}`,
        `curl -X PUT ${ISSUE} -H 'X-A: ${text}' -d '${ADD}'`,
        `curl -X PUT ${ISSUE} -H "X-A: ${text}" -d '${ADD}'`,
        `curl -X PUT ${ISSUE} -d '${ADD}' <<EOF\n${text}\nEOF`
      ]
      const start = process.hrtime.bigint()
      for (const line of lines) expect(evaluateToolCall({ ...delegated(line), shellShape: undefined })?.decision).toBe('deny')
      expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(8_000)
    }
  )

  // The hook runs before every such call: a line written to be long must cost a moment, and never an error.
  it.each([
    ['a deep body', `curl -X PUT ${ISSUE} -d '${'['.repeat(16_000)}${']'.repeat(16_000)}'`],
    ['a deep body under labels', `curl -X PUT ${ISSUE} -d '{"labels":${'['.repeat(16_000)}"nature:x"${']'.repeat(16_000)}}'`],
    ['many calls', `curl -d @f ${ISSUE};`.repeat(400)],
    ['variables that double', `A=${'x'.repeat(100)};${'A=$A$A;'.repeat(60)}curl ${ISSUE} -d "$A"`],
    ['many uses of a variable', `A=${'x'.repeat(1_000)};curl ${ISSUE} -d "${'$A'.repeat(15_000)}"`],
    ['many keys', `curl ${ISSUE} -d '{"labels":${'"labels": '.repeat(3_000)}'`],
    ['long runs of spaces', `curl ${ISSUE} -d 'labels${' '.repeat(16_000)}nature${' '.repeat(16_000)}x'`]
  ])('reads %s in a moment', (_name, command) => {
    expect(command.length).toBeLessThan(MAX_COMMAND_BYTES)
    const start = process.hrtime.bigint()
    expect(rule(call(command))).toBeUndefined()
    expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(3_000)
  })
})
