import { constants } from 'fs'
import { copyFile, readFile, realpath, rename, stat, writeFile } from 'fs/promises'
import { homedir } from 'os'

import { getAgentProfile } from './agent-registry'
import { aliasStatus, describeAlias, kimiConfigPath, readAliasPool, scanAliasPool, type AliasSpec } from './kimi-alias-pool'

/**
 * The write side of the Kimi Code alias pool (#1331): `sf agents kimi-pool install` adds the aliases the routing needs to the
 * developer's configuration, and nothing else. It only adds: a `[models.<alias>]` table that does not exist yet, and a key
 * under the `[secondary_model.models]` pool that is not there yet. An existing table or key, a provider, a credential and a
 * `default_effort` of the pool are never touched. A table is never invented either: its provider and context size are copied
 * from the entry of the same model, and when the configuration has none, the write is refused.
 */

/** `[secondary_model.models]`, the header the alias keys go under. */
const POOL_HEADER = /^\s*\[\s*secondary_model\s*\.\s*models\s*\]\s*(?:#.*)?$/
/** A standard table header, not an array of tables. */
const TABLE_HEADER = /^\s*\[(?!\[)\s*([^[\]]+?)\s*\]\s*(?:#.*)?$/

export interface PoolChange {
  /** Whether the text changes at all: false when every alias is declared. */
  changed: boolean
  /** The whole configuration once the change is made (equal to the current text when nothing changes). */
  next: string
  /** The lines added, with where they go: the diff the developer reads before the write. */
  hunks: { where: string; lines: string[] }[]
  /** The aliases whose `[models.<alias>]` table is added. */
  tables: string[]
  /** The aliases whose key is added under the pool. */
  keys: string[]
  /** The `sf-*` aliases the configuration declares that no route uses any more: reported, never deleted. */
  stale: string[]
  /** What the developer should know; none of it stops the write. */
  warnings: string[]
}

export type PoolPlan = { ok: true; change: PoolChange } | { ok: false; reason: string }

/** The `default_model` of `[secondary_model]` (or the root dotted form), when the configuration sets one. */
function defaultModelOf(text: string): string | undefined {
  let table = ''
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[\[/.test(line)) {
      table = '\0'
      continue
    }
    const header = TABLE_HEADER.exec(line)
    if (header) {
      table = header[1].replace(/\s+/g, '')
      continue
    }
    const match = table === 'secondary_model' ? /^\s*default_model\s*=\s*(.*)$/.exec(line) : table === '' ? /^\s*secondary_model\s*\.\s*default_model\s*=\s*(.*)$/.exec(line) : null
    if (match) {
      const value = /^\s*"((?:[^"\\]|\\.)*)"|^\s*'([^']*)'/.exec(match[1])
      return value ? (value[2] ?? value[1]) : undefined
    }
  }
  return undefined
}

/** The `[models.<alias>]` table of an alias the configuration does not declare yet. */
function modelBlock(spec: AliasSpec, provider: string, maxContextSize: number, capabilities: string[] | undefined, efforts: readonly string[]): string[] {
  const block = [`[models.${spec.alias}]`, `provider = ${JSON.stringify(provider)}`, `model = ${JSON.stringify(spec.model)}`, `max_context_size = ${maxContextSize}`]
  if (capabilities) block.push(`capabilities = [${capabilities.map((capability) => JSON.stringify(capability)).join(', ')}]`)
  block.push(`support_efforts = [${efforts.map((effort) => JSON.stringify(effort)).join(', ')}]`, '', `[models.${spec.alias}.overrides]`, `default_effort = ${JSON.stringify(spec.effort)}`)
  return block
}

/**
 * The change that declares every alias of `specs` in the configuration `text`, or the reason it cannot be made safely. Pure:
 * the file is read and written by `installKimiPool`.
 */
