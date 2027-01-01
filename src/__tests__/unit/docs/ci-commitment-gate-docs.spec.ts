import { readFileSync } from 'node:fs'
import path from 'node:path'
import { load } from 'js-yaml'

import { readValidationWorkflowTemplate, renderValidationWorkflow } from '../../../builders/impact-validation'
import { NIGHTLY_SCHEDULE, NOT_REQUIRED_CHECKS, REQUIRED_CHECK, type CiWorkflowPlan } from '../../../ci/workflow-plan'

// #1423 (FR-CIP-008, slice S5) — the commitment of a lent machine is documented where a person looks for it, in English and in French: the page of `sf ci`,
// the guide of the impact-aware validation and the page of the GitHub integration. The names the pages give (the job, the check, the codes, the permission,
// the schedule) are the ones of the workflow and of the code, and the limits are stated, not left for the reader to find.

const root = path.resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(path.resolve(root, file), 'utf8')
const flat = (file: string) => read(file).replace(/\s+/g, ' ')

const COMMITTED: CiWorkflowPlan = {
  places: {
    prReady: {
      type: 'runner',
      label: 'build-box',
      commitment: { windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }], timezone: 'Europe/Paris', maxLoadPerCore: 0.7, maxDiskGb: 40 }
    },
    nightly: { type: 'runner', label: 'build-box' },
    release: { type: 'github' }
  },
  localStatuses: []
}

const GITHUB_PAGES = [
  'https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/troubleshooting-required-status-checks',
  'https://docs.github.com/en/rest/checks/runs',
  'https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax',
  'https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs'
]

