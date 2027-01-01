import { Command } from 'commander'

import { registerCiCommands } from '../../commands/ci'

/**
 * The `sf ci` commands as the CLI registers them, and what each one does (#1425, FR-CIP-010, AC-3). The list is read from the real command tree, never typed here, so that a
 * new command shows up in the specs that use it: it must either be classified below or fail them.
 */

export interface LeafCommand {
  /** The words after `sf ci`, as `machine analyze`. */
  path: string
  /** The long options it declares, `--json` among them. */
  options: string[]
}

export function ciLeafCommands(): LeafCommand[] {
  const walk = (command: Command, words: string[]): LeafCommand[] =>
    command.commands.length === 0
      ? [{ path: words.join(' '), options: command.options.filter((option) => !option.hidden).map((option) => option.long ?? option.short ?? '') }]
      : command.commands.flatMap((child) => walk(child, [...words, child.name()]))
  return walk(registerCiCommands(new Command('ci')), [])
}

/** Commands that change nothing: they say what is recorded, what is present or what happened. An interface shows what their `--json` prints. */
export const CI_READS = ['placement', 'resources list', 'report', 'events', 'executor', 'guide', 'queue status'] as const

/** Commands that read a machine the developer lends, only with their consent. They keep or print a report, and take `--json` the same way. */
export const CI_MACHINE_READS = ['machine analyze', 'machine verify'] as const

/** Commands that change something once the developer validated it. Their `--json` is the preview and the result. */
export const CI_CHANGES = ['policy set', 'policy set-needs', 'generate', 'machine commit', 'machine join', 'machine remove'] as const

/** The commands with no `--json`, and why. Every other one has it. */
export const CI_WITHOUT_JSON: Readonly<Record<string, string>> = {
  'queue run': 'it passes through the output and the exit code of the command it runs',
  'queue limit': 'it records one number and reads nothing back'
}
