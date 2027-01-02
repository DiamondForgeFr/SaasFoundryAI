import { readFileSync, writeFileSync } from 'fs'
import path from 'path'

import {
  allowComments,
  allowUi,
  buildSandbox,
  CLASSIC,
  manifestOf,
  removeSandbox,
  runOnSite,
  type Run,
  type Sandbox,
  SCOPED,
  type Site,
  type SiteAnswer,
  type SiteEvent,
  type SiteIssue,
  siteOf,
  wordsOf
} from '../../helpers/jira-site-stub'
import { eachJqCall } from '../../helpers/jira-jq-sweep'

jest.setTimeout(300_000)

// FR-BRD-006 (#1580), slice A: the marker `ui`, the record of its validation and `ensure-label`. The site takes the label `ui`, the property and one comment,
// and fails the run on anything else (allowUi). `runOnSite` checks in every run that no private value came out and that no file was left.
let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildSandbox()
})
afterAll(() => removeSandbox(sandbox))

const ISSUE = '/rest/api/3/issue/PROJ-12'
const LABELS = `GET ${ISSUE}?fields=labels,project&failFast=true`
const HELD = `GET ${ISSUE}?fields=project&properties=sf.ui-validation&failFast=true`
const PUT = `PUT ${ISSUE}`
const RECORD = `PUT ${ISSUE}/properties/sf.ui-validation`
const COMMENT = `POST ${ISSUE}/comment`
const PROPERTY = 'sf.ui-validation'

const MOCKUP = { kind: 'mockup', mockup: 'docs/mockups/login.html', approvedBy: 'Ada Lovelace', date: '2026-12-01' }
const SUPPLIED = { kind: 'supplied', supplied: 'an exact target screenshot', date: '2026-12-02' }
const MOCKUP_ARGS = ['--mockup', MOCKUP.mockup, '--approved-by', MOCKUP.approvedBy, '--date', MOCKUP.date]

const siteWith = (change: Partial<SiteIssue> = {}): Site => {
  const site = siteOf('team-managed', 'solo')
  site.issues = { 'PROJ-12': { summary: 'Sample ticket', status: '10003', type: '10011', labels: ['complexity:low', 'ui'], properties: {}, ...change } }
  return allowComments(allowUi(site))
}
const jira = (site: Site, args: string[], env: Record<string, string> = CLASSIC): Promise<Run> => runOnSite(sandbox, site, manifestOf('solo'), args, env)
const record = (site: Site, args = MOCKUP_ARGS, env?: Record<string, string>): Promise<Run> => jira(site, ['record-ui-validation', 'PROJ-12', ...args], env)
const show = (site: Site): Promise<Run> => jira(site, ['get-ui-validation', 'PROJ-12'])
const { labelsOf, heldBy, commentsOf } = {
  labelsOf: (site: Site): string[] => site.issues['PROJ-12'].labels,
  heldBy: (site: Site): unknown => site.issues['PROJ-12'].properties[PROPERTY],
  commentsOf: (site: Site): string[] => (site.issues['PROJ-12'].comments ?? []).map(({ body }) => wordsOf(body))
}
/** What happens to one request instead of a good answer, once. */
const at = (site: Site, request: string, event: SiteEvent): Site => {
  let done = false
  site.before = (_call, _site, asked) => {
    if (done || asked !== request) return undefined
    done = true
    return event
  }
  return site
}
/** The answers that do not say whether the write was done. */
const UNCERTAIN: [string, SiteEvent['gives']][] = [
  ['the connection is cut', 'lost'],
  ['408', 408],
  ['409', 409],
  ['500', 500],
  ['a 503 that asks to be sent again', { status: 503, body: {}, headers: { 'retry-after': '1' } }],
  ['a redirect', 302]
]

