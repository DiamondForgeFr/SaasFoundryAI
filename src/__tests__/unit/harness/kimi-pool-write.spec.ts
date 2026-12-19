import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { aliasSpecs, aliasStatus, readAliasPool, scanAliasPool, type AliasSpec } from '../../../harness/kimi-alias-pool'
import { installKimiPool, planPoolChange, type PoolChange } from '../../../harness/kimi-pool-write'

/** A configuration with the provider and the model entries of the two models, and no alias pool yet. */
const NO_POOL = `default_model = "kimi-code/k3"

[providers."managed:kimi-code"]
type = "kimi"
api_key = "sk-do-not-leak"
base_url = "https://api.example.com/v1"

[models."kimi-code/k3"]
provider = "managed:kimi-code"
model = "k3"
max_context_size = 1_048_576
capabilities = ["thinking", "tool_use"]

[models."kimi-code/k3.1-pro"]
provider = "managed:kimi-code"
model = "k3.1-pro"
max_context_size = 2000000
`

/** The same configuration with the pool already written by hand for two of the aliases, as a developer does. */
const PARTIAL_POOL = `${NO_POOL}
[models.sf-k3-1-pro-high]
provider = "managed:kimi-code"
model = "k3.1-pro"
max_context_size = 2000000
capabilities = ["thinking", "tool_use"]

[models.sf-k3-1-pro-high.overrides]
default_effort = "high"

[secondary_model]
default_model = "kimi-code/k3"

[secondary_model.models]
"kimi-code/k3" = "Default high effort."
sf-k3-1-pro-high = "SaaSFoundry build tier."
`

const specs: AliasSpec[] = aliasSpecs()

/** The change of a plan that must succeed. */
function change(text: string, source = 'config.toml', routed = specs): PoolChange {
  const plan = planPoolChange(text, source, routed)
  if (!plan.ok) throw new Error(`the plan was refused: ${plan.reason}`)
  return plan.change
}

function refusal(text: string, routed = specs): string {
  const plan = planPoolChange(text, 'config.toml', routed)
  if (plan.ok) throw new Error('the plan was expected to be refused')
  return plan.reason
}

