import { RUNNER_TOOLS, runnerToolText, runnerToolsStep } from '../../../ci/machine-tools'

// #1425 — the one list of what a lent machine must have. What was seen to be missing on a real machine is checked by the workflow; what was only read in the
// sources is said, and said as not verified.

describe('the list of what a lent machine needs', () => {
  const named = (start: string) => {
    const found = RUNNER_TOOLS.find((tool) => tool.name.startsWith(start))
    if (!found) throw new Error(`no tool ${start}`)
    return found
  }

  it('holds Docker for every project and psql for the projects with an API, both checked and seen on a real machine', () => {
    expect(named('Docker')).toMatchObject({ check: 'docker version' })
    expect(named('Docker').profiles).toBeUndefined()
    expect(named('psql')).toMatchObject({ check: 'command -v psql', profiles: ['api', 'monorepo'] })
    for (const tool of [named('Docker'), named('psql')]) expect(tool.unverified).toBeUndefined()
  })

  // a lifecycle run of a web app runs `playwright test`, and the download `npm ci` starts needs root for the system libraries: said, not checked
  it('says the browsers of Playwright for the projects with a web app, as not verified on a real machine', () => {
    const browsers = named('the browsers of')
    expect(browsers.profiles).toEqual(['monorepo', 'web'])
    expect(browsers.unverified).toBe(true)
    expect(browsers.check).toBeUndefined()
    expect(runnerToolText(browsers)).toContain('sudo npx playwright install-deps')
    expect(runnerToolText(browsers)).toContain('Not verified on a real machine.')
    expect(runnerToolText(named('Docker'))).not.toContain('Not verified')
  })

  it('writes in the step of the workflow only what can be checked, with no quote a shell would read', () => {
    const step = runnerToolsStep().join('\n')
    expect(step).not.toContain('playwright')
    for (const tool of RUNNER_TOOLS) expect(tool.install).not.toMatch(/['"`$]/)
    for (const tool of RUNNER_TOOLS.filter((candidate) => candidate.check !== undefined)) expect(step).toContain(tool.check as string)
  })
})
