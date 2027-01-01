import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import chalk from 'chalk'

import { guideLines } from '../../../ci/guide'
import { analyzeMachine } from '../../../ci/machine/analysis'
import { runMachineRemove, type MachineRemoveOptions } from '../../../ci/machine/remove'
import { machineStorePath, storedAnalysisOf, updateMachineLocal } from '../../../ci/machine/store'
import { reportSandbox, withoutGitEnv } from '../../helpers/report-sandbox'
import { fakeMachine, NONCE } from '../ci-machine/fake-machine'

// #1421 (FR-CIP-007) — `sf ci machine remove` is documented where a person looks for it, in English and in French: the page of `sf ci`, the page of the guard, and the exit codes.
// The page and the code cannot disagree without this failing: the two examples are what the code prints for a project that lends one trusted runner, the two languages state the
// same facts, and nothing a person would not publish (an address, a user, a local path, a token) is in either.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
const flat = (text: string) => text.replace(/\s+/g, ' ')

const PAGES = [
  {
    name: 'the CLI page of sf ci',
    file: 'docs/cli/sf-ci.md',
    heading: '## Removing a machine',
    anchor: '(#removing-a-machine)',
    kinds: '`agentTests`, `prReady`, `nightly` or `release`',
    ciBlock: '`ci` block',
    nowhere: 'A kind with nowhere to run is named first',
    notAsked: '`--yes` never places a kind that has nowhere to run',
    nothingRun: 'It runs nothing on the machine or on GitHub',
    oneChange: 'under the lock of the manifest that every other command uses',
    clone: 'What this clone kept of the machine goes with it',
    workflow: 'A workflow that still names the label is said',
    dryRunExit: 'A `machine remove --dry-run` exits `0` unless the removal itself leaves a kind of work with nowhere to run',
    stillUnplaced: 'A kind that had nowhere to run before is said, and does not stop it',
    generate: '`sf ci generate` writes at once, and `sf ci generate --dry-run` is what shows what changes first',
    reads: 'every `.yml` and `.yaml` file of the workflow folders'
  },
  {
    name: 'the French CLI page of sf ci',
    file: 'docs/fr/cli/sf-ci.md',
    heading: '## Retirer une machine',
    anchor: '(#retirer-une-machine)',
    kinds: '`agentTests`, `prReady`, `nightly` ou `release`',
    ciBlock: 'bloc `ci`',
    nowhere: 'Une sorte sans nulle part où tourner est nommée en premier',
    notAsked: "`--yes` ne place jamais une sorte qui n'a nulle part où tourner",
    nothingRun: 'Il ne lance rien sur la machine ni sur GitHub',
    oneChange: 'sous le verrou du manifeste que toutes les autres commandes utilisent',
    clone: 'Ce que ce clone gardait de la machine part avec elle',
    workflow: 'Un workflow qui nomme encore le label est signalé',
    dryRunExit: 'Un\n`machine remove --dry-run` sort avec `0` sauf quand le retrait lui-même laisse une sorte de travail sans nulle part où tourner',
    stillUnplaced: "Une sorte qui n'avait nulle part où tourner avant est dite, et n'arrête rien",
    generate: "`sf ci generate` écrit tout de suite, et `sf ci generate --dry-run` est ce qui montre d'abord ce qui change",
    reads: 'chaque fichier `.yml` et `.yaml` des dossiers de workflows'
  }
]

/** What the third review added to the section, in each language: where the label is looked for, the workflow that is edited by hand, the policy that stays, the work that is kept where it is. */
const THIRD_REVIEW: Record<string, { runsOn: string; byHand: string; policyStays: string; keptWork: string; acceptsNamed: string }> = {
  'docs/cli/sf-ci.md': {
    runsOn: 'the `runs-on` values, a key of the matrix they read, and the `RUNS_ON_*` values of the generated workflow',
    byHand: 'For any other workflow it says to edit it by hand',
    policyStays: 'A policy that stays (it is not fixed on the machine) still places a kind that goes with the machine',
    keptWork: 'Work that did not run on the machine stays where the workflow runs it',
    acceptsNamed: 'the preview names the resources the constraints accept and the `--move` command'
  },
  'docs/fr/cli/sf-ci.md': {
    runsOn: "les valeurs de `runs-on`, une clé de la matrice qu'elles lisent, et les valeurs `RUNS_ON_*` du workflow généré",
    byHand: 'Pour tout autre workflow, elle dit de le modifier à la main',
    policyStays: "Une politique qui reste (elle n'est pas fixée sur la machine) place encore une sorte qui part avec la machine",
    keptWork: 'Un travail qui ne tournait pas sur la machine reste où le workflow le fait tourner',
    acceptsNamed: "l'aperçu nomme les ressources que les contraintes acceptent et la commande `--move`"
  }
}