describe.each([
  {
    name: 'the CLI page of sf ci',
    file: 'docs/cli/sf-ci.md',
    heading: '### The commitment of a lent machine',
    anchor: '/cli/sf-ci#the-commitment-of-a-lent-machine',
    guide: 'docs/guide/impact-aware-validation.md',
    github: 'docs/workflow/github-integration.md',
    words: {
      blocked: 'the pull request stays blocked',
      neverPass: 'never reads as a pass',
      rerun: 'Re-run failed jobs',
      pullRequestCode: '**pull-request code**',
      escape: 'a container escapes the cgroup of the runner',
      half: '**half** of the caps',
      cron: 'Monday 03:00 UTC',
      noZone: 'checks nothing',
      requiredWarning: 'A heavy job that is itself a required check',
      realFailure: 'A real failure of the tests stays a failure',
      again: 'The window is read again when each heavy job starts',
      windowOnly: 'A heavy job reads **only the window**',
      zone: "A time zone that the machine's Node.js does not know is a failure and not a refusal",
      readOnce: 'The load and the disk are read once, by the commitment job when the run starts',
      update: '`sf update` renders the same workflow from the placement',
      notFork: 'A pull request from a fork is not that case',
      forkToken: 'the token of a pull request from a fork is read-only',
      noDetailsUrl: 'sends no `details_url`',
      checkPage: '<server>/<owner>/<repo>/runs/<check id>',
      toolReads: '`external_id`, which is what a tool reads',
      summaryLinks: 'the summary links to the page of the run',
      staleLink: 'its link opens the page of the run'
    }
  },
  {
    name: 'the French CLI page of sf ci',
    file: 'docs/fr/cli/sf-ci.md',
    heading: "### L'engagement d'une machine prêtée",
    anchor: '/fr/cli/sf-ci#l-engagement-d-une-machine-pretee',
    guide: 'docs/fr/guide/impact-aware-validation.md',
    github: 'docs/fr/workflow/github-integration.md',
    words: {
      blocked: 'la PR reste bloquée',
      neverPass: 'ne se lit jamais comme un succès',
      rerun: 'Re-run failed jobs',
      pullRequestCode: '**code de PR**',
      escape: 'un conteneur échappe au cgroup du runner',
      half: '**moitié** des plafonds',
      cron: 'lundi 03:00 UTC',
      noZone: 'elle ne vérifie rien',
      requiredWarning: 'Un job lourd qui est lui-même une vérification exigée',
      realFailure: 'Un vrai échec des tests reste un échec',
      again: 'La fenêtre est relue au démarrage de chaque job lourd',
      windowOnly: 'Un job lourd ne relit que **la fenêtre**',
      zone: 'Un fuseau horaire que le Node.js de la machine ne connaît pas est un échec et non un refus',
      readOnce: "La charge et le disque sont lus une fois, par le job d'engagement au démarrage du run",
      update: '`sf update` rend le même workflow à partir du placement',
      notFork: "Une PR depuis un fork n'est pas ce cas",
      forkToken: "le jeton d'une PR depuis un fork est en lecture seule",
      noDetailsUrl: "n'envoie pas de `details_url`",
      checkPage: '<serveur>/<propriétaire>/<dépôt>/runs/<id de la vérification>',
      toolReads: '`external_id`, ce que lit un outil',
      summaryLinks: 'le résumé renvoie vers la page du run',
      staleLink: 'son lien ouvre la page du run'
    }
  }
])('$name', ({ file, heading, anchor, guide, github, words }) => {
  const page = read(file)
  const text = flat(file)
  // the section itself: from its heading to the next heading of the page
  const from = page.indexOf(`\n${heading}\n`)
  const next = page.slice(from + heading.length + 2).search(/\n#{2,3} /)
  const section = page
    .slice(from, next === -1 ? undefined : from + heading.length + 2 + next)
    .replace(/\s+/g, ' ')
    .trim()

  it('has a section for the commitment of a lent machine, which the other pages link to', () => {
    expect(page).toContain(`\n${heading}\n`)
    expect(flat(guide)).toContain(`](${anchor})`)
    expect(flat(github)).toContain(`](${anchor})`)
    expect(text).toContain(`](#${anchor.split('#')[1]})`)
  })

  it('names the jobs, the check and the three codes as the rendered workflow and the code have them', async () => {
    const template = await readValidationWorkflowTemplate()
    const jobs = (
      load(renderValidationWorkflow(template, { profile: 'monorepo', mainBranch: 'main', plan: COMMITTED })) as { jobs: Record<string, { name: string; permissions?: Record<string, string> }> }
    ).jobs
    expect(section).toContain(`\`${jobs.commitment.name}\``)
    expect(section).toContain(`\`${jobs.validate.name}\``)
    expect(section).toContain(`\`${jobs.lifecycle.name}\``)
    expect(section).toContain(`\`${jobs.validation_result.name}\``)
    expect(section).toContain(`\`${jobs.required_gate.name}\``)
    expect(jobs.required_gate.name).toBe(REQUIRED_CHECK)
    expect(NOT_REQUIRED_CHECKS).toContain('CI / Commitment')
    expect(section).toContain('`CI / Commitment`')
    for (const code of ['COMMITMENT_WINDOW', 'COMMITMENT_LOAD', 'COMMITMENT_DISK']) {
      expect(section).toContain(`\`${code}\``)
      expect(template).toContain(`'${code}'`)
    }
    expect(section).toContain('`checks: write`')
    expect(jobs.validation_result.permissions).toEqual({ checks: 'write' })
    expect(jobs.commitment.permissions).toEqual({})
    expect(section).toContain('`action_required`')
  })

  it('gives the fields of the check, so that whoever reads the checks of a pull request can tell what they hold', () => {
    for (const field of ['`name`', '`head_sha`', '`status: completed`', '`conclusion: action_required`', '`external_id`', '`output.title`', '`output.summary`']) expect(section).toContain(field)
    expect(section).toContain('/actions/runs/')
  })

  // GitHub replaces the details_url of a check run made with the token of a run by the page of the check itself, so the run is told by external_id and by the summary
  it('says the check carries no details_url, why, and where the run is: external_id and a link in the summary', async () => {
    const template = await readValidationWorkflowTemplate()
    expect(template).not.toMatch(/details_url\s*:/)
    expect(template).toContain('external_id: String(context.runId)')
    expect(section).toContain(words.noDetailsUrl)
    expect(section).toContain(words.checkPage)
    expect(section).toContain(words.toolReads)
    expect(section).toContain(words.summaryLinks)
    expect(section).not.toContain(words.staleLink)
    expect(section).not.toContain("the URL of the integrator's site")
  })

  it('says a refusal blocks the pull request and never reads as a pass, a skip or a green gate, and that a real failure stays one', () => {
    expect(section).toContain(words.blocked)
    expect(section).toContain(words.neverPass)
    expect(section).toContain(words.realFailure)
    expect(section).toContain('`success`, `skipped`, and `neutral`')
    expect(section).toContain(words.rerun)
    expect(section).toContain('gh run rerun <')
  })

  it('cites the GitHub pages it rests on, and each of them is a page the template cites too', async () => {
    const template = await readValidationWorkflowTemplate()
    for (const url of GITHUB_PAGES) {
      expect(section).toContain(url)
      expect(template).toContain(url)
    }
  })

  it('says what sf ci generate warns about and what it never changes: the required checks, the nightly schedule and the containers', () => {
    expect(section).toContain(words.requiredWarning)
    expect(section).toContain('`CI / Required gate`')
    expect(section).toContain(words.half)
    expect(section).toContain(words.cron)
    expect(NIGHTLY_SCHEDULE.cron).toBe('0 3 * * 1')
    expect(section).toContain('`0 3 * * 1`')
    expect(section).toContain(words.noZone)
    expect(section).toContain('`--cpus`')
    expect(section).toContain('`--memory`')
    expect(section).toContain('`docker compose`')
  })

  it('states the limits: the workflow file is pull-request code, a container escapes the runner, the window decides a start and not a duration', () => {
    expect(section).toContain(words.pullRequestCode)
    expect(section).toContain(words.escape)
    expect(section).toContain('06:59')
    expect(section).toContain('.github/workflows/')
  })

  it('says that a heavy job reads the window again when it starts, and only the window, and what a re-run does not read again', () => {
    expect(section).toContain(words.again)
    expect(section).toContain(words.windowOnly)
    expect(section).toContain(words.readOnce)
    expect(section).toContain('06:59')
  })

  it('says what a time zone that the machine does not know is: a failure, with the command that records another', () => {
    expect(section).toContain(words.zone)
    expect(section).toContain('--timezone <')
  })

  it('says that sf update does not give the warning about the required checks, which sf ci generate does', () => {
    expect(section).toContain(words.update)
    expect(section).toContain('`sf ci generate`')
  })

  it('does not say that the token of a pull request from a fork cannot write the check: a fork never runs on the lent machine', () => {
    expect(section).not.toContain(words.forkToken)
    expect(section).toContain(words.notFork)
  })

  it('no longer says that nothing keeps a job within the commitment, and says what the caps and the priority still lack', () => {
    expect(text).not.toContain('nothing keeps a job within them yet')
    expect(text).not.toContain('rien ne tient encore un job')
  })
})

describe('the guides that point to it', () => {
  it.each(['docs/guide/impact-aware-validation.md', 'docs/fr/guide/impact-aware-validation.md', 'docs/workflow/github-integration.md', 'docs/fr/workflow/github-integration.md'])(
    '%s names the check of the refusal and the gate that stays the only required one',
    (file) => {
      const text = flat(file)
      expect(text).toContain('`CI / Commitment`')
      expect(text).toContain('`action_required`')
      expect(text).toContain('`CI / Required gate`')
    }
  )
})
