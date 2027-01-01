// #1423 — a journal of an executor in which every field that a person could read carries a canary, and so does every field that this version does not know. The
// specs of `sf ci events` and `sf ci report` feed it to the real readers and assert that the canary appears nowhere in what they print, in the text or in the JSON:
// nothing a line says is shown as it says it. A field that the readers were to show tomorrow, by a change that forgets this rule, fails there.

/** The word that must never be printed. It is a valid label, a valid job name and a valid word, so that no shape is what keeps it out. */
export const CANARY = 'CANARY-7f3a91'

const said = (field: string): string => `${CANARY}-${field}`

/**
 * The text of a journal: a valid event of a machine the project declares with the canary in each text field and in fields that no version reads, then one line for
 * each field that decides whether a line is an event, a line that is not JSON, a line longer than an event, and a last line that has no end yet.
 */
export function canaryJournal(machine = 'mac-mini'): string {
  const base = { v: 1, at: '2026-12-03T02:14:00Z', machine, type: 'breach' }
  const everything = {
    commitment: said('commitment'),
    site: said('site'),
    job: said('job'),
    action: said('action'),
    to: said('to'),
    kind: said('kind'),
    // what this version does not know is ignored, whatever it holds
    note: said('note'),
    url: `https://${said('url')}.example.com/health`,
    nested: { deep: said('nested') },
    list: [said('list')]
  }
  const lines = [
    JSON.stringify({ ...base, ...everything }),
    JSON.stringify({ ...base, type: 'incident', ...everything }),
    JSON.stringify({ ...base, type: 'suspension', ...everything, action: 'rescheduled' }),
    JSON.stringify({ ...base, at: said('at') }),
    JSON.stringify({ ...base, machine: said('machine') }),
    JSON.stringify({ ...base, type: said('type') }),
    JSON.stringify({ ...base, v: said('v') }),
    `${CANARY}-not-json`,
    JSON.stringify({ ...base, job: `${said('long')}-${'x'.repeat(20_000)}` })
  ]
  return `${lines.join('\n')}\n${JSON.stringify({ ...base, job: said('unfinished') }).slice(0, -2)}`
}
