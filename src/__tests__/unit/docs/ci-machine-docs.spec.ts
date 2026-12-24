import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import chalk from 'chalk'

import { analyzeMachine } from '../../../ci/machine/analysis'
import { runMachineAnalysis } from '../../../ci/machine/analyze-run'
import { runMachineCommit } from '../../../ci/machine/commit'
import { STALE_AFTER_DAYS } from '../../../ci/machine/provenance'
import { DEFAULT_INTERVAL_SECONDS, DEFAULT_WINDOW_MINUTES, MAX_WINDOW_MINUTES, MIN_WINDOW_MINUTES } from '../../../ci/machine/sampling'
import { MACHINE_STORE_DIR, MACHINE_STORE_FILE, MACHINE_STORE_LOCK, machineStorePath, storedAnalysisOf, updateMachineLocal } from '../../../ci/machine/store'
import { reportSandbox, withoutGitEnv } from '../../helpers/report-sandbox'
import { fakeMachine, NONCE } from '../ci-machine/fake-machine'

// #1420 (FR-CIP-006) — `sf ci machine analyze` and `sf ci machine commit` are documented where a person looks for them, in English and in French: the page of
// `sf ci`. The page and the code cannot disagree without this failing: the two examples are what the code prints, the figures are the code's constants, the two
// languages state the same facts, and nothing a person would not publish (an address, a user, a local path) is in either.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
const flat = (text: string) => text.replace(/\s+/g, ' ')

/** The lines of the first fenced `text` block that follows a heading. */
function textBlockAfter(page: string, heading: string): string {
  const from = page.indexOf(`\n${heading}\n`)
  if (from < 0) throw new Error(`no section ${heading}`)
  const open = page.indexOf('```text\n', from)
  const close = page.indexOf('\n```', open + 8)
  return page.slice(open + 8, close)
}

const PAGES = [
  {
    name: 'the CLI page of sf ci',
    file: 'docs/cli/sf-ci.md',
    section: '## Lending a machine',
    analyze: '### Analyze a machine',
    commit: '### Commit what you lend',
    window: `${MIN_WINDOW_MINUTES} to ${MAX_WINDOW_MINUTES} minutes (${DEFAULT_WINDOW_MINUTES} by default), once every ${DEFAULT_INTERVAL_SECONDS} seconds`,
    anchor: '(#lending-a-machine)',
    old: `older than ${STALE_AFTER_DAYS} days`
  },
  {
    name: 'the French CLI page of sf ci',
    file: 'docs/fr/cli/sf-ci.md',
    section: '## Prêter une machine',
    analyze: '### Analyser une machine',
    commit: '### Enregistrer ce que vous prêtez',
    window: `${MIN_WINDOW_MINUTES} à ${MAX_WINDOW_MINUTES} minutes (${DEFAULT_WINDOW_MINUTES} par défaut), une fois toutes les ${DEFAULT_INTERVAL_SECONDS} secondes`,
    anchor: '(#preter-une-machine)',
    old: `de plus de ${STALE_AFTER_DAYS} jours`
  }
]

const ANALYZE_USAGE = 'sf ci machine analyze <label> [--ssh <alias>] [--window <minutes>] [--yes] [--dry-run] [--json]'
const COMMIT_USAGE =
  'sf ci machine commit <label> [--from-analysis] [--platform <platform>] [--arch <arch>] [--trusted|--not-trusted] [--max-cores <n>] [--max-memory-gb <n>] [--max-disk-gb <n>] [--window <window>]... [--timezone <zone>] [--low-priority|--no-low-priority] [--max-load-per-core <n>] [--protect <site>]... [--when-busy <wait|next>] [--site-url <site=address>]... [--terms-allow-ci] [--clear <key>]... [--yes] [--dry-run] [--json]'

