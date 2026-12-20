import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { CI_MACHINE_VIAS, CI_MACHINE_VIA_DEFAULT } from '../../../ci/resources'

// #1417 (FR-CIP-003) — the pull-request-ready gate follows the placement, and the pages that tell it say what the script does: the words a
// refusal prints, the modes, the draft run that does not count, the `via` of a machine. The page and the script cannot disagree without this
// failing, in English and in French.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
const flat = (file: string) => read(file).replace(/\s+/g, ' ')
const script = () => read('scaffolds/skills-templates/tools/github-projects/github-projects-cli.sh')

describe.each([
  {
    name: 'the GitHub integration page',
    file: 'docs/workflow/github-integration.md',
    heading: '### The pull-request-ready gate',
    forge: '#### The required checks on GitHub',
    local: '#### The local statuses'
  },
  {
    name: 'the French GitHub integration page',
    file: 'docs/fr/workflow/github-integration.md',
    heading: '### La porte de la pull request prête',
    forge: '#### Les vérifications obligatoires sur GitHub',
    local: '#### Les statuts locaux'
  }
])('the pull-request-ready gate in $name', ({ file, heading, forge, local }) => {
  const page = read(file)

  it('has the gate as a section, with the forge mode and the local statuses under it, in that order', () => {
    expect(page).toContain(`\n${heading}\n`)
    for (const sub of [forge, local]) expect(page).toContain(`\n${sub}\n`)
    expect(page.indexOf(forge)).toBeGreaterThan(page.indexOf(heading))
    expect(page.indexOf(local)).toBeGreaterThan(page.indexOf(heading))
  })

  it('keeps the name of the command, and names the key and the command that shows it', () => {
    expect(page).toContain('`local-ci-gate`')
    expect(page).toContain('`ci.placement.prReady`')
    expect(page).toContain('`sf ci placement`')
  })

  it('says what each placement reads, in a table of the three placements, for a machine by how it is driven', () => {
    expect(page).toContain('`github`')
    expect(page).toContain('`via: runner`')
    expect(page).toContain('`executor`')
    expect(page).toContain('`ran on <label>`')
  })

  it('says the gate falls back to this computer with a warning, and that --skip-local-ci skips the placed gate', () => {
    const text = flat(file)
    expect(text).toMatch(/falls back to this computer|se replie sur cet ordinateur/)
    expect(text).toContain('--skip-local-ci')
  })

  it('names the words a refusal and a success print in forge mode, and the script prints them', () => {
    const gate = script()
    for (const words of [
      'The pull-request-ready check is not green on',
      'Pull-request-ready check green on',
      'where each ran, as GitHub reports it:',
      'only a draft run, which defers the validation',
      'Required checks: '
    ]) {
      expect(page).toContain(words)
      expect(gate).toContain(words)
    }
    expect(page).toContain('Run: gh workflow run test.yml --ref feature/42-work   (the full validation of this exact commit), then retry.')
    expect(gate).toContain('gh workflow run ${file} --ref ${branch}   (the full validation of this exact commit)')
    expect(gate).toContain('requires no status check: GitHub would merge a pull request with no verdict.')
  })

  it('says a draft run does not count, an app-bound check is satisfied only by that app, and the most recent verdict decides', () => {
    const text = flat(file)
    expect(text).toContain('`pull_request`')
    expect(text).toContain('`pull_request_target`')
    expect(text).toContain('`workflow_dispatch`')
    expect(text).toContain('`integration_id`')
    expect(text).toContain('`success`')
  })

  it('names the words rule P prints for a status that ran where the placement does not allow, and the script prints them', () => {
    const gate = script()
    for (const words of ['which the placement does not allow', 'Rerun the job where the placement puts it, or ask the developer to declare that target in ci.overflow.']) {
      expect(page).toContain(words)
      expect(gate).toContain(words)
    }
    expect(page).toContain('Placed on: this computer, and ci.overflow declares no usable target (ci.placement.prReady; sf ci placement shows it).')
  })

  it('says the gate asks the reader of the placement, refuses while it reports a state issue, and the script prints the words of that refusal', () => {
    const text = flat(file)
    const gate = script()
    expect(text).toContain('`sf ci placement --json`')
    expect(text).toContain('`state`')
    for (const words of [
      'the placement recorded in .saasfoundry.json no longer holds against the constraints of the CI.',
      'Run sf ci placement to see where each kind stands: the gate does not guess where the check was meant to run.'
    ]) {
      expect(page).toContain(words)
      expect(gate).toContain(words)
    }
    expect(gate).toContain('ci placement --json')
  })

  it('says a pull request from a fork never reaches the gate, and the script refuses it with the words the page quotes', () => {
    expect(flat(file)).toContain('delivery PR must come from this repository')
    expect(script()).toContain('delivery PR must come from this repository')
  })

  it('says only the state issues about the check itself stop the gate, not the one about the pull requests of a fork, and the script reads the path the page names', () => {
    const text = flat(file)
    expect(text).toContain('`ci.placement.forkPullRequests`')
    expect(text).toContain('`ci.placement.prReady`')
    expect(script()).toContain('select(.kind == "state" and .path == "ci.placement.prReady")')
  })

  it('says the gate fails closed when the reader cannot be asked, and the script prints the words of that refusal', () => {
    const gate = script()
    expect(flat(file)).toContain('`ci.policy.resource`')
    for (const words of [
      'and the placement could not be read.',
      'The gate does not fall back to the local statuses here: any checkout can publish them, and the manifest does not say the check runs on this computer.',
      'Make the CLI readable: run npm ci (node_modules/.bin/saasfoundryai) or put saasfoundryai on the PATH, and check that sf ci placement --json answers in this checkout.',
      'Or place the check on this computer: sf ci policy set fixed local.'
    ]) {
      expect(page).toContain(words)
      expect(gate).toContain(words)
    }
  })

  it('says a run from before the pull request was ready does not count, a status of the account that runs the gate is refused, and a run of Actions is told by its workflow run', () => {
    const gate = script()
    const text = flat(file)
    expect(text).toContain('`ready_for_review`')
    expect(text).toContain('only a run from before the pull request was ready, which defers the validation')
    expect(gate).toContain('only a run from before the pull request was ready, which defers the validation')
    expect(gate).toContain('the account that runs the gate')
    expect(gate).not.toContain('15368')
  })

  it('no longer says that what a status states is not compared with ci.overflow', () => {
    expect(flat(file)).not.toMatch(/not compared|ne compare pas cela/)
  })
})

