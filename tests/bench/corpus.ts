import Ajv from 'ajv'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { ShellMode } from './adapters/types'
import schema from './task.schema.json'
import type { BenchTask } from './types'

/**
 * The replay corpus (#934): fixed tickets of this repository, each a single fix commit whose parent is the pre-fix tree.
 * A task file carries the ticket text, the tests that grade it and what the model may touch. It never carries the fix.
 */

export const TASKS_DIRECTORY = join(__dirname, 'tasks')

const validate = new Ajv({ allErrors: true, strict: false }).compile<BenchTask>(schema)

/** Schema and consistency issues of one task; empty when valid. */
export function taskIssues(task: unknown): string[] {
  if (!validate(task)) return (validate.errors ?? []).map((error) => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`)
  const issues: string[] = []
  if (task.preFix === task.fix) issues.push('preFix and fix are the same commit')
  const text = `${task.issue}\n${task.notes.join('\n')}`
  for (const pinned of task.pinned) {
    if (!text.includes(pinned)) issues.push(`the graded tests pin ${JSON.stringify(pinned)} and the prompt does not state it`)
  }
  for (const test of task.tests) {
    if (!task.fixFiles.includes(test.file)) issues.push(`${test.file} is graded but not in fixFiles`)
    if (test.namePattern !== undefined) {
      try {
        new RegExp(test.namePattern)
      } catch {
        issues.push(`${test.file}: namePattern is not a regular expression`)
      }
    }
  }
  return issues
}

export function loadCorpus(directory: string = TASKS_DIRECTORY): BenchTask[] {
  const tasks = readdirSync(directory)
    .filter((name) => /^\d+\.json$/.test(name))
    .map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')) as BenchTask)
    .sort((left, right) => left.ticket - right.ticket)
  for (const task of tasks) {
    const issues = taskIssues(task)
    if (issues.length > 0) throw new Error(`Task #${String((task as { ticket?: number }).ticket)} is invalid:\n- ${issues.join('\n- ')}`)
  }
  return tasks
}

export function selectTasks(corpus: BenchTask[], tickets?: number[]): BenchTask[] {
  if (!tickets || tickets.length === 0) return corpus
  const missing = tickets.filter((ticket) => !corpus.some((task) => task.ticket === ticket))
  if (missing.length > 0) throw new Error(`Not in the corpus: ${missing.map((ticket) => `#${ticket}`).join(', ')}`)
  return tickets.map((ticket) => corpus.find((task) => task.ticket === ticket) as BenchTask)
}

/** What the model is asked, byte for byte the same for every candidate. */
export function renderPrompt(task: BenchTask, shell: ShellMode = 'sandboxed'): string {
  const lines = [
    'You are working in a copy of a Node.js and TypeScript repository (a command line tool), in the current directory. Fix the problem the ticket below describes.',
    '',
    `# Ticket #${task.ticket}: ${task.title}`,
    '',
    task.issue.trim()
  ]
  if (task.notes.length > 0) lines.push('', '# What the maintainers require', '', ...task.notes.map((note) => `- ${note}`))
  lines.push(
    '',
    '# Rules',
    '',
    '- Work only inside the current directory. There is no network and nothing to push.',
    '- Change only what the ticket needs: no refactor and no unrelated edit.',
    shell === 'none'
      ? '- The checks that grade your work are hidden. Make the behaviour right instead of guessing at them. You have no shell: you can read, search and edit files, and you cannot run anything, so reason from the code.'
      : '- The checks that grade your work are hidden. Make the behaviour right instead of guessing at them. You may run the repository tests, for example `node node_modules/jest/bin/jest.js --selectProjects unit <file>`.',
    '- When you are done, stop and answer with a two-line summary of the change.'
  )
  return lines.join('\n')
}
