import { readdirSync, readFileSync } from 'fs'
import path from 'path'

// #1578: the documents every project reads, whatever tool holds its tickets, send to the board adapter of the project and not to the script of GitHub Projects
const ROOT = path.resolve(__dirname, '../../../..')
const SKILL = path.join(ROOT, 'scaffolds/skills-templates/workflow')
const SURFACES = [SKILL, path.join(ROOT, '.claude/skills/sf-workflow'), path.join(ROOT, '.agents/skills/sf-workflow')]
const documents = (folder: string): string[] => [
  path.join(folder, 'SKILL.md'),
  ...readdirSync(folder)
    .filter((name) => name.startsWith('statuses'))
    .flatMap((name) => readdirSync(path.join(folder, name)).map((file) => path.join(folder, name, file)))
]

describe('the reads the workflow documents ask of the board', () => {
  it.each(SURFACES)('are named by the board adapter in %s', (folder) => {
    for (const file of documents(folder)) {
      const text = readFileSync(file, 'utf8')
      expect([file, text.match(/github-projects-cli\.sh (list-incomplete-children|get-)|gh issue view <child>/g)]).toEqual([file, null])
      // workflow-cli.sh has neither command: the adapter is named wherever one is asked for
      if (/get-complexity <ticket>|list-incomplete-children </.test(text)) expect([file, text.includes('<tool>-cli.sh')]).toEqual([file, true])
    }
  })

  it.each(['github-projects', 'jira'])('are commands of the %s adapter', (tool) => {
    const adapter = readFileSync(path.join(SKILL, `../tools/${tool}/${tool}-cli.sh`), 'utf8')
    for (const command of ['get-complexity', 'get-ticket', 'list-incomplete-children']) expect(adapter).toMatch(new RegExp(`^\\s+${command}\\)`, 'm'))
  })
})
