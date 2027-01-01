import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { LINE_ISSUES } from '../../../lines/resolve'
import { STATUS_PULL_REQUEST_SOURCES } from '../../../status/lines'
import { LINES_HEADING } from '../../../status/lines-render'
import { DEFAULT_PULL_REQUEST_TIMEOUT_MS } from '../../../lines/pull-requests'

// #1442 (FR-LINES-011) — the lines in `sf status` are documented in the status reference and in the workflow system guide, in English
// and in French: what a line says, that the distance is by content, what `--no-network` and a project without lines do, the order
// warnings, and the shape of `--json`. What a person reads and what the report prints cannot disagree without this failing.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')

/** The text under `heading`, up to the next heading of its level or above; a `## Lines` inside a code fence is the sample, not a heading. */
function section(page: string, heading: string): string {
  const start = page.indexOf(`\n${heading}\n`)
  if (start === -1) throw new Error(`no section ${heading}`)
  const level = heading.match(/^#+/)![0].length
  const boundary = new RegExp(`^#{1,${level}} `)
  const kept: string[] = []
  let fenced = false
  for (const row of page.slice(start + heading.length + 2).split('\n')) {
    if (row.startsWith('```')) fenced = !fenced
    if (!fenced && boundary.test(row)) break
    kept.push(row)
  }
  return `\n${kept.join('\n')}`
}

const PAGES = [
  { name: 'the status reference', file: 'docs/cli/sf-status.md', heading: '### Lines', guide: '/guide/workflow-system#finding-the-lines', fenced: 'sf-workflow.md#finding-the-lines-line-list' },
  {
    name: 'the French status reference',
    file: 'docs/fr/cli/sf-status.md',
    heading: '### Lignes',
    guide: '/fr/guide/workflow-system#trouver-les-lignes',
    fenced: 'sf-workflow.md#trouver-les-lignes-line-list'
  }
]

describe.each(PAGES)('the lines in $name', ({ file, heading, guide, fenced }) => {
  const page = read(file)
  const text = section(page, heading)

  it('has a section of its own, which links the guide and the line list command', () => {
    expect(text.length).toBeGreaterThan(0)
    expect(text).toContain(`(${guide})`)
    expect(text).toContain(fenced)
  })

  it('shows the section as both reports print it: the heading and one bullet per line', () => {
    expect(text).toContain(`## ${LINES_HEADING}\n- release rc-1.6.0: milestone v1.6.0, due 2026-12-31; open PRs: #1450 (draft)`)
    expect(text).toContain('`Lines`')
    expect(text).toMatch(/- working develop: milestone v1\.7\.0, due 2027-01-31; 3 commits behind rc-1\.6\.0, 2 ahead; open PRs: #1452, #1453/)
  })

  it('says the distance is by content, with the git primitive of content-behind, and that a stream is measured against the working branch', () => {
    expect(text).toContain('git rev-list --left-right --count --cherry-pick --no-merges')
    expect(text).toContain('workflow-cli.sh content-behind')
    expect(text).toContain('`null`')
    expect(text).toContain('`distance from X unknown`')
  })

  it('names the order warnings the report carries, as the resolver has them', () => {
    for (const code of ['order-disagreement', 'line-out-of-order']) {
      expect(Object.keys(LINE_ISSUES)).toContain(code)
      expect(text).toContain(`\`${code}\``)
    }
    expect(text).toContain('[warn] order-disagreement')
    expect(text).toContain('`[fail]`')
  })

  it('says what --no-network asks, what a project without lines shows, and how --json carries the lines', () => {
    expect(text).toContain('`--no-network`')
    expect(text).toContain('`lines`')
    expect(text).toContain('`null`')
    expect(text).toContain('`pullRequests`')
    for (const source of STATUS_PULL_REQUEST_SOURCES) expect(text).toContain(`"${source}"`)
  })

  it('gives the time the forge has to answer, as the source does', () => {
    const seconds = DEFAULT_PULL_REQUEST_TIMEOUT_MS / 1000
    expect(seconds).toBe(10)
    expect(text).toMatch(/(ten seconds|dix secondes)/)
  })
})

describe.each([
  { name: 'the workflow system guide', file: 'docs/guide/workflow-system.md', heading: '### Finding the lines', link: '(/cli/sf-status#lines)' },
  { name: 'the French workflow system guide', file: 'docs/fr/guide/workflow-system.md', heading: '### Trouver les lignes', link: '(/fr/cli/sf-status#lignes)' }
])('the distance of a line in $name', ({ file, heading, link }) => {
  const text = section(read(file), heading)

  it('no longer says ahead and behind are not computed, and says how they are counted', () => {
    expect(text).not.toMatch(/not computed yet|ne sont pas encore calculés/)
    expect(text).toContain('git rev-list --left-right --count --cherry-pick --no-merges')
    expect(text).toContain('workflow-cli.sh content-behind')
  })

  it('points to sf status, which shows the same distances', () => {
    expect(text).toContain(link)
  })
})
