/**
 * The board adapter contract, seen from the CLI (#1503).
 *
 * A board adapter (`.claude/skills/sf-tool-<tool>/<tool>-cli.sh`) declares what it implements with `capabilities --json`:
 * the contract version, the commands the workflow layer requires, and its optional capabilities. workflow-cli.sh reads
 * that declaration and refuses, with exit 2, an adapter that declares none. The CLI applies the same rule one step
 * earlier: it does not select, record or report as healthy a tool whose adapter ships no declaration, because every
 * ticket move of that project would be refused.
 *
 * The check is static on purpose. `sf status` runs at every session start and `sf workflow use` runs before a project
 * has a workflow: neither may execute a script that a project, or a template, ships. The adapter's router is read as
 * text, and a spec runs `capabilities --json` on every template adapter and asserts the two agree.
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
 * Why a tracker cannot be selected, or `undefined` when it can. `none` is no adapter, so it is never refused; a name
 * the catalogue does not know is left to the caller's own validation.
 */
export function boardToolRefusal(tool: string | undefined): string | undefined {
  if (tool === undefined || tool === 'none' || !findTool('tracker', tool) || boardToolShipsContract(tool)) return undefined
  return `The ${tool} adapter declares no contract (no \`capabilities\` command): the workflow scripts would refuse every ticket command of a project that uses it, so nothing was changed. Supported today: ${supportedBoardTools().join(', ')}.`
}

/**
 * What `sf status` says of the adapter of a project's tool: `unsupported` when neither the project nor this CLI holds a
 * declaring adapter, `stale` when the project holds one that predates the contract although this CLI ships a newer one
 * (a copy edited by hand, kept beside its `.saasfoundry.new` sidecar), `ok` otherwise, and when nothing is installed
 * yet, which other checks report.
 */
export function boardAdapterStanding(projectRoot: string, tool: string): 'ok' | 'stale' | 'unsupported' {
  const installed = readIfPresent(installedAdapterPath(projectRoot, tool))
  if (installed !== undefined && adapterDeclaresContract(installed)) return 'ok'
  if (!boardToolShipsContract(tool)) return 'unsupported'
  return installed === undefined ? 'ok' : 'stale'
}
