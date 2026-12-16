import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const CLI = path.resolve(REPO_ROOT, '.claude/skills/sf-tool-github-projects/github-projects-cli.sh')
const BASH = '/bin/bash'
const REPO = 'FakeOrg/fake-repo'

interface Run {
  stdout: string
  stderr: string
  code: number
}

interface Sandbox {
  dir: string
  env: NodeJS.ProcessEnv
  callLog: string
  cleanup: () => Promise<void>
}

/**
 * A `gh` shim on PATH.
 *
 * Reads fixtures from the environment and applies **real jq** for `--jq`, so the
 * expressions in the CLI are actually evaluated rather than assumed to parse. That is
 * what caught `--arg` being passed to `gh --jq`, which gh rejects — on a repo with no
 * milestones the mangled call is indistinguishable from "not found".
 */
async function sandbox(milestones: unknown[] = [], issues: unknown[] = [], issue: unknown = {}): Promise<Sandbox> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-gh-ms-'))
  const binDir = path.join(dir, 'bin')
  const callLog = path.join(dir, 'gh-calls.log')
  await mkdir(binDir, { recursive: true })

  const shim = `#!/bin/bash
printf '%s\\n' "$*" >> '${callLog}'

if [ "$1" = "repo" ]; then echo "${REPO}"; exit 0; fi

if [ "$1" = "api" ]; then
  target="$2"; shift 2
  jq_expr=""
  is_mutation=0
  paginate=0
  milestone_field=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --jq) jq_expr="$2"; shift 2 ;;
      --paginate) paginate=1; shift ;;
      -X) is_mutation=1; shift 2 ;;
      -f|-F) is_mutation=1; case "$2" in milestone=*) milestone_field="\${2#milestone=}" ;; esac; shift 2 ;;
      *) shift ;;
    esac
  done

  # A PATCH on an issue answers with the issue, as GitHub does; FAKE_PATCHED overrides it.
  case "$target" in
    */issues/[0-9]*)
      if [ "$is_mutation" = "1" ]; then
        patched="\${FAKE_PATCHED:-}"
        [ -z "$patched" ] && patched=$(jq -nc --argjson n "\${target##*/}" --argjson m "\${milestone_field:-0}" '{number: $n, milestone: {number: $m}}')
        if [ -n "$jq_expr" ]; then printf '%s' "$patched" | jq -r "$jq_expr"; else printf '%s' "$patched"; fi
        exit 0
      fi ;;
  esac

  # A create is POST to the collection with fields but no -X.
  case "$target" in
    */milestones) [ "$is_mutation" = "1" ] && { echo '{"number":9,"html_url":"https://github.com/${REPO}/milestone/9"}'; exit 0; } ;;
  esac
  [ "$is_mutation" = "1" ] && exit 0

  # \`gh api --paginate --jq\` runs the filter on each page and prints the results one page after the other.
  if [ "$paginate" = "1" ]; then
    pages=""
    case "$target" in
      */issues\\?*) [ -n "\${FAKE_ISSUES_FAIL:-}" ] && { echo "HTTP 502: bad gateway" >&2; exit 1; }; pages="\${FAKE_ISSUE_PAGES:-}" ;;
      *) pages="\${FAKE_MILESTONE_PAGES:-}" ;;
    esac
    if [ -n "$pages" ]; then
      printf '%s' "$pages" | jq -c '.[]' | while read -r page; do
        printf '%s' "$page" | jq -c "$jq_expr"
      done
      exit 0
    fi
  fi

  payload=""
  case "$target" in
    */issues/[0-9]*) [ -n "\${FAKE_ISSUE_FAIL:-}" ] && exit 1; payload="\${FAKE_ISSUE}" ;;
    */issues\\?*) [ -n "\${FAKE_ISSUES_FAIL:-}" ] && { echo "HTTP 502: bad gateway" >&2; exit 1; }; payload="\${FAKE_ISSUES:-[]}" ;;
    */milestones\\?*) [ -n "\${FAKE_MILESTONES_FAIL:-}" ] && { echo "HTTP 403: rate limit exceeded" >&2; exit 1; }; payload="\${FAKE_MILESTONES:-[]}" ;;
    */milestones/*)
      [ -n "\${FAKE_MILESTONE_FAIL:-}" ] && { echo "HTTP 404: not found" >&2; exit 1; }
      payload=$(printf '%s' "\${FAKE_MILESTONES:-[]}" | jq -c --argjson n "\${target##*/}" '(map(select(.number == $n)) | .[0]) // .[0] // {}') ;;
    *) payload="[]" ;;
  esac

  if [ -n "$jq_expr" ]; then
    printf '%s' "$payload" | jq -r "$jq_expr"
  else
    printf '%s' "$payload"
  fi
  exit 0
fi
exit 0
`
  await writeFile(path.join(binDir, 'gh'), shim)
  chmodSync(path.join(binDir, 'gh'), 0o755)

  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    FAKE_MILESTONES: JSON.stringify(milestones),
    FAKE_ISSUES: JSON.stringify(issues),
    FAKE_ISSUE: JSON.stringify(issue)
  }
  return { dir, env, callLog, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

const run = (box: Sandbox, args: string[]): Promise<Run> => runCli(box, ['milestone', ...args])

async function runCli(box: Sandbox, args: string[]): Promise<Run> {
  const child = execFile(BASH, [CLI, ...args], { env: box.env, cwd: box.dir })
  const out: string[] = []
  const err: string[] = []
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (c: string) => out.push(c))
  child.stderr?.on('data', (c: string) => err.push(c))
  const code = await new Promise<number>((resolve) => child.on('close', (c) => resolve(c ?? 0)))
  return { stdout: out.join(''), stderr: err.join(''), code }
}