export function planPoolChange(text: string, source: string, specs: readonly AliasSpec[], efforts: readonly string[] = getAgentProfile('kimi').capabilities.routing!.efforts): PoolPlan {
  const pool = scanAliasPool(text, source)
  if (pool.state === 'unknown') return { ok: false, reason: `${source} cannot be edited safely (${pool.reason}): add the aliases by hand, as sf agents route shows them` }
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const aliases = specs.map((spec) => spec.alias)
  const warnings: string[] = []
  const tableBlocks: string[][] = []
  const tables: string[] = []
  const keySpecs: AliasSpec[] = []

  for (const spec of specs) {
    const declared = pool.models[spec.alias]
    if (declared === undefined) {
      const known = Object.values(pool.models).find((entry) => entry.model === spec.model)
      const provider = known?.provider
      const maxContextSize = known?.maxContextSize
      if (provider === undefined || maxContextSize === undefined)
        return {
          ok: false,
          reason: `${source} has no [models.*] entry for ${spec.model} with its provider and max_context_size, so sf cannot write [models.${spec.alias}] without inventing them. Add one for ${spec.model}, then run this command again.`
        }
      tableBlocks.push(modelBlock(spec, provider, maxContextSize, known?.capabilities, efforts))
      tables.push(spec.alias)
    } else if (declared.model !== undefined && declared.model !== spec.model) {
      warnings.push(`[models.${spec.alias}] in ${source} runs ${declared.model}, where the routing says ${spec.model}: kept as it is, sf never changes an existing table.`)
    }
    if (aliasStatus(pool, spec.alias) !== 'present') keySpecs.push(spec)
  }

  const keys = keySpecs.map((spec) => spec.alias)
  const entries = keySpecs.map((spec) => `${spec.alias} = ${JSON.stringify(describeAlias(spec))}`)
  const hunks: PoolChange['hunks'] = []
  const blocks = [...tableBlocks]
  if (entries.length) {
    if (pool.state === 'present') {
      // The keys go right under the header that already exists: never a second header for the same table.
      const at = lines.findIndex((line) => POOL_HEADER.test(line))
      if (at === -1)
        return {
          ok: false,
          reason: `the pool of ${source} is not a [secondary_model.models] table (dotted keys or sub-tables), so sf cannot add ${keys.join(', ')} to it safely: add them by hand`
        }
      lines.splice(at + 1, 0, ...entries)
      hunks.push({ where: 'after [secondary_model.models]', lines: entries })
    } else {
      const pair = ['[secondary_model.models]', ...entries]
      // A [secondary_model] table the configuration already has is not opened a second time.
      if (pool.hasSecondaryModel) blocks.push(pair)
      else blocks.push(['[secondary_model]', `default_model = ${JSON.stringify(aliases[0])}`], pair)
    }
  }

  let next = lines.join(eol)
  if (blocks.length) {
    const added: string[] = []
    blocks.forEach((block, index) => {
      if (next !== '' || index > 0) added.push('')
      added.push(...block)
    })
    if (next !== '' && !next.endsWith('\n')) next += eol
    next += added.map((line) => line + eol).join('')
    hunks.push({ where: 'at the end of the file', lines: added })
  }
  const changed = next !== text

  const after = scanAliasPool(next, source)
  const undeclared = specs.filter((spec) => after.models[spec.alias] === undefined || aliasStatus(after, spec.alias) !== 'present').map((spec) => spec.alias)
  if (undeclared.length) return { ok: false, reason: `${undeclared.join(', ')} would still be missing from ${source} after the change: nothing was written` }

  // default_model must name a key of the pool: sub-agents that pass no alias run on it. It blocks the write only when the write
  // would leave it wrong; an unchanged configuration only gets the warning.
  const defaultModel = defaultModelOf(next)
  let defaultProblem: string | undefined
  if (defaultModel === undefined) warnings.push(`${source}: [secondary_model] sets no default_model. Set it to one of the keys of the pool: sub-agents use it when no alias is passed.`)
  else if (!after.keys.includes(defaultModel))
    defaultProblem = `${source}: default_model = "${defaultModel}" is not a key of [secondary_model.models]. Set it to one of the keys, then run this command again.`
  if (defaultProblem) {
    if (changed) return { ok: false, reason: defaultProblem }
    warnings.push(defaultProblem)
  }
  if (after.defaultEffort) {
    warnings.push(`${source}: [secondary_model].default_effort is set, and it outranks the effort of every alias. sf never sets it: remove it yourself if you want each alias to choose its own.`)
  }

  const stale = [...new Set([...after.keys, ...Object.keys(after.models)])].filter((name) => name.startsWith('sf-') && !aliases.includes(name))
  if (stale.length)
    warnings.push(
      `${stale.join(', ')}: ${stale.length === 1 ? 'an sf-* alias is' : 'sf-* aliases are'} declared in ${source} but no route uses ${stale.length === 1 ? 'it' : 'them'} any more. sf deletes nothing: remove the entries you do not need.`
    )

  return { ok: true, change: { changed, next, hunks, tables, keys, stale, warnings } }
}

