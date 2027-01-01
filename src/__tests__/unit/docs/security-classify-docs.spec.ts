import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { classifyBlocker } from '../../../security/blocker/classify'
import { ADVISORY_REASONS, CLASSIFY_VERSION, NOT_CLASSIFIED_REASONS, NOT_SCAN_REASONS, SHARED_ADVISORY_REASONS, VERDICT_SENTENCES, VERDICTS } from '../../../security/blocker/contract'
import { ARTIFACT_MAX_BYTES, DIFF_MAX_FILES } from '../../../security/blocker/forge'
import { GO_EXTENSIONS, GO_FILES, OWN_FILES_LIMIT } from '../../../security/blocker/ownership'
import { REPORT_MAX_BLOCKING, REPORT_MAX_BYTES } from '../../../security/blocker/report'
import { LOCKFILE_MAX_BYTES, LOCKFILE_MAX_ENTRIES } from '../../../security/blocker/npm-lockfile'
import { blockedReport, finding, HEAD, lockfile, lockPackage, MERGE_BASE, scenario } from '../../helpers/blocker-forge'

// #1522 (FR-WORKFLOW-09) — `sf security classify` is documented where a person looks for it, in English and in French. The tickets that read its JSON (#1523 to #1526)
// rely on the page: a verdict, a reason or a key that the code gives and the page does not say is a contract nobody can read. The page and the code cannot disagree
// without this failing: every verdict and reason of the code is in both pages, the example has the keys of a real answer, in their order, and the message of the code,
// the limits are the code's, and the two languages carry the same JSON.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')

