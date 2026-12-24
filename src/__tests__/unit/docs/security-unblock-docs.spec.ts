import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { UNBLOCK_BEGIN, UNBLOCK_END } from '../../../security/blocker/ticket/body'
import {
  LIST_STATES,
  NOT_READY_REASONS,
  UNBLOCK_EXIT_CODES,
  UNBLOCK_FAILED_REASONS,
  UNBLOCK_OUTCOMES,
  UNBLOCK_REFUSED_REASONS,
  UNBLOCK_UNSUPPORTED_REASONS,
  UNBLOCK_VERSION,
  VERIFY_STATES
} from '../../../security/blocker/unblock/contract'
import { listUnblock } from '../../../security/blocker/unblock/run'
import { blockedPull, fixPull, fixRun, fixture, redRun } from '../../helpers/unblock-run'

// #1525 (FR-WORKFLOW-12) — `sf security unblock` is documented where a person looks for it, in English and in French. An outcome, a reason, a state or a key that the code
// gives and a page does not say is a contract nobody can read: the pages and the code cannot disagree without this failing.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')

const PAGES = [
  {
    name: 'the English page',
    file: 'docs/cli/sf-security.md',
    before: '### Before the merge',
    after: '### After the merge',
    record: '### The record in the ticket',
    outcomes: '### The outcomes',
    answer: '### The answer',
    exitCodes: '### Exit codes',
    usage: ['sf security unblock list --ticket <number> --fix <number> [--json]', 'sf security unblock verify --ticket <number> --fix <number> [--dry-run] [--json]'],
    says: { neverMerges: /[Nn]either of them merges/, reRun: /re-running a run uses the same commit/, developerMerges: /the merge is the developer's/ }
  },
  {
    name: 'the French page',
    file: 'docs/fr/cli/sf-security.md',
    before: '### Avant le merge',
    after: '### Après le merge',
    record: '### La trace dans le ticket',
    outcomes: '### Les résultats',
    answer: '### La réponse',
    exitCodes: '### Codes de sortie',
    usage: ['sf security unblock list --ticket <numéro> --fix <numéro> [--json]', 'sf security unblock verify --ticket <numéro> --fix <numéro> [--dry-run] [--json]'],
    says: { neverMerges: /[Aa]ucune des deux ne merge/, reRun: /relancer un run reprend le même commit/, developerMerges: /le merge revient au développeur/ }
  }
]
const HEADING = '## `sf security unblock`'

/** The section of a page that starts at a heading and ends at the next heading of the same or a higher level: a `##` inside a code fence is none. */
function sectionOf(page: string, heading: string): string {
  const lines = page.split('\n')
  const from = lines.indexOf(heading)
  if (from < 0) throw new Error(`no section ${heading}`)
  const level = heading.match(/^#+/)![0].length
  const next = new RegExp(`^#{1,${level}} `)
  let fenced = false
  let to = from + 1
  for (; to < lines.length; to++) {
    if (lines[to].startsWith('```')) fenced = !fenced
    else if (!fenced && next.test(lines[to])) break
  }
  return lines.slice(from + 1, to).join('\n')
}

const jsonBlock = (section: string): Record<string, unknown> => {
  const open = section.indexOf('```json\n')
  return JSON.parse(section.slice(open + 8, section.indexOf('\n```', open + 8))) as Record<string, unknown>
}

/** The first column of the rows of a table, when it is a code. */
const firstColumn = (section: string): string[] => [...section.matchAll(/^\| `([A-Za-z-]+)` +\|/gm)].map((match) => match[1])

/** The example of the pages: the message of the session, one pull request unblocked and one on another base. */
const realAnswer = () =>
  listUnblock({ ticket: 41, fix: 20 }, fixture({ pulls: [fixPull(), blockedPull(12), blockedPull(13, { base: 'stream/billing' })], runs: [fixRun(), redRun(12), redRun(13)] }).deps)

describe('sf security unblock in the documentation (#1525)', () => {
  describe.each(PAGES)('$name', (names) => {
    const page = read(names.file)
    const section = sectionOf(page, HEADING)
    const flat = section.replace(/\s+/g, ' ')

    it('gives both commands in the usage block, and their options', () => {
      for (const usage of names.usage) expect(page).toContain(usage)
      for (const option of ['`--ticket ', '`--fix ', '`--dry-run`', '`--json`']) expect(section).toContain(option)
    })

    it('names every state of each step, in order, and none the code cannot give', () => {
      expect(firstColumn(sectionOf(section, names.before))).toEqual([...LIST_STATES])
      expect(firstColumn(sectionOf(section, names.after))).toEqual([...VERIFY_STATES])
    })

    it('names every outcome with its exit code, and every reason with its outcome', () => {
      const table = sectionOf(section, names.outcomes)
      const outcomes = [...table.matchAll(/^\| `([a-z-]+)` +\| `([0-9])`/gm)].map((match): [string, number] => [match[1], Number(match[2])])
      expect(outcomes).toEqual(UNBLOCK_OUTCOMES.map((outcome) => [outcome, UNBLOCK_EXIT_CODES[outcome]]))
      const reasons = [...table.matchAll(/^\| `([a-z-]+)` +\| `(not-ready|refused|unsupported|failed)` +\|/gm)].map((match): [string, string] => [match[1], match[2]])
      expect(reasons).toEqual([
        ...NOT_READY_REASONS.map((reason) => [reason, 'not-ready']),
        ...UNBLOCK_REFUSED_REASONS.map((reason) => [reason, 'refused']),
        ...UNBLOCK_UNSUPPORTED_REASONS.map((reason) => [reason, 'unsupported']),
        ...UNBLOCK_FAILED_REASONS.map((reason) => [reason, 'failed'])
      ])
    })

    it('says the version, the exit codes and the answer of a command that cannot be used', () => {
      expect(section).toContain(`\`securityUnblockVersion\` ${UNBLOCK_VERSION}`)
      const codes = sectionOf(section, names.exitCodes)
      for (const code of ['0', '1', '2']) expect([code, codes.includes(`| \`${code}\``)]).toEqual([code, true])
      expect(codes).toContain('{ "securityUnblockVersion": 1, "error":')
      expect(codes).toContain('Error:')
    })

    it('has the keys of the answer in its table, and shows the answer of the code', async () => {
      const real = await realAnswer()
      const answer = sectionOf(section, names.answer)
      expect(firstColumn(answer)).toEqual(Object.keys(real))
      for (const key of Object.keys(real.pullRequests[0])) expect([key, answer.includes(key)]).toEqual([key, true])
      const example = jsonBlock(answer)
      expect(Object.keys(example)).toEqual(Object.keys(real))
      expect(example).toEqual(JSON.parse(JSON.stringify(real)))
    })

    it('says what neither command does, why a re-run proves nothing, and what does', () => {
      expect(flat).toMatch(names.says.neverMerges)
      expect(flat).toMatch(names.says.developerMerges)
      expect(flat).toMatch(names.says.reRun)
      expect(flat).toContain('`gh pr update-branch <n>`')
      expect(flat).toContain('`+<sha>:refs/remotes/pull/<n>/merge`')
      expect(flat).toContain('`local-ci-gate`')
    })

    it('shows the block of the record', () => {
      const record = sectionOf(section, names.record)
      for (const marker of [UNBLOCK_BEGIN, UNBLOCK_END, '## After the fix']) expect(record).toContain(marker)
    })

    it('shows nothing a person would not publish: no address, no account, no path of the machine, no token', () => {
      expect(section).not.toMatch(/https?:\/\/|ghp_|github_pat_|\/Users\/|\/home\/|@[a-z]/i)
    })
  })

  it('carries the same JSON and the same codes in the two languages', () => {
    const sections = PAGES.map((names) => ({ section: sectionOf(read(names.file), HEADING), answer: names.answer }))
    const [english, french] = sections.map(({ section, answer }) => jsonBlock(sectionOf(section, answer)))
    expect(french).toEqual(english)
    const [codes, codesFr] = sections.map(({ section }) => firstColumn(section))
    expect(codesFr).toEqual(codes)
  })

  it('says in both pages of the command line when the command is run', () => {
    for (const names of PAGES) expect(read(names.file)).toContain('`sf security unblock`')
  })
})