describe.each([
  ['the CLI page of sf ci', 'docs/cli/sf-ci.md', '/workflow/github-integration#the-pull-request-ready-gate'],
  ['the French CLI page of sf ci', 'docs/fr/cli/sf-ci.md', '/fr/workflow/github-integration#la-porte-de-la-pull-request-prete'],
  ['the CLI page of sf workflow', 'docs/cli/sf-workflow.md', '/workflow/github-integration#the-pull-request-ready-gate'],
  ['the French CLI page of sf workflow', 'docs/fr/cli/sf-workflow.md', '/fr/workflow/github-integration#la-porte-de-la-pull-request-prete']
])('the way to the gate in %s', (_name, file, link) => {
  it('links the section of the pull-request-ready gate', () => {
    expect(flat(file)).toContain(`](${link})`)
  })
})

describe.each([
  ['the CLI page of sf ci', 'docs/cli/sf-ci.md'],
  ['the French CLI page of sf ci', 'docs/fr/cli/sf-ci.md'],
  ['the manifest schema page the harness installs', '.claude/docs/manifest-schema.md'],
  ['the manifest schema page the scaffold ships', 'scaffolds/docs/manifest-schema.md']
])('the via of a machine in %s', (_name, file) => {
  it('gives both values and the default, and says no migration is needed', () => {
    const text = flat(file)
    for (const via of CI_MACHINE_VIAS) expect(text).toContain(`\`${via}\``)
    expect(CI_MACHINE_VIA_DEFAULT).toBe('executor')
    expect(text).toContain('`via`')
    expect(text).toMatch(/needs no migration|ships without a migration|aucune migration/)
  })
})

describe('the status pages', () => {
  it.each([
    ['docs/cli/sf-status.md', 'the required checks of the base branch on GitHub'],
    ['docs/fr/cli/sf-status.md', 'the required checks of the base branch on GitHub']
  ])('%s names the gate line of a check placed on GitHub, and the prReadyGate of --json', (file, words) => {
    const text = flat(file)
    expect(text).toContain(words)
    expect(text).toContain('`prReadyGate`')
    expect(text).toContain('`localCiGate`')
  })
})

describe('the manifest schema', () => {
  it('lists via among the keys of a machine, the two values, and the page the harness installs equals the scaffold one', () => {
    const schema = JSON.parse(read('schemas/saasfoundry-manifest.schema.json')) as {
      definitions?: Record<string, { properties?: Record<string, { enum?: string[] }> }>
      $defs?: Record<string, { properties?: Record<string, { enum?: string[] }> }>
    }
    const machine = (schema.definitions ?? schema.$defs)?.ciMachine
    expect(machine?.properties?.via?.enum).toEqual([...CI_MACHINE_VIAS])
    expect(read('.claude/docs/manifest-schema.md')).toBe(read('scaffolds/docs/manifest-schema.md'))
  })
})
