import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import chalk from 'chalk'

import { guideLines } from '../../../ci/guide'
import { analyzeMachine } from '../../../ci/machine/analysis'
import { runMachineCommit } from '../../../ci/machine/commit'
import { runMachineJoin, TOKEN_OPTION_NAMES } from '../../../ci/machine/join'
import { KIT_TOKEN_VARIABLE } from '../../../ci/machine/join-kit'
import { RUNNER_RELEASE } from '../../../ci/machine/runner-release'
import { machineStorePath, storedAnalysisOf, updateMachineLocal } from '../../../ci/machine/store'
import { runMachineVerify } from '../../../ci/machine/verify-run'
import { reportSandbox, withoutGitEnv } from '../../helpers/report-sandbox'
import { fakeMachine, framesOfScript, NONCE } from '../ci-machine/fake-machine'

// #1420 (FR-CIP-006) — `sf ci machine join` is documented where a person looks for it, in English and in French: the page of `sf ci`, and the page of the guard.
// The page and the code cannot disagree without this failing: the example is what the code prints for a Linux machine that was analysed and committed, the pinned runner
// release and the name of the token variable are the code's, the two languages state the same facts, and nothing a person would not publish (an address, a user,
// a local path, a token) is in either. #1423 (FR-CIP-008): only a Linux machine joins as a runner, with its caps in a second script that the developer runs with sudo, and
// `sf ci machine verify` says whether they are in effect: both are stated where a person looks, with their limits (a container is outside the cgroup of the service).

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
const flat = (text: string) => text.replace(/\s+/g, ' ')

const PAGES = [
  {
    name: 'the CLI page of sf ci',
    file: 'docs/cli/sf-ci.md',
    heading: '## Joining a machine',
    verifyHeading: '## Verifying the limits of a runner',
    anchor: '(#joining-a-machine)',
    verifyAnchor: '(#verifying-the-limits-of-a-runner)',
    limitsScript: 'a second script, after the kit, that you read and run with `sudo` on the machine',
    enables: '`sudo ./svc.sh install` enables the unit and does not start it',
    macRefusal: 'A Mac or a Windows machine joins through an executor only',
    containers: 'outside the cgroup of the service',
    notRun: 'never starts, stops, enables or disables a service',
    hook: 'The job-started hook of the runner (`ACTIONS_RUNNER_HOOK_JOB_STARTED`) is not used'
  },
  {
    name: 'the French CLI page of sf ci',
    file: 'docs/fr/cli/sf-ci.md',
    heading: '## Rejoindre la CI',
    verifyHeading: "## Vérifier les limites d'un runner",
    anchor: '(#rejoindre-la-ci)',
    verifyAnchor: '(#verifier-les-limites-d-un-runner)',
    limitsScript: 'un second script, après le kit, que vous lisez et lancez avec `sudo` sur la machine',
    enables: "`sudo ./svc.sh install` active l'unité et ne la démarre pas",
    macRefusal: 'Un Mac ou une machine Windows rejoint la CI par un exécuteur seulement',
    containers: 'hors du cgroup du service',
    notRun: "ne démarre, n'arrête, n'active ni ne désactive jamais un service",
    hook: "Le hook de début de job du runner (`ACTIONS_RUNNER_HOOK_JOB_STARTED`) n'est pas utilisé"
  }
]

const USAGE = 'sf ci machine join <label> --as runner|executor [--yes] [--dry-run] [--json]'
const VERIFY_USAGE = 'sf ci machine verify <label> [--ssh <alias>] [--yes] [--dry-run] [--json]'
const PLACEHOLDER = '(the script, about 140 lines, is printed here)'
const LIMITS_PLACEHOLDER = '(the limits script, about 110 lines, is printed here)'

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

/** Every fenced `text` block of a section, in order. */
const textBlocks = (section: string): string[] => [...section.matchAll(/```text\n([\s\S]*?)\n```/g)].map((match) => match[1])

// What a runner service prints when its limits are in effect, and when it started before the limits script ran (no drop-in, nothing capped): the stand-in of the verification
const UNIT = 'actions.runner.example-project.build-box.service'
const CGROUP = (values: Record<string, string>) =>
  Object.entries(values)
    .map(([file, value]) => `/sys/fs/cgroup/system.slice/${UNIT}/${file}:${value}`)
    .join('\n')