export interface KimiPoolOptions {
  /** The aliases the routing needs (`aliasSpecs`). */
  specs: readonly AliasSpec[]
  /** The environment and home the configuration is found from: a test passes a temporary one. */
  env?: NodeJS.ProcessEnv
  home?: string
  /** Print the change, write nothing. */
  dryRun?: boolean
  /** Write without asking. */
  yes?: boolean
  /** A terminal is there to ask in; without `yes`, a write is refused when it is not. */
  interactive?: boolean
  /** Asked before the write, after the change has been shown: `true` writes it. */
  confirm?: (change: PoolChange, label: string) => Promise<boolean>
  /** The moment of the backup's name (tests pass a fixed one). */
  now?: Date
}

export type KimiPoolResult =
  | { status: 'present'; warnings: string[] }
  | { status: 'blocked'; reason: string }
  | { status: 'dry-run'; change: PoolChange; label: string }
  | { status: 'needs-yes'; change: PoolChange; label: string }
  | { status: 'declined'; change: PoolChange; label: string }
  | { status: 'written'; change: PoolChange; label: string; backup: string; present: boolean; missing: string[] }

async function readConfigText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

/**
 * Declare the aliases in the developer's Kimi Code configuration (#1331). A backup of the file is kept next to it before any
 * write, the write is atomic, and the route check is run again at the end. A second run with nothing to add writes nothing.
 */
export async function installKimiPool(options: KimiPoolOptions): Promise<KimiPoolResult> {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const { path, label } = kimiConfigPath(env, home)
  const before = await readAliasPool(env, home)
  if (before.state === 'unknown') return { status: 'blocked', reason: `${label} cannot be read (${before.reason}), so sf will not write it` }
  const plan = planPoolChange(await readConfigText(path), label, options.specs)
  if (!plan.ok) return { status: 'blocked', reason: plan.reason }
  const { change } = plan
  if (!change.changed) return { status: 'present', warnings: change.warnings }
  if (options.dryRun) return { status: 'dry-run', change, label }
  if (!options.yes) {
    if (!options.interactive || !options.confirm) return { status: 'needs-yes', change, label }
    if (!(await options.confirm(change, label))) return { status: 'declined', change, label }
  }

  // The file is written where it lives: a link stays a link, and the backup sits next to the file it copies.
  const target = await realpath(path)
  const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-')
  await copyFile(target, `${target}.${stamp}.bak`, constants.COPYFILE_EXCL)
  const temporary = `${target}.${process.pid}.tmp`
  await writeFile(temporary, change.next, { mode: (await stat(target)).mode & 0o777 })
  await rename(temporary, target)

  const after = await readAliasPool(env, home)
  const missing = options.specs.map((spec) => spec.alias).filter((alias) => aliasStatus(after, alias) !== 'present')
  return { status: 'written', change, label, backup: `${label}.${stamp}.bak`, present: missing.length === 0, missing }
}