describe('set-ui and clear-ui', () => {
  it('puts the label, and keeps the others', async () => {
    const site = siteWith({ labels: ['complexity:low', 'ui-kit'] })

    expect(await jira(site, ['set-ui', 'PROJ-12'])).toMatchObject({ code: 0, stdout: '✓ Ticket PROJ-12 marked ui\n', stderr: '', requests: [LABELS, PUT, LABELS] })
    expect(labelsOf(site)).toEqual(['complexity:low', 'ui-kit', 'ui'])
  })

  it.each(['ui', 'UI', 'Ui'])('writes nothing on a ticket that carries %s', async (label) => {
    const site = siteWith({ labels: [label] })

    expect(await jira(site, ['set-ui', 'PROJ-12'])).toMatchObject({ code: 0, stdout: '✓ Ticket PROJ-12 marked ui\n', requests: [LABELS] })
    expect(labelsOf(site)).toEqual([label])
  })

  it.each([[['ui']], [['UI']], [['Ui', 'complexity:low', 'UI', 'ui']]])('removes each spelling of %j in one write', async (labels) => {
    const site = siteWith({ labels: [...labels, 'no-ui'] })

    expect(await jira(site, ['clear-ui', 'PROJ-12'])).toMatchObject({ code: 0, stdout: '✓ Ticket PROJ-12 is no longer marked ui\n', stderr: '', requests: [LABELS, PUT, LABELS] })
    expect(labelsOf(site)).toEqual([...labels.filter((label) => label.toLowerCase() !== 'ui'), 'no-ui'])
  })

  it('says that a ticket carries no marker, and writes nothing', async () => {
    expect(await jira(siteWith({ labels: ['ui-kit'] }), ['clear-ui', 'PROJ-12'])).toMatchObject({ code: 0, stdout: '✓ Ticket PROJ-12 carries no ui marker\n', requests: [LABELS] })
  })

  it('keeps a label somebody adds between the read and the write', async () => {
    const site = siteWith({ labels: [] })
    site.before = (call, { issues }) => {
      if (call === 2) issues['PROJ-12'].labels.push('added')
    }

    expect((await jira(site, ['set-ui', 'PROJ-12'], SCOPED)).code).toBe(0)
    expect(labelsOf(site)).toEqual(['added', 'ui'])
  })

  const both: [string, string[], string[]][] = [
    ['set-ui', [], ['ui']],
    ['clear-ui', ['UI', 'ui'], []]
  ]
  it.each(both.flatMap(([command, from, to]) => UNCERTAIN.map(([name, gives]) => [command, name, from, to, gives] as const)))(
    '%s, %s: the ticket is read back, and that alone says it',
    async (command, _name, from, to, gives) => {
      for (const applied of [true, false]) {
        const site = at(siteWith({ labels: [...from] }), PUT, { applied, gives })

        const run = await jira(site, [command, 'PROJ-12'])

        expect([applied, run.code, run.requests, labelsOf(site)]).toEqual([applied, applied ? 0 : 1, [LABELS, PUT, LABELS], applied ? to : from])
        expect(run.stderr).toContain('Notice: Jira did not confirm it')
        if (applied) continue
        expect(run.stdout).toBe('')
        expect(run.stderr).toMatch(/Error: it is not known whether (PROJ-12 was marked ui|the ui marker of PROJ-12 was removed)\./)
        expect(run.stderr).toContain(`run: .claude/skills/sf-workflow/workflow-cli.sh ${command} PROJ-12`)
      }
    }
  )

  it.each<[string, SiteAnswer, string]>([
    ['400', 400, 'Jira refused the request'],
    ['401', 401, 'Ask the developer for a new token'],
    ['403', 403, 'Edit issues permission'],
    ['404', 404, 'Edit issues permission'],
    ['429', { status: 429, body: {}, headers: { 'retry-after': '1' } }, 'Wait a minute']
  ])('Jira refuses with %s: nothing was changed, and it is not sent again', async (_name, gives, said) => {
    for (const [command, labels, refused] of [
      ['set-ui', [], 'PROJ-12 was not marked ui.'],
      ['clear-ui', ['ui'], 'the ui marker of PROJ-12 was not removed.']
    ] as [string, string[], string][]) {
      const site = siteWith({ labels })
      site.answers = { [PUT]: gives }

      const run = await jira(site, [command, 'PROJ-12'])

      expect([run.code, run.stdout, run.requests]).toEqual([1, '', [LABELS, PUT]])
      expect(run.stderr).toContain(`Error: ${refused}\n`)
      expect(run.stderr).toContain(said)
    }
  })

  // An automation, or another run
  it('Jira takes the change and the ticket does not show it: a failure', async () => {
    const site = siteWith({ labels: [] })
    site.writes[PUT] = () => 204

    const run = await jira(site, ['set-ui', 'PROJ-12'])

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('the labels of PROJ-12 do not show it')
  })

  it.each([401, 403, 404, 500])('a ticket that cannot be read (%i) is not written', async (status) => {
    const site = siteWith({ labels: [] })
    site.answers = { [LABELS]: status }

    for (const command of ['set-ui', 'clear-ui']) {
      const run = await jira(site, [command, 'PROJ-12'])
      expect([run.code, run.stdout, run.requests.includes(PUT)]).toEqual([1, '', false])
    }
  })

  it('a signal during the write says that it may have been done', async () => {
    const run = await jira(at(siteWith({ labels: [] }), PUT, { applied: true, gives: 'SIGTERM' }), ['set-ui', 'PROJ-12'])

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('Error: it is not known whether PROJ-12 was marked ui.\nCause: interrupted\n')
  })

  it.each([[['set-ui']], [['set-ui', 'PROJ-12', 'PROJ-13']], [['clear-ui', '12']], [['clear-ui', 'OTHER-1']], [['get-ui-validation']], [['record-ui-validation']], [['record-ui-validation', '12']]])(
    'refuses %j before any call',
    async (args) => {
      const run = await jira(siteWith(), args)

      expect([run.code, run.stdout, run.requests]).toEqual([1, '', []])
      expect(run.stderr).toMatch(/usage:|not a ticket of project PROJ/)
    }
  )
})