const PAGES = [
  {
    name: 'the English page',
    file: 'docs/cli/sf-security.md',
    heading: '## `sf security classify`',
    answer: '### The answer',
    exitCodes: '### Exit codes',
    usage: 'sf security classify --pr <number> --check <name> [--json]'
  },
  {
    name: 'the French page',
    file: 'docs/fr/cli/sf-security.md',
    heading: '## `sf security classify`',
    answer: '### La réponse',
    exitCodes: '### Codes de sortie',
    usage: 'sf security classify --pr <numéro> --check <nom> [--json]'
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

describe('sf security classify in the documentation (#1522)', () => {
  describe.each(PAGES)('$name', ({ file, heading, answer, exitCodes, usage }) => {
    const page = read(file)
    const section = sectionOf(page, heading)

    it('gives the command in the usage block, with its two required options', () => {
      expect(page).toContain(usage)
      expect(section).toContain('`--pr ')
      expect(section).toContain('`--check ')
      expect(section).toContain('`--json`')
    })

    it('names every verdict, in the table of the verdicts', () => {
      for (const verdict of VERDICTS) expect([verdict, section.includes(`| \`${verdict}\``)]).toEqual([verdict, true])
    })

    it('names every reason the code can give, and none it cannot', () => {
      const reasons = [...NOT_SCAN_REASONS, ...NOT_CLASSIFIED_REASONS]
      for (const reason of reasons) expect([reason, section.includes(`\`${reason}\``)]).toEqual([reason, true])
      // a reason the page names that the code does not know is a promise nothing keeps
      const known = new Set<string>([...reasons, ...VERDICTS, ...ADVISORY_REASONS])
      const reasonRows = [...section.matchAll(/^\| `([a-z]+(?:-[a-z]+)+)`/gm)].map((match) => match[1])
      expect(reasonRows.filter((row) => !known.has(row))).toEqual([])
    })

    it('names every reason an advisory is own or shared, in the table of the rules', () => {
      for (const reason of ADVISORY_REASONS) expect([reason, section.includes(`| \`${reason}\``)]).toEqual([reason, true])
    })

    it('says which advisory reasons are shared: the ones the code answers shared for, and no other', () => {
      const rows = [...section.matchAll(/^\| `((?:[a-z]+-)+[a-z]+)` +\| (own|shared|propre|partagé) +\|/gm)].map((match) => [match[1], match[2]])
      expect(rows.map(([reason]) => reason)).toEqual([...ADVISORY_REASONS])
      for (const [reason, whose] of rows) expect([reason, /shared|partagé/.test(whose)]).toEqual([reason, SHARED_ADVISORY_REASONS.includes(reason as (typeof ADVISORY_REASONS)[number])])
    })

    it('says the limits of the comparison of a lockfile, and what is compared', () => {
      expect(LOCKFILE_MAX_BYTES / 1024 / 1024).toBe(8)
      expect(LOCKFILE_MAX_ENTRIES).toBe(100000)
      expect(section).toContain('100000')
      expect(section).toContain('`package-lock.json`')
      expect(section).toContain('`npm-shrinkwrap.json`')
      expect(section).toContain('`lockfileVersion`')
      expect(section).toContain('`security.scan.dependencyfiles`')
      expect(section).toContain('`.github/`')
    })

    it('says which Go files make a Go advisory own anywhere in the repository, as the code has them, and that it is too broad and safe', () => {
      const go = section
      for (const extension of GO_EXTENSIONS) expect([extension, go.includes(`\`${extension}\``)]).toEqual([extension, true])
      for (const name of GO_FILES) expect([name, go.includes(`\`${name}\``)]).toEqual([name, true])
      expect(go).toContain('`vendor/modules.txt`')
      expect(go).toContain('`replace`')
      expect(go).toContain('`use`')
      // the old way out, listing the replaced directory, is no longer what the page asks
      expect(section).not.toMatch(/list that directory|listez ce dossier/)
    })

    it('documents the answer of a command that cannot be used: its version key, and its error key', () => {
      const codes = sectionOf(section, exitCodes)
      expect(codes).toContain('{ "securityClassifyVersion": 1, "error":')
      expect(codes).toContain('Error:')
    })

    it('says the version, and the exit codes', () => {
      expect(section).toContain(`\`securityClassifyVersion\` ${CLASSIFY_VERSION}`)
      const codes = sectionOf(section, exitCodes)
      expect(codes).toContain('| `0`')
      expect(codes).toContain('| `1`')
      expect(codes).not.toContain('| `2`')
    })

    it('says the limits the code has', () => {
      expect(section).toContain(`${ARTIFACT_MAX_BYTES / 1024 / 1024} `)
      expect(section).toContain(`${REPORT_MAX_BYTES / 1024 / 1024} `)
      expect(section).toContain(`${REPORT_MAX_BLOCKING}`)
      expect(section).toContain(`${DIFF_MAX_FILES}`)
      // the files that bring an own advisory: five at most (the page says the number in words, so a change of the limit has to change the page)
      expect(OWN_FILES_LIMIT).toBe(5)
      expect(section).toMatch(/five at most|cinq au\s+plus/)
    })

    it('has the keys of the answer in its table, in the order of the answer', async () => {
      const forge = scenario()
      const real = await classifyBlocker(forge.input, { gh: forge.gh })
      const table = [...sectionOf(section, answer).matchAll(/^\| `([A-Za-z]+)` +\|/gm)].map((match) => match[1])
      expect(table).toEqual(Object.keys(real))
    })

    it('shows an example that has the shape of a real answer: the keys, their order, the sentence of the code, and counts that add up', async () => {
      const example = jsonBlock(sectionOf(section, answer)) as Record<string, unknown> & { own: Array<Record<string, unknown>>; shared: Array<Record<string, unknown>>; counts: Record<string, number> }
      // the lockfile of `web` is compared with the one of the merge base, where the package was not: the advisory is own because it was compared; `api` is untouched
      const forge = scenario({
        files: ['web/package-lock.json'],
        report: blockedReport([finding({ id: 'A', location: 'web' }), finding({ id: 'B', location: 'api' })]),
        contents: {
          [`${MERGE_BASE}:web/package-lock.json`]: lockfile(Object.fromEntries([lockPackage('left-pad', '1.0.0')])),
          [`${HEAD}:web/package-lock.json`]: lockfile(Object.fromEntries([lockPackage('lodash', '4.17.20'), lockPackage('left-pad', '1.0.0')]))
        }
      })
      const real = await classifyBlocker(forge.input, { gh: forge.gh })
      expect(real.verdict).toBe('split')
      expect(real.own[0].reason).toBe('lockfile-entry-changed')
      expect(real.shared[0].reason).toBe('no-dependency-file-changed')
      expect(Object.keys(example)).toEqual(Object.keys(real))
      expect(example.securityClassifyVersion).toBe(CLASSIFY_VERSION)
      expect(example.verdict).toBe(real.verdict)
      expect(example.message).toBe(VERDICT_SENTENCES.split)
      expect(example.message).toBe(real.message)
      expect(Object.keys(example.head as object)).toEqual(Object.keys(real.head as object))
      expect(Object.keys(example.report as object)).toEqual(Object.keys(real.report as object))
      expect(Object.keys(example.own[0])).toEqual(Object.keys(real.own[0]))
      expect(Object.keys(example.shared[0])).toEqual(Object.keys(real.shared[0]))
      expect(example.own[0].reason).toBe(real.own[0].reason)
      expect(example.shared[0].reason).toBe(real.shared[0].reason)
      expect(example.shared[0].files).toEqual([])
      expect(example.counts).toEqual({ blocking: example.own.length + example.shared.length, own: example.own.length, shared: example.shared.length })
      expect(Object.keys(example.counts)).toEqual(Object.keys(real.counts))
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
})
