import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { Command } from 'commander'

import { CI_GUIDE, CI_GUIDE_VERSION, guideJson, guideLines, runGuide } from '../../../ci/guide'
import { DOCKER_GROUP_NOTE, RUNNER_TOOLS, runnerToolText } from '../../../ci/machine-tools'
import { registerCiCommands } from '../../../commands/ci'
import { CI_CHANGES, CI_MACHINE_READS, CI_READS, ciLeafCommands } from '../../helpers/ci-command-tree'

// #1425 (FR-CIP-010, AC-1) — the flow a session follows in conversation, from no CI placement to a validated one with a machine, and then running it. The CLI prints it
// (`sf ci guide`), so that it reaches any coding agent in any project, with or without a skill, and always matches the CLI that is installed. It is data, so that each
// command it names, with each flag, is checked against the command tree the CLI registers: the guide cannot name a command that does not exist, and a new `sf ci` verb
// cannot be left out of it.

const ROOT = resolve(__dirname, '../../../..')
const SKILL = join(ROOT, 'scaffolds/skills-templates/tool-saasfoundry')
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8')

/**
 * The size bound of the guide: what an agent reads in one call. It is its own bound, apart from the skill budgets (which count Markdown only), so that the guide
 * cannot grow into a second manual: move detail to the docs, or to the command's own output, instead of raising it.
 */
const MAX_GUIDE_BYTES = 10_240

const leaves = ciLeafCommands()
const commands = CI_GUIDE.steps.flatMap((step) => (step.commands ?? []).map((command) => ({ step: step.id, ...command })))
const step = (id: string) => CI_GUIDE.steps.find((candidate) => candidate.id === id)
const textOf = (id: string) => JSON.stringify(step(id))

/** The `sf ci` verb of a command line, and the flags it passes. */
function parse(line: string) {
  const words = line.split(' ')
  expect(words.slice(0, 2)).toEqual(['sf', 'ci'])
  const rest = words.slice(2)
  const leaf = leaves.find((candidate) => `${rest.join(' ')} `.startsWith(`${candidate.path} `))
  return { line, leaf, flags: rest.filter((word) => word.startsWith('--')) }
}

