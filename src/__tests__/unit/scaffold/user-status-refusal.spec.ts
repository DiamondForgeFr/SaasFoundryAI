import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * #1657 — the web app explains a refused change of a user's status. The behaviour is tested in the
 * generated project (`account-users.test.tsx`, with a stubbed `t`); these guards run here, on the
 * templates: the codes the API sends, and a sentence for each of them in every shipped locale.
 */

const SCAFFOLDS = resolve(__dirname, '../../../../scaffolds')
const LOCALES = join(SCAFFOLDS, 'blueprints/web/src/locales')
const read = (file: string) => readFileSync(join(SCAFFOLDS, file), 'utf8')
const languages = readdirSync(LOCALES, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)

/** Every key path of a locale file, in order (two-space indentation, one key per line). */
const keyPathsOf = (yml: string): string[] => {
  const parents: string[] = []
  return yml.split('\n').flatMap((line) => {
    const match = line.match(/^( *)([\w-]+):/)
    if (!match) return []
    const depth = match[1].length / 2
    parents.splice(depth)
    parents[depth] = match[2]
    return [parents.join('.')]
  })
}

describe('a refused change of a user status is explained in every locale (#1657)', () => {
  const helper = read('blueprints/web/src/utils/user-status-refusal.ts')
  const refusals = [...helper.matchAll(/prefix: '(\w+):', messageKey: 'users\.([\w-]+)'/g)].map(([, code, key]) => ({ code, key }))

  it('reads the codes the API sends', () => {
    const api = read('blueprints/api/src/modules/accounts/services/account.service.ts') + read('blueprints/api/src/common/services/account-access/account-access.service.ts')
    expect(refusals.map(({ code }) => code)).toEqual(['LAST_PLATFORM_ADMIN', 'LAST_ACCOUNT_ADMIN', 'USER_IN_OTHER_ACCOUNTS'])
    for (const { code } of refusals) expect(api).toContain(code)
  })

  it.each(languages)('the %s catalog has a sentence for each code', (language) => {
    const catalog = read(`blueprints/web/src/locales/${language}/account.yml`)
    for (const { key } of refusals) expect(catalog).toMatch(new RegExp(`^ {2}${key}: \\S.+$`, 'm'))
  })

  it('the account catalogs hold the same keys', () => {
    expect(languages).toEqual(expect.arrayContaining(['en', 'fr']))
    const reference = keyPathsOf(read('blueprints/web/src/locales/en/account.yml')).sort()
    expect(reference.length).toBeGreaterThan(100)
    for (const language of languages) expect(keyPathsOf(read(`blueprints/web/src/locales/${language}/account.yml`)).sort()).toEqual(reference)
  })
})