describe('the write of the Kimi Code alias pool (#1331)', () => {
  describe('the change of a configuration', () => {
    it('adds the tables and the pool of a configuration without one, and keeps every line of the original before them', () => {
      const result = change(NO_POOL)
      expect(result.changed).toBe(true)
      expect(result.next.startsWith(NO_POOL)).toBe(true)
      expect(result.tables).toEqual(specs.map((spec) => spec.alias))
      expect(result.next).toContain(
        '[models.sf-k3-low]\nprovider = "managed:kimi-code"\nmodel = "k3"\nmax_context_size = 1048576\ncapabilities = ["thinking", "tool_use"]\nsupport_efforts = ["low", "high", "max"]\n\n[models.sf-k3-low.overrides]\ndefault_effort = "low"\n'
      )
      expect(result.next).toContain('[secondary_model]\ndefault_model = "sf-k3-low"\n\n[secondary_model.models]\nsf-k3-low = "SaaSFoundry light tier: k3 at low effort."\n')
      const after = scanAliasPool(result.next, 'config.toml')
      expect(after.state).toBe('present')
      for (const spec of specs) expect(aliasStatus(after, spec.alias)).toBe('present')
    })

    it('puts the new keys right under the pool header that exists, with no second header, and keeps the keys already there', () => {
      const result = change(PARTIAL_POOL)
      expect(result.tables).toEqual(['sf-k3-low', 'sf-k3-high', 'sf-k3-1-pro-max'])
      expect(result.keys).toEqual(['sf-k3-low', 'sf-k3-high', 'sf-k3-1-pro-max'])
      expect(result.next.match(/^\[secondary_model\.models\]$/gm)).toHaveLength(1)
      expect(result.next.match(/^\[models\.sf-k3-1-pro-high\]$/gm)).toHaveLength(1)
      expect(result.next).toContain('[secondary_model.models]\nsf-k3-low = "SaaSFoundry light tier: k3 at low effort."\n')
      expect(result.next).toContain('"kimi-code/k3" = "Default high effort."\nsf-k3-1-pro-high = "SaaSFoundry build tier."\n')
      expect(result.hunks.map((hunk) => hunk.where)).toEqual(['after [secondary_model.models]', 'at the end of the file'])
    })

    it('copies the provider, the context size and the capabilities of the entry of the same model, and never the credentials', () => {
      const result = change(NO_POOL)
      expect(result.next).toContain('[models.sf-k3-1-pro-max]\nprovider = "managed:kimi-code"\nmodel = "k3.1-pro"\nmax_context_size = 2000000\nsupport_efforts')
      // the credential line of the original stays, and the added text carries none of it
      expect(result.next.slice(NO_POOL.length)).not.toContain('sk-do-not-leak')
      expect(result.next).toContain('api_key = "sk-do-not-leak"')
    })

    it('adds nothing and reports no change when every alias is declared, and a second write is the same text', () => {
      const first = change(NO_POOL)
      const second = change(first.next)
      expect(second.changed).toBe(false)
      expect(second.next).toBe(first.next)
      expect(second.tables).toEqual([])
      expect(second.keys).toEqual([])
    })

    it('never sets default_effort on the pool, and says when the developer set one', () => {
      const result = change(`${NO_POOL}\n[secondary_model]\ndefault_effort = "high"\ndefault_model = "sf-k3-low"\n`)
      expect(result.warnings.join('\n')).toContain('[secondary_model].default_effort is set, and it outranks the effort of every alias')
      expect(result.next).toContain('default_effort = "high"')
      // the pool written from nothing sets no default_effort (the overrides of each alias do, and they are not the pool)
      expect(change(NO_POOL).next.split('[secondary_model]')[1]).not.toContain('default_effort')
    })

    it('keeps the line endings of a Windows file', () => {
      const result = change(NO_POOL.replace(/\n/g, '\r\n'))
      expect(result.next).not.toMatch(/[^\r]\n/)
      expect(scanAliasPool(result.next, 'c').state).toBe('present')
    })

    it('reports an sf-* alias the configuration declares and no route uses, and deletes nothing', () => {
      const text = change(NO_POOL).next.replace('[secondary_model.models]\n', '[secondary_model.models]\nsf-retired-low = "old"\n')
      const result = change(text)
      expect(result.changed).toBe(false)
      expect(result.stale).toEqual(['sf-retired-low'])
      expect(result.warnings.join('\n')).toContain('sf deletes nothing')
      expect(result.next).toBe(text)
    })

    it('keeps an existing table whose model differs from the routing, and says so', () => {
      const text = `${NO_POOL}\n[models.sf-k3-low]\nprovider = "managed:kimi-code"\nmodel = "k3.2"\nmax_context_size = 5\n`
      const result = change(text)
      expect(result.tables).not.toContain('sf-k3-low')
      expect(result.warnings.join('\n')).toContain('[models.sf-k3-low] in config.toml runs k3.2, where the routing says k3')
      expect(result.next.match(/^\[models\.sf-k3-low\]$/gm)).toHaveLength(1)
    })
  })

  describe('what is refused instead of guessed', () => {
    it('refuses a table whose model has no entry in the configuration, because it would have to invent the provider or the context size', () => {
      const text = NO_POOL.replace('[models."kimi-code/k3.1-pro"]\nprovider = "managed:kimi-code"\nmodel = "k3.1-pro"\nmax_context_size = 2000000\n', '')
      expect(refusal(text)).toContain('has no [models.*] entry for k3.1-pro with its provider and max_context_size')
    })

    it('refuses an inline pool, which it cannot edit safely', () => {
      expect(refusal(`${NO_POOL}\n[secondary_model]\nmodels = { sf-x = "X" }\n`)).toContain('inline table')
    })

    it('refuses a pool written with dotted keys, which has no header to add under', () => {
      const text = `${NO_POOL}\n[secondary_model]\ndefault_model = "sf-x"\nmodels.sf-x = "X"\n`
      expect(refusal(text)).toContain('is not a [secondary_model.models] table')
    })

    it('refuses a default_model that is not a key of the pool when the write would leave it so', () => {
      expect(refusal(`${NO_POOL}\n[secondary_model]\ndefault_model = "custom"\n`)).toContain('default_model = "custom" is not a key of [secondary_model.models]')
    })

    it('only warns about such a default_model when nothing would change', () => {
      const declared = change(NO_POOL).next.replace('default_model = "sf-k3-low"', 'default_model = "other"')
      const result = change(declared)
      expect(result.changed).toBe(false)
      expect(result.warnings.join('\n')).toContain('default_model = "other" is not a key')
    })
  })

  describe('installing into a configuration file', () => {
    let home: string
    let file: string
    const env = (): NodeJS.ProcessEnv => ({ KIMI_CODE_HOME: home })
    const now = new Date('2026-12-19T10:15:30.123Z')

    beforeEach(async () => {
      home = await mkdtemp(join(tmpdir(), 'sf-kimi-pool-'))
      file = join(home, 'config.toml')
    })
    afterEach(async () => {
      await rm(home, { recursive: true, force: true })
    })

    it('writes nothing with --dry-run, and returns the change to print', async () => {
      await writeFile(file, NO_POOL)
      const result = await installKimiPool({ specs, env: env(), dryRun: true })
      expect(result.status).toBe('dry-run')
      expect(await readFile(file, 'utf8')).toBe(NO_POOL)
      expect(await readdir(home)).toEqual(['config.toml'])
    })

    it('refuses to write without --yes when there is no terminal to ask in, and writes nothing', async () => {
      await writeFile(file, NO_POOL)
      const result = await installKimiPool({ specs, env: env(), interactive: false })
      expect(result.status).toBe('needs-yes')
      expect(await readFile(file, 'utf8')).toBe(NO_POOL)
    })

    it('writes nothing when the developer declines the question', async () => {
      await writeFile(file, NO_POOL)
      const result = await installKimiPool({ specs, env: env(), interactive: true, confirm: async () => false })
      expect(result.status).toBe('declined')
      expect(await readFile(file, 'utf8')).toBe(NO_POOL)
      expect(await readdir(home)).toEqual(['config.toml'])
    })

    it('asks with the change in hand, then writes after a backup of the file as it was', async () => {
      await writeFile(file, PARTIAL_POOL)
      const asked: string[] = []
      const result = await installKimiPool({
        specs,
        env: env(),
        interactive: true,
        now,
        confirm: async (shown, label) => {
          asked.push(`${label}:${shown.tables.join(',')}`)
          return true
        }
      })
      expect(asked).toEqual([`${file}:sf-k3-low,sf-k3-high,sf-k3-1-pro-max`])
      expect(result.status).toBe('written')
      if (result.status !== 'written') throw new Error('expected a write')
      expect(result.present).toBe(true)
      expect(result.missing).toEqual([])
      const backup = `${file}.2026-12-19T10-15-30-123Z.bak`
      expect(await readFile(backup, 'utf8')).toBe(PARTIAL_POOL)
      const written = await readFile(file, 'utf8')
      expect(written).toContain('sf-k3-1-pro-max = "SaaSFoundry terminal tier: k3.1-pro at max effort."')
      expect(written).toContain('api_key = "sk-do-not-leak"')
      expect(scanAliasPool(written, file).keys.sort()).toEqual([...specs.map((spec) => spec.alias), 'kimi-code/k3'].sort())
    })

    it('does nothing the second time: no change, no second backup, the same bytes', async () => {
      await writeFile(file, NO_POOL)
      await installKimiPool({ specs, env: env(), yes: true, now })
      const once = await readFile(file, 'utf8')
      const second = await installKimiPool({ specs, env: env(), yes: true, now: new Date('2026-12-19T11:00:00.000Z') })
      expect(second).toEqual({ status: 'present', warnings: [] })
      expect(await readFile(file, 'utf8')).toBe(once)
      expect((await readdir(home)).filter((name) => name.endsWith('.bak'))).toHaveLength(1)
    })

    it('writes through a link, so the link stays and the backup sits next to the file it copies', async () => {
      const real = join(home, 'real.toml')
      await writeFile(real, NO_POOL)
      await symlink(real, file)
      const result = await installKimiPool({ specs, env: env(), yes: true, now })
      expect(result.status).toBe('written')
      expect((await lstat(file)).isSymbolicLink()).toBe(true)
      expect(scanAliasPool(await readFile(real, 'utf8'), real).state).toBe('present')
      expect((await readdir(home)).filter((name) => name.endsWith('.bak'))).toEqual(['real.toml.2026-12-19T10-15-30-123Z.bak'])
    })

    it('refuses a configuration it cannot read, and changes nothing', async () => {
      await mkdir(file)
      const result = await installKimiPool({ specs, env: env(), yes: true, now })
      expect(result).toMatchObject({ status: 'blocked' })
      expect((await readAliasPool(env())).state).toBe('unknown')
    })

    it('reads the aliases of the routing it is given, not of the shipped grid', async () => {
      await writeFile(file, NO_POOL)
      const only: AliasSpec[] = [{ alias: 'sf-k3-low', model: 'k3', effort: 'low', tiers: ['light'] }]
      const result = await installKimiPool({ specs: only, env: env(), yes: true, now })
      expect(result).toMatchObject({ status: 'written', present: true })
      expect(aliasStatus(await readAliasPool(env()), 'sf-k3-1-pro-high')).toBe('missing')
    })
  })
})