const calls = (box: Sandbox): string => {
  try {
    return readFileSync(box.callLog, 'utf8')
  } catch {
    return ''
  }
}

const milestone = (over: Record<string, unknown> = {}) => ({
  number: 1,
  title: 'v1.0.0',
  state: 'open',
  open_issues: 3,
  closed_issues: 7,
  due_on: null,
  description: '',
  html_url: `https://github.com/${REPO}/milestone/1`,
  ...over
})

describe('github-projects-cli.sh milestone', () => {
  it('refuses an unknown subcommand and names the real ones', async () => {
    const box = await sandbox()
    try {
      const res = await run(box, ['obliterate'])
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('create | list | show | scope | assign | associate')
    } finally {
      await box.cleanup()
    }
  })

  // #1433 — the contract the line resolver reads: [{ id, title, state, dueOn }], whatever the tool behind the adapter is.
  describe('list', () => {
    it('keeps the text a person reads: title, state and how much is closed', async () => {
      const box = await sandbox([milestone({ title: 'v1.6.0', closed_issues: 2, open_issues: 1 })])
      try {
        const res = await run(box, ['list'])
        expect(res.code).toBe(0)
        expect(res.stdout).toBe('v1.6.0\topen\t2/3 closed\n')
        expect(calls(box)).toContain('state=open')
        expect(calls(box)).not.toContain('--paginate')
      } finally {
        await box.cleanup()
      }
    })

    describe('--json', () => {
      it('prints one array of { id, title, state, dueOn } and nothing else on stdout', async () => {
        const box = await sandbox([
          milestone({ number: 15, title: 'v1.6.0', state: 'open', due_on: '2026-12-31T08:00:00Z' }),
          milestone({ number: 12, title: 'v1.5.0', state: 'closed', due_on: '2026-11-27T00:00:00Z', description: 'ignored', open_issues: 4 })
        ])
        try {
          const res = await run(box, ['list', '--state', 'all', '--json'])
          expect(res.code).toBe(0)
          expect(JSON.parse(res.stdout)).toEqual([
            { id: '15', title: 'v1.6.0', state: 'open', dueOn: '2026-12-31' },
            { id: '12', title: 'v1.5.0', state: 'closed', dueOn: '2026-11-27' }
          ])
          expect(res.stderr).toBe('')
        } finally {
          await box.cleanup()
        }
      })

      it('gives the id as an opaque string and a milestone without a due date a null dueOn', async () => {
        const box = await sandbox([milestone({ number: 7, title: 'next', due_on: null })])
        try {
          const [only] = JSON.parse((await run(box, ['list', '--json'])).stdout)
          expect(only).toEqual({ id: '7', title: 'next', state: 'open', dueOn: null })
          expect(typeof only.id).toBe('string')
        } finally {
          await box.cleanup()
        }
      })

      it('prints an empty array when the repository has no milestone', async () => {
        const box = await sandbox([])
        try {
          const res = await run(box, ['list', '--state', 'all', '--json'])
          expect(res.code).toBe(0)
          expect(JSON.parse(res.stdout)).toEqual([])
        } finally {
          await box.cleanup()
        }
      })

      it('asks the API for the state it was given, and for every page', async () => {
        const box = await sandbox([])
        try {
          await run(box, ['list', '--state', 'closed', '--json'])
          expect(calls(box)).toContain('state=closed')
          expect(calls(box)).toContain('--paginate')
        } finally {
          await box.cleanup()
        }
      })

      it('merges the pages into one array, so a hundred and first milestone is not lost', async () => {
        const box = await sandbox([])
        box.env.FAKE_MILESTONE_PAGES = JSON.stringify([
          [milestone({ number: 1, title: 'v1.0.0', due_on: '2026-01-31T08:00:00Z' }), milestone({ number: 2, title: 'v1.1.0' })],
          [milestone({ number: 3, title: 'v1.2.0', due_on: '2026-03-31T08:00:00Z' })]
        ])
        try {
          const res = await run(box, ['list', '--state', 'all', '--json'])
          expect(res.code).toBe(0)
          expect((JSON.parse(res.stdout) as Array<{ title: string }>).map((entry) => entry.title)).toEqual(['v1.0.0', 'v1.1.0', 'v1.2.0'])
        } finally {
          await box.cleanup()
        }
      })

      it('fails with exit 1 and no stdout when the API call fails, never an empty array', async () => {
        // "[]" would say there is no milestone: the resolver would read a rate limit as a repository with no release.
        const box = await sandbox([milestone()])
        box.env.FAKE_MILESTONES_FAIL = '1'
        try {
          const res = await run(box, ['list', '--state', 'all', '--json'])
          expect(res.code).toBe(1)
          expect(res.stdout).toBe('')
          expect(res.stderr).toContain('could not read the milestones of FakeOrg/fake-repo')
          expect(res.stderr).toContain('rate limit exceeded')
        } finally {
          await box.cleanup()
        }
      })

      it('refuses a state GitHub does not know before any API call', async () => {
        const box = await sandbox([milestone()])
        try {
          const res = await run(box, ['list', '--state', 'archived', '--json'])
          expect(res.code).toBe(1)
          expect(res.stderr).toContain('--state must be open, closed or all')
          expect(res.stdout).toBe('')
          expect(calls(box)).not.toContain('milestones')
        } finally {
          await box.cleanup()
        }
      })
    })

    describe('--state is checked before either output reaches the API', () => {
      // the state is part of the URL of the call: the text a person reads used to send it unchecked
      it.each([
        ['an unknown state', ['list', '--state', 'archived']],
        ['a state that carries a query string', ['list', '--state', 'all&per_page=1']],
        ['a state that is empty', ['list', '--state', '']],
        ['a --state with no value', ['list', '--state']],
        ['an unknown state with --json after it', ['list', '--state', 'archived', '--json']],
        ['an unknown state with --json before it', ['list', '--json', '--state', 'archived']]
      ])('refuses %s with exit 1 and no API call', async (_name, args) => {
        const box = await sandbox([milestone()])
        try {
          const res = await run(box, args)
          expect(res.code).toBe(1)
          expect(res.stderr).toContain('--state must be open, closed or all')
          expect(res.stdout).toBe('')
          expect(calls(box)).not.toContain('milestones')
        } finally {
          await box.cleanup()
        }
      })

      it.each(['open', 'closed', 'all'])('still lists the milestones of state %s as text', async (state) => {
        const box = await sandbox([milestone({ title: 'v1.6.0', closed_issues: 2, open_issues: 1 })])
        try {
          const res = await run(box, ['list', '--state', state])
          expect(res.code).toBe(0)
          expect(res.stdout).toBe('v1.6.0\topen\t2/3 closed\n')
          expect(calls(box)).toContain(`state=${state}`)
        } finally {
          await box.cleanup()
        }
      })
    })

    it('names --json in its help line', async () => {
      const box = await sandbox()
      try {
        const help = await runCli(box, ['help'])
        expect(help.code).toBe(0)
        expect(help.stdout).toContain('milestone list [--state open|closed|all] [--json]')
        expect(help.stdout).toContain('[{"id","title","state","dueOn"}]')
      } finally {
        await box.cleanup()
      }
    })
  })

  // #1434 — the milestone a ticket is in: the line of a ticket is found from its title (workflow-cli.sh base-branch).
  describe('of', () => {
    it('prints the title of the milestone the ticket is in, and nothing else', async () => {
      const box = await sandbox([], [], { number: 1434, milestone: { number: 15, title: 'v1.7.0' } })
      try {
        const res = await run(box, ['of', '1434'])
        expect(res.code).toBe(0)
        expect(res.stdout).toBe('v1.7.0\n')
        expect(res.stderr).toBe('')
        expect(calls(box)).toContain('repos/FakeOrg/fake-repo/issues/1434')
      } finally {
        await box.cleanup()
      }
    })

    it('prints nothing and exits 0 for a ticket that is in no milestone', async () => {
      const box = await sandbox([], [], { number: 1434, milestone: null })
      try {
        const res = await run(box, ['of', '1434'])
        expect(res.code).toBe(0)
        expect(res.stdout).toBe('')
      } finally {
        await box.cleanup()
      }
    })

    it('exits 1 when GitHub does not answer: "no milestone" and "could not tell" are different answers', async () => {
      const box = await sandbox([], [], { number: 1434, milestone: { title: 'v1.7.0' } })
      box.env.FAKE_ISSUE_FAIL = '1'
      try {
        const res = await run(box, ['of', '1434'])
        expect(res.code).toBe(1)
        expect(res.stdout).toBe('')
        expect(res.stderr).toContain('could not read #1434')
      } finally {
        await box.cleanup()
      }
    })

    it.each([
      ['no ticket', ['of']],
      ['a ticket that is not a number', ['of', 'abc']],
      ['a ticket that reaches into the URL', ['of', '12/comments']],
      ['a ticket of zero', ['of', '0']]
    ])('refuses %s with its usage and no API call', async (_name, args) => {
      const box = await sandbox([], [], { milestone: { title: 'v1.7.0' } })
      try {
        const res = await run(box, args)
        expect(res.code).toBe(1)
        expect(res.stderr).toContain('Usage:')
        expect(res.stderr).toContain('milestone of <ticket>')
        expect(res.stdout).toBe('')
        expect(calls(box)).not.toContain('issues')
      } finally {
        await box.cleanup()
      }
    })

    it('is in the help and in the list of subcommands', async () => {
      const box = await sandbox()
      try {
        const help = await runCli(box, ['help'])
        expect(help.stdout).toContain('milestone of <ticket>')
        const unknown = await run(box, ['obliterate'])
        expect(unknown.stderr).toContain('| of |')
      } finally {
        await box.cleanup()
      }
    })
  })

  // #1436 — the third read of the lines: the open tickets of a milestone, which the freeze and the release of its line wait for.
  // The answer is exact or there is none: every failure is exit 1 with nothing on stdout, because "[]" would read as "nothing open".
  describe('open-tickets', () => {
    const issue = (number: number, over: Record<string, unknown> = {}) => ({
      number,
      title: `ticket ${number}`,
      state: 'open',
      html_url: `https://github.com/${REPO}/issues/${number}`,
      ...over
    })
    const pullRequest = (number: number) => issue(number, { pull_request: { url: `https://api.github.com/repos/${REPO}/pulls/${number}` } })
    const sandboxOf = (milestoneOver: Record<string, unknown>, issues: unknown[]) => sandbox([milestone({ number: 15, title: 'v1.6.0', ...milestoneOver })], issues)

    it('prints one array of { ticket, title, url, parent } and nothing else on stdout', async () => {
      const box = await sandboxOf({ open_issues: 2 }, [issue(1450, { parent_issue_url: `https://api.github.com/repos/${REPO}/issues/1431` }), issue(1451)])
      try {
        const res = await run(box, ['open-tickets', 'v1.6.0', '--json'])
        expect(res.code).toBe(0)
        expect(JSON.parse(res.stdout)).toEqual([
          { ticket: '1450', title: 'ticket 1450', url: `https://github.com/${REPO}/issues/1450`, parent: '1431' },
          { ticket: '1451', title: 'ticket 1451', url: `https://github.com/${REPO}/issues/1451`, parent: null }
        ])
        expect(res.stderr).toBe('')
      } finally {
        await box.cleanup()
      }
    })

    it('gives the ticket and its parent as opaque strings: another adapter puts its own keys there', async () => {
      const box = await sandboxOf({ open_issues: 1 }, [issue(1450, { parent_issue_url: `https://api.github.com/repos/${REPO}/issues/1431` })])
      try {
        const [only] = JSON.parse((await run(box, ['open-tickets', 'v1.6.0', '--json'])).stdout)
        expect(typeof only.ticket).toBe('string')
        expect(typeof only.parent).toBe('string')
      } finally {
        await box.cleanup()
      }
    })

    it('lists issues only: a pull request that carries the milestone is not a ticket', async () => {
      // the milestone counts both (open_issues is 3), the list holds both, and the pull request is dropped
      const box = await sandboxOf({ open_issues: 3 }, [issue(1450), pullRequest(1460), issue(1451)])
      try {
        const res = await run(box, ['open-tickets', 'v1.6.0', '--json'])
        expect(res.code).toBe(0)
        expect((JSON.parse(res.stdout) as Array<{ ticket: string }>).map((entry) => entry.ticket)).toEqual(['1450', '1451'])
      } finally {
        await box.cleanup()
      }
    })

    it('prints an empty array, exit 0, when the milestone holds no open ticket', async () => {
      const box = await sandboxOf({ open_issues: 0 }, [])
      try {
        const res = await run(box, ['open-tickets', 'v1.6.0', '--json'])
        expect(res.code).toBe(0)
        expect(JSON.parse(res.stdout)).toEqual([])
      } finally {
        await box.cleanup()
      }
    })

    it('asks for the open issues of the milestone by its number, every page of them', async () => {
      const box = await sandboxOf({ open_issues: 0 }, [])
      try {
        await run(box, ['open-tickets', 'v1.6.0', '--json'])
        expect(calls(box)).toContain('repos/FakeOrg/fake-repo/issues?milestone=15&state=open&per_page=100 --paginate')
        expect(calls(box)).toContain('repos/FakeOrg/fake-repo/milestones/15')
      } finally {
        await box.cleanup()
      }
    })

    it('reads every page of the open issues, so a hundred and first ticket is not lost', async () => {
      const box = await sandboxOf({ open_issues: 3 }, [])
      box.env.FAKE_ISSUE_PAGES = JSON.stringify([[issue(1), issue(2)], [issue(3)]])
      try {
        const res = await run(box, ['open-tickets', 'v1.6.0', '--json'])
        expect(res.code).toBe(0)
        expect((JSON.parse(res.stdout) as Array<{ ticket: string }>).map((entry) => entry.ticket)).toEqual(['1', '2', '3'])
      } finally {
        await box.cleanup()
      }
    })

    it('finds a milestone beyond the hundredth: the lookup of its number reads every page too', async () => {
      const box = await sandboxOf({ open_issues: 1 }, [issue(1450)])
      box.env.FAKE_MILESTONE_PAGES = JSON.stringify([[milestone({ number: 1, title: 'v0.1.0' })], [milestone({ number: 15, title: 'v1.6.0' })]])
      try {
        const res = await run(box, ['open-tickets', 'v1.6.0', '--json'])
        expect(res.code).toBe(0)
        expect(calls(box)).toContain('milestones?state=all&per_page=100 --paginate')
        expect((JSON.parse(res.stdout) as unknown[]).length).toBe(1)
      } finally {
        await box.cleanup()
      }
    })

    it('exits 1 with nothing on stdout for a milestone that does not exist, never an empty array', async () => {
      const box = await sandboxOf({ open_issues: 0 }, [])
      try {
        const res = await run(box, ['open-tickets', 'v9.9.9', '--json'])
        expect(res.code).toBe(1)
        expect(res.stdout).toBe('')
        expect(res.stderr).toContain('No milestone named "v9.9.9"')
      } finally {
        await box.cleanup()
      }
    })

    it('exits 1 with nothing on stdout when the milestones cannot be read', async () => {
      const box = await sandboxOf({ open_issues: 0 }, [])
      box.env.FAKE_MILESTONES_FAIL = '1'
      try {
        const res = await run(box, ['open-tickets', 'v1.6.0', '--json'])
        expect(res.code).toBe(1)
        expect(res.stdout).toBe('')
        expect(res.stderr).toContain('could not read the milestones of FakeOrg/fake-repo')
        expect(res.stderr).toContain('rate limit exceeded')
      } finally {
        await box.cleanup()
      }
    })

    it('exits 1 with nothing on stdout when the milestone cannot be read', async () => {
      const box = await sandboxOf({ open_issues: 0 }, [])
      box.env.FAKE_MILESTONE_FAIL = '1'
      try {
        const res = await run(box, ['open-tickets', 'v1.6.0', '--json'])
        expect(res.code).toBe(1)
        expect(res.stdout).toBe('')
        expect(res.stderr).toContain('could not read the milestone "v1.6.0"')
      } finally {
        await box.cleanup()
      }
    })

    it('exits 1 with nothing on stdout when the open issues cannot be read', async () => {
      const box = await sandboxOf({ open_issues: 2 }, [issue(1450), issue(1451)])
      box.env.FAKE_ISSUES_FAIL = '1'
      try {
        const res = await run(box, ['open-tickets', 'v1.6.0', '--json'])
        expect(res.code).toBe(1)
        expect(res.stdout).toBe('')
        expect(res.stderr).toContain('could not read the open tickets of "v1.6.0"')
        expect(res.stderr).toContain('bad gateway')
      } finally {
        await box.cleanup()
      }
    })

    it("exits 1 when GitHub's issue index lags: fewer issues listed than the milestone counts open, so a ticket is missing", async () => {
      // an assignment shows in the milestone's count seconds before it shows in the list: a lag can only refuse, never pass
      const box = await sandboxOf({ open_issues: 3 }, [issue(1450), issue(1451)])
      try {
        const res = await run(box, ['open-tickets', 'v1.6.0', '--json'])
        expect(res.code).toBe(1)
        expect(res.stdout).toBe('')
        expect(res.stderr).toContain("GitHub's issue index has not caught up")
        expect(res.stderr).toContain('it counts 3 open, the list holds 2')
        expect(res.stderr).toContain('run it again in a moment')
      } finally {
        await box.cleanup()
      }
    })

    it('counts the pull requests of the list against the milestone count before dropping them, so a lag cannot hide behind one', async () => {
      // 3 open (two issues and a pull request), the list holds the pull request and one issue: an issue is missing
      const box = await sandboxOf({ open_issues: 3 }, [issue(1450), pullRequest(1460)])
      try {
        const res = await run(box, ['open-tickets', 'v1.6.0', '--json'])
        expect(res.code).toBe(1)
        expect(res.stdout).toBe('')
      } finally {
        await box.cleanup()
      }
    })

    it('prints one "#<ticket>  <title>" line per ticket without --json', async () => {
      const box = await sandboxOf({ open_issues: 2 }, [issue(1450, { title: 'fix the gate' }), issue(1451, { title: 'document it' })])
      try {
        const res = await run(box, ['open-tickets', 'v1.6.0'])
        expect(res.code).toBe(0)
        expect(res.stdout).toBe('#1450\tfix the gate\n#1451\tdocument it\n')
      } finally {
        await box.cleanup()
      }
    })

    it('prints nothing without --json when no ticket is open', async () => {
      const box = await sandboxOf({ open_issues: 0 }, [])
      try {
        const res = await run(box, ['open-tickets', 'v1.6.0'])
        expect(res.code).toBe(0)
        expect(res.stdout).toBe('')
      } finally {
        await box.cleanup()
      }
    })

    it('replaces the control characters of a title in the text a person reads, and leaves the JSON as written', async () => {
      const title = 'red \u001b[31malert\u001b[0m'
      const box = await sandboxOf({ open_issues: 1 }, [issue(1450, { title })])
      try {
        const text = await run(box, ['open-tickets', 'v1.6.0'])
        expect(text.stdout).toBe('#1450\tred ?[31malert?[0m\n')
        expect(text.stdout).not.toContain('\u001b')
        expect((JSON.parse((await run(box, ['open-tickets', 'v1.6.0', '--json'])).stdout) as Array<{ title: string }>)[0].title).toBe(title)
      } finally {
        await box.cleanup()
      }
    })

    it.each([
      ['no name', ['open-tickets']],
      ['only a flag', ['open-tickets', '--json']]
    ])('refuses %s with its usage and no API call', async (_name, args) => {
      const box = await sandboxOf({ open_issues: 0 }, [])
      try {
        const res = await run(box, args)
        expect(res.code).toBe(1)
        expect(res.stderr).toContain('milestone open-tickets <name> [--json]')
        expect(res.stdout).toBe('')
        expect(calls(box)).not.toContain('milestones')
      } finally {
        await box.cleanup()
      }
    })

    it('refuses a flag it does not know, with no API call', async () => {
      const box = await sandboxOf({ open_issues: 0 }, [])
      try {
        const res = await run(box, ['open-tickets', 'v1.6.0', '--yaml'])
        expect(res.code).toBe(1)
        expect(res.stderr).toContain('unknown flag --yaml')
        expect(calls(box)).not.toContain('milestones')
      } finally {
        await box.cleanup()
      }
    })

    it('is in the help and in the list of subcommands', async () => {
      const box = await sandbox()
      try {
        const help = await runCli(box, ['help'])
        expect(help.stdout).toContain('milestone open-tickets <name> [--json]')
        expect(help.stdout).toContain('[{"ticket","title","url","parent"}]')
        const unknown = await run(box, ['obliterate'])
        expect(unknown.stderr).toContain('| open-tickets |')
      } finally {
        await box.cleanup()
      }
    })
  })

  describe('create', () => {
    it('refuses a duplicate title with exit 2 and creates nothing', async () => {
      // Two releases sharing a milestone is a scope nobody can read afterwards.
      const box = await sandbox([milestone({ title: 'v1.0.0' })])
      try {
        const res = await run(box, ['create', 'v1.0.0'])
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('already exists')
        expect(res.stderr).toContain('Nothing was created')
        expect(calls(box)).not.toContain('-f title=')
      } finally {
        await box.cleanup()
      }
    })

    it('sends the title, and the description when given', async () => {
      const box = await sandbox()
      try {
        const res = await run(box, ['create', 'v1.1.0', '--description', 'the second release'])
        expect(res.code).toBe(0)
        expect(calls(box)).toContain('-f title=v1.1.0')
        expect(calls(box)).toContain('-f description=the second release')
      } finally {
        await box.cleanup()
      }
    })

    it('sends 08:00Z, because midnight lands on the day before', async () => {
      // Verified against the real API, which is the only place this appears: asking for
      // the 31st with T00:00:00Z stores the 30th. GitHub's own UI sends 08:00Z.
      const box = await sandbox()
      try {
        await run(box, ['create', 'v1.1.0', '--due', '2026-09-30'])
        expect(calls(box)).toContain('-f due_on=2026-09-30T08:00:00Z')
      } finally {
        await box.cleanup()
      }
    })

    it('carries an associated version in the description, since that is where it lives', async () => {
      // Not in .saasfoundry.json: the association belongs to the board, and a manifest
      // copy would need a migration and would go stale on any UI edit.
      const box = await sandbox()
      try {
        await run(box, ['create', 'v1.1.0', '--version', 'https://notion.so/abc'])
        expect(calls(box)).toContain('SRS versions: https://notion.so/abc')
      } finally {
        await box.cleanup()
      }
    })

    it('rejects an unknown flag rather than dropping it', async () => {
      const box = await sandbox()
      try {
        const res = await run(box, ['create', 'v1.1.0', '--closes-everything'])
        expect(res.code).toBe(1)
        expect(res.stderr).toContain('unknown flag')
      } finally {
        await box.cleanup()
      }
    })
  })

  describe('a milestone that does not exist', () => {
    // "No milestone named X" on its own sends the caller to the web UI to find out what
    // it should have said.
    it.each([['show'], ['scope']])('%s names what does exist', async (sub) => {
      const box = await sandbox([milestone({ title: 'v1.0.0' }), milestone({ number: 2, title: 'v2.0.0' })])
      try {
        const res = await run(box, [sub, 'v9.9.9'])
        expect(res.code).toBe(1)
        expect(res.stderr).toContain('No milestone named "v9.9.9"')
        expect(res.stderr).toContain('v1.0.0')
        expect(res.stderr).toContain('v2.0.0')
      } finally {
        await box.cleanup()
      }
    })

    it('says the repository has none at all when that is the case', async () => {
      const box = await sandbox([])
      try {
        const res = await run(box, ['show', 'v1.0.0'])
        expect(res.code).toBe(1)
        expect(res.stderr).toContain('no milestones yet')
      } finally {
        await box.cleanup()
      }
    })

    it('refuses to assign a ticket to it', async () => {
      const box = await sandbox([milestone({ title: 'v1.0.0' })])
      try {
        const res = await run(box, ['assign', '123', 'v9.9.9'])
        expect(res.code).toBe(1)
        expect(calls(box)).not.toContain('issues/123')
      } finally {
        await box.cleanup()
      }
    })
  })

  describe('assign', () => {
    // #562 — `"482 483 …"` reached the API as issues/482 and the success line echoed the whole list
    it.each([
      [['482 483 484', 'v1.0.0'], 'must be one issue number'],
      [['#482', 'v1.0.0'], 'must be one issue number'],
      [['v1.0.0', '482'], 'arguments in the wrong order']
    ])('refuses %p before any API call', async (args, message) => {
      const box = await sandbox([milestone({ number: 4, title: 'v1.0.0' })])
      try {
        const res = await run(box, ['assign', ...args])
        expect(res.code).toBe(1)
        expect(res.stderr).toContain(message)
        expect(res.stdout).not.toContain('✓')
        expect(calls(box)).not.toContain('api')
      } finally {
        await box.cleanup()
      }
    })

    it('fails when GitHub does not confirm the issue and milestone it was asked to patch', async () => {
      const box = await sandbox([milestone({ number: 4, title: 'v1.0.0' })])
      box.env.FAKE_PATCHED = JSON.stringify({ number: 123, milestone: null })
      try {
        const res = await run(box, ['assign', '123', 'v1.0.0'])
        expect(res.code).toBe(1)
        expect(res.stdout).not.toContain('✓')
      } finally {
        await box.cleanup()
      }
    })

    it('resolves the title to a number and patches the issue', async () => {
      const box = await sandbox([milestone({ number: 4, title: 'v1.0.0' })])
      try {
        const res = await run(box, ['assign', '123', 'v1.0.0'])
        expect(res.code).toBe(0)
        expect(calls(box)).toContain('issues/123')
        expect(calls(box)).toContain('milestone=4')
        expect(res.stdout).toContain('✓ #123 → milestone "v1.0.0"')
      } finally {
        await box.cleanup()
      }
    })
  })

  describe('associate', () => {
    it('adds the version page to a milestone that has none', async () => {
      const box = await sandbox([milestone({ description: 'the first release' })])
      try {
        const res = await run(box, ['associate', 'v1.0.0', 'https://notion.so/abc'])
        expect(res.code).toBe(0)
        expect(calls(box)).toContain('SRS versions: https://notion.so/abc')
      } finally {
        await box.cleanup()
      }
    })

    it('appends to the existing line rather than starting a second one', async () => {
      // R2 on #542: one milestone per release, several version pages may point at it.
      const box = await sandbox([milestone({ description: 'notes\n\nSRS versions: https://notion.so/first' })])
      try {
        await run(box, ['associate', 'v1.0.0', 'https://notion.so/second'])
        const sent = calls(box)
        expect(sent).toContain('https://notion.so/first, https://notion.so/second')
        expect((sent.match(/SRS versions:/g) || []).length).toBe(1)
      } finally {
        await box.cleanup()
      }
    })

    it('is a no-op when the page is already associated', async () => {
      const box = await sandbox([milestone({ description: 'SRS versions: https://notion.so/abc' })])
      try {
        const res = await run(box, ['associate', 'v1.0.0', 'https://notion.so/abc'])
        expect(res.code).toBe(0)
        expect(res.stdout).toContain('already associated')
        expect(calls(box)).not.toContain('-X PATCH')
      } finally {
        await box.cleanup()
      }
    })
  })

  describe('readiness', () => {
    // The decision on #542: it reports where a release stands and asks, it never refuses.
    // A gate blocking a hotfix behind an unfinished milestone gets disabled permanently.
    it('exits 0 and says so when everything is closed', async () => {
      const box = await sandbox([milestone({ open_issues: 0, closed_issues: 12, description: 'Framed at: 12 tickets' })])
      try {
        const res = await run(box, ['readiness', 'v1.0.0'])
        expect(res.code).toBe(0)
        expect(res.stdout).toContain('12/12 closed (100%)')
        expect(res.stdout).toContain('Everything in "v1.0.0" is closed')
      } finally {
        await box.cleanup()
      }
    })

    it('exits 2 while work is open, and offers the way through rather than a wall', async () => {
      const box = await sandbox([milestone({ open_issues: 3, closed_issues: 9, description: 'Framed at: 12 tickets' })], [{ number: 488, state: 'open', title: 'cut v1.0.0' }])
      try {
        const res = await run(box, ['readiness', 'v1.0.0'])
        expect(res.code).toBe(2)
        expect(res.stdout).toContain('9/12 closed (75%)')
        // #1436: the report blocks nothing, and it says that an acknowledgement is no way past the gate of a line
        expect(res.stderr).toContain('This blocks no ticket')
        expect(res.stderr).toContain('an acknowledgement does not pass the gate of a line (sf workflow line gate)')
        expect(res.stderr).toContain('--acknowledge')
      } finally {
        await box.cleanup()
      }
    })

    it('proceeds on --acknowledge, and records the reason on the milestone', async () => {
      // A decision that lives only in a chat log is a decision nobody can find later.
      const box = await sandbox([milestone({ open_issues: 1, closed_issues: 15, description: 'Framed at: 16 tickets' })])
      try {
        const res = await run(box, ['readiness', 'v1.0.0', '--acknowledge', 'the cut is the last step'])
        expect(res.code).toBe(0)
        expect(res.stdout).toContain('Acknowledged: 1 ticket(s) left open')
        expect(calls(box)).toContain('Acknowledged: released with 1 open — the cut is the last step')
      } finally {
        await box.cleanup()
      }
    })

    it('refuses to read anything into an empty milestone', async () => {
      const box = await sandbox([milestone({ open_issues: 0, closed_issues: 0 })])
      try {
        const res = await run(box, ['readiness', 'v1.0.0'])
        expect(res.code).toBe(2)
        expect(res.stdout).toContain('holds nothing yet')
        expect(res.stdout).not.toContain('100%')
      } finally {
        await box.cleanup()
      }
    })

    describe('scope drift', () => {
      it('stamps the framed size the first time, so drift is measurable later', async () => {
        const box = await sandbox([milestone({ open_issues: 2, closed_issues: 4, description: 'no marker yet' })])
        try {
          const res = await run(box, ['readiness', 'v1.0.0'])
          expect(res.stdout).toContain('framed at 6 tickets')
          expect(calls(box)).toContain('Framed at: 6 tickets')
        } finally {
          await box.cleanup()
        }
      })

      it('reports growth against the framing', async () => {
        const box = await sandbox([milestone({ open_issues: 5, closed_issues: 7, description: 'Framed at: 9 tickets' })])
        try {
          const res = await run(box, ['readiness', 'v1.0.0'])
          expect(res.stdout).toContain('scope grew: framed at 9, now 12 (+3)')
        } finally {
          await box.cleanup()
        }
      })

      it('reports shrinkage too, since scope leaving is a decision as much as scope arriving', async () => {
        const box = await sandbox([milestone({ open_issues: 1, closed_issues: 3, description: 'Framed at: 9 tickets' })])
        try {
          const res = await run(box, ['readiness', 'v1.0.0'])
          expect(res.stdout).toContain('scope shrank: framed at 9, now 4 (-5)')
        } finally {
          await box.cleanup()
        }
      })
    })

    it('says which number to trust when the issue index has not caught up', async () => {
      // Observed live: the milestone counts N open while the issue list still returns
      // nothing. An empty "Still open:" under a count of N reads as a bug in this report.
      const box = await sandbox([milestone({ open_issues: 2, closed_issues: 4, description: 'Framed at: 6 tickets' })], [])
      try {
        const res = await run(box, ['readiness', 'v1.0.0'])
        expect(res.stdout).toContain('has not caught up yet')
        expect(res.stdout).toContain('The count above is authoritative')
      } finally {
        await box.cleanup()
      }
    })
  })

  describe('reporting', () => {
    it('reads completion from the API rather than recomputing it', async () => {
      // A locally-derived percentage drifts from the board the moment someone moves an
      // issue in the UI, and the board is what people look at.
      const box = await sandbox([milestone({ open_issues: 3, closed_issues: 7 })])
      try {
        const res = await run(box, ['show', 'v1.0.0'])
        expect(res.code).toBe(0)
        expect(res.stdout).toContain('7/10 closed')
        expect(res.stdout).toContain('70%')
      } finally {
        await box.cleanup()
      }
    })

    it('says "empty" instead of dividing by zero', async () => {
      const box = await sandbox([milestone({ open_issues: 0, closed_issues: 0 })])
      try {
        const res = await run(box, ['show', 'v1.0.0'])
        expect(res.code).toBe(0)
        expect(res.stdout).toContain('(empty)')
      } finally {
        await box.cleanup()
      }
    })
  })
})