const SHOW = (lines: string[]) => [`Id=${UNIT}`, 'LoadState=loaded', 'ActiveState=active', 'SubState=running', 'Result=success', 'NeedDaemonReload=no', ...lines].join('\n')
const DROP_IN = `/etc/systemd/system/${UNIT}.d/saasfoundry-limits.conf`
const VERIFY_ANSWERS: Record<'in-effect' | 'differs', Record<string, string>> = {
  'in-effect': {
    identify: 'Linux 6.8.0-45-generic x86_64',
    cgroup2: '',
    systemd: 'systemd 255 (255.4-1ubuntu8)',
    units: `/etc/systemd/system/${UNIT}`,
    'drop-ins': ['[Service]', 'CPUQuota=200%', 'MemoryMax=4096M', 'MemorySwapMax=0', 'OOMPolicy=continue', 'TasksMax=4096', 'Nice=19', 'CPUWeight=1', 'IOSchedulingClass=idle']
      .map((line) => `${DROP_IN}:${line}`)
      .join('\n'),
    show: SHOW([`DropInPaths=${DROP_IN}`, 'CPUQuotaPerSecUSec=2s', 'MemoryMax=4294967296', 'MemorySwapMax=0', 'OOMPolicy=continue', 'TasksMax=4096', 'Nice=19', 'CPUWeight=1', 'IOSchedulingClass=3']),
    cgroup: CGROUP({ 'cpu.max': '200000 100000', 'memory.max': '4294967296', 'memory.swap.max': '0', 'pids.max': '4096', 'cpu.weight': '1' }),
    listener: `   4242  19 0::/system.slice/${UNIT}`
  },
  differs: {
    identify: 'Linux 6.8.0-45-generic x86_64',
    cgroup2: '',
    systemd: 'systemd 255 (255.4-1ubuntu8)',
    units: `/etc/systemd/system/${UNIT}`,
    'drop-ins': '',
    show: SHOW([
      'DropInPaths=',
      'CPUQuotaPerSecUSec=infinity',
      'MemoryMax=infinity',
      'MemorySwapMax=infinity',
      'OOMPolicy=stop',
      'TasksMax=4915',
      'Nice=0',
      'CPUWeight=[not set]',
      'IOSchedulingClass=0'
    ]),
    cgroup: CGROUP({ 'cpu.max': 'max 100000', 'memory.max': 'max', 'memory.swap.max': 'max', 'pids.max': '4915', 'cpu.weight': '100' }),
    listener: `   4242   0 0::/system.slice/${UNIT}`
  }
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
   * What `sf ci machine join build-box --as runner --dry-run` prints for a Linux machine (the analysis of the `linux-vps` fixture, then the commitment it proposes,
   * recorded the way the commit example of the page records one), the kit it rendered and the limits script. Both scripts are replaced by a line in the page (the kit
   * is about 140 lines and the limits script about 110, each specified by its own spec), so the page holds what comes before, between and after them.
   */
  async function joinOutput(): Promise<{ page: string; kit: string; limits: string }> {
    const sandbox = reportSandbox(undefined)
    try {
      const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: () => fakeMachine('linux-vps'), nonce: () => NONCE })
      if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error('the fixture did not analyse')
      const analysis = storedAnalysisOf(outcome, new Date('2026-12-01T10:00:00.000Z'))
      await updateMachineLocal((await machineStorePath(sandbox.root)) as string, 'build-box', () => ({ ssh: 'builder', analysis }))
      await runMachineCommit(
        {
          root: sandbox.root,
          label: 'build-box',
          options: { fromAnalysis: true, window: ['mon-fri 20:00-07:00'], timezone: 'Europe/Paris', protect: ['blog:800'], siteUrl: ['blog=https://example.com/health'], notTrusted: true, yes: true }
        },
        { interactive: false, confirm: async () => false, out: () => undefined, localPlatform: { platform: 'macos', arch: 'arm64' }, now: () => new Date('2026-12-02T10:00:00.000Z') }
      )
      const out: string[] = []
      await runMachineJoin(
        { root: sandbox.root, label: 'build-box', options: { as: 'runner', dryRun: true } },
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
      const kitOpen = '-----8<----- the kit\n'
      const kitClose = '\n-----8<----- end of the kit'
      const limitsOpen = '\n-----8<----- the limits script (a second file: read it, then run it with sudo between ./svc.sh install and ./svc.sh start)\n'
      const limitsClose = '\n-----8<----- end of the limits script'
      const kitFrom = text.indexOf(kitOpen)
      const kitTo = text.indexOf(kitClose)
      const limitsFrom = text.indexOf(limitsOpen)
      const limitsTo = text.indexOf(limitsClose)
      if (kitFrom < 0 || kitTo < 0 || limitsFrom < kitTo || limitsTo < limitsFrom) throw new Error('the output does not hold the two scripts, one after the other')
      const page = `${text.slice(0, kitFrom + kitOpen.length)}${PLACEHOLDER}${text.slice(kitTo, limitsFrom + limitsOpen.length)}${LIMITS_PLACEHOLDER}${text.slice(limitsTo)}`
      return { page, kit: text.slice(kitFrom + kitOpen.length, kitTo), limits: text.slice(limitsFrom + limitsOpen.length, limitsTo) }
    } finally {
      sandbox.cleanup()
    }
  }

  /** What `sf ci machine verify build-box --ssh builder --yes` prints on the standard output, for a stand-in machine that holds its limits or does not. */
  async function verifyOutput(kind: 'in-effect' | 'differs'): Promise<string> {
    const sandbox = reportSandbox({
      resources: {
        github: {},
        local: {},
        machines: [
          {
            label: 'build-box',
            platform: 'linux',
            arch: 'x64',
            trusted: false,
            via: 'runner',
            commitment: { maxCores: 2, maxMemoryGb: 4, lowPriority: true, windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }], timezone: 'Europe/Paris' }
          }
        ]
      }
    })
    const out: string[] = []
    try {
      await runMachineVerify(
        { root: sandbox.root, label: 'build-box', options: { ssh: 'builder', yes: true } },
        {
          interactive: false,
          confirm: async () => false,
          out: (text) => out.push(text),
          readRepository: async () => ({ host: 'github.com', owner: 'example', repo: 'project' }),
          nonce: () => NONCE,
          runner: () => ({
            async run(script) {
              const { nonce, ids } = framesOfScript(script)
              const parts = ids.flatMap((id) => [`@@SF:BEGIN:${nonce}:${id}\n`, `${VERIFY_ANSWERS[kind][id]}\n`, `@@SF:END:${nonce}:${id}:0\n`])
              return { stdout: parts.join(''), exitCode: 0, timedOut: false, truncated: false, failure: null }
            }
          })
        }
      ).catch(() => undefined)
      return out.join('\n')
    } finally {
      sandbox.cleanup()
    }
  }

  describe.each(PAGES)('in $name', ({ file, heading, anchor, verifyHeading, verifyAnchor, limitsScript, enables, macRefusal, containers, notRun, hook }) => {
    const page = read(file)
    const section = sectionOf(page, heading)

    it('has a section of its own, its usage line in the usage block and in the section, a row in the table of the verbs, and its examples', () => {
      const lines = page.split('\n')
      expect(lines.filter((line) => line === USAGE).length).toBe(2)
      expect(lines.some((line) => line.startsWith('| `machine join`'))).toBe(true)
      expect(page).toContain('sf ci machine join build-box --as runner --dry-run')
      expect(page).toContain('sf ci machine join build-box --as runner --yes')
      expect(flat(page)).toContain(anchor)
    })

    it('prints in its example what the command prints for a Linux machine: the kit and the limits script elided, and everything around them as the code says it', async () => {
      const { page: printed } = await joinOutput()
      expect(textBlock(section)).toEqual(printed)
    })

    it('says the size of the two scripts it elides as the code has them', async () => {
      const { kit, limits } = await joinOutput()
      const count = kit.split('\n').length
      expect(count).toBeGreaterThan(130)
      expect(count).toBeLessThan(150)
      const small = limits.split('\n').length
      expect(small).toBeGreaterThan(100)
      expect(small).toBeLessThan(120)
    })

    // #1423 (D2, D10): the limits are enforced on Linux by systemd, and a Mac or a Windows machine joins through an executor only
    it('says that the limits are a second script, run with sudo in a stated order, that never starts a service, and that a container is outside them', () => {
      const text = flat(section)
      expect(text).toContain(limitsScript)
      expect(text).toContain('`sudo ./svc.sh install`')
      expect(text).toContain('`sudo ./svc.sh start`')
      expect(text.indexOf('`sudo ./svc.sh install`')).toBeLessThan(text.indexOf('`sudo ./svc.sh start`'))
      expect(text).toContain('/etc/systemd/system/')
      expect(text).toContain('CPUQuota=')
      expect(text).toContain('MemoryMax=')
      expect(text).toContain('MemorySwapMax=0')
      expect(text).toContain('TasksMax=')
      expect(text).toContain(notRun)
      expect(text).toContain(containers)
      expect(text).toContain('sf ci machine verify')
      // the weak point is said where the order is: a service that is enabled and never limited starts uncapped
      expect(text).toContain(enables)
    })

    it('says that a Mac or a Windows machine joins through an executor only, before any kit, and that nothing else of the machine is changed', () => {
      const text = flat(section)
      expect(text).toContain(macRefusal)
      expect(text).toContain('`--as executor`')
      expect(text).toContain('`runner-limits`')
      expect(text).toContain('unsupported-platform')
    })

    it('says that the job-started hook of the runner is not used, and why', () => {
      const text = flat(section)
      expect(text).toContain(hook)
      expect(text).toContain('CI / Commitment')
    })

    it('has a section for the verification, linked from the join, with its usage line in the usage block and in the section and a row in the table of the verbs', () => {
      const lines = page.split('\n')
      expect(lines.filter((line) => line === VERIFY_USAGE).length).toBe(2)
      expect(lines.some((line) => line.startsWith('| `machine verify`'))).toBe(true)
      expect(flat(section)).toContain(verifyAnchor)
      const verify = flat(sectionOf(page, verifyHeading))
      expect(page).toContain('sf ci machine verify build-box --ssh builder --yes')
      for (const word of ['read-only', 'systemctl show', 'cpu.max', 'memory.max', '--dry-run', '--yes', 'in effect', 'verify build-box']) {
        if (file.includes('/fr/') && word === 'read-only') continue
        expect(verify).toContain(word)
      }
      expect(verify).toContain(containers)
    })

    it('prints in the examples of the verification what the command prints, when the limits are in effect and when they are not', async () => {
      const blocks = textBlocks(sectionOf(page, verifyHeading))
      expect(blocks).toHaveLength(2)
      expect(blocks[0]).toEqual(await verifyOutput('in-effect'))
      expect(blocks[1]).toEqual(await verifyOutput('differs'))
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

    it('says that the CLI runs nothing and never sees a token, and that the kit is run on the machine, without sudo', () => {
      const text = flat(section)
      expect(text).toContain(file.includes('/fr/') ? '**sur la machine**' : '**on the machine**')
      expect(text).not.toContain(file.includes('/fr/') ? 'ne sont pas encore appliqués' : 'are not applied to the machine itself yet')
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
      expect(flat(section)).toContain('sf ci machine join build-box --as runner --dry-run --json | jq -r .kit.script > kit.sh')
      expect(flat(section)).toContain('sf ci machine join build-box --as runner --dry-run --json | jq -r .limits.script > limits.sh')
    })

    it('holds no address, no user, no path of this computer, no token and no host name but the documentation ones', () => {
      expect(section).not.toMatch(/\/Users\/|\/home\/[a-z]|C:\\/)
      expect(section).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+/)
      for (const address of section.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []) expect(address).toMatch(/^192\.0\.2\./)
      for (const url of section.match(/https?:\/\/[^\s)`"']+/g) ?? [])
        expect(url).toMatch(/^https:\/\/(example\.com(\/|$)|docs\.github\.com\/en\/actions\/|www\.freedesktop\.org\/software\/systemd\/man\/)/)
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

    it('names the rule of the verification, its dry run that stays allowed, and its ask permission (#1423)', () => {
      const page = read(file)
      expect(page).toContain('`ci-machine-verify`')
      expect(page).toContain('sf ci machine verify <label> --dry-run')
      expect(page).toContain('`Bash(sf ci machine verify*)`')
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
    // #1423: a Mac or a Windows machine is refused as a runner, and the verification has its own paragraph
    expect(text).toContain('a Mac or a Windows machine joined as a runner (#1423')
    expect(text).toContain('`sf ci machine verify` (#1423) reads, read-only and over SSH')
    expect(text).toContain('the limits are NOT in effect')
  })

  it('names join and verify in the two rows of the exit codes of the CLI page, in both languages', () => {
    for (const file of ['docs/cli/sf-ci.md', 'docs/fr/cli/sf-ci.md']) {
      const rows = read(file)
        .split('\n')
        .filter((line) => line.startsWith('| `2`  |') || line.startsWith('| `1`  |'))
      expect(rows).toHaveLength(2)
      for (const row of rows) {
        expect(row).toContain('machine join')
        expect(row).toContain('machine verify')
      }
    }
  })

  // the flow is what the CLI prints (`sf ci guide`, #1425): the tool skill points to it and holds no copy
  it('is in the guide an agent follows, which never touches a token and offers the executor, never a way round, for a public repository', () => {
    const flow = flat(guideLines().join('\n'))
    expect(read('scaffolds/skills-templates/tool-saasfoundry/flows/machine.md')).toContain('sf ci guide')
    expect(flow).toContain('sf ci machine join <label> --as runner --dry-run')
    expect(flow).toContain('--as executor')
    expect(flow).toContain(KIT_TOKEN_VARIABLE)
    expect(flow).toMatch(/Never ask for, read, print or pass a runner registration or removal token/)
    expect(flow).toMatch(/offer `--as executor`, never a way round/)
    // #1423: a Mac or a Windows machine joins as an executor only, the caps of a Linux runner come in a second script, and `verify` says whether they are in effect
    expect(flow).toContain('A Mac or a Windows machine joins as an executor only')
    expect(flow).toContain('a second script')
    expect(flow).toContain('sudo sh <limits script>')
    expect(flow).toContain('sf ci machine verify <label> --dry-run')
    expect(flow).toContain('Containers a job starts escape them')
    // M1 / M2: a runner stays registered until removed, and a label of GitHub's is refused
    expect(flow).toContain('A runner stays registered on GitHub until removed')
    expect(flow).toContain('remove it before the repository goes public')
    expect(flow).toMatch(/never one GitHub gives to runners/)
  })
})
