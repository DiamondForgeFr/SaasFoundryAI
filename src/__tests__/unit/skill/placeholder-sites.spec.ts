import { readdirSync, readFileSync } from 'fs'
import path from 'path'

// The templates and the documentation are public: an example copied from a real session would publish the name of
// somebody's site (#1584). Only these names may stand before `.atlassian.net`.
const PLACEHOLDERS = new Set(['your-domain', 'yourcompany', 'mycompany', 'example'])

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const SHIPPED = ['scaffolds', 'docs', '.claude/skills', '.claude/docs', '.agents/skills']
const SKIPPED_FOLDERS = new Set(['node_modules', 'dist', 'cache'])

// A shell variable is not a name: `$site.atlassian.net` (#1589). In `${site}.atlassian.net` the brace already ends the match.
const SITE = /(?<!\$\w*)([A-Za-z0-9-]+)\.atlassian\.net/g

function realSitesIn(text: string): string[] {
  return [...text.matchAll(SITE)].map((match) => match[1]).filter((name) => !PLACEHOLDERS.has(name.toLowerCase()))
}

function filesUnder(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(folder, entry.name)
    if (entry.isDirectory()) return SKIPPED_FOLDERS.has(entry.name) ? [] : filesUnder(entryPath)
    return entry.isFile() ? [entryPath] : []
  })
}

describe('Atlassian site names in what the CLI ships', () => {
  it('tells a placeholder from any other site name', () => {
    expect(realSitesIn('https://your-domain.atlassian.net/browse/PROJ-1')).toEqual([])
    expect(realSitesIn('https://some-client.atlassian.net/browse/PROJ-1')).toEqual(['some-client'])
  })

  it.each(['$site.atlassian.net', '"$_jira_site.atlassian.net"', '${site}.atlassian.net', 'https://$SITE.atlassian.net/x'])('reads no name in the variable of %s', (text) => {
    expect(realSitesIn(text)).toEqual([])
  })

  it.each(['some-client.atlassian.net', 'SITE="some-client.atlassian.net"', 'SITE=some-client.atlassian.net', '_some-client.atlassian.net_', '$scheme://some-client.atlassian.net'])(
    'still refuses the name in %s',
    (text) => {
      expect(realSitesIn(text)).toEqual(['some-client'])
    }
  )

  it.each(SHIPPED)('%s names placeholder sites only', (folder) => {
    const files = filesUnder(path.join(REPO_ROOT, folder))
    expect(files.length).toBeGreaterThan(0)

    // The offending file is reported, not the name: a CI log is public too.
    const offenders = files.filter((file) => realSitesIn(readFileSync(file, 'utf8')).length > 0)
    expect(offenders.map((file) => path.relative(REPO_ROOT, file))).toEqual([])
  })
})
