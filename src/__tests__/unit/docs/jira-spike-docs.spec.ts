import { readFileSync } from 'fs'
import path from 'path'

/** What the public pages say of the spikes and of the search of a Jira board, in both languages (#1579). */
const page = (file: string): string => readFileSync(path.join(__dirname, '../../../../docs', file), 'utf8').replace(/\s+/g, ' ')

describe('the pages on a Jira board (#1579)', () => {
  it.each([
    ['cli/sf-security.md', 'Its adapter does not declare `close-duplicate` yet', 'cannot search tickets yet'],
    ['fr/cli/sf-security.md', 'Son adaptateur ne déclare pas encore `close-duplicate`', 'ne sait pas encore chercher']
  ])('%s: what sf security lacks is close-duplicate, not a search', (file, said, former) => {
    expect(page(file)).toContain(said)
    expect(page(file)).not.toContain(former)
  })

  it.each([
    ['skills/tool-skills.md', '`spike search` can miss a spike a colleague created a moment ago'],
    ['fr/skills/tool-skills.md', "`spike search` peut manquer un spike qu'un collègue vient de créer"],
    ['workflow/github-integration.md', 'a spike a colleague created a moment ago [can be missing]'],
    ['fr/workflow/github-integration.md', "un spike qu'un collègue vient de créer [peut manquer]"]
  ])('%s: a spike just created by somebody else can be missing from spike search', (file, said) => {
    expect(page(file)).toContain(said)
  })
})