/**
 * #572 — `readiness` had no caller but these tests, so a version filled up and nobody
 * was told. `progress` is the cheap version meant to run on every Done: one API call,
 * because the issue payload already carries its milestone's counts.
 */
describe('milestone progress', () => {
  const issueIn = (title: string, closed: number, open: number): unknown => ({
    number: 42,
    milestone: { title, closed_issues: closed, open_issues: open }
  })

  it('says nothing, and costs nothing, for a ticket with no milestone', async () => {
    const box = await sandbox([], [], { number: 42, milestone: null })
    try {
      const res = await run(box, ['progress', '42'])
      expect(res.code).toBe(0)
      expect(res.stdout.trim()).toBe('')
    } finally {
      await box.cleanup()
    }
  })

  it('stays silent inside a quarter — a note after every tick is wallpaper', async () => {
    // 42→43 of 49: 85% → 87%, same quarter.
    const box = await sandbox([], [], issueIn('v1.0.0', 43, 6))
    try {
      const res = await run(box, ['progress', '42'])
      expect(res.stdout.trim()).toBe('')
    } finally {
      await box.cleanup()
    }
  })

  it('speaks when a quarter is crossed', async () => {
    // 24→25 of 100: 24% → 25%.
    const box = await sandbox([], [], issueIn('v1.0.0', 25, 75))
    try {
      const res = await run(box, ['progress', '42'])
      expect(res.stdout).toContain('« v1.0.0 »')
      expect(res.stdout).toContain('25/100')
      expect(res.stdout).toContain('75 still open')
    } finally {
      await box.cleanup()
    }
  })

  it('announces completion and names the cut as the next step', async () => {
    const box = await sandbox([], [], issueIn('v1.0.0', 49, 0))
    try {
      const res = await run(box, ['progress', '42'])
      expect(res.stdout).toContain('is complete')
      expect(res.stdout).toContain('49/49')
      expect(res.stdout).toContain('The next step is the cut')
      expect(res.stdout).toContain('milestone readiness')
    } finally {
      await box.cleanup()
    }
  })

  it('exits 0 with no ticket rather than printing usage — it must never interrupt a transition', async () => {
    const box = await sandbox()
    try {
      const res = await run(box, ['progress'])
      expect(res.code).toBe(0)
    } finally {
      await box.cleanup()
    }
  })

  it('exits 0 when the API call fails, so a transition is never affected', async () => {
    const box = await sandbox([], [], { number: 42 })
    box.env.FAKE_ISSUE_FAIL = '1'
    try {
      const res = await run(box, ['progress', '42'])
      expect(res.code).toBe(0)
      expect(res.stdout.trim()).toBe('')
    } finally {
      await box.cleanup()
    }
  })
})
