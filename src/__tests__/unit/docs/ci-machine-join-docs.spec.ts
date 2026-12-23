import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import chalk from 'chalk'

import { analyzeMachine } from '../../../ci/machine/analysis'
import { runMachineCommit } from '../../../ci/machine/commit'
import { runMachineJoin, TOKEN_OPTION_NAMES } from '../../../ci/machine/join'
import { KIT_TOKEN_VARIABLE } from '../../../ci/machine/join-kit'
import { RUNNER_RELEASE } from '../../../ci/machine/runner-release'
import { machineStorePath, storedAnalysisOf, updateMachineLocal } from '../../../ci/machine/store'
import { reportSandbox, withoutGitEnv } from '../../helpers/report-sandbox'
import { fakeMachine, NONCE } from '../ci-machine/fake-machine'

// #1420 (FR-CIP-006) — `sf ci machine join` is documented where a person looks for it, in English and in French: the page of `sf ci`, and the page of the guard.
// The page and the code cannot disagree without this failing: the example is what the code prints for a Mac mini that was analysed and committed, the pinned runner
// release and the name of the token variable are the code's, the two languages state the same facts, and nothing a person would not publish (an address, a user,
// a local path, a token) is in either.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
const flat = (text: string) => text.replace(/\s+/g, ' ')

const PAGES = [
  {
    name: 'the CLI page of sf ci',
    file: 'docs/cli/sf-ci.md',
    heading: '## Joining a machine',
    anchor: '(#joining-a-machine)',
    notEnforced: 'the caps and the priority are not applied to the machine itself yet'
  },
  {
    name: 'the French CLI page of sf ci',
    file: 'docs/fr/cli/sf-ci.md',
    heading: '## Rejoindre la CI',
    anchor: '(#rejoindre-la-ci)',
    notEnforced: 'les plafonds et la priorité ne sont pas encore appliqués à la machine elle-même'
  }
]

const USAGE = 'sf ci machine join <label> --as runner|executor [--yes] [--dry-run] [--json]'
const PLACEHOLDER = '(the script, about 150 lines, is printed here)'

/** The section of a page that starts at a heading and ends at the next `##`. */
function sectionOf(page: string, heading: string): string {
  const from = page.indexOf(`\n${heading}\n`)
  if (from < 0) throw new Error(`no section ${heading}`)
  const next = page.indexOf('\n## ', from + heading.length)
  return page.slice(from, next < 0 ? undefined : next)
}

const textBlock = (section: string): string => {
  const open = section.indexOf('```text\n')
  const close = section.indexOf('\n```', open + 8)
  return section.slice(open + 8, close)
}

