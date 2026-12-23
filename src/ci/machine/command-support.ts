import { CiPlacementError } from '../placement-record'
import { CI_MACHINE_LABEL_MAX_LENGTH, isMachineLabel, isReservedResourceId } from '../resources'
import { SSH_ALIAS_RULE, isSshAlias } from './remote'
import { machineStorePath, readMachineStore, type MachineStore } from './store'

/**
 * What `sf ci machine analyze` and `sf ci machine commit` check the same way before they do anything (#1420, FR-CIP-006): the label, the SSH alias, and
 * the store of the clone, read before a machine is contacted or a manifest touched. A refusal here is an exit 1 (the command cannot be used as given),
 * and it never echoes the value it refused: a label typed by mistake may be an address, an alias is how to reach a machine.
 */

/** The label as given, or a refusal that names the rule and not the value. */
export function checkMachineLabel(label: unknown): string {
  if (typeof label === 'string' && isMachineLabel(label) && !isReservedResourceId(label)) return label
  throw new CiPlacementError(
    'the label is not one a machine can be recorded under.',
    1,
    `A label is at most ${CI_MACHINE_LABEL_MAX_LENGTH} letters and digits joined by "-" or "_", never only digits, never a dot (a label names a machine, it never locates it), and never github or local.`
  )
}

/** The SSH alias as given, or a refusal that names the rule and not the value. */
export function checkSshAlias(alias: unknown): string {
  if (isSshAlias(alias)) return alias
  throw new CiPlacementError(
    'the SSH alias does not hold.',
    1,
    `${SSH_ALIAS_RULE[0].toUpperCase()}${SSH_ALIAS_RULE.slice(1)}. Pass the name your SSH configuration gives the machine, never an option.`
  )
}

/** The store of the clone, read: where it lives and what it holds, or a refusal (exit 1) before anything else is done. */
export async function openMachineStore(root: string): Promise<{ path: string; store: MachineStore }> {
  const path = await machineStorePath(root)
  if (path === undefined) {
    throw new CiPlacementError(
      'this folder is not a Git checkout, so the SSH alias and the sites of a machine have nowhere to be kept outside the repository.',
      1,
      'Run the command from a clone of the project.'
    )
  }
  const reading = await readMachineStore(path)
  if (!reading.ok) {
    throw new CiPlacementError(
      `the store of the machines of this clone cannot be used: ${reading.problem}`,
      1,
      'Fix or remove it (it is in the Git directory of this clone, outside version control), then run the command again. Nothing was contacted and nothing was changed.'
    )
  }
  return { path, store: reading.store }
}
