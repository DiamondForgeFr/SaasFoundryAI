import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { placementCommand } from '../../../commands/ci'

// #1423 (FR-CIP-008, AC-2) — a job that an executor rescheduled is one job going elsewhere once: it does not move a kind. `sf ci placement` says where each kind
// runs, from the manifest and the constraints, and never from what an executor did: if it read the journal, a placement would change with the day an executor
// happened to be busy, and the pull-request-ready gate that reads it would follow. This spec holds that line two ways: what the placement modules import, and
// what the command is made of.

const SRC = resolve(__dirname, '../../..')

/** The files of `src` that a module imports, directly or not, by their relative imports: what the module can possibly read. */
function closureOf(entries: string[]): Set<string> {
  const seen = new Set<string>()
  const pending = entries.map((entry) => resolve(SRC, entry))
  while (pending.length > 0) {
    const file = pending.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const target = resolve(dirname(file), match[1])
      for (const candidate of [`${target}.ts`, join(target, 'index.ts')]) {
        try {
          readFileSync(candidate)
          pending.push(candidate)
          break
        } catch {
          // not this one
        }
      }
    }
  }
  return seen
}

const relative = (files: Set<string>) => [...files].map((file) => file.slice(SRC.length + 1)).sort()

const JOURNAL_MODULES = ['ci/executor-journal.ts', 'ci/events.ts', 'ci/usage-read.ts', 'ci/usage-report.ts', 'ci/usage-run.ts', 'ci/usage-core.ts']

describe('sf ci placement never reads the journal of an executor (#1423)', () => {
  const placementModules = ['ci/placement.ts', 'ci/placement-view.ts', 'ci/constraints.ts', 'ci/resources.ts', 'ci/pr-ready-gate.ts', 'ci/repo-context.ts']
  const closure = relative(closureOf(placementModules))

  it('has a closure that is the one it is read to be: the placement itself is in it', () => {
    expect(closure).toEqual(expect.arrayContaining(['ci/placement.ts', 'ci/placement-view.ts', 'ci/constraints.ts', 'ci/resources.ts']))
  })

  it.each(JOURNAL_MODULES)('does not import %s, directly or through anything it imports', (module) => {
    expect(closure).not.toContain(module)
  })

  it('names the journal in no file of the placement, whatever the file imports', () => {
    for (const file of closure) {
      const source = readFileSync(join(SRC, file), 'utf8')
      expect(`${file}: ${/ci-executor-events|EXECUTOR_JOURNAL_FILE|readExecutorJournal|scanExecutorJournal|executorJournalPath/.test(source)}`).toBe(`${file}: false`)
    }
  })

  it('has the command that prints it made of the placement, and of nothing that reads a journal', () => {
    const source = placementCommand.toString()
    expect(source).toContain('readCiPlacement')
    expect(source).not.toMatch(/journal|events|Executor/i)
  })

  it('catches the day someone makes it read one: the closure of the command that tells events does reach the journal', () => {
    // the check above would pass for any closure; this one shows that it can fail
    expect(relative(closureOf(['ci/events.ts']))).toContain('ci/executor-journal.ts')
  })
})
