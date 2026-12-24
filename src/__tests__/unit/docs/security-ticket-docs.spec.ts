import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { BLOCK_BEGIN, BLOCK_END, MAX_ADVISORIES } from '../../../security/blocker/ticket/body'
import {
  FIND_OR_CREATE_CAPABILITY,
  FIND_OR_CREATE_COMMANDS,
  REQUIRED_COMMANDS,
  TICKET_EXIT_CODES,
  TICKET_OUTCOMES,
  TICKET_VERSION,
  FAILED_REASONS,
  REFUSED_REASONS,
  UNSUPPORTED_REASONS
} from '../../../security/blocker/ticket/contract'
import { SEEN_POLL_MS, SEEN_TIMEOUT_MS, fileBlocker } from '../../../security/blocker/ticket/run'
import { classifiedAdvisory, classifiedAnswer, memoryBoard, runDeps } from '../../helpers/memory-ticket-board'

// #1523 (FR-WORKFLOW-10) — `sf security ticket` is documented where a person looks for it, in English and in French. The tickets that follow (#1524 to #1526) read its JSON: an
// outcome, a reason or a key that the code gives and the page does not say is a contract nobody can read. The page and the code cannot disagree without this failing: every outcome
// and reason of the code is in both pages, the table of the keys is the answer in its order, the example has the keys of a real answer, the limits are the code's, and the two
// languages carry the same JSON and the same codes.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')

const PAGES = [
  {
    name: 'the English page',
    file: 'docs/cli/sf-security.md',
    heading: '## `sf security ticket`',
    answer: '### The answer',
    exitCodes: '### Exit codes',
    outcomes: '### The outcomes',
    usage: 'sf security ticket --pr <number> --check <name> [--dry-run] [--json]',
    says: {
      closesOnlyItsOwn: /closes no ticket but the one it created itself/,
      finishesNoJob: /a later run does not finish the job/,
      windowStaysOpen: /that window stays open/,
      readsByCursor: /by cursor, which an issue that closes while the pages are read does not shift/,
      closedBestEffort: /reads the \*\*closed\*\* tickets that listed an advisory, best effort/,
      wholeBody: /the \*\*whole body\*\* it wrote/,
      noAccount: /prints no account and no text of the save/,
      exactBody: /holds \*\*exactly the body the run wrote\*\*/,
      unknownAccount: /when it cannot tell which account it runs as/
    }
  },
  {
    name: 'the French page',
    file: 'docs/fr/cli/sf-security.md',
    heading: '## `sf security ticket`',
    answer: '### La réponse',
    exitCodes: '### Codes de sortie',
    outcomes: '### Les résultats',
    usage: 'sf security ticket --pr <numéro> --check <nom> [--dry-run] [--json]',
    says: {
      closesOnlyItsOwn: /ne ferme aucun ticket, hormis celui qu'elle a elle-même créé/,
      finishesNoJob: /un lancement suivant ne termine pas le travail/,
      windowStaysOpen: /cette fenêtre reste ouverte/,
      readsByCursor: /par curseur, qu'une issue qui se ferme pendant la lecture des pages ne décale pas/,
      closedBestEffort: /lit les tickets \*\*fermés\*\* qui listaient un avis, au mieux/,
      wholeBody: /le \*\*corps entier\*\* qu'il a écrit/,
      noAccount: /n'imprime ni compte ni texte de l'enregistrement/,
      exactBody: /contient \*\*exactement le corps que ce lancement a écrit\*\*/,
      unknownAccount: /quand elle ne peut pas dire quel compte elle utilise/
    }
  }
]

