/**
 * The board adapter contract, seen from the CLI (#1503).
 *
 * A board adapter (`.claude/skills/sf-tool-<tool>/<tool>-cli.sh`) declares what it implements with `capabilities --json`:
 * the contract version, its core commands (the ones the guards of workflow-cli.sh read through) and its optional
 * capabilities. workflow-cli.sh reads that declaration and refuses, with exit 2, an adapter that declares none, or one it
 * cannot read, and refuses alone a command whose guards need a core command the adapter lacks. The CLI applies the same
 * rule one step earlier: it does not select, record or report as healthy a tool whose adapter ships no declaration,
 * because every ticket move of that project would be refused.
 *
 * The check is static on purpose. `sf status` runs at every session start and `sf workflow use` runs before a project
 * has a workflow: neither may execute a script that a project, or a template, ships. The adapter's router is read as
 * text, and so is its declaration when the text holds it (the JSON heredoc of `cmd_capabilities`); a spec runs
 * `capabilities --json` on every template adapter and asserts the two agree. Where the text cannot tell what an adapter
 * declares, `sf status` says so and claims nothing more.
 */
import fs from 'fs'
import path from 'path'

import { findTool, toolsByCategory } from '../tools/catalogue'
import { skillsTemplatesPath } from '../types'

/** Does an adapter's source declare a contract: a `capabilities` case in its command router? */
export function adapterDeclaresContract(source: string): boolean {
  return /^[ \t]*capabilities[ \t]*\)/m.test(source)
}

function readIfPresent(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

/** The adapter this CLI ships for a tool: the template that `sf workflow use` and `sf update` install. */
export function templateAdapterPath(tool: string): string {
  return path.join(skillsTemplatesPath, 'tools', tool, `${tool}-cli.sh`)
}

/** The adapter a project holds for a tool, next to its workflow skill. */
export function installedAdapterPath(projectRoot: string, tool: string): string {
  return path.join(projectRoot, '.claude', 'skills', `sf-tool-${tool}`, `${tool}-cli.sh`)
}

/** Does the adapter this CLI ships for a tool declare a contract? A tool with no adapter declares none. */
export function boardToolShipsContract(tool: string): boolean {
  const source = readIfPresent(templateAdapterPath(tool))
  return source !== undefined && adapterDeclaresContract(source)
}

/** The tracker tools of the catalogue whose adapter declares a contract: what a project can be configured with. */
export function supportedBoardTools(): string[] {
  return toolsByCategory('tracker')
    .map((tool) => tool.name)
    .filter(boardToolShipsContract)
}

/**
 * Why a tracker cannot be selected, or `undefined` when it can. No tool and `none` are no adapter, so they are never refused. A name the
 * catalogue does not know is, `Jira` for `jira` included (#1577): every check that reads the tool by its name would pass it by.
 */
export function boardToolRefusal(tool: string | undefined): string | undefined {
  if (tool === undefined || tool === 'none') return undefined
  if (!findTool('tracker', tool)) {
    const known = toolsByCategory('tracker').map(({ name }) => name)
    return `This is not the name of a ticket tool, so nothing was changed. The known names are ${[...known.filter((name) => name !== 'none'), 'none'].join(', ')}, written like this.`
  }
  if (boardToolShipsContract(tool)) return undefined
  return `The ${tool} adapter declares no contract (no \`capabilities\` command): the workflow scripts would refuse every ticket command of a project that uses it, so nothing was changed. Supported today: ${supportedBoardTools().join(', ')}.`
}

/**
 * The one adapter that predates the contract and is still let through without a declaration: workflow-cli.sh takes a
 * `github-projects` adapter that answers no `capabilities` to implement what the scripts called before the contract
 * existed. Any other adapter without a declaration is refused. Keep this equal to `load_adapter_contract`.
 */
export const LEGACY_UNDECLARED_TOOL = 'github-projects'

/** The workflow script this CLI ships, and the one a project holds: what reads the adapter's declaration. */
export function installedWorkflowCliPath(projectRoot: string): string {
  return path.join(projectRoot, '.claude', 'skills', 'sf-workflow', 'workflow-cli.sh')
}
function templateWorkflowCliPath(): string {
  return path.join(skillsTemplatesPath, 'workflow', 'workflow-cli.sh')
}

/**
 * What workflow-cli.sh reads of a declaration: the version it knows, the core commands it asks for before its guards, and the ones
 * every move of a ticket reads (`update-status` asks for them whatever the target: with one of them missing, no ticket can move).
 */
export interface ContractReader {
  version: number
  core: string[]
  everyMove: string[]
}

const wordsOf = (list: string): string[] => list.trim().split(/\s+/).filter(Boolean)

/**
 * Read `WF_CONTRACT_VERSION`, `WF_CORE_COMMANDS` and `WF_EVERY_MOVE_COMMANDS` out of a workflow-cli.sh, as text. `undefined` when it
 * holds no version or no core. A script with no such list claims no move to be impossible: `everyMove` is empty.
 */
export function readContractReader(source: string): ContractReader | undefined {
  const version = /^WF_CONTRACT_VERSION=(\d+)\s*$/m.exec(source)
  const core = /^WF_CORE_COMMANDS=\(([^)]*)\)/m.exec(source)
  if (!version || !core) return undefined
  const everyMove = /^WF_EVERY_MOVE_COMMANDS=\(([^)]*)\)/m.exec(source)
  return { version: Number(version[1]), core: wordsOf(core[1]), everyMove: everyMove ? wordsOf(everyMove[1]) : [] }
}

