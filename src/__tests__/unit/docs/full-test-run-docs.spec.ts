import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// #1471 — the guard hook refuses a delegated agent's full test run outside `sf ci queue run --`, and says so in English and in French: the
// guard reference (what is refused, who, how a line is read, the limits, what the hook line costs an ordinary command) and the queue reference
// (the guard, and the gap that said enforcement was by the docs alone). What a person reads and what the guard does cannot drift apart without
// this failing. The same spec keeps the unicode example of the ANSI-C quoting (#1478) written with its escape: `$'l'ine`, never the `l` it
// decodes to.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')

/** The text with every run of blanks and line breaks one space: a paragraph is wrapped where Prettier wraps it, a sentence is not. */
const flat = (text: string): string => text.replace(/\s+/g, ' ')

/** The text under `heading`, up to the next heading of its level or above. */
function section(page: string, heading: string): string {
  const start = page.indexOf(`\n${heading}\n`)
  if (start === -1) throw new Error(`no section ${heading}`)
  const body = page.slice(start + heading.length + 2)
  const level = heading.match(/^#+/)![0].length
  const end = body.search(new RegExp(`\\n#{1,${level}} `))
  return flat(end === -1 ? body : body.slice(0, end))
}

/** The anchor VitePress gives a heading: lower case, accents dropped, every run of other characters one dash. */
const slug = (heading: string): string =>
  heading
    .replace(/^#+\s+/, '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

const PAGES = [
  {
    name: 'English',
    agents: 'docs/cli/sf-agents.md',
    ci: 'docs/cli/sf-ci.md',
    guide: 'docs/guide/workflow-system.md',
    heading: '### A full test run outside the queue',
    ciHeading: '## The guard',
    never: 'adds no escape hatch',
    cost: 'about 60 to 90 ms',
    followed: '`npm` followed by `test`',
    primary: 'The session and the developer, in the primary checkout, run the suites as they wish',
    notSeen: 'are not seen',
    gap: 'is not in this release',
    queueHeading: '### What the queue starts is read too',
    limitHeading: '### The limit of the queue',
    queueRead: 'as a command of its own',
    queueLimit: '`sf ci queue limit <n|default>`',
    hidden: 'is not one of them',
    notLooked: 'is not looked into',
    aliasWord: 'as a whole word'
  },
  {
    name: 'French',
    agents: 'docs/fr/cli/sf-agents.md',
    ci: 'docs/fr/cli/sf-ci.md',
    guide: 'docs/fr/guide/workflow-system.md',
    heading: '### Une exécution complète hors de la file',
    ciHeading: '## Le garde',
    never: 'aucune échappatoire',
    cost: 'environ 60 à 90 ms',
    followed: '`npm` suivi de `test`',
    primary: 'La session et le développeur, dans le checkout principal, lancent les suites comme ils veulent',
    notSeen: 'ne sont pas vus',
    gap: 'ne fait pas partie de cette version',
    queueHeading: '### Ce que la file lance est lu aussi',
    limitHeading: '### La limite de la file',
    queueRead: 'comme une commande à part entière',
    queueLimit: '`sf ci queue limit <n|default>`',
    hidden: "n'en fait pas partie",
    notLooked: "n'est pas examiné",
    aliasWord: 'comme mot entier'
  }
]

describe.each(PAGES)(
  'the full test run rule of the guard, in the $name docs (#1471)',
  ({ agents, ci, guide, heading, ciHeading, never, cost, followed, primary, notSeen, gap, queueHeading, limitHeading, queueRead, queueLimit, hidden, notLooked, aliasWord }) => {
    const rule = section(read(agents), heading)
    const page = flat(read(agents))

    it('names every command it refuses, the queued form it asks for, and the command it leaves alone', () => {
      for (const command of ['`npm test`', '`npm t`', '`npm tst`', '`npm run test:pre-push`', '`npm run test:full`', '`npm run test:docker`', '`molten ci run …`']) expect(rule).toContain(command)
      // the aliases that install first, then run the test script
      for (const command of ['`npm install-test`', '`npm it`', '`npm install-ci-test`', '`npm cit`', '`npm clean-install-test`', '`npm sit`']) expect(rule).toContain(command)
      expect(rule).toContain('`npm run test:docker:list`')
      expect(rule).toContain('`sf ci queue run --ticket <n> -- npm run test:pre-push`')
      expect(rule).toContain('`sf ci queue status`')
      expect(rule).toContain('`npm run test:unit`')
    })

    it('says the queued form can be copied as it stands, with the wrapper and the assignments the agent wrote, and is never cut', () => {
      expect(rule).toContain('`sf ci queue run --ticket <n> -- timeout 3600 npm test`')
      expect(rule).toContain('env CI=1 npm test')
      expect(rule).toContain('`sf ci queue run --ticket <n> --`')
    })

    it('adds no escape hatch, leaves the session and the developer alone, and says what the rule does not see', () => {
      expect(rule).toContain(never)
      expect(rule).toContain(primary)
      expect(rule).toContain(notSeen)
      expect(rule).toContain('`pnpm test`')
      expect(rule).toContain('`bash scripts/check.sh`')
    })

    it('reads a line the way the other rules do: quotes, escapes, wrappers with options that take a value, npx and npm exec', () => {
      for (const form of [
        "`np''m test`",
        '`"npm" test`',
        "`$'\\x6e\\x70\\x6d' test`",
        '`env -u FOO npm test`',
        '`sudo -u me npm test`',
        '`timeout -s KILL 600 npm test`',
        '`nice -n 10',
        '`xargs -I {} npm test`',
        '`npm --prefix web test`',
        '`npm -s t`',
        '`npm --color always test`',
        '`npx npm test`',
        '`npm exec -- npm test`'
      ])
        expect(rule).toContain(form)
    })

    it('is a row of the table of the rules of a delegated agent, which links to its section', () => {
      expect(page).toContain(`(#${slug(heading)})`)
      expect(page).toContain(`(#${slug(limitHeading)})`)
      expect(page).toContain(`(#${slug(queueHeading)})`)
    })

    it('states what the hook line costs an ordinary command, and the words the filter learned', () => {
      expect(page).toContain(followed)
      expect(page).toContain('`npm t`')
      expect(page).toContain(aliasWord)
      for (const alias of ['` tst`', '` it`', '` cit`', '` sit`', '`queue` ', '`limit`']) expect(page).toContain(alias)
      expect(page).toContain('`npm -s t`')
      expect(page).toContain('`npm run type-check`')
      expect(page).toContain(cost)
      for (const command of ['`npm run build`', '`npm install`', '`molten ci status`', '`npm run test:unit`', '`npm run test:staged`']) expect(page).toContain(command)
    })

    // the review of #1471 found that the queue hid every other rule: the page no longer says the wrapper is not looked into
    it('says that the command the queue starts is read as a command of its own, with every rule, and no longer lists the wrapper among the programs the guard does not look into', () => {
      const queued = section(read(agents), queueHeading)
      expect(queued).toContain(queueRead)
      for (const form of ['`sf ci queue run -- gh pr merge 12`', '`… -- gh pr ready 12`', 'nature:internal', '--skip-local-ci', 'SF_WORKFLOW_BYPASS_NATURE_GUARD', '`… -- bash -c "gh pr merge 12"`'])
        expect(queued).toContain(form)
      for (const launch of ['`sf`', '`saasfoundryai`', '`node bin/sf.js`', '`npx saasfoundryai`']) expect(queued).toContain(launch)
      // the limits of the guard no longer list the wrapper among the programs it does not look into
      expect(page).toContain(hidden)
      expect(page).not.toMatch(new RegExp(`\`sf ci queue run -- <\\w+>\`\\) ${notLooked}`))
    })

    it('refuses the limit of the queue to a delegated agent, and says who runs it', () => {
      const limit = section(read(agents), limitHeading)
      expect(limit).toContain(queueLimit)
      expect(limit).toContain('`sf ci queue status`')
      expect(limit).toContain('`sf ci queue limit --help`')
      expect(limit).toContain('maxConcurrentFullRuns')
    })

    it('is described by the queue reference, which no longer says that enforcement is by the docs alone', () => {
      const queue = read(ci)
      const body = section(queue, ciHeading)
      expect(body).toContain('#1471')
      // the queued form is in a code block, as the refusal prints it
      expect(body).toContain('sf ci queue run --ticket <n> -- npm run test:pre-push')
      expect(body).toContain(`./sf-agents.md#${slug(heading)}`)
      expect(flat(queue)).not.toContain(gap)
    })

    it('is mentioned by the workflow system guide, which keeps its link to the queue reference', () => {
      const text = read(guide)
      expect(text).toContain('`sf ci queue run`')
      expect(text).toContain('hook')
      expect(text).toContain('(../cli/sf-ci.md)')
    })
  }
)

describe('the unicode example of ANSI-C quoting (#1478)', () => {
  const escaped = "$'\\u006c'ine"
  const decoded = "$'l'ine"

  it.each(['docs/cli/sf-agents.md', 'docs/fr/cli/sf-agents.md', 'src/harness/guard-hook.ts'])('is written with its escape in %s, not with the letter it decodes to', (file) => {
    const text = read(file)
    expect(text).toContain(escaped)
    expect(text).not.toContain(decoded)
  })
})