describe('record-ui-validation', () => {
  it.each<[string, string[], object, string[]]>([
    ['a mockup', MOCKUP_ARGS, MOCKUP, ['Kind: mockup', `Mockup: ${MOCKUP.mockup}`, 'Approved by: Ada Lovelace', 'Approved on: 2026-12-01']],
    ['supplied visuals', ['--supplied', SUPPLIED.supplied, '--date', SUPPLIED.date], SUPPLIED, ['Kind: supplied by the developer', `Supplied: ${SUPPLIED.supplied}`, 'Recorded on: 2026-12-02']]
  ])('keeps %s in the property, reads it back, then says it in a comment', async (_name, args, held, said) => {
    const site = siteWith()

    expect(await record(site, args)).toMatchObject({ code: 0, stdout: '✓ UI mockup validation recorded on PROJ-12\n', stderr: '', requests: [LABELS, RECORD, HELD, COMMENT] })
    expect(heldBy(site)).toEqual(held)
    expect(commentsOf(site)).toHaveLength(1)
    for (const text of said) expect(commentsOf(site)[0]).toContain(text)
    expect(await show(site)).toMatchObject({ code: 0, stdout: `${JSON.stringify(held)}\n`, stderr: '', requests: [HELD] })
  })

  it('dates the record today, works with a scoped token, and the last record is the one that counts', async () => {
    const site = siteWith({ properties: { [PROPERTY]: SUPPLIED } })

    expect((await record(site, MOCKUP_ARGS.slice(0, 4), SCOPED)).code).toBe(0)
    expect(heldBy(site)).toEqual({ ...MOCKUP, date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) })
    expect(Math.abs(Date.now() - Date.parse((heldBy(site) as typeof MOCKUP).date))).toBeLessThan(2 * 86_400_000)
  })

  it('takes quotes, a command and an emoji as they are, and drops what hides', async () => {
    const site = siteWith()
    const supplied = ' "quoted" \\ $(touch hacked) `touch hacked` é😀 \u202eback\u200b '

    expect((await record(site, ['--supplied', supplied])).code).toBe(0)
    expect(heldBy(site)).toMatchObject({ supplied: '"quoted" \\ $(touch hacked) `touch hacked` é😀 back' })
  })

  it('gives no value to a command as an argument', async () => {
    await record(siteWith())

    const argv = readFileSync(path.join(sandbox.log, 'argv'), 'utf8')
    for (const value of [MOCKUP.mockup, MOCKUP.approvedBy]) expect(argv).not.toContain(value)
  })

  it('still records on a ticket with no marker, and says so', async () => {
    const site = siteWith({ labels: ['ui-kit'] })

    const run = await record(site)

    expect([run.code, heldBy(site)]).toEqual([0, MOCKUP])
    expect(run.stderr).toBe(
      'Notice: PROJ-12 carries no ui marker, so update-status does not read this record. If the ticket changes the interface: .claude/skills/sf-workflow/workflow-cli.sh set-ui PROJ-12\n'
    )
  })

  it('takes a label UI for the marker', async () => {
    expect((await record(siteWith({ labels: ['UI'] }))).stderr).toBe('')
  })

  it.each<[string, string[], string]>([
    ['neither a mockup nor supplied visuals', [], 'either --mockup'],
    ['an approver alone', ['--approved-by', 'Ada'], 'either --mockup'],
    ['both', [...MOCKUP_ARGS, '--supplied', 'x'], 'either --mockup'],
    ['a mockup with no approver', ['--mockup', 'm.html'], '--mockup needs --approved-by'],
    ['an approver for supplied visuals', ['--supplied', 'x', '--approved-by', 'Ada'], '--approved-by belongs to --mockup'],
    ['an option with no value', ['--mockup'], '--mockup requires a value'],
    ['an option that takes the next one', ['--mockup', '--approved-by', 'Ada'], '--mockup requires a value'],
    ['an unknown option', ['--supplied', 'x', '--frobnicate'], 'takes --mockup, --approved-by, --supplied and --date only'],
    ['a value on two lines', ['--supplied', 'one\ntwo'], 'fits on one line'],
    ['a value with a carriage return', ['--supplied', 'one\rtwo'], 'fits on one line'],
    ['a month that does not exist', ['--supplied', 'x', '--date', '2026-13-01'], '--date must be a calendar date'],
    ['a date written another way', ['--supplied', 'x', '--date', '01/12/2026'], '--date must be a calendar date'],
    ['a date and more', ['--supplied', 'x', '--date', '2026-12-01 or so'], '--date must be a calendar date'],
    // The guard would find no record in it
    ['a value of spaces', ['--supplied', '   '], 'shows nothing'],
    ['a value nobody sees', ['--mockup', 'm.html', '--approved-by', '\u200b\u00ad'], 'shows nothing'],
    ['a text that lost a character', ['--supplied', 'caf\ufffd'], 'not a text in UTF-8']
  ])('refuses %s before any call', async (_name, args, message) => {
    const site = siteWith()

    const run = await record(site, args)

    expect([run.code, run.stdout, run.requests]).toEqual([1, '', []])
    expect(run.stderr).toContain(message)
    expect(run.stderr).toContain('Nothing was recorded.')
  })

  it('refuses a record too long for Jira before any call', async () => {
    const run = await record(siteWith(), ['--supplied', 'x'.repeat(33_000)])

    expect([run.code, run.stdout, run.requests]).toEqual([2, '', []])
    expect(run.stderr).toContain('Nothing was sent.')
  })

  it('keeps whole the longest record its comment can say', async () => {
    const site = siteWith()
    const supplied = 'x '.repeat(16_000).trim()

    expect((await record(site, ['--supplied', supplied])).code).toBe(0)
    expect(heldBy(site)).toMatchObject({ supplied })
    expect(commentsOf(site)[0]).toContain(supplied)
  })

  it.each(['service_desk', 'something_new'])('records nothing in a project of the kind %s, where customers could read the comment', async (projectType) => {
    const site = { ...siteWith(), projectType }

    const run = await record(site)

    expect([run.code, run.stdout, run.requests, heldBy(site)]).toEqual([2, '', [LABELS], undefined])
    expect(run.stderr).toContain('customers might read a comment')
    expect(run.stderr).toContain('Nothing was recorded.')
  })

  it.each([401, 403, 404, 500])('a ticket that cannot be read (%i) gets no record', async (status) => {
    const site = siteWith()
    site.answers = { [LABELS]: status }

    const run = await record(site)

    expect([run.code, run.stdout, run.requests.includes(RECORD)]).toEqual([1, '', false])
  })

  it.each(UNCERTAIN)('the property, %s: it is read back, and no comment is sent for a record that is not there', async (_name, gives) => {
    for (const applied of [true, false]) {
      const site = at(siteWith({ properties: { [PROPERTY]: SUPPLIED } }), RECORD, { applied, gives })

      const run = await record(site)

      expect([applied, run.code, run.requests]).toEqual([applied, applied ? 0 : 1, [LABELS, RECORD, HELD, ...(applied ? [COMMENT] : [])]])
      expect(heldBy(site)).toEqual(applied ? MOCKUP : SUPPLIED)
      if (applied) continue
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('Error: it is not known whether the validation was recorded on PROJ-12.')
      expect(run.stderr).toContain('No comment was sent, and running the command again is safe.')
    }
  })

  it.each([400, 401, 403, 404, 429])('Jira refuses the property with %i: nothing was recorded, and no comment is sent', async (status) => {
    const site = siteWith()
    site.answers = { [RECORD]: status }

    const run = await record(site)

    expect([run.code, run.stdout, run.requests, heldBy(site)]).toEqual([1, '', [LABELS, RECORD], undefined])
    expect(run.stderr).toContain('Error: the validation was not recorded on PROJ-12.')
  })

  it('a record that cannot be read back is not said to be there', async () => {
    const run = await record(at(siteWith(), HELD, { gives: 401 }))

    expect([run.code, run.stdout, run.requests]).toEqual([1, '', [LABELS, RECORD, HELD]])
    expect(run.stderr).toContain('it is not known whether the validation was recorded')
  })

  it('a record somebody replaced meanwhile is a failure', async () => {
    const site = siteWith()
    site.before = (call, { issues }) => {
      if (call === 3) issues['PROJ-12'].properties[PROPERTY] = SUPPLIED
    }

    const run = await record(site)

    expect([run.code, run.stdout, commentsOf(site)]).toEqual([1, '', []])
    expect(run.stderr).toContain('PROJ-12 does not hold it')
  })

  it.each<[string, SiteEvent['gives']]>([...UNCERTAIN, ['403', 403], ['a 201 with no id', { status: 201, body: {} }]])(
    'the comment, %s: the record stands, and a notice gives the text',
    async (_name, gives) => {
      const site = at(siteWith(), COMMENT, { gives })

      const run = await record(site)

      expect([run.code, run.stdout, heldBy(site)]).toEqual([0, '✓ UI mockup validation recorded on PROJ-12\n', MOCKUP])
      expect(run.requests.filter((request) => request === COMMENT)).toHaveLength(1)
      expect(run.stderr).toContain('Notice: the validation is recorded, and Jira did not confirm the comment that shows it.')
      expect(run.stderr).toContain('- Approved by: Ada Lovelace\n')
    }
  )

  it.each([
    [RECORD, 'it is not known whether the validation was recorded on PROJ-12.'],
    [COMMENT, 'the validation is recorded on PROJ-12, and its comment may be missing.']
  ])('a signal during %s says what is there', async (request, outcome) => {
    const run = await record(at(siteWith(), request, { applied: true, gives: 'SIGTERM' }))

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain(`Error: ${outcome}\nCause: interrupted\n`)
  })
})