describe('sf ci machine join in the documentation (#1420)', () => {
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

  /**
   * What `sf ci machine join mac-mini --as runner --dry-run` prints for a Mac mini (the analysis of the `macos-mini` fixture, then the commitment it proposes,
   * recorded the way the commit example of the page records one), and the kit it rendered. The kit is replaced by a line in the page (it is about 150 lines, and
   * specified by its own spec), so the page holds what comes before and after it. The machine is a Mac on purpose: a label that says `mac-mini` and a platform
   * that says `linux` in the example of a page that explains the kit of each system would tell a reader the wrong thing.
   */
  async function joinOutput(): Promise<{ page: string; kit: string }> {
    const sandbox = reportSandbox(undefined)
    try {
      const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: () => fakeMachine('macos-mini'), nonce: () => NONCE })
      if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error('the fixture did not analyse')
      const analysis = storedAnalysisOf(outcome, new Date('2026-12-01T10:00:00.000Z'))
      await updateMachineLocal((await machineStorePath(sandbox.root)) as string, 'mac-mini', () => ({ ssh: 'builder', analysis }))
      await runMachineCommit(
        {
          root: sandbox.root,
          label: 'mac-mini',
          options: { fromAnalysis: true, window: ['mon-fri 20:00-07:00'], timezone: 'Europe/Paris', protect: ['blog:800'], siteUrl: ['blog=https://example.com/health'], notTrusted: true, yes: true }
        },
        { interactive: false, confirm: async () => false, out: () => undefined, localPlatform: { platform: 'macos', arch: 'arm64' }, now: () => new Date('2026-12-02T10:00:00.000Z') }
      )
      const out: string[] = []
      await runMachineJoin(
        { root: sandbox.root, label: 'mac-mini', options: { as: 'runner', dryRun: true } },
        {
          interactive: false,
          confirm: async () => false,
          out: (text) => out.push(text),
          readFacts: async () => ({ visibility: 'private', source: 'github' }),
          readRepository: async () => ({ host: 'github.com', owner: 'example', repo: 'project' }),
          localPlatform: { platform: 'macos', arch: 'arm64' }
        }
      )
      const text = out.join('\n')
      const open = '-----8<----- the kit\n'
      const close = '\n-----8<----- end of the kit'
      const from = text.indexOf(open)
      const to = text.indexOf(close)
      return { page: `${text.slice(0, from + open.length)}${PLACEHOLDER}${text.slice(to)}`, kit: text.slice(from + open.length, to) }
    } finally {
      sandbox.cleanup()
    }
  }

  describe.each(PAGES)('in $name', ({ file, heading, anchor, notEnforced }) => {
    const page = read(file)
    const section = sectionOf(page, heading)

    it('has a section of its own, its usage line in the usage block and in the section, a row in the table of the verbs, and its examples', () => {
      const lines = page.split('\n')
      expect(lines.filter((line) => line === USAGE).length).toBe(2)
      expect(lines.some((line) => line.startsWith('| `machine join`'))).toBe(true)
      expect(page).toContain('sf ci machine join mac-mini --as runner --dry-run')
      expect(page).toContain('sf ci machine join mac-mini --as runner --yes')
      expect(flat(page)).toContain(anchor)
    })

    it('prints in its example what the command prints for a Mac mini, whose platform is the one its label says', async () => {
      const { page: printed } = await joinOutput()
      expect(textBlock(section)).toEqual(printed)
    })

    it('says the size of the kit it elides as the code has it', async () => {
      const { kit } = await joinOutput()
      const count = kit.split('\n').length
      expect(count).toBeGreaterThan(140)
      expect(count).toBeLessThan(170)
    })

    // M1 / M2 / L1 / L2 of the review of the slice: what the page tells a person who lends a machine, in the words the code prints
    it('says that a runner stays registered until it is removed, how to remove it, and to do it BEFORE the repository goes public', () => {
      const text = flat(section)
      const french = file.includes('/fr/')
      expect(text).toContain('./config.sh remove')
      expect(text).toContain('./svc.sh uninstall')
      expect(text).toContain('Force remove')
      expect(text).toContain(french ? 'Retirez-le **avant** de rendre le dépôt public' : 'remove it **before** the repository goes public')
      expect(text).toContain('--as executor')
    })

    it('says that a label GitHub gives to runners is refused for a runner and only warned of by commit, and names the hosted labels as the page of GitHub lists them', () => {
      const french = file.includes('/fr/')
      const lending = flat(sectionOf(page, french ? '## Prêter une machine' : '## Lending a machine'))
      for (const text of [flat(section), lending]) {
        for (const label of ['`linux`', '`x64`', '`ubuntu-latest`', '`self-hosted`', '`macos-15`', '`windows-2025`']) expect(text).toContain(label)
        // not a pattern of names: `ubuntu-*` would read as refusing `ubuntu-box`
        for (const pattern of ['`ubuntu-*`', '`macos-*`', '`windows-*`']) expect(text).not.toContain(pattern)
        // what the rule does not include: an ordinary name that only starts like a hosted one
        expect(text).toContain('`macos-mini`')
      }
      // the source of the list is linked where the rule is stated; the lending section holds no address but the documentation ones (ci-machine-docs.spec.ts)
      expect(flat(section)).toContain('https://docs.github.com/en/actions/reference/runners/github-hosted-runners')
      expect(lending).not.toContain('https://docs.github.com')
      // `commit` cannot know how the machine is driven: it warns, for a new machine as for a recorded one, and refuses nothing
      expect(lending).toContain(french ? 'Il avertit, pour une nouvelle machine comme pour une machine déjà enregistrée' : 'It warns, for a new machine as for one already recorded')
      expect(lending).not.toMatch(french ? /refuse (un|ce) label[^.]*nouvelle machine/ : /is refused for a new machine/)
    })

    it('says that the kit takes the token out of the environment at once, and stops when a variable of the runner is set', () => {
      const text = flat(section)
      expect(text).toContain('`ACTIONS_RUNNER_INPUT_')
      expect(text).toContain('`REPLACE`')
    })

    it('states the pinned runner release and the token variable as the code has them, and the options that refuse a token', () => {
      const text = flat(section)
      expect(text).toContain(`version ${RUNNER_RELEASE.version}`)
      expect(text).toContain(`\`${KIT_TOKEN_VARIABLE}\``)
      for (const option of TOKEN_OPTION_NAMES) expect(text).toContain(`\`${option}\``)
    })

    it('says that the CLI runs nothing and never sees a token, that the kit is run on the machine, and that the caps are not applied', () => {
      const text = flat(section)
      expect(text).toContain(file.includes('/fr/') ? '**sur la machine**' : '**on the machine**')
      expect(text).toContain(notEnforced)
      expect(text).toMatch(/curl \| sh/)
      expect(text).toMatch(/SHA-256/)
      expect(text).toMatch(/sudo/)
    })

    it('says that a public repository, and one whose visibility could not be read, is refused, with no option to lift it', () => {
      const text = flat(section)
      expect(text).toMatch(/public/)
      expect(text).toContain('`--as runner`')
      expect(text).toContain('`--yes`')
      expect(text).toContain('`--dry-run`')
      expect(text).toContain('`sf ci generate`')
      expect(text).toContain('sf ci machine commit <label>')
    })

    it('says how to keep the kit in a file, without a path of this computer', () => {
      expect(flat(section)).toContain('sf ci machine join mac-mini --as runner --dry-run --json | jq -r .kit.script > kit.sh')
    })

    it('holds no address, no user, no path of this computer, no token and no host name but the documentation ones', () => {
      expect(section).not.toMatch(/\/Users\/|\/home\/[a-z]|C:\\/)
      expect(section).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+/)
      for (const address of section.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []) expect(address).toMatch(/^192\.0\.2\./)
      for (const url of section.match(/https?:\/\/[^\s)`"']+/g) ?? []) expect(url).toMatch(/^https:\/\/(example\.com(\/|$)|docs\.github\.com\/en\/actions\/)/)
      // the character that reorders text is written as an escape, never as the character
      expect(section).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/)
      expect(section).not.toMatch(/ghp_|ghs_|AAAA[A-Z0-9]{10}/)
    })
  })

  it('tells the same facts in both languages: the same options, the same commands, the same example', () => {
    const [english, french] = PAGES.map(({ file, heading }) => sectionOf(read(file), heading))
    const options = (text: string) => [...new Set(text.match(/--[a-z][a-z-]*/g) ?? [])].sort()
    expect(options(french)).toEqual(options(english))
    const bashBlocks = (text: string) => [...text.matchAll(/```bash\n([\s\S]*?)\n```/g)].map((match) => match[1])
    expect(bashBlocks(french)).toEqual(bashBlocks(english))
    expect(textBlock(french)).toEqual(textBlock(english))
  })

  describe.each([
    { name: 'the guard page', file: 'docs/cli/sf-agents.md' },
    { name: 'the French guard page', file: 'docs/fr/cli/sf-agents.md' }
  ])('in $name', ({ file }) => {
    it('names the rule, the dry run that stays allowed, and the ask permission', () => {
      const page = read(file)
      expect(page).toContain('`ci-machine-join`')
      expect(page).toContain('sf ci machine join <label> --as runner --dry-run')
      expect(page).toContain('`Bash(sf ci machine join*)`')
    })
  })

  it('keeps the two copies of the exit codes identical, and says what the command exits with', () => {
    const dogfood = read('.claude/docs/exit-codes.md')
    expect(read('scaffolds/docs/exit-codes.md')).toBe(dogfood)
    const text = flat(dogfood)
    expect(text).toContain('`sf ci machine join` (#1420)')
    expect(text).toContain('It exits `2` when it says no on purpose')
    expect(text).toContain('`--token`, `--registration-token`')
    expect(text).toContain('public or whose visibility could not be read')
  })

  it('names join in the two rows of the exit codes of the CLI page, in both languages', () => {
    for (const file of ['docs/cli/sf-ci.md', 'docs/fr/cli/sf-ci.md']) {
      const rows = read(file)
        .split('\n')
        .filter((line) => line.startsWith('| `2`  |') || line.startsWith('| `1`  |'))
      expect(rows).toHaveLength(2)
      for (const row of rows) expect(row).toContain('machine join')
    }
  })

  it('is in the flow of the tool skill, which never touches a token and offers the executor, never a way round, for a public repository', () => {
    const flow = flat(read('scaffolds/skills-templates/tool-saasfoundry/flows/machine.md'))
    expect(flow).toContain('sf ci machine join <label> --as runner|executor --dry-run')
    expect(flow).toContain(KIT_TOKEN_VARIABLE)
    expect(flow).toMatch(/Never ask for, read, print or pass a registration or removal token/)
    expect(flow).toMatch(/offer `--as executor`, never a way round/)
    expect(flow).toContain('The kit does not apply the caps')
    // M1 / M2: a runner stays registered until removed, and a label of GitHub's is refused
    expect(flow).toContain('A runner stays registered on GitHub until removed')
    expect(flow).toContain('remove it before the repository goes public')
    expect(flow).toMatch(/never one GitHub gives to runners/)
  })
})
