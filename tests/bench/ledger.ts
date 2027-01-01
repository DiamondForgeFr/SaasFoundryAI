import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { LedgerRecord } from './types'

/**
 * The record of a bench run (#934): one JSON line per planned run, appended as the run ends, never rewritten. A run that
 * was not made is a line too (`skipped-*`), with its reason, so that nothing the bench did not do is silent.
 * Everything lives under `.bench/`, which is ignored by git: transcripts are redacted but never committed.
 */

export const LEDGER_FILE = 'ledger.jsonl'

export async function appendRecord(directory: string, record: LedgerRecord): Promise<void> {
  const file = join(directory, LEDGER_FILE)
  await mkdir(dirname(file), { recursive: true })
  await appendFile(file, `${JSON.stringify(record)}\n`, 'utf8')
}

export async function readLedger(directory: string): Promise<LedgerRecord[]> {
  const text = await readFile(join(directory, LEDGER_FILE), 'utf8')
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as LedgerRecord)
}

/** Writes a redacted transcript and returns its path relative to the bench directory. */
export async function writeTranscript(directory: string, name: string, content: string): Promise<string> {
  const relative = join('transcripts', `${name}.jsonl`)
  await mkdir(join(directory, 'transcripts'), { recursive: true })
  await writeFile(join(directory, relative), content, 'utf8')
  return relative
}