const USAGE = 'sf ci machine remove <label> [--move <kind=resource>]... [--yes] [--dry-run] [--json]'

/** The section of a page that starts at a heading and ends at the next `##`. */
function sectionOf(page: string, heading: string): string {
  const from = page.indexOf(`\n${heading}\n`)
  if (from < 0) throw new Error(`no section ${heading}`)
  const next = page.indexOf('\n## ', from + heading.length)
  return page.slice(from, next < 0 ? undefined : next)
}

/** Every fenced `text` block of a section, in order. */
const textBlocks = (section: string): string[] => [...section.matchAll(/```text\n([\s\S]*?)\n```/g)].map((match) => match[1])

/** The `ci` block of the example: one trusted runner, lent to every kind of work by `sf ci policy set fixed build-box`, whose nightly suites need secrets. */
const BUILD_BOX = {
  label: 'build-box',
  platform: 'linux',
  arch: 'x64',
  trusted: true,
  via: 'runner',
  commitment: { maxCores: 2, maxMemoryGb: 4, lowPriority: true, windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }], timezone: 'Europe/Paris' }
}
const CI = {
  resources: { github: {}, local: {}, machines: [BUILD_BOX] },
  needs: { nightly: { secrets: true } },
  policy: { mode: 'fixed', resource: 'build-box' },
  placement: { agentTests: 'build-box', prReady: 'build-box', nightly: 'build-box', release: 'build-box' }
}