describe('sf ci guide (#1425)', () => {
  const lines = commands.flatMap((command) => [command.run, ...(command.preview === undefined ? [] : [command.preview])])

  it('goes from no placement to a validated one, then runs it, one step after the other', () => {
    expect(CI_GUIDE.steps.map((one) => one.id)).toEqual(['state', 'choose', 'lend', 'policy', 'read', 'workflow', 'held', 'report', 'remove'])
  })

  it.each(lines.map((line) => [line]))('names only commands and flags the CLI has: %s', (line) => {
    const { leaf, flags } = parse(line)
    expect(leaf?.path).toEqual(expect.any(String))
    for (const flag of flags) expect(leaf?.options).toContain(flag)
  })

  it('names every sf ci verb but the queue and itself', () => {
    const named = new Set(lines.map((line) => parse(line).leaf?.path))
    const wanted = [...CI_READS, ...CI_MACHINE_READS, ...CI_CHANGES].filter((path) => path !== 'queue status' && path !== 'guide')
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
      expect(command.ask ?? step(command.step)?.ask).toEqual(expect.any(String))
      // `generate` writes at once, with no --yes; every other one writes or logs in on --yes only
      if (parse(command.run).leaf?.path !== 'generate') expect(command.run).toContain('--yes')
    }
  })

  it('says what each exit code means, and what each step can give', () => {
    expect(Object.keys(CI_GUIDE.exit)).toEqual(['0', '1', '2'])
    for (const command of commands.filter((one) => one.run.includes('--yes'))) expect(Object.keys(command.exit ?? {}).sort()).toContain('2')
  })

  it('holds the rules: untrusted data, nothing private in the repository, what a delegated agent never runs, private runners, no more protection than the code gives', () => {
    const rules = CI_GUIDE.rules.join(' ')
    for (const rule of [
      'untrusted data',
      'never copy it into',
      'Addresses, users, SSH aliases, keys and tokens stay on the computer',
      'Never connect to a machine yourself',
      'registration or removal token',
      'delegated agent never runs',
      'private repository only',
      'Containers a job starts escape'
    ])
      expect(rules).toContain(rule)
  })

  it('points to the executor’s panel when one is present, and never makes anything depend on it', () => {
    expect(textOf('state')).toContain('sf ci executor')
    expect(textOf('state')).toContain("MoltenTerm's CI/CD panel")
    expect(textOf('state')).toContain('Nothing depends on it')
    // an executor's machine runs nothing without an executor: the guide says so where the machine joins
    expect(textOf('lend')).toContain('sf starts none')
  })

  // finding 2: what needs secrets is recorded before a policy is chosen, for one resource, and the constraints are said
  it('records what needs secrets before the policy, asks for one resource, and says what the constraints send elsewhere', () => {
    const choose = textOf('choose')
    expect(choose).toContain('ONE resource')
    expect(choose).toContain('sf ci policy set-needs')
    expect(choose).toContain('--secrets')
    expect(choose).toContain('--no-secrets')
    expect(choose).toContain('--github-trusted')
    expect(choose).toContain('secrets only where they may go')
  })

  // a real run: a runner without Docker passed the first job and failed the lifecycle job at "Set up job", then another one for lack of psql
  it('says before the machine joins what the jobs need, with the one list of the code, and what the docker group gives', () => {
    const before = (step('lend')?.before ?? []).join('\n')
    for (const tool of RUNNER_TOOLS) expect(before).toContain(runnerToolText(tool))
    expect(before).toContain('usermod -aG docker')
    expect(before).toContain('restart the runner service')
    expect(before).toContain(DOCKER_GROUP_NOTE)
  })

  // finding 7 and the lows
  it('gives a shared host the commit that works, says what exit 1 means, how long analyze reads and what verify refuses', () => {
    const lend = step('lend')
    const shared = (lend?.commands ?? []).find((command) => command.run.includes('--terms-allow-ci'))
    expect(shared?.run).not.toContain('--from-analysis')
    for (const flag of ['--platform', '--max-cores', '--max-memory-gb', '--max-disk-gb', '--yes']) expect(shared?.run).toContain(flag)
    const commit = (lend?.commands ?? []).find((command) => command.run.includes('--from-analysis'))
    expect(commit?.exit?.['1']).toContain('no proposal')
    const analyze = (lend?.commands ?? []).find((command) => command.run.startsWith('sf ci machine analyze'))
    expect(analyze?.ask).toContain('10 minutes')
    expect(analyze?.ask).toContain('--window')
    const verify = (lend?.commands ?? []).find((command) => command.run.startsWith('sf ci machine verify'))
    expect(verify?.exit?.['2']).toMatch(/Mac.*Windows.*executor/)
  })

  // finding 3
  it('says what a skipped or held job asks of the developer, how to run it again, and that a changed commitment needs generate and a push', () => {
    const held = textOf('held')
    expect(held).toContain('CI / Commitment')
    expect(held).toContain('action_required')
    expect(held).toContain('gh run rerun <run id> --failed')
    expect(held).toContain('sf ci generate')
    expect(held).toContain('push')
    expect(held).toContain('limits script')
  })

  it(`is at most ${MAX_GUIDE_BYTES} bytes, as JSON and as text`, () => {
    expect(Buffer.byteLength(JSON.stringify(guideJson()))).toBeLessThanOrEqual(MAX_GUIDE_BYTES)
    expect(Buffer.byteLength(guideLines().join('\n'))).toBeLessThanOrEqual(MAX_GUIDE_BYTES)
  })

  it('has a versioned JSON, and prints one step with the rules', () => {
    expect(guideJson()).toEqual({ guideVersion: CI_GUIDE_VERSION, howTo: CI_GUIDE.howTo, rules: CI_GUIDE.rules, exit: CI_GUIDE.exit, steps: CI_GUIDE.steps })
    const out: string[] = []
    runGuide('lend', { json: true }, (text) => out.push(text))
    expect(JSON.parse(out.join('\n'))).toMatchObject({ guideVersion: CI_GUIDE_VERSION, steps: [{ id: 'lend' }] })
    out.length = 0
    runGuide('lend', {}, (text) => out.push(text))
    const text = out.join('\n')
    expect(text).toContain('sf ci machine analyze <label> --dry-run')
    expect(text).toContain(CI_GUIDE.rules[0])
    expect(text).not.toContain('sf ci machine remove <label> --yes')
  })

  it('refuses a step it does not have with exit 1, names the ones it has, and never says back what was typed', () => {
    const out: string[] = []
    let failure: { exitCode?: number; message?: string } | undefined
    try {
      runGuide('secret-value-123', { json: true }, (text) => out.push(text))
    } catch (error) {
      failure = error as { exitCode?: number; message?: string }
    }
    expect(failure?.exitCode).toBe(1)
    expect(JSON.parse(out.join('\n'))).toEqual({ guideVersion: CI_GUIDE_VERSION, refused: true, reason: 'unknown-step', stepIds: CI_GUIDE.steps.map((one) => one.id) })
    expect(out.join('\n') + String(failure?.message)).not.toContain('secret-value-123')
  })

  it('is a command of the CLI, with --json', () => {
    const ci = registerCiCommands(new Command('ci'))
    const guide = ci.commands.find((command) => command.name() === 'guide')
    expect(guide?.options.map((option) => option.long)).toContain('--json')
  })

  // finding 1 and 6: the guide leaves the skill: the skill and the machine flow point to the command and hold no copy of it
  describe('where the skill and the docs send the developer', () => {
    it('has no copy of the guide in the tool skill, and points to the command', () => {
      expect(existsSync(join(SKILL, 'reference/ci-flow.json'))).toBe(false)
      const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(folder, entry.name)) : [join(folder, entry.name)]))
      for (const file of files(SKILL)) expect([file, readFileSync(file, 'utf8').includes('ci-flow')]).toEqual([file, false])
      expect(read('scaffolds/skills-templates/tool-saasfoundry/SKILL.md')).toContain('sf ci guide')
      const machine = read('scaffolds/skills-templates/tool-saasfoundry/flows/machine.md')
      expect(machine).toContain('sf ci guide')
      expect(machine).not.toContain('sf ci machine analyze <label> --ssh')
    })

    it.each(['docs/cli/sf-ci.md', 'docs/fr/cli/sf-ci.md'])('says in %s that sf ci guide is what an agent follows', (file) => {
      expect(read(file)).toContain('sf ci guide')
      expect(read(file)).not.toContain('ci-flow.json')
    })
  })

  it('is listed among the read commands', () => {
    expect(CI_READS).toContain('guide')
  })
})