describe('get-ui-validation: a failure is never "no record", and no record is never one', () => {
  it('prints nothing, and succeeds, when there is none', async () => {
    expect(await show(siteWith())).toMatchObject({ code: 0, stdout: '', stderr: '', requests: [HELD] })
  })

  // Anybody who may edit the ticket can write there
  it.each<[string, unknown]>([
    ['a text', 'approved'],
    ['true', true],
    ['a list', [MOCKUP]],
    ['an empty object', {}],
    ['a kind it does not know', { ...MOCKUP, kind: 'verbal' }],
    ['no kind', { mockup: 'm.html', approvedBy: 'Ada', date: '2026-12-01' }],
    ['a mockup with no approver', { ...MOCKUP, approvedBy: undefined }],
    ['a mockup with no link', { ...MOCKUP, mockup: undefined }],
    ['no date', { ...MOCKUP, date: undefined }],
    ['a date that is none', { ...MOCKUP, date: 'yesterday' }],
    ['a date with a line after it', { ...MOCKUP, date: '2026-12-01\n' }],
    ['an approver of spaces', { ...MOCKUP, approvedBy: ' \n ' }],
    ['an approver nobody sees', { ...MOCKUP, approvedBy: '\u200b\u2060' }],
    ['an approver that is an object', { ...MOCKUP, approvedBy: { name: 'Ada' } }],
    ['supplied visuals with nothing named', { ...SUPPLIED, supplied: '' }],
    ['the fields of the other kind', { ...MOCKUP, kind: 'supplied' }]
  ])('%s is no record: nothing on stdout, and a notice', async (_name, value) => {
    const run = await show(siteWith({ properties: { [PROPERTY]: value } }))

    expect([run.code, run.stdout]).toEqual([0, ''])
    expect(run.stderr).toMatch(/^Notice: the property sf\.ui-validation of PROJ-12 is not a whole record, so it counts for none\. .*record-ui-validation PROJ-12\n$/)
  })

  it('prints a record on one line, cleaned, with its own keys only', async () => {
    const run = await show(siteWith({ properties: { [PROPERTY]: { ...MOCKUP, approvedBy: 'Ada\n\u001b[31m\u202eLovelace', more: 'x' } } }))

    expect([run.code, run.stdout]).toEqual([0, `${JSON.stringify({ ...MOCKUP, approvedBy: 'Ada[31mLovelace' })}\n`])
  })

  it.each<[string, SiteAnswer | 'lost']>([
    ['401', 401],
    ['403', 403],
    ['404', 404],
    ['500', 500],
    ['503', 503],
    ['a cut connection', 'lost'],
    ['a page of a proxy', { raw: '<html></html>' }],
    ['an empty body', { raw: '' }],
    ['an answer of another shape', { body: {} }]
  ])('exits 1 with nothing on stdout on %s', async (_name, gives) => {
    const site = siteWith({ properties: { [PROPERTY]: MOCKUP } })
    site.before = () => ({ gives })

    const run = await show(site)

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('Error: ')
  })
})