describe('sf ci machine remove in the documentation (#1421)', () => {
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

  /** What `sf ci machine remove build-box` prints on the standard output, for a clone that keeps the alias, a site and an analysis of the machine and a workflow that names it. */
  async function removeOutput(options: MachineRemoveOptions): Promise<string> {
    const sandbox = reportSandbox(CI)
    try {
      const manifest = JSON.parse(readFileSync(join(sandbox.root, '.saasfoundry.json'), 'utf8'))
      writeFileSync(join(sandbox.root, '.saasfoundry.json'), `${JSON.stringify({ ...manifest, structure: 'monorepo' }, null, 2)}\n`)
      mkdirSync(join(sandbox.root, '.github', 'workflows'), { recursive: true })
      writeFileSync(join(sandbox.root, '.github/workflows/test.yml'), 'jobs:\n  nightly:\n    runs-on: ["self-hosted", "build-box"]\n')
      const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: () => fakeMachine('linux-vps'), nonce: () => NONCE })
      if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error('the fixture did not analyse')
      const analysis = storedAnalysisOf(outcome, new Date('2026-12-01T10:00:00.000Z'))
      await updateMachineLocal((await machineStorePath(sandbox.root)) as string, 'build-box', () => ({ ssh: 'builder', sites: { blog: 'https://example.com/health' }, analysis }))
      const out: string[] = []
      await runMachineRemove(
        { root: sandbox.root, label: 'build-box', options },
        {
          interactive: false,
          confirm: async () => false,
          out: (text) => out.push(text),
          localPlatform: { platform: 'macos', arch: 'arm64' },
          readRepository: async () => ({ host: 'github.com', owner: 'example', repo: 'project' })
        }
      ).catch(() => undefined)
      return out.join('\n')
    } finally {
      sandbox.cleanup()
    }
  }

  describe.each(PAGES)('in $name', ({ file, heading, anchor, kinds, ciBlock, nowhere, notAsked, nothingRun, oneChange, clone, workflow, dryRunExit, stillUnplaced, generate, reads }) => {
    const page = read(file)
    const section = sectionOf(page, heading)

    it('has a section of its own, its usage line in the usage block and in the section, a row in the table of the verbs, and its examples', () => {
      const lines = page.split('\n')
      expect(lines.filter((line) => line === USAGE).length).toBe(2)
      expect(lines.some((line) => line.startsWith('| `machine remove`'))).toBe(true)
      expect(page).toContain('sf ci machine remove build-box --dry-run')
      expect(page).toContain('sf ci machine remove build-box --move nightly=local --yes')
      expect(flat(page)).toContain(anchor)
    })

    it('prints in its two examples what the command prints: the refusal that names the kind with nowhere to run, then the removal that places it', async () => {
      const blocks = textBlocks(section)
      expect(blocks).toHaveLength(2)
      expect(blocks[0]).toEqual(await removeOutput({ dryRun: true }))
      expect(blocks[1]).toEqual(await removeOutput({ move: ['nightly=local'], yes: true }))
    })

    it('says that a kind with nowhere to run is named first, and that --yes never places it (AC-1)', () => {
      const text = flat(section)
      expect(text).toContain(flat(nowhere))
      expect(text).toContain(flat(notAsked))
      expect(text).toContain('`--move <kind>=<resource>`')
      expect(text).toContain(kinds)
    })

    it('says that nothing is written without validation, and that a dry run never writes (AC-2)', () => {
      const text = flat(section)
      expect(text).toContain('`--yes`')
      expect(text).toContain('`--dry-run`')
      expect(text).toContain('`--json`')
      expect(text).toContain(flat(oneChange))
      expect(text).toContain(ciBlock)
    })

    it('says that it runs nothing on the machine or on GitHub, with the steps it leaves, and holds no token', () => {
      const text = flat(section)
      expect(text).toContain(flat(nothingRun))
      expect(text).toContain('./config.sh remove')
      expect(text).toContain('Force remove this runner')
      expect(text).toContain('`sf ci generate`')
    })

    it('says what the clone keeps goes with the machine, and a workflow that names the label is said', () => {
      const text = flat(section)
      expect(text).toContain(flat(clone))
      expect(text).toContain(flat(workflow))
    })

    it('says that every workflow file is read, and that sf ci generate writes at once while its dry run shows first (L3, L5)', () => {
      const text = flat(section)
      expect(text).toContain(flat(reads))
      expect(text).toContain(flat(generate))
      // Nothing of the section says that `sf ci generate` shows what changes before it writes: it does not.
      expect(text).not.toMatch(/it shows what changes before it writes|il montre ce qui change avant d'écrire/)
    })

    it('says where the label is looked for, and that a workflow that sf ci generate does not write is edited by hand (third review, L3, L4)', () => {
      const text = flat(section)
      expect(text).toContain(flat(THIRD_REVIEW[file].runsOn))
      expect(text).toContain(flat(THIRD_REVIEW[file].byHand))
      expect(text).toContain('`generated`')
    })

    it('says that a policy that stays places a kind that goes with the machine, that work that was not on it stays where the workflow runs it, and what a kind with nowhere to run is told (third review, M1, M2, L1)', () => {
      const text = flat(section)
      expect(text).toContain(flat(THIRD_REVIEW[file].policyStays))
      expect(text).toContain(flat(THIRD_REVIEW[file].keptWork))
      expect(text).toContain(flat(THIRD_REVIEW[file].acceptsNamed))
      expect(text).toContain('`sf ci policy set fixed <resource>`')
    })

    it('says that a kind that had nowhere to run before is named and does not stop the removal, and what the JSON carries for it', () => {
      const text = flat(section)
      expect(text).toContain(flat(stillUnplaced))
      for (const key of ['stillUnplaced', 'policyDropped', 'overflow', 'writes', 'workflowsUnread', 'workflowsIncomplete']) expect(text).toContain(`\`${key}\``)
    })

    it('names the stable reasons of a refusal', () => {
      const text = flat(section)
      for (const reason of ['no-machine', 'unplaced', 'no-resource', 'move-refused', 'generation', 'unvalidated']) expect(text).toContain(`\`${reason}\``)
      expect(text).toContain('`removalVersion`')
    })

    it('says in the exit codes that a dry run exits 2 when the removal leaves a kind with nowhere to run', () => {
      expect(flat(page)).toContain(flat(dryRunExit))
    })

    it('holds no address, no user, no path of this computer, no token and no host name but the documentation ones', () => {
      expect(section).not.toMatch(/\/Users\/|\/home\/[a-z]|C:\\/)
      expect(section).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+/)
      for (const address of section.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []) expect(address).toMatch(/^192\.0\.2\./)
      for (const url of section.match(/https?:\/\/[^\s)`"']+/g) ?? []) expect(url).toMatch(/^https:\/\/(example\.com(\/|$)|docs\.github\.com\/en\/actions\/)/)
      expect(section).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/)
      expect(section).not.toMatch(/ghp_|ghs_|AAAA[A-Z0-9]{10}/)
    })

    it('names the new verb in the two rows of the exit codes, and in the section that lends a machine', () => {
      const rows = page.split('\n').filter((line) => line.startsWith('| `2`  |') || line.startsWith('| `1`  |'))
      expect(rows).toHaveLength(2)
      for (const row of rows) expect(row).toContain('machine remove')
      expect(flat(page)).toContain(anchor)
    })
  })

  it('tells the same facts in both languages: the same options, the same commands, the same examples', () => {
    const [english, french] = PAGES.map(({ file, heading }) => sectionOf(read(file), heading))
    const options = (text: string) => [...new Set(text.match(/--[a-z][a-z-]*/g) ?? [])].sort()
    expect(options(french)).toEqual(options(english))
    const bashBlocks = (text: string) => [...text.matchAll(/```bash\n([\s\S]*?)\n```/g)].map((match) => match[1])
    expect(bashBlocks(french)).toEqual(bashBlocks(english))
    expect(textBlocks(french)).toEqual(textBlocks(english))
  })

  it('says in the commit section where the machine could be used, in both languages, with the command that would use it', () => {
    for (const file of ['docs/cli/sf-ci.md', 'docs/fr/cli/sf-ci.md']) {
      const text = flat(read(file))
      expect(text).toContain('`sf ci policy set fixed <label>`')
      expect(text).toContain('`change.candidates`')
      expect(text).toContain('`change.policyCommand`')
    }
  })

  describe.each([
    { name: 'the guard page', file: 'docs/cli/sf-agents.md' },
    { name: 'the French guard page', file: 'docs/fr/cli/sf-agents.md' }
  ])('in $name', ({ file }) => {
    it('names the rule, the dry run that stays allowed, and the ask permission', () => {
      const page = read(file)
      expect(page).toContain('`ci-machine-remove`')
      expect(page).toContain('sf ci machine remove <label> --dry-run')
      expect(page).toContain('`Bash(sf ci machine remove*)`')
    })
  })

  it('keeps the two copies of the exit codes identical, and says what the command exits with', () => {
    const dogfood = read('.claude/docs/exit-codes.md')
    expect(read('scaffolds/docs/exit-codes.md')).toBe(dogfood)
    const text = flat(dogfood)
    expect(text).toContain('`sf ci machine remove` (#1421)')
    expect(text).toContain('It exits `2` when it says no on purpose')
    expect(text).toContain('a kind of work that the removal itself would leave with nowhere to run')
    expect(text).toContain('a kind that had nowhere to run before and still has none is named and does not stop it')
    expect(text).toContain('a project that `sf ci generate` would refuse once the machine is gone, or whose generated workflow would move work that did not run on the machine')
    expect(text).toContain('`--yes` and `--dry-run` do not change it')
    expect(text).toContain('a `ci` block that changed since the preview')
    expect(text).toContain('It runs nothing on the machine and on GitHub, and holds no token')
  })

  // the flow is what the CLI prints (`sf ci guide`, #1425): the tool skill points to it and holds no copy
  it('is in the guide an agent follows, which never removes for the developer and names the kinds with nowhere to run first', () => {
    const flow = flat(guideLines().join('\n'))
    expect(read('scaffolds/skills-templates/tool-saasfoundry/flows/machine.md')).toContain('sf ci guide')
    expect(flow).toContain('sf ci machine remove <label> --dry-run')
    expect(flow).toContain('nowhere to run is named first')
    expect(flow).toContain('`--yes` never places it')
    expect(flow).toContain('`--move <kind>=<resource>`')
    expect(flow).toMatch(/a real set-needs, policy set, generate, machine analyze, commit, join, verify or remove/)
    // L4: the preview is shown to the developer, `--yes` follows their validation, and the CLI logs in only to run the commands it prints.
    expect(flow).toContain('Here is where each kind goes without it')
    expect(flow).toContain('run only on their yes: a consent, a `--yes` and a write are theirs, never yours')
    expect(flow).toContain('only the CLI logs in, to run the commands it prints')
    // L5: `sf ci generate` writes at once, so the flow says to look with `--dry-run` first.
    expect(flow).toContain('`sf ci generate` (`--dry-run` first: it writes at once)')
  })
})