/** The reader that applies to a project: its own workflow-cli.sh when that one reads a contract, else the one this CLI ships. */
function contractReaderOf(projectRoot: string): ContractReader | undefined {
  const own = readIfPresent(installedWorkflowCliPath(projectRoot))
  return (own !== undefined ? readContractReader(own) : undefined) ?? readContractReader(readIfPresent(templateWorkflowCliPath()) ?? '')
}

/** A heredoc that is there and is no JSON: the adapter prints text the workflow script cannot read. */
const UNPARSABLE = Symbol('unparsable')

/**
 * The declaration an adapter prints, read as text and never run: the `cat <<'JSON'` heredoc of its `cmd_capabilities`
 * function. `undefined` when the text does not hold one (an adapter that builds its answer another way): the text then cannot
 * say what the adapter declares, and nothing more is claimed of it.
 */
export function staticDeclarationOf(source: string): unknown {
  const start = source.search(/^cmd_capabilities\(\)\s*\{/m)
  if (start < 0) return undefined
  const heredoc = /<<-?\s*'JSON'[ \t]*\n([\s\S]*?)\n[ \t]*JSON[ \t]*(?:\n|$)/.exec(source.slice(start))
  if (!heredoc) return undefined
  try {
    return JSON.parse(heredoc[1])
  } catch {
    return UNPARSABLE
  }
}

const isNames = (value: unknown): value is string[] => Array.isArray(value) && value.every((name) => typeof name === 'string')

/**
 * What the reader makes of a declaration: the verdicts of `load_adapter_contract` (`invalid`) and what `require_adapter_commands` would
 * refuse (`missing`), with the ones of them that every move of a ticket reads (`blocking`).
 */
export function judgeDeclaration(declaration: unknown, reader: ContractReader): { invalid: string } | { missing: string[]; blocking: string[] } {
  if (typeof declaration !== 'object' || declaration === null || Array.isArray(declaration)) {
    return { invalid: 'what it declares is not a JSON object' }
  }
  const { contract, commands, optional } = declaration as Record<string, unknown>
  if (contract !== reader.version) {
    return {
      invalid: `${contract === undefined ? 'no contract version' : `contract ${JSON.stringify(contract)}`} is declared, and the workflow script reads contract ${reader.version}`
    }
  }
  if (!isNames(commands)) return { invalid: '`commands` is not a list of command names' }
  const groups = optional === undefined ? {} : optional
  if (typeof groups !== 'object' || groups === null || Array.isArray(groups) || !Object.values(groups).every(isNames)) {
    return { invalid: '`optional` is not an object whose values are lists of command names' }
  }
  const declared = new Set([...commands, ...Object.values(groups).flat()])
  const missing = reader.core.filter((command) => !declared.has(command))
  return { missing, blocking: missing.filter((command) => reader.everyMove.includes(command)) }
}

export type BoardAdapterStanding =
  /** Declares a contract the workflow script reads, with every core command. */
  | { state: 'ok' }
  /** Declares one, but the text does not say what: the declaration is made at run time. Nothing more is claimed. */
  | { state: 'unverified' }
  /** Declares a contract the workflow script refuses whole (another version, a shape it cannot read). */
  | { state: 'invalid'; why: string }
  /**
   * Declares a contract without some core command: the commands whose guards read it are refused, naming it. `blocking` holds the
   * missing ones that every move of a ticket reads: when it is not empty, no ticket can move.
   */
  | { state: 'incomplete'; missing: string[]; blocking: string[] }
  /** The GitHub adapter of a project refreshed in part: no declaration, and the scripts take it to implement everything. */
  | { state: 'legacy' }
  /** An installed adapter with no declaration although this CLI ships one: the scripts refuse every ticket command. */
  | { state: 'outdated' }
  /** Neither the project nor this CLI holds an adapter that declares a contract. */
  | { state: 'unsupported' }

/**
 * What `sf status` says of the adapter of a project's tool, read as text and in step with workflow-cli.sh, which reads the
 * declaration at run time: `unsupported` when neither the project nor this CLI holds a declaring adapter; for an installed
 * adapter with no declaration, `legacy` when it is the GitHub one (the scripts keep working with it), `outdated` for any other
 * (the scripts refuse it); for one that declares, `invalid`, `incomplete` or `ok` when its declaration can be read from the
 * text, `unverified` when it cannot; `ok` when nothing is installed yet, which other checks report.
 */
export function boardAdapterStanding(projectRoot: string, tool: string): BoardAdapterStanding {
  return judgeInstalledAdapter(tool, readIfPresent(installedAdapterPath(projectRoot, tool)), boardToolShipsContract(tool), contractReaderOf(projectRoot))
}

/** `boardAdapterStanding` without the disk: the installed text of the adapter (`undefined` when none), whether this CLI ships one that declares, and the reader. */
export function judgeInstalledAdapter(tool: string, installed: string | undefined, cliShipsContract: boolean, reader: ContractReader | undefined): BoardAdapterStanding {
  if (installed === undefined) return cliShipsContract ? { state: 'ok' } : { state: 'unsupported' }
  if (!adapterDeclaresContract(installed)) {
    if (!cliShipsContract) return { state: 'unsupported' }
    return tool === LEGACY_UNDECLARED_TOOL ? { state: 'legacy' } : { state: 'outdated' }
  }
  const declaration = staticDeclarationOf(installed)
  if (declaration === undefined || reader === undefined) return { state: 'unverified' }
  const verdict = judgeDeclaration(declaration, reader)
  if ('invalid' in verdict) return { state: 'invalid', why: verdict.invalid }
  return verdict.missing.length > 0 ? { state: 'incomplete', missing: verdict.missing, blocking: verdict.blocking } : { state: 'ok' }
}