// Whatever breaks, and wherever
describe.each([
  ['nothing', '0'],
  ['a failure', '5']
])('jq gives %s at any of its calls', (_name, code) => {
  const sweep = (calls: number, args: string[], check: (run: Run, site: Site) => void, change: Partial<SiteIssue> = {}): void =>
    eachJqCall({
      calls,
      count: async () => (await jira(siteWith(change), args)).jqCalls,
      check: async (call) => {
        const site = siteWith(change)
        check(await jira(site, args, { ...CLASSIC, BROKEN_JQ_CALL: String(call), BROKEN_JQ_EXIT: code }), site)
      }
    })

  describe('get-ui-validation prints the record, or fails', () =>
    sweep(4, ['get-ui-validation', 'PROJ-12'], (run) => expect(run.stdout).toBe(run.code === 0 ? `${JSON.stringify(MOCKUP)}\n` : ''), { properties: { [PROPERTY]: MOCKUP } }))

  describe('record-ui-validation says it is recorded only when it is, and comments on nothing else', () =>
    sweep(12, ['record-ui-validation', 'PROJ-12', ...MOCKUP_ARGS], (run, site) => {
      if (run.code === 0) expect(heldBy(site)).toEqual(MOCKUP)
      else expect([run.stdout, commentsOf(site)]).toEqual(['', []])
    }))

  describe('clear-ui says the marker is gone only when it is', () =>
    sweep(7, ['clear-ui', 'PROJ-12'], (run, site) => {
      if (run.code === 0) expect(labelsOf(site)).toEqual(['complexity:low'])
      else expect(run.stdout).toBe('')
    }))
})

