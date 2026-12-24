import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { CI_CHANGES, CI_MACHINE_READS, CI_READS, ciLeafCommands } from '../../helpers/ci-command-tree'

// #1425 (FR-CIP-010, AC-1) — the flow a session follows in conversation, from no CI placement to a validated one with a machine, and then running it. It is data
// (`reference/ci-flow.json` of the tool skill), so that each command it names, with each flag, is checked against the command tree the CLI registers: the flow cannot name a
// command that does not exist, and a new `sf ci` verb cannot be left out of it.

const ROOT = resolve(__dirname, '../../../..')
const SKILL = join(ROOT, 'scaffolds/skills-templates/tool-saasfoundry')
const read = (file: string) => readFileSync(join(SKILL, file), 'utf8')

interface FlowCommand {
  run: string
  preview?: string
  ask?: string
  exit?: Record<string, string>
}

interface FlowStep {
  id: string
  goal: string
  ask?: string
  commands?: FlowCommand[]
  then?: string
}

interface Flow {
  howTo: string
  rules: string[]
  exit: Record<string, string>
  steps: FlowStep[]
}

const flow = JSON.parse(read('reference/ci-flow.json')) as Flow
const leaves = ciLeafCommands()
const commands = flow.steps.flatMap((step) => (step.commands ?? []).map((command) => ({ step: step.id, ...command })))

/** The `sf ci` verb of a command line, and the flags it passes. */
function parse(line: string) {
  const words = line.split(' ')
  expect(words.slice(0, 2)).toEqual(['sf', 'ci'])
  const rest = words.slice(2)
  const leaf = leaves.find((candidate) => `${rest.join(' ')} `.startsWith(`${candidate.path} `))
  return { line, leaf, flags: rest.filter((word) => word.startsWith('--')) }
}

describe('the CI flow of the tool skill (#1425)', () => {
  const lines = commands.flatMap((command) => [command.run, ...(command.preview === undefined ? [] : [command.preview])])

  it('goes from no placement to a validated one, then runs it, one step after the other', () => {
    expect(flow.steps.map((step) => step.id)).toEqual(['state', 'choose', 'lend', 'policy', 'read', 'workflow', 'held', 'report', 'remove'])
    for (const step of flow.steps) expect(step.goal).toEqual(expect.any(String))
  })

  it.each(lines.map((line) => [line]))('names only commands and flags the CLI has: %s', (line) => {
    const { leaf, flags } = parse(line)
    expect(leaf?.path).toEqual(expect.any(String))
    for (const flag of flags) expect(leaf?.options).toContain(flag)
  })

  it('names every sf ci verb but the queue, which the flow does not use', () => {
    const named = new Set(lines.map((line) => parse(line).leaf?.path))
    const wanted = [...CI_READS, ...CI_MACHINE_READS, ...CI_CHANGES].filter((path) => path !== 'queue status')
    expect([...wanted].filter((path) => !named.has(path))).toEqual([])
  })

  // the developer's validation: what changes something, or logs in to a machine, is shown first, asked about, and run only on their answer
  it('previews with --dry-run, asks, and only then runs everything that changes something or logs in to a machine', () => {
    const guarded: readonly string[] = [...CI_CHANGES, ...CI_MACHINE_READS]
    const guardedCommands = commands.filter((command) => guarded.includes(parse(command.run).leaf?.path ?? ''))
    expect(guardedCommands.length).toBeGreaterThanOrEqual(guarded.length)
    for (const command of guardedCommands) {
      expect(command.preview).toContain('--dry-run')
      expect(command.run).not.toContain('--dry-run')
      expect(command.ask).toEqual(expect.any(String))
      // `generate` writes at once, with no --yes; every other one writes or logs in on --yes only
      if (parse(command.run).leaf?.path !== 'generate') expect(command.run).toContain('--yes')
    }
  })

  it('says what each exit code means, and what each step can give', () => {
    expect(Object.keys(flow.exit)).toEqual(['0', '1', '2'])
    for (const command of commands.filter((one) => one.run.includes('--yes'))) expect(Object.keys(command.exit ?? {}).sort()).toContain('2')
  })

  it('holds the rules: untrusted data, nothing private in the repository, what a delegated agent never runs, private runners, no more protection than the code gives', () => {
    const rules = flow.rules.join(' ')
    expect(rules).toContain('untrusted data')
    expect(rules).toContain('never copy it into')
    expect(rules).toContain('Addresses, users, keys and tokens stay on the computer')
    expect(rules).toContain('delegated agent never runs')
    expect(rules).toContain('private repository only')
    expect(rules).toContain('Containers a job starts escape')
  })

  it('points to the executor’s panel when one is present, and never makes anything depend on it', () => {
    const state = flow.steps[0]
    const text = JSON.stringify(state)
    expect(text).toContain('sf ci executor')
    expect(text).toContain("MoltenTerm's CI/CD panel")
    expect(text).toContain('Nothing depends on it')
    // an executor's machine runs nothing without an executor: the flow says so where the machine joins and where work is put on it
    expect(JSON.stringify(flow.steps.find((step) => step.id === 'lend'))).toContain('sf starts none')
  })

  it('says what a skipped or held job asks of the developer, and how to run it again', () => {
    const held = JSON.stringify(flow.steps.find((step) => step.id === 'held'))
    expect(held).toContain('CI / Commitment')
    expect(held).toContain('action_required')
    expect(held).toContain('gh run rerun <run id> --failed')
  })

  it('is where the skill sends the developer’s requests about CI, with the machine steps beside it', () => {
    const routing = read('SKILL.md')
      .split('\n')
      .find((line) => line.includes('reference/ci-flow.json'))
    expect(routing).toContain('flows/machine.md')
    expect(read('flows/machine.md')).toContain('reference/ci-flow.json')
  })
})