/** The section of a page that starts at a heading and ends at the next heading of the same or a higher level. */
function sectionOf(page: string, heading: string): string {
  const from = page.indexOf(`\n${heading}\n`)
  if (from < 0) throw new Error(`no section ${heading}`)
  const level = heading.match(/^#+/)![0].length
  const rest = page.slice(from + heading.length + 2)
  const next = rest.search(new RegExp(`\\n#{1,${level}} `))
  return next < 0 ? rest : rest.slice(0, next)
}

const jsonBlock = (section: string): unknown => {
  const open = section.indexOf('```json\n')
  const close = section.indexOf('\n```', open + 8)
  return JSON.parse(section.slice(open + 8, close))
}

const words = (text: string): string[] => [...text.matchAll(/`([a-z][a-z-]*)`/g)].map((match) => match[1])

/** A real answer for the example of the page: the ticket is created, and links a closed one. */
async function realAnswer() {
  const board = memoryBoard({ next: 41 })
  // a ticket lists an advisory through the generated block, never through a marker line alone
  board.seed({ number: 37, open: false, stateReason: 'completed', body: `${BLOCK_BEGIN}\n<!-- sf-security-advisory: GHSA-cccc-2222-dddd -->\n${BLOCK_END}\n` })
  const shared = [classifiedAdvisory('GHSA-cccc-2222-dddd', { package: 'semver', version: '7.5.1', fixedVersion: '7.5.2', location: 'api', reason: 'no-dependency-file-changed' })]
  return fileBlocker({ classified: classifiedAnswer(shared), dryRun: false }, runDeps(board))
}

describe('sf security ticket in the documentation (#1523)', () => {
  describe.each(PAGES)('$name', ({ file, heading, answer, exitCodes, outcomes, usage, says }) => {
    const page = read(file)
    const section = sectionOf(page, heading)

    it('gives the command in the usage block, with its options', () => {
      expect(page).toContain(usage)
      expect(section).toContain('`--pr ')
      expect(section).toContain('`--check ')
      expect(section).toContain('`--dry-run`')
      expect(section).toContain('`--json`')
    })

    it('names every outcome, in the table of the outcomes, with the exit code of the code', () => {
      const table = sectionOf(section, outcomes)
      for (const outcome of TICKET_OUTCOMES) {
        const row = table.split('\n').find((line) => line.startsWith(`| \`${outcome}\``))
        expect([outcome, row === undefined]).toEqual([outcome, false])
        expect([outcome, row?.includes(`| \`${TICKET_EXIT_CODES[outcome]}\``)]).toEqual([outcome, true])
      }
      const rows = [...table.matchAll(/^\| `((?:[a-z]+-)*[a-z]+)` +\| `[0-9]`/gm)].map((match) => match[1])
      expect(rows).toEqual([...TICKET_OUTCOMES])
    })

    it('names every reason the code can give, with its outcome, and none it cannot', () => {
      const table = sectionOf(section, outcomes)
      const expected: Array<[string, string]> = [
        ...UNSUPPORTED_REASONS.map((reason): [string, string] => [reason, 'unsupported']),
        ...REFUSED_REASONS.map((reason): [string, string] => [reason, 'refused']),
        ...FAILED_REASONS.map((reason): [string, string] => [reason, 'failed'])
      ]
      const rows = [...table.matchAll(/^\| `((?:[a-z]+-)*[a-z]+)` +\| `(unsupported|refused|failed)` +\|/gm)].map((match): [string, string] => [match[1], match[2]])
      expect(rows).toEqual(expected)
    })

    it('says the version, and the exit codes, and what each means', () => {
      expect(section).toContain(`\`securityTicketVersion\` ${TICKET_VERSION}`)
      const codes = sectionOf(section, exitCodes)
      for (const code of ['0', '1', '2']) expect([code, codes.includes(`| \`${code}\``)]).toEqual([code, true])
      expect(codes).toContain('{ "securityTicketVersion": 1, "error":')
      expect(codes).toContain('Error:')
    })

    it('names the capability, its two commands, and the ticket commands the flow sends', () => {
      expect(section).toContain(`\`${FIND_OR_CREATE_CAPABILITY}\``)
      for (const command of FIND_OR_CREATE_COMMANDS) expect([command, section.includes(`\`${command}\``)]).toEqual([command, true])
      for (const command of Object.keys(REQUIRED_COMMANDS)) expect([command, section.includes(`\`${command}\``)]).toEqual([command, true])
    })

    it('says whose tickets count, and that the rest are ignored', () => {
      for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR']) expect([association, section.includes(`\`${association}\``)]).toEqual([association, true])
      expect(section).toContain('`ignored`')
      expect(section).toContain('`author-not-maintainer`')
    })

    it('says the limits the code has', () => {
      expect(section).toContain(`${MAX_ADVISORIES}`)
      expect(section).toContain(`${SEEN_TIMEOUT_MS / 1000} `)
      expect(section).toContain(`${SEEN_POLL_MS / 1000} `)
      expect(section).toMatch(/forty pages of a hundred|quarante pages de cent/)
    })

    it('has the keys of the answer in its table, in the order of the answer', async () => {
      const real = await realAnswer()
      const table = [...sectionOf(section, answer).matchAll(/^\| `([A-Za-z]+)` +\|/gm)].map((match) => match[1])
      expect(table).toEqual(Object.keys(real))
    })

    it('shows an example that has the shape of a real answer: the keys, their order, the sentence of the code', async () => {
      const example = jsonBlock(sectionOf(section, answer)) as Record<string, unknown> & { advisories: Array<Record<string, unknown>>; added: Record<string, unknown> }
      const real = await realAnswer()
      expect(real.outcome).toBe('created')
      expect(Object.keys(example)).toEqual(Object.keys(real))
      expect(example).toEqual(JSON.parse(JSON.stringify(real)))
      expect(Object.keys(example.added)).toEqual(Object.keys(real.added))
      expect(Object.keys(example.advisories[0])).toEqual(Object.keys(real.advisories[0]))
      expect(example.message).toBe(real.message)
    })

    // the pages are wrapped at the width of the editor: a sentence is read across its line breaks
    const flat = section.replace(/\s+/g, ' ')

    it('says what the command closes, and that it finishes no job another run left', () => {
      expect(flat).toMatch(says.closesOnlyItsOwn)
      expect(flat).toMatch(says.finishesNoJob)
    })

    it('says that a text saved between the read and the write is replaced, how it is found out (the whole body of each save, no account printed), and that the window stays open', () => {
      expect(flat).toContain('`--with-edits`')
      expect(flat).toMatch(says.wholeBody)
      expect(flat).toMatch(says.noAccount)
      expect(flat).toMatch(says.windowStaysOpen)
    })

    it('says that the open tickets are read by cursor and the closed ones best effort, that only a ticket that holds exactly what the run wrote is closed, and that an account that cannot be told creates nothing', () => {
      expect(flat).toMatch(says.readsByCursor)
      expect(flat).toMatch(says.closedBestEffort)
      expect(flat).toMatch(says.exactBody)
      expect(flat).toMatch(says.unknownAccount)
    })

    it('shows nothing a person would not publish: no address, no account, no path of the machine, no token', () => {
      expect(section).not.toMatch(/https?:\/\/|ghp_|github_pat_|\/Users\/|\/home\/|@[a-z]/i)
    })
  })

  it('carries the same JSON in the two languages', () => {
    const [english, french] = PAGES.map((page) => jsonBlock(sectionOf(sectionOf(read(page.file), page.heading), page.answer)))
    expect(french).toEqual(english)
  })

  it('names the same codes, in the same order, in the two languages', () => {
    const [english, french] = PAGES.map((page) => words(sectionOf(read(page.file), page.heading)).filter((word) => /-/.test(word) || ['own', 'shared', 'split'].includes(word)))
    expect(french).toEqual(english)
  })

  it('says in both pages of the command line that the command files a shared blocker', () => {
    for (const page of PAGES) expect(read(page.file)).toMatch(/sf security ticket. (files it once|le dépose une fois)/)
  })
})