describe('ensure-label', () => {
  // Without a manifest, credentials or a call: Jira makes a label when a ticket first takes it
  it.each([[['stream:sky']], [['équipe']], [['x'.repeat(255)]], [['stream:sky', '--description', 'Tickets of the sky stream']]])('%j is there already', async (args) => {
    const run = await runOnSite(sandbox, siteWith(), '', ['ensure-label', ...args], {})

    expect(run).toMatchObject({ code: 0, stdout: 'already\n', stderr: '', requests: [] })
  })

  it.each([
    ['a space', 'Sky lode', 'no label with a space'],
    ['a tab', 'a\tb', 'no label with a space'],
    ['a line end', 'a\n', 'no label with a space'],
    ['256 characters', 'x'.repeat(256), 'more than 255 characters']
  ])('exits 2 for a label Jira cannot hold: %s', async (_name, label, message) => {
    const run = await jira(siteWith(), ['ensure-label', label])

    expect([run.code, run.stdout, run.requests]).toEqual([2, '', []])
    expect(run.stderr).toContain(message)
  })

  it.each([[[]], [['']], [['--description', 'x']], [['a', 'b']], [['a', '--description']]])('exits 1 with the usage for %j', async (args) => {
    const run = await jira(siteWith(), ['ensure-label', ...args])

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('usage:')
  })
})

// 5, 6 and 7: the proxy, the site or its port was not reached. The others broke on the way
it.each([7, 28, 56])('curl ends with %i on the write: it was not sent only when no connection was made', async (code) => {
  const curl = path.join(sandbox.bin, 'curl')
  const kept = readFileSync(curl, 'utf8')
  // The write is the second call, and every later one works again
  writeFileSync(curl, kept.replace('\n', `\necho x >> "${sandbox.log}/curls"; [ "$(grep -c x "${sandbox.log}/curls")" != 2 ] || { cat >/dev/null; exit ${code}; }\n`))
  try {
    const run = await record(siteWith())

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain(code === 7 ? 'Error: the validation was not recorded on PROJ-12.' : 'Error: it is not known whether the validation was recorded on PROJ-12.')
    expect(run.requests).toEqual(code === 7 ? [LABELS] : [LABELS, HELD])
  } finally {
    writeFileSync(curl, kept)
  }
})