describe('sf ci machine in the documentation (#1420)', () => {
  let restoreEnv: () => void
  let level: typeof chalk.level
  beforeEach(() => {
    restoreEnv = withoutGitEnv()
    level = chalk.level
    chalk.level = 0
  })
  afterEach(() => {
    chalk.level = level
    restoreEnv()
  })

  /** What `sf ci machine analyze mac-mini --ssh <alias> --yes` prints for a synthetic small Linux server. */
  async function analysisOutput(): Promise<string> {
    const sandbox = reportSandbox(undefined)
    try {
      const out: string[] = []
      await runMachineAnalysis(
        { root: sandbox.root, label: 'mac-mini', options: { ssh: 'builder', yes: true } },
        { interactive: false, confirm: async () => false, out: (text) => out.push(text), runner: () => fakeMachine('linux-vps'), now: () => new Date('2026-12-01T10:00:00.000Z'), nonce: () => NONCE }
      )
      return out.join('\n')
    } finally {
      sandbox.cleanup()
    }
  }

  /** What the commit of the page prints: the machine as the last analysis proposed it, with the flags of the example. */
  async function commitOutput(): Promise<string> {
    const sandbox = reportSandbox(undefined)
    try {
      const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: () => fakeMachine('linux-vps'), nonce: () => NONCE })
      if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error('the fixture did not analyse')
      const analysis = storedAnalysisOf(outcome, new Date('2026-12-01T10:00:00.000Z'))
      await updateMachineLocal((await machineStorePath(sandbox.root)) as string, 'mac-mini', () => ({ ssh: 'builder', analysis }))
      const out: string[] = []
      await runMachineCommit(
        {
          root: sandbox.root,
          label: 'mac-mini',
          options: { fromAnalysis: true, window: ['mon-fri 20:00-07:00'], timezone: 'Europe/Paris', protect: ['blog:800'], siteUrl: ['blog=https://example.com/health'], notTrusted: true, yes: true }
        },
        { interactive: false, confirm: async () => false, out: (text) => out.push(text), localPlatform: { platform: 'macos', arch: 'arm64' }, now: () => new Date('2026-12-02T10:00:00.000Z') }
      )
      return out.join('\n')
    } finally {
      sandbox.cleanup()
    }
  }

  describe.each(PAGES)('in $name', ({ file, section: heading, analyze, commit, window, anchor, old }) => {
    const page = read(file)
    const section = (): string => {
      const from = page.indexOf(`\n${heading}\n`)
      const next = page.indexOf('\n## ', from + heading.length)
      return page.slice(from, next < 0 ? undefined : next)
    }

    it('has a section of its own, its usage lines in the usage block, a row per verb in the table of the verbs, and examples', () => {
      expect(page).toContain(`\n${heading}\n`)
      expect(page).toContain(`\n${analyze}\n`)
      expect(page).toContain(`\n${commit}\n`)
      const lines = page.split('\n')
      expect(lines.filter((line) => line === ANALYZE_USAGE).length).toBe(2)
      expect(lines.filter((line) => line === COMMIT_USAGE).length).toBe(1)
      expect(lines.some((line) => line.startsWith('| `machine analyze`'))).toBe(true)
      expect(lines.some((line) => line.startsWith('| `machine commit`'))).toBe(true)
      expect(page).toContain('sf ci machine analyze mac-mini --ssh builder --dry-run')
      expect(page).toContain('sf ci machine analyze mac-mini --ssh builder --yes')
      expect(page).toContain('sf ci machine commit mac-mini --from-analysis --dry-run')
      expect(page).toContain('sf ci machine commit mac-mini --from-analysis --yes')
      expect(flat(page)).toContain(anchor)
    })

    it('prints in its report what the analysis prints for the same machine', async () => {
      expect(textBlockAfter(page, analyze)).toEqual(await analysisOutput())
    })

    it('prints in its example what the commit prints for the same flags', async () => {
      expect(textBlockAfter(page, commit)).toEqual(await commitOutput())
    })

    it('states the window of the load as the code has it', () => {
      expect(flat(section())).toContain(window)
      expect(flat(section())).toContain('`uname -srm`')
    })

    it('states where the alias and the result are kept, and how: the file, its modes, and that the manifest never holds it', () => {
      const text = flat(section())
      expect(text).toContain(`saasfoundry/${MACHINE_STORE_DIR}/${MACHINE_STORE_FILE}`)
      expect(text).toContain('`0600`')
      expect(text).toContain('`0700`')
      expect(text).toContain('`--ssh`')
      expect(text).toContain('`--yes`')
      expect(text).toContain('`--dry-run`')
      expect(text).toContain('`--json`')
      expect(text).toContain('`--terms-allow-ci`')
      expect(text).toContain('`--site-url')
      expect(text).toContain('`ci.resources.machines`')
    })

    it('names every option of the two commands', () => {
      const text = section()
      for (const option of [
        '--from-analysis',
        '--platform',
        '--arch',
        '--trusted',
        '--not-trusted',
        '--max-cores',
        '--max-memory-gb',
        '--max-disk-gb',
        '--window',
        '--timezone',
        '--low-priority',
        '--no-low-priority',
        '--max-load-per-core',
        '--protect',
        '--when-busy',
        '--site-url',
        '--terms-allow-ci',
        '--clear',
        '--ssh'
      ]) {
        expect(text).toContain(option)
      }
    })

    it('says what the review of the first slice found: a dry run needs no alias, a value goes only through --clear, the caps are held against the machine, the terms come first', () => {
      const text = flat(section())
      for (const key of ['max-cores', 'max-memory-gb', 'max-disk-gb', 'max-load-per-core', 'timezone', 'windows', 'protect', 'when-busy', 'low-priority']) expect(text).toContain(`\`${key}\``)
      expect(text).toContain('`provenance`')
      expect(text).toContain(old)
      expect(text).toContain('`--from-analysis`')
      expect(text).toMatch(/lock|verrou/)
      expect(text).toMatch(/needs no alias|n'a pas\s+besoin d'alias/)
      expect(text).toMatch(/first thing checked|première chose contrôlée/)
      expect(text).toMatch(/not checked against the machine|pas été comparé à la machine/)
      expect(text).toMatch(/interrupted|interrompue/)
    })

    it('says what the second review found: a lock that is not a lock file is said at once, the store is checked before the login, and a cap recorded earlier above the machine is warned of', () => {
      const text = flat(section())
      expect(text).toContain(MACHINE_STORE_LOCK)
      expect(text).toMatch(/not a lock file|pas un fichier de verrou/)
      expect(text).toMatch(/found out before the login|se découvre avant la connexion/)
      expect(text).toMatch(/the report is printed anyway|le rapport est\s+affiché quand même/)
      expect(text).toContain('`provenance.capacity.recordedAbove`')
      expect(text).toMatch(/never refused|jamais refusé/)
    })

    it('holds no address, no user, no path of this computer and no host name but the documentation ones', () => {
      const text = section()
      expect(text).not.toMatch(/\/Users\/|\/home\/[a-z]|C:\\/)
      expect(text).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+/)
      for (const address of text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []) expect(address).toMatch(/^192\.0\.2\./)
      for (const url of text.match(/https?:\/\/[^\s)`"']+/g) ?? []) expect(url).toMatch(/^https:\/\/example\.com(\/|$)/)
      // the character that reorders text is written as an escape, never as the character
      expect(text).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/)
    })

    it('says that the report goes into no ticket, no pull request, no commit and no SRS page, and that a delegated agent is refused', () => {
      const text = flat(section())
      expect(text).toMatch(/no ticket, no pull request, no commit and no SRS page|aucun ticket, aucune pull request, aucun commit ni aucune page de SRS/)
      expect(text).toMatch(/guard hook|hook de garde/)
    })
  })

  it('tells the same facts in both languages: the same options, the same commands, the same examples', () => {
    const [english, french] = PAGES.map(({ file, section }) => {
      const page = read(file)
      const from = page.indexOf(`\n${section}\n`)
      const next = page.indexOf('\n## ', from + section.length)
      return page.slice(from, next < 0 ? undefined : next)
    })
    const options = (text: string) => [...new Set(text.match(/--[a-z][a-z-]*/g) ?? [])].sort()
    expect(options(french)).toEqual(options(english))
    const bashBlocks = (text: string) => [...text.matchAll(/```bash\n([\s\S]*?)\n```/g)].map((match) => match[1])
    expect(bashBlocks(french)).toEqual(bashBlocks(english))
    expect(read('docs/fr/cli/sf-ci.md')).toContain('sf ci machine analyze mac-mini --ssh builder --dry-run')
  })

  describe.each([
    { name: 'the guard page', file: 'docs/cli/sf-agents.md', refused: /never connects to a machine|a delegated agent/ },
    { name: 'the French guard page', file: 'docs/fr/cli/sf-agents.md', refused: /agent délégué/ }
  ])('in $name', ({ file, refused }) => {
    const page = read(file)
    it('names the two rules, the dry run that stays allowed, and the ask permissions', () => {
      expect(page).toContain('`ci-machine-analyze`')
      expect(page).toContain('`ci-machine-commit`')
      expect(page).toContain('sf ci machine analyze <label> --dry-run')
      expect(page).toContain('sf ci machine commit <label> --dry-run')
      expect(page).toContain('`Bash(sf ci machine analyze*)`')
      expect(page).toContain('`Bash(sf ci machine commit*)`')
      expect(page).toMatch(refused)
    })
  })

  it('keeps the two copies of the exit codes identical, and says what the two commands exit with', () => {
    const dogfood = read('.claude/docs/exit-codes.md')
    expect(read('scaffolds/docs/exit-codes.md')).toBe(dogfood)
    const text = flat(dogfood)
    expect(text).toContain('`sf ci machine analyze` and `sf ci machine commit`')
    expect(text).toContain('exit `2` when they say no on purpose')
    expect(text).toContain('`--terms-allow-ci`')
    expect(text).toContain('never the value')
    expect(text).toContain('locked by something that is not a lock file')
  })

  it('lists the two commands in the table of the exit codes of the CLI page, in both languages', () => {
    for (const file of ['docs/cli/sf-ci.md', 'docs/fr/cli/sf-ci.md']) {
      const row = read(file)
        .split('\n')
        .filter((line) => line.startsWith('| `2`  |') || line.startsWith('| `1`  |'))
      expect(row).toHaveLength(2)
      expect(row[0]).toContain('machine analyze')
      expect(row[0]).toContain('machine commit')
      expect(row[0]).toContain('--terms-allow-ci')
      expect(row[1]).toContain('machine')
    }
  })
})
